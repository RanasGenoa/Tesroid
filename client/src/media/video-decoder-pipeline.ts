import { calculateVideoFeedDepthLimit, VIDEO_FEED_DEPTH_CONSTANTS } from "@tesroid/shared";
import {
  type ClientClock,
  type ClientTimerHandle,
  createBrowserClock,
} from "../transport/ports.js";
import { buildProbeCandidates, bytesEqual, parseAvccConfigRecord } from "./avcc-parse.js";
import type {
  VideoDecoderAdapter,
  VideoDecoderConfigProbe,
  VideoDecoderFactory,
  VideoFrameLike,
} from "./ports.js";
import {
  initialVideoDecoderState,
  transitionVideoDecoderState,
  type VideoDecoderLifecycleState,
} from "./video-decoder-state.js";

const MAX_PENDING_KEY_FLAGS = 256;

export interface VideoDecoderCallbacks {
  readonly onFrame: (frame: VideoFrameLike, streamEpoch: number, isKeyframe: boolean) => void;
  readonly onDecoderError: (error: Error) => void;
  readonly onNeedsReset: () => void;
}

export interface VideoDecoderPipelineOptions {
  readonly clock?: ClientClock;
  readonly decoderFactory?: VideoDecoderFactory;
}

function createBrowserVideoDecoderFactory(): VideoDecoderFactory {
  return {
    async isConfigSupported(config) {
      if (typeof VideoDecoder === "undefined") {
        return false;
      }
      try {
        const support = await VideoDecoder.isConfigSupported(config);
        return support.supported === true;
      } catch {
        return false;
      }
    },
    create(callbacks) {
      const decoder = new VideoDecoder({
        output: (frame) => {
          callbacks.onOutput(frame);
        },
        error: (err) => {
          callbacks.onError(err instanceof Error ? err : new Error(String(err)));
        },
      });
      return {
        get state() {
          return decoder.state;
        },
        get decodeQueueSize() {
          return decoder.decodeQueueSize;
        },
        configure(config) {
          decoder.configure(config);
        },
        decode(payload, timestampUs, isKeyframe) {
          // Spec 04 §3: EncodedVideoChunk が内部コピーするため冗長な Uint8Array 複製を行わない。
          const chunk = new EncodedVideoChunk({
            type: isKeyframe ? "key" : "delta",
            timestamp: timestampUs,
            data: payload,
          });
          decoder.decode(chunk);
        },
        close() {
          if (decoder.state !== "closed") {
            decoder.close();
          }
        },
      };
    },
  };
}

function safeCloseDecoder(decoder: VideoDecoderAdapter | null): void {
  if (decoder === null) {
    return;
  }
  try {
    if (decoder.state !== "closed") {
      decoder.close();
    }
  } catch {
    // Ignore close errors during error teardown.
  }
}

export class VideoDecoderPipeline {
  private readonly callbacks: VideoDecoderCallbacks;
  private readonly clock: ClientClock;
  private readonly decoderFactory: VideoDecoderFactory;

  private lifecycle: VideoDecoderLifecycleState = initialVideoDecoderState();
  private decoder: VideoDecoderAdapter | null = null;
  // 投入ゲート（pre-decode planFeeds）が読む総 in-flight 実測。WebCodecs は出力フレーム
  // 生成時に decodeQueueSize を減算し delivery（onOutput）は後続タスクで走るため、
  // decodeQueueSize 単独では出力パイプライン分だけ過小計上になる（仕様 04 §2.1、AC-26）。
  private outstandingFeeds = 0;
  // 入力 PTS → key フラグの対応。デコーダ出力の GOP 境界判定にのみ用いる（仕様 04 AC-13）。
  private readonly pendingKeyFlags = new Map<number, boolean>();
  private recoveryTimer: ClientTimerHandle | null = null;

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  constructor(callbacks: VideoDecoderCallbacks, options: VideoDecoderPipelineOptions = {}) {
    this.callbacks = callbacks;
    this.clock = options.clock ?? createBrowserClock();
    this.decoderFactory = options.decoderFactory ?? createBrowserVideoDecoderFactory();
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  async configure(avccConfigBytes: Uint8Array, streamEpoch: number): Promise<boolean> {
    if (this.lifecycle.kind === "DISPOSED" || streamEpoch < this.lifecycle.epoch) {
      return false;
    }

    if (streamEpoch > this.lifecycle.epoch) {
      this.reset(streamEpoch);
    }

    const parsed = parseAvccConfigRecord(avccConfigBytes);
    if (parsed === null) {
      return false;
    }

    if (
      this.lifecycle.kind === "CONFIGURED" &&
      streamEpoch === this.lifecycle.epoch &&
      this.decoder !== null &&
      this.decoder.state === "configured" &&
      bytesEqual(this.lifecycle.lastConfigBytes, avccConfigBytes)
    ) {
      return true;
    }

    const configCopy = new Uint8Array(avccConfigBytes);
    this.lifecycle = transitionVideoDecoderState(this.lifecycle, {
      type: "BEGIN_PROBE",
      configBytes: configCopy,
    });
    const probeGen = this.lifecycle.gen;

    const candidates = buildProbeCandidates(parsed);
    let selected: VideoDecoderConfigProbe | null = null;

    for (const candidate of candidates) {
      let supported = false;
      try {
        supported = await this.decoderFactory.isConfigSupported(candidate);
      } catch {
        supported = false;
      }
      if (
        this.lifecycle.kind === "DISPOSED" ||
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
      this.lifecycle = transitionVideoDecoderState(this.lifecycle, {
        type: "PROBE_FAILED",
        probeGen,
      });
      return false;
    }

    safeCloseDecoder(this.decoder);
    this.decoder = null;
    this.outstandingFeeds = 0;

    const boundEpoch = streamEpoch;

    const adapter = this.decoderFactory.create({
      onOutput: (frame) => {
        if (
          this.lifecycle.kind === "DISPOSED" ||
          probeGen !== this.lifecycle.gen ||
          boundEpoch !== this.lifecycle.epoch
        ) {
          try {
            frame.close();
          } catch {
            // Ignore close errors on stale decoder outputs.
          }
          return;
        }
        this.callbacks.onFrame(
          frame,
          boundEpoch,
          // GOP 境界判定のため、入力時に記録した key フラグを PTS で照合する（出力順序は PTS 一致で保証）。
          this.pendingKeyFlags.get(frame.timestamp) === true,
        );
        this.pendingKeyFlags.delete(frame.timestamp);
        // onFrame 同期ハンドリング側（描画スロット）が計数を引き継ぐため、ここでのみ減算する。
        this.outstandingFeeds = Math.max(0, this.outstandingFeeds - 1);
      },
      onError: (error) => {
        this.handleDecoderError(error, probeGen);
      },
    });

    try {
      adapter.configure(selected);
      this.decoder = adapter;
      this.lifecycle = transitionVideoDecoderState(this.lifecycle, {
        type: "PROBE_SUCCEEDED",
        probeGen,
      });
      return true;
    } catch (err) {
      safeCloseDecoder(adapter);
      this.handleDecoderError(err instanceof Error ? err : new Error(String(err)), probeGen);
      return false;
    }
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  decode(avccPayload: Uint8Array, ptsUs: number, isKeyframe: boolean, streamEpoch: number): void {
    if (
      this.lifecycle.kind !== "CONFIGURED" ||
      this.decoder === null ||
      this.decoder.state !== "configured" ||
      streamEpoch !== this.lifecycle.epoch
    ) {
      return;
    }

    const gen = this.lifecycle.gen;
    this.pendingKeyFlags.set(ptsUs, isKeyframe);
    while (this.pendingKeyFlags.size > MAX_PENDING_KEY_FLAGS) {
      const oldestKey = this.pendingKeyFlags.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.pendingKeyFlags.delete(oldestKey);
    }
    try {
      this.decoder.decode(avccPayload, ptsUs, isKeyframe);
      this.outstandingFeeds += 1;
    } catch (err) {
      this.handleDecoderError(err instanceof Error ? err : new Error(String(err)), gen);
    }
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1（AC-33）
  isReadyToDecode(): boolean {
    return (
      this.lifecycle.kind === "CONFIGURED" &&
      this.decoder !== null &&
      this.decoder.state === "configured"
    );
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  getDecodeQueueSize(): number {
    return Math.max(this.decoder?.decodeQueueSize ?? 0, this.outstandingFeeds);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  getMaxQueueLimit(targetFps: number): number {
    return calculateVideoFeedDepthLimit(targetFps);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  reset(newStreamEpoch: number, options?: { readonly rebaseline?: boolean }): void {
    this.cancelRecoveryTimer();
    this.pendingKeyFlags.clear();
    this.outstandingFeeds = 0;
    this.lifecycle = transitionVideoDecoderState(this.lifecycle, {
      type: "RESET",
      newStreamEpoch,
      rebaseline: options?.rebaseline,
    });
    safeCloseDecoder(this.decoder);
    this.decoder = null;
  }

  // Spec: docs/specs/04-client-playback-avsync.md#3
  dispose(): void {
    this.cancelRecoveryTimer();
    this.pendingKeyFlags.clear();
    this.lifecycle = transitionVideoDecoderState(this.lifecycle, { type: "DISPOSE" });
    safeCloseDecoder(this.decoder);
    this.decoder = null;
  }

  private handleDecoderError(error: Error, errorGen: number): void {
    if (this.lifecycle.kind === "DISPOSED" || errorGen !== this.lifecycle.gen) {
      return;
    }
    this.pendingKeyFlags.clear();
    this.outstandingFeeds = 0;
    safeCloseDecoder(this.decoder);
    this.decoder = null;
    this.lifecycle = transitionVideoDecoderState(this.lifecycle, {
      type: "DECODER_ERROR",
      errorGen,
    });
    this.callbacks.onDecoderError(error);
    this.armRecoveryTimer();
  }

  private armRecoveryTimer(): void {
    this.cancelRecoveryTimer();
    const recoveryEpoch = this.lifecycle.epoch;
    const recoveryResetSeq = this.lifecycle.resetSequence;
    this.recoveryTimer = this.clock.setTimeout(() => {
      this.recoveryTimer = null;
      void this.runErrorRecovery(recoveryEpoch, recoveryResetSeq);
    }, VIDEO_FEED_DEPTH_CONSTANTS.errorRecoveryDelayMs);
  }

  private async runErrorRecovery(recoveryEpoch: number, recoveryResetSeq: number): Promise<void> {
    if (
      this.lifecycle.kind === "DISPOSED" ||
      this.lifecycle.epoch !== recoveryEpoch ||
      this.lifecycle.resetSequence !== recoveryResetSeq
    ) {
      return;
    }
    if (this.lifecycle.lastConfigBytes !== null) {
      await this.configure(this.lifecycle.lastConfigBytes, recoveryEpoch);
    }
    const current = this.lifecycle as VideoDecoderLifecycleState;
    if (
      current.kind === "DISPOSED" ||
      current.epoch !== recoveryEpoch ||
      current.resetSequence !== recoveryResetSeq
    ) {
      return;
    }
    this.callbacks.onNeedsReset();
  }

  private cancelRecoveryTimer(): void {
    if (this.recoveryTimer !== null) {
      this.clock.clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }
}
