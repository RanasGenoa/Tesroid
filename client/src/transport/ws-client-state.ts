import { assertNever, calculateReconnectDelayMs, isTerminalCloseCode } from "@tesroid/shared";
import type { WsConnectionStatus } from "./ports.js";

export type WsClientLifecycleState =
  | { readonly kind: "IDLE" }
  | { readonly kind: "CONNECTING"; readonly url: string; readonly attempt: number }
  | { readonly kind: "CONNECTED"; readonly url: string }
  | { readonly kind: "BACKOFF_WAIT"; readonly url: string; readonly nextAttempt: number }
  | { readonly kind: "TERMINAL_CLOSED"; readonly code: number; readonly reason: string }
  | { readonly kind: "MANUAL_DISCONNECTED" };

export type WsClientLifecycleEvent =
  | { readonly type: "CONNECT"; readonly url: string }
  | { readonly type: "SOCKET_OPENED" }
  | { readonly type: "SOCKET_CLOSED"; readonly code: number; readonly reason: string }
  | { readonly type: "RECONNECT_TIMER_FIRED" }
  | { readonly type: "MANUAL_DISCONNECT" };

export type WsClientLifecycleEffect =
  | { readonly type: "OPEN_SOCKET"; readonly url: string }
  | { readonly type: "SCHEDULE_RECONNECT"; readonly delayMs: number }
  | { readonly type: "CLEAR_RECONNECT_TIMER" }
  | { readonly type: "TEARDOWN_SOCKET" };

export interface WsClientTransitionResult {
  readonly state: WsClientLifecycleState;
  readonly effects: readonly WsClientLifecycleEffect[];
}

export function initialWsClientLifecycleState(): WsClientLifecycleState {
  return { kind: "IDLE" };
}

export function selectWsConnectionStatus(state: WsClientLifecycleState): WsConnectionStatus {
  switch (state.kind) {
    case "IDLE":
    case "BACKOFF_WAIT":
    case "MANUAL_DISCONNECTED":
      return "DISCONNECTED";
    case "CONNECTING":
      return "CONNECTING";
    case "CONNECTED":
      return "CONNECTED";
    case "TERMINAL_CLOSED":
      return "TERMINAL_CLOSED";
    default:
      return assertNever(state);
  }
}

export function transitionWsClientState(
  state: WsClientLifecycleState,
  event: WsClientLifecycleEvent,
): WsClientTransitionResult {
  switch (event.type) {
    case "CONNECT":
      return {
        state: { kind: "CONNECTING", url: event.url, attempt: 0 },
        effects: [
          { type: "CLEAR_RECONNECT_TIMER" },
          { type: "TEARDOWN_SOCKET" },
          { type: "OPEN_SOCKET", url: event.url },
        ],
      };

    case "SOCKET_OPENED":
      if (state.kind !== "CONNECTING") {
        return { state, effects: [] };
      }
      return {
        state: { kind: "CONNECTED", url: state.url },
        effects: [],
      };

    case "SOCKET_CLOSED": {
      if (state.kind !== "CONNECTING" && state.kind !== "CONNECTED") {
        return { state, effects: [] };
      }
      if (isTerminalCloseCode(event.code)) {
        return {
          state: { kind: "TERMINAL_CLOSED", code: event.code, reason: event.reason },
          effects: [{ type: "CLEAR_RECONNECT_TIMER" }],
        };
      }
      const attempt = state.kind === "CONNECTING" ? state.attempt : 0;
      const delayMs = calculateReconnectDelayMs(attempt);
      return {
        state: { kind: "BACKOFF_WAIT", url: state.url, nextAttempt: attempt + 1 },
        effects: [{ type: "SCHEDULE_RECONNECT", delayMs }],
      };
    }

    case "RECONNECT_TIMER_FIRED":
      if (state.kind !== "BACKOFF_WAIT") {
        return { state, effects: [] };
      }
      return {
        state: { kind: "CONNECTING", url: state.url, attempt: state.nextAttempt },
        effects: [{ type: "OPEN_SOCKET", url: state.url }],
      };

    case "MANUAL_DISCONNECT":
      return {
        state: { kind: "MANUAL_DISCONNECTED" },
        effects: [{ type: "CLEAR_RECONNECT_TIMER" }, { type: "TEARDOWN_SOCKET" }],
      };

    default:
      return assertNever(event);
  }
}
