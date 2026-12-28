import {
  calculateRelayBackoffDelayMs,
  createInitialRelayConnectionState,
  estimateBase64DecodedBytes,
  parseRelayHttpRequestEnvelope,
  type RelayConnectionEvent,
  transitionRelayConnectionState,
  WEBRTC_RELAY_LIMITS,
} from "@tesroid/shared";
import { describe, expect, it } from "vitest";

describe("parseRelayHttpRequestEnvelope: 外向きリレー RPC 封筒パーサの境界検証", () => {
  it("accepts valid relative HTTP request envelopes and rejects malformed or SSRF-like URLs", () => {
    const valid = parseRelayHttpRequestEnvelope({
      type: "http_request",
      id: "req-1",
      method: "post",
      url: "/api/webrtc/signal",
      headers: { "Content-Type": "application/json", Cookie: ["a=1", "b=2"] },
      bodyBase64: Buffer.from("hello", "utf8").toString("base64"),
      clientIp: "203.0.113.10",
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.request.method).toBe("POST");
      expect(valid.request.headers["content-type"]).toBe("application/json");
      expect(valid.request.headers.cookie).toEqual(["a=1", "b=2"]);
      expect(valid.estimatedBodyBytes).toBe(5);
      expect(valid.request.clientIp).toBe("203.0.113.10");
    }

    expect(estimateBase64DecodedBytes("")).toBe(0);
    expect(estimateBase64DecodedBytes(Buffer.alloc(256).toString("base64"))).toBe(256);

    for (const invalid of [
      null,
      { type: "other", id: "1", method: "GET", url: "/" },
      { type: "http_request", id: "", method: "GET", url: "/" },
      { type: "http_request", id: "1", method: "TRACE", url: "/" },
      { type: "http_request", id: "1", method: "GET", url: "//evil.example/path" },
      { type: "http_request", id: "1", method: "GET", url: "https://evil.example/path" },
      { type: "http_request", id: "1", method: "GET", url: "/", headers: { x: 123 } },
      { type: "http_request", id: "1", method: "GET", url: "/", bodyBase64: 42 },
    ]) {
      expect(parseRelayHttpRequestEnvelope(invalid).ok).toBe(false);
    }
  });
});

describe("transitionRelayConnectionState: 指数バックオフと終端 CLOSED 吸収の純粋遷移", () => {
  it("transitions deterministically with bounded exponential backoff and absorbs all events after CLOSED", () => {
    expect(calculateRelayBackoffDelayMs(1)).toBe(WEBRTC_RELAY_LIMITS.reconnectInitialDelayMs);
    expect(calculateRelayBackoffDelayMs(2)).toBe(2_000);
    expect(calculateRelayBackoffDelayMs(3)).toBe(4_000);
    expect(calculateRelayBackoffDelayMs(6)).toBe(WEBRTC_RELAY_LIMITS.reconnectMaxDelayMs);

    let state = createInitialRelayConnectionState();
    expect(state).toEqual({ kind: "IDLE" });

    let step = transitionRelayConnectionState(state, { type: "START" });
    expect(step.nextState).toEqual({ kind: "CONNECTING", attempt: 0 });
    expect(step.effects).toEqual([{ type: "OPEN_SOCKET" }]);
    state = step.nextState;

    step = transitionRelayConnectionState(state, { type: "SOCKET_OPEN" });
    expect(step.nextState).toEqual({ kind: "CONNECTED" });
    expect(step.effects).toEqual([]);
    state = step.nextState;

    step = transitionRelayConnectionState(state, { type: "SOCKET_CLOSED" });
    expect(step.nextState).toEqual({ kind: "BACKOFF", attempt: 1, retryDelayMs: 1_000 });
    expect(step.effects).toEqual([{ type: "SCHEDULE_RECONNECT", attempt: 1, delayMs: 1_000 }]);
    state = step.nextState;

    step = transitionRelayConnectionState(state, { type: "BACKOFF_ELAPSED" });
    expect(step.nextState).toEqual({ kind: "CONNECTING", attempt: 1 });
    expect(step.effects).toEqual([{ type: "OPEN_SOCKET" }]);
    state = step.nextState;

    step = transitionRelayConnectionState(state, { type: "SOCKET_CLOSED" });
    expect(step.nextState).toEqual({ kind: "BACKOFF", attempt: 2, retryDelayMs: 2_000 });
    expect(step.effects).toEqual([{ type: "SCHEDULE_RECONNECT", attempt: 2, delayMs: 2_000 }]);
    state = step.nextState;

    step = transitionRelayConnectionState(state, { type: "STOP" });
    expect(step.nextState).toEqual({ kind: "CLOSED" });
    expect(step.effects).toEqual([{ type: "CANCEL_RECONNECT" }]);
    state = step.nextState;

    const allEvents: readonly RelayConnectionEvent[] = [
      { type: "START" },
      { type: "SOCKET_OPEN" },
      { type: "SOCKET_CLOSED" },
      { type: "BACKOFF_ELAPSED" },
      { type: "STOP" },
    ];
    for (const event of allEvents) {
      const absorbed = transitionRelayConnectionState(state, event);
      expect(absorbed.nextState).toEqual({ kind: "CLOSED" });
      expect(absorbed.effects).toEqual([]);
    }
  });
});
