import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type AlignedDimensions,
  encodeAuthFrame,
  encodeResizeFrame,
  PROTOCOL_TIMING,
} from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import {
  type BrowserLifecycleState,
  transitionBrowserLifecycle,
} from "../../src/domains/browser/browser-lifecycle-fsm.js";
import { BrowserService } from "../../src/domains/browser/browser-service.js";
import { BrowserInputRouter } from "../../src/domains/browser/input-router.js";
import type { CdpClientPort } from "../../src/domains/browser/ports.js";
import type { SessionTransportPort } from "../../src/domains/session/ports.js";
import { SettingsService } from "../../src/domains/settings/settings-service.js";
import { SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import { NodeProcessTreeController, type ProcessTreeController } from "../../src/infra/process.js";
import {
  FakeAtomicJsonStore,
  FakeCdpClient,
  FakeClock,
  FakeGpuHardwareProbe,
  FakeProcessRunner,
  FakeProcessTreeController,
} from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDataDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-resize-hold-"));
  tempDirs.push(dir);
  return dir;
}

function makeEnv(dataDir: string): ServerEnvConfig {
  return {
    port: SERVER_ENV_DEFAULTS.port,
    dataDir,
    display: SERVER_ENV_DEFAULTS.display,
    locale: SERVER_ENV_DEFAULTS.locale,
    timezone: SERVER_ENV_DEFAULTS.timezone,
    encoderMode: "auto",
    vaapiDevice: null,
    libvaDriverName: null,
    telemetryLogDir: path.join(dataDir, "telemetry"),
    clientDistPath: path.resolve(dataDir, "client-dist-unused"),
    bufferHoldExpireMinutes: SERVER_ENV_DEFAULTS.bufferHoldExpireMinutes,
    playbackBufferSeconds: SERVER_ENV_DEFAULTS.playbackBufferSeconds,
    playbackBufferMaxBytes: SERVER_ENV_DEFAULTS.playbackBufferMaxBytes,
    allowFileUrl: SERVER_ENV_DEFAULTS.allowFileUrl,
  };
}

function createFakeTransport(id: string): SessionTransportPort {
  return {
    id,
    sendBinary: () => {},
    getBufferedAmount: () => 0,
    close: () => {},
  };
}

async function flushAsyncWork(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  }
}

async function createBrowserServiceHarness(options?: {
  readonly clock?: FakeClock;
  readonly cdp?: FakeCdpClient;
  readonly processRunner?: FakeProcessRunner;
  readonly processTree?: ProcessTreeController;
}) {
  const clock = options?.clock ?? new FakeClock();
  const settings = new SettingsService({
    store: new FakeAtomicJsonStore(),
    filePath: "/tmp/tesroid-resize-hold-settings.json",
  });
  await settings.load();

  const processRunner = options?.processRunner ?? new FakeProcessRunner();
  const processTree = options?.processTree ?? new NodeProcessTreeController({ processRunner });
  const cdp = options?.cdp ?? new FakeCdpClient();
  await cdp.connect(9222);

  const browser = new BrowserService({
    clock,
    settings,
    processRunner,
    processTree,
    cdp,
    inputRouter: new BrowserInputRouter({ clock, cdp }),
    config: {
      display: ":99",
      locale: "ja-JP",
      userDataDir: "/tmp/tesroid-resize-hold-profile",
      pulseSocketPath: "/tmp/pulse.sock",
      cdpPort: 9222,
      viewport: { width: 1280, height: 720 },
    },
  });

  return { clock, settings, browser, cdp, processRunner };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("仕様 10 AC-08 凍結中 Chrome への CDP 抑止と resumeTree / restartBrowser 時の安全復帰", () => {
  it("純粋ライフサイクル状態機械が stop 完了後の IDLE 復帰・凍結中保護・ロールバック・保留フラグを不変条件として保証する", () => {
    const stopped = transitionBrowserLifecycle(
      transitionBrowserLifecycle({ kind: "RUNNING" }, { type: "BEGIN_STOP" }),
      { type: "FINISH_STOP" },
    );
    expect(stopped).toEqual({ kind: "IDLE" });

    // STARTING / RESTARTING 中の BEGIN_FREEZE は状態を IDLE へ潰さない
    expect(transitionBrowserLifecycle({ kind: "STARTING" }, { type: "BEGIN_FREEZE" })).toEqual({
      kind: "STARTING",
    });
    expect(
      transitionBrowserLifecycle(
        { kind: "RESTARTING", previousKind: "RUNNING" },
        { type: "BEGIN_FREEZE" },
      ),
    ).toEqual({ kind: "RESTARTING", previousKind: "RUNNING" });

    const frozen = transitionBrowserLifecycle({ kind: "RUNNING" }, { type: "BEGIN_FREEZE" });
    expect(frozen).toEqual({
      kind: "FROZEN",
      previousKind: "RUNNING",
      pendingViewportSync: false,
      pendingDisplayScaleSync: false,
      pendingUserAgentSync: false,
    });

    const withPending = transitionBrowserLifecycle(
      transitionBrowserLifecycle(
        transitionBrowserLifecycle(frozen, { type: "MARK_PENDING_SYNC", target: "viewport" }),
        { type: "MARK_PENDING_SYNC", target: "displayScale" },
      ),
      { type: "MARK_PENDING_SYNC", target: "userAgent" },
    );
    expect(withPending).toEqual({
      kind: "FROZEN",
      previousKind: "RUNNING",
      pendingViewportSync: true,
      pendingDisplayScaleSync: true,
      pendingUserAgentSync: true,
    });

    // 二重凍結しても既存の保留フラグを消さない
    expect(transitionBrowserLifecycle(withPending, { type: "BEGIN_FREEZE" })).toEqual(withPending);

    // ロールバックと解除
    const prev: BrowserLifecycleState = { kind: "RUNNING" };
    expect(
      transitionBrowserLifecycle(withPending, { type: "ROLLBACK_FREEZE", restoreState: prev }),
    ).toEqual(prev);
    expect(transitionBrowserLifecycle(withPending, { type: "RESUME_FROM_FREEZE" })).toEqual({
      kind: "RUNNING",
    });
  });

  it("freezeTree 中（await 割り込み含む）の resizeViewport / setDisplayScale / applyUserAgentSettings / CDP 再接続は抑止され、resumeTree 時に遅延適用される", async () => {
    const clock = new FakeClock();
    const processRunner = new FakeProcessRunner();
    const baseTree = new FakeProcessTreeController();
    const freezeGate: { release: (() => void) | null } = { release: null };
    let failNextFreeze = false;
    const processTree: ProcessTreeController = {
      collectDescendants: (pid) => baseTree.collectDescendants(pid),
      freezeTree: async (pid) => {
        if (failNextFreeze) {
          failNextFreeze = false;
          throw new Error("SIGSTOP_FAILED");
        }
        await new Promise<void>((resolve) => {
          freezeGate.release = resolve;
        });
        await baseTree.freezeTree(pid);
      },
      resumeTree: (pid) => baseTree.resumeTree(pid),
    };
    const cdp = new FakeCdpClient();
    const { settings, browser } = await createBrowserServiceHarness({
      clock,
      cdp,
      processRunner,
      processTree,
    });

    await browser.start();
    cdp.windowBounds.length = 0;
    cdp.initScripts.length = 0;
    cdp.userAgentOverrides.length = 0;

    // 1. freezeTree() の processTree.freezeTree await 中に割り込んだ resizeViewport も CDP へ送出されない
    const freezePromise = browser.freezeTree();
    await flushAsyncWork();
    await browser.resizeViewport({ width: 960, height: 640 });
    await browser.setDisplayScale(120);
    await settings.updateSettings(
      { userAgent: { globalPresetId: "android" } },
      { backend: "vaapi" },
    );
    await browser.applyUserAgentSettings();
    expect(cdp.windowBounds).toEqual([]);
    expect(cdp.initScripts).toEqual([]);
    expect(cdp.userAgentOverrides).toEqual([]);

    freezeGate.release?.();
    await freezePromise;

    // 凍結中のタイマー進行でも CDP 再接続は走らない
    await cdp.disconnect();
    const connectAttemptsWhileFrozen = cdp.connectAttempts;
    clock.advanceByMs(10_000);
    await flushAsyncWork();
    expect(cdp.connectAttempts).toBe(connectAttemptsWhileFrozen);

    // 未接続のまま resumeTree すると再接続がスケジュールされ、connectCdpAndInitialize で一括自己修復される
    await browser.resumeTree();
    clock.advanceByMs(2_000);
    await flushAsyncWork();
    expect(cdp.windowBounds.at(-1)).toEqual({ left: 0, top: 0, width: 960, height: 640 });
    expect(cdp.initScripts.length).toBeGreaterThanOrEqual(1);
    expect(cdp.userAgentOverrides.some((p) => p.userAgent.includes("Android"))).toBe(true);

    // 2. 接続済み状態での凍結・変更・復帰でも遅延適用され、変更無し時は不要な CDP 呼び出しをしない
    cdp.windowBounds.length = 0;
    cdp.initScripts.length = 0;
    const freeze2 = browser.freezeTree();
    await flushAsyncWork();
    freezeGate.release?.();
    await freeze2;
    await browser.resizeViewport({ width: 800, height: 600 });
    await browser.setDisplayScale(80);
    await browser.resumeTree();
    expect(cdp.windowBounds).toEqual([{ left: 0, top: 0, width: 800, height: 600 }]);
    expect(cdp.initScripts).toHaveLength(1);

    const freeze3 = browser.freezeTree();
    await flushAsyncWork();
    freezeGate.release?.();
    await freeze3;
    await browser.resumeTree();
    expect(cdp.windowBounds).toHaveLength(1);

    // 3. freezeTree が失敗した場合は元の RUNNING へロールバックされ、以後の resizeViewport が正常に CDP へ届く
    failNextFreeze = true;
    await expect(browser.freezeTree()).rejects.toThrow("SIGSTOP_FAILED");
    await browser.resizeViewport({ width: 1024, height: 576 });
    expect(cdp.windowBounds.at(-1)).toEqual({ left: 0, top: 0, width: 1024, height: 576 });

    await browser.stop();
  });

  it("resumeTree 時の遅延 setWindowBounds 失敗で電源遷移を破綻させず再接続自己修復へ委譲し、restartBrowser は凍結 Chrome への遅延 CDP 適用をスキップして復旧する", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock(1_700_000_000_000);
    const processRunner = new FakeProcessRunner();
    const processTree = new FakeProcessTreeController();
    const cdp = new FakeCdpClient();
    let failWindowBoundsOnce = false;
    let failWindowBoundsUntilDisconnect = false;
    const origSetWindowBounds = cdp.setWindowBounds.bind(cdp);
    const origDisconnect = cdp.disconnect.bind(cdp);
    const failingCdp: CdpClientPort = Object.assign(cdp, {
      setWindowBounds: async (dims: AlignedDimensions) => {
        if (failWindowBoundsOnce) {
          failWindowBoundsOnce = false;
          throw new Error("CDP_TARGET_CRASHED");
        }
        if (failWindowBoundsUntilDisconnect) {
          throw new Error("CDP_FROZEN_OR_DEAD");
        }
        await origSetWindowBounds(dims);
      },
      disconnect: async () => {
        failWindowBoundsUntilDisconnect = false;
        await origDisconnect();
      },
    });

    const gpuProbe = new FakeGpuHardwareProbe();
    gpuProbe.driRenderNodes = [{ path: "/dev/dri/renderD128", vendorId: "0x8086" }];
    gpuProbe.vaapiProbeHandler = async () => true;

    const container = createAppContainer(makeEnv(dataDir), {
      clock,
      processRunner,
      processTree,
      cdp: failingCdp,
      gpuProbe,
    });
    await container.coordinator.initialize();
    await container.coordinator.completeSetup({ pin: "1234" });

    try {
      const socket = createFakeTransport("ws-p");
      container.coordinator.handleWsOpen(socket);
      await container.coordinator.handleWsBinaryMessage(
        "ws-p",
        encodeAuthFrame({ kind: "PRIMARY_PIN", pin: "1234" }),
      );
      expect(container.power.getStatus().state).toBe("ACTIVE");

      // BUFFER_HOLD 中に寸法変更を保留し、resume 時の setWindowBounds だけ失敗させても ACTIVE 復帰は成功する
      await container.power.enterBufferHold();
      await container.browser.resizeViewport({ width: 960, height: 640 });
      failWindowBoundsOnce = true;
      const exited = await container.power.exitBufferHold("RESET");
      expect(exited).toMatchObject({ ok: true, state: "ACTIVE" });

      // 再接続タイマーにより connectCdpAndInitialize が走り目標寸法が回復適用される
      clock.advanceByMs(2_000);
      await flushAsyncWork();
      expect(cdp.windowBounds.at(-1)).toEqual({ left: 0, top: 0, width: 960, height: 640 });

      // SLEEP_PAUSED 中に保留寸法かつ setWindowBounds 失敗状態でも、restartBrowser は不要な遅延 CDP を呼ばず ACTIVE へ復旧する
      await container.power.sleep();
      await container.browser.resizeViewport({ width: 1024, height: 640 });
      failWindowBoundsUntilDisconnect = true;
      const restarted = await container.power.restartBrowser();
      expect(restarted).toMatchObject({ ok: true, state: "ACTIVE" });
      expect(failWindowBoundsUntilDisconnect).toBe(false);
      expect(cdp.windowBounds.at(-1)).toEqual({ left: 0, top: 0, width: 1024, height: 640 });
    } finally {
      await container.dispose();
    }
  });

  it("未起動状態からの restartBrowser が起動失敗しても RUNNING へ誤遷移せず、stop 完了後の IDLE 復帰により後続 start が実行できる", async () => {
    const { browser, processRunner } = await createBrowserServiceHarness();
    const originalSpawn = processRunner.spawn.bind(processRunner);
    let failNextChromeSpawn = true;
    processRunner.spawn = (options) => {
      if (failNextChromeSpawn && options.command.includes("chrom")) {
        failNextChromeSpawn = false;
        throw new Error("CHROME_SPAWN_FAILED");
      }
      return originalSpawn(options);
    };

    await expect(browser.restartBrowser()).rejects.toThrow("CHROME_SPAWN_FAILED");

    const spawnsBeforeStart = processRunner.spawnCalls.length;
    await browser.start();
    expect(processRunner.spawnCalls.length).toBeGreaterThan(spawnsBeforeStart);

    // stop() 完了後は IDLE へ戻るため、再度 start() / restartBrowser() が正常動作する
    await browser.stop();
    const spawnsAfterStop = processRunner.spawnCalls.length;
    await browser.start();
    expect(processRunner.spawnCalls.length).toBeGreaterThan(spawnsAfterStop);
    await browser.stop();
  });
});

describe("仕様 10 AC-10 非 ACTIVE 時のリサイズ・maxSize 変更における電源／ストリーミング状態整合と直列化", () => {
  it("BUFFER_HOLD / SLEEP_PAUSED 中のリサイズ・maxSize 変更は epoch 進行や STREAM_RESET を起こさず、enterBufferHold 遷移中の並行変更とも直列化される", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock(1_700_000_000_000);
    const processRunner = new FakeProcessRunner();
    const baseTree = new FakeProcessTreeController();
    const holdGate: { release: (() => void) | null } = { release: null };
    let deferNextFreeze = false;
    const processTree: ProcessTreeController = {
      collectDescendants: (pid) => baseTree.collectDescendants(pid),
      freezeTree: async (pid) => {
        if (deferNextFreeze) {
          deferNextFreeze = false;
          await new Promise<void>((resolve) => {
            holdGate.release = resolve;
          });
        }
        await baseTree.freezeTree(pid);
      },
      resumeTree: (pid) => baseTree.resumeTree(pid),
    };
    const cdp = new FakeCdpClient();
    const gpuProbe = new FakeGpuHardwareProbe();
    gpuProbe.driRenderNodes = [{ path: "/dev/dri/renderD128", vendorId: "0x8086" }];
    gpuProbe.vaapiProbeHandler = async () => true;

    const container = createAppContainer(makeEnv(dataDir), {
      clock,
      jsonStore: new FakeAtomicJsonStore(),
      processRunner,
      processTree,
      cdp,
      gpuProbe,
    });
    await container.coordinator.initialize();
    await container.coordinator.completeSetup({ pin: "1234", serverPreset: "high" });

    try {
      const socket = createFakeTransport("ws-p");
      container.coordinator.handleWsOpen(socket);
      await container.coordinator.handleWsBinaryMessage(
        "ws-p",
        encodeAuthFrame({ kind: "PRIMARY_PIN", pin: "1234" }),
      );
      expect(container.power.getStatus().state).toBe("ACTIVE");

      // ACTIVE 中にデバウンス保留中のリサイズを入れ、maxSize 更新でキャンセルされることを確認
      await container.coordinator.handleWsBinaryMessage(
        "ws-p",
        encodeResizeFrame({ width: 1710, height: 941, dprX100: 200 }),
      );
      clock.advanceByMs(PROTOCOL_TIMING.serverResizeDebounceMs / 2);
      const epochBeforeRealign = container.encoder.getCurrentEpoch();
      const realignPromise = container.coordinator.updateSettings({
        stream: { preset: "custom", maxSize: 1280 },
      });
      await flushAsyncWork();
      clock.advanceByMs(200);
      await realignPromise;
      expect(container.encoder.getCurrentEpoch()).toBe(epochBeforeRealign + 1);
      expect(container.browser.getCurrentViewport()).toEqual({ width: 1280, height: 704 });

      // 残りデバウンス時間が経過しても旧 maxSize=1920 の寸法で上書きされない
      clock.advanceByMs(PROTOCOL_TIMING.serverResizeDebounceMs);
      await flushAsyncWork();
      expect(container.browser.getCurrentViewport()).toEqual({ width: 1280, height: 704 });

      // enterBufferHold() が freezeTree() で待機中（power.state はまだ ACTIVE）に maxSize=960 を投入しても
      // PowerService.runSerialized により直列化され、BUFFER_HOLD 完了後に処理されるため epoch 進行や CDP 呼び出しが起きない
      cdp.windowBounds.length = 0;
      deferNextFreeze = true;
      const holdPromise = container.power.enterBufferHold();
      await flushAsyncWork();
      expect(container.power.getStatus().state).toBe("ACTIVE");

      const epochBeforeHoldResize = container.encoder.getCurrentEpoch();
      const updatePromise = container.coordinator.updateSettings({
        stream: { preset: "custom", maxSize: 960 },
      });
      await flushAsyncWork();
      // enterBufferHold の完了前は updateSettings が resize を割り込ませない
      expect(container.encoder.getCurrentEpoch()).toBe(epochBeforeHoldResize);

      holdGate.release?.();
      await holdPromise;
      await updatePromise;

      expect(container.power.getStatus().state).toBe("BUFFER_HOLD");
      expect(container.streaming.getState().kind).toBe("BUFFER_HOLD");
      expect(container.encoder.getCurrentEpoch()).toBe(epochBeforeHoldResize);
      expect(container.browser.getCurrentViewport()).toEqual({ width: 960, height: 528 });
      expect(cdp.windowBounds).toEqual([]);

      // SLEEP_PAUSED 中の RESIZE も STANDBY と epoch を維持し、凍結中 CDP 呼び出しを抑止する
      await container.power.sleep();
      const sleepEpoch = container.encoder.getCurrentEpoch();
      await container.coordinator.handleWsBinaryMessage(
        "ws-p",
        encodeResizeFrame({ width: 773, height: 553, dprX100: 153 }),
      );
      clock.advanceByMs(PROTOCOL_TIMING.serverResizeDebounceMs);
      await flushAsyncWork();

      expect(container.power.getStatus().state).toBe("SLEEP_PAUSED");
      expect(container.streaming.getState().kind).toBe("STANDBY");
      expect(container.encoder.getCurrentEpoch()).toBe(sleepEpoch);
      expect(container.browser.getCurrentViewport()).toEqual({ width: 960, height: 686 });
      expect(cdp.windowBounds).toEqual([]);
    } finally {
      await container.dispose();
    }
  });
});
