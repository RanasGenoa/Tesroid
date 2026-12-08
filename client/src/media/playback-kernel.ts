import type { StreamingState } from "@tesroid/shared";
import type { ClientClock, ClientTimerHandle, WsTransportPort } from "../transport/ports.js";
import type { AudioPlayerPipeline } from "./audio-player.js";
import type { StreamEpochGate } from "./epoch-gate.js";
import type { CatchupVideoQueue, LiveVideoQueue } from "./frame-queues.js";
import type {
  AudioContextFactory,
  AudioDecoderFactory,
  PlaybackObserverPort,
  VideoDecoderFactory,
} from "./ports.js";
import type { PreDecodePacketQueue } from "./pre-decode-queue.js";
import type { MasterSyncClock } from "./sync-clock.js";
import type { Canvas2DRenderer, VideoDecoderPipeline } from "./video-decoder.js";

// 各スライスへ渡す狭い中介契約。全可変状態・3 タイマー・サブシステムの単一所有は PlaybackController facade（docs/domain/client-media.md §7 裁定 6）。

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

// 破棄計上の単一経路を維持しつつ層別内訳を保持する理由タグ（P6-diag 計装、仕様 08 §2.2 付帯診断）。
export type DropReason =
  | "drop_late" // sync-clock の −150 ms 超後方破棄
  | "slot_evict" // 描画スロット（LIVE/CATCHUP キュー）の maxFrames evict
  | "pre_decode" // 圧縮蓄積の予算超過・live_bound 背圧 GOP 破棄
  | "direct_latest" // INTERACTIVE 直接経路の旧フレーム間引き
  | "live_jump"; // live-jump flush による明示ジャンプ破棄

export type DropBreakdownSnapshot = Readonly<Record<DropReason, number>>;

export interface PlaybackRuntimeKernel {
  readonly deps: PlaybackControllerDeps;
  clock(): ClientClock;
  isDisposed(): boolean;
  hasPrimaryAuthority(): boolean;
  currentStreamingState(): StreamingState;
  audioEnabled(): boolean;
  activeQueue(): LiveVideoQueue | CatchupVideoQueue | null;
  liveQueue(): LiveVideoQueue;
  catchupQueue(): CatchupVideoQueue;
  videoDecoder(): VideoDecoderPipeline;
  preDecodeQueue(): PreDecodePacketQueue;
  syncClock(): MasterSyncClock;
  audioPlayer(): AudioPlayerPipeline;
  epochGate(): StreamEpochGate;
  renderer(): Canvas2DRenderer;
  noteDroppedFrames(count: number, reason: DropReason): void;
  snapshotDropBreakdown(): DropBreakdownSnapshot;
  setAvDriftMs(driftMs: number): void;
  targetFps(): number;
  targetBufferMs(): number;
  setStreamingState(state: StreamingState): void;
  syncStreamingStateEpoch(newStreamEpoch: number): void;
  resetPipelinesForEpoch(newStreamEpoch: number, options?: { readonly rebaseline?: boolean }): void;
  applyEpochReset(newStreamEpoch: number): void;
  lastRenderedAtMsValue(): number | null;
  lastRenderedPtsUsValue(): number | null;
  lastRenderTimeMsValue(): number | null;
  avDriftMsValue(): number;
  renderedWindow(): number[];
  takeDroppedFramesDelta(): number;
  takeDecoderErrorsDelta(): number;
  recordFrameRender(nowMs: number, ptsUs: number, renderTimeMs: number | null): void;
  runSyncStep(): void;
  hasRenderTimer(): boolean;
  scheduleRenderTimer(delayMs: number): void;
  cancelRenderTimer(): void;
  lastFeedbackAtMsValue(): number | null;
  lastFeedbackBufferMsValue(): number;
  setLastFeedbackState(atMs: number, bufferMs: number): void;
  feedbackTimerHandle(): ClientTimerHandle | null;
  setFeedbackTimerHandle(handle: ClientTimerHandle | null): void;
  interactionTimerHandle(): ClientTimerHandle | null;
  setInteractionTimerHandle(handle: ClientTimerHandle | null): void;
}
