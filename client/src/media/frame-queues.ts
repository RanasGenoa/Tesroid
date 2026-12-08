import { CATCHUP_FLOW_CONSTANTS, LIVE_FLOW_CONSTANTS } from "@tesroid/shared";
import type { VideoFrameLike } from "./ports.js";

export interface QueuedVideoFrame {
  readonly streamEpoch: number;
  readonly ptsUs: number;
  readonly isKeyframe: boolean;
  readonly frame: VideoFrameLike;
  readonly receivedAtMs: number;
}

export interface QueueBufferMetrics {
  readonly count: number;
  readonly bufferedMs: number;
  readonly estimatedBytes: number;
}

// live-jump flush の層共通戻り値。ジャンプ目標（保持最新キーフレーム PTS）を音声同時追従（AC-22）へ伝達する。
export interface LiveJumpResult {
  readonly dropped: number;
  readonly jumpTargetPtsUs: number | null;
}

const DEFAULT_LIVE_QUEUE_MAX_FRAMES = LIVE_FLOW_CONSTANTS.renderSlotMaxFrames;

function safeCloseFrame(frame: VideoFrameLike): void {
  try {
    frame.close();
  } catch {
    // Ignore close failures on already-closed browser frames.
  }
}

function estimateFrameBytes(frame: VideoFrameLike): number {
  if (typeof frame.allocationSize === "function") {
    try {
      const size = frame.allocationSize();
      if (Number.isFinite(size) && size > 0) {
        return size;
      }
    } catch {
      // Fallback to YUV420 size estimate when allocationSize is unavailable on detached frames.
    }
  }
  const pixels = Math.max(0, frame.codedWidth) * Math.max(0, frame.codedHeight);
  return Math.max(1, Math.round(pixels * 1.5));
}

function frameDurationMs(frame: VideoFrameLike): number {
  return frame.duration != null && Number.isFinite(frame.duration) && frame.duration > 0
    ? frame.duration / 1_000
    : 0;
}

interface StoredQueueEntry {
  readonly item: QueuedVideoFrame;
  readonly bytes: number;
}

function computeQueueBufferedMs(entries: readonly StoredQueueEntry[]): number {
  const first = entries[0]?.item;
  const last = entries[entries.length - 1]?.item;
  if (first === undefined || last === undefined) {
    return 0;
  }
  if (entries.length === 1) {
    return frameDurationMs(first.frame);
  }
  return Math.max(0, (last.ptsUs - first.ptsUs) / 1_000) + frameDurationMs(last.frame);
}

abstract class BaseVideoFrameQueue {
  protected readonly entries: StoredQueueEntry[] = [];
  protected estimatedBytes = 0;
  protected evictedCount = 0;
  private lastEvictedPtsUs: number | null = null;

  size(): number {
    return this.entries.length;
  }

  peek(): QueuedVideoFrame | null {
    return this.entries[0]?.item ?? null;
  }

  shift(): QueuedVideoFrame | null {
    const head = this.entries.shift();
    if (head === undefined) {
      return null;
    }
    this.estimatedBytes = Math.max(0, this.estimatedBytes - head.bytes);
    return head.item;
  }

  dropOlderThan(minPtsUs: number): number {
    let dropped = 0;
    while (this.entries.length > 0) {
      const head = this.entries[0];
      if (head === undefined || head.item.ptsUs >= minPtsUs) {
        break;
      }
      this.entries.shift();
      this.estimatedBytes = Math.max(0, this.estimatedBytes - head.bytes);
      safeCloseFrame(head.item.frame);
      dropped += 1;
    }
    return dropped;
  }

  clearAndCloseAll(): void {
    for (const entry of this.entries) {
      safeCloseFrame(entry.item.frame);
    }
    this.entries.length = 0;
    this.estimatedBytes = 0;
  }

  getMetrics(): QueueBufferMetrics {
    return {
      count: this.entries.length,
      bufferedMs: computeQueueBufferedMs(this.entries),
      estimatedBytes: this.estimatedBytes,
    };
  }

  protected evictHead(): void {
    const oldest = this.entries.shift();
    if (oldest === undefined) {
      return;
    }
    this.estimatedBytes = Math.max(0, this.estimatedBytes - oldest.bytes);
    safeCloseFrame(oldest.item.frame);
    this.evictedCount += 1;
    // eviction は先頭から起きるため、除去された最大 PTS で範囲を表現できる（仕様 04 AC-24 の結線用）。
    this.lastEvictedPtsUs = oldest.item.ptsUs;
  }

  consumeEvictions(): { count: number; maxPtsUs: number | null } {
    const info = { count: this.evictedCount, maxPtsUs: this.lastEvictedPtsUs };
    this.evictedCount = 0;
    this.lastEvictedPtsUs = null;
    return info;
  }
}

export class LiveVideoQueue extends BaseVideoFrameQueue {
  private readonly maxFrames: number;

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  constructor(maxFrames: number = DEFAULT_LIVE_QUEUE_MAX_FRAMES) {
    super();
    this.maxFrames =
      Number.isInteger(maxFrames) && maxFrames >= 1 ? maxFrames : DEFAULT_LIVE_QUEUE_MAX_FRAMES;
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  push(item: QueuedVideoFrame): void {
    const bytes = estimateFrameBytes(item.frame);
    this.entries.push({ item, bytes });
    this.estimatedBytes += bytes;
    while (this.entries.length > this.maxFrames) {
      this.evictHead();
    }
  }
}

export class CatchupVideoQueue extends BaseVideoFrameQueue {
  private readonly maxFrames: number;

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  // byte/duration 上限管理は pre-decode 層へ移管済み（Plan 003 D4）。本層はフレーム数上限のみの浅い描画スロット。
  constructor(maxFrames: number = CATCHUP_FLOW_CONSTANTS.renderSlotMaxFrames) {
    super();
    this.maxFrames =
      Number.isInteger(maxFrames) && maxFrames >= 1
        ? maxFrames
        : CATCHUP_FLOW_CONSTANTS.renderSlotMaxFrames;
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  push(item: QueuedVideoFrame): void {
    const bytes = estimateFrameBytes(item.frame);
    this.entries.push({ item, bytes });
    this.estimatedBytes += bytes;
    while (this.entries.length > this.maxFrames) {
      this.evictHead();
    }
  }

  // LIVE 復帰時の live-jump flush: 蓄積内最新キーフレームより前の GOP を破棄し、残りは保持する。
  // 明示的なジャンプ破棄のため evictedCount には計上せず、破棄数とジャンプ目標を返す（仕様 04 AC-13）。
  liveJumpToLatestKeyframe(): LiveJumpResult {
    let latestKeyIndex = -1;
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      if (this.entries[i]?.item.isKeyframe) {
        latestKeyIndex = i;
        break;
      }
    }
    const jumpTargetPtsUs =
      latestKeyIndex === -1 ? null : (this.entries[latestKeyIndex]?.item.ptsUs ?? null);
    const cut = latestKeyIndex === -1 ? this.entries.length : latestKeyIndex;
    let dropped = 0;
    for (let i = 0; i < cut; i += 1) {
      const head = this.entries.shift();
      if (head === undefined) {
        break;
      }
      this.estimatedBytes = Math.max(0, this.estimatedBytes - head.bytes);
      safeCloseFrame(head.item.frame);
      dropped += 1;
    }
    return { dropped, jumpTargetPtsUs };
  }
}
