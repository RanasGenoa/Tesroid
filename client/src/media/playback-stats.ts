import { calculateEffectiveVideoBufferedMs } from "@tesroid/shared";
import type {
  DropBreakdownSnapshot,
  DropReason,
  PlaybackRuntimeKernel,
} from "./playback-kernel.js";
import type { PlaybackStatsSnapshot } from "./ports.js";

const STATIC_SCREEN_IDLE_MS = 1_000;
const FPS_WINDOW_MS = 1_000;

// 統計デルタ・FPS 窓・破棄内訳の可変状態は facade が単一所有するこの台帳のみが保持する
// （docs/domain/client-media.md §7 裁定 6。epoch リセットで deltas は保持し窓と再生位置のみ初期化する）。
export class StatsLedger {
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

  noteDroppedFrames(count: number, reason: DropReason): void {
    this.droppedFramesDelta += count;
    this.dropBreakdown[reason] += count;
  }

  noteDecoderError(): void {
    this.decoderErrorsDelta += 1;
  }

  snapshotDropBreakdown(): DropBreakdownSnapshot {
    return { ...this.dropBreakdown };
  }

  setAvDriftMs(driftMs: number): void {
    this.latestAvDriftMs = driftMs;
  }

  takeDroppedFramesDelta(): number {
    const value = this.droppedFramesDelta;
    this.droppedFramesDelta = 0;
    return value;
  }

  takeDecoderErrorsDelta(): number {
    const value = this.decoderErrorsDelta;
    this.decoderErrorsDelta = 0;
    return value;
  }

  recordFrameRender(nowMs: number, ptsUs: number, renderTimeMs: number | null): void {
    this.lastRenderTimeMs = renderTimeMs;
    this.lastRenderedAtMs = nowMs;
    this.lastRenderedPtsUs = ptsUs;
    this.renderedTimestampsMs.push(nowMs);
    pruneFpsWindow(this.renderedTimestampsMs, nowMs);
  }

  reset(): void {
    this.renderedTimestampsMs.length = 0;
    this.lastRenderedAtMs = null;
    this.lastRenderedPtsUs = null;
    this.lastRenderTimeMs = null;
    this.latestAvDriftMs = 0;
    this.lastFeedbackAtMs = null;
    this.lastFeedbackBufferMs = 0;
  }

  window(): number[] {
    return this.renderedTimestampsMs;
  }

  lastRenderedAtMsValue(): number | null {
    return this.lastRenderedAtMs;
  }

  lastRenderedPtsUsValue(): number | null {
    return this.lastRenderedPtsUs;
  }

  lastRenderTimeMsValue(): number | null {
    return this.lastRenderTimeMs;
  }

  avDriftMsValue(): number {
    return this.latestAvDriftMs;
  }

  lastFeedbackAtMsValue(): number | null {
    return this.lastFeedbackAtMs;
  }

  lastFeedbackBufferMsValue(): number {
    return this.lastFeedbackBufferMs;
  }

  setLastFeedbackState(atMs: number, bufferMs: number): void {
    this.lastFeedbackAtMs = atMs;
    this.lastFeedbackBufferMs = bufferMs;
  }
}

export function pruneFpsWindow(window: number[], nowMs: number): void {
  const cutoff = nowMs - FPS_WINDOW_MS;
  while (window.length > 0 && (window[0] ?? 0) <= cutoff) {
    window.shift();
  }
}

// Spec: docs/specs/08-observability.md#2.1
export function buildStatsSnapshot(k: PlaybackRuntimeKernel): PlaybackStatsSnapshot {
  const nowMs = k.clock().nowMs();
  pruneFpsWindow(k.renderedWindow(), nowMs);
  const activeQueue = k.activeQueue();
  // Spec 04 AC-40: PLAYBACK_FEEDBACK と同一の単一計算（デコード後スロット + pre-decode 圧縮深度）。
  const localVideoBufferedMs = calculateEffectiveVideoBufferedMs(
    activeQueue !== null ? activeQueue.getMetrics().bufferedMs : 0,
    k.preDecodeQueue().ptsDepthMs(),
  );
  const lastRenderedAtMs = k.lastRenderedAtMsValue();

  return {
    renderedFps: k.renderedWindow().length,
    isStaticScreen: lastRenderedAtMs !== null && nowMs - lastRenderedAtMs >= STATIC_SCREEN_IDLE_MS,
    localVideoBufferedMs,
    localAudioBufferedMs: k.audioEnabled() ? k.audioPlayer().getBufferedMs() : 0,
    avDriftMs: k.avDriftMsValue(),
    decodeQueueSize: k.videoDecoder().getDecodeQueueSize(),
    droppedFramesDelta: k.takeDroppedFramesDelta(),
    decoderErrorsDelta: k.takeDecoderErrorsDelta(),
    frameRenderTimeMs: k.lastRenderTimeMsValue(),
    waitingForKeyframe: k.epochGate().isWaitingForKeyframe(),
  };
}
