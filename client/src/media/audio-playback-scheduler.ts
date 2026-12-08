// Web Audio スケジューリング実行スライス（docs/domain/client-media.md §4 集約内部）。
// PCM キューの所有・破棄判定・duration 会計は audio-pcm-queue.ts（純粋境界）が持つ。
// 本スライスは AudioPlayerState 遷移投入と宣言的副作用の実行シェル
// （バッファ生成・source 起動・telemetry・hold タイマー）に専念する。

import type { ClientClock, ClientTimerHandle } from "../transport/ports.js";
import { AudioPcmQueue, type QueuedPcmChunk } from "./audio-pcm-queue.js";
import { applyDeclickFadeIn } from "./audio-pcm-utils.js";
import { AUDIO_PLAYER_CONSTANTS } from "./audio-player-constants.js";
import {
  type AudioBacklogPolicy,
  type AudioPlayerEffect,
  type AudioPlayerEvent,
  type AudioPlayerState,
  initialAudioPlayerState,
  playbackPtsUsFromState,
  recoveryPruneRetainMs,
  transitionAudioPlayerState,
} from "./audio-player-state.js";
import type { AudioBufferSourceNodeLike, AudioContextLike, AudioGainNodeLike } from "./ports.js";
import { SYNC_CLOCK_CONSTANTS } from "./sync-clock.js";

export type { QueuedPcmChunk } from "./audio-pcm-queue.js";

/** ファサードが実装する狭い scheduling context（共有可変状態の直接参照は禁止）。 */
export interface AudioSchedulingContext {
  clock(): ClientClock;
  lifecycle(): AudioPlayerState;
  isMuted(): boolean;
  videoProgress(): number | null;
  audioContext(): AudioContextLike | null;
  gain(): AudioGainNodeLike | null;
  resumeAudioContext(): void;
  emitTelemetry(kind: "underrun" | "resume" | "stale_drop", detail: Record<string, unknown>): void;
}

export class AudioPlaybackScheduler {
  private lifecycle: AudioPlayerState = initialAudioPlayerState();
  private readonly activeSources = new Set<AudioBufferSourceNodeLike>();
  private readonly queue = new AudioPcmQueue();
  private holdTimer: ClientTimerHandle | null = null;
  private underrunCount = 0;
  private backlogPolicy: AudioBacklogPolicy = "LIVE_BOUND";

  constructor(private readonly ctx: AudioSchedulingContext) {}

  /** 方針は上位（sync-step の純粋射影）からの供給のみ。ここで条件分岐を作らない。 */
  setBacklogPolicy(policy: AudioBacklogPolicy): void {
    this.backlogPolicy = policy;
  }

  // --- ライフサイクル参照（ファサードの公開セレクタの結線元） ---

  state(): AudioPlayerState {
    return this.lifecycle;
  }

  isClosed(): boolean {
    return this.lifecycle.kind === "CLOSED";
  }

  getUnderrunCount(): number {
    return this.underrunCount;
  }

  getQueuedDurationUs(): number {
    return this.queue.totalDurationUs();
  }

  /**
   * 指定 PTS 境界を超える断片が存在するか（最新断片の開始 PTS で判定・キューは PTS 昇順）。
   * 映像進行による videoLeadHoldMs 保留解除の検出に用いる（仕様 04 AC-36）。
   */
  hasChunksBeyond(boundaryPtsUs: number): boolean {
    const tail = this.queue.tailPtsUs();
    return tail !== null && tail > boundaryPtsUs;
  }

  /** dispose 終端遷移（CLOSED）。以後の lifecycle 系イベントは全て no-op。 */
  transitionClosed(): void {
    this.transition({ type: "CLOSED" });
  }

  // --- PCM 供給経路（デコーダ出力ゲートを通過した chunk の受け取り） ---

  enqueue(chunk: QueuedPcmChunk): void {
    this.queue.push(chunk);

    // stale 破棄は再生地点より 1.5 s 超遅れた場合のみ、≤60 ms 地点まで一括で再同期する（仕様 04 AC-14）。
    this.dropStaleChunks();
    this.queue.trimOverCap(AUDIO_PLAYER_CONSTANTS.maxBufferedMs * 1_000);
    this.drain();
  }

  // --- hold（映像バッファリング保留）の発動 / 解除。payload は lifecycle 側の単一保持 ---

  armHold(): void {
    this.transition({ type: "HOLD_ON", startedAtMs: this.ctx.clock().nowMs() });
  }

  releaseHoldManually(): void {
    this.transition({ type: "HOLD_OFF" });
  }

  cancelHoldTimer(): void {
    if (this.holdTimer !== null) {
      this.ctx.clock().clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
  }

  // --- 再生停止・キュークリア（epoch reset / dispose / ミュート時に呼ぶ） ---

  clear(): void {
    this.cancelHoldTimer();
    this.stopAllSources();
    this.queue.clear();
    // CLOSED は終端状態のまま（dispose 後の再 clear で lifecycle が reopen しない）。
    this.transition({ type: "EPOCH_RESET" });
  }

  private stopAllSources(): void {
    for (const source of this.activeSources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Ignore stop errors on sources that have already completed.
      }
      try {
        source.disconnect?.();
      } catch {
        // Ignore disconnect errors on detached audio nodes.
      }
    }
    this.activeSources.clear();
  }

  // --- live-jump flush への音声同時追従（仕様 04 §2.2・AC-22。判定は遷移関数、本メソッドは実行シェル） ---

  jumpToLive(jumpTargetPtsUs: number): void {
    if (this.isClosed()) {
      return;
    }
    // 旧位置から再生中のスケジュール済み source を全停止し、ジャンプ目標より完全に古い PCM を頭から破棄する。
    // 目標を跨ぐ断片は継ぎ目の無音窓を避けるため保持する。
    this.stopAllSources();
    this.queue.dropChunksEndingBefore(jumpTargetPtsUs);
    this.transition({ type: "LIVE_JUMP_RESYNC" });
  }

  /**
   * ライブエッジ再アンカーの音声同時追従（仕様 04 §2.3 二次安全網。判定は sync-clock、
   * 本メソッドは実行シェル）。事前条件を満たさない場合は一切変更なく false を返す。
   * 目標を跨ぐ断片は jumpToLive と同様に継ぎ目の無音窓回避のため保持する。
   */
  reanchorToLiveTarget(targetPtsUs: number): boolean {
    if (this.isClosed() || this.backlogPolicy !== "LIVE_BOUND") {
      return false;
    }
    // バックログ実在ガード: 目標まで届く最新断片が無いなら破棄できる backlog は存在しない（AC-04 保護）。
    if (!this.queue.hasCoverageReaching(targetPtsUs)) {
      return false;
    }
    const droppedCount = this.queue.dropChunksEndingBefore(targetPtsUs);
    if (droppedCount === 0) {
      return false;
    }
    this.stopAllSources();
    this.transition({ type: "LIVE_JUMP_RESYNC" });
    this.ctx.emitTelemetry("stale_drop", { count: droppedCount, reason: "live_edge_reanchor" });
    return true;
  }

  // --- スケジューリング本体（判定は遷移関数、本メソッドは実行シェル） ---

  drain(): void {
    if (this.isClosed() || this.ctx.isMuted()) {
      return;
    }
    const audio = this.ctx.audioContext();
    const gain = this.ctx.gain();
    if (audio === null || gain === null || audio.state !== "running" || this.queue.size() === 0) {
      return;
    }

    if (this.stateHasHold()) {
      // hold 中は 450 ms（stallCushionMaxMs）タイムアウトまでスケジュール停止（不変条件 8）。
      this.transition({ type: "HOLD_EXPIRED", nowMs: this.ctx.clock().nowMs() });
      if (this.stateHasHold()) {
        return;
      }
    }

    const nowSec = audio.currentTime;
    if (this.lifecycle.kind === "SCHEDULED") {
      const gapMs = (nowSec - this.lifecycle.nextScheduleCtxTimeSec) * 1_000;
      if (gapMs > AUDIO_PLAYER_CONSTANTS.underrunGapMs) {
        this.transition({ type: "UNDERRUN_DETECTED", gapMs });
      } else if (gapMs > 0) {
        this.transition({ type: "SMALL_GAP", gapMs, nowCtxTimeSec: nowSec });
      }
    }

    if (this.lifecycle.kind === "STOPPED") {
      const requiredCushionMs = this.lifecycle.rebufferThresholdMs + this.adaptiveDelayGateMs();
      if (this.queue.totalDurationUs() / 1_000 < requiredCushionMs) {
        return;
      }
      // 一次防御: underrun 由来停止の復帰でのみ、クッション超に滞留した過去 backlog を
      // 剪定し、音声再生位置をライブ端近傍へ自己完結で戻す（仕様 04 §2.2）。
      this.pruneBacklogOnRecovery();
      const first = this.queue.peekHead();
      if (first === undefined) {
        return;
      }
      this.transition({
        type: "CUSHION_REACHED",
        nowCtxTimeSec: nowSec,
        firstChunkPtsUs: first.ptsUs,
      });
    }

    // 以後のスケジュール実行は SCHEDULED のみ。
    if (this.lifecycle.kind !== "SCHEDULED") {
      return;
    }

    const maxAheadSec =
      (AUDIO_PLAYER_CONSTANTS.maxScheduleLookaheadMs + this.adaptiveDelayGateMs()) / 1_000;
    // 仮想カーソルで先読み上限を判定する（遷移確定前の候補収集では状態を進ませず投影のみ行う）。
    const candidates = this.queue.collectScheduleCandidates(
      this.lifecycle.nextScheduleCtxTimeSec,
      nowSec,
      maxAheadSec,
      this.ctx.videoProgress(),
    );

    if (candidates.length === 0) {
      return;
    }

    const fadeInFirst = this.lifecycle.needsDeclickFade;
    let cursorSec = this.lifecycle.nextScheduleCtxTimeSec;
    this.transition({
      type: "SCHEDULE_TICK",
      candidates: candidates.map((chunk) => ({ ptsUs: chunk.ptsUs, durationUs: chunk.durationUs })),
    });

    let index = 0;
    for (const chunk of candidates) {
      if (fadeInFirst && index === 0) {
        applyDeclickFadeIn(chunk.left, chunk.right, audio.sampleRate);
      }
      index += 1;

      const buffer = audio.createBuffer(
        AUDIO_PLAYER_CONSTANTS.channels,
        chunk.left.length,
        audio.sampleRate,
      );
      buffer.copyToChannel(chunk.left, 0);
      buffer.copyToChannel(chunk.right, 1);

      const source = audio.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = 1.0;
      source.connect(gain);
      this.activeSources.add(source);
      source.onended = () => {
        this.activeSources.delete(source);
        // 再生完了イベント起点の音声供給で自己持続させる（新規デコード出力の到着に依存せず無音窓を作らない）。
        this.drain();
      };
      source.start(cursorSec);
      cursorSec += chunk.durationUs / 1_000_000;
    }
  }

  // --- stale 一括破棄（再生地点 >1.5 s 遅れの chunk が 1 つでも存在する場合のみ +60 ms まで） ---

  private dropStaleChunks(): void {
    const ctx = this.ctx.audioContext();
    const playbackPtsUs =
      ctx === null ? null : playbackPtsUsFromState(this.lifecycle, ctx.currentTime);
    if (playbackPtsUs === null) {
      return;
    }
    const droppedCount = this.queue.dropStaleUpTo(playbackPtsUs);
    if (droppedCount > 0) {
      this.ctx.emitTelemetry("stale_drop", { count: droppedCount });
    }
  }

  /**
   * 一次防御の剪定（LIVE_BOUND の underrun 復帰時のみ）。クッション超に滞留した過去
   * backlog を破棄し再生位置をライブ端近傍へ戻す。これをしないと音声クロックが音切れ
   * 時間分だけ恒久的に遅れ続け avDrift が単調蓄積する。
   * 基準点はライブ端（このキューの終端）であり、最終描画映像 PTS に束縛されない
   * （映像停滞中は stale 化し剪定が 0 件に固定されるため、仕様 04 §2.2 / AC-30）。
   * 通常再生中（SCHEDULED）の ≤1.5 s ジッタ無破棄保証（AC-14）は stop 済み経路のため影響しない。
   */
  private pruneBacklogOnRecovery(): void {
    if (this.backlogPolicy !== "LIVE_BOUND") {
      return;
    }
    const retainMs = recoveryPruneRetainMs(this.lifecycle);
    if (retainMs === null) {
      return;
    }
    const droppedCount = this.queue.pruneBacklogKeepingCushion(retainMs, this.queue.tailPtsUs());
    if (droppedCount > 0) {
      this.ctx.emitTelemetry("stale_drop", {
        count: droppedCount,
        reason: "underrun_recovery_prune",
      });
    }
  }

  // --- 内部: 遷移投入と副作用実行 ---

  private stateHasHold(): boolean {
    return this.lifecycle.kind !== "CLOSED" && this.lifecycle.hold !== undefined;
  }

  /** adaptiveDelayMs は設定値（スケジュール窓の計算にのみ関与。状態ユニオンには含めない）。 */
  setAdaptiveDelayMs(delayMs: number): void {
    this.adaptiveDelayMs = delayMs;
  }

  private adaptiveDelayGateMs(): number {
    return this.adaptiveDelayMs;
  }

  private adaptiveDelayMs = 0;

  private transition(event: AudioPlayerEvent): void {
    const bufferedMs = Math.round(this.queue.totalDurationUs() / 1_000);
    const result = transitionAudioPlayerState(this.lifecycle, event, { bufferedMs });
    this.lifecycle = result.state;
    for (const effect of result.effects) {
      this.runEffect(effect);
    }
  }

  private runEffect(effect: AudioPlayerEffect): void {
    switch (effect.type) {
      case "RESUME_AUDIO_CONTEXT":
        this.ctx.resumeAudioContext();
        break;
      case "ARM_HOLD_TIMER":
        this.armHoldReleaseTimer();
        break;
      case "CANCEL_HOLD_TIMER":
        this.cancelHoldTimer();
        break;
      case "EMIT_UNDERRUN":
        this.underrunCount += 1;
        this.ctx.emitTelemetry("underrun", { gapMs: effect.gapMs, bufferedMs: effect.bufferedMs });
        break;
      case "EMIT_RESUME":
        if (this.underrunCount > 0) {
          this.ctx.emitTelemetry("resume", { bufferedMs: effect.bufferedMs });
        }
        break;
    }
  }

  private armHoldReleaseTimer(): void {
    this.cancelHoldTimer();
    this.holdTimer = this.ctx.clock().setTimeout(() => {
      this.holdTimer = null;
      const wasHolding = this.stateHasHold();
      this.transition({ type: "HOLD_EXPIRED", nowMs: this.ctx.clock().nowMs() });
      if (wasHolding && !this.stateHasHold()) {
        this.drain();
      }
    }, SYNC_CLOCK_CONSTANTS.stallCushionMaxMs);
    // hold payload が存在しない場合は stampHoldTimerHandle 側で no-op（単一ガードに集約）。
    this.stampHoldTimerHandle(this.holdTimer);
  }

  /** hold payload へ保持した単一 payload を差し替え再設定する（外部からは single event path のみ）。 */
  private stampHoldTimerHandle(handle: ClientTimerHandle): void {
    const state = this.lifecycle;
    if (state.kind === "CLOSED" || state.hold === undefined) {
      return;
    }
    const hold = { startedAtMs: state.hold.startedAtMs, timerHandle: handle };
    this.lifecycle = { ...state, hold };
  }
}
