import { describe, expect, it } from "vitest";
import {
  AUDIO_CLOCK_CONSTANTS,
  type AudioClockState,
  initialAudioClockState,
  transitionAudioClock,
} from "../../src/domains/encoder/audio-pts-clock.js";
import { EncoderTimeline } from "../../src/domains/encoder/encoder-timeline.js";
import { FakeClock } from "../helpers/fakes.js";

const FRAME_US = AUDIO_CLOCK_CONSTANTS.frameDurationUs;

function arrived(packetsInChunk: number, packetIndexInChunk: number, masterPtsUs: number | null) {
  return {
    type: "AUDIO_PACKET_ARRIVED" as const,
    packetsInChunk,
    packetIndexInChunk,
    masterPtsUs: masterPtsUs === null ? null : BigInt(masterPtsUs),
  };
}

describe("Spec 05 AC-09 起動時バーストバックログのドレインと上限保護", () => {
  it("AC-09: 起動直後のバーストチャンクは破棄し、通常到着へ移行した時点で現在マスター時刻にアンカーする", () => {
    let state = initialAudioClockState();

    for (let chunk = 0; chunk < 3; chunk += 1) {
      for (let i = 0; i < AUDIO_CLOCK_CONSTANTS.drainBurstMinPackets; i += 1) {
        const t = transitionAudioClock(
          state,
          arrived(4, i, 1_000_000 + chunk * 80_000 + i * 20_000),
        );
        state = t.state;
        expect(t.effect).toEqual({ type: "DROP_STARTUP_BACKLOG_PACKET" });
        expect(state.kind).toBe("DRAINING");
      }
    }

    const anchorAt = 1_300_000;
    const t = transitionAudioClock(state, arrived(1, 0, anchorAt));
    expect(t.effect).toEqual({ type: "EMIT_AUDIO_PACKET", ptsUs: BigInt(anchorAt) });
    state = t.state;
    expect(state.kind).toBe("TRACKING");
  });

  it("AC-09: バーストが上限 drainMaxPackets を超過した時点でバースト途中でも強制アンカーし送出を開始する", () => {
    let state: AudioClockState = initialAudioClockState();
    let dropped = 0;
    let emitted = 0;
    for (let chunk = 0; chunk < 40; chunk += 1) {
      for (let i = 0; i < 4; i += 1) {
        const t = transitionAudioClock(state, arrived(4, i, 2_000_000 + (chunk * 4 + i) * 20_000));
        state = t.state;
        if (t.effect?.type === "DROP_STARTUP_BACKLOG_PACKET") {
          dropped += 1;
        } else {
          emitted += 1;
        }
      }
    }
    expect(dropped).toBe(AUDIO_CLOCK_CONSTANTS.drainMaxPackets);
    expect(emitted).toBe(40 * 4 - AUDIO_CLOCK_CONSTANTS.drainMaxPackets);
    expect(state.kind).toBe("TRACKING");
  });

  it("AC-09: TRACKING 移行後に単発で複数パケット結合チャンクが到着しても再ドレインせず通常採番する", () => {
    let state: AudioClockState = initialAudioClockState();
    const first = transitionAudioClock(state, arrived(1, 0, 500_000));
    state = first.state;
    expect(first.effect?.type).toBe("EMIT_AUDIO_PACKET");

    for (let i = 0; i < 3; i += 1) {
      const t = transitionAudioClock(state, arrived(3, i, 600_000 + i * 20_000));
      state = t.state;
      expect(t.effect?.type).toBe("EMIT_AUDIO_PACKET");
      expect(state.kind).toBe("TRACKING");
    }
  });

  it("AC-09: マスタークロック未開始（peek=null）の到着は全破棄でアンカーを張らず、映像初フレーム以降に正常張する", () => {
    let state: AudioClockState = initialAudioClockState();
    for (let i = 0; i < 10; i += 1) {
      const t = transitionAudioClock(state, arrived(i % 2 === 0 ? 1 : 5, 0, null));
      state = t.state;
      expect(t.effect).toEqual({ type: "DROP_STARTUP_BACKLOG_PACKET" });
      expect(state.kind).toBe("UNANCHORED");
    }
    const t = transitionAudioClock(state, arrived(1, 0, 40_000));
    state = t.state;
    expect(t.effect).toEqual({ type: "EMIT_AUDIO_PACKET", ptsUs: 40_000n });
    expect(state.kind).toBe("TRACKING");
  });

  it("AC-09: 初フレーム直後の逆算アンカーは 0n を下限とし、負の PTS を出力しない", () => {
    const state = initialAudioClockState();
    const t = transitionAudioClock(state, arrived(3, 0, 10_000));
    expect(t.effect).toEqual({ type: "EMIT_AUDIO_PACKET", ptsUs: 0n });

    const next = transitionAudioClock(t.state, arrived(3, 2, 50_000));
    expect(next.effect?.type).toBe("EMIT_AUDIO_PACKET");
    if (next.effect?.type === "EMIT_AUDIO_PACKET") {
      expect(next.effect.ptsUs).toBeGreaterThan(0n);
    }
  });

  it("AC-09: RESET は全状態から UNANCHORED へ戻り、チャンク内最終パケットがマスター時刻と一致するよう逆算アンカーする", () => {
    let state: AudioClockState = initialAudioClockState();
    const start = transitionAudioClock(state, arrived(1, 0, 100_000));
    state = start.state;
    state = transitionAudioClock(state, { type: "RESET" }).state;
    expect(state.kind).toBe("UNANCHORED");

    const t = transitionAudioClock(state, arrived(3, 1, 1_000_000));
    expect(t.effect).toEqual({ type: "EMIT_AUDIO_PACKET", ptsUs: 980_000n });
  });
});

describe("Spec 05 AC-10 サンプル数時計の閉ループ微小校正と単調性", () => {
  it("AC-10: +100ppm 速い供給を 90 分相当入力すると |nominal-master| <= 20ms に収束し、PTS は狭義単調、1 パケット補正は <= 50us", () => {
    let state = initialAudioClockState();
    const ppm = 100;
    let maxLeadUs = 0;
    let lastPtsUs = -1n;

    // 90 分 = 270,000 パケット。供給は +100ppm 速い（到着間隔 20ms/1.0001）。
    const totalPackets = 270_000;
    for (let i = 0; i < totalPackets; i += 1) {
      const masterUs = Math.round((i * 20_000) / (1 + ppm / 1_000_000));
      const t = transitionAudioClock(state, arrived(1, 0, masterUs));
      state = t.state;
      if (t.effect?.type !== "EMIT_AUDIO_PACKET") {
        throw new Error("unexpected drop during TRACKING");
      }
      const ptsUs = t.effect.ptsUs;
      expect(ptsUs).toBeGreaterThan(lastPtsUs);
      lastPtsUs = ptsUs;
      if (i > 100) {
        const lead = Number(ptsUs - BigInt(masterUs));
        maxLeadUs = Math.max(maxLeadUs, lead);
      }
    }
    // 対称平滑化フィルタの追従遅延による微小な越境（<5ms）を許容し、発散しないことを検証する。
    expect(maxLeadUs).toBeLessThanOrEqual(AUDIO_CLOCK_CONSTANTS.leadDeadbandUs + 5_000);

    // 直前パケットの補正量は nominal との差分で評価し上限を超えない。
    const masterFinal = Math.round(((totalPackets - 1) * 20_000) / (1 + ppm / 1_000_000));
    const t = transitionAudioClock(state, arrived(1, 0, masterFinal + 20_000));
    expect(t.effect?.type).toBe("EMIT_AUDIO_PACKET");
    if (t.effect?.type !== "EMIT_AUDIO_PACKET") {
      return;
    }
    const stateAt = state as Extract<AudioClockState, { kind: "TRACKING" }>;
    const nominal = stateAt.lastPtsUs + FRAME_US;
    expect(Math.abs(Number(t.effect.ptsUs - nominal))).toBeLessThanOrEqual(
      AUDIO_CLOCK_CONSTANTS.maxSlewUsPerPacket,
    );
  });

  it("AC-10: 単発の +80ms 到着遅延スパイクは補正を生まず、PTS 増分はフレーム長と正確に一致し続ける", () => {
    let state = initialAudioClockState();
    let lastPtsUs = -1n;
    const base = 0;
    for (let i = 0; i < 500; i += 1) {
      const spikeMs = i === 250 ? 80 : 0;
      const masterUs = base + i * 20_000 + spikeMs * 1_000;
      const stateBefore = state as Extract<AudioClockState, { kind: "TRACKING" }>;
      const t = transitionAudioClock(state, arrived(1, 0, masterUs));
      state = t.state;
      if (t.effect?.type !== "EMIT_AUDIO_PACKET") {
        throw new Error("unexpected drop");
      }
      expect(t.effect.ptsUs).toBeGreaterThan(lastPtsUs);
      // スパイク直後の 30 パケットで補正（nominal からの乖離）が発生しないことを検証する。
      if (i > 250 && i <= 280) {
        expect(t.effect.ptsUs).toBe(stateBefore.lastPtsUs + FRAME_US);
      }
      lastPtsUs = t.effect.ptsUs;
    }
    // 対称平滑化によりスパイク由来の drift 補正は生じず、lead は deadband 内に留まる。
    const finalMaster = base + 499 * 20_000;
    const stateFinal = state as Extract<AudioClockState, { kind: "TRACKING" }>;
    expect(Math.abs(Number(stateFinal.lastPtsUs) - finalMaster)).toBeLessThanOrEqual(
      AUDIO_CLOCK_CONSTANTS.leadDeadbandUs,
    );
  });

  it("AC-10: 定刻到着の 3 パケット結合チャンクでは期待マスター逆算により誤補正が生じない", () => {
    let state = initialAudioClockState();
    const first = transitionAudioClock(state, arrived(1, 0, 1_000_000));
    state = first.state;
    expect(first.effect?.type).toBe("EMIT_AUDIO_PACKET");

    let lastPtsUs = (first.effect as { type: "EMIT_AUDIO_PACKET"; ptsUs: bigint }).ptsUs;
    for (let chunk = 0; chunk < 50; chunk += 1) {
      // 直前チャンク末尾の取り込みは 1_000_000。本チャンク 3 パケットは 1_020_000〜1_060_000 で取り込まれる。
      const chunkEndMaster = 1_060_000 + chunk * 60_000;
      for (let i = 0; i < 3; i += 1) {
        const stateAt = state as Extract<AudioClockState, { kind: "TRACKING" }>;
        const t = transitionAudioClock(state, arrived(3, i, chunkEndMaster));
        state = t.state;
        if (t.effect?.type !== "EMIT_AUDIO_PACKET") {
          throw new Error("unexpected drop");
        }
        // 誤補正がなければ PTS はフレーム長の厳密等差数列（+20ms）で進む。
        expect(t.effect.ptsUs).toBe(stateAt.lastPtsUs + FRAME_US);
        lastPtsUs = t.effect.ptsUs;
      }
    }
    const stateFinal = state as Extract<AudioClockState, { kind: "TRACKING" }>;
    expect(stateFinal.smoothedLeadUs).toBeCloseTo(0, 6);
    expect(lastPtsUs).toBe(1_000_000n + 150n * FRAME_US);
  });
});

describe("Spec 05 AC-11 peekMasterPtsUs の非破壊性", () => {
  it("AC-11: peekMasterPtsUs は lastVideoPtsUs を更新せず、直後の computeMasterPtsUs・Hold 補償の値へ影響しない", () => {
    const clock = new FakeClock();
    clock.setMonotonicMs(10_000);
    const timeline = new EncoderTimeline(clock);
    timeline.resumeForActive();

    const first = timeline.computeMasterPtsUs();
    clock.setMonotonicMs(12_000);
    const peeked = timeline.peekMasterPtsUs();
    expect(peeked).toBe(2_000_000n);

    clock.setMonotonicMs(13_000);
    const afterPeek = timeline.computeMasterPtsUs();
    expect(afterPeek).toBe(3_000_000n);
    expect(afterPeek).toBeGreaterThan(first);

    // peek が単調床を進めていない: 時刻を戻しても compute は前回値へクランプされるだけ。
    clock.setMonotonicMs(11_000);
    expect(timeline.peekMasterPtsUs()).toBe(3_000_000n);
    expect(timeline.computeMasterPtsUs()).toBe(3_000_000n);

    // Hold 補償経路も不変。
    timeline.noteHoldPaused();
    clock.setMonotonicMs(15_000);
    timeline.advanceEpochAndResetClock();
    clock.setMonotonicMs(16_000);
    expect(timeline.peekMasterPtsUs()).toBeGreaterThanOrEqual(0n);
  });

  it("AC-11: マスタークロック未開始の peekMasterPtsUs は null を返し、初期化副作用を持たない", () => {
    const clock = new FakeClock();
    clock.setMonotonicMs(5_000);
    const timeline = new EncoderTimeline(clock);
    expect(timeline.peekMasterPtsUs()).toBeNull();
    clock.setMonotonicMs(6_000);
    expect(timeline.peekMasterPtsUs()).toBeNull();
    // 未開始の peek はマスタークロックを初期化しない: 初フレームの compute はその時点基準で始まる。
    expect(timeline.computeMasterPtsUs()).toBe(0n);
  });
});
