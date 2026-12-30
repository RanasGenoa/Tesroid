import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  decodeServerControlFrame,
  encodeAuthFrame,
  type ServerControlMessage,
  STREAM_EPOCH_INITIAL,
  type SystemStatusResponse,
} from "@tesroid/shared";
import bcrypt from "bcryptjs";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createAppContainer } from "../../src/app/container.js";
import type { BrowserControlPort } from "../../src/domains/browser/ports.js";
import type { EncoderControlPort } from "../../src/domains/encoder/ports.js";
import { NodeTelemetryHttpClient, parseServerEnv } from "../../src/infra/index.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-v2-compat-"));
  tempDirs.push(dir);
  return dir;
}

function makeFakeBrowser(): BrowserControlPort {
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
    getCurrentViewport: () => ({ width: 1280, height: 720 }),
    injectTouch: async () => {},
    injectText: async () => {},
    injectKey: async () => {},
  };
}

function makeFakeEncoder(): EncoderControlPort {
  let epoch = STREAM_EPOCH_INITIAL;
  return {
    ensureDualRunning: async () => {},
    stopAll: async () => {},
    advanceEpochAndResetClock: () => {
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
      running: false,
      backend: "software",
      mode: "auto",
      compressionLevel: 7,
      x264Preset: "veryfast",
      vaapiDriver: null,
      lastFallbackReason: null,
      lastFallbackAt: null,
      captureResolution: { width: 1280, height: 720 },
      encodeResolution: { width: 1280, height: 720 },
    }),
    reconfigureDimensions: async () => {},
    applySettingsUpdate: async () => {},
    restartVideoOnly: async () => {},
    restartAudioOnly: async () => {},
    reemitCachedAudioConfig: () => {},
    subscribePackets: () => () => {},
  };
}

function toUint8Array(raw: WebSocket.RawData): Uint8Array {
  if (raw instanceof Uint8Array) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw);
  }
  const merged = Buffer.concat(raw);
  return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("仕様 08 AC-17 V2 構成（既定 WebSocket・Cloudflare 転送ヘッダー）からのアップデート互換性", () => {
  it("preserves WebSocket transport, skips WebRTC signaling, keeps telemetry off by default, and supports auth + consent behind Cloudflare headers", async () => {
    const dataDir = await makeTempDir();
    const pinHash = await bcrypt.hash("1234", 4);
    await fs.writeFile(
      path.join(dataDir, "settings.json"),
      JSON.stringify({
        isSetupCompleted: true,
        pinHash,
        timezone: "Asia/Tokyo",
        stream: {
          fps: 30,
          videoBitrate: 1_000_000,
          audioBitrate: 128_000,
          maxSize: 1_280,
          preset: "balanced",
          x264Preset: "veryfast",
          vaapi: { compressionLevel: 7, lowPower: false, gpuColorConvert: false },
          clientProfile: {
            active: "standard",
            custom: { scale: 1, allowedFps: [24, 30, 60] },
          },
          displayScale: 100,
          targetBufferMs: 10_000,
          autoSleepMinutes: 5,
          telemetryEnabled: false,
        },
        favorites: [
          { id: "youtube", title: "YouTube", url: "https://www.youtube.com" },
          { id: "tver", title: "TVer", url: "https://tver.jp" },
        ],
      }),
      "utf8",
    );

    let telemetryFetchCalls = 0;
    const env = parseServerEnv({
      DATA_DIR: dataDir,
      PORT: "0",
    });
    const container = createAppContainer(env, {
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
      telemetryHttpClient: new NodeTelemetryHttpClient({
        endpointUrl: "https://telemetry.example.workers.dev",
        fetchFn: async () => {
          telemetryFetchCalls += 1;
          throw new Error("Unexpected external telemetry request");
        },
      }),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);
    const cfHeaders = {
      "cf-connecting-ip": "203.0.113.50",
      "x-forwarded-for": "203.0.113.50",
    };

    try {
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const port = new URL(address).port;

      const statusRes = await app.inject({
        method: "GET",
        url: "/api/status",
        headers: cfHeaders,
        remoteAddress: "127.0.0.1",
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json() as SystemStatusResponse).toMatchObject({
        isSetupCompleted: true,
        legacyDataDetected: false,
        transportMode: "ws",
        requestViaRelay: false,
        webrtcTurnConfigured: false,
        appVersion: "3.0.0",
      });

      const signalRes = await app.inject({
        method: "POST",
        url: "/api/webrtc/signal",
        headers: cfHeaders,
        remoteAddress: "127.0.0.1",
        payload: { type: "offer", sdp: "v=0\r\n" },
      });
      expect(signalRes.statusCode).toBe(404);

      const unauthTelemetryRes = await app.inject({
        method: "GET",
        url: "/api/telemetry/reporting/status",
        headers: cfHeaders,
        remoteAddress: "127.0.0.1",
      });
      expect(unauthTelemetryRes.statusCode).toBe(401);

      const authToken = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: cfHeaders });
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("WebSocket auth handshake timed out"));
        }, 5_000);

        ws.on("message", (raw) => {
          const decoded: ServerControlMessage | null = decodeServerControlFrame(toUint8Array(raw));
          if (decoded === null) {
            return;
          }
          if (decoded.type === "AUTH_REQUIRED") {
            ws.send(encodeAuthFrame({ kind: "PRIMARY_PIN", pin: "1234" }));
            return;
          }
          if (decoded.type === "AUTH_OK") {
            clearTimeout(timer);
            expect(decoded.role).toBe("PRIMARY");
            ws.close(1000);
            resolve(decoded.token);
            return;
          }
          if (decoded.type === "AUTH_FAILED") {
            clearTimeout(timer);
            ws.close();
            reject(new Error(`Unexpected AUTH_FAILED: ${decoded.reason}`));
          }
        });
        ws.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      const authHeaders = {
        ...cfHeaders,
        authorization: `Bearer ${authToken}`,
      };
      const telemetryStatusRes = await app.inject({
        method: "GET",
        url: "/api/telemetry/reporting/status",
        headers: authHeaders,
        remoteAddress: "127.0.0.1",
      });
      expect(telemetryStatusRes.statusCode).toBe(200);
      expect(telemetryStatusRes.json()).toMatchObject({
        enabled: false,
        consentDecided: false,
        forcedOff: false,
        effectiveEnabled: false,
      });

      const declineRes = await app.inject({
        method: "PUT",
        url: "/api/telemetry/reporting",
        headers: authHeaders,
        remoteAddress: "127.0.0.1",
        payload: { enabled: false },
      });
      expect(declineRes.statusCode).toBe(200);
      expect(declineRes.json()).toMatchObject({
        enabled: false,
        consentDecided: true,
        effectiveEnabled: false,
      });

      expect(await container.telemetryReportingConfig.loadConfig()).toEqual({
        enabled: false,
        consentDecided: true,
      });
      expect(telemetryFetchCalls).toBe(0);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});
