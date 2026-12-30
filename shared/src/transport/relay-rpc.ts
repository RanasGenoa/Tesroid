import { assertNever } from "../state/streaming-fsm-types.js";

export const WEBRTC_RELAY_LIMITS = {
  maxBodyBytes: 262_144,
  maxConcurrentRequests: 16,
  requestTimeoutMs: 15_000,
  reconnectInitialDelayMs: 1_000,
  reconnectMaxDelayMs: 30_000,
} as const;

export const RELAY_HTTP_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "OPTIONS",
] as const;

export type RelayHttpMethod = (typeof RELAY_HTTP_METHODS)[number];
export type RelayHeaderValue = string | readonly string[];

export interface RelayHttpRequestEnvelope {
  readonly type: "http_request";
  readonly id: string;
  readonly method: RelayHttpMethod;
  readonly url: string;
  readonly headers: Readonly<Record<string, RelayHeaderValue>>;
  readonly bodyBase64?: string;
  readonly clientIp?: string;
}

export interface RelayHttpResponseEnvelope {
  readonly type: "http_response";
  readonly id: string;
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, RelayHeaderValue>>;
  readonly bodyBase64: string;
}

export type RelayHttpRequestParseResult =
  | {
      readonly ok: true;
      readonly request: RelayHttpRequestEnvelope;
      readonly estimatedBodyBytes: number;
    }
  | {
      readonly ok: false;
      readonly id: string | null;
      readonly reason: string;
    };

const RELAY_HTTP_METHOD_SET = new Set<string>(RELAY_HTTP_METHODS);
const MAX_REQUEST_ID_LENGTH = 128;
const MAX_URL_LENGTH = 4_096;
const MAX_HEADER_COUNT = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Base64 デコード前に概算バイト数を求め、過大ペイロードの確保を防ぐ。
export function estimateBase64DecodedBytes(base64: string): number {
  const trimmed = base64.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

function parseHeaders(raw: unknown): Readonly<Record<string, RelayHeaderValue>> | null {
  if (raw === undefined) {
    return {};
  }
  if (!isRecord(raw)) {
    return null;
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_HEADER_COUNT) {
    return null;
  }
  const normalized: Record<string, RelayHeaderValue> = {};
  for (const [key, value] of entries) {
    const lowerKey = key.trim().toLowerCase();
    if (lowerKey.length === 0) {
      return null;
    }
    if (typeof value === "string") {
      normalized[lowerKey] = value;
    } else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
      normalized[lowerKey] = value;
    } else {
      return null;
    }
  }
  return normalized;
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-39, AC-40)
export function parseRelayHttpRequestEnvelope(raw: unknown): RelayHttpRequestParseResult {
  if (!isRecord(raw)) {
    return { ok: false, id: null, reason: "Envelope must be an object" };
  }

  const rawId =
    typeof raw.id === "string" && raw.id.trim().length > 0 && raw.id.length <= MAX_REQUEST_ID_LENGTH
      ? raw.id.trim()
      : null;

  if (raw.type !== "http_request") {
    return { ok: false, id: rawId, reason: "Unsupported envelope type" };
  }
  if (rawId === null) {
    return { ok: false, id: null, reason: "Valid request id is required" };
  }
  if (typeof raw.method !== "string") {
    return { ok: false, id: rawId, reason: "HTTP method is required" };
  }
  const method = raw.method.trim().toUpperCase();
  if (!RELAY_HTTP_METHOD_SET.has(method)) {
    return { ok: false, id: rawId, reason: "Unsupported HTTP method" };
  }
  if (typeof raw.url !== "string" || raw.url.length === 0 || raw.url.length > MAX_URL_LENGTH) {
    return { ok: false, id: rawId, reason: "Valid relative URL is required" };
  }
  if (!raw.url.startsWith("/") || raw.url.startsWith("//")) {
    return { ok: false, id: rawId, reason: "URL must be a single-slash relative path" };
  }

  const headers = parseHeaders(raw.headers);
  if (headers === null) {
    return { ok: false, id: rawId, reason: "Invalid headers object" };
  }

  let bodyBase64: string | undefined;
  let estimatedBodyBytes = 0;
  if (raw.bodyBase64 !== undefined) {
    if (typeof raw.bodyBase64 !== "string") {
      return { ok: false, id: rawId, reason: "bodyBase64 must be a string" };
    }
    bodyBase64 = raw.bodyBase64;
    estimatedBodyBytes = estimateBase64DecodedBytes(bodyBase64);
  }

  let clientIp: string | undefined;
  if (raw.clientIp !== undefined) {
    if (typeof raw.clientIp !== "string") {
      return { ok: false, id: rawId, reason: "clientIp must be a string" };
    }
    const trimmedIp = raw.clientIp.trim();
    if (trimmedIp.length > 0) {
      clientIp = trimmedIp;
    }
  }

  return {
    ok: true,
    request: {
      type: "http_request",
      id: rawId,
      method: method as RelayHttpMethod,
      url: raw.url,
      headers,
      ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
      ...(clientIp !== undefined ? { clientIp } : {}),
    },
    estimatedBodyBytes,
  };
}

export type RelayConnectionState =
  | { readonly kind: "IDLE" }
  | { readonly kind: "CONNECTING"; readonly attempt: number }
  | { readonly kind: "CONNECTED" }
  | { readonly kind: "BACKOFF"; readonly attempt: number; readonly retryDelayMs: number }
  | { readonly kind: "CLOSED" };

export type RelayConnectionEvent =
  | { readonly type: "START" }
  | { readonly type: "SOCKET_OPEN" }
  | { readonly type: "SOCKET_CLOSED" }
  | { readonly type: "BACKOFF_ELAPSED" }
  | { readonly type: "STOP" };

export type RelayConnectionEffect =
  | { readonly type: "OPEN_SOCKET" }
  | { readonly type: "CLOSE_SOCKET" }
  | { readonly type: "SCHEDULE_RECONNECT"; readonly attempt: number; readonly delayMs: number }
  | { readonly type: "CANCEL_RECONNECT" };

export interface RelayConnectionTransitionResult {
  readonly nextState: RelayConnectionState;
  readonly effects: readonly RelayConnectionEffect[];
}

export function createInitialRelayConnectionState(): RelayConnectionState {
  return { kind: "IDLE" };
}

export function calculateRelayBackoffDelayMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.min(Math.floor(attempt), 10));
  return Math.min(
    WEBRTC_RELAY_LIMITS.reconnectMaxDelayMs,
    WEBRTC_RELAY_LIMITS.reconnectInitialDelayMs * 2 ** (safeAttempt - 1),
  );
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-41)
export function transitionRelayConnectionState(
  state: RelayConnectionState,
  event: RelayConnectionEvent,
): RelayConnectionTransitionResult {
  // CLOSED は吸収終端状態とし、サーバー終了後の再接続・ソケット生成を構造的に防ぐ。
  if (state.kind === "CLOSED") {
    return { nextState: state, effects: [] };
  }

  switch (event.type) {
    case "STOP": {
      const effects: RelayConnectionEffect[] = [];
      if (state.kind === "BACKOFF") {
        effects.push({ type: "CANCEL_RECONNECT" });
      }
      if (state.kind === "CONNECTING" || state.kind === "CONNECTED") {
        effects.push({ type: "CLOSE_SOCKET" });
      }
      return { nextState: { kind: "CLOSED" }, effects };
    }

    case "START":
      switch (state.kind) {
        case "IDLE":
          return {
            nextState: { kind: "CONNECTING", attempt: 0 },
            effects: [{ type: "OPEN_SOCKET" }],
          };
        case "BACKOFF":
          return {
            nextState: { kind: "CONNECTING", attempt: state.attempt },
            effects: [{ type: "CANCEL_RECONNECT" }, { type: "OPEN_SOCKET" }],
          };
        case "CONNECTING":
        case "CONNECTED":
          return { nextState: state, effects: [] };
        default:
          return assertNever(state);
      }

    case "SOCKET_OPEN":
      switch (state.kind) {
        case "CONNECTING":
          return { nextState: { kind: "CONNECTED" }, effects: [] };
        case "BACKOFF":
          return {
            nextState: { kind: "CONNECTED" },
            effects: [{ type: "CANCEL_RECONNECT" }],
          };
        case "IDLE":
        case "CONNECTED":
          return { nextState: state, effects: [] };
        default:
          return assertNever(state);
      }

    case "SOCKET_CLOSED":
      switch (state.kind) {
        case "CONNECTING": {
          const attempt = state.attempt + 1;
          const delayMs = calculateRelayBackoffDelayMs(attempt);
          return {
            nextState: { kind: "BACKOFF", attempt, retryDelayMs: delayMs },
            effects: [{ type: "SCHEDULE_RECONNECT", attempt, delayMs }],
          };
        }
        case "CONNECTED": {
          const attempt = 1;
          const delayMs = calculateRelayBackoffDelayMs(attempt);
          return {
            nextState: { kind: "BACKOFF", attempt, retryDelayMs: delayMs },
            effects: [{ type: "SCHEDULE_RECONNECT", attempt, delayMs }],
          };
        }
        case "IDLE":
        case "BACKOFF":
          return { nextState: state, effects: [] };
        default:
          return assertNever(state);
      }

    case "BACKOFF_ELAPSED":
      switch (state.kind) {
        case "BACKOFF":
          return {
            nextState: { kind: "CONNECTING", attempt: state.attempt },
            effects: [{ type: "OPEN_SOCKET" }],
          };
        case "IDLE":
        case "CONNECTING":
        case "CONNECTED":
          return { nextState: state, effects: [] };
        default:
          return assertNever(state);
      }

    default:
      return assertNever(event);
  }
}
