import { AUDIO_FLAG } from "@tesroid/shared";
import type { Clock, ManagedProcess, ProcessRunner, TimerHandle } from "../../infra/index.js";
import type { SettingsRepository } from "../settings/ports.js";
import {
  type LifecycleGates,
  type PacketEmitter,
  terminateEncoderProcess,
  waitClockMs,
} from "./encoder-kernel.js";
import { buildAudioFfmpegArgs, buildEncoderProcessEnv } from "./ffmpeg-args.js";
import { ENCODER_WATCHDOG_CONSTANTS } from "./gpu-detector.js";
import { OggOpusParser } from "./ogg-opus-parser.js";

const OPUS_FRAME_DURATION_US = 20_000n;

export interface AudioProcessDeps {
  readonly clock: Clock;
  readonly settings: SettingsRepository;
  readonly processRunner: ProcessRunner;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly pulseSocketPath: string;
}

export interface AudioTimelineView {
  currentEpoch(): number;
  computeMasterPtsUs(): bigint;
}

export interface AudioContext {
  readonly gates: LifecycleGates;
  readonly timeline: AudioTimelineView;
  readonly emit: PacketEmitter;
}

// Spec: docs/specs/05-encoder-gpu.md#2.1
// 音声プロセス・再試行タイマー・音声 PTS 基準の唯一所有者。PTS は単一マスタークロック基準点 + 20ms 離散ステップのみ。
export class AudioEncoderProcess {
  private readonly deps: AudioProcessDeps;
  private readonly ctx: AudioContext;
  private readonly opusParser = new OggOpusParser();

  private audioProc: ManagedProcess | null = null;
  private restartingAudio = false;
  private audioRetryTimer: TimerHandle | null = null;
  private audioBasePtsUs: bigint | null = null;
  private audioFrameCount = 0;
  private cachedOpusHead: Uint8Array | null = null;

  constructor(deps: AudioProcessDeps, ctx: AudioContext) {
    this.deps = deps;
    this.ctx = ctx;
  }

  isRunning(): boolean {
    return this.audioProc !== null;
  }

  spawn(audioBitrateBps: number): void {
    this.opusParser.reset();
    this.cachedOpusHead = null;
    const args = buildAudioFfmpegArgs({
      audioBitrateBps,
      pulseSocketPath: this.deps.pulseSocketPath,
    });
    const env = buildEncoderProcessEnv(this.deps.baseEnv, null, this.deps.pulseSocketPath);

    const proc = this.deps.processRunner.spawn({
      command: "ffmpeg",
      args,
      env,
    });
    this.audioProc = proc;

    proc.onStdout((chunk) => {
      if (
        this.audioProc !== proc ||
        this.ctx.gates.intentionallyStopped() ||
        this.ctx.gates.pausedForHold()
      ) {
        return;
      }
      const packets = this.opusParser.push(chunk);
      for (const packet of packets) {
        if (packet.kind === "CONFIG") {
          this.cachedOpusHead = new Uint8Array(packet.data);
          this.ctx.emit({
            mediaType: "audio",
            flags: AUDIO_FLAG.CONFIG,
            streamEpoch: this.ctx.timeline.currentEpoch(),
            ptsUs: 0n,
            payload: packet.data,
          });
          continue;
        }
        if (this.audioBasePtsUs === null) {
          this.audioBasePtsUs = this.ctx.timeline.computeMasterPtsUs();
          this.audioFrameCount = 0;
        }
        const ptsUs = this.audioBasePtsUs + BigInt(this.audioFrameCount) * OPUS_FRAME_DURATION_US;
        this.audioFrameCount += 1;
        this.ctx.emit({
          mediaType: "audio",
          flags: AUDIO_FLAG.KEYFRAME,
          streamEpoch: this.ctx.timeline.currentEpoch(),
          ptsUs,
          payload: packet.data,
        });
      }
    });

    proc.onExit(() => {
      if (this.audioProc !== proc) {
        return;
      }
      this.audioProc = null;
      if (
        this.ctx.gates.intentionallyStopped() ||
        this.ctx.gates.pausedForHold() ||
        this.restartingAudio
      ) {
        return;
      }
      this.scheduleAudioRestart();
    });
  }

  async restartOnly(): Promise<void> {
    this.clearRetryTimer();
    this.restartingAudio = true;
    try {
      const prevAudio = this.audioProc;
      this.audioProc = null;
      const hadPrev = prevAudio !== null;
      await terminateEncoderProcess(this.deps.processRunner, prevAudio);
      this.opusParser.reset();

      if (hadPrev) {
        await waitClockMs(this.deps.clock, ENCODER_WATCHDOG_CONSTANTS.restartDelayMs);
      }
      if (this.ctx.gates.intentionallyStopped() || this.ctx.gates.pausedForHold()) {
        return;
      }

      const stream = this.deps.settings.getCurrent().stream;
      this.resetPtsState();
      this.spawn(stream.audioBitrate);
    } finally {
      this.restartingAudio = false;
    }
  }

  reemitCachedConfig(): void {
    if (
      this.audioProc === null ||
      this.cachedOpusHead === null ||
      this.ctx.gates.intentionallyStopped() ||
      this.ctx.gates.pausedForHold()
    ) {
      return;
    }
    this.ctx.emit({
      mediaType: "audio",
      flags: AUDIO_FLAG.CONFIG,
      streamEpoch: this.ctx.timeline.currentEpoch(),
      ptsUs: 0n,
      payload: new Uint8Array(this.cachedOpusHead),
    });
  }

  resetPtsState(): void {
    this.audioBasePtsUs = null;
    this.audioFrameCount = 0;
  }

  detach(): ManagedProcess | null {
    const audio = this.audioProc;
    this.audioProc = null;
    return audio;
  }

  resetParser(): void {
    this.opusParser.reset();
  }

  clearRetryTimer(): void {
    if (this.audioRetryTimer !== null) {
      this.deps.clock.clearTimeout(this.audioRetryTimer);
      this.audioRetryTimer = null;
    }
  }

  private scheduleAudioRestart(): void {
    this.clearRetryTimer();
    this.audioRetryTimer = this.deps.clock.setTimeout(() => {
      this.audioRetryTimer = null;
      if (
        this.ctx.gates.intentionallyStopped() ||
        this.ctx.gates.pausedForHold() ||
        this.audioProc !== null
      ) {
        return;
      }
      const stream = this.deps.settings.getCurrent().stream;
      this.spawn(stream.audioBitrate);
    }, ENCODER_WATCHDOG_CONSTANTS.audioRestartDelayMs);
  }
}
