// PCM チャンクキューの所有純粋スライス（docs/domain/client-media.md §4 集約内部）。
// Web Audio・clock・telemetry への依存は無く、破棄/候補収集の判定は呼び出し側が渡す
// 数値（再生地点・映像進行・クッション）のみで行う。duration 会計は本スライスが単独で持つ。

import { AUDIO_PLAYER_CONSTANTS } from "./audio-player-constants.js";

export interface QueuedPcmChunk {
  readonly ptsUs: number;
  readonly durationUs: number;
  readonly left: Float32Array<ArrayBuffer>;
  readonly right: Float32Array<ArrayBuffer>;
}

const COMPACT_MIN_HEAD_INDEX = 256;

export class AudioPcmQueue {
  private chunks: (QueuedPcmChunk | undefined)[] = [];
  private headIndex = 0;
  private durationUs = 0;
  private minEndPtsUs = Number.POSITIVE_INFINITY;
  private lastEndPtsUs = Number.NEGATIVE_INFINITY;
  // このインデックス未満に順不同（endPtsUs が直前より小さい）要素が存在し得る。
  // headIndex >= unorderedUntilIndex の間は残余キューが単調非減少であるため minEndPtsUs を O(1) 更新できる。
  private unorderedUntilIndex = 0;

  push(chunk: QueuedPcmChunk): void {
    const endPtsUs = chunk.ptsUs + chunk.durationUs;
    this.chunks.push(chunk);
    this.durationUs += chunk.durationUs;
    if (endPtsUs < this.minEndPtsUs) {
      this.minEndPtsUs = endPtsUs;
    }
    if (endPtsUs < this.lastEndPtsUs) {
      this.unorderedUntilIndex = this.chunks.length;
    }
    this.lastEndPtsUs = endPtsUs;
  }

  size(): number {
    return this.chunks.length - this.headIndex;
  }

  totalDurationUs(): number {
    return this.durationUs;
  }

  peekHead(): QueuedPcmChunk | undefined {
    return this.headIndex < this.chunks.length ? this.chunks[this.headIndex] : undefined;
  }

  clear(): void {
    this.chunks = [];
    this.headIndex = 0;
    this.durationUs = 0;
    this.minEndPtsUs = Number.POSITIVE_INFINITY;
    this.lastEndPtsUs = Number.NEGATIVE_INFINITY;
    this.unorderedUntilIndex = 0;
  }

  private shiftHead(): QueuedPcmChunk | undefined {
    if (this.headIndex >= this.chunks.length) {
      return undefined;
    }
    const head = this.chunks[this.headIndex];
    this.chunks[this.headIndex] = undefined;
    this.headIndex += 1;
    if (head !== undefined) {
      this.durationUs = Math.max(0, this.durationUs - head.durationUs);
    }
    if (this.headIndex >= this.chunks.length) {
      this.chunks = [];
      this.headIndex = 0;
      this.durationUs = 0;
      this.minEndPtsUs = Number.POSITIVE_INFINITY;
      this.lastEndPtsUs = Number.NEGATIVE_INFINITY;
      this.unorderedUntilIndex = 0;
      return head;
    }
    if (this.headIndex >= COMPACT_MIN_HEAD_INDEX && this.headIndex * 2 >= this.chunks.length) {
      const compacted = this.headIndex;
      this.chunks = this.chunks.slice(compacted);
      this.unorderedUntilIndex = Math.max(0, this.unorderedUntilIndex - compacted);
      this.headIndex = 0;
    }
    if (this.headIndex >= this.unorderedUntilIndex) {
      const nextHead = this.peekHead();
      this.minEndPtsUs =
        nextHead !== undefined ? nextHead.ptsUs + nextHead.durationUs : Number.POSITIVE_INFINITY;
    } else if (head !== undefined && head.ptsUs + head.durationUs <= this.minEndPtsUs) {
      this.recomputeMinEndPtsUs();
    }
    return head;
  }

  private recomputeMinEndPtsUs(): void {
    let minEnd = Number.POSITIVE_INFINITY;
    for (let i = this.headIndex; i < this.chunks.length; i += 1) {
      const chunk = this.chunks[i];
      if (chunk !== undefined) {
        const endPtsUs = chunk.ptsUs + chunk.durationUs;
        if (endPtsUs < minEnd) {
          minEnd = endPtsUs;
        }
      }
    }
    this.minEndPtsUs = minEnd;
  }

  /** バッファ上限超過分を先頭から切り詰める。破棄数を返す。 */
  trimOverCap(maxBufferedUs: number): number {
    let dropped = 0;
    while (this.durationUs > maxBufferedUs && this.size() > 0) {
      if (this.shiftHead() === undefined) {
        break;
      }
      dropped += 1;
    }
    return dropped;
  }

  /** 終端が targetPtsUs より完全に古いチャンクのみを先頭から破棄する。目標を跨ぐ断片は保持し、破棄数を返す。 */
  dropChunksEndingBefore(targetPtsUs: number): number {
    let dropped = 0;
    while (this.size() > 0) {
      const head = this.peekHead();
      if (head === undefined || head.ptsUs + head.durationUs >= targetPtsUs) {
        break;
      }
      this.shiftHead();
      dropped += 1;
    }
    return dropped;
  }

  /** 最新断片の開始 PTS（音声バックログのライブ端）。復帰剪定のライブ端復帰基準点（仕様 04 §2.2 / AC-30）。 */
  tailPtsUs(): number | null {
    return this.headIndex < this.chunks.length
      ? (this.chunks[this.chunks.length - 1]?.ptsUs ?? null)
      : null;
  }

  /** 目標まで届く最新断片が存在するか（バックログ実在ガード、仕様 04 AC-04 保護）。 */
  hasCoverageReaching(targetPtsUs: number): boolean {
    if (this.headIndex >= this.chunks.length) {
      return false;
    }
    const tail = this.chunks[this.chunks.length - 1];
    return tail !== undefined && tail.ptsUs + tail.durationUs >= targetPtsUs;
  }

  /**
   * stale 一括破棄（仕様 04 AC-14）。再生地点より staleDropBehindMs 超遅れた chunk が
   * 1 つでも存在する場合のみ、再生地点+staleResyncLeadMs まで破棄する。破棄数を返す。
   */
  dropStaleUpTo(playbackPtsUs: number): number {
    const staleBoundaryUs = playbackPtsUs - AUDIO_PLAYER_CONSTANTS.staleDropBehindMs * 1_000;
    if (this.size() === 0 || this.minEndPtsUs >= staleBoundaryUs) {
      return 0;
    }
    const resyncTargetUs = playbackPtsUs + AUDIO_PLAYER_CONSTANTS.staleResyncLeadMs * 1_000;
    const kept: QueuedPcmChunk[] = [];
    let dropped = 0;
    let remainingDurationUs = 0;
    let nextMinEnd = Number.POSITIVE_INFINITY;
    let nextLastEnd = Number.NEGATIVE_INFINITY;
    let nextUnorderedUntil = 0;
    for (let i = this.headIndex; i < this.chunks.length; i += 1) {
      const chunk = this.chunks[i];
      if (chunk === undefined) {
        continue;
      }
      const endPtsUs = chunk.ptsUs + chunk.durationUs;
      if (endPtsUs < resyncTargetUs) {
        dropped += 1;
        continue;
      }
      kept.push(chunk);
      remainingDurationUs += chunk.durationUs;
      if (endPtsUs < nextMinEnd) {
        nextMinEnd = endPtsUs;
      }
      if (endPtsUs < nextLastEnd) {
        nextUnorderedUntil = kept.length;
      }
      nextLastEnd = endPtsUs;
    }
    this.chunks = kept;
    this.headIndex = 0;
    this.durationUs = remainingDurationUs;
    this.minEndPtsUs = nextMinEnd;
    this.lastEndPtsUs = nextLastEnd;
    this.unorderedUntilIndex = nextUnorderedUntil;
    return dropped;
  }

  /**
   * 復帰剪定（仕様 04 §2.2 / AC-30）。retainMs のクッションを保ちつつ、ライブ端復帰基準点
   * （tailPtsUs: このキューのライブ端）より古い過去バックログのみ先頭から破棄する。基準点より
   * 新しい断片は供給リードとして保持する。最終描画映像 PTS は映像停滞中に stale 化するため
   * 基準にしてはならない（stale 基準では過去バックログの剪定が 0 件に固定される）。
   * 破棄数を返す。
   */
  pruneBacklogKeepingCushion(retainMs: number, recoveryReferencePtsUs: number | null): number {
    const requiredCushionUs = retainMs * 1_000;
    let dropped = 0;
    while (this.size() > 1) {
      const last = this.chunks[this.chunks.length - 1];
      if (last === undefined || this.durationUs - last.durationUs < requiredCushionUs) {
        break;
      }
      const head = this.peekHead();
      if (
        head === undefined ||
        (recoveryReferencePtsUs !== null && head.ptsUs >= recoveryReferencePtsUs)
      ) {
        break;
      }
      this.shiftHead();
      dropped += 1;
    }
    return dropped;
  }

  /**
   * scheduleBaseSec から仮想カーソルで先読み上限（maxAheadSec）までスケジュール候補を
   * pop する。映像進行より videoLeadHoldMs 超先行する音声は含めない（仕様 04 AC-14）。
   */
  collectScheduleCandidates(
    scheduleBaseSec: number,
    nowSec: number,
    maxAheadSec: number,
    videoProgressPtsUs: number | null,
  ): QueuedPcmChunk[] {
    const candidates: QueuedPcmChunk[] = [];
    let projectedNextSec = scheduleBaseSec;
    while (this.size() > 0) {
      if (projectedNextSec - nowSec >= maxAheadSec) {
        break;
      }
      const head = this.peekHead();
      if (
        head !== undefined &&
        videoProgressPtsUs !== null &&
        head.ptsUs > videoProgressPtsUs + AUDIO_PLAYER_CONSTANTS.videoLeadHoldMs * 1_000
      ) {
        break;
      }
      const chunk = this.shiftHead();
      if (chunk === undefined) {
        break;
      }
      candidates.push(chunk);
      projectedNextSec += chunk.durationUs / 1_000_000;
    }
    return candidates;
  }
}
