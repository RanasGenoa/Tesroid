// AudioPlayerPipeline — 音声再生集約のファサード（docs/domain/client-media.md §4/§7 裁定 1 準拠）。
// 公開 API のシグネチャは不変。内部は 3 モジュールへ分離する:
//   - audio-player-state.ts      : ライフサイクル排他的判別ユニオン + 純粋遷移関数 + 純粋セレクタ
//   - audio-playback-scheduler.ts: PCM キュー / Web Audio スケジューリング / hold タイマーの所有スライス
//   - audio-decoder-subsystem.ts : デコーダ構成サブモデル（configured / decoderGen / activeEpoch）
// ミュートはライフサイクルに含めず出力ゲート射影（gain 制御）として本ファサードが保持する。

import { type ClientClock, createBrowserClock } from "../transport/ports.js";
import {
  createBrowserAudioDecoderFactory,
  defaultBrowserAudioContextFactory,
} from "./audio-browser-ports.js";
import { type AudioDecoderContext, AudioDecoderSubsystem } from "./audio-decoder-subsystem.js";
import { AudioPlaybackScheduler, type AudioSchedulingContext } from "./audio-playback-scheduler.js";
import { AUDIO_PLAYER_CONSTANTS } from "./audio-player-constants.js";
import {
  type AudioBacklogPolicy,
  bufferedMsFromState,
  playbackPtsUsFromState,
} from "./audio-player-state.js";
import type {
  AudioContextFactory,
  AudioContextLike,
  AudioDecoderFactory,
  AudioGainNodeLike,
  PlaybackObserverPort,
} from "./ports.js";
import { SYNC_CLOCK_CONSTANTS } from "./sync-clock.js";

export { AUDIO_PLAYER_CONSTANTS } from "./audio-player-constants.js";

// av_drift 付帯診断の読み取り専用型（仕様 08 AC-10）。
export type AudioContextDiagState = AudioContextState | "none";

export interface AudioPlayerPipelineOptions {
  readonly clock?: ClientClock;
  readonly decoderFactory?: AudioDecoderFactory;
  readonly audioContextFactory?: AudioContextFactory;
  readonly observer?: Pick<PlaybackObserverPort, "emitTelemetry">;
}

export class AudioPlayerPipeline {
  private readonly clockImpl: ClientClock;
  private readonly audioContextFactory: AudioContextFactory;

  // --- 出力ゲート射影（ミュート / ゲイン。ライフサイクルと直交する設定値。不変条件 10: 新設禁止） ---

  private muted = false;
  private targetGain: number = AUDIO_PLAYER_CONSTANTS.defaultGain;
  // 映像描画の進行 PTS。音声の先走り保持（仕様 04 AC-14）にのみ用いる。
  private videoProgressPtsUs: number | null = null;

  // --- AudioContext / ゲインの所有（Port 生成失敗時は null のまま待機） ---

  private ctx: AudioContextLike | null = null;
  private gainNode: AudioGainNodeLike | null = null;
  // context_state テレメトリの直前状態（仕様 08 AC-10）。null は購読解除済み。
  private ctxStateForTelemetry: AudioContextState | null = null;

  private readonly scheduler: AudioPlaybackScheduler;
  private readonly decoder: AudioDecoderSubsystem;
  private readonly observer: Pick<PlaybackObserverPort, "emitTelemetry"> | undefined;

  // スライスへ渡す狭い context（private 結線限定。集約ルートの公開 API は必要最小限のまま）。
  private readonly schedCtx: AudioSchedulingContext = {
    clock: () => this.clockImpl,
    lifecycle: () => this.scheduler.state(),
    isMuted: () => this.muted,
    videoProgress: () => this.videoProgressPtsUs,
    audioContext: () => this.ctx,
    gain: () => this.gainNode,
    resumeAudioContext: () => {
      if (this.ctx !== null && this.ctx.state !== "closed") {
        void this.ctx.resume().catch(() => {});
      }
    },
    emitTelemetry: (kind, detail) => {
      this.observer?.emitTelemetry("audio", kind, detail);
    },
  };

  private readonly decoderCtx: AudioDecoderContext = {
    isClosed: () => this.scheduler.isClosed(),
    isMuted: () => this.muted,
  };

  constructor(options: AudioPlayerPipelineOptions = {}) {
    this.clockImpl = options.clock ?? createBrowserClock();
    this.audioContextFactory = options.audioContextFactory ?? defaultBrowserAudioContextFactory;
    this.observer = options.observer;
    this.scheduler = new AudioPlaybackScheduler(this.schedCtx);
    this.decoder = new AudioDecoderSubsystem(
      this.decoderCtx,
      options.decoderFactory ?? createBrowserAudioDecoderFactory(),
      this.scheduler,
    );
  }

  // --- 公開 API（シグネチャ不変。docs/domain/client-media.md 集約ルート契約） ---

  // Spec: docs/specs/04-client-playback-avsync.md#2.2
  async unlock(): Promise<void> {
    if (this.scheduler.isClosed()) {
      return;
    }
    this.ensureAudioContext();
    if (this.ctx === null) {
      return;
    }
    if (this.ctx.state === "suspended") {
      await this.ctx.resume();
    }
    this.scheduler.drain();
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2
  async configure(opusHeadBytes: Uint8Array, streamEpoch: number): Promise<boolean> {
    if (this.scheduler.isClosed() || streamEpoch < this.decoder.currentEpoch()) {
      return false;
    }

    // Same-epoch Opus CONFIG 再送は冪等（音声ギャップなく連続再生）。
    if (this.decoder.isConfiguredFor(streamEpoch)) {
      return true;
    }

    // epoch 前進時はファサード側でスケジューラも同時クリアする（旧 epoch の
    // PCM キュー・再生中ソース・アンカー・videoProgressPtsUs を残留させない）。
    if (streamEpoch > this.decoder.currentEpoch()) {
      this.decoder.resetForNewEpoch(streamEpoch);
      this.videoProgressPtsUs = null;
      this.scheduler.clear();
    }

    this.ensureAudioContext();
    return this.decoder.configure(opusHeadBytes, streamEpoch);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2
  decode(opusPayload: Uint8Array, ptsUs: number, streamEpoch: number): void {
    this.decoder.decode(opusPayload, ptsUs, streamEpoch);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2
  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      if (this.gainNode !== null) {
        this.gainNode.gain.value = 0;
      }
      this.videoProgressPtsUs = null;
      this.scheduler.clear();
      return;
    }
    if (this.gainNode !== null) {
      this.gainNode.gain.value = this.targetGain;
    }
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2
  setGain(gain: number): void {
    if (!Number.isFinite(gain)) {
      return;
    }
    this.targetGain = Math.min(1, Math.max(0, gain));
    if (!this.muted && this.gainNode !== null) {
      this.gainNode.gain.value = this.targetGain;
    }
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  setAdaptiveDelayMs(delayMs: number): void {
    if (!Number.isFinite(delayMs)) {
      return;
    }
    this.scheduler.setAdaptiveDelayMs(
      Math.min(SYNC_CLOCK_CONSTANTS.adaptiveDelayMaxMs, Math.max(0, delayMs)),
    );
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2
  setVideoProgressPtsUs(ptsUs: number | null): void {
    const next = ptsUs !== null && Number.isFinite(ptsUs) ? ptsUs : null;
    const previous = this.videoProgressPtsUs;
    this.videoProgressPtsUs = next;
    // 旧保留境界を超える断片が存在する場合のみ drain を駆動する（保持済み PCM の自己再開、仕様 04 AC-36）。
    // 定常時は保留断片が存在せず、無条件 drain は冗長な underrun 検出の副作用を生む（AC-27 復帰意味論の保持）。
    const holdReleased =
      next !== null &&
      previous !== null &&
      next > previous &&
      this.scheduler.hasChunksBeyond(previous + AUDIO_PLAYER_CONSTANTS.videoLeadHoldMs * 1_000);
    if (holdReleased) {
      this.scheduler.drain();
    }
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  setHoldForVideoBuffering(holding: boolean): void {
    if (holding) {
      this.scheduler.armHold();
      return;
    }
    this.scheduler.cancelHoldTimer();
    if (this.holding()) {
      this.scheduler.releaseHoldManually();
      this.scheduler.drain();
    }
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2 (AC-22)
  jumpToLive(jumpTargetPtsUs: number): void {
    if (!Number.isFinite(jumpTargetPtsUs)) {
      return;
    }
    this.scheduler.jumpToLive(jumpTargetPtsUs);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2 / #2.3（backlog 方針は上位の純粋射影から供給）
  setBacklogPolicy(policy: AudioBacklogPolicy): void {
    this.scheduler.setBacklogPolicy(policy);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3（二次安全網の音声同時再アンカー。実行シェルへ委譲）
  reanchorToLiveTarget(targetPtsUs: number): boolean {
    if (this.muted || !Number.isFinite(targetPtsUs)) {
      return false;
    }
    return this.scheduler.reanchorToLiveTarget(targetPtsUs);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  getPlaybackPtsUs(): number | null {
    // ミュート時は null ゲート（出力ゲート射影）。`"running"` 以外も null（凍結 currentTime 防止、仕様 04 AC-37）。
    if (this.muted || this.ctx === null || this.ctx.state !== "running") {
      return null;
    }
    return playbackPtsUsFromState(this.scheduler.state(), this.ctx.currentTime);
  }

  // av_drift 付帯診断の読み取り専用セレクタ（仕様 08 AC-10）。
  getAudioContextState(): AudioContextDiagState {
    return this.ctx === null ? "none" : this.ctx.state;
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2
  getBufferedMs(): number {
    return bufferedMsFromState(
      this.scheduler.state(),
      this.queuedDurationUsView(),
      this.ctx !== null ? this.ctx.currentTime : null,
    );
  }

  getUnderrunCount(): number {
    return this.scheduler.getUnderrunCount();
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2
  resetForNewEpoch(newStreamEpoch: number, options?: { readonly rebaseline?: boolean }): void {
    this.decoder.resetForNewEpoch(newStreamEpoch, options);
    this.videoProgressPtsUs = null;
    this.scheduler.clear();
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2
  dispose(): void {
    this.scheduler.transitionClosed();
    this.decoder.resetForNewEpoch(this.decoder.currentEpoch());
    this.videoProgressPtsUs = null;
    this.scheduler.clear();
    try {
      this.gainNode?.disconnect?.();
    } catch {
      // Ignore disconnect errors on detached audio nodes.
    }
    this.gainNode = null;
    if (this.ctx !== null) {
      // close 前に購読解除し、closed 遷移による処分後テレメトリ送出を防ぐ（仕様 08 AC-10）。
      this.ctx.onstatechange = null;
      this.ctxStateForTelemetry = null;
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }

  // --- AudioContext 生成（Port 未注入フォールバック時の AudioContext 不在耐性を含む） ---

  private ensureAudioContext(): void {
    if (this.ctx !== null) {
      return;
    }
    if (
      this.audioContextFactory === defaultBrowserAudioContextFactory &&
      typeof AudioContext === "undefined"
    ) {
      return;
    }
    try {
      const ctx = this.audioContextFactory({
        latencyHint: "interactive",
        sampleRate: AUDIO_PLAYER_CONSTANTS.sampleRate,
      });
      const gainNode = ctx.createGain();
      gainNode.gain.value = this.muted ? 0 : this.targetGain;
      gainNode.connect(ctx.destination);
      this.ctx = ctx;
      this.gainNode = gainNode;
      // 状態変化時のみ記録する（定常時ゼロ件。dispose 時に購読解除、仕様 08 AC-10）。
      this.ctxStateForTelemetry = ctx.state;
      ctx.onstatechange = () => {
        const previous = this.ctxStateForTelemetry;
        const next = ctx.state;
        this.ctxStateForTelemetry = next;
        if (previous !== null && previous !== next) {
          this.observer?.emitTelemetry("audio", "context_state", { from: previous, to: next });
        }
      };
    } catch {
      this.ctx = null;
      this.gainNode = null;
    }
  }

  private holding(): boolean {
    const state = this.scheduler.state();
    return state.kind !== "CLOSED" && state.hold !== undefined;
  }

  private queuedDurationUsView(): number {
    return this.scheduler.getQueuedDurationUs();
  }
}
