import {
  type AlignedDimensions,
  createInitialStreamingState,
  type PowerState,
  PROTOCOL_TIMING,
  type StreamingState,
} from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import { ResizeController } from "../../src/app/coordinator-resize.js";
import { BrowserService } from "../../src/domains/browser/browser-service.js";
import { BrowserInputRouter } from "../../src/domains/browser/input-router.js";
import type { BrowserControlPort } from "../../src/domains/browser/ports.js";
import type { EncoderControlPort } from "../../src/domains/encoder/ports.js";
import type { PowerControllerPort } from "../../src/domains/power/ports.js";
import type { SessionServicePort } from "../../src/domains/session/ports.js";
import { SettingsService } from "../../src/domains/settings/settings-service.js";
import type { StreamingControlPort } from "../../src/domains/streaming/ports.js";
import { NodeProcessTreeController } from "../../src/infra/process.js";
import {
  FakeAtomicJsonStore,
  FakeCdpClient,
  FakeClock,
  FakeProcessRunner,
} from "../helpers/fakes.js";

async function createBrowserServiceHarness() {
  const clock = new FakeClock();
  const settings = new SettingsService({
    store: new FakeAtomicJsonStore(),
    filePath: "/tmp/tesroid-resize-hold-settings.json",
  });
  await settings.load();

  const processRunner = new FakeProcessRunner();
  const processTree = new NodeProcessTreeController({ processRunner });
  const cdp = new FakeCdpClient();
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

  return { browser, cdp, processRunner };
}

function createResizeControllerHarness(initialPowerState: PowerState) {
  const clock = new FakeClock();
  let powerState: PowerState = initialPowerState;
  let currentViewport: AlignedDimensions = { width: 1280, height: 720 };
  let epoch = 1;
  let streamingState: StreamingState =
    initialPowerState === "BUFFER_HOLD"
      ? { kind: "BUFFER_HOLD", streamEpoch: 1, holdSinceMs: 100 }
      : initialPowerState === "ACTIVE"
        ? { kind: "LIVE", streamEpoch: 1 }
        : createInitialStreamingState();

  const browserResizes: AlignedDimensions[] = [];
  const encoderReconfigs: AlignedDimensions[] = [];
  const streamResets: number[] = [];
  let clearFeedbackCount = 0;

  const browser = {
    resizeViewport: async (dims: AlignedDimensions) => {
      currentViewport = dims;
      browserResizes.push(dims);
    },
    getCurrentViewport: () => currentViewport,
  } as unknown as BrowserControlPort;

  const encoder = {
    advanceEpochAndResetClock: () => {
      epoch += 1;
      return epoch;
    },
    reconfigureDimensions: async (dims: AlignedDimensions) => {
      encoderReconfigs.push(dims);
    },
  } as unknown as EncoderControlPort;

  const session = {
    clearPrimaryFeedback: () => {
      clearFeedbackCount += 1;
    },
  } as unknown as SessionServicePort;

  const streaming = {
    handleStreamReset: (newEpoch: number) => {
      streamResets.push(newEpoch);
      streamingState = { kind: "LIVE", streamEpoch: newEpoch };
    },
    getState: () => streamingState,
  } as unknown as StreamingControlPort;

  const power = {
    getStatus: () => ({
      state: powerState,
      streamEpoch: epoch,
      currentUrl: null,
      currentTitle: null,
      updatedAtMs: clock.nowMs(),
    }),
  } as unknown as PowerControllerPort;

  const controller = new ResizeController({
    clock,
    browser,
    encoder,
    streaming,
    session,
    power,
  });

  return {
    clock,
    controller,
    setPowerState: (next: PowerState) => {
      powerState = next;
    },
    getEpoch: () => epoch,
    getStreamingState: () => streamingState,
    browserResizes,
    encoderReconfigs,
    streamResets,
    getClearFeedbackCount: () => clearFeedbackCount,
  };
}

describe("仕様 10 AC-08 BUFFER_HOLD / SLEEP_PAUSED 中のリサイズ・maxSize 変更の保留適用と状態整合", () => {
  it("freezeTree 中の resizeViewport は CDP setWindowBounds を呼ばず、resumeTree 時に目標寸法を遅延適用する", async () => {
    const { browser, cdp } = await createBrowserServiceHarness();

    await browser.freezeTree();
    await browser.resizeViewport({ width: 960, height: 640 });

    // 凍結中は CDP へ送出されず、保持寸法のみ更新される
    expect(browser.getCurrentViewport()).toEqual({ width: 960, height: 640 });
    expect(cdp.windowBounds).toEqual([]);

    // 復帰時に遅延していた最新寸法が CDP へ適用される
    await browser.resumeTree();
    expect(cdp.windowBounds).toEqual([{ left: 0, top: 0, width: 960, height: 640 }]);

    // 凍結中に寸法変更が無かった復帰では不要な CDP 呼び出しを行わない
    await browser.freezeTree();
    await browser.resumeTree();
    expect(cdp.windowBounds).toHaveLength(1);
  });

  it("未起動状態からの restartBrowser が起動失敗しても RUNNING へ誤遷移せず後続 start が実行できる", async () => {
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

    // 失敗後も IDLE へ戻っているため、後続の start() が早期リターンせずプロセス群を起動する
    const spawnsBeforeStart = processRunner.spawnCalls.length;
    await browser.start();
    expect(processRunner.spawnCalls.length).toBeGreaterThan(spawnsBeforeStart);
    await browser.stop();
  });

  it("BUFFER_HOLD 中のリサイズと maxSize 再アラインでは epoch 進行や STREAM_RESET を行わず、Power/Streaming の状態乖離を防ぐ", async () => {
    const harness = createResizeControllerHarness("BUFFER_HOLD");

    harness.controller.recordRawViewport(773, 553, 153);
    await harness.controller.realignToMaxSize(960);

    expect(harness.browserResizes).toEqual([{ width: 960, height: 686 }]);
    expect(harness.encoderReconfigs).toEqual([{ width: 960, height: 686 }]);
    expect(harness.streamResets).toEqual([]);
    expect(harness.getEpoch()).toBe(1);
    expect(harness.getStreamingState().kind).toBe("BUFFER_HOLD");
    expect(harness.getClearFeedbackCount()).toBe(0);
  });

  it("SLEEP_PAUSED 中のリサイズでは STANDBY と epoch を維持したまま目標寸法のみをブラウザ・エンコーダへ保持する", async () => {
    const harness = createResizeControllerHarness("SLEEP_PAUSED");

    const aligned = harness.controller.alignReported(773, 553, 153, 1280);
    harness.controller.schedule(aligned);
    harness.clock.advanceByMs(PROTOCOL_TIMING.serverResizeDebounceMs);
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.browserResizes).toEqual([aligned]);
    expect(harness.encoderReconfigs).toEqual([aligned]);
    expect(harness.streamResets).toEqual([]);
    expect(harness.getEpoch()).toBe(1);
    expect(harness.getStreamingState().kind).toBe("STANDBY");
  });

  it("ACTIVE 中のリサイズでは従来どおり epoch 進行・フィードバック初期化・STREAM_RESET・エンコーダ再構成を実行する", async () => {
    const harness = createResizeControllerHarness("ACTIVE");

    const aligned = harness.controller.alignReported(773, 553, 153, 1280);
    harness.controller.schedule(aligned);
    harness.clock.advanceByMs(PROTOCOL_TIMING.serverResizeDebounceMs);
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.browserResizes).toEqual([aligned]);
    expect(harness.encoderReconfigs).toEqual([aligned]);
    expect(harness.streamResets).toEqual([2]);
    expect(harness.getEpoch()).toBe(2);
    expect(harness.getClearFeedbackCount()).toBe(1);
  });

  it("realignToMaxSize は保留中のデバウンスリサイズをキャンセルし、旧 maxSize の寸法による後追い上書きを防ぐ", async () => {
    const harness = createResizeControllerHarness("ACTIVE");

    // クライアントが maxSize=1280 時点でリサイズを報告（400ms デバウンス保留中）
    harness.controller.recordRawViewport(1710, 941, 200);
    const oldAligned = harness.controller.alignReported(1710, 941, 200, 1280);
    harness.controller.schedule(oldAligned);

    // デバウンス完了前に設定変更で maxSize=960 へ更新
    harness.clock.advanceByMs(PROTOCOL_TIMING.serverResizeDebounceMs / 2);
    await harness.controller.realignToMaxSize(960);

    // 残りデバウンス時間が経過しても旧 maxSize=1280 寸法で上書きされない
    harness.clock.advanceByMs(PROTOCOL_TIMING.serverResizeDebounceMs);
    await Promise.resolve();
    await Promise.resolve();

    const expectedNew = harness.controller.alignReported(1710, 941, 200, 960);
    expect(harness.browserResizes).toEqual([expectedNew]);
    expect(harness.encoderReconfigs).toEqual([expectedNew]);
  });
});
