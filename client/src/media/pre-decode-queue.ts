// Spec: docs/specs/04-client-playback-avsync.md#2.1
import { assertNever } from "@tesroid/shared";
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

// デコード投入層への狭い出力 Port。集約は圧縮 payload のみを扱い、復号オブジェクトは保持しない（不変条件 1）。
export interface PreDecodeFeedPort {
  decodeQueueSize(): number;
  feed(packet: EncodedVideoPacket): void;
}

// live_bound = LIVE/INTERACTIVE の総投入深度上限政策。passthrough = CATCHUP/BUFFER_HOLD の現状直投入（Plan 003 P3 で投入計画へ置換）。
export type PreDecodeMode = "live_bound" | "passthrough";

export class PreDecodePacketQueue {
  private packets: EncodedVideoPacket[] = [];
  private gate: LiveGateState = LIVE_GATE_OPEN;

  constructor(private readonly feedPort: PreDecodeFeedPort) {}

  enqueue(
    packet: EncodedVideoPacket,
    mode: PreDecodeMode,
    limitFrames: number,
  ): { dropped: number } {
    if (mode === "passthrough") {
      // 飽和で閉じた受理ゲートはモード横断で維持する。参照を欠く GOP のデルタを passthrough で
      // 直投入するとデコード破綻するため、キーフレーム到達まで両モード共通で遮断する（AC-21）。
      if (!this.gate.accepting) {
        if (!packet.isKeyframe) {
          return { dropped: 1 };
        }
        this.gate = LIVE_GATE_OPEN;
      }
      this.feedPort.feed(packet);
      return { dropped: 0 };
    }

    const decision = decideLiveIntake({
      gate: this.gate,
      backlog: this.packets,
      decodeQueueSize: this.feedPort.decodeQueueSize(),
      limitFrames,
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
    this.planFeeds(limitFrames);
    return { dropped };
  }

  // 投入は総投入深度（滞留 + decodeQueueSize）が上限に達するまで。デコーダ排水で空きが生じた分だけ滞留を送出する。
  planFeeds(limitFrames: number): void {
    while (this.packets.length > 0 && this.feedPort.decodeQueueSize() < limitFrames) {
      const head = this.packets[0];
      if (head === undefined) {
        return;
      }
      this.packets = this.packets.slice(1);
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
  liveJump(): number {
    const keepFrom = liveJumpKeepIndex(this.packets);
    if (keepFrom < 0) {
      const dropped = this.packets.length;
      this.packets = [];
      return dropped;
    }
    this.packets = this.packets.slice(keepFrom);
    return keepFrom;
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
