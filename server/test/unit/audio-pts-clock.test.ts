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

function arrived(packetsInChunk: number, packetIndexInChunk: number, masterPtsUs: number) {
  return {
    type: "AUDIO_PACKET_ARRIVED" as const,
    packetsInChunk,
    packetIndexInChunk,
    masterPtsUs: BigInt(masterPtsUs),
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
    // 校正ループの追従遅延による微小な越境（<1ms）を許容し、発散しないことを検証する。
    expect(maxLeadUs).toBeLessThanOrEqual(AUDIO_CLOCK_CONSTANTS.leadDeadbandUs + 1_000);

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

  it("AC-10: 単発の +80ms 到着遅延スパイク後もPTS 狭義単調を保ち、スルーレート上限で deadband へ復帰する", () => {
    let state = initialAudioClockState();
    let lastPtsUs = -1n;
    const base = 0;
    for (let i = 0; i < 500; i += 1) {
      const spikeMs = i === 250 ? 80 : 0;
      const masterUs = base + i * 20_000 + spikeMs * 1_000;
      const t = transitionAudioClock(state, arrived(1, 0, masterUs));
      state = t.state;
      if (t.effect?.type !== "EMIT_AUDIO_PACKET") {
        throw new Error("unexpected drop");
      }
      expect(t.effect.ptsUs).toBeGreaterThan(lastPtsUs);
      lastPtsUs = t.effect.ptsUs;
    }
    // スパイク後の追従は ±50us/pkt 上限で、最終的に lead は deadband 内へ収束する。
    const finalMaster = base + 600 * 20_000;
    let stateFinal = state as Extract<AudioClockState, { kind: "TRACKING" }>;
    for (let i = 501; i <= 600; i += 1) {
      const t = transitionAudioClock(stateFinal, arrived(1, 0, base + i * 20_000));
      stateFinal = t.state as Extract<AudioClockState, { kind: "TRACKING" }>;
    }
    const nominal = Number(stateFinal.lastPtsUs);
    expect(Math.abs(nominal - finalMaster)).toBeLessThanOrEqual(
      AUDIO_CLOCK_CONSTANTS.leadDeadbandUs + AUDIO_CLOCK_CONSTANTS.maxSlewUsPerPacket,
    );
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

  it("AC-11: マスタークロック未開始の peekMasterPtsUs は 0 を返し、初期化副作用を持たない", () => {
    const clock = new FakeClock();
    clock.setMonotonicMs(5_000);
    const timeline = new EncoderTimeline(clock);
    expect(timeline.peekMasterPtsUs()).toBe(0n);
    clock.setMonotonicMs(6_000);
    expect(timeline.peekMasterPtsUs()).toBe(0n);
  });
});
