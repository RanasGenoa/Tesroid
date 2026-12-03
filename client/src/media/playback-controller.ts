import {
  assertNever,
  createInitialStreamingState,
  type MediaFrame,
  type PrimarySyncMetadata,
  STREAM_BOUNDS,
  type StreamingEvent,
  type StreamingState,
  selectQueueKind,
} from "@tesroid/shared";
import {
  type ClientClock,
  type ClientTimerHandle,
  createBrowserClock,
  type WsTransportPort,
} from "../transport/ports.js";
import { AudioPlayerPipeline } from "./audio-player.js";
import { StreamEpochGate } from "./epoch-gate.js";
import { CatchupVideoQueue, LiveVideoQueue } from "./frame-queues.js";
import { cancelFeedbackTimer } from "./playback-feedback.js";
import { handleDecodedVideoFrame, routeMediaFrame } from "./playback-frame-intake.js";
import type {
  DropBreakdownSnapshot,
  DropReason,
  PlaybackRuntimeKernel,
} from "./playback-kernel.js";
import { buildStatsSnapshot, pruneFpsWindow } from "./playback-stats.js";
import {
  cancelInteractionTimer,
  dispatchStreamingEvent as dispatchStreamingEventSlice,
  resetForNewEpoch as resetForNewEpochSlice,
} from "./playback-streaming-shell.js";
import { runSyncStep as runSyncStepSlice } from "./playback-sync-step.js";
import type {
  AudioContextFactory,
  AudioDecoderFactory,
  CanvasElementLike,
  PlaybackControllerPort,
  PlaybackObserverPort,
  PlaybackStatsSnapshot,
  VideoDecoderFactory,
} from "./ports.js";
import { PreDecodePacketQueue } from "./pre-decode-queue.js";
import { MasterSyncClock } from "./sync-clock.js";
import { Canvas2DRenderer, VideoDecoderPipeline } from "./video-decoder.js";

export { type SyncPolicy, selectSyncPolicy } from "./playback-sync-step.js";

export interface PlaybackControllerDeps {
  readonly transport: WsTransportPort;
  readonly onRequestStreamReset: () => void;
  readonly clock?: ClientClock;
  readonly videoDecoderFactory?: VideoDecoderFactory;
  readonly audioDecoderFactory?: AudioDecoderFactory;
  readonly audioContextFactory?: AudioContextFactory;
  readonly onStateChange?: (state: StreamingState) => void;
  readonly initialPrimaryAuthority?: boolean;
  readonly observer?: PlaybackObserverPort;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

// 権威（PRIMARY/SECONDARY）と処分は単一の排他的ユニオンで表現し、不正組合せを型で許容しない
// （docs/domain/client-media.md §7 裁定 5 / 仕様 04 AC-11・AC-12）。
type ControllerLifecycle =
  | { kind: "ACTIVE"; authority: "PRIMARY" | "SECONDARY" }
  | { kind: "DISPOSED" };

export class PlaybackController implements PlaybackControllerPort {
  private readonly deps: PlaybackControllerDeps;
  private readonly clock: ClientClock;
  private readonly epochGate = new StreamEpochGate();
  private readonly liveQueue = new LiveVideoQueue();
  private readonly catchupQueue = new CatchupVideoQueue();
  private readonly syncClock = new MasterSyncClock();
  private readonly renderer: Canvas2DRenderer;
  private readonly videoDecoder: VideoDecoderPipeline;
  private readonly preDecodeQueue: PreDecodePacketQueue;
  private readonly audioPlayer: AudioPlayerPipeline;

  // Single authoritative streaming state (No Boolean Soup).
  private streamingState: StreamingState = createInitialStreamingState();

  private targetFps: number = STREAM_BOUNDS.fps.default;
  private targetBufferMs: number = STREAM_BOUNDS.targetBufferMs.default;
  private lifecycle: ControllerLifecycle;
  private audioEnabled = true;

  private interactionTimer: ClientTimerHandle | null = null;
  private renderTimer: ClientTimerHandle | null = null;
  private feedbackTimer: ClientTimerHandle | null = null;

  private readonly renderedTimestampsMs: number[] = [];
  private lastRenderedAtMs: number | null = null;
  private lastRenderedPtsUs: number | null = null;
  private lastRenderTimeMs: number | null = null;
  private latestAvDriftMs = 0;
  private droppedFramesDelta = 0;
  private decoderErrorsDelta = 0;
  private readonly dropBreakdown: Record<DropReason, number> = {
    drop_late: 0,
    slot_evict: 0,
    pre_decode: 0,
    direct_latest: 0,
    live_jump: 0,
  };

  private lastFeedbackAtMs: number | null = null;
  private lastFeedbackBufferMs = 0;
  private readonly kernel: PlaybackRuntimeKernel;

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  constructor(deps: PlaybackControllerDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? createBrowserClock();
    this.lifecycle =
      deps.initialPrimaryAuthority === false
        ? { kind: "ACTIVE", authority: "SECONDARY" }
        : { kind: "ACTIVE", authority: "PRIMARY" };
    this.renderer = new Canvas2DRenderer(this.clock);
    this.videoDecoder = new VideoDecoderPipeline(
      {
        onFrame: (frame, streamEpoch, isKeyframe) => {
          handleDecodedVideoFrame(this.kernel, frame, streamEpoch, isKeyframe);
        },
        onDecoderError: () => {
          this.decoderErrorsDelta += 1;
          this.deps.observer?.onDecoderError();
        },
        onNeedsReset: () => {
          if (this.hasPrimaryAuthority()) {
            this.deps.onRequestStreamReset();
          }
        },
      },
      {
        clock: this.clock,
        decoderFactory: deps.videoDecoderFactory,
      },
    );
    this.preDecodeQueue = new PreDecodePacketQueue({
      decodeQueueSize: () => this.videoDecoder.getDecodeQueueSize(),
      renderSlotOccupancy: () => this.catchupQueue.getMetrics().count,
      feed: (packet) => {
        this.videoDecoder.decode(
          packet.payload,
          packet.ptsUs,
          packet.isKeyframe,
          packet.streamEpoch,
        );
      },
    });
    this.audioPlayer = new AudioPlayerPipeline({
      clock: this.clock,
      decoderFactory: deps.audioDecoderFactory,
      audioContextFactory: deps.audioContextFactory,
      observer: this.deps.observer,
    });
    this.kernel = {
      deps: this.deps,
      clock: () => this.clock,
      isDisposed: () => this.isDisposed(),
      hasPrimaryAuthority: () => this.hasPrimaryAuthority(),
      currentStreamingState: () => this.streamingState,
      audioEnabled: () => this.audioEnabled,
      activeQueue: () => this.getActiveQueue(),
      liveQueue: () => this.liveQueue,
      catchupQueue: () => this.catchupQueue,
      videoDecoder: () => this.videoDecoder,
      preDecodeQueue: () => this.preDecodeQueue,
      syncClock: () => this.syncClock,
      audioPlayer: () => this.audioPlayer,
      epochGate: () => this.epochGate,
      renderer: () => this.renderer,
      noteDroppedFrames: (count, reason) => {
        this.droppedFramesDelta += count;
        this.dropBreakdown[reason] += count;
        this.deps.observer?.onDroppedFrames(count);
      },
      snapshotDropBreakdown: () => ({ ...this.dropBreakdown }),
      setAvDriftMs: (driftMs) => {
        this.latestAvDriftMs = driftMs;
      },
      targetFps: () => this.targetFps,
      targetBufferMs: () => this.targetBufferMs,
      setStreamingState: (state) => {
        this.streamingState = state;
      },
      syncStreamingStateEpoch: (newStreamEpoch) => this.syncStreamingStateEpoch(newStreamEpoch),
      resetPipelinesForEpoch: (newStreamEpoch) => this.resetPipelinesForEpoch(newStreamEpoch),
      applyEpochReset: (newStreamEpoch) => this.applyEpochReset(newStreamEpoch),
      lastRenderedAtMsValue: () => this.lastRenderedAtMs,
      lastRenderedPtsUsValue: () => this.lastRenderedPtsUs,
      lastRenderTimeMsValue: () => this.lastRenderTimeMs,
      avDriftMsValue: () => this.latestAvDriftMs,
      renderedWindow: () => this.renderedTimestampsMs,
      takeDroppedFramesDelta: () => {
        const value = this.droppedFramesDelta;
        this.droppedFramesDelta = 0;
        return value;
      },
      takeDecoderErrorsDelta: () => {
        const value = this.decoderErrorsDelta;
        this.decoderErrorsDelta = 0;
        return value;
      },
      recordFrameRender: (nowMs, ptsUs, renderTimeMs) => {
        this.lastRenderTimeMs = renderTimeMs;
        this.deps.observer?.onFrameRendered(renderTimeMs ?? 0);
        this.lastRenderedAtMs = nowMs;
        this.lastRenderedPtsUs = ptsUs;
        this.syncClock.recordFrameRendered(ptsUs, nowMs);
        // 音声先走り保持の基準を毎描画で更新する（仕様 04 AC-14）。
        this.audioPlayer.setVideoProgressPtsUs(ptsUs);
        this.renderedTimestampsMs.push(nowMs);
        pruneFpsWindow(this.renderedTimestampsMs, nowMs);
      },
      runSyncStep: () => this.runSyncStep(),
      scheduleRenderTimer: (delayMs) => this.scheduleRenderTimer(delayMs),
      cancelRenderTimer: () => this.cancelRenderTimer(),
      lastFeedbackAtMsValue: () => this.lastFeedbackAtMs,
      lastFeedbackBufferMsValue: () => this.lastFeedbackBufferMs,
      setLastFeedbackState: (atMs, bufferMs) => {
        this.lastFeedbackAtMs = atMs;
        this.lastFeedbackBufferMs = bufferMs;
      },
      feedbackTimerHandle: () => this.feedbackTimer,
      setFeedbackTimerHandle: (handle) => {
        this.feedbackTimer = handle;
      },
      interactionTimerHandle: () => this.interactionTimer,
      setInteractionTimerHandle: (handle) => {
        this.interactionTimer = handle;
      },
    };
  }

  private isDisposed(): boolean {
    return this.lifecycle.kind === "DISPOSED";
  }

  // 純粋セレクタ: ACTIVE かつ PRIMARY 権威のみ送出を許可する（仕様 04 AC-11）。
  private hasPrimaryAuthority(): boolean {
    return this.lifecycle.kind === "ACTIVE" && this.lifecycle.authority === "PRIMARY";
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  attachCanvas(canvas: CanvasElementLike): void {
    this.renderer.attach(canvas);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  getStreamingState(): StreamingState {
    return this.streamingState;
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  dispatchStreamingEvent(event: StreamingEvent): void {
    dispatchStreamingEventSlice(this.kernel, event);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  handleMediaFrame(frame: MediaFrame): void {
    routeMediaFrame(this.kernel, frame);
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.4
  updatePrimarySyncRef(metadata: PrimarySyncMetadata): void {
    if (this.isDisposed()) {
      return;
    }
    this.syncClock.updateSecondaryPrimaryRef(metadata, this.clock.nowMs());
    if (selectQueueKind(this.streamingState) !== "NONE") {
      this.runSyncStep();
    }
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  recordRttSample(rttMs: number): void {
    if (this.isDisposed()) {
      return;
    }
    this.syncClock.recordRttSample(rttMs);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  setTargetFps(fps: number): void {
    if (!Number.isFinite(fps)) {
      return;
    }
    this.targetFps = clamp(Math.round(fps), STREAM_BOUNDS.fps.min, STREAM_BOUNDS.fps.max);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  setTargetBufferMs(targetBufferMs: number): void {
    if (!Number.isFinite(targetBufferMs)) {
      return;
    }
    this.targetBufferMs = clamp(
      Math.round(targetBufferMs),
      STREAM_BOUNDS.targetBufferMs.min,
      STREAM_BOUNDS.targetBufferMs.max,
    );
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.1
  setPrimaryAuthority(isPrimary: boolean): void {
    if (this.isDisposed()) {
      return;
    }
    this.lifecycle = { kind: "ACTIVE", authority: isPrimary ? "PRIMARY" : "SECONDARY" };
  }

  // Spec: docs/specs/02-session-multidisplay.md#3
  setAudioEnabled(enabled: boolean): void {
    this.audioEnabled = enabled;
    this.audioPlayer.setMuted(!enabled);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2
  async unlockAudioOnGesture(): Promise<void> {
    await this.audioPlayer.unlock();
    if (!this.isDisposed() && selectQueueKind(this.streamingState) !== "NONE") {
      this.runSyncStep();
    }
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  resetForNewEpoch(newStreamEpoch: number): void {
    resetForNewEpochSlice(this.kernel, newStreamEpoch);
  }

  // Spec: docs/specs/08-observability.md#2.1
  getStatsSnapshot(): PlaybackStatsSnapshot {
    return buildStatsSnapshot(this.kernel);
  }

  // 層別破棄内訳（合計契約は droppedFramesDelta のまま不変、付帯診断のみ）。
  getDropBreakdown(): DropBreakdownSnapshot {
    return this.kernel.snapshotDropBreakdown();
  }

  // Spec: docs/specs/04-client-playback-avsync.md#3
  dispose(): void {
    this.lifecycle = { kind: "DISPOSED" };
    cancelInteractionTimer(this.kernel);
    this.cancelRenderTimer();
    cancelFeedbackTimer(this.kernel);
    this.liveQueue.clearAndCloseAll();
    this.catchupQueue.clearAndCloseAll();
    this.videoDecoder.dispose();
    this.audioPlayer.dispose();
    this.renderer.dispose();
    this.syncClock.reset();
  }

  getTargetBufferMs(): number {
    return this.targetBufferMs;
  }

  private applyEpochReset(newStreamEpoch: number): void {
    this.epochGate.advanceToEpoch(newStreamEpoch);
    this.resetPipelinesForEpoch(this.epochGate.getActiveEpoch());
  }

  private syncStreamingStateEpoch(newStreamEpoch: number): void {
    if (this.streamingState.streamEpoch >= newStreamEpoch) {
      return;
    }
    this.streamingState = {
      ...this.streamingState,
      streamEpoch: newStreamEpoch,
    };
  }

  private getActiveQueue(): LiveVideoQueue | CatchupVideoQueue | null {
    const queueKind = selectQueueKind(this.streamingState);
    switch (queueKind) {
      case "NONE":
        return null;
      case "LIVE":
        return this.liveQueue;
      case "CATCHUP":
        return this.catchupQueue;
      default:
        return assertNever(queueKind);
    }
  }

  private runSyncStep(): void {
    runSyncStepSlice(this.kernel);
  }

  private resetPipelinesForEpoch(newStreamEpoch: number): void {
    this.cancelRenderTimer();
    this.liveQueue.clearAndCloseAll();
    this.catchupQueue.clearAndCloseAll();
    this.preDecodeQueue.reset();
    this.videoDecoder.reset(newStreamEpoch);
    this.audioPlayer.resetForNewEpoch(newStreamEpoch);
    this.syncClock.reset();
    this.renderedTimestampsMs.length = 0;
    this.lastRenderedAtMs = null;
    this.lastRenderedPtsUs = null;
    this.lastRenderTimeMs = null;
    this.latestAvDriftMs = 0;
    this.lastFeedbackAtMs = null;
    this.lastFeedbackBufferMs = 0;
  }

  private scheduleRenderTimer(delayMs: number): void {
    this.cancelRenderTimer();
    this.renderTimer = this.clock.setTimeout(() => {
      this.renderTimer = null;
      this.runSyncStep();
    }, delayMs);
  }

  private cancelRenderTimer(): void {
    if (this.renderTimer !== null) {
      this.clock.clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
  }
}
