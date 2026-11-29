// streaming-controller スライス間共有の狭い内部契約（docs/domain/streaming.md §7 裁定 5〜7）。
// スライス間の直参照は禁止で、共有可変状態（クライアント滞留スナップショット・
// 最終操作時刻・LIVE ヒステリシス）は facade が配線する ControllerCore の単一 accessor /
// 単一イベント経路経由でのみ読み書きする。
import {
  assertNever,
  type PrimaryPlaybackMode,
  type StreamingEvent,
  type StreamingState,
} from "@tesroid/shared";
import type { SessionConnectionId } from "../session/ports.js";
import type { SocketLiveHysteresis } from "./live-hysteresis.js";

export interface ClientBufferSnapshot {
  readonly streamEpoch: number;
  readonly videoBufferedMs: number;
  readonly audioBufferedMs: number;
}

// 集約ルート（StreamingController facade）が実装し、スライスへ渡す唯一の中介契約。
export interface ControllerCore {
  isDisposed(): boolean;
  state(): StreamingState;
  commit(event: StreamingEvent): void;
  dispatchAsyncLifecycle(task: () => Promise<void>): void;
  clientBufferSnapshot(streamEpoch: number): ClientBufferSnapshot | null;
  lastInteractionAtMs(): number | null;
  evaluateOccupancy(): void;
  hysteresisFor(sessionId: SessionConnectionId): SocketLiveHysteresis;
}

export function toPrimaryPlaybackMode(state: StreamingState): PrimaryPlaybackMode | null {
  switch (state.kind) {
    case "STANDBY":
      return null;
    case "INTERACTIVE":
    case "LIVE":
    case "CATCHUP":
    case "BUFFER_HOLD":
      return state.kind;
    default:
      return assertNever(state);
  }
}
