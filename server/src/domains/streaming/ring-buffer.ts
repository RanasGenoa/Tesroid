import { CATCHUP_FLOW_CONSTANTS } from "@tesroid/shared";
import type { BufferedMediaEntry } from "./ports.js";

const COMPACT_MIN_HEAD_INDEX = 256;

export interface RingBufferStats {
  readonly entryCount: number;
  readonly totalBytes: number;
  readonly usageRatio: number;
  readonly latestMediaPtsUs: bigint | null;
  readonly oldestMediaPtsUs: bigint | null;
}

export interface RingBufferConfig {
  readonly maxSeconds: number;
  readonly maxBytes: number;
}

// Spec: docs/specs/03-streaming-transport.md#2.4 / #3 (AC-16, AC-30)
// headIndex による O(1) 先頭退避と O(1) PTS/未消費バイト増分キャッシュで毎パケット O(N) 走査を排除する。
export class MediaRingBuffer {
  private readonly maxSeconds: number;
  private readonly maxBytes: number;
  private readonly maxDurationUs: bigint;
  private entries: (BufferedMediaEntry | undefined)[] = [];
  private headIndex = 0;
  private totalBytes = 0;
  private oldestMediaPtsUs: bigint | null = null;
  private latestMediaPtsUs: bigint | null = null;
  private cachedConfirmedPtsUs: bigint | null = null;
  private cachedUnconsumedBytes = 0;
  private videoConfig: BufferedMediaEntry | null = null;
  private audioConfig: BufferedMediaEntry | null = null;

  // Spec: docs/specs/03-streaming-transport.md#2.4
  constructor(config: RingBufferConfig) {
    this.maxSeconds =
      Number.isFinite(config.maxSeconds) && config.maxSeconds > 0
        ? config.maxSeconds
        : CATCHUP_FLOW_CONSTANTS.ringBufferMaxSeconds;
    this.maxBytes =
      Number.isFinite(config.maxBytes) && config.maxBytes > 0
        ? Math.round(config.maxBytes)
        : CATCHUP_FLOW_CONSTANTS.ringBufferMaxBytes;
    this.maxDurationUs = BigInt(Math.round(this.maxSeconds * 1_000_000));
  }

  getMaxSeconds(): number {
    return this.maxSeconds;
  }

  getMaxBytes(): number {
    return this.maxBytes;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  push(entry: BufferedMediaEntry, isConfig: boolean): void {
    if (isConfig) {
      if (entry.mediaType === "video") {
        this.videoConfig = entry;
      } else {
        this.audioConfig = entry;
      }
      return;
    }

    this.entries.push(entry);
    this.totalBytes += entry.frameBytes.byteLength;
    if (this.oldestMediaPtsUs === null || entry.ptsUs < this.oldestMediaPtsUs) {
      this.oldestMediaPtsUs = entry.ptsUs;
    }
    if (this.latestMediaPtsUs === null || entry.ptsUs > this.latestMediaPtsUs) {
      this.latestMediaPtsUs = entry.ptsUs;
    }
    if (this.cachedConfirmedPtsUs !== null && entry.ptsUs > this.cachedConfirmedPtsUs) {
      this.cachedUnconsumedBytes += entry.frameBytes.byteLength;
    }
    this.evictIfNeeded();
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  getVideoConfig(): BufferedMediaEntry | null {
    return this.videoConfig;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  getAudioConfig(): BufferedMediaEntry | null {
    return this.audioConfig;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  sliceFromKeyframe(targetPtsUs: bigint, maxLookbackMs: number): readonly BufferedMediaEntry[] {
    let firstKeyframeIndex = -1;
    let bestKeyframeIndex = -1;

    for (let i = this.headIndex; i < this.entries.length; i += 1) {
      const entry = this.entries[i];
      if (entry === undefined || entry.mediaType !== "video" || !entry.isKeyframe) {
        continue;
      }
      if (firstKeyframeIndex === -1) {
        firstKeyframeIndex = i;
      }
      if (entry.ptsUs <= targetPtsUs) {
        bestKeyframeIndex = i;
      }
    }

    if (firstKeyframeIndex === -1) {
      return [];
    }
    if (bestKeyframeIndex !== -1) {
      return this.entries.slice(bestKeyframeIndex) as BufferedMediaEntry[];
    }

    const firstKeyframe = this.entries[firstKeyframeIndex];
    const maxLookbackUs = BigInt(Math.max(0, Math.round(maxLookbackMs))) * 1_000n;
    if (firstKeyframe !== undefined && firstKeyframe.ptsUs - targetPtsUs <= maxLookbackUs) {
      return this.entries.slice(firstKeyframeIndex) as BufferedMediaEntry[];
    }
    return [];
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4 / #3 (AC-30)
  // 同一 confirmedPtsUs に対する毎パケット評価は O(1) キャッシュを返し、更新時のみ再集計する。
  getUnconsumedBytesAfter(confirmedPtsUs: bigint | null): number {
    const activeCount = this.entries.length - this.headIndex;
    if (confirmedPtsUs === null || activeCount === 0) {
      return 0;
    }
    if (this.cachedConfirmedPtsUs === confirmedPtsUs) {
      return this.cachedUnconsumedBytes;
    }
    let unconsumedBytes = 0;
    for (let i = this.headIndex; i < this.entries.length; i += 1) {
      const entry = this.entries[i];
      if (entry !== undefined && entry.ptsUs > confirmedPtsUs) {
        unconsumedBytes += entry.frameBytes.byteLength;
      }
    }
    this.cachedConfirmedPtsUs = confirmedPtsUs;
    this.cachedUnconsumedBytes = unconsumedBytes;
    return unconsumedBytes;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  clear(): void {
    this.entries = [];
    this.headIndex = 0;
    this.totalBytes = 0;
    this.oldestMediaPtsUs = null;
    this.latestMediaPtsUs = null;
    this.cachedConfirmedPtsUs = null;
    this.cachedUnconsumedBytes = 0;
    this.videoConfig = null;
    this.audioConfig = null;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4 / #3 (AC-30)
  getStats(): RingBufferStats {
    const entryCount = this.entries.length - this.headIndex;
    const byteRatio = this.maxBytes > 0 ? this.totalBytes / this.maxBytes : 0;
    const durationUs =
      this.oldestMediaPtsUs !== null && this.latestMediaPtsUs !== null
        ? Math.max(0, Number(this.latestMediaPtsUs - this.oldestMediaPtsUs))
        : 0;
    const timeRatio = this.maxSeconds > 0 ? durationUs / (this.maxSeconds * 1_000_000) : 0;

    return {
      entryCount,
      totalBytes: this.totalBytes,
      usageRatio: Math.max(byteRatio, timeRatio),
      latestMediaPtsUs: this.latestMediaPtsUs,
      oldestMediaPtsUs: this.oldestMediaPtsUs,
    };
  }

  private evictIfNeeded(): void {
    let evicted = false;
    while (this.entries.length > this.headIndex) {
      const oldest = this.entries[this.headIndex];
      const latest = this.entries[this.entries.length - 1];
      const overBytes = this.totalBytes > this.maxBytes;
      const overDuration =
        oldest !== undefined &&
        latest !== undefined &&
        latest.ptsUs - oldest.ptsUs > this.maxDurationUs;

      if (!overBytes && !overDuration) {
        break;
      }

      let firstKeyframeIndex = -1;
      let secondKeyframeIndex = -1;
      for (let i = this.headIndex; i < this.entries.length; i += 1) {
        const entry = this.entries[i];
        if (entry === undefined || entry.mediaType !== "video" || !entry.isKeyframe) {
          continue;
        }
        if (firstKeyframeIndex === -1) {
          firstKeyframeIndex = i;
        } else {
          secondKeyframeIndex = i;
          break;
        }
      }

      if (secondKeyframeIndex !== -1) {
        this.dropPrefix(secondKeyframeIndex - this.headIndex);
        evicted = true;
        continue;
      }
      if (firstKeyframeIndex > this.headIndex) {
        this.dropPrefix(firstKeyframeIndex - this.headIndex);
        evicted = true;
        continue;
      }
      if (firstKeyframeIndex === -1) {
        this.dropPrefix(1);
        evicted = true;
        continue;
      }
      // Protect the single latest in-progress GOP from partial eviction.
      break;
    }

    if (evicted) {
      this.recomputePtsBounds();
      this.compactIfNeeded();
    }
  }

  private dropPrefix(count: number): void {
    const end = Math.min(this.entries.length, this.headIndex + count);
    for (let i = this.headIndex; i < end; i += 1) {
      const entry = this.entries[i];
      this.entries[i] = undefined;
      if (entry === undefined) {
        continue;
      }
      this.totalBytes -= entry.frameBytes.byteLength;
      if (this.cachedConfirmedPtsUs !== null && entry.ptsUs > this.cachedConfirmedPtsUs) {
        this.cachedUnconsumedBytes -= entry.frameBytes.byteLength;
      }
    }
    this.headIndex = end;
    if (this.totalBytes < 0) {
      this.totalBytes = 0;
    }
    if (this.cachedUnconsumedBytes < 0) {
      this.cachedUnconsumedBytes = 0;
    }
    if (this.headIndex >= this.entries.length) {
      this.entries = [];
      this.headIndex = 0;
      this.totalBytes = 0;
      this.cachedUnconsumedBytes = 0;
    }
  }

  private recomputePtsBounds(): void {
    let oldest: bigint | null = null;
    let latest: bigint | null = null;
    for (let i = this.headIndex; i < this.entries.length; i += 1) {
      const entry = this.entries[i];
      if (entry === undefined) {
        continue;
      }
      if (oldest === null || entry.ptsUs < oldest) {
        oldest = entry.ptsUs;
      }
      if (latest === null || entry.ptsUs > latest) {
        latest = entry.ptsUs;
      }
    }
    this.oldestMediaPtsUs = oldest;
    this.latestMediaPtsUs = latest;
  }

  private compactIfNeeded(): void {
    if (this.headIndex >= COMPACT_MIN_HEAD_INDEX && this.headIndex * 2 >= this.entries.length) {
      this.entries = this.entries.slice(this.headIndex);
      this.headIndex = 0;
    }
  }
}
