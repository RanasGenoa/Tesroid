import { describe, expect, it } from "vitest";
import {
  calculateSignalingRetryDelayMs,
  createInitialSignalingState,
  isSignalingConnected,
  isSignalingTerminal,
  type SignalingEvent,
  transitionSignalingState,
} from "../src/transport/webrtc-signaling-fsm.js";

describe("仕様 03 AC-34 WebRTC シグナリング状態機械の単一遷移関数と終端 CLOSED 吸収", () => {
  it("transitions cleanly through offer, open, drop, retry, and explicit close", () => {
    let state = createInitialSignalingState();
    expect(state).toEqual({ kind: "IDLE" });
    expect(isSignalingConnected(state)).toBe(false);

    let step = transitionSignalingState(state, { type: "START_OFFER" });
    state = step.nextState;
    expect(state).toEqual({ kind: "OFFERING" });
    expect(step.effects).toEqual([{ type: "CREATE_OFFER" }]);

    step = transitionSignalingState(state, { type: "DATA_CHANNEL_OPEN" });
    state = step.nextState;
    expect(state).toEqual({ kind: "CONNECTED" });
    expect(isSignalingConnected(state)).toBe(true);
    expect(step.effects).toEqual([{ type: "NOTIFY_OPEN" }]);

    step = transitionSignalingState(state, { type: "TRANSPORT_DROPPED" });
    state = step.nextState;
    expect(state).toEqual({
      kind: "RECONNECTING",
      attempt: 1,
      retryDelayMs: calculateSignalingRetryDelayMs(1),
    });
    expect(step.effects).toEqual([
      { type: "SCHEDULE_RECONNECT", attempt: 1, delayMs: calculateSignalingRetryDelayMs(1) },
    ]);

    step = transitionSignalingState(state, { type: "RETRY_TIMER_FIRED" });
    state = step.nextState;
    expect(state).toEqual({ kind: "OFFERING" });
    expect(step.effects).toEqual([{ type: "CREATE_OFFER" }]);

    step = transitionSignalingState(state, { type: "DATA_CHANNEL_OPEN" });
    state = step.nextState;
    expect(state).toEqual({ kind: "CONNECTED" });

    step = transitionSignalingState(state, {
      type: "CLOSE_REQUESTED",
      code: 1000,
      reason: "Done",
    });
    state = step.nextState;
    expect(state).toEqual({ kind: "CLOSED", code: 1000, reason: "Done" });
    expect(isSignalingTerminal(state)).toBe(true);
    expect(step.effects).toEqual([
      { type: "SEND_CLOSE_FRAME", code: 1000, reason: "Done" },
      { type: "NOTIFY_CLOSE", code: 1000, reason: "Done" },
    ]);
  });

  it("treats CLOSED as strictly absorbing with zero effects for all subsequent events", () => {
    const closed = transitionSignalingState(
      { kind: "RECONNECTING", attempt: 2, retryDelayMs: 2000 },
      { type: "REMOTE_CLOSED", code: 4009, reason: "Conflict" },
    );
    expect(closed.nextState).toEqual({ kind: "CLOSED", code: 4009, reason: "Conflict" });
    expect(closed.effects).toEqual([
      { type: "CANCEL_RECONNECT" },
      { type: "NOTIFY_CLOSE", code: 4009, reason: "Conflict" },
    ]);

    const events: readonly SignalingEvent[] = [
      { type: "START_OFFER" },
      { type: "RECEIVE_OFFER" },
      { type: "ANSWER_APPLIED" },
      { type: "DATA_CHANNEL_OPEN" },
      { type: "TRANSPORT_DROPPED" },
      { type: "RETRY_TIMER_FIRED" },
      { type: "CLOSE_REQUESTED", code: 1000, reason: "Again" },
      { type: "REMOTE_CLOSED", code: 1008, reason: "Ignored" },
    ];
    for (const event of events) {
      const next = transitionSignalingState(closed.nextState, event);
      expect(next.nextState).toBe(closed.nextState);
      expect(next.effects).toEqual([]);
    }
  });

  it("caps exponential reconnect backoff at 10,000 ms", () => {
    expect(calculateSignalingRetryDelayMs(0)).toBe(500);
    expect(calculateSignalingRetryDelayMs(1)).toBe(1_000);
    expect(calculateSignalingRetryDelayMs(5)).toBe(10_000);
    expect(calculateSignalingRetryDelayMs(12)).toBe(10_000);
  });
});
