import {
  CATCHUP_FLOW_CONSTANTS,
  type CatchupFlowProfile,
  calculateCatchupBacklogTrimCount,
  calculateCatchupFlowProfile,
  calculateCatchupMaxBacklogMs,
} from "@tesroid/shared";
import type { Clock, TimerHandle } from "../../infra/index.js";
import type { BufferedMediaEntry } from "./ports.js";

const MAX_BURST_FRAMES_PER_TICK = 16;
const COMPACT_MIN_HEAD_INDEX = 256;

export interface CatchupDrainSample {
  readonly renderedPtsUs: number;
  readonly nowMs: number;
}

export interface CatchupPacerDeps {
  readonly clock: Clock;
}

// Spec: docs/specs/03-streaming-transport.md#2.4 / #3 (AC-30)
// headIndex による O(1) デキューと上限超過時のみの trim 評価で配列シフト負荷を排除する。
export class CatchupPacer {
  private readonly clock: Clock;
  private queue: (BufferedMediaEntry | undefined)[] = [];
  private headIndex = 0;
  private active = false;
  private targetBufferMs = 0;
  private drainRate = 1;
  private consecutiveStalls = 0;
  private lastSample: CatchupDrainSample | null = null;
  // head 間引きで先頭 PTS が確認済み PTS より前方へ移動した際の実効基準点（仕様 03 §2.4 再開アンカー）。
  private flowAnchorPtsUs: bigint | null = null;
  private pumpTimer: TimerHandle | null = null;
  private onEmit: ((entry: BufferedMediaEntry) => boolean) | null = null;
  private onDrained: (() => void) | null = null;

  // Spec: docs/specs/03-streaming-transport.md#2.4
  constructor(deps: CatchupPacerDeps) {
    this.clock = deps.clock;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  start(
    initialEntries: readonly BufferedMediaEntry[],
    targetBufferMs: number,
    onEmit: (entry: BufferedMediaEntry) => boolean,
    onDrained: () => void,
  ): void {
    this.flush();
    this.targetBufferMs = Math.max(0, Math.round(targetBufferMs));
    this.onEmit = onEmit;
    this.onDrained = onDrained;
    this.active = true;
    for (const entry of initialEntries) {
      this.queue.push(entry);
    }
    this.trimExcessBacklog();

    if (this.getQueueSize() === 0) {
      this.settleQueueEmpty();
      return;
    }
    // 間引き後の先頭 PTS を再開アンカーの初期値とする（keyframeLookback 前方選択でもデッドロックしない）。
    this.flowAnchorPtsUs = this.peekHead()?.ptsUs ?? null;
    this.pump();
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  enqueue(entry: BufferedMediaEntry): void {
    if (!this.active) {
      return;
    }
    this.queue.push(entry);
    this.trimExcessBacklog();
    if (this.pumpTimer === null) {
      this.schedulePump();
    }
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  recordProgress(sample: CatchupDrainSample): void {
    if (!Number.isFinite(sample.renderedPtsUs) || !Number.isFinite(sample.nowMs)) {
      return;
    }
    if (this.lastSample === null) {
      this.lastSample = sample;
      return;
    }

    const elapsedMs = sample.nowMs - this.lastSample.nowMs;
    if (elapsedMs < CATCHUP_FLOW_CONSTANTS.progressWindowMinMs) {
      return;
    }
    if (elapsedMs > CATCHUP_FLOW_CONSTANTS.progressWindowMaxMs) {
      this.lastSample = sample;
      return;
    }

    const ptsDeltaMs = (sample.renderedPtsUs - this.lastSample.renderedPtsUs) / 1_000;
    const rawRate = Math.min(
      CATCHUP_FLOW_CONSTANTS.maxDrainRate,
      Math.max(0, ptsDeltaMs / elapsedMs),
    );
    const alpha = CATCHUP_FLOW_CONSTANTS.ewmaAlpha;
    this.drainRate = (1 - alpha) * this.drainRate + alpha * rawRate;
    this.lastSample = sample;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  recordSocketStall(): void {
    this.consecutiveStalls += 1;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  getFlowProfile(): CatchupFlowProfile {
    return calculateCatchupFlowProfile(this.targetBufferMs, this.drainRate, this.consecutiveStalls);
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  flush(): void {
    this.clearPumpTimer();
    this.queue = [];
    this.headIndex = 0;
    this.active = false;
    this.drainRate = 1;
    this.consecutiveStalls = 0;
    this.lastSample = null;
    this.flowAnchorPtsUs = null;
    this.onEmit = null;
    this.onDrained = null;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  getFlowAnchorPtsUs(): bigint | null {
    return this.flowAnchorPtsUs;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  isDrained(): boolean {
    return this.getQueueSize() === 0;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  getQueueSize(): number {
    return this.queue.length - this.headIndex;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  getDrainRate(): number {
    return this.drainRate;
  }

  private peekHead(): BufferedMediaEntry | undefined {
    return this.headIndex < this.queue.length ? this.queue[this.headIndex] : undefined;
  }

  private advanceHead(count: number): void {
    const end = Math.min(this.queue.length, this.headIndex + count);
    for (let i = this.headIndex; i < end; i += 1) {
      this.queue[i] = undefined;
    }
    this.headIndex = end;
    if (this.headIndex >= this.queue.length) {
      this.queue = [];
      this.headIndex = 0;
      return;
    }
    if (this.headIndex >= COMPACT_MIN_HEAD_INDEX && this.headIndex * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.headIndex);
      this.headIndex = 0;
    }
  }

  private pump(): void {
    this.clearPumpTimer();
    if (!this.active || this.onEmit === null) {
      return;
    }
    if (this.getQueueSize() === 0) {
      this.settleQueueEmpty();
      return;
    }

    for (let sent = 0; sent < MAX_BURST_FRAMES_PER_TICK && this.getQueueSize() > 0; sent += 1) {
      const head = this.peekHead();
      if (head === undefined) {
        break;
      }
      const emitted = this.onEmit(head);
      if (!emitted) {
        break;
      }
      this.advanceHead(1);
      this.consecutiveStalls = 0;
    }

    if (!this.active) {
      return;
    }
    if (this.getQueueSize() === 0) {
      this.settleQueueEmpty();
      return;
    }
    this.schedulePump();
  }

  private schedulePump(): void {
    if (!this.active || this.pumpTimer !== null) {
      return;
    }
    const intervalMs = this.getFlowProfile().burstIntervalMs;
    this.pumpTimer = this.clock.setTimeout(() => {
      this.pumpTimer = null;
      this.pump();
    }, intervalMs);
  }

  private finishDrain(): void {
    const drained = this.onDrained;
    this.clearPumpTimer();
    this.active = false;
    this.onEmit = null;
    this.onDrained = null;
    drained?.();
  }

  // targetBufferMs > 0 では初期送出完了後も武装状態（armed-idle）を維持する: ポンプタイマーのみ停止し、
  // コールバックとフローゲートを保持して後続 enqueue でポンプを再開し 1.0x 継続供給する（Spec 03 §2.4 / AC-23）。
  // CATCHUP_DRAINED は targetBufferMs === 0 でのみ発火する（ゼロバッファ設定の低遅延意味論、AC-24）。
  private settleQueueEmpty(): void {
    if (this.targetBufferMs > 0) {
      this.clearPumpTimer();
      return;
    }
    this.finishDrain();
  }

  private clearPumpTimer(): void {
    if (this.pumpTimer !== null) {
      this.clock.clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
  }

  private trimExcessBacklog(): void {
    const activeLen = this.getQueueSize();
    if (activeLen === 0) {
      return;
    }
    const oldest = this.queue[this.headIndex];
    const latest = this.queue[this.queue.length - 1];
    const maxDurationUs = BigInt(calculateCatchupMaxBacklogMs(this.targetBufferMs)) * 1_000n;
    const overFrameCap = activeLen > CATCHUP_FLOW_CONSTANTS.maxQueueFrames;
    const overDuration =
      oldest !== undefined && latest !== undefined && latest.ptsUs - oldest.ptsUs > maxDurationUs;
    if (!overFrameCap && !overDuration) {
      return;
    }

    const activeView = (
      this.headIndex === 0 ? this.queue : this.queue.slice(this.headIndex)
    ) as readonly BufferedMediaEntry[];
    const dropCount = calculateCatchupBacklogTrimCount(activeView, this.targetBufferMs);
    if (dropCount === 0) {
      return;
    }
    this.advanceHead(dropCount);
    // 追加間引きでは再開アンカーを新先頭へ前進させ、PTS ジャンプ直後の進捗レート誤跳ねを防ぐ。
    if (this.flowAnchorPtsUs !== null) {
      this.flowAnchorPtsUs = this.peekHead()?.ptsUs ?? null;
    }
    this.lastSample = null;
  }
}
