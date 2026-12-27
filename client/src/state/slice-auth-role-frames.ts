import { isPrimaryAuthorityRole } from "./app-state.js";
import type {
  AuthSessionContext,
  PrimarySessionStatusFrame,
  SessionRoleChangedFrame,
} from "./store-kernel.js";

// Spec: docs/specs/02-session-multidisplay.md#2.2
export function applySessionRoleChanged(
  ctx: AuthSessionContext,
  message: SessionRoleChangedFrame,
): void {
  const prevRole = ctx.getState().role;
  ctx.dispatch({ type: "SET_ROLE", role: message.role });
  const stored = ctx.deps.sessionStorage.load();
  if (stored !== null) {
    ctx.deps.sessionStorage.save({ token: stored.token, role: message.role });
  }
  const primaryAuthority = isPrimaryAuthorityRole(message.role);
  ctx.deps.playback.setPrimaryAuthority(primaryAuthority);
  ctx.deps.playback.setAudioEnabled(primaryAuthority);
  // サーバー再起動を跨いだ未リロードタブの再認証で旧大きい epoch に閉じないよう、認証確立時はサーバー正典へ再同期する（仕様 04 AC-41）。
  ctx.deps.playback.rebaselineEpoch(message.streamEpoch);
  ctx.deps.playback.resetForNewEpoch(message.streamEpoch);
  if (message.role === "ACTING_PRIMARY" && prevRole !== "ACTING_PRIMARY") {
    ctx.dispatch({ type: "SET_AUDIO_UNLOCK_NEEDED", needed: true });
  } else if (!primaryAuthority) {
    ctx.dispatch({ type: "SET_AUDIO_UNLOCK_NEEDED", needed: false });
  }
  if (message.role === "SECONDARY_STANDBY") {
    ctx.deps.telemetry?.resetPlaybackStall?.();
    ctx.deps.playback.dispatchStreamingEvent({
      type: "ENTER_STANDBY",
      reason: "REAR_STANDBY",
    });
  } else {
    ctx.deps.playback.dispatchStreamingEvent({
      type: "SESSION_ACTIVATED",
      streamEpoch: message.streamEpoch,
    });
  }
  ctx.syncPlaybackStateFromController();
  if (primaryAuthority) {
    ctx.deps.onPrimaryAuthorityActivated?.();
  }
}

// Spec: docs/specs/02-session-multidisplay.md#2.3
export function applyPrimarySessionStatus(
  ctx: AuthSessionContext,
  message: PrimarySessionStatusFrame,
): void {
  if (message.active) {
    if (ctx.getState().role === "SECONDARY_STANDBY") {
      ctx.dispatch({ type: "SET_ROLE", role: "SECONDARY_STREAMING" });
      const stored = ctx.deps.sessionStorage.load();
      if (stored !== null) {
        ctx.deps.sessionStorage.save({ token: stored.token, role: "SECONDARY_STREAMING" });
      }
    }
    if (!isPrimaryAuthorityRole(ctx.getState().role)) {
      ctx.deps.playback.dispatchStreamingEvent({
        type: "SESSION_ACTIVATED",
        streamEpoch: message.streamEpoch,
      });
      ctx.syncPlaybackStateFromController();
    }
    return;
  }

  if (ctx.getState().role === "SECONDARY_STREAMING") {
    ctx.dispatch({ type: "SET_ROLE", role: "SECONDARY_STANDBY" });
    const stored = ctx.deps.sessionStorage.load();
    if (stored !== null) {
      ctx.deps.sessionStorage.save({ token: stored.token, role: "SECONDARY_STANDBY" });
    }
    ctx.deps.telemetry?.resetPlaybackStall?.();
    ctx.deps.playback.dispatchStreamingEvent({
      type: "ENTER_STANDBY",
      reason: "REAR_STANDBY",
    });
    ctx.syncPlaybackStateFromController();
  }
}
