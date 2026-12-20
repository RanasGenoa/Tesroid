// coordinator 分割回帰ガード: interactive epoch reset 直列化（single-flight）の実測点。
// requestInteractiveEpochReset は PowerService.enqueue() を経由しないため、
// 同時呼び出しで single-flight がなければエンコーダ停止/起動が並行インターリーブし streamEpoch が二重進行する。

import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { STREAM_EPOCH_INITIAL } from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import type { BrowserControlPort } from "../../src/domains/browser/ports.js";
import type { EncoderControlPort, EncoderPacketListener } from "../../src/domains/encoder/ports.js";
import { SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import { FakeClock } from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDataDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-5b-guard-"));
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

function createBrowserFake(): BrowserControlPort {
  return {
    start: async () => {},
    stop: async () => {},
    freezeTree: async () => {},
    resumeTree: async () => {},
    restartBrowser: async () => {},
    setMonitoringPaused: () => {},
    getCurrentPageInfo: () => ({ url: null, title: null }),
    navigate: async () => {},
    goBack: async () => {},
    goForward: async () => {},
    reload: async () => {},
    toggleFullscreen: async () => {},
    setDisplayScale: async () => {},
    applyUserAgentSettings: async () => {},
    resizeViewport: async () => {},
    getCurrentViewport: () => ({ width: 1_280, height: 720 }),
    injectTouch: async () => {},
    injectText: async () => {},
    injectKey: async () => {},
  };
}

function createEncoderFake() {
  let epoch = STREAM_EPOCH_INITIAL;
  let stopCalls = 0;
  let ensureCalls = 0;
  let epochAdvances = 0;

  const port: EncoderControlPort = {
    ensureDualRunning: async () => {
      ensureCalls += 1;
    },
    stopAll: async () => {
      stopCalls += 1;
    },
    advanceEpochAndResetClock: () => {
      epochAdvances += 1;
      epoch += 1;
      return epoch;
    },
    pauseWithTimelineComp: async () => {},
    clearTimelineComp: () => {},
    getCurrentEpoch: () => epoch,
    detectBackend: async () => ({
      backend: "software",
      vaapiDevice: null,
      vaapiDriver: null,
      reason: "fake",
    }),
    getActiveBackend: () => "software",
    getRenderNode: () => null,
    getVaapiDriver: () => null,
    getHealthStatus: () => ({
      running: true,
      backend: "software",
      mode: "auto",
      compressionLevel: 7,
      x264Preset: null,
      vaapiDriver: null,
      lastFallbackReason: null,
      lastFallbackAt: null,
      captureResolution: { width: 1_280, height: 720 },
      encodeResolution: { width: 1_280, height: 720 },
    }),
    reconfigureDimensions: async () => {},
    applySettingsUpdate: async () => {},
    restartVideoOnly: async () => {},
    restartAudioOnly: async () => {},
    reemitCachedAudioConfig: () => {},
    subscribePackets: (_listener: EncoderPacketListener) => () => {},
  };

  return {
    port,
    stats: () => ({ stopCalls, ensureCalls, epochAdvances, epoch }),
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

describe("仕様 03 AC-12 interactive epoch reset 直列化回帰ガード", () => {
  it("同時 2 回の requestInteractiveEpochReset でエンコーダ停止/起動と epoch 進行が各 1 回に単一化される", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock(1_700_000_000_000);
    const encoderFake = createEncoderFake();
    const container = createAppContainer(makeEnv(dataDir), {
      clock,
      browser: createBrowserFake(),
      encoder: encoderFake.port,
    });
    try {
      await container.coordinator.initialize();

      const first = container.coordinator.requestInteractiveEpochReset(clock.nowMs());
      const second = container.coordinator.requestInteractiveEpochReset(clock.nowMs() + 10);
      await Promise.all([first, second]);

      const stats = encoderFake.stats();
      expect(stats.epochAdvances).toBe(1);
      expect(stats.stopCalls).toBe(1);
      expect(stats.ensureCalls).toBe(1);
      expect(container.encoder.getCurrentEpoch()).toBe(STREAM_EPOCH_INITIAL + 1);
    } finally {
      await container.dispose();
    }
  });
});
