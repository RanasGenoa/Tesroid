import {
  assertNever,
  type ClientBufferingContext,
  type ClientBufferingMode,
  type HudModeBadge,
  type HudProjectionInput,
  type QueueKind,
  type StreamingState,
} from "./streaming-fsm-types.js";

const HUD_LOCAL_BUF_THRESHOLD_MS = 800;
const HUD_SERVER_BUF_THRESHOLD_MS = 600;

// Spec: docs/specs/04-client-playback-avsync.md#2.3
export function selectQueueKind(state: StreamingState): QueueKind {
  switch (state.kind) {
    case "STANDBY":
      return "NONE";
    case "INTERACTIVE":
    case "LIVE":
      return "LIVE";
    case "CATCHUP":
    case "BUFFER_HOLD":
      return "CATCHUP";
    default:
      return assertNever(state);
  }
}

// Spec: docs/specs/03-streaming-transport.md#2.2
export function isInputAllowed(state: StreamingState): boolean {
  switch (state.kind) {
    case "STANDBY":
      return false;
    case "INTERACTIVE":
    case "LIVE":
    case "CATCHUP":
    case "BUFFER_HOLD":
      return true;
    default:
      return assertNever(state);
  }
}

// Spec: docs/specs/03-streaming-transport.md#2.2
export function shouldSuppressMediaSend(state: StreamingState): boolean {
  switch (state.kind) {
    case "STANDBY":
      return true;
    case "INTERACTIVE":
    case "LIVE":
    case "CATCHUP":
    case "BUFFER_HOLD":
      return false;
    default:
      return assertNever(state);
  }
}

// Spec: docs/specs/03-streaming-transport.md#2.4
export function shouldPauseGeneration(state: StreamingState): boolean {
  switch (state.kind) {
    case "STANDBY":
    case "BUFFER_HOLD":
      return true;
    case "INTERACTIVE":
    case "LIVE":
    case "CATCHUP":
      return false;
    default:
      return assertNever(state);
  }
}

// Spec: docs/specs/04-client-playback-avsync.md#2.1
// デコード前投入・ライブエッジ再アンカー・音声バックログの 3 射影の単一正典。
// LOSSLESS = タイムシフト無欠落保持（LIVE プライマリかつ targetBufferMs > 0、および CATCHUP / BUFFER_HOLD）。
export function selectClientBufferingMode(
  state: StreamingState,
  ctx: ClientBufferingContext,
): ClientBufferingMode {
  switch (state.kind) {
    case "STANDBY":
      return "NONE";
    case "INTERACTIVE":
      return "LOW_LATENCY";
    case "LIVE":
      return ctx.hasPrimaryAuthority && ctx.targetBufferMs > 0 ? "LOSSLESS" : "LOW_LATENCY";
    case "CATCHUP":
    case "BUFFER_HOLD":
      return "LOSSLESS";
    default:
      return assertNever(state);
  }
}

// Spec: docs/specs/07-ui-hud-settings.md#2.1
export function selectHudModeBadge(state: StreamingState, input: HudProjectionInput): HudModeBadge {
  switch (state.kind) {
    case "STANDBY":
      return "STANDBY";
    case "BUFFER_HOLD":
      return "HOLD";
    case "INTERACTIVE":
      return "DIRECT_LIVE";
    case "LIVE":
    case "CATCHUP":
      if (input.isWaitingForKeyframe) {
        return "WAIT";
      }
      if (
        input.localBufferedMs >= HUD_LOCAL_BUF_THRESHOLD_MS ||
        input.serverBufferedMs >= HUD_SERVER_BUF_THRESHOLD_MS
      ) {
        return "BUF";
      }
      return "LIVE";
    default:
      return assertNever(state);
  }
}
