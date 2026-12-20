import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type HealthResponse,
  type PublicAppSettings,
  STREAM_EPOCH_INITIAL,
  type SystemStatusResponse,
} from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import type { EncoderControlPort, GpuHardwareProbePort } from "../../src/domains/encoder/ports.js";
import { SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import { FakeClock } from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDataDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-startup-enc-"));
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

function createNvencGpuProbeFake(): GpuHardwareProbePort {
  return {
    hasNvidiaDevice: async () => true,
    probeNvenc: async () => true,
    findDriRenderNodes: async () => [],
    probeVaapiEncode: async () => false,
    hasWslDxgDevice: async () => false,
  };
}

function createFailingDetectEncoderFake(): EncoderControlPort {
  const notUsed = (): never => {
    throw new Error("UNEXPECTED_CALL");
  };
  return {
    ensureDualRunning: notUsed,
    stopAll: async () => {},
    advanceEpochAndResetClock: () => STREAM_EPOCH_INITIAL,
    pauseWithTimelineComp: notUsed,
    clearTimelineComp: () => {},
    getCurrentEpoch: () => STREAM_EPOCH_INITIAL,
    detectBackend: async () => {
      throw new Error("probe failed during startup");
    },
    getActiveBackend: () => "software",
    getRenderNode: () => null,
    getVaapiDriver: () => null,
    getHealthStatus: () => ({
      running: false,
      backend: "software",
      mode: "auto",
      compressionLevel: null,
      x264Preset: "veryfast",
      vaapiDriver: null,
      lastFallbackReason: null,
      lastFallbackAt: null,
      captureResolution: { width: 1_280, height: 720 },
      encodeResolution: { width: 1_280, height: 720 },
    }),
    reconfigureDimensions: notUsed,
    applySettingsUpdate: async () => {},
    restartVideoOnly: notUsed,
    restartAudioOnly: notUsed,
    reemitCachedAudioConfig: () => {},
    subscribePackets: () => () => {},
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

describe("仕様 05 AC-12 サーバー起動時の先行バックエンド検出とプローブ失敗時の起動継続", () => {
  it("detects HW encoder backend during initialize before initial setup so /api/health and POST /api/setup observe the real backend", async () => {
    const dataDir = await makeTempDataDir();
    const container = createAppContainer(makeEnv(dataDir), {
      clock: new FakeClock(1_700_000_000_000),
      gpuProbe: createNvencGpuProbeFake(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const healthRes = await app.inject({ method: "GET", url: "/api/health" });
      expect(healthRes.statusCode).toBe(200);
      const health = healthRes.json() as HealthResponse;
      expect(health.powerState).toBe("STOPPED");
      expect(health.encoder.running).toBe(false);
      expect(health.encoder.backend).toBe("nvenc");

      const setupRes = await app.inject({
        method: "POST",
        url: "/api/setup",
        payload: {
          pin: "1234",
          serverPreset: "high",
          clientProfile: "lightweight",
        },
      });
      expect(setupRes.statusCode).toBe(200);
      const settings = setupRes.json() as PublicAppSettings;
      expect(settings.stream.preset).toBe("high");
      expect(settings.stream.maxSize).toBe(1_920);
      expect(settings.stream.clientProfile.active).toBe("lightweight");
    } finally {
      await app.close();
      await container.dispose();
    }
  });

  it("completes server initialization cleanly even when startup backend detection rejects", async () => {
    const dataDir = await makeTempDataDir();
    const container = createAppContainer(makeEnv(dataDir), {
      clock: new FakeClock(1_700_000_000_000),
      encoder: createFailingDetectEncoderFake(),
    });
    await expect(container.coordinator.initialize()).resolves.toBeUndefined();
    const app = createHttpServer(container);

    try {
      const statusRes = await app.inject({ method: "GET", url: "/api/status" });
      expect(statusRes.statusCode).toBe(200);
      const status = statusRes.json() as SystemStatusResponse;
      expect(status.isSetupCompleted).toBe(false);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});
