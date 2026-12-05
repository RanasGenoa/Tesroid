// Spec: docs/specs/05-encoder-gpu.md#2.1
// 音声 PTS 採番の単一純粋遷移関数。Ogg ページ境界で届くチャンク単位のパケット到着のみを扱う。
// 初包ラッチ時にパイプライン滞留（Ogg ページ確定待ち・Pulse monitor 初期バックログ）を
// 全 PTS に定数オフセットとして焼き込まないため、バースト到着を起動時ドレインで破棄し、
// サンプル数時計の自由走行をマスター時刻へ閉ループ校正する（仕様 05 AC-09/AC-10）。

export const AUDIO_CLOCK_CONSTANTS = {
  frameDurationUs: 20_000n,
  // 1 チャンクに 4 パケット以上 = バックログのバースト排出と判定する下限（通常は 1〜3）。
  drainBurstMinPackets: 4,
  // 起動ドレインの上限。超過で現在マスター時刻へ強制アンカーし無音ハングを防止する。
  drainMaxPackets: 125,
  leadDeadbandUs: 20_000,
  // クライアント PLL（±0.75ms/frame）より 1 桁遅い校正速度でハンチング干渉を構造的に防ぐ。
  maxSlewUsPerPacket: 50,
} as const;

export type AudioClockState =
  | { readonly kind: "UNANCHORED" }
  | { readonly kind: "DRAINING"; readonly drainedPackets: number }
  | {
      readonly kind: "TRACKING";
      readonly lastPtsUs: bigint;
      readonly smoothedLeadUs: number;
    };

export type AudioClockEvent =
  | {
      readonly type: "AUDIO_PACKET_ARRIVED";
      // 同一 stdout チャンク内でこのパケットが属する音声データパケット総数と添字。
      readonly packetsInChunk: number;
      readonly packetIndexInChunk: number;
      // 到着時点のマスター PTS（EncoderTimeline.peekMasterPtsUs()。非破壊）。
      readonly masterPtsUs: bigint;
    }
  | { readonly type: "RESET" };

export type AudioClockEffect =
  | { readonly type: "EMIT_AUDIO_PACKET"; readonly ptsUs: bigint }
  | { readonly type: "DROP_STARTUP_BACKLOG_PACKET" };

export interface AudioClockTransition {
  readonly state: AudioClockState;
  readonly effect: AudioClockEffect | null;
}

function assertNever(value: never): never {
  throw new Error(`unreachable audio clock event: ${String(value)}`);
}

// チャンク末尾パケットが masterPtsUs と一致するよう逆算して張る（Ogg ページ内フレーム数分の手ズレをゼロ化）。
function anchorPtsUs(event: Extract<AudioClockEvent, { type: "AUDIO_PACKET_ARRIVED" }>): bigint {
  const behind = BigInt(event.packetsInChunk - 1 - event.packetIndexInChunk);
  return event.masterPtsUs - behind * AUDIO_CLOCK_CONSTANTS.frameDurationUs;
}

function clampSlew(value: number): number {
  const limit = AUDIO_CLOCK_CONSTANTS.maxSlewUsPerPacket;
  if (value > limit) {
    return limit;
  }
  if (value < -limit) {
    return -limit;
  }
  return value;
}

function trackPacket(
  state: Extract<AudioClockState, { kind: "TRACKING" }>,
  event: Extract<AudioClockEvent, { type: "AUDIO_PACKET_ARRIVED" }>,
): AudioClockTransition {
  const nominal = state.lastPtsUs + AUDIO_CLOCK_CONSTANTS.frameDurationUs;
  const rawLeadUs = Number(nominal - event.masterPtsUs);
  // 負方向（供給が遅延＝サンプル取りこぼし）は即時追従、正方向（単発到着スパイク）は減速追従で誤補正を防ぐ。
  const smoothedLeadUs =
    rawLeadUs < state.smoothedLeadUs
      ? rawLeadUs
      : state.smoothedLeadUs + 0.02 * (rawLeadUs - state.smoothedLeadUs);

  let correctionUs = 0;
  if (Math.abs(smoothedLeadUs) > AUDIO_CLOCK_CONSTANTS.leadDeadbandUs) {
    correctionUs = clampSlew(-smoothedLeadUs);
  }
  let ptsUs = nominal + BigInt(Math.round(correctionUs));
  if (ptsUs <= state.lastPtsUs) {
    ptsUs = state.lastPtsUs + 1n;
  }
  return {
    state: { kind: "TRACKING", lastPtsUs: ptsUs, smoothedLeadUs },
    effect: { type: "EMIT_AUDIO_PACKET", ptsUs },
  };
}

export function transitionAudioClock(
  state: AudioClockState,
  event: AudioClockEvent,
): AudioClockTransition {
  if (event.type === "RESET") {
    return { state: { kind: "UNANCHORED" }, effect: null };
  }

  switch (state.kind) {
    case "UNANCHORED": {
      if (event.packetsInChunk >= AUDIO_CLOCK_CONSTANTS.drainBurstMinPackets) {
        return {
          state: { kind: "DRAINING", drainedPackets: 1 },
          effect: { type: "DROP_STARTUP_BACKLOG_PACKET" },
        };
      }
      const ptsUs = anchorPtsUs(event);
      return {
        state: { kind: "TRACKING", lastPtsUs: ptsUs, smoothedLeadUs: 0 },
        effect: { type: "EMIT_AUDIO_PACKET", ptsUs },
      };
    }
    case "DRAINING": {
      const inBurst = event.packetsInChunk >= AUDIO_CLOCK_CONSTANTS.drainBurstMinPackets;
      if (inBurst && state.drainedPackets < AUDIO_CLOCK_CONSTANTS.drainMaxPackets) {
        return {
          state: { kind: "DRAINING", drainedPackets: state.drainedPackets + 1 },
          effect: { type: "DROP_STARTUP_BACKLOG_PACKET" },
        };
      }
      const ptsUs = anchorPtsUs(event);
      return {
        state: { kind: "TRACKING", lastPtsUs: ptsUs, smoothedLeadUs: 0 },
        effect: { type: "EMIT_AUDIO_PACKET", ptsUs },
      };
    }
    case "TRACKING":
      return trackPacket(state, event);
    default:
      return assertNever(state);
  }
}

export function initialAudioClockState(): AudioClockState {
  return { kind: "UNANCHORED" };
}
