// Spec: docs/specs/04-client-playback-avsync.md#2.1
import {
  assertNever,
  CATCHUP_FLOW_CONSTANTS,
  calculateClientAccumulateMaxDepthMs,
  selectQueueKind,
} from "@tesroid/shared";
import type { LiveJumpResult } from "./frame-queues.js";
import type { PlaybackRuntimeKernel } from "./playback-kernel.js";
import {
  type CatchupBudget,
  compressedSpanMs,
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
  feed(packet: EncodedVideoPacket): void;
}

// 視聴状態セレクタから呼び出し側が導出する投入方針 VO。集約は StreamingState を読まない（docs/domain/client-media.md §集約）。
export type PreDecodePolicy =
  | { mode: "live_bound"; limitFrames: number }
  | { mode: "accumulate"; maxBytes: number; maxDepthMs: number; slotFrames: number };

// 方針 VO は視聴状態セレクタからのみ導出する（集約は StreamingState を読まない）。intake と同期ステップの
// 両呼び出し側が同一関数を使うことで、遷移直後の古い方針による誤投入を防ぐ。
export function derivePreDecodePolicy(k: PlaybackRuntimeKernel): PreDecodePolicy {
  if (selectQueueKind(k.currentStreamingState()) === "CATCHUP") {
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
  };
}

export class PreDecodePacketQueue {
  private packets: EncodedVideoPacket[] = [];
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
      this.packets.push(packet);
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
        decodeQueueSize: this.feedPort.decodeQueueSize(),
        limitFrames: policy.limitFrames,
        incoming: packet,
      });
      let dropped = 0;
      switch (decision.decision) {
        case "enqueue":
          this.packets.push(packet);
          break;
        case "evict_then_enqueue":
          dropped = this.discardOldestGop();
          this.packets.push(packet);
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

  // 投入は呼び出し側が導出した方針 VO に従う（集約は視聴状態を保持しない）。live_bound は
  // 総投入深度（滞留 + decodeQueueSize）上限まで、accumulate は描画スロットの空きへ順次
  //（連続頭出しで参照連鎖＝GOP 境界整合は保たれる）。
  planFeeds(policy: PreDecodePolicy): void {
    while (this.packets.length > 0) {
      const occupied =
        policy.mode === "live_bound"
          ? this.feedPort.decodeQueueSize()
          : this.feedPort.decodeQueueSize() + this.feedPort.renderSlotOccupancy();
      const capacity = policy.mode === "live_bound" ? policy.limitFrames : policy.slotFrames;
      if (occupied >= capacity) {
        return;
      }
      const head = this.packets[0];
      if (head === undefined) {
        return;
      }
      // 毎フレーム全配列コピー（slice）を避け in-place 先頭除去とする（深い CATCHUP 蓄積での不要アロケーション排除）。
      this.packets.shift();
      this.feedPort.feed(head);
    }
  }

  // CATCHUP/BUFFER_HOLD の予算超過破棄。キーフレーム境界の GOP 単位のみで、未着の間は 0（AC-13）。
  discardOldestGops(budget: CatchupBudget): number {
    const { dropCount } = enforceCatchupBudget(this.packets, budget);
    if (dropCount > 0) {
      this.packets = this.packets.slice(dropCount);
    }
    return dropCount;
  }

  // live-jump は最新キーフレーム以降のみ保持。キーが無ければ全破棄（AC-13）。
  // ジャンプ目標（保持最新キーフレーム PTS）を戻り値へ含め、音声層の同時追従（AC-22）が同一目標へ追従する。
  liveJump(): LiveJumpResult {
    const keepFrom = liveJumpKeepIndex(this.packets);
    if (keepFrom < 0) {
      const dropped = this.packets.length;
      this.packets = [];
      return { dropped, jumpTargetPtsUs: null };
    }
    const jumpTargetPtsUs = this.packets[keepFrom]?.ptsUs ?? null;
    this.packets = this.packets.slice(keepFrom);
    return { dropped: keepFrom, jumpTargetPtsUs };
  }

  // epoch 変更時は全層を閉じる（不変条件 3、AC-02 回帰）。
  reset(): void {
    this.packets = [];
    this.gate = LIVE_GATE_OPEN;
  }

  ptsDepthMs(): number {
    return compressedSpanMs(this.packets);
  }

  backlogSize(): number {
    return this.packets.length;
  }

  private discardOldestGop(): number {
    const boundary = firstKeyBoundaryIndex(this.packets);
    if (boundary <= 0) {
      return 0;
    }
    this.packets = this.packets.slice(boundary);
    return boundary;
  }
}
