import { timingSafeEqual } from "node:crypto";
import {
  createInitialRelayConnectionState,
  parseRelayHttpRequestEnvelope,
  type RelayConnectionEvent,
  type RelayConnectionState,
  type RelayHeaderValue,
  type RelayHttpRequestEnvelope,
  type RelayHttpResponseEnvelope,
  transitionRelayConnectionState,
  WEBRTC_RELAY_LIMITS,
} from "@tesroid/shared";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import type { Clock, ServerEnvConfig, StructuredLogger, TimerHandle } from "../../infra/index.js";
import { isLoopbackAddress } from "../http/auth-middleware.js";

const NON_LOOPBACK_FALLBACK_IP = "0.0.0.0";
const RELAY_WS_PING_INTERVAL_MS = 30_000;

export const INTERNAL_RELAY_HEADER = "x-tesroid-internal-relay";

export function isInternalRelayRequest(
  headerValue: string | string[] | undefined,
  marker: string | undefined,
): boolean {
  if (typeof marker !== "string" || marker.length === 0 || typeof headerValue !== "string") {
    return false;
  }
  const actual = Buffer.from(headerValue, "utf8");
  const expected = Buffer.from(marker, "utf8");
  if (actual.byteLength !== expected.byteLength) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-44)
export function deriveRelayPublicOrigin(signalingUrl: string | null | undefined): string | null {
  if (typeof signalingUrl !== "string" || signalingUrl.trim().length === 0) {
    return null;
  }
  try {
    const parsed = new URL(signalingUrl.trim());
    if (parsed.protocol === "wss:" || parsed.protocol === "https:") {
      return `https://${parsed.host}`;
    }
    if (parsed.protocol === "ws:" || parsed.protocol === "http:") {
      return `http://${parsed.host}`;
    }
    return null;
  } catch {
    return null;
  }
}

const STRIPPED_REQUEST_HEADERS = new Set<string>([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
  "cf-connecting-ip",
  INTERNAL_RELAY_HEADER,
]);

export interface WebRtcRelayResolvedConfig {
  readonly wsUrl: string;
  readonly token: string;
}

export interface RelayOutboundSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((data: string) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

export type RelayOutboundSocketFactory = (
  wsUrl: string,
  headers: Readonly<Record<string, string>>,
) => RelayOutboundSocketLike;

export interface WebRtcRelayClientOptions {
  readonly createSocket?: RelayOutboundSocketFactory;
  readonly maxBodyBytes?: number;
  readonly maxConcurrentRequests?: number;
  readonly requestTimeoutMs?: number;
  readonly internalRelayMarker?: string;
}

export interface WebRtcRelayClientDeps {
  readonly app: FastifyInstance;
  readonly config: WebRtcRelayResolvedConfig;
  readonly clock: Clock;
  readonly logger: StructuredLogger;
  readonly options?: WebRtcRelayClientOptions;
}

// Spec: docs/specs/09-deploy-infra.md#2.4 (AC-10)
export function resolveWebRtcRelayConfig(
  env: Pick<ServerEnvConfig, "transportMode" | "webrtcSignalingUrl" | "webrtcRelayToken">,
): WebRtcRelayResolvedConfig | null {
  if ((env.transportMode ?? "ws") === "ws") {
    return null;
  }
  const signalingUrl = env.webrtcSignalingUrl ?? null;
  const token = env.webrtcRelayToken ?? null;
  if (signalingUrl === null || token === null || token.trim().length === 0) {
    return null;
  }
  try {
    const parsed = new URL(signalingUrl);
    if (parsed.protocol === "http:") {
      parsed.protocol = "ws:";
    } else if (parsed.protocol === "https:") {
      parsed.protocol = "wss:";
    } else if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      return null;
    }
    return {
      wsUrl: parsed.toString(),
      token: token.trim(),
    };
  } catch {
    return null;
  }
}

function createDefaultOutboundSocket(
  wsUrl: string,
  headers: Readonly<Record<string, string>>,
): RelayOutboundSocketLike {
  const ws = new WebSocket(wsUrl, { headers: { ...headers } });
  let pongAlive = true;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  const clearPing = () => {
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  };
  const adapter: RelayOutboundSocketLike = {
    get readyState() {
      return ws.readyState;
    },
    send(data: string) {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    },
    close() {
      clearPing();
      if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close();
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.on("open", () => {
    pongAlive = true;
    clearPing();
    pingTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!pongAlive) {
        clearPing();
        ws.terminate();
        return;
      }
      pongAlive = false;
      ws.ping();
    }, RELAY_WS_PING_INTERVAL_MS);
    pingTimer.unref?.();
    adapter.onopen?.();
  });
  ws.on("pong", () => {
    pongAlive = true;
  });
  ws.on("message", (raw) => {
    const text = Buffer.isBuffer(raw)
      ? raw.toString("utf8")
      : Array.isArray(raw)
        ? Buffer.concat(raw).toString("utf8")
        : Buffer.from(raw).toString("utf8");
    adapter.onmessage?.(text);
  });
  ws.on("close", () => {
    clearPing();
    adapter.onclose?.();
  });
  ws.on("error", () => adapter.onerror?.());
  return adapter;
}

function sanitizeRequestHeaders(
  headers: Readonly<Record<string, RelayHeaderValue>>,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (!STRIPPED_REQUEST_HEADERS.has(lower)) {
      out[lower] = typeof value === "string" ? value : [...value];
    }
  }
  return out;
}

function serializeResponseHeaders(
  headers: Readonly<Record<string, number | string | string[] | undefined>>,
): Record<string, RelayHeaderValue> {
  const out: Record<string, RelayHeaderValue> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key] = Array.isArray(value) ? value.map(String) : String(value);
  }
  return out;
}

function makeJsonErrorEnvelope(
  id: string,
  statusCode: number,
  code: string,
  error: string,
): RelayHttpResponseEnvelope {
  const body = JSON.stringify({ ok: false, code, error });
  return {
    type: "http_response",
    id,
    statusCode,
    headers: { "content-type": "application/json; charset=utf-8" },
    bodyBase64: Buffer.from(body, "utf8").toString("base64"),
  };
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-39, AC-40, AC-41) / docs/specs/01-auth-security.md (AC-35, AC-36)
export class WebRtcRelayClient {
  private readonly app: FastifyInstance;
  private readonly config: WebRtcRelayResolvedConfig;
  private readonly clock: Clock;
  private readonly logger: StructuredLogger;
  private readonly createSocket: RelayOutboundSocketFactory;
  private readonly maxBodyBytes: number;
  private readonly maxConcurrentRequests: number;
  private readonly requestTimeoutMs: number;
  private readonly internalRelayMarker: string | undefined;

  private state: RelayConnectionState = createInitialRelayConnectionState();
  private socket: RelayOutboundSocketLike | null = null;
  private reconnectTimer: TimerHandle | null = null;
  private inFlightRequests = 0;
  private readonly requestTimers = new Set<TimerHandle>();

  constructor(deps: WebRtcRelayClientDeps) {
    this.app = deps.app;
    this.config = deps.config;
    this.clock = deps.clock;
    this.logger = deps.logger;
    this.createSocket = deps.options?.createSocket ?? createDefaultOutboundSocket;
    this.maxBodyBytes = deps.options?.maxBodyBytes ?? WEBRTC_RELAY_LIMITS.maxBodyBytes;
    this.maxConcurrentRequests =
      deps.options?.maxConcurrentRequests ?? WEBRTC_RELAY_LIMITS.maxConcurrentRequests;
    this.requestTimeoutMs = deps.options?.requestTimeoutMs ?? WEBRTC_RELAY_LIMITS.requestTimeoutMs;
    this.internalRelayMarker = deps.options?.internalRelayMarker;
  }

  getState(): RelayConnectionState {
    return this.state;
  }

  start(): void {
    this.dispatch({ type: "START" });
  }

  stop(): void {
    this.dispatch({ type: "STOP" });
    for (const timer of this.requestTimers) {
      this.clock.clearTimeout(timer);
    }
    this.requestTimers.clear();
    this.logger.info("webrtc_relay_lifecycle", { phase: "stopped" });
  }

  private dispatch(event: RelayConnectionEvent): void {
    const result = transitionRelayConnectionState(this.state, event);
    this.state = result.nextState;

    for (const effect of result.effects) {
      switch (effect.type) {
        case "OPEN_SOCKET":
          this.openSocket();
          break;
        case "CLOSE_SOCKET":
          this.closeSocket();
          break;
        case "SCHEDULE_RECONNECT":
          this.clearReconnectTimer();
          this.reconnectTimer = this.clock.setTimeout(() => {
            this.reconnectTimer = null;
            this.dispatch({ type: "BACKOFF_ELAPSED" });
          }, effect.delayMs);
          break;
        case "CANCEL_RECONNECT":
          this.clearReconnectTimer();
          break;
      }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.clock.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private openSocket(): void {
    this.closeSocket();
    this.logger.info("webrtc_relay_lifecycle", { phase: "connecting" });
    const sock = this.createSocket(this.config.wsUrl, {
      authorization: `Bearer ${this.config.token}`,
    });
    this.socket = sock;

    sock.onopen = () => {
      if (this.socket !== sock) return;
      this.logger.info("webrtc_relay_lifecycle", { phase: "connected" });
      this.dispatch({ type: "SOCKET_OPEN" });
    };

    sock.onmessage = (rawText) => {
      if (this.socket !== sock) return;
      this.handleRawMessage(rawText);
    };

    sock.onclose = () => {
      if (this.socket !== sock) return;
      this.socket = null;
      this.logger.info("webrtc_relay_lifecycle", { phase: "disconnected" });
      this.dispatch({ type: "SOCKET_CLOSED" });
    };

    sock.onerror = () => {
      // 実際の再接続遷移は後続の onclose で単一化する。
    };
  }

  private closeSocket(): void {
    const sock = this.socket;
    this.socket = null;
    if (sock !== null) {
      sock.onopen = null;
      sock.onmessage = null;
      sock.onclose = null;
      sock.onerror = null;
      sock.close();
    }
  }

  private sendEnvelope(envelope: RelayHttpResponseEnvelope): void {
    if (this.socket === null || this.state.kind !== "CONNECTED") {
      return;
    }
    this.socket.send(JSON.stringify(envelope));
  }

  private handleRawMessage(rawText: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return;
    }

    const parsed = parseRelayHttpRequestEnvelope(parsedJson);
    if (!parsed.ok) {
      if (parsed.id !== null) {
        this.sendEnvelope(
          makeJsonErrorEnvelope(parsed.id, 400, "INVALID_RELAY_REQUEST", parsed.reason),
        );
      }
      return;
    }

    if (parsed.estimatedBodyBytes > this.maxBodyBytes) {
      this.sendEnvelope(
        makeJsonErrorEnvelope(
          parsed.request.id,
          413,
          "PAYLOAD_TOO_LARGE",
          "Request body exceeds 256 KiB relay limit",
        ),
      );
      return;
    }

    let payload: Buffer | undefined;
    if (parsed.request.bodyBase64 !== undefined && parsed.request.bodyBase64.length > 0) {
      payload = Buffer.from(parsed.request.bodyBase64, "base64");
      if (payload.byteLength > this.maxBodyBytes) {
        this.sendEnvelope(
          makeJsonErrorEnvelope(
            parsed.request.id,
            413,
            "PAYLOAD_TOO_LARGE",
            "Request body exceeds 256 KiB relay limit",
          ),
        );
        return;
      }
    }

    if (this.inFlightRequests >= this.maxConcurrentRequests) {
      this.sendEnvelope(
        makeJsonErrorEnvelope(
          parsed.request.id,
          503,
          "RELAY_CONCURRENCY_LIMIT",
          "Too many concurrent relay requests",
        ),
      );
      return;
    }

    void this.executeInjectedRequest(parsed.request, payload);
  }

  private async executeInjectedRequest(
    request: RelayHttpRequestEnvelope,
    payload: Buffer | undefined,
  ): Promise<void> {
    this.inFlightRequests += 1;
    let settled = false;
    const settle = () => {
      if (settled) return false;
      settled = true;
      this.clock.clearTimeout(timer);
      this.requestTimers.delete(timer);
      this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
      return true;
    };
    const timer = this.clock.setTimeout(() => {
      if (!settle()) return;
      this.sendEnvelope(
        makeJsonErrorEnvelope(request.id, 504, "RELAY_TIMEOUT", "Relay request timed out"),
      );
    }, this.requestTimeoutMs);
    this.requestTimers.add(timer);

    // ループバック免除の誤発動を防ぐため、未指定・ループバック IP は非ループバック番地へ正規化する。
    const remoteAddress =
      request.clientIp !== undefined &&
      request.clientIp.length > 0 &&
      !isLoopbackAddress(request.clientIp)
        ? request.clientIp
        : NON_LOOPBACK_FALLBACK_IP;

    try {
      const headers = sanitizeRequestHeaders(request.headers);
      if (this.internalRelayMarker !== undefined && this.internalRelayMarker.length > 0) {
        headers[INTERNAL_RELAY_HEADER] = this.internalRelayMarker;
      }
      const res = await this.app.inject({
        method: request.method,
        url: request.url,
        headers,
        payload,
        remoteAddress,
      });
      if (!settle()) return;
      this.sendEnvelope({
        type: "http_response",
        id: request.id,
        statusCode: res.statusCode,
        headers: serializeResponseHeaders(res.headers),
        bodyBase64: res.rawPayload.toString("base64"),
      });
    } catch {
      if (!settle()) return;
      this.sendEnvelope(
        makeJsonErrorEnvelope(request.id, 502, "RELAY_INJECT_FAILED", "Internal relay error"),
      );
    }
  }
}
