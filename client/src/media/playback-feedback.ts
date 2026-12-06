import {
  calculateEffectiveVideoBufferedMs,
  encodeClientControlFrame,
  PROTOCOL_TIMING,
  selectQueueKind,
} from "@tesroid/shared";
import type { PlaybackRuntimeKernel } from "./playback-kernel.js";

export function sendFeedbackIfDue(
  k: PlaybackRuntimeKernel,
  nowMs: number,
  audioPtsUs: number | null,
): void {
  if (!k.hasPrimaryAuthority() || selectQueueKind(k.currentStreamingState()) === "NONE") {
    return;
  }

  const renderedPtsUs = audioPtsUs ?? k.lastRenderedPtsUsValue();
  if (renderedPtsUs === null) {
    return;
  }

  const activeQueue = k.activeQueue();
  // AC-20 / AC-40: 実効蓄積深度 = 復号後スロット + pre-decode 圧縮滞留の単一計算
  // （getStatsSnapshot().localVideoBufferedMs と同一の単一正典）。
  const videoBufferedMs = calculateEffectiveVideoBufferedMs(
    activeQueue !== null ? activeQueue.getMetrics().bufferedMs : 0,
    k.preDecodeQueue().ptsDepthMs(),
  );
  const audioBufferedMs = k.audioEnabled() ? k.audioPlayer().getBufferedMs() : 0;
  const maxBufferMs = Math.max(videoBufferedMs, audioBufferedMs);

  const lastFeedbackAtMs = k.lastFeedbackAtMsValue();
  const intervalElapsed =
    lastFeedbackAtMs === null || nowMs - lastFeedbackAtMs >= PROTOCOL_TIMING.feedbackIntervalMs;
  const bufferChangedSignificantly =
    Math.abs(maxBufferMs - k.lastFeedbackBufferMsValue()) >= PROTOCOL_TIMING.feedbackIntervalMs;

  if (!intervalElapsed && !bufferChangedSignificantly) {
    return;
  }

  k.setLastFeedbackState(nowMs, maxBufferMs);
  k.deps.transport.sendBinary(
    encodeClientControlFrame({
      type: "PLAYBACK_FEEDBACK",
      streamEpoch: k.epochGate().getActiveEpoch(),
      renderedPtsUs: Math.round(renderedPtsUs),
      videoBufferedMs: Math.round(videoBufferedMs),
      audioBufferedMs: Math.round(audioBufferedMs),
    }),
  );
}

export function ensureFeedbackTimer(k: PlaybackRuntimeKernel): void {
  if (k.feedbackTimerHandle() !== null || k.isDisposed()) {
    return;
  }
  k.setFeedbackTimerHandle(
    k.clock().setTimeout(() => {
      k.setFeedbackTimerHandle(null);
      if (k.isDisposed() || selectQueueKind(k.currentStreamingState()) === "NONE") {
        return;
      }
      k.runSyncStep();
      ensureFeedbackTimer(k);
    }, PROTOCOL_TIMING.feedbackIntervalMs),
  );
}

export function cancelFeedbackTimer(k: PlaybackRuntimeKernel): void {
  const handle = k.feedbackTimerHandle();
  if (handle !== null) {
    k.clock().clearTimeout(handle);
    k.setFeedbackTimerHandle(null);
  }
}
