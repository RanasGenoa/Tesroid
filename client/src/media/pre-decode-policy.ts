// Spec: docs/specs/04-client-playback-avsync.md#2.1
export interface EncodedVideoPacket {
  readonly streamEpoch: number;
  readonly ptsUs: number;
  readonly isKeyframe: boolean;
  readonly payload: Uint8Array;
  readonly byteLength: number;
}

export interface CatchupBudget {
  readonly maxBytes: number;
  readonly maxDepthMs: number;
}

// 飽和時の受理ゲート。閉鎖後はキーフレーム到達 + 空きが生じるまで全パケットを破棄する（H.264 参照整合性の担保）。
export interface LiveGateState {
  readonly accepting: boolean;
}

export const LIVE_GATE_OPEN: LiveGateState = { accepting: true };

export type LiveIntakeDecision = "enqueue" | "evict_then_enqueue" | "drop";

export function compressedSpanMs(
  packets: readonly (EncodedVideoPacket | undefined)[],
  startIndex = 0,
): number {
  if (packets.length - startIndex < 2) {
    return 0;
  }
  const first = packets[startIndex];
  const last = packets[packets.length - 1];
  if (first === undefined || last === undefined) {
    return 0;
  }
  return Math.max(0, (last.ptsUs - first.ptsUs) / 1000);
}

export function compressedByteLength(packets: readonly EncodedVideoPacket[]): number {
  let total = 0;
  for (const packet of packets) {
    total += packet.byteLength;
  }
  return total;
}

// 先頭からの破棄単位が GOP として完結する相対添字（自己を除く最初の key）。未着なら -1。
export function firstKeyBoundaryIndex(
  packets: readonly (EncodedVideoPacket | undefined)[],
  startIndex = 0,
): number {
  for (let i = startIndex + 1; i < packets.length; i += 1) {
    if (packets[i]?.isKeyframe) {
      return i - startIndex;
    }
  }
  return -1;
}

// 破棄は必ずキーフレーム境界の GOP 単位のみ。キーフレーム未着の超過は到達まで待機する（仕様 04 AC-13）。
// startIndex と既知の合計バイト数を渡すことで、定常時（予算内）の判定を O(1)・ゼロコピーで行う。
export function enforceCatchupBudget(
  packets: readonly (EncodedVideoPacket | undefined)[],
  budget: CatchupBudget,
  startIndex = 0,
  knownTotalBytes?: number,
): { dropCount: number } {
  const len = packets.length;
  if (startIndex >= len) {
    return { dropCount: 0 };
  }

  let remainingBytes = knownTotalBytes;
  if (remainingBytes === undefined) {
    remainingBytes = 0;
    for (let i = startIndex; i < len; i += 1) {
      remainingBytes += packets[i]?.byteLength ?? 0;
    }
  }

  const last = packets[len - 1];
  let cursor = startIndex;
  while (cursor < len) {
    const first = packets[cursor];
    const overBytes = remainingBytes > budget.maxBytes;
    const overDepth =
      first !== undefined &&
      last !== undefined &&
      len - cursor >= 2 &&
      Math.max(0, (last.ptsUs - first.ptsUs) / 1000) > budget.maxDepthMs;
    if (!overBytes && !overDepth) {
      break;
    }

    let nextKey = -1;
    for (let i = cursor + 1; i < len; i += 1) {
      if (packets[i]?.isKeyframe) {
        nextKey = i;
        break;
      }
    }
    if (nextKey < 0) {
      break;
    }

    for (let i = cursor; i < nextKey; i += 1) {
      remainingBytes -= packets[i]?.byteLength ?? 0;
    }
    cursor = nextKey;
  }
  return { dropCount: cursor - startIndex };
}

// live-jump flush の切点（startIndex からの相対オフセット）。キーが存在しない蓄積は全破棄（-1）。
export function liveJumpKeepIndex(
  packets: readonly (EncodedVideoPacket | undefined)[],
  startIndex = 0,
): number {
  for (let i = packets.length - 1; i >= startIndex; i -= 1) {
    if (packets[i]?.isKeyframe) {
      return i - startIndex;
    }
  }
  return -1;
}

export function decideLiveIntake(input: {
  gate: LiveGateState;
  backlog: readonly (EncodedVideoPacket | undefined)[];
  backlogStartIndex?: number;
  decodeQueueSize: number;
  limitFrames: number;
  incoming: Pick<EncodedVideoPacket, "ptsUs" | "isKeyframe">;
}): { decision: LiveIntakeDecision; nextGate: LiveGateState } {
  const startIndex = input.backlogStartIndex ?? 0;
  const depth = input.backlog.length - startIndex + input.decodeQueueSize;
  if (input.gate.accepting) {
    if (depth < input.limitFrames) {
      return { decision: "enqueue", nextGate: input.gate };
    }
    // 未投入の完全 GOP を捨てることで総投入深度上限と GOP 構造を両立させる（仕様 04 AC-21）。
    if (firstKeyBoundaryIndex(input.backlog, startIndex) > 0) {
      return { decision: "evict_then_enqueue", nextGate: input.gate };
    }
    return { decision: "drop", nextGate: { accepting: false } };
  }
  if (input.incoming.isKeyframe && depth < input.limitFrames) {
    return { decision: "enqueue", nextGate: { accepting: true } };
  }
  return { decision: "drop", nextGate: input.gate };
}
