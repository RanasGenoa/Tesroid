import { WS_CLOSE_CODE } from "../protocol/constants.js";
import { assertNever } from "../state/streaming-fsm-types.js";

const ABNORMAL_CLOSE_CODE = 1006;

export type SignalingState =
  | { readonly kind: "IDLE" }
  | { readonly kind: "OFFERING"; readonly attempt: number }
  | { readonly kind: "ANSWERING"; readonly attempt: number }
  | { readonly kind: "CONNECTED" }
  | { readonly kind: "RECONNECTING"; readonly attempt: number; readonly retryDelayMs: number }
  | { readonly kind: "CLOSED"; readonly code: number; readonly reason: string };

export type SignalingEvent =
  | { readonly type: "START_OFFER" }
  | { readonly type: "RECEIVE_OFFER" }
  | { readonly type: "ANSWER_APPLIED" }
  | { readonly type: "DATA_CHANNEL_OPEN" }
  | { readonly type: "TRANSPORT_DROPPED" }
  | { readonly type: "RETRY_TIMER_FIRED" }
  | { readonly type: "CLOSE_REQUESTED"; readonly code: number; readonly reason?: string }
  | { readonly type: "REMOTE_CLOSED"; readonly code: number; readonly reason?: string };

export type SignalingEffect =
  | { readonly type: "CREATE_OFFER" }
  | { readonly type: "CREATE_ANSWER" }
  | { readonly type: "SEND_CLOSE_FRAME"; readonly code: number; readonly reason: string }
  | { readonly type: "SCHEDULE_RECONNECT"; readonly attempt: number; readonly delayMs: number }
  | { readonly type: "CANCEL_RECONNECT" }
  | { readonly type: "NOTIFY_OPEN" }
  | { readonly type: "NOTIFY_CLOSE"; readonly code: number; readonly reason: string };

export interface SignalingTransitionResult {
  readonly nextState: SignalingState;
  readonly effects: readonly SignalingEffect[];
}

export function createInitialSignalingState(): SignalingState {
  return { kind: "IDLE" };
}

export function calculateSignalingRetryDelayMs(attempt: number): number {
  const safeAttempt = Math.max(0, Math.min(Math.floor(attempt), 10));
  return Math.min(10_000, 500 * 2 ** safeAttempt);
}

export function isSignalingConnected(state: SignalingState): boolean {
  return state.kind === "CONNECTED";
}

export function isSignalingTerminal(state: SignalingState): boolean {
  return state.kind === "CLOSED";
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-34)
export function transitionSignalingState(
  state: SignalingState,
  event: SignalingEvent,
): SignalingTransitionResult {
  // CLOSED は吸収終端状態とし、後続イベントを副作用ゼロで無視する。
  if (state.kind === "CLOSED") {
    return { nextState: state, effects: [] };
  }

  switch (event.type) {
    case "CLOSE_REQUESTED": {
      const reason = event.reason ?? "";
      const effects: SignalingEffect[] = [];
      if (state.kind === "RECONNECTING") {
        effects.push({ type: "CANCEL_RECONNECT" });
      }
      if (state.kind === "CONNECTED") {
        effects.push({ type: "SEND_CLOSE_FRAME", code: event.code, reason });
      }
      effects.push({ type: "NOTIFY_CLOSE", code: event.code, reason });
      return {
        nextState: { kind: "CLOSED", code: event.code, reason },
        effects,
      };
    }

    case "REMOTE_CLOSED": {
      const reason = event.reason ?? "";
      const effects: SignalingEffect[] = [];
      if (state.kind === "RECONNECTING") {
        effects.push({ type: "CANCEL_RECONNECT" });
      }
      effects.push({ type: "NOTIFY_CLOSE", code: event.code, reason });
      return {
        nextState: { kind: "CLOSED", code: event.code, reason },
        effects,
      };
    }

    case "START_OFFER":
      switch (state.kind) {
        case "IDLE":
        case "OFFERING":
        case "ANSWERING":
          return {
            nextState: { kind: "OFFERING", attempt: 0 },
            effects: [{ type: "CREATE_OFFER" }],
          };
        case "RECONNECTING":
          return {
            nextState: { kind: "OFFERING", attempt: 0 },
            effects: [{ type: "CANCEL_RECONNECT" }, { type: "CREATE_OFFER" }],
          };
        case "CONNECTED":
          return {
            nextState: { kind: "OFFERING", attempt: 0 },
            effects: [
              { type: "SEND_CLOSE_FRAME", code: WS_CLOSE_CODE.NORMAL, reason: "Reconnecting" },
              { type: "CREATE_OFFER" },
            ],
          };
        default:
          return assertNever(state);
      }

    case "RECEIVE_OFFER":
      switch (state.kind) {
        case "IDLE":
          return {
            nextState: { kind: "ANSWERING", attempt: 0 },
            effects: [{ type: "CREATE_ANSWER" }],
          };
        case "RECONNECTING":
          return {
            nextState: { kind: "ANSWERING", attempt: state.attempt },
            effects: [{ type: "CANCEL_RECONNECT" }, { type: "CREATE_ANSWER" }],
          };
        case "OFFERING":
        case "ANSWERING":
        case "CONNECTED":
          return { nextState: state, effects: [] };
        default:
          return assertNever(state);
      }

    case "ANSWER_APPLIED":
      switch (state.kind) {
        case "OFFERING":
        case "ANSWERING":
          return { nextState: state, effects: [] };
        case "IDLE":
        case "CONNECTED":
        case "RECONNECTING":
          return { nextState: state, effects: [] };
        default:
          return assertNever(state);
      }

    case "DATA_CHANNEL_OPEN":
      switch (state.kind) {
        case "OFFERING":
        case "ANSWERING":
          return { nextState: { kind: "CONNECTED" }, effects: [{ type: "NOTIFY_OPEN" }] };
        case "IDLE":
        case "RECONNECTING":
          return {
            nextState: { kind: "CONNECTED" },
            effects:
              state.kind === "RECONNECTING"
                ? [{ type: "CANCEL_RECONNECT" }, { type: "NOTIFY_OPEN" }]
                : [{ type: "NOTIFY_OPEN" }],
          };
        case "CONNECTED":
          return { nextState: state, effects: [] };
        default:
          return assertNever(state);
      }

    case "TRANSPORT_DROPPED":
      switch (state.kind) {
        case "OFFERING":
        case "ANSWERING": {
          const attempt = state.attempt + 1;
          const delayMs = calculateSignalingRetryDelayMs(attempt);
          return {
            nextState: { kind: "RECONNECTING", attempt, retryDelayMs: delayMs },
            effects: [
              { type: "SCHEDULE_RECONNECT", attempt, delayMs },
              { type: "NOTIFY_CLOSE", code: ABNORMAL_CLOSE_CODE, reason: "Transport dropped" },
            ],
          };
        }
        case "CONNECTED": {
          const attempt = 1;
          const delayMs = calculateSignalingRetryDelayMs(attempt);
          return {
            nextState: { kind: "RECONNECTING", attempt, retryDelayMs: delayMs },
            effects: [
              { type: "SCHEDULE_RECONNECT", attempt, delayMs },
              { type: "NOTIFY_CLOSE", code: ABNORMAL_CLOSE_CODE, reason: "Transport dropped" },
            ],
          };
        }
        case "RECONNECTING": {
          const attempt = state.attempt + 1;
          const delayMs = calculateSignalingRetryDelayMs(attempt);
          return {
            nextState: { kind: "RECONNECTING", attempt, retryDelayMs: delayMs },
            effects: [{ type: "SCHEDULE_RECONNECT", attempt, delayMs }],
          };
        }
        case "IDLE":
          return { nextState: state, effects: [] };
        default:
          return assertNever(state);
      }

    case "RETRY_TIMER_FIRED":
      switch (state.kind) {
        case "RECONNECTING":
          return {
            nextState: { kind: "OFFERING", attempt: state.attempt },
            effects: [{ type: "CREATE_OFFER" }],
          };
        case "IDLE":
        case "OFFERING":
        case "ANSWERING":
        case "CONNECTED":
          return { nextState: state, effects: [] };
        default:
          return assertNever(state);
      }

    default:
      return assertNever(event);
  }
}
