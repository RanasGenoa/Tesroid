import type { ClientClock } from "../transport/ports.js";
import { AudioPlayerPipeline } from "./audio-player.js";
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
  // 描画スロット占有率はアクティブキュー（LIVE / CATCHUP）から供給する。live_bound の投入停止
  // 判定は視聴状態に対応するスロットの実占有率を読む必要があり、固定キュー結線では LIVE 中に
  // 空の蓄積キューを読んで投入が止まらない（仕様 04 §2.1 / AC-29）。
  renderSlotOccupancy: () => number,
): PreDecodePacketQueue {
  return new PreDecodePacketQueue({
    decodeQueueSize: () => videoDecoder.getDecodeQueueSize(),
    renderSlotOccupancy,
    decoderReady: () => videoDecoder.isReadyToDecode(),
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
