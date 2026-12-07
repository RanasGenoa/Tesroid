// デコーダ構成サブモデル（docs/domain/client-media.md §7 裁定 1: ライフサイクルと直交する独立管理）。
// `configured` / `decoderGen` / `activeEpoch` / デコーダインスタンスのみを保持し、
// 出力ゲート通過済みの PCM chunk をスケジューラへ受け渡す。
import { isValidStreamEpoch, STREAM_EPOCH_INITIAL } from "@tesroid/shared";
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
  private activeEpoch: number = STREAM_EPOCH_INITIAL;
  private decoderGen = 0;
  private decoder: AudioDecoderAdapter | null = null;
  private configured = false;
  private lastOpusHead: Uint8Array | null = null;
  private configureInFlightEpoch: number | null = null;

  constructor(
    private readonly ctx: AudioDecoderContext,
    private readonly decoderFactory: AudioDecoderFactory,
    private readonly sink: DecodedPcmSink,
  ) {}

  currentEpoch(): number {
    return this.activeEpoch;
  }

  /** 同一 epoch で稼働中のデコーダ（同一 epoch の CONFIG 再送は冪等に無視する）。 */
  isConfiguredFor(streamEpoch: number): boolean {
    return (
      streamEpoch === this.activeEpoch &&
      this.configured &&
      this.decoder !== null &&
      this.decoder.state === "configured"
    );
  }

  /** epoch 更新（通常は前方のみ。rebaseline 時のみ認証済み新サーバー世代へ下向き再設定を許可）。 */
  resetForNewEpoch(newStreamEpoch: number, options?: { readonly rebaseline?: boolean }): void {
    this.decoderGen += 1;
    this.configureInFlightEpoch = null;
    const rebaseline = options?.rebaseline === true && isValidStreamEpoch(newStreamEpoch);
    if (rebaseline) {
      this.activeEpoch = newStreamEpoch;
      this.lastOpusHead = null;
    } else if (newStreamEpoch >= this.activeEpoch) {
      this.activeEpoch = newStreamEpoch;
    }
    safeCloseAudioDecoder(this.decoder);
    this.decoder = null;
    this.configured = false;
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2
  async configure(opusHeadBytes: Uint8Array, streamEpoch: number): Promise<boolean> {
    if (this.ctx.isClosed() || streamEpoch < this.activeEpoch) {
      return false;
    }

    this.lastOpusHead = new Uint8Array(opusHeadBytes);

    // Same-epoch Opus CONFIG retransmission is idempotent so audio plays continuously without gaps.
    if (
      streamEpoch === this.activeEpoch &&
      this.configured &&
      this.decoder !== null &&
      this.decoder.state === "configured"
    ) {
      return true;
    }

    if (streamEpoch > this.activeEpoch) {
      this.resetForNewEpoch(streamEpoch);
    }

    const probeGen = ++this.decoderGen;
    this.configureInFlightEpoch = streamEpoch;
    try {
      const baseConfig: AudioDecoderConfigSpec = {
        codec: "opus",
        sampleRate: AUDIO_PLAYER_CONSTANTS.sampleRate,
        numberOfChannels: AUDIO_PLAYER_CONSTANTS.channels,
      };
      const candidates: AudioDecoderConfigSpec[] =
        opusHeadBytes.byteLength >= 19
          ? [{ ...baseConfig, description: new Uint8Array(opusHeadBytes) }, baseConfig]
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
          probeGen !== this.decoderGen ||
          streamEpoch !== this.activeEpoch
        ) {
          return false;
        }
        if (supported) {
          selected = candidate;
          break;
        }
      }

      if (selected === null) {
        return false;
      }

      safeCloseAudioDecoder(this.decoder);
      this.decoder = null;
      this.configured = false;

      const tryCreateAndConfigure = (configSpec: AudioDecoderConfigSpec): boolean => {
        const boundEpoch = streamEpoch;
        const adapter = this.decoderFactory.create({
          onOutput: (audioData) => {
            this.handleDecodedAudioData(audioData, probeGen, boundEpoch);
          },
          onError: () => {
            if (probeGen === this.decoderGen) {
              this.configured = false;
            }
          },
        });
        try {
          adapter.configure(configSpec);
          this.decoder = adapter;
          this.configured = true;
          return true;
        } catch {
          safeCloseAudioDecoder(adapter);
          this.configured = false;
          return false;
        }
      };

      if (tryCreateAndConfigure(selected)) {
        return true;
      }
      if (selected.description !== undefined) {
        return tryCreateAndConfigure(baseConfig);
      }
      return false;
    } finally {
      if (this.configureInFlightEpoch === streamEpoch && probeGen === this.decoderGen) {
        this.configureInFlightEpoch = null;
      }
    }
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.2
  decode(opusPayload: Uint8Array, ptsUs: number, streamEpoch: number): void {
    if (
      !this.configured &&
      !this.ctx.isClosed() &&
      !this.ctx.isMuted() &&
      streamEpoch === this.activeEpoch &&
      this.lastOpusHead !== null &&
      this.configureInFlightEpoch !== streamEpoch
    ) {
      void this.configure(this.lastOpusHead, streamEpoch);
      return;
    }
    if (
      this.ctx.isClosed() ||
      this.ctx.isMuted() ||
      !this.configured ||
      this.decoder === null ||
      this.decoder.state !== "configured" ||
      streamEpoch !== this.activeEpoch
    ) {
      return;
    }

    try {
      this.decoder.decode(opusPayload, ptsUs);
    } catch {
      this.configured = false;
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
        boundGen !== this.decoderGen ||
        boundEpoch !== this.activeEpoch ||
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
