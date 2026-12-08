import { WS_CLOSE_CODE } from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import {
  initialAudioDecoderState,
  transitionAudioDecoderState,
} from "../src/media/audio-decoder-state.js";
import {
  initialVideoDecoderState,
  transitionVideoDecoderState,
} from "../src/media/video-decoder-state.js";
import {
  initialWsClientLifecycleState,
  selectWsConnectionStatus,
  transitionWsClientState,
} from "../src/transport/ws-client-state.js";

describe("仕様 03 AC-01 WsClientLifecycleState の排他遷移と終端クローズ不変条件", () => {
  it("接続・再接続バックオフ・終端クローズ・手動切断が排他遷移する", () => {
    const s0 = initialWsClientLifecycleState();
    expect(selectWsConnectionStatus(s0)).toBe("DISCONNECTED");

    const r1 = transitionWsClientState(s0, { type: "CONNECT", url: "ws://test/ws" });
    expect(r1.state).toEqual({ kind: "CONNECTING", url: "ws://test/ws", attempt: 0 });
    expect(selectWsConnectionStatus(r1.state)).toBe("CONNECTING");

    const r2 = transitionWsClientState(r1.state, { type: "SOCKET_OPENED" });
    expect(r2.state).toEqual({ kind: "CONNECTED", url: "ws://test/ws" });

    // 非終端クローズで BACKOFF_WAIT → タイマー発火で再接続 CONNECTING(attempt=1)
    const r3 = transitionWsClientState(r2.state, {
      type: "SOCKET_CLOSED",
      code: 1006,
      reason: "drop",
    });
    expect(r3.state).toEqual({ kind: "BACKOFF_WAIT", url: "ws://test/ws", nextAttempt: 1 });
    expect(r3.effects[0]?.type).toBe("SCHEDULE_RECONNECT");

    const r4 = transitionWsClientState(r3.state, { type: "RECONNECT_TIMER_FIRED" });
    expect(r4.state).toEqual({ kind: "CONNECTING", url: "ws://test/ws", attempt: 1 });

    // 終端クローズコード（4000）では再接続スケジュールを出さず TERMINAL_CLOSED へ遷移する。
    const r5 = transitionWsClientState(r4.state, {
      type: "SOCKET_CLOSED",
      code: WS_CLOSE_CODE.SESSION_SUPERSEDED,
      reason: "superseded",
    });
    expect(r5.state.kind).toBe("TERMINAL_CLOSED");
    expect(selectWsConnectionStatus(r5.state)).toBe("TERMINAL_CLOSED");

    // 手動切断後の遅延タイマー発火は no-op。
    const r6 = transitionWsClientState(r3.state, { type: "MANUAL_DISCONNECT" });
    expect(r6.state.kind).toBe("MANUAL_DISCONNECTED");
    const r7 = transitionWsClientState(r6.state, { type: "RECONNECT_TIMER_FIRED" });
    expect(r7.state.kind).toBe("MANUAL_DISCONNECTED");
    expect(r7.effects).toEqual([]);
  });
});

describe("仕様 04 AC-02 VideoDecoderLifecycleState の世代一致プローブと DISPOSED 終端不変条件", () => {
  it("世代一致プローブ・エラー回復・DISPOSED 終端不変条件を守る", () => {
    const cfg = new Uint8Array([1, 2, 3]);
    const s0 = initialVideoDecoderState();
    const s1 = transitionVideoDecoderState(s0, { type: "BEGIN_PROBE", configBytes: cfg });
    expect(s1.kind).toBe("PROBING");

    // 旧世代の完了通知は無視される。
    const stale = transitionVideoDecoderState(s1, {
      type: "PROBE_SUCCEEDED",
      probeGen: s1.gen - 1,
    });
    expect(stale).toBe(s1);

    const s2 = transitionVideoDecoderState(s1, { type: "PROBE_SUCCEEDED", probeGen: s1.gen });
    expect(s2.kind).toBe("CONFIGURED");

    const s3 = transitionVideoDecoderState(s2, { type: "DECODER_ERROR", errorGen: s2.gen });
    expect(s3.kind).toBe("RECOVERING");

    const s4 = transitionVideoDecoderState(s3, { type: "DISPOSE" });
    expect(s4.kind).toBe("DISPOSED");
    expect(transitionVideoDecoderState(s4, { type: "BEGIN_PROBE", configBytes: cfg })).toBe(s4);
  });
});

describe("仕様 04 AC-07 AudioDecoderLifecycleState の世代一致プローブと epoch リベースライン不変条件", () => {
  it("プローブ世代・epoch リベースライン・エラー復帰が整合する", () => {
    const head = new Uint8Array(19);
    const s0 = initialAudioDecoderState();
    const s1 = transitionAudioDecoderState(s0, { type: "BEGIN_PROBE", opusHead: head });
    expect(s1.kind).toBe("PROBING");

    const s2 = transitionAudioDecoderState(s1, { type: "PROBE_SUCCEEDED", probeGen: s1.gen });
    expect(s2.kind).toBe("CONFIGURED");

    const s3 = transitionAudioDecoderState(s2, { type: "DECODER_ERROR", errorGen: s2.gen });
    expect(s3.kind).toBe("IDLE");
    expect(s3.lastOpusHead).toBe(head);

    const s4 = transitionAudioDecoderState(s3, {
      type: "RESET",
      newStreamEpoch: 1,
      rebaseline: true,
    });
    expect(s4.kind).toBe("IDLE");
    expect(s4.epoch).toBe(1);
    expect(s4.lastOpusHead).toBeNull();
  });
});
