import {
  AUDIO_FLAG,
  CHANNEL_ID,
  type MediaFrame,
  selectQueueKind,
  VIDEO_FLAG,
} from "@tesroid/shared";
import type { PlaybackRuntimeKernel } from "./playback-kernel.js";
import { safeCloseVideoFrame } from "./playback-sync-step.js";
import type { VideoFrameLike } from "./ports.js";

// Spec: docs/specs/04-client-playback-avsync.md#2.1
export function routeMediaFrame(k: PlaybackRuntimeKernel, frame: MediaFrame): void {
  if (k.isDisposed() || selectQueueKind(k.currentStreamingState()) === "NONE") {
    return;
  }

  if (frame.channel === CHANNEL_ID.VIDEO) {
    const decision = k.epochGate().evaluateVideoFrame(frame);
    if (decision.epochChanged) {
      k.syncStreamingStateEpoch(frame.streamEpoch);
      k.resetPipelinesForEpoch(frame.streamEpoch);
    }
    if (!decision.accept) {
      return;
    }

    if ((frame.flags & VIDEO_FLAG.CONFIG) !== 0) {
      void k.videoDecoder().configure(frame.payload, frame.streamEpoch);
      return;
    }

    const audioRunning = k.audioPlayer().getPlaybackPtsUs() !== null;
    k.syncClock().recordVideoArrival(k.clock().nowMs(), audioRunning);

    const isKeyframe = (frame.flags & VIDEO_FLAG.KEYFRAME) !== 0;
    const maxQueue = k.videoDecoder().getMaxQueueLimit(k.targetFps());
    if (!isKeyframe && k.videoDecoder().getDecodeQueueSize() >= maxQueue) {
      k.noteDroppedFrames(1);
      k.epochGate().reset();
      return;
    }

    k.videoDecoder().decode(frame.payload, Number(frame.ptsUs), isKeyframe, frame.streamEpoch);
    return;
  }

  if (frame.channel === CHANNEL_ID.AUDIO) {
    if (!k.audioEnabled()) {
      return;
    }

    const decision = k.epochGate().evaluateAudioFrame(frame);
    if (decision.epochChanged) {
      k.syncStreamingStateEpoch(frame.streamEpoch);
      k.resetPipelinesForEpoch(frame.streamEpoch);
    }
    if (!decision.accept) {
      return;
    }

    if ((frame.flags & AUDIO_FLAG.CONFIG) !== 0) {
      void k.audioPlayer().configure(frame.payload, frame.streamEpoch);
      return;
    }

    k.audioPlayer().decode(frame.payload, Number(frame.ptsUs), frame.streamEpoch);
    k.runSyncStep();
  }
}

// Spec: docs/specs/04-client-playback-avsync.md#2.1
export function handleDecodedVideoFrame(
  k: PlaybackRuntimeKernel,
  frame: VideoFrameLike,
  streamEpoch: number,
  isKeyframe: boolean,
): void {
  const activeQueue = k.activeQueue();
  if (k.isDisposed() || activeQueue === null || streamEpoch !== k.epochGate().getActiveEpoch()) {
    safeCloseVideoFrame(frame);
    return;
  }

  activeQueue.push({
    streamEpoch,
    ptsUs: frame.timestamp,
    isKeyframe,
    frame,
    receivedAtMs: k.clock().nowMs(),
  });
  const evicted = activeQueue.consumeEvictedCount();
  if (evicted > 0) {
    k.noteDroppedFrames(evicted);
  }
  k.runSyncStep();
}
