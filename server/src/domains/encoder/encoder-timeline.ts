import { nextStreamEpoch, STREAM_EPOCH_INITIAL } from "@tesroid/shared";
import type { Clock } from "../../infra/index.js";

// Spec: docs/specs/03-streaming-transport.md#2.1
// 単一マスタークロック・世代・Hold 補償の唯一所有者（Phase 6B 裁定 2）。PTS の逆行は許容しない。
export class EncoderTimeline {
  private readonly clock: Clock;
  private streamEpoch = STREAM_EPOCH_INITIAL;
  private masterClockStartMs: number | null = null;
  private timelineCompMs = 0;
  private holdPausedAtMs: number | null = null;
  private lastVideoPtsUs = 0n;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  currentEpoch(): number {
    return this.streamEpoch;
  }

  advanceEpochAndResetClock(): number {
    this.streamEpoch = nextStreamEpoch(this.streamEpoch);
    if (this.holdPausedAtMs !== null) {
      this.timelineCompMs += Math.max(0, this.clock.monotonicMs() - this.holdPausedAtMs);
      this.holdPausedAtMs = null;
    } else {
      this.masterClockStartMs = this.clock.monotonicMs();
      this.timelineCompMs = 0;
      this.lastVideoPtsUs = 0n;
    }
    return this.streamEpoch;
  }

  resumeForActive(): void {
    if (this.masterClockStartMs === null) {
      this.masterClockStartMs = this.clock.monotonicMs();
    }
    if (this.holdPausedAtMs !== null) {
      this.timelineCompMs += Math.max(0, this.clock.monotonicMs() - this.holdPausedAtMs);
      this.holdPausedAtMs = null;
    }
  }

  noteHoldPaused(): void {
    if (this.holdPausedAtMs === null) {
      this.holdPausedAtMs = this.clock.monotonicMs();
    }
  }

  clearTimelineComp(): void {
    this.holdPausedAtMs = null;
    this.timelineCompMs = 0;
  }

  // 音声 PTS 採番・診断用の読み取り専用マスター PTS。lastVideoPtsUs を更新せず、
  // computeMasterPtsUs() の単調床や映像 PTS 採番へ副作用を与えない（仕様 05 AC-11）。
  // マスタークロック未開始（映像初フレーム前）は null を返す。音声はこの間アンカーを張らない。
  peekMasterPtsUs(): bigint | null {
    if (this.masterClockStartMs === null) {
      return null;
    }
    const elapsedMs = Math.max(
      0,
      this.clock.monotonicMs() - this.masterClockStartMs - this.timelineCompMs,
    );
    const ptsUs = BigInt(Math.round(elapsedMs * 1_000));
    return ptsUs < this.lastVideoPtsUs ? this.lastVideoPtsUs : ptsUs;
  }

  computeMasterPtsUs(): bigint {
    if (this.masterClockStartMs === null) {
      this.masterClockStartMs = this.clock.monotonicMs();
    }
    const elapsedMs = Math.max(
      0,
      this.clock.monotonicMs() - this.masterClockStartMs - this.timelineCompMs,
    );
    let ptsUs = BigInt(Math.round(elapsedMs * 1_000));
    if (ptsUs < this.lastVideoPtsUs) {
      ptsUs = this.lastVideoPtsUs;
    }
    this.lastVideoPtsUs = ptsUs;
    return ptsUs;
  }
}
