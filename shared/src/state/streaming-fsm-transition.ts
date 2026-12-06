import { STREAM_EPOCH_INITIAL } from "../protocol/constants.js";
import {
  assertNever,
  INTERACTION_TIMEOUT_MS,
  type StandbyReason,
  type StreamingEvent,
  type StreamingState,
  type StreamingTransition,
} from "./streaming-fsm-types.js";

function activateSessionState(
  streamEpoch: number,
  resumeCatchup?: { readonly targetBufferMs: number; readonly resumePtsUs: number },
): StreamingState {
  if (resumeCatchup !== undefined) {
    return {
      kind: "CATCHUP",
      streamEpoch,
      targetBufferMs: resumeCatchup.targetBufferMs,
      resumePtsUs: resumeCatchup.resumePtsUs,
    };
  }
  return { kind: "LIVE", streamEpoch };
}

function transitionFromStandby(
  state: Extract<StreamingState, { readonly kind: "STANDBY" }>,
  event: StreamingEvent,
): StreamingTransition {
  switch (event.type) {
    case "SESSION_ACTIVATED":
      return {
        nextState: activateSessionState(event.streamEpoch, event.resumeCatchup),
        effects: [{ type: "BROADCAST_STATE" }],
      };
    case "ENTER_STANDBY":
      if (state.reason === event.reason) {
        return { nextState: state, effects: [] };
      }
      return {
        nextState: { kind: "STANDBY", streamEpoch: state.streamEpoch, reason: event.reason },
        effects: [{ type: "BROADCAST_STATE" }],
      };
    case "POWER_SLEEP":
      if (state.reason === "SLEEP_PAUSED") {
        return { nextState: state, effects: [] };
      }
      return {
        nextState: { kind: "STANDBY", streamEpoch: state.streamEpoch, reason: "SLEEP_PAUSED" },
        effects: [{ type: "BROADCAST_STATE" }],
      };
    case "USER_INTERACTION":
    case "INTERACTION_TIMEOUT":
    case "CATCHUP_DRAINED":
    case "SOCKET_CONGESTED":
    case "STREAM_LAG_DETECTED":
    case "HOLD_THRESHOLD_REACHED":
    case "HOLD_DRAINED":
    case "STREAM_RESET":
    case "TRANSPORT_RECONNECTED":
      return { nextState: state, effects: [] };
    default:
      return assertNever(event);
  }
}

function transitionFromInteractive(
  state: Extract<StreamingState, { readonly kind: "INTERACTIVE" }>,
  event: StreamingEvent,
): StreamingTransition {
  switch (event.type) {
    case "SESSION_ACTIVATED":
      return {
        nextState: activateSessionState(event.streamEpoch, event.resumeCatchup),
        effects: [{ type: "CANCEL_INTERACTION_TIMER" }, { type: "BROADCAST_STATE" }],
      };
    case "ENTER_STANDBY":
      return {
        nextState: { kind: "STANDBY", streamEpoch: state.streamEpoch, reason: event.reason },
        effects: [{ type: "CANCEL_INTERACTION_TIMER" }, { type: "BROADCAST_STATE" }],
      };
    case "POWER_SLEEP":
      return {
        nextState: { kind: "STANDBY", streamEpoch: state.streamEpoch, reason: "SLEEP_PAUSED" },
        effects: [{ type: "CANCEL_INTERACTION_TIMER" }, { type: "BROADCAST_STATE" }],
      };
    case "USER_INTERACTION":
      return {
        nextState: {
          kind: "INTERACTIVE",
          streamEpoch: state.streamEpoch,
          lastInteractionAtMs: event.atMs,
        },
        effects: [{ type: "ARM_INTERACTION_TIMER", delayMs: INTERACTION_TIMEOUT_MS }],
      };
    case "INTERACTION_TIMEOUT":
      return {
        nextState: { kind: "LIVE", streamEpoch: state.streamEpoch },
        effects: [{ type: "BROADCAST_STATE" }],
      };
    case "SOCKET_CONGESTED":
      return {
        nextState: state,
        effects: [{ type: "ENTER_LIVE_HYSTERESIS" }],
      };
    case "STREAM_RESET":
      return {
        nextState: { kind: "LIVE", streamEpoch: event.newStreamEpoch },
        effects: [
          { type: "FLUSH_CATCHUP_QUEUE" },
          { type: "ADVANCE_EPOCH_AND_RESET", streamEpoch: event.newStreamEpoch },
          { type: "CANCEL_INTERACTION_TIMER" },
          { type: "BROADCAST_STATE" },
        ],
      };
    case "CATCHUP_DRAINED":
    case "HOLD_THRESHOLD_REACHED":
    case "HOLD_DRAINED":
    case "STREAM_LAG_DETECTED":
    case "TRANSPORT_RECONNECTED":
      return { nextState: state, effects: [] };
    default:
      return assertNever(event);
  }
}

function transitionFromLive(
  state: Extract<StreamingState, { readonly kind: "LIVE" }>,
  event: StreamingEvent,
): StreamingTransition {
  switch (event.type) {
    case "SESSION_ACTIVATED": {
      const nextState = activateSessionState(event.streamEpoch, event.resumeCatchup);
      const changed = nextState.kind !== state.kind || nextState.streamEpoch !== state.streamEpoch;
      if (!changed) {
        return { nextState, effects: [] };
      }
      // CATCHUP への移行では同一 epoch の全層消去でサーバー RING 再供給からの重複配送を遮断する（Spec 03 AC-25）。
      if (nextState.kind === "CATCHUP") {
        return {
          nextState,
          effects: [{ type: "RESET_PLAYBACK_PIPELINE" }, { type: "BROADCAST_STATE" }],
        };
      }
      return { nextState, effects: [{ type: "BROADCAST_STATE" }] };
    }
    case "ENTER_STANDBY":
      return {
        nextState: { kind: "STANDBY", streamEpoch: state.streamEpoch, reason: event.reason },
        effects: [{ type: "BROADCAST_STATE" }],
      };
    case "POWER_SLEEP":
      return {
        nextState: { kind: "STANDBY", streamEpoch: state.streamEpoch, reason: "SLEEP_PAUSED" },
        effects: [{ type: "BROADCAST_STATE" }],
      };
    case "USER_INTERACTION":
      return {
        nextState: {
          kind: "INTERACTIVE",
          streamEpoch: state.streamEpoch,
          lastInteractionAtMs: event.atMs,
        },
        effects: [
          { type: "ARM_INTERACTION_TIMER", delayMs: INTERACTION_TIMEOUT_MS },
          { type: "BROADCAST_STATE" },
        ],
      };
    case "SOCKET_CONGESTED": {
      // targetBufferMs > 0 かつ再開アンカー既知では epoch を進めずに無欠落タイムシフトへ移行する（Spec 03 §2.4 / AC-25）。
      // 効果は BROADCAST_STATE を先行させ、シェル側で CONFIG 再送と CatchupPacer 再シーディングを開始する（順序契約）。
      if (event.targetBufferMs > 0 && event.resumePtsUs !== null) {
        return {
          nextState: {
            kind: "CATCHUP",
            streamEpoch: state.streamEpoch,
            targetBufferMs: event.targetBufferMs,
            resumePtsUs: event.resumePtsUs,
          },
          effects: [{ type: "BROADCAST_STATE" }, { type: "START_CATCHUP_PACER" }],
        };
      }
      return {
        nextState: state,
        effects: [{ type: "ENTER_LIVE_HYSTERESIS" }],
      };
    }
    case "STREAM_LAG_DETECTED": {
      // エンドツーエンド実滞留のタイムシフト移行は SOCKET_CONGESTED と単一経路（Spec 03 §2.4 / AC-27）。
      // フォールバックは no-op — ENTER_LIVE_HYSTERESIS はソケット水位固有の意味論であり、
      // 低遅延 3 条件のゲートはサーバー側 dispatch が唯一所有する（AC-28 / AC-29）。
      if (event.targetBufferMs > 0 && event.resumePtsUs !== null) {
        return {
          nextState: {
            kind: "CATCHUP",
            streamEpoch: state.streamEpoch,
            targetBufferMs: event.targetBufferMs,
            resumePtsUs: event.resumePtsUs,
          },
          effects: [{ type: "BROADCAST_STATE" }, { type: "START_CATCHUP_PACER" }],
        };
      }
      return { nextState: state, effects: [] };
    }
    case "HOLD_THRESHOLD_REACHED":
      return {
        nextState: {
          kind: "BUFFER_HOLD",
          streamEpoch: state.streamEpoch,
          holdSinceMs: event.atMs,
        },
        effects: [
          { type: "CANCEL_INTERACTION_TIMER" },
          { type: "REQUEST_POWER_HOLD" },
          { type: "BROADCAST_STATE" },
        ],
      };
    case "STREAM_RESET":
      return {
        nextState: { kind: "LIVE", streamEpoch: event.newStreamEpoch },
        effects: [
          { type: "FLUSH_CATCHUP_QUEUE" },
          { type: "ADVANCE_EPOCH_AND_RESET", streamEpoch: event.newStreamEpoch },
          { type: "CANCEL_INTERACTION_TIMER" },
          { type: "BROADCAST_STATE" },
        ],
      };
    case "TRANSPORT_RECONNECTED":
      return { nextState: state, effects: [{ type: "RESET_PLAYBACK_PIPELINE" }] };
    case "INTERACTION_TIMEOUT":
    case "CATCHUP_DRAINED":
    case "HOLD_DRAINED":
      return { nextState: state, effects: [] };
    default:
      return assertNever(event);
  }
}

function transitionFromCatchup(
  state: Extract<StreamingState, { readonly kind: "CATCHUP" }>,
  event: StreamingEvent,
): StreamingTransition {
  switch (event.type) {
    case "SESSION_ACTIVATED":
      if (event.resumeCatchup !== undefined) {
        return {
          nextState: activateSessionState(event.streamEpoch, event.resumeCatchup),
          effects: [{ type: "BROADCAST_STATE" }],
        };
      }
      return {
        nextState: { kind: "LIVE", streamEpoch: event.streamEpoch },
        effects: [{ type: "FLUSH_CATCHUP_QUEUE" }, { type: "BROADCAST_STATE" }],
      };
    case "ENTER_STANDBY":
      return {
        nextState: { kind: "STANDBY", streamEpoch: state.streamEpoch, reason: event.reason },
        effects: [{ type: "FLUSH_CATCHUP_QUEUE" }, { type: "BROADCAST_STATE" }],
      };
    case "POWER_SLEEP":
      return {
        nextState: { kind: "STANDBY", streamEpoch: state.streamEpoch, reason: "SLEEP_PAUSED" },
        effects: [{ type: "FLUSH_CATCHUP_QUEUE" }, { type: "BROADCAST_STATE" }],
      };
    case "USER_INTERACTION":
      return {
        nextState: {
          kind: "INTERACTIVE",
          streamEpoch: event.newStreamEpoch,
          lastInteractionAtMs: event.atMs,
        },
        effects: [
          { type: "FLUSH_CATCHUP_QUEUE" },
          { type: "ADVANCE_EPOCH_AND_RESET", streamEpoch: event.newStreamEpoch },
          { type: "ARM_INTERACTION_TIMER", delayMs: INTERACTION_TIMEOUT_MS },
          { type: "BROADCAST_STATE" },
        ],
      };
    case "CATCHUP_DRAINED":
      return {
        nextState: { kind: "LIVE", streamEpoch: state.streamEpoch },
        effects: [{ type: "FLUSH_CATCHUP_QUEUE" }, { type: "BROADCAST_STATE" }],
      };
    case "HOLD_THRESHOLD_REACHED":
      return {
        nextState: {
          kind: "BUFFER_HOLD",
          streamEpoch: state.streamEpoch,
          holdSinceMs: event.atMs,
        },
        effects: [
          { type: "CANCEL_INTERACTION_TIMER" },
          { type: "REQUEST_POWER_HOLD" },
          { type: "BROADCAST_STATE" },
        ],
      };
    case "STREAM_RESET":
      return {
        nextState: { kind: "LIVE", streamEpoch: event.newStreamEpoch },
        effects: [
          { type: "FLUSH_CATCHUP_QUEUE" },
          { type: "ADVANCE_EPOCH_AND_RESET", streamEpoch: event.newStreamEpoch },
          { type: "CANCEL_INTERACTION_TIMER" },
          { type: "BROADCAST_STATE" },
        ],
      };
    case "TRANSPORT_RECONNECTED":
      return { nextState: state, effects: [{ type: "RESET_PLAYBACK_PIPELINE" }] };
    case "INTERACTION_TIMEOUT":
    case "SOCKET_CONGESTED":
    case "STREAM_LAG_DETECTED":
    case "HOLD_DRAINED":
      return { nextState: state, effects: [] };
    default:
      return assertNever(event);
  }
}

function transitionFromBufferHold(
  state: Extract<StreamingState, { readonly kind: "BUFFER_HOLD" }>,
  event: StreamingEvent,
): StreamingTransition {
  switch (event.type) {
    case "SESSION_ACTIVATED":
      if (event.resumeCatchup !== undefined) {
        return {
          nextState: state,
          effects: [{ type: "BROADCAST_STATE" }],
        };
      }
      return {
        nextState: { kind: "LIVE", streamEpoch: event.streamEpoch },
        effects: [
          { type: "FLUSH_CATCHUP_QUEUE" },
          { type: "REQUEST_POWER_RESUME" },
          { type: "ADVANCE_EPOCH_AND_RESET", streamEpoch: event.streamEpoch },
          { type: "BROADCAST_STATE" },
        ],
      };
    case "ENTER_STANDBY":
      return {
        nextState: { kind: "STANDBY", streamEpoch: state.streamEpoch, reason: event.reason },
        effects: [{ type: "FLUSH_CATCHUP_QUEUE" }, { type: "BROADCAST_STATE" }],
      };
    case "POWER_SLEEP":
      return {
        nextState: { kind: "STANDBY", streamEpoch: state.streamEpoch, reason: "SLEEP_PAUSED" },
        effects: [{ type: "FLUSH_CATCHUP_QUEUE" }, { type: "BROADCAST_STATE" }],
      };
    case "USER_INTERACTION":
      return {
        nextState: {
          kind: "INTERACTIVE",
          streamEpoch: event.newStreamEpoch,
          lastInteractionAtMs: event.atMs,
        },
        effects: [
          { type: "FLUSH_CATCHUP_QUEUE" },
          { type: "REQUEST_POWER_RESUME" },
          { type: "ADVANCE_EPOCH_AND_RESET", streamEpoch: event.newStreamEpoch },
          { type: "ARM_INTERACTION_TIMER", delayMs: INTERACTION_TIMEOUT_MS },
          { type: "BROADCAST_STATE" },
        ],
      };
    case "HOLD_DRAINED":
      return {
        nextState: { kind: "LIVE", streamEpoch: event.newStreamEpoch },
        effects: [
          { type: "FLUSH_CATCHUP_QUEUE" },
          { type: "REQUEST_POWER_RESUME" },
          { type: "ADVANCE_EPOCH_AND_RESET", streamEpoch: event.newStreamEpoch },
          { type: "BROADCAST_STATE" },
        ],
      };
    case "STREAM_RESET":
      return {
        nextState: { kind: "LIVE", streamEpoch: event.newStreamEpoch },
        effects: [
          { type: "FLUSH_CATCHUP_QUEUE" },
          { type: "REQUEST_POWER_RESUME" },
          { type: "ADVANCE_EPOCH_AND_RESET", streamEpoch: event.newStreamEpoch },
          { type: "CANCEL_INTERACTION_TIMER" },
          { type: "BROADCAST_STATE" },
        ],
      };
    case "TRANSPORT_RECONNECTED":
      return { nextState: state, effects: [{ type: "RESET_PLAYBACK_PIPELINE" }] };
    case "INTERACTION_TIMEOUT":
    case "CATCHUP_DRAINED":
    case "SOCKET_CONGESTED":
    case "STREAM_LAG_DETECTED":
    case "HOLD_THRESHOLD_REACHED":
      return { nextState: state, effects: [] };
    default:
      return assertNever(event);
  }
}

// Spec: docs/architecture.md#3.5
export function createInitialStreamingState(
  streamEpoch = STREAM_EPOCH_INITIAL,
  reason: StandbyReason = "UNAUTHENTICATED",
): StreamingState {
  return {
    kind: "STANDBY",
    streamEpoch,
    reason,
  };
}

// Spec: docs/specs/03-streaming-transport.md#2.2
export function transitionStreamingState(
  state: StreamingState,
  event: StreamingEvent,
): StreamingTransition {
  switch (state.kind) {
    case "STANDBY":
      return transitionFromStandby(state, event);
    case "INTERACTIVE":
      return transitionFromInteractive(state, event);
    case "LIVE":
      return transitionFromLive(state, event);
    case "CATCHUP":
      return transitionFromCatchup(state, event);
    case "BUFFER_HOLD":
      return transitionFromBufferHold(state, event);
    default:
      return assertNever(state);
  }
}
