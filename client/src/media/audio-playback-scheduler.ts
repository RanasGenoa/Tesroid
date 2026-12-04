// PCM キューと Web Audio スケジューリングの所有スライス（docs/domain/client-media.md §4 集約内部）。
// ライフサイクル変更は純粋遷移関数 transitionAudioPlayerState へのイベント投入のみで行い、
// 本スライスは宣言的副作用の実行シェル（バッファ生成・source 起動・telemetry）に留まる。

import type { ClientClock, ClientTimerHandle } from "../transport/ports.js";
import { applyDeclickFadeIn } from "./audio-pcm-utils.js";
import { AUDIO_PLAYER_CONSTANTS } from "./audio-player-constants.js";
import {
  type AudioBacklogPolicy,
  type AudioPlayerEffect,
  type AudioPlayerEvent,
  type AudioPlayerOpenState,
  type AudioPlayerState,
  initialAudioPlayerState,
  playbackPtsUsFromState,
  recoveryPruneRetainMs,
  transitionAudioPlayerState,
} from "./audio-player-state.js";
import type { AudioBufferSourceNodeLike, AudioContextLike, AudioGainNodeLike } from "./ports.js";
import { SYNC_CLOCK_CONSTANTS } from "./sync-clock.js";

export interface QueuedPcmChunk {
  readonly ptsUs: number;
  readonly durationUs: number;
  readonly left: Float32Array<ArrayBuffer>;
  readonly right: Float32Array<ArrayBuffer>;
}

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
  private readonly pcmQueue: QueuedPcmChunk[] = [];
  private queuedDurationUs = 0;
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
    return this.queuedDurationUs;
  }

  /** dispose 終端遷移（CLOSED）。以後の lifecycle 系イベントは全て no-op。 */
  transitionClosed(): void {
    this.transition({ type: "CLOSED" });
  }

  // --- PCM 供給経路（デコーダ出力ゲートを通過した chunk の受け取り） ---

  enqueue(chunk: QueuedPcmChunk): void {
    this.pcmQueue.push(chunk);
    this.queuedDurationUs += chunk.durationUs;

    // stale 破棄は再生地点より 1.5 s 超遅れた場合のみ、≤60 ms 地点まで一括で再同期する（仕様 04 AC-14）。
    this.dropStaleChunks();

    const maxBufferedUs = AUDIO_PLAYER_CONSTANTS.maxBufferedMs * 1_000;
    while (this.queuedDurationUs > maxBufferedUs && this.pcmQueue.length > 0) {
      const dropped = this.pcmQueue.shift();
      if (dropped !== undefined) {
        this.queuedDurationUs = Math.max(0, this.queuedDurationUs - dropped.durationUs);
      }
    }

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
    this.pcmQueue.length = 0;
    this.queuedDurationUs = 0;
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
    while (this.pcmQueue.length > 0) {
      const head = this.pcmQueue[0];
      if (head === undefined || head.ptsUs + head.durationUs >= jumpTargetPtsUs) {
        break;
      }
      this.pcmQueue.shift();
      this.queuedDurationUs = Math.max(0, this.queuedDurationUs - head.durationUs);
    }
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
    const tail = this.pcmQueue[this.pcmQueue.length - 1];
    // バックログ実在ガード: 目標まで届く最新断片が無いなら破棄できる backlog は存在しない（AC-04 保護）。
    if (tail === undefined || tail.ptsUs + tail.durationUs < targetPtsUs) {
      return false;
    }
    let droppedCount = 0;
    while (this.pcmQueue.length > 0) {
      const head = this.pcmQueue[0];
      if (head === undefined || head.ptsUs + head.durationUs >= targetPtsUs) {
        break;
      }
      this.pcmQueue.shift();
      this.queuedDurationUs = Math.max(0, this.queuedDurationUs - head.durationUs);
      droppedCount += 1;
    }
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
    if (
      audio === null ||
      gain === null ||
      audio.state !== "running" ||
      this.pcmQueue.length === 0
    ) {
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
      if (this.queuedDurationUs / 1_000 < requiredCushionMs) {
        return;
      }
      // 一次防御: underrun 由来停止の復帰でのみ、クッション超に滞留した過去 backlog を
      // 剪定し、音声再生位置をライブ端近傍へ自己完結で戻す（仕様 04 §2.2・#168 機構）。
      const retainMs = recoveryPruneRetainMs(this.lifecycle);
      if (retainMs !== null) {
        this.pruneBacklogOnRecovery(retainMs);
      }
      const first = this.pcmQueue[0];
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
    const candidates: QueuedPcmChunk[] = [];
    // 仮想カーソルで先読み上限を判定する（遷移確定前の候補収集では状態を進ませず投影のみ行う）。
    let projectedNextSec = this.lifecycle.nextScheduleCtxTimeSec;
    while (this.pcmQueue.length > 0) {
      if (projectedNextSec - nowSec >= maxAheadSec) {
        break;
      }
      // 音声先走り保持: 映像進行より 8 s 超先行する音声は再生スケジュールしない（仕様 04 AC-14）。
      const head = this.pcmQueue[0];
      const videoProgressPtsUs = this.ctx.videoProgress();
      if (
        head !== undefined &&
        videoProgressPtsUs !== null &&
        head.ptsUs > videoProgressPtsUs + AUDIO_PLAYER_CONSTANTS.videoLeadHoldMs * 1_000
      ) {
        break;
      }
      const chunk = this.pcmQueue.shift();
      if (chunk === undefined) {
        break;
      }
      this.queuedDurationUs = Math.max(0, this.queuedDurationUs - chunk.durationUs);
      candidates.push(chunk);
      projectedNextSec += chunk.durationUs / 1_000_000;
    }

    const fadeInFirst = this.lifecycle.kind === "SCHEDULED" && this.lifecycle.needsDeclickFade;
    const scheduleBaseSec =
      this.lifecycle.kind === "SCHEDULED" ? this.lifecycle.nextScheduleCtxTimeSec : 0;
    this.transition({
      type: "SCHEDULE_TICK",
      candidates: candidates.map((chunk) => ({ ptsUs: chunk.ptsUs, durationUs: chunk.durationUs })),
    });

    let cursorSec = scheduleBaseSec;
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

  /**
   * 一次防御の剪定（LIVE_BOUND の underrun 復帰時のみ）。クッション超に滞留した過去
   * backlog を破棄し再生位置をライブ端近傍へ戻す。これをしないと音声クロックが音切れ
   * 時間分だけ恒久的に遅れ続け avDrift が単調蓄積する（#168 機構）。
   * 通常再生中（SCHEDULED）の ≤1.5 s ジッタ無破棄保証（AC-14）は stop 済み経路のため影響しない。
   */
  private pruneBacklogOnRecovery(retainMs: number): void {
    if (this.backlogPolicy !== "LIVE_BOUND") {
      return;
    }
    const requiredCushionUs = retainMs * 1_000;
    const videoProgressPtsUs = this.ctx.videoProgress();
    let droppedCount = 0;
    while (this.pcmQueue.length > 1) {
      const last = this.pcmQueue[this.pcmQueue.length - 1];
      if (last === undefined || this.queuedDurationUs - last.durationUs < requiredCushionUs) {
        break;
      }
      const head = this.pcmQueue[0];
      // 映像がまだ到達していない未来断片は供給リードとして保持する（剪定は過去 backlog のみ）。
      if (head === undefined || (videoProgressPtsUs !== null && head.ptsUs >= videoProgressPtsUs)) {
        break;
      }
      const dropped = this.pcmQueue.shift();
      if (dropped === undefined) {
        break;
      }
      this.queuedDurationUs = Math.max(0, this.queuedDurationUs - dropped.durationUs);
      droppedCount += 1;
    }
    if (droppedCount > 0) {
      this.ctx.emitTelemetry("stale_drop", {
        count: droppedCount,
        reason: "underrun_recovery_prune",
      });
    }
  }

  private dropStaleChunks(): void {
    const ctx = this.ctx.audioContext();
    const playbackPtsUs =
      ctx === null ? null : playbackPtsUsFromState(this.lifecycle, ctx.currentTime);
    if (playbackPtsUs === null) {
      return;
    }
    const staleBoundaryUs = playbackPtsUs - AUDIO_PLAYER_CONSTANTS.staleDropBehindMs * 1_000;
    // 1.5 s 以内のジッタでは絶対に破棄しない（仕様 04 AC-14）。
    if (!this.pcmQueue.some((chunk) => chunk.ptsUs + chunk.durationUs < staleBoundaryUs)) {
      return;
    }
    // stale 発生時は再生地点+60 ms まで一括で再同期する。
    const resyncTargetUs = playbackPtsUs + AUDIO_PLAYER_CONSTANTS.staleResyncLeadMs * 1_000;
    let droppedCount = 0;
    for (let i = this.pcmQueue.length - 1; i >= 0; i -= 1) {
      const chunk = this.pcmQueue[i];
      if (chunk === undefined || chunk.ptsUs + chunk.durationUs >= resyncTargetUs) {
        continue;
      }
      this.pcmQueue.splice(i, 1);
      this.queuedDurationUs = Math.max(0, this.queuedDurationUs - chunk.durationUs);
      droppedCount += 1;
    }
    if (droppedCount > 0) {
      this.ctx.emitTelemetry("stale_drop", { count: droppedCount });
    }
  }

  // --- 内部: 遷移投入と副作用実行 ---

  private stateHasHold(): boolean {
    return this.lifecycle.kind !== "CLOSED" && this.lifecycle.hold !== undefined;
  }

  /** CLOSED を除外した open 状態として返す（遷移関数側の open 仮型への橋渡し）。 */
  private openState(): AudioPlayerOpenState {
    return this.lifecycle as AudioPlayerOpenState;
  }

  private holdOf(state: AudioPlayerOpenState): boolean {
    return state.hold !== undefined;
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
    const bufferedMs = Math.round(this.queuedDurationUs / 1_000);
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
        this.ctx.emitTelemetry("underrun", {
          gapMs: effect.gapMs,
          bufferedMs: effect.bufferedMs,
        });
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
    if (this.holdOf(this.openState())) {
      this.stampHoldTimerHandle(this.holdTimer);
    }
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
