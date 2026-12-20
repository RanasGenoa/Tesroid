import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type AlignedDimensions,
  encodeResizeFrame,
  PROTOCOL_TIMING,
  STREAM_EPOCH_INITIAL,
} from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import type { BrowserControlPort } from "../../src/domains/browser/ports.js";
import { EncoderService } from "../../src/domains/encoder/encoder-service.js";
import type { EncoderControlPort, GpuHardwareProbePort } from "../../src/domains/encoder/ports.js";
import { SettingsService } from "../../src/domains/settings/settings-service.js";
import { NodeAtomicJsonStore } from "../../src/infra/atomic-store.js";
import { SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import { FakeClock, FakeProcessRunner } from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDataDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-maxsize-sync-"));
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

function createFakeBrowser(initial: AlignedDimensions = { width: 1280, height: 720 }): {
  port: BrowserControlPort;
  viewportCalls: AlignedDimensions[];
} {
  let current = initial;
  const viewportCalls: AlignedDimensions[] = [];
  const notUsed = (): never => {
    throw new Error("UNEXPECTED_CALL");
  };
  return {
    viewportCalls,
    port: {
      start: async () => {},
      stop: async () => {},
      freezeTree: async () => {},
      resumeTree: async () => {},
      restartBrowser: async () => {},
      setMonitoringPaused: () => {},
      getCurrentPageInfo: () => ({ url: null, title: null }),
      navigate: notUsed,
      goBack: notUsed,
      goForward: notUsed,
      reload: notUsed,
      toggleFullscreen: notUsed,
      setDisplayScale: async () => {},
      applyUserAgentSettings: async () => {},
      resizeViewport: async (dimensions) => {
        current = dimensions;
        viewportCalls.push(dimensions);
      },
      getCurrentViewport: () => current,
      injectTouch: notUsed,
      injectText: notUsed,
      injectKey: notUsed,
    },
  };
}

function createTrackingEncoder(): {
  port: EncoderControlPort;
  reconfigureCalls: AlignedDimensions[];
  applyCalls: Array<{ videoChanged: boolean; audioChanged: boolean; dimensionsChanged: boolean }>;
} {
  const reconfigureCalls: AlignedDimensions[] = [];
  const applyCalls: Array<{
    videoChanged: boolean;
    audioChanged: boolean;
    dimensionsChanged: boolean;
  }> = [];
  const notUsed = (): never => {
    throw new Error("UNEXPECTED_CALL");
  };
  return {
    reconfigureCalls,
    applyCalls,
    port: {
      ensureDualRunning: async () => {},
      stopAll: async () => {},
      advanceEpochAndResetClock: () => STREAM_EPOCH_INITIAL,
      pauseWithTimelineComp: async () => {},
      clearTimelineComp: () => {},
      getCurrentEpoch: () => STREAM_EPOCH_INITIAL,
      detectBackend: async () => ({
        backend: "vaapi",
        vaapiDevice: "/dev/dri/renderD128",
        vaapiDriver: "iHD",
        reason: "fake:vaapi",
      }),
      getActiveBackend: () => "vaapi",
      getRenderNode: () => "/dev/dri/renderD128",
      getVaapiDriver: () => "iHD",
      getHealthStatus: notUsed,
      reconfigureDimensions: async (dims) => {
        reconfigureCalls.push(dims);
      },
      applySettingsUpdate: async (update) => {
        applyCalls.push(update);
      },
      restartVideoOnly: notUsed,
      restartAudioOnly: notUsed,
      reemitCachedAudioConfig: () => {},
      subscribePackets: () => () => {},
    },
  };
}

function createVaapiProbe(): GpuHardwareProbePort {
  return {
    findDriRenderNodes: async () => [{ path: "/dev/dri/renderD128", vendorId: "0x8086" }],
    hasNvidiaDevice: async () => false,
    hasWslDxgDevice: async () => false,
    probeNvenc: async () => false,
    probeVaapiEncode: async () => true,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("仕様 05 AC-13 (maxSize と他映像設定の同時更新における確実な反映と VAAPI フラグ同期)", () => {
  it("maxSize と fps/videoBitrate を同時変更して実効寸法が変わらない場合でも applySettingsUpdate が呼ばれる", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock(1_700_000_000_000);
    const browser = createFakeBrowser({ width: 1280, height: 720 });
    const encoder = createTrackingEncoder();
    const container = createAppContainer(makeEnv(dataDir), {
      clock,
      browser: browser.port,
      encoder: encoder.port,
    });
    await container.coordinator.initialize();
    await container.coordinator.completeSetup({ pin: "1234", serverPreset: "high" });

    try {
      // プライマリ接続で 1280x720 のビューポートを適用済みにする（maxSize=1920 なので実効寸法は 1280x720）
      const auth = await container.session.authenticatePrimaryPin(
        {
          id: "ws-p",
          sendBinary: () => {},
          getBufferedAmount: () => 0,
          close: () => {},
        },
        "1234",
      );
      expect(auth.ok).toBe(true);
      await container.coordinator.handleWsBinaryMessage(
        "ws-p",
        encodeResizeFrame({ width: 1280, height: 720, dprX100: 100 }),
      );
      clock.advanceByMs(PROTOCOL_TIMING.serverResizeDebounceMs);
      await Promise.resolve();
      await Promise.resolve();

      browser.viewportCalls.length = 0;
      encoder.reconfigureCalls.length = 0;
      encoder.applyCalls.length = 0;

      // maxSize を 1920 -> 1440 に変えつつ fps=60, videoBitrate=1_500_000 を同時変更。
      // 生ビューポート 1280x720 のため実効寸法は 1280x720 のまま変わらない。
      await container.coordinator.updateSettings({
        stream: {
          preset: "custom",
          maxSize: 1440,
          fps: 60,
          videoBitrate: 1_500_000,
        },
      });

      expect(browser.viewportCalls).toEqual([]);
      expect(encoder.reconfigureCalls).toEqual([]);
      expect(encoder.applyCalls).toEqual([
        { videoChanged: true, audioChanged: false, dimensionsChanged: false },
      ]);
    } finally {
      await container.dispose();
    }
  });

  it("reconfigureDimensions および applySettingsUpdate の双方で最新の vaapi.lowPower / gpuColorConvert が即座に FFmpeg 引数へ反映される", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock(1_700_000_000_000);
    const settings = new SettingsService({
      store: new NodeAtomicJsonStore(),
      filePath: path.join(dataDir, "settings.json"),
    });
    await settings.load();
    await settings.completeSetup({
      pinHash: "$2a$10$dummyhashdummyhashdummyhashdummyhashdummyhashdummyha",
      timezone: "Asia/Tokyo",
      streamPatch: {
        preset: "custom",
        maxSize: 1280,
        vaapi: { compressionLevel: 7, lowPower: false, gpuColorConvert: true },
      },
    });

    const runner = new FakeProcessRunner();
    const encoder = new EncoderService({
      clock,
      settings,
      processRunner: runner,
      gpuProbe: createVaapiProbe(),
      mode: "vaapi",
      display: ":99",
      pulseSocketPath: "/tmp/pulse.sock",
      explicitVaapiDevice: "/dev/dri/renderD128",
      explicitVaapiDriver: "iHD",
    });

    await encoder.detectBackend();
    await encoder.ensureDualRunning();

    // vaapi.lowPower=true, gpuColorConvert=false へ更新して reconfigureDimensions を実行
    await settings.updateSettings(
      {
        stream: {
          preset: "custom",
          maxSize: 960,
          vaapi: { lowPower: true, gpuColorConvert: false },
        },
      },
      { backend: "vaapi" },
    );
    const flushMicrotasks = async (): Promise<void> => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };

    const spawnsBeforeReconfig = runner.spawnCalls.length;
    const reconfigPromise = encoder.reconfigureDimensions({ width: 960, height: 540 });
    await flushMicrotasks();
    clock.advanceByMs(200);
    await reconfigPromise;

    const reconfigVideo = runner.spawnCalls
      .slice(spawnsBeforeReconfig)
      .find((p) => p.args.includes("h264_vaapi"));
    expect(reconfigVideo).toBeDefined();
    expect(reconfigVideo?.args).toContain("-low_power");
    expect(reconfigVideo?.args.some((arg) => arg.includes("scale_vaapi"))).toBe(false);

    // 続けて lowPower=false, gpuColorConvert=true へ戻して applySettingsUpdate を実行（1拍遅れずに反映されること）
    await settings.updateSettings(
      {
        stream: {
          preset: "custom",
          vaapi: { lowPower: false, gpuColorConvert: true },
        },
      },
      { backend: "vaapi" },
    );
    const spawnsBeforeApply = runner.spawnCalls.length;
    const applyPromise = encoder.applySettingsUpdate({
      videoChanged: true,
      audioChanged: false,
      dimensionsChanged: false,
    });
    await flushMicrotasks();
    clock.advanceByMs(200);
    await applyPromise;

    const applyVideo = runner.spawnCalls
      .slice(spawnsBeforeApply)
      .find((p) => p.args.includes("h264_vaapi"));
    expect(applyVideo).toBeDefined();
    expect(applyVideo?.args).not.toContain("-low_power");
    expect(applyVideo?.args.some((arg) => arg.includes("scale_vaapi"))).toBe(true);

    await encoder.stopAll();
  });

  it("maxSize 再アライン中にブラウザ側が失敗しても同時変更された他映像設定の applySettingsUpdate はスキップされない", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock(1_700_000_000_000);
    const browser = createFakeBrowser({ width: 1280, height: 720 });
    const failingBrowser: BrowserControlPort = {
      ...browser.port,
      resizeViewport: async () => {
        throw new Error("CDP_WINDOW_BOUNDS_FAILED");
      },
    };
    const encoder = createTrackingEncoder();
    const container = createAppContainer(makeEnv(dataDir), {
      clock,
      browser: failingBrowser,
      encoder: encoder.port,
    });
    await container.coordinator.initialize();
    await container.coordinator.completeSetup({ pin: "1234", serverPreset: "high" });

    try {
      encoder.reconfigureCalls.length = 0;
      encoder.applyCalls.length = 0;

      // maxSize を 1920 -> 960 に変えつつ fps=60 を同時変更。
      // browser.resizeViewport が例外を投げても、エンコーダへの映像設定反映は落ちないこと。
      await container.coordinator.updateSettings({
        stream: {
          preset: "custom",
          maxSize: 960,
          fps: 60,
        },
      });

      expect(encoder.reconfigureCalls).toEqual([]);
      expect(encoder.applyCalls).toEqual([
        { videoChanged: true, audioChanged: false, dimensionsChanged: false },
      ]);
    } finally {
      await container.dispose();
    }
  });
});
