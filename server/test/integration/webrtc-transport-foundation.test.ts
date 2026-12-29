import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CHANNEL_ID,
  DC_DEFAULT_MAX_CHUNK_PAYLOAD,
  DC_HEADER_BYTES,
  decodeMediaFrame,
  decodeServerControlFrame,
  encodeAuthFrame,
  encodeMediaFrame,
  type ServerControlMessage,
  STREAM_EPOCH_INITIAL,
  VIDEO_FLAG,
  WS_CLOSE_CODE,
} from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  type WebRtcClientChannelLike,
  WebRtcClientTransport,
  type WsCloseEventInfo,
} from "../../../client/src/transport/index.js";
import { createAppContainer } from "../../src/app/container.js";
import type { BrowserControlPort } from "../../src/domains/browser/ports.js";
import type { EncoderControlPort } from "../../src/domains/encoder/ports.js";
import { parseServerEnv, SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import {
  attachWebRtcDataChannelToCoordinator,
  type WebRtcChannelReadyState,
  type WebRtcDataChannelLike,
} from "../../src/interfaces/transport/index.js";
import { FakeClock } from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class InMemoryChannelEndpoint implements WebRtcDataChannelLike, WebRtcClientChannelLike {
  readyState: WebRtcChannelReadyState = "open";
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((data: Uint8Array) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  peer: InMemoryChannelEndpoint | null = null;
  readonly sentChunkSizes: number[] = [];

  send(data: Uint8Array): void {
    if (this.readyState !== "open") return;
    if (data.byteLength > DC_HEADER_BYTES + DC_DEFAULT_MAX_CHUNK_PAYLOAD) {
      throw new RangeError(`Chunk exceeded DataChannel limit: ${data.byteLength}`);
    }
    this.sentChunkSizes.push(data.byteLength);
    const copy = new Uint8Array(data);
    this.peer?.onmessage?.(copy);
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.();
    if (this.peer !== null && this.peer.readyState !== "closed") {
      this.peer.readyState = "closed";
      this.peer.onclose?.();
    }
  }
}

function createInMemoryChannelPair(): {
  client: InMemoryChannelEndpoint;
  server: InMemoryChannelEndpoint;
} {
  const client = new InMemoryChannelEndpoint();
  const server = new InMemoryChannelEndpoint();
  client.peer = server;
  server.peer = client;
  return { client, server };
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
      backend: "vaapi",
      vaapiDevice: null,
      vaapiDriver: null,
      reason: "fake",
    }),
    getActiveBackend: () => "vaapi",
    getRenderNode: () => null,
    getVaapiDriver: () => null,
    getHealthStatus: () => ({
      running: false,
      backend: "vaapi",
      mode: "auto",
      compressionLevel: 7,
      x264Preset: null,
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
    structuredLogDir: null,
    trustProxy: "false",
    transportMode: "webrtc",
    webrtcSignalingUrl: null,
    webrtcIceServersJson: null,
    clientDistPath: path.join(dataDir, "dist"),
    bufferHoldExpireMinutes: SERVER_ENV_DEFAULTS.bufferHoldExpireMinutes,
    playbackBufferSeconds: SERVER_ENV_DEFAULTS.playbackBufferSeconds,
    playbackBufferMaxBytes: SERVER_ENV_DEFAULTS.playbackBufferMaxBytes,
    allowFileUrl: false,
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("仕様 03 AC-35 DataChannel アダプタ経由の既存配信・セッション奪取・輻輳バックプレッシャー等価性", () => {
  it("runs PIN auth, 256 KiB video frame round-trip, 4009 conflict, 1008 policy close, and bufferedAmount reporting over in-memory 16 KiB DataChannels", async () => {
    const dataDir = await makeTempDir("tesroid-webrtc-ac35-");
    const container = createAppContainer(makeEnv(dataDir), {
      clock: new FakeClock(),
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    await container.coordinator.completeSetup({ pin: "1234" });

    try {
      // Connect first primary client over in-memory 16 KiB DataChannel.
      const pair1 = createInMemoryChannelPair();
      const adapter1 = attachWebRtcDataChannelToCoordinator({
        connectionId: "rtc-1",
        channel: pair1.server,
        coordinator: container.coordinator,
        logger: container.logger,
      });

      const controls1: ServerControlMessage[] = [];
      const receivedMedia1: Uint8Array[] = [];
      const closes1: WsCloseEventInfo[] = [];
      const client1 = new WebRtcClientTransport({ createChannel: () => pair1.client });
      client1.connect("rtc://local/session-1", {
        onBinaryMessage: (data) => {
          if (data[0] === CHANNEL_ID.CONTROL_RESPONSE) {
            controls1.push(decodeServerControlFrame(data));
          } else {
            receivedMedia1.push(data);
          }
        },
        onClose: (info) => closes1.push(info),
      });

      expect(client1.sendBinary(encodeAuthFrame({ kind: "PRIMARY_PIN", pin: "1234" }))).toBe(true);
      await waitForCondition(() =>
        controls1.some((m) => m.type === "AUTH_OK" && m.role === "PRIMARY"),
      );
      expect(controls1.some((m) => m.type === "AUTH_OK" && m.role === "PRIMARY")).toBe(true);

      // 256 KiB H.264 video frame chunks cleanly within 16 KiB payload MTU and restores byte-exact.
      const videoPayload = new Uint8Array(256 * 1024);
      for (let i = 0; i < videoPayload.byteLength; i += 1) {
        videoPayload[i] = (i * 17) & 0xff;
      }
      const encodedVideo = encodeMediaFrame({
        channel: CHANNEL_ID.VIDEO,
        flags: VIDEO_FLAG.KEYFRAME,
        streamEpoch: 2,
        ptsUs: 1_234_567n,
        payload: videoPayload,
      });
      adapter1.sendBinary(encodedVideo);
      expect(pair1.server.sentChunkSizes.length).toBeGreaterThan(16);
      expect(receivedMedia1).toHaveLength(1);
      const decodedVideo = decodeMediaFrame(receivedMedia1[0] as Uint8Array);
      expect(decodedVideo.channel).toBe(CHANNEL_ID.VIDEO);
      expect(decodedVideo.flags).toBe(VIDEO_FLAG.KEYFRAME);
      expect(decodedVideo.streamEpoch).toBe(2);
      expect(decodedVideo.ptsUs).toBe(1_234_567n);
      expect(decodedVideo.payload).toEqual(videoPayload);

      // Backpressure bufferedAmount is faithfully propagated.
      pair1.server.bufferedAmount = 512_000;
      expect(adapter1.getBufferedAmount()).toBe(512_000);

      // Second client takes over PRIMARY -> first client receives terminal WS 4009.
      const pair2 = createInMemoryChannelPair();
      attachWebRtcDataChannelToCoordinator({
        connectionId: "rtc-2",
        channel: pair2.server,
        coordinator: container.coordinator,
        logger: container.logger,
      });
      const controls2: ServerControlMessage[] = [];
      const closes2: WsCloseEventInfo[] = [];
      const client2 = new WebRtcClientTransport({ createChannel: () => pair2.client });
      client2.connect("rtc://local/session-2", {
        onBinaryMessage: (data) => {
          if (data[0] === CHANNEL_ID.CONTROL_RESPONSE) {
            controls2.push(decodeServerControlFrame(data));
          }
        },
        onClose: (info) => closes2.push(info),
      });
      expect(client2.sendBinary(encodeAuthFrame({ kind: "PRIMARY_PIN", pin: "1234" }))).toBe(true);
      await waitForCondition(
        () =>
          controls2.some((m) => m.type === "AUTH_OK" && m.role === "PRIMARY") &&
          closes1.length === 1,
      );

      expect(controls2.some((m) => m.type === "AUTH_OK" && m.role === "PRIMARY")).toBe(true);
      expect(closes1).toHaveLength(1);
      expect(closes1[0]).toMatchObject({ code: WS_CLOSE_CODE.SESSION_CONFLICT, terminal: true });
      expect(client1.getStatus()).toBe("TERMINAL_CLOSED");

      // Lockout-equivalent closeAllWithPolicyViolation -> second client receives terminal WS 1008.
      container.session.closeAllWithPolicyViolation("Policy lockout");
      await waitForCondition(() => closes2.length === 1);
      expect(closes2).toHaveLength(1);
      expect(closes2[0]).toMatchObject({ code: WS_CLOSE_CODE.POLICY_VIOLATION, terminal: true });
      expect(client2.getStatus()).toBe("TERMINAL_CLOSED");

      // Server-initiated DEVICE_REVOKED (4401) propagates accurately to both client and server close callback.
      const pair3 = createInMemoryChannelPair();
      const serverCloseCodes: number[] = [];
      const adapter3 = attachWebRtcDataChannelToCoordinator({
        connectionId: "rtc-3",
        channel: pair3.server,
        coordinator: {
          handleWsOpen: (t) => container.coordinator.handleWsOpen(t),
          handleWsBinaryMessage: (id, d) => container.coordinator.handleWsBinaryMessage(id, d),
          handleWsClose: (_id, code) => {
            serverCloseCodes.push(code);
          },
        },
        logger: container.logger,
      });
      const closes3: WsCloseEventInfo[] = [];
      const client3 = new WebRtcClientTransport({ createChannel: () => pair3.client });
      client3.connect("rtc://local/session-3", {
        onBinaryMessage: () => {},
        onClose: (info) => closes3.push(info),
      });
      adapter3.close(WS_CLOSE_CODE.DEVICE_REVOKED, "Device revoked");
      await waitForCondition(() => closes3.length === 1 && serverCloseCodes.length === 1);
      expect(closes3).toHaveLength(1);
      expect(closes3[0]).toMatchObject({ code: WS_CLOSE_CODE.DEVICE_REVOKED, terminal: true });
      expect(serverCloseCodes).toEqual([WS_CLOSE_CODE.DEVICE_REVOKED]);
    } finally {
      await container.dispose();
    }
  });
});

describe("仕様 09 AC-09 TRANSPORT_MODE / WEBRTC_* 環境変数の厳密パースと既定 ws フォールバック", () => {
  it("parses TRANSPORT_MODE, WEBRTC_SIGNALING_URL, and WEBRTC_ICE_SERVERS strictly with safe defaults", () => {
    const empty = parseServerEnv({});
    expect(empty.transportMode).toBe("ws");
    expect(empty.webrtcSignalingUrl).toBeNull();
    expect(empty.webrtcIceServersJson).toBeNull();

    const invalid = parseServerEnv({
      TRANSPORT_MODE: "quic",
      WEBRTC_SIGNALING_URL: "ftp://invalid.example/sig",
      WEBRTC_ICE_SERVERS: '{"urls":"stun:stun.example:3478"}',
    });
    expect(invalid.transportMode).toBe("ws");
    expect(invalid.webrtcSignalingUrl).toBeNull();
    expect(invalid.webrtcIceServersJson).toBeNull();

    const brokenJson = parseServerEnv({
      TRANSPORT_MODE: "  ",
      WEBRTC_SIGNALING_URL: "not-a-url",
      WEBRTC_ICE_SERVERS: "[broken",
    });
    expect(brokenJson.transportMode).toBe("ws");
    expect(brokenJson.webrtcSignalingUrl).toBeNull();
    expect(brokenJson.webrtcIceServersJson).toBeNull();

    expect(parseServerEnv({ WEBRTC_ICE_SERVERS: "[123]" }).webrtcIceServersJson).toBeNull();
    expect(parseServerEnv({ WEBRTC_ICE_SERVERS: "[{}]" }).webrtcIceServersJson).toBeNull();
    expect(parseServerEnv({ WEBRTC_ICE_SERVERS: '[{"urls":[]}]' }).webrtcIceServersJson).toBeNull();
    expect(
      parseServerEnv({ WEBRTC_ICE_SERVERS: '[{"urls":"turn:turn.example:3478","credential":123}]' })
        .webrtcIceServersJson,
    ).toBeNull();

    const valid = parseServerEnv({
      TRANSPORT_MODE: " BOTH ",
      WEBRTC_SIGNALING_URL: "https://signal.example.test/ws",
      WEBRTC_ICE_SERVERS: '[{"urls":"stun:stun.example.test:3478"}]',
    });
    expect(valid.transportMode).toBe("both");
    expect(valid.webrtcSignalingUrl).toBe("https://signal.example.test/ws");
    expect(valid.webrtcIceServersJson).toBe('[{"urls":"stun:stun.example.test:3478"}]');

    expect(parseServerEnv({ TRANSPORT_MODE: "webrtc" }).transportMode).toBe("webrtc");
  });
});
