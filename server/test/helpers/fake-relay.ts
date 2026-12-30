import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type RelayHttpRequestEnvelope,
  type RelayHttpResponseEnvelope,
  STREAM_EPOCH_INITIAL,
  type TransportMode,
} from "@tesroid/shared";
import type { RTCDataChannel } from "werift";
import { type WebSocket, WebSocketServer } from "ws";
import type { WebRtcClientChannelLike } from "../../../client/src/transport/index.js";
import type { BrowserControlPort } from "../../src/domains/browser/ports.js";
import type { EncoderControlPort } from "../../src/domains/encoder/ports.js";
import { SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import type { ServerLogEvent, ServerLogFields, StructuredLogger } from "../../src/infra/logger.js";
import type { WebRtcChannelReadyState } from "../../src/interfaces/transport/index.js";

const LOOPBACK_HOST = "127.0.0.1";
const noopAsync = async (): Promise<void> => {};

export class RecordingLogger implements StructuredLogger {
  readonly entries: Array<{ event: ServerLogEvent; fields: ServerLogFields }> = [];

  info(event: ServerLogEvent, fields: ServerLogFields): void {
    this.entries.push({ event, fields });
  }
}

export class FakeRelayServer {
  private readonly wss: WebSocketServer;
  readonly connections: Array<{
    readonly authHeader: string | undefined;
    readonly requestUrl: string | undefined;
    readonly socket: WebSocket;
  }> = [];
  private activeSocket: WebSocket | null = null;
  private readonly pending = new Map<string, (res: RelayHttpResponseEnvelope) => void>();

  private constructor(wss: WebSocketServer) {
    this.wss = wss;
    wss.on("connection", (socket, req) => {
      this.connections.push({
        authHeader: req.headers.authorization,
        requestUrl: req.url,
        socket,
      });
      this.activeSocket = socket;
      socket.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString()) as RelayHttpResponseEnvelope;
        const resolver = this.pending.get(parsed.id);
        if (resolver !== undefined) {
          this.pending.delete(parsed.id);
          resolver(parsed);
        }
      });
      socket.on("close", () => {
        if (this.activeSocket === socket) {
          this.activeSocket = null;
        }
      });
    });
  }

  static async start(registry: FakeRelayServer[]): Promise<FakeRelayServer> {
    const wss = new WebSocketServer({ host: LOOPBACK_HOST, port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const server = new FakeRelayServer(wss);
    registry.push(server);
    return server;
  }

  get wsUrl(): string {
    const addr = this.wss.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address");
    }
    return `ws://${LOOPBACK_HOST}:${addr.port}/relay`;
  }

  get isConnected(): boolean {
    return this.activeSocket !== null && this.activeSocket.readyState === 1;
  }

  dropActiveConnection(): void {
    this.activeSocket?.close();
  }

  async sendRpc(req: RelayHttpRequestEnvelope): Promise<RelayHttpResponseEnvelope> {
    if (this.activeSocket === null) {
      throw new Error("No active relay socket");
    }
    const responsePromise = new Promise<RelayHttpResponseEnvelope>((resolve) => {
      this.pending.set(req.id, resolve);
    });
    this.activeSocket.send(JSON.stringify(req));
    return responsePromise;
  }

  async close(): Promise<void> {
    for (const entry of this.connections) {
      entry.socket.terminate();
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}

export async function makeTempDir(prefix: string, registry: string[]): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  registry.push(dir);
  return dir;
}

export function makeFakeBrowser(): BrowserControlPort {
  return {
    start: noopAsync,
    stop: noopAsync,
    freezeTree: noopAsync,
    resumeTree: noopAsync,
    restartBrowser: noopAsync,
    setMonitoringPaused: () => {},
    getCurrentPageInfo: () => ({ url: null, title: null }),
    navigate: noopAsync,
    goBack: noopAsync,
    goForward: noopAsync,
    reload: noopAsync,
    toggleFullscreen: noopAsync,
    setDisplayScale: noopAsync,
    applyUserAgentSettings: noopAsync,
    resizeViewport: noopAsync,
    getCurrentViewport: () => ({ width: 1280, height: 720 }),
    injectTouch: noopAsync,
    injectText: noopAsync,
    injectKey: noopAsync,
  };
}

export function makeFakeEncoder(): EncoderControlPort {
  let epoch = STREAM_EPOCH_INITIAL;
  return {
    ensureDualRunning: noopAsync,
    stopAll: noopAsync,
    advanceEpochAndResetClock: () => ++epoch,
    pauseWithTimelineComp: noopAsync,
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
    reconfigureDimensions: noopAsync,
    applySettingsUpdate: noopAsync,
    restartVideoOnly: noopAsync,
    restartAudioOnly: noopAsync,
    reemitCachedAudioConfig: () => {},
    subscribePackets: () => () => {},
  };
}

export function makeRelayEnv(
  dataDir: string,
  transportMode: TransportMode,
  webrtcSignalingUrl: string | null,
  webrtcRelayToken: string | null,
): ServerEnvConfig {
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
    transportMode,
    webrtcSignalingUrl,
    webrtcRelayToken,
    webrtcIceServersJson: null,
    clientDistPath: path.join(dataDir, "dist"),
    bufferHoldExpireMinutes: SERVER_ENV_DEFAULTS.bufferHoldExpireMinutes,
    playbackBufferSeconds: SERVER_ENV_DEFAULTS.playbackBufferSeconds,
    playbackBufferMaxBytes: SERVER_ENV_DEFAULTS.playbackBufferMaxBytes,
    allowFileUrl: false,
  };
}

export async function waitForCondition(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

export function decodeBodyJson<T>(res: RelayHttpResponseEnvelope): T {
  return JSON.parse(Buffer.from(res.bodyBase64, "base64").toString("utf8")) as T;
}

export function cookiePair(header: string | readonly string[] | undefined, name: string): string {
  const list = header === undefined ? [] : Array.isArray(header) ? header : [header];
  const raw = list.map(String).find((entry) => entry.startsWith(`${name}=`)) ?? "";
  return raw.split(";")[0] ?? "";
}

function mapState(raw: string): WebRtcChannelReadyState {
  if (raw === "open" || raw === "closing" || raw === "closed") return raw;
  return "connecting";
}

export function wrapClientWeriftChannel(dc: RTCDataChannel): WebRtcClientChannelLike {
  let state: WebRtcChannelReadyState = mapState(dc.readyState);
  let closeNotified = false;
  const wrapper: WebRtcClientChannelLike = {
    get readyState() {
      return state;
    },
    get bufferedAmount() {
      return dc.bufferedAmount;
    },
    send(data: Uint8Array) {
      dc.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    },
    close() {
      if (state === "closed") return;
      state = "closing";
      try {
        dc.close();
      } catch {
        // ignore
      }
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  dc.onMessage.subscribe((raw) => {
    if (raw instanceof Uint8Array) {
      wrapper.onmessage?.(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    }
  });
  dc.stateChanged.subscribe((next) => {
    state = mapState(next);
    if (state === "open") {
      wrapper.onopen?.();
    } else if (state === "closed" && !closeNotified) {
      closeNotified = true;
      wrapper.onclose?.();
    }
  });
  return wrapper;
}
