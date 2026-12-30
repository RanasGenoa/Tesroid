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
    expect(state).toEqual({ kind: "OFFERING", attempt: 0 });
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
      { type: "NOTIFY_CLOSE", code: 1006, reason: "Transport dropped" },
    ]);

    step = transitionSignalingState(state, { type: "RETRY_TIMER_FIRED" });
    state = step.nextState;
    expect(state).toEqual({ kind: "OFFERING", attempt: 1 });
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

  it("restarts cleanly when START_OFFER is dispatched while CONNECTED, OFFERING, ANSWERING, or RECONNECTING", () => {
    const fromConnected = transitionSignalingState({ kind: "CONNECTED" }, { type: "START_OFFER" });
    expect(fromConnected.nextState).toEqual({ kind: "OFFERING", attempt: 0 });
    expect(fromConnected.effects).toEqual([
      { type: "SEND_CLOSE_FRAME", code: 1000, reason: "Reconnecting" },
      { type: "CREATE_OFFER" },
    ]);

    const fromOffering = transitionSignalingState(
      { kind: "OFFERING", attempt: 2 },
      { type: "START_OFFER" },
    );
    expect(fromOffering.nextState).toEqual({ kind: "OFFERING", attempt: 0 });
    expect(fromOffering.effects).toEqual([{ type: "CREATE_OFFER" }]);

    const fromAnswering = transitionSignalingState(
      { kind: "ANSWERING", attempt: 1 },
      { type: "START_OFFER" },
    );
    expect(fromAnswering.nextState).toEqual({ kind: "OFFERING", attempt: 0 });
    expect(fromAnswering.effects).toEqual([{ type: "CREATE_OFFER" }]);

    const fromReconnecting = transitionSignalingState(
      { kind: "RECONNECTING", attempt: 3, retryDelayMs: 4_000 },
      { type: "START_OFFER" },
    );
    expect(fromReconnecting.nextState).toEqual({ kind: "OFFERING", attempt: 0 });
    expect(fromReconnecting.effects).toEqual([
      { type: "CANCEL_RECONNECT" },
      { type: "CREATE_OFFER" },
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

  it("increments attempt and exponential backoff across repeated RECONNECTING -> RETRY_TIMER_FIRED -> OFFERING -> TRANSPORT_DROPPED cycles", () => {
    let state = transitionSignalingState(createInitialSignalingState(), {
      type: "START_OFFER",
    }).nextState;
    state = transitionSignalingState(state, { type: "DATA_CHANNEL_OPEN" }).nextState;

    const expectedDelays = [1_000, 2_000, 4_000, 8_000, 10_000, 10_000];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      const expectedAttempt = i + 1;
      const expectedDelay = expectedDelays[i] as number;
      const dropped = transitionSignalingState(state, { type: "TRANSPORT_DROPPED" });
      expect(dropped.nextState).toEqual({
        kind: "RECONNECTING",
        attempt: expectedAttempt,
        retryDelayMs: expectedDelay,
      });
      expect(dropped.effects).toEqual([
        { type: "SCHEDULE_RECONNECT", attempt: expectedAttempt, delayMs: expectedDelay },
        { type: "NOTIFY_CLOSE", code: 1006, reason: "Transport dropped" },
      ]);
      const retried = transitionSignalingState(dropped.nextState, { type: "RETRY_TIMER_FIRED" });
      expect(retried.nextState).toEqual({ kind: "OFFERING", attempt: expectedAttempt });
      state = retried.nextState;
    }
  });

  it("caps exponential reconnect backoff at 10,000 ms", () => {
    expect(calculateSignalingRetryDelayMs(0)).toBe(500);
    expect(calculateSignalingRetryDelayMs(1)).toBe(1_000);
    expect(calculateSignalingRetryDelayMs(5)).toBe(10_000);
    expect(calculateSignalingRetryDelayMs(12)).toBe(10_000);
  });
});
