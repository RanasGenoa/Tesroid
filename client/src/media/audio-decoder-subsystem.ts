// デコーダ構成サブモデル（docs/domain/client-media.md §7 裁定 1: ライフサイクルと直交する独立管理）。
// 排他的状態機械（AudioDecoderLifecycleState）とデコーダインスタンスのみを保持し、
// 出力ゲート通過済みの PCM chunk をスケジューラへ受け渡す。
import {
  type AudioDecoderLifecycleState,
  initialAudioDecoderState,
  transitionAudioDecoderState,
} from "./audio-decoder-state.js";
import { extractStereoPcm, safeCloseAudioData, safeCloseAudioDecoder } from "./audio-pcm-utils.js";
import type { QueuedPcmChunk } from "./audio-playback-scheduler.js";
import { AUDIO_PLAYER_CONSTANTS } from "./audio-player-constants.js";
import type {
  AudioDataLike,
  AudioDecoderAdapter,
  AudioDecoderConfigSpec,
  AudioDecoderFactory,
} from "./ports.js";

/** 出力ゲート通過済みの PCM chunk 受け渡し先（scheduler が実装）。 */
export interface DecodedPcmSink {
  enqueue(chunk: QueuedPcmChunk): void;
}

/** ファサードが実装する狭い decoder context（出力ゲートの観測値のみ提供する）。 */
export interface AudioDecoderContext {
  isClosed(): boolean;
  isMuted(): boolean;
}

export class AudioDecoderSubsystem {
  private lifecycle: AudioDecoderLifecycleState = initialAudioDecoderState();
  private decoder: AudioDecoderAdapter | null = null;

  constructor(
    private readonly ctx: AudioDecoderContext,
    private readonly decoderFactory: AudioDecoderFactory,
    private readonly sink: DecodedPcmSink,
  ) {}

  currentEpoch(): number {
    return this.lifecycle.epoch;
  }

  /** 同一 epoch で稼働中のデコーダ（同一 epoch の CONFIG 再送は冪等に無視する）。 */
  isConfiguredFor(streamEpoch: number): boolean {
    return (
      this.lifecycle.kind === "CONFIGURED" &&
      streamEpoch === this.lifecycle.epoch &&
      this.decoder !== null &&
      this.decoder.state === "configured"
    );
  }

  /** epoch 更新（通常は前方のみ。rebaseline 時のみ認証済み新サーバー世代へ下向き再設定を許可）。 */
  resetForNewEpoch(newStreamEpoch: number, options?: { readonly rebaseline?: boolean }): void {
    this.lifecycle = transitionAudioDecoderState(this.lifecycle, {
      type: "RESET",
      newStreamEpoch,
      rebaseline: options?.rebaseline,
    });
    safeCloseAudioDecoder(this.decoder);
    this.decoder = null;
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2
  async configure(opusHeadBytes: Uint8Array, streamEpoch: number): Promise<boolean> {
    if (this.ctx.isClosed() || streamEpoch < this.lifecycle.epoch) {
      return false;
    }

    const headCopy = new Uint8Array(opusHeadBytes);

    // Same-epoch Opus CONFIG retransmission is idempotent so audio plays continuously without gaps.
    if (this.isConfiguredFor(streamEpoch)) {
      return true;
    }

    if (streamEpoch > this.lifecycle.epoch) {
      this.resetForNewEpoch(streamEpoch);
    }

    this.lifecycle = transitionAudioDecoderState(this.lifecycle, {
      type: "BEGIN_PROBE",
      opusHead: headCopy,
    });
    const probeGen = this.lifecycle.gen;

    const baseConfig: AudioDecoderConfigSpec = {
      codec: "opus",
      sampleRate: AUDIO_PLAYER_CONSTANTS.sampleRate,
      numberOfChannels: AUDIO_PLAYER_CONSTANTS.channels,
    };
    const candidates: AudioDecoderConfigSpec[] =
      headCopy.byteLength >= 19
        ? [{ ...baseConfig, description: new Uint8Array(headCopy) }, baseConfig]
        : [baseConfig];

    let selected: AudioDecoderConfigSpec | null = null;
    for (const candidate of candidates) {
      let supported = false;
      try {
        supported = await this.decoderFactory.isConfigSupported(candidate);
      } catch {
        supported = false;
      }
      if (
        this.ctx.isClosed() ||
        probeGen !== this.lifecycle.gen ||
        streamEpoch !== this.lifecycle.epoch
      ) {
        return false;
      }
      if (supported) {
        selected = candidate;
        break;
      }
    }

    if (selected === null) {
      this.lifecycle = transitionAudioDecoderState(this.lifecycle, {
        type: "PROBE_FAILED",
        probeGen,
      });
      return false;
    }

    safeCloseAudioDecoder(this.decoder);
    this.decoder = null;

    const tryCreateAndConfigure = (configSpec: AudioDecoderConfigSpec): boolean => {
      const boundEpoch = streamEpoch;
      const adapter = this.decoderFactory.create({
        onOutput: (audioData) => {
          this.handleDecodedAudioData(audioData, probeGen, boundEpoch);
        },
        onError: () => {
          this.lifecycle = transitionAudioDecoderState(this.lifecycle, {
            type: "DECODER_ERROR",
            errorGen: probeGen,
          });
        },
      });
      try {
        adapter.configure(configSpec);
        this.decoder = adapter;
        this.lifecycle = transitionAudioDecoderState(this.lifecycle, {
          type: "PROBE_SUCCEEDED",
          probeGen,
        });
        return true;
      } catch {
        safeCloseAudioDecoder(adapter);
        this.lifecycle = transitionAudioDecoderState(this.lifecycle, {
          type: "PROBE_FAILED",
          probeGen,
        });
        return false;
      }
    };

    if (tryCreateAndConfigure(selected)) {
      return true;
    }
    if (selected.description !== undefined) {
      // 再試行のため PROBING へ戻してからフォールバック構成を適用する。
      this.lifecycle = transitionAudioDecoderState(this.lifecycle, {
        type: "BEGIN_PROBE",
        opusHead: headCopy,
      });
      const fallbackGen = this.lifecycle.gen;
      const boundEpoch = streamEpoch;
      const adapter = this.decoderFactory.create({
        onOutput: (audioData) => {
          this.handleDecodedAudioData(audioData, fallbackGen, boundEpoch);
        },
        onError: () => {
          this.lifecycle = transitionAudioDecoderState(this.lifecycle, {
            type: "DECODER_ERROR",
            errorGen: fallbackGen,
          });
        },
      });
      try {
        adapter.configure(baseConfig);
        this.decoder = adapter;
        this.lifecycle = transitionAudioDecoderState(this.lifecycle, {
          type: "PROBE_SUCCEEDED",
          probeGen: fallbackGen,
        });
        return true;
      } catch {
        safeCloseAudioDecoder(adapter);
        this.lifecycle = transitionAudioDecoderState(this.lifecycle, {
          type: "PROBE_FAILED",
          probeGen: fallbackGen,
        });
        return false;
      }
    }
    return false;
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2
  decode(opusPayload: Uint8Array, ptsUs: number, streamEpoch: number): void {
    if (
      this.lifecycle.kind === "IDLE" &&
      !this.ctx.isClosed() &&
      !this.ctx.isMuted() &&
      streamEpoch === this.lifecycle.epoch &&
      this.lifecycle.lastOpusHead !== null
    ) {
      void this.configure(this.lifecycle.lastOpusHead, streamEpoch);
      return;
    }
    if (
      this.ctx.isClosed() ||
      this.ctx.isMuted() ||
      this.lifecycle.kind !== "CONFIGURED" ||
      this.decoder === null ||
      this.decoder.state !== "configured" ||
      streamEpoch !== this.lifecycle.epoch
    ) {
      return;
    }

    try {
      this.decoder.decode(opusPayload, ptsUs);
    } catch {
      this.lifecycle = transitionAudioDecoderState(this.lifecycle, {
        type: "DECODER_ERROR",
        errorGen: this.lifecycle.gen,
      });
    }
  }

  private handleDecodedAudioData(
    audioData: AudioDataLike,
    boundGen: number,
    boundEpoch: number,
  ): void {
    try {
      // 旧 epoch / 旧 decoderGen の出力は例外なく close() 後破棄（不変条件 5）。
      if (
        this.ctx.isClosed() ||
        boundGen !== this.lifecycle.gen ||
        boundEpoch !== this.lifecycle.epoch ||
        this.ctx.isMuted()
      ) {
        return;
      }

      const pcm = extractStereoPcm(audioData);
      if (pcm === null) {
        return;
      }

      const sampleRate =
        audioData.sampleRate > 0 ? audioData.sampleRate : AUDIO_PLAYER_CONSTANTS.sampleRate;
      const durationUs = Math.round((audioData.numberOfFrames / sampleRate) * 1_000_000);
      this.sink.enqueue({
        ptsUs: audioData.timestamp,
        durationUs,
        left: pcm.left,
        right: pcm.right,
      });
    } finally {
      // AudioData は全経路 100% close() 解放（scheduler 側で stale 判定・cap を継続）。
      safeCloseAudioData(audioData);
    }
  }
}
