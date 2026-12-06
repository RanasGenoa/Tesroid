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
    while (this.packets.length > 0) {
      const inFlight = this.feedPort.decodeQueueSize();
      const slotFull = inFlight + this.feedPort.renderSlotOccupancy() >= policy.slotFrames;
      const feedBudgetExhausted = policy.mode === "live_bound" && inFlight >= policy.limitFrames;
      if (slotFull || feedBudgetExhausted) {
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
