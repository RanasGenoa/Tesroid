// Spec: docs/specs/04-client-playback-avsync.md#2.1
import {
  assertNever,
  CATCHUP_FLOW_CONSTANTS,
  calculateClientAccumulateMaxDepthMs,
  LIVE_FLOW_CONSTANTS,
  selectClientBufferingMode,
} from "@tesroid/shared";
import type { LiveJumpResult } from "./frame-queues.js";
import type { PlaybackRuntimeKernel } from "./playback-kernel.js";
import {
  type CatchupBudget,
  decideLiveIntake,
  type EncodedVideoPacket,
  enforceCatchupBudget,
  firstKeyBoundaryIndex,
  LIVE_GATE_OPEN,
  type LiveGateState,
  liveJumpKeepIndex,
} from "./pre-decode-policy.js";

// デコード投入層・描画スロット層への狭い観測 Port。集約は圧縮 payload のみを扱い、復号オブジェクトは保持しない（不変条件 1）。
export interface PreDecodeFeedPort {
  decodeQueueSize(): number;
  renderSlotOccupancy(): number;
  // デコーダが投入可能か（configure 保留・エラー回復中は false）。planFeeds は保持で応える（Spec 04 AC-33）。
  decoderReady(): boolean;
  feed(packet: EncodedVideoPacket): void;
}

// 視聴状態セレクタから呼び出し側が導出する投入方針 VO。集約は StreamingState を読まない（docs/domain/client-media.md §集約）。
export type PreDecodePolicy =
  | { mode: "live_bound"; limitFrames: number; slotFrames: number }
  | { mode: "accumulate"; maxBytes: number; maxDepthMs: number; slotFrames: number };

// 方針 VO はクライアントバッファ方針セレクタ（単一正典）からのみ導出する（集約は StreamingState を読まない）。
// intake と同期ステップの両呼び出し側が同一関数を使うことで、遷移直後の古い方針による誤投入を防ぐ。
// LOSSLESS（CATCHUP / BUFFER_HOLD、および targetBufferMs > 0 のプライマリ LIVE）は accumulate で
// 破棄窓まで無欠落保持し、バースト流入時の一時的な深度差で GOP を破棄しない（Spec 04 AC-38）。
export function derivePreDecodePolicy(k: PlaybackRuntimeKernel): PreDecodePolicy {
  if (
    selectClientBufferingMode(k.currentStreamingState(), {
      hasPrimaryAuthority: k.hasPrimaryAuthority(),
      targetBufferMs: k.targetBufferMs(),
    }) === "LOSSLESS"
  ) {
    return {
      mode: "accumulate",
      maxBytes: CATCHUP_FLOW_CONSTANTS.ringBufferMaxBytes,
      // 破棄窓は供給窓（実効ウィンドウ ≤ targetBufferMs）より厳密に大きく保つ（不変条件 11）。
      maxDepthMs: calculateClientAccumulateMaxDepthMs(k.targetBufferMs()),
      slotFrames: CATCHUP_FLOW_CONSTANTS.renderSlotMaxFrames,
    };
  }
  return {
    mode: "live_bound",
    limitFrames: k.videoDecoder().getMaxQueueLimit(k.targetFps()),
    slotFrames: LIVE_FLOW_CONSTANTS.renderSlotMaxFrames,
  };
}

const COMPACT_MIN_HEAD_INDEX = 256;

export class PreDecodePacketQueue {
  private packets: (EncodedVideoPacket | undefined)[] = [];
  private headIndex = 0;
  private totalBytes = 0;
  private gate: LiveGateState = LIVE_GATE_OPEN;

  constructor(private readonly feedPort: PreDecodeFeedPort) {}

  enqueue(packet: EncodedVideoPacket, policy: PreDecodePolicy): { dropped: number } {
    // 飽和で閉じた受理ゲートはモード横断で維持する。参照を欠く GOP のデルタを投入すると
    // デコード破綻するため、キーフレーム到達まで全モード共通で遮断する（AC-21）。
    if (!this.gate.accepting) {
      if (!packet.isKeyframe) {
        return { dropped: 1 };
      }
      this.gate = LIVE_GATE_OPEN;
    }

    if (policy.mode === "accumulate") {
      this.pushPacket(packet);
      const dropped = this.discardOldestGops({
        maxBytes: policy.maxBytes,
        maxDepthMs: policy.maxDepthMs,
      });
      this.planFeeds(policy);
      return { dropped };
    }

    if (policy.mode === "live_bound") {
      const decision = decideLiveIntake({
        gate: this.gate,
        backlog: this.packets,
        backlogStartIndex: this.headIndex,
        decodeQueueSize: this.feedPort.decodeQueueSize(),
        limitFrames: policy.limitFrames,
        incoming: packet,
      });
      let dropped = 0;
      switch (decision.decision) {
        case "enqueue":
          this.pushPacket(packet);
          break;
        case "evict_then_enqueue":
          dropped = this.discardOldestGop();
          this.pushPacket(packet);
          break;
        case "drop":
          this.gate = decision.nextGate;
          return { dropped: 1 };
        default:
          return assertNever(decision.decision);
      }
      this.gate = decision.nextGate;
      this.planFeeds(policy);
      return { dropped };
    }

    return assertNever(policy);
  }

  // 投入は呼び出し側が導出した方針 VO に従う（集約は視聴状態を保持しない）。
  // live_bound: レンダーパイプライン総深度（in-flight + 描画スロット）は、スロット満杯
  // （デコーダ未排出出力を含む）の間は投入を停止する。前方ドリフト滞留はデコード前圧縮層
  // に残り、描画待機中の先頭フレームが push 超過 eviction で破棄されない（仕様 04 §2.1 / AC-29）。
  // 総投入深度上限（滞留 + decodeQueueSize、AC-21）は受理層の decideLiveIntake が別途判定する。
  // accumulate: 描画スロットの空きへ順次投入（連続頭出しで参照連鎖＝GOP 境界整合は保たれる）。
  planFeeds(policy: PreDecodePolicy): void {
    // デコーダ未構成（configure 進行中・エラー回復窓）では dequeue+feed が decode() の無言
    // ガードでキーフレーム喪失 → デルタ DataError 連鎖になるため保持する（仕様 04 AC-33）。
    // 再計画は後続パケット到着時の enqueue が駆動する（LIVE / CATCHUP いずれも連続流入）。
    if (!this.feedPort.decoderReady()) {
      return;
    }
    while (this.headIndex < this.packets.length) {
      const inFlight = this.feedPort.decodeQueueSize();
      const slotFull = inFlight + this.feedPort.renderSlotOccupancy() >= policy.slotFrames;
      const feedBudgetExhausted = policy.mode === "live_bound" && inFlight >= policy.limitFrames;
      if (slotFull || feedBudgetExhausted) {
        return;
      }
      const head = this.packets[this.headIndex];
      if (head === undefined) {
        return;
      }
      // headIndex 前進による O(1) デキューとスロット解放で、深い CATCHUP 蓄積での配列シフト・参照残留を排除する。
      this.advanceHead(1);
      this.feedPort.feed(head);
    }
  }

  // CATCHUP/BUFFER_HOLD の予算超過破棄。キーフレーム境界の GOP 単位のみで、未着の間は 0（AC-13）。
  discardOldestGops(budget: CatchupBudget): number {
    const { dropCount } = enforceCatchupBudget(
      this.packets,
      budget,
      this.headIndex,
      this.totalBytes,
    );
    if (dropCount > 0) {
      this.advanceHead(dropCount);
    }
    return dropCount;
  }

  // live-jump は最新キーフレーム以降のみ保持。キーが無ければ全破棄（AC-13）。
  // ジャンプ目標（保持最新キーフレーム PTS）を戻り値へ含め、音声層の同時追従（AC-22）が同一目標へ追従する。
  liveJump(): LiveJumpResult {
    const keepFrom = liveJumpKeepIndex(this.packets, this.headIndex);
    if (keepFrom < 0) {
      const dropped = this.backlogSize();
      this.packets = [];
      this.headIndex = 0;
      this.totalBytes = 0;
      return { dropped, jumpTargetPtsUs: null };
    }
    const dropped = keepFrom - this.headIndex;
    const jumpTargetPtsUs = this.packets[keepFrom]?.ptsUs ?? null;
    if (dropped > 0) {
      this.advanceHead(dropped);
    }
    return { dropped, jumpTargetPtsUs };
  }

  // epoch 変更時は全層を閉じる（不変条件 3、AC-02 回帰）。
  reset(): void {
    this.packets = [];
    this.headIndex = 0;
    this.totalBytes = 0;
    this.gate = LIVE_GATE_OPEN;
  }

  ptsDepthMs(): number {
    const activeCount = this.packets.length - this.headIndex;
    if (activeCount < 2) {
      return 0;
    }
    const first = this.packets[this.headIndex];
    const last = this.packets[this.packets.length - 1];
    if (first === undefined || last === undefined) {
      return 0;
    }
    return Math.max(0, (last.ptsUs - first.ptsUs) / 1000);
  }

  backlogSize(): number {
    return this.packets.length - this.headIndex;
  }

  private pushPacket(packet: EncodedVideoPacket): void {
    this.packets.push(packet);
    this.totalBytes += packet.byteLength;
  }

  private advanceHead(count: number): void {
    const end = Math.min(this.packets.length, this.headIndex + count);
    for (let i = this.headIndex; i < end; i += 1) {
      const packet = this.packets[i];
      this.packets[i] = undefined;
      if (packet !== undefined) {
        this.totalBytes -= packet.byteLength;
      }
    }
    this.headIndex = end;
    if (this.totalBytes < 0) {
      this.totalBytes = 0;
    }
    if (this.headIndex >= this.packets.length) {
      this.packets = [];
      this.headIndex = 0;
      this.totalBytes = 0;
      return;
    }
    if (this.headIndex >= COMPACT_MIN_HEAD_INDEX && this.headIndex * 2 >= this.packets.length) {
      this.packets = this.packets.slice(this.headIndex);
      this.headIndex = 0;
    }
  }

  private discardOldestGop(): number {
    const boundary = firstKeyBoundaryIndex(this.packets, this.headIndex);
    if (boundary <= 0) {
      return 0;
    }
    this.advanceHead(boundary);
    return boundary;
  }
}
