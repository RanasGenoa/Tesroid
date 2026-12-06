// 視聴状態 FSM の共通基盤: 定数・正典型・網羅性ガード。遷移とセレクタはこのファイルのみに依存する
// （docs/plans/002 §7H 裁定 P7-1 案 A / docs/architecture.md §3.5）。

export const INTERACTION_TIMEOUT_MS = 4_000 as const;

export type StandbyReason = "UNAUTHENTICATED" | "REAR_STANDBY" | "SLEEP_PAUSED";

export type StreamingState =
  | {
      readonly kind: "STANDBY";
      readonly streamEpoch: number;
      readonly reason: StandbyReason;
    }
  | {
      readonly kind: "INTERACTIVE";
      readonly streamEpoch: number;
      readonly lastInteractionAtMs: number;
    }
  | {
      readonly kind: "LIVE";
      readonly streamEpoch: number;
    }
  | {
      readonly kind: "CATCHUP";
      readonly streamEpoch: number;
      readonly targetBufferMs: number;
      readonly resumePtsUs: number;
    }
  | {
      readonly kind: "BUFFER_HOLD";
      readonly streamEpoch: number;
      readonly holdSinceMs: number;
    };

export type StreamingStateKind = StreamingState["kind"];

export type StreamingEvent =
  | {
      readonly type: "SESSION_ACTIVATED";
      readonly streamEpoch: number;
      readonly resumeCatchup?: {
        readonly targetBufferMs: number;
        readonly resumePtsUs: number;
      };
    }
  | {
      readonly type: "ENTER_STANDBY";
      readonly reason: StandbyReason;
    }
  | {
      readonly type: "USER_INTERACTION";
      readonly atMs: number;
      readonly newStreamEpoch: number;
    }
  | {
      readonly type: "INTERACTION_TIMEOUT";
    }
  | {
      readonly type: "CATCHUP_DRAINED";
    }
  | {
      readonly type: "SOCKET_CONGESTED";
      readonly targetBufferMs: number;
      readonly resumePtsUs: number | null;
    }
  | {
      readonly type: "STREAM_LAG_DETECTED";
      readonly targetBufferMs: number;
      readonly resumePtsUs: number | null;
    }
  | {
      readonly type: "HOLD_THRESHOLD_REACHED";
      readonly atMs: number;
    }
  | {
      readonly type: "HOLD_DRAINED";
      readonly newStreamEpoch: number;
    }
  | {
      readonly type: "STREAM_RESET";
      readonly newStreamEpoch: number;
    }
  | {
      readonly type: "POWER_SLEEP";
    }
  | { readonly type: "TRANSPORT_RECONNECTED" };

export type StreamingEffect =
  | { readonly type: "FLUSH_CATCHUP_QUEUE" }
  | { readonly type: "ADVANCE_EPOCH_AND_RESET"; readonly streamEpoch: number }
  | { readonly type: "ARM_INTERACTION_TIMER"; readonly delayMs: typeof INTERACTION_TIMEOUT_MS }
  | { readonly type: "CANCEL_INTERACTION_TIMER" }
  | { readonly type: "REQUEST_POWER_HOLD" }
  | { readonly type: "REQUEST_POWER_RESUME" }
  | { readonly type: "ENTER_LIVE_HYSTERESIS" }
  | { readonly type: "START_CATCHUP_PACER" }
  | { readonly type: "BROADCAST_STATE" }
  | { readonly type: "RESET_PLAYBACK_PIPELINE" };

export interface StreamingTransition {
  readonly nextState: StreamingState;
  readonly effects: readonly StreamingEffect[];
}

export type QueueKind = "NONE" | "LIVE" | "CATCHUP";

// クライアントバッファ方針（デコード前投入・ライブエッジ再アンカー・音声バックログの単一正典。仕様 04 §2.1）。
export type ClientBufferingMode = "NONE" | "LOW_LATENCY" | "LOSSLESS";

export interface ClientBufferingContext {
  readonly hasPrimaryAuthority: boolean;
  readonly targetBufferMs: number;
}

export type HudModeBadge = "STANDBY" | "HOLD" | "DIRECT_LIVE" | "WAIT" | "BUF" | "LIVE";

export interface HudProjectionInput {
  readonly localBufferedMs: number;
  readonly serverBufferedMs: number;
  readonly isWaitingForKeyframe: boolean;
}

// Spec: docs/architecture.md#3.5
export function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${JSON.stringify(value)}`);
}
