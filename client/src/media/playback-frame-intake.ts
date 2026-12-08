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
import { derivePreDecodePolicy } from "./pre-decode-queue.js";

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
    // 入口ゲート（epoch → CONFIG 即時適用 → キーフレームゲート）を通過した圧縮パケットは、
    // 視聴状態にかかわらず pre-decode 集約経由でのみデコーダへ供給する（Plan 003 D3・D5）。
    const { dropped } = k.preDecodeQueue().enqueue(
      {
        streamEpoch: frame.streamEpoch,
        ptsUs: Number(frame.ptsUs),
        isKeyframe,
        payload: frame.payload,
        byteLength: frame.payload.byteLength,
      },
      derivePreDecodePolicy(k),
    );
    if (dropped > 0) {
      k.noteDroppedFrames(dropped, "pre_decode");
    }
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
    // 描画タイマー待機中は予定時刻に評価されるため、音声 50Hz 到着ごとの不要なタイマー破棄再生成を抑止する。
    if (!k.hasRenderTimer()) {
      k.runSyncStep();
    }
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
  const evictions = activeQueue.consumeEvictions();
  if (evictions.count > 0) {
    k.noteDroppedFrames(evictions.count, "slot_evict");
    // 予定フレームが描画されずに除去された可能性があるため、増分連鎖をマスタクロック導出へ戻す（仕様 04 AC-24）。
    if (evictions.maxPtsUs !== null) {
      k.syncClock().invalidateRenderPlanUpTo(evictions.maxPtsUs);
    }
  }
  k.runSyncStep();
}
