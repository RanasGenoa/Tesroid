// AudioPlayer ライフサイクルの純粋状態機械（docs/domain/client-media.md §4/§7 裁定 1 準拠）。
// 時刻・キュー内容・Port 戻り値などシェルが観測した事実のみをイベントとして受け取り、
// 次の状態と宣言的副作用を返す。副作用の実際の執行は薄いシェル（scheduler / facade）だけが行う。
//
// 実装上の payload 配置:
// - `needsDeclickFade` は SCHEDULED 進入時に true 初期化とし、消費は SCHEDULED 内
//   （進入後初回 chunk）のみで起こるため SCHEDULED payload にのみ置く。STOPPED は設定値
//   `rebufferThresholdMs` のみを持つ。
// - hold は単一 payload `{ startedAtMs, timerHandle }` を STOPPED / SCHEDULED 共通で持つ。
//   現状実装は再生停止中も hold 発動可能で、drainSchedule の hold ゲートが cushion 判定より
//   先に効くため、STOPPED 側にも保持させなければ振る舞い不変が壊れる（不変条件 8 の単一
//   payload 保持は維持）。
import type { ClientBufferingMode } from "@tesroid/shared";
import { AUDIO_PLAYER_CONSTANTS } from "./audio-player-constants.js";
import { SYNC_CLOCK_CONSTANTS } from "./sync-clock.js";

/**
 * 音声 backlog の扱い方針（映像側 PreDecodePolicy と対称の純粋射影 VO）。
 * クライアントバッファ方針 LOW_LATENCY はライブエッジ維持のため過去 backlog を剪定対象とし、
 * LOSSLESS / NONE は意図的なタイムシフト蓄積なので剪定しない（仕様 04 §2.2・docs/domain/client-media.md）。
 */
export type AudioBacklogPolicy = "LIVE_BOUND" | "ACCUMULATE";

export function audioBacklogPolicyFromBufferingMode(mode: ClientBufferingMode): AudioBacklogPolicy {
  switch (mode) {
    case "LOW_LATENCY":
      return "LIVE_BOUND";
    case "LOSSLESS":
    case "NONE":
      return "ACCUMULATE";
    default:
      return assertNever(mode);
  }
}

/** hold 状態の単一 payload（startedAtMs + タイマーハンドル）。複数フラグへ分解しない（不変条件 8）。 */
export interface AudioPlayerHoldPayload {
  readonly startedAtMs: number;
  readonly timerHandle: unknown;
}

/** スケジュール済み再生アンカー。SCHEDULED payload にのみ存在し、他状態で構造上不存在（不変条件 2）。 */
export interface AudioPlayerAnchor {
  readonly ctxTimeSec: number;
  readonly ptsUs: number;
  /** 直近スケジュール済み chunk の終端 PTS。getPlaybackPtsUs 相当の天井に用いる。 */
  readonly lastScheduledEndPtsUs: number | null;
}

/** ライフサイクルの排他的判別ユニオン。ミュート（出力ゲート射影）とデコーダ構成は直交する別サブモデル。 */
export type AudioPlayerState =
  | { readonly kind: "CLOSED" }
  | {
      readonly kind: "STOPPED";
      readonly rebufferThresholdMs: number;
      /** SCHEDULED→STOPPED（underrun 検出）由来の停止のみ true。復帰剪定の発火条件を FSM 内に閉じる。 */
      readonly resumedAfterUnderrun?: true;
      readonly hold?: AudioPlayerHoldPayload;
    }
  | {
      readonly kind: "SCHEDULED";
      readonly anchor: AudioPlayerAnchor;
      readonly nextScheduleCtxTimeSec: number;
      /** SCHEDULED 進入時に true 初期化。進入後初回 chunk のデクリックフェードにのみ消費される。 */
      readonly needsDeclickFade: boolean;
      readonly hold?: AudioPlayerHoldPayload;
    };

/** CLOSED を除いた稼働中ライフサイクル（hold payload を保持し得る状態）。 */
export type AudioPlayerOpenState = Exclude<AudioPlayerState, { kind: "CLOSED" }>;

export const initialAudioPlayerState = (): AudioPlayerState => ({
  kind: "STOPPED",
  rebufferThresholdMs: AUDIO_PLAYER_CONSTANTS.initialCushionMs,
});

function assertNever(value: never): never {
  throw new Error(`Unhandled audio player event: ${JSON.stringify(value)}`);
}

/** 排他的ライフサイクルへの投入イベント。観測事実（時刻・gap・候補 chunk）のみを載せる。 */
export type AudioPlayerEvent =
  | { type: "CLOSED" }
  | { type: "EPOCH_RESET" }
  | { type: "HOLD_ON"; startedAtMs: number }
  | { type: "HOLD_OFF" }
  | { type: "HOLD_EXPIRED"; nowMs: number }
  | { type: "UNDERRUN_DETECTED"; gapMs: number }
  | { type: "SMALL_GAP"; gapMs: number; nowCtxTimeSec: number }
  | { type: "LIVE_JUMP_RESYNC" }
  | { type: "CUSHION_REACHED"; nowCtxTimeSec: number; firstChunkPtsUs: number }
  | {
      type: "SCHEDULE_TICK";
      candidates: ReadonlyArray<{ ptsUs: number; durationUs: number }>;
    };

/** 遷移関数が返す宣言的副作用。実行はシェルのみ（RESUME_AUDIO_CONTEXT / ARM / CANCEL / EMIT_*）。 */
export type AudioPlayerEffect =
  | { type: "RESUME_AUDIO_CONTEXT" }
  | { type: "ARM_HOLD_TIMER" }
  | { type: "CANCEL_HOLD_TIMER" }
  | { type: "EMIT_UNDERRUN"; gapMs: number; bufferedMs: number }
  | { type: "EMIT_RESUME"; bufferedMs: number };

export interface AudioPlayerTransitionResult {
  readonly state: AudioPlayerState;
  readonly effects: readonly AudioPlayerEffect[];
}

const unchanged = (state: AudioPlayerState): AudioPlayerTransitionResult => ({
  state,
  effects: [],
});

/** hold payload の解放。OPEN 状態から単一 payload のみを除去し、タイマー取消副作用を添える。 */
const releaseHold = (state: AudioPlayerOpenState): AudioPlayerTransitionResult => {
  const { hold: _removed, ...rest } = state;
  return {
    state: rest as AudioPlayerState,
    effects: [{ type: "CANCEL_HOLD_TIMER" }],
  };
};

const applyHoldOn = (
  state: AudioPlayerOpenState,
  event: { type: "HOLD_ON"; startedAtMs: number },
): AudioPlayerTransitionResult => {
  if (state.hold !== undefined) {
    return unchanged(state);
  }
  const hold: AudioPlayerHoldPayload = { startedAtMs: event.startedAtMs, timerHandle: null };
  const effects: AudioPlayerEffect[] = [{ type: "ARM_HOLD_TIMER" }];
  if (state.kind === "SCHEDULED") {
    // 停止済み再生の resume は行わず、スケジュール予約のみ再開させる。
    effects.unshift({ type: "RESUME_AUDIO_CONTEXT" });
  }
  return { state: { ...state, hold }, effects };
};

const holdExpired = (
  state: AudioPlayerOpenState,
  event: { type: "HOLD_EXPIRED"; nowMs: number },
): AudioPlayerTransitionResult => {
  const hold = state.hold;
  if (hold === undefined) {
    return unchanged(state);
  }
  // 450 ms（stallCushionMaxMs）到達でのみ自動解除。上位保留が継続する場合は新たな
  // VIDEO_HOLD_ON（setHoldForVideoBuffering）の再発動を待ち、ここでは再武装しない。
  if (event.nowMs - hold.startedAtMs < SYNC_CLOCK_CONSTANTS.stallCushionMaxMs) {
    return unchanged(state);
  }
  return releaseHold(state);
};

const liveJumpResync = (state: AudioPlayerOpenState): AudioPlayerTransitionResult => {
  // 仕様 04 §2.2・AC-22: live-jump flush への同時追従。映像と同一ジャンプ目標より古い PCM は
  // シェル側で既に破棄済みであり、ライフサイクルは 80 ms 再バッファ（underrun と同一閾値）で停止する。
  return {
    state: {
      kind: "STOPPED",
      rebufferThresholdMs: AUDIO_PLAYER_CONSTANTS.underrunRebufferMs,
      hold: state.hold,
    },
    effects: [],
  };
};

const cushionReached = (
  state: AudioPlayerOpenState,
  event: { type: "CUSHION_REACHED"; nowCtxTimeSec: number; firstChunkPtsUs: number },
  bufferedMs: number,
): AudioPlayerTransitionResult => {
  if (state.kind !== "STOPPED") {
    return unchanged(state);
  }
  const nextScheduleCtxTimeSec =
    event.nowCtxTimeSec + AUDIO_PLAYER_CONSTANTS.scheduleLookaheadMs / 1_000;
  return {
    state: {
      kind: "SCHEDULED",
      anchor: {
        ctxTimeSec: nextScheduleCtxTimeSec,
        ptsUs: event.firstChunkPtsUs,
        lastScheduledEndPtsUs: null,
      },
      nextScheduleCtxTimeSec,
      needsDeclickFade: true,
      hold: state.hold,
    },
    effects: [{ type: "EMIT_RESUME", bufferedMs }],
  };
};

const underrunDetected = (
  state: AudioPlayerOpenState,
  event: { type: "UNDERRUN_DETECTED"; gapMs: number },
  bufferedMs: number,
): AudioPlayerTransitionResult => {
  if (state.kind !== "SCHEDULED") {
    return unchanged(state);
  }
  return {
    state: {
      kind: "STOPPED",
      rebufferThresholdMs: AUDIO_PLAYER_CONSTANTS.underrunRebufferMs,
      resumedAfterUnderrun: true,
      hold: state.hold,
    },
    effects: [{ type: "EMIT_UNDERRUN", gapMs: Math.round(event.gapMs), bufferedMs }],
  };
};

const smallGap = (
  state: AudioPlayerOpenState,
  event: { type: "SMALL_GAP"; gapMs: number; nowCtxTimeSec: number },
): AudioPlayerTransitionResult => {
  if (state.kind !== "SCHEDULED") {
    return unchanged(state);
  }
  // gap ≤ underrunGapMs はアンカーを gap 分平行移動するのみで再バッファしない（AC-07/エッジケース 4）。
  return {
    state: {
      ...state,
      anchor: { ...state.anchor, ctxTimeSec: state.anchor.ctxTimeSec + event.gapMs / 1_000 },
      nextScheduleCtxTimeSec: event.nowCtxTimeSec,
    },
    effects: [],
  };
};

const scheduleTick = (
  state: AudioPlayerOpenState,
  event: {
    type: "SCHEDULE_TICK";
    candidates: ReadonlyArray<{ ptsUs: number; durationUs: number }>;
  },
): AudioPlayerTransitionResult => {
  if (state.kind !== "SCHEDULED") {
    return unchanged(state);
  }
  if (event.candidates.length === 0) {
    return unchanged(state);
  }
  let advanceSec = 0;
  let lastEndPtsUs: number | null = state.anchor.lastScheduledEndPtsUs;
  for (const candidate of event.candidates) {
    advanceSec += candidate.durationUs / 1_000_000;
    lastEndPtsUs = candidate.ptsUs + candidate.durationUs;
  }
  // デクリックフェードは SCHEDULED 進入後初回 chunk にのみ適用され、この tick で消費される。
  return {
    state: {
      ...state,
      needsDeclickFade: false,
      nextScheduleCtxTimeSec: state.nextScheduleCtxTimeSec + advanceSec,
      anchor: { ...state.anchor, lastScheduledEndPtsUs: lastEndPtsUs },
    },
    effects: [],
  };
};

/** 単一純粋遷移関数。ライフサイクル変更はこの関数へのイベント投入のみ（bool フラグ表現禁止）。 */
export function transitionAudioPlayerState(
  state: AudioPlayerState,
  event: AudioPlayerEvent,
  observed: { bufferedMs: number } = { bufferedMs: 0 },
): AudioPlayerTransitionResult {
  if (event.type !== "CLOSED" && state.kind === "CLOSED") {
    // CLOSED は終端状態。音声出力・スケジュール関連イベントは全て no-op。
    return unchanged(state);
  }
  switch (event.type) {
    case "CLOSED":
      return { state: { kind: "CLOSED" }, effects: [] };
    case "EPOCH_RESET": {
      const open = state as AudioPlayerOpenState;
      const hadHold = open.hold !== undefined;
      // 再生停止時は hold も完全クリアする（タイマー不在の hold 残留を防ぐ）。
      return {
        state: {
          kind: "STOPPED",
          rebufferThresholdMs: AUDIO_PLAYER_CONSTANTS.initialCushionMs,
        },
        effects: hadHold ? [{ type: "CANCEL_HOLD_TIMER" }] : [],
      };
    }
    case "HOLD_ON":
      return applyHoldOn(state as AudioPlayerOpenState, event);
    case "HOLD_OFF": {
      const open = state as AudioPlayerOpenState;
      if (open.hold === undefined) {
        return unchanged(state);
      }
      return releaseHold(open);
    }
    case "HOLD_EXPIRED":
      return holdExpired(state as AudioPlayerOpenState, event);
    case "UNDERRUN_DETECTED":
      return underrunDetected(state as AudioPlayerOpenState, event, observed.bufferedMs);
    case "SMALL_GAP":
      return smallGap(state as AudioPlayerOpenState, event);
    case "LIVE_JUMP_RESYNC":
      return liveJumpResync(state as AudioPlayerOpenState);
    case "CUSHION_REACHED":
      return cushionReached(state as AudioPlayerOpenState, event, observed.bufferedMs);
    case "SCHEDULE_TICK":
      return scheduleTick(state as AudioPlayerOpenState, event);
    default:
      return assertNever(event);
  }
}

// --- 純粋セレクタ（観測可能値の計算。シェルは Port 観測値のみ渡す） ---

/**
 * getPlaybackPtsUs 相当: 音声再生 PTS の線形外挿 + 直近スケジュール終端天井（仕様 04 §2.3）。
 * ミュート時の null ゲートは出力ゲート射影なのでファサード側で適用する。
 */
export function playbackPtsUsFromState(
  state: AudioPlayerState,
  ctxCurrentTimeSec: number,
): number | null {
  if (state.kind !== "SCHEDULED") {
    return null;
  }
  const elapsedSec = Math.max(0, ctxCurrentTimeSec - state.anchor.ctxTimeSec);
  const estimatedPtsUs = state.anchor.ptsUs + elapsedSec * 1_000_000;
  if (state.anchor.lastScheduledEndPtsUs !== null) {
    // スケジュール枯渇後は再生完了時刻から audioExtrapolationMaxMs 超で idle 扱いとし、
    // 凍結した天井 PTS を有効マスターとして供給し続けない（仕様 04 §2.3 アイドル条項）。
    const exhaustedCtxSec =
      state.anchor.ctxTimeSec +
      (state.anchor.lastScheduledEndPtsUs - state.anchor.ptsUs) / 1_000_000;
    if (
      ctxCurrentTimeSec - exhaustedCtxSec >
      SYNC_CLOCK_CONSTANTS.audioExtrapolationMaxMs / 1_000
    ) {
      return null;
    }
    return Math.min(estimatedPtsUs, state.anchor.lastScheduledEndPtsUs);
  }
  return estimatedPtsUs;
}

/** getBufferedMs 相当: PCM キュー滞留 + SCHEDULED の予約済み再生窓。 */
export function bufferedMsFromState(
  state: AudioPlayerState,
  queuedDurationUs: number,
  ctxCurrentTimeSec: number | null,
): number {
  const queuedMs = queuedDurationUs / 1_000;
  const scheduledMs =
    state.kind === "SCHEDULED" && ctxCurrentTimeSec !== null
      ? Math.max(0, (state.nextScheduleCtxTimeSec - ctxCurrentTimeSec) * 1_000)
      : 0;
  return queuedMs + scheduledMs;
}

/**
 * underrun 復帰剪定の保持量（ms）。停止理由が underrun のときのみ非 null を返し、
 * 新規開始・hold 解除・live-jump 復帰では剪定しない（発火条件の単一定義、仕様 04 §2.2）。
 */
export const recoveryPruneRetainMs = (state: AudioPlayerState): number | null =>
  state.kind === "STOPPED" && state.resumedAfterUnderrun === true
    ? state.rebufferThresholdMs
    : null;
