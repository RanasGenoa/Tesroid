import type { PlaybackRuntimeKernel } from "./playback-kernel.js";
import type { PlaybackStatsSnapshot } from "./ports.js";

const STATIC_SCREEN_IDLE_MS = 1_000;
const FPS_WINDOW_MS = 1_000;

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
  const localVideoBufferedMs = activeQueue !== null ? activeQueue.getMetrics().bufferedMs : 0;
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
