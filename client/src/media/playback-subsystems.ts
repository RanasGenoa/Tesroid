import type { ClientClock } from "../transport/ports.js";
import { AudioPlayerPipeline } from "./audio-player.js";
import type { CatchupVideoQueue } from "./frame-queues.js";
import type { AudioContextFactory, AudioDecoderFactory, PlaybackObserverPort } from "./ports.js";
import { PreDecodePacketQueue } from "./pre-decode-queue.js";
import type {
  VideoDecoderCallbacks,
  VideoDecoderPipelineOptions,
} from "./video-decoder-pipeline.js";
import { VideoDecoderPipeline } from "./video-decoder-pipeline.js";

// サブシステムの実体所有は PlaybackController facade に限る（docs/domain/client-media.md §7 裁定 6）。
// 本モジュールは構築配線のみの工場であり、状態を保持しない。

export function createVideoDecoderSubsystem(
  callbacks: VideoDecoderCallbacks,
  options: VideoDecoderPipelineOptions,
): VideoDecoderPipeline {
  return new VideoDecoderPipeline(callbacks, options);
}

export function createPreDecodeSubsystem(
  videoDecoder: VideoDecoderPipeline,
  catchupQueue: CatchupVideoQueue,
): PreDecodePacketQueue {
  return new PreDecodePacketQueue({
    decodeQueueSize: () => videoDecoder.getDecodeQueueSize(),
    renderSlotOccupancy: () => catchupQueue.getMetrics().count,
    feed: (packet) => {
      videoDecoder.decode(packet.payload, packet.ptsUs, packet.isKeyframe, packet.streamEpoch);
    },
  });
}

export interface AudioSubsystemOptions {
  readonly clock: ClientClock;
  readonly decoderFactory?: AudioDecoderFactory;
  readonly audioContextFactory?: AudioContextFactory;
  readonly observer?: PlaybackObserverPort;
}

export function createAudioSubsystem(options: AudioSubsystemOptions): AudioPlayerPipeline {
  return new AudioPlayerPipeline({
    clock: options.clock,
    decoderFactory: options.decoderFactory,
    audioContextFactory: options.audioContextFactory,
    observer: options.observer,
  });
}
