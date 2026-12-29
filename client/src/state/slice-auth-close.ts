import { WS_CLOSE_CODE } from "@tesroid/shared";
import type { WsCloseEventInfo } from "../transport/ports.js";
import { DISCONNECT_RELOAD_DELAY_MS, LOCAL_SURVIVAL_MIN_BUFFERED_MS } from "./app-state.js";
import { transitionConnectionPhase } from "./connection-phase.js";
import { triggerLocationReload } from "./device-trust-pause.js";
import type { AuthSessionContext } from "./store-kernel.js";

export interface AuthCloseCallbacks {
  readonly clearPendingAuth: () => void;
  readonly scheduleReload: (delayMs: number, action: () => void) => void;
}

export function clearAuthenticatedSessionState(ctx: AuthSessionContext): void {
  ctx.clearOperationalTimers();
  ctx.deps.metrics?.stop();
  ctx.deps.telemetry?.setEnabled(false);
  ctx.deps.sessionStorage.clear();
  ctx.deps.rest.setToken(null);
  ctx.deps.transport.disconnect();
  ctx.deps.playback.dispatchStreamingEvent({
    type: "ENTER_STANDBY",
    reason: "UNAUTHENTICATED",
  });
  ctx.syncPlaybackStateFromController();
  ctx.dispatch({ type: "SET_WS_STATUS", wsStatus: "DISCONNECTED" });
  ctx.dispatch({ type: "SET_WEBRTC_ICE_PATH", icePath: "unknown" });
  ctx.dispatch({
    type: "SET_CONNECTION_PHASE",
    phase: transitionConnectionPhase(ctx.getState().connectionPhase, { type: "RESET_IDLE" }),
  });
  ctx.dispatch({ type: "SET_LOCAL_BUFFER_SURVIVAL", active: false });
  ctx.dispatch({ type: "SET_AUTHENTICATED", authenticated: false });
  ctx.dispatch({ type: "SET_ROLE", role: null });
}

// Spec: docs/specs/02-session-multidisplay.md#2.2 / docs/specs/07-ui-hud-settings.md#2.7 (AC-34)
export function handleTransportCloseEvent(
  ctx: AuthSessionContext,
  info: WsCloseEventInfo,
  callbacks: AuthCloseCallbacks,
): void {
  const transport = ctx.deps.transport.getTransportKind?.() ?? "ws";
  const currentState = ctx.getState();

  ctx.dispatch({
    type: "SET_WS_STATUS",
    wsStatus: info.terminal ? "TERMINAL_CLOSED" : "DISCONNECTED",
  });
  ctx.dispatch({ type: "SET_WEBRTC_ICE_PATH", icePath: "unknown" });
  ctx.dispatch({
    type: "SET_CONNECTION_PHASE",
    phase: transitionConnectionPhase(currentState.connectionPhase, {
      type: "TRANSPORT_DISCONNECTED",
      terminal: info.terminal,
      transport,
      status: currentState.systemStatus,
    }),
  });

  if (info.code === WS_CLOSE_CODE.POLICY_VIOLATION) {
    callbacks.clearPendingAuth();
    ctx.clearOperationalTimers();
    ctx.deps.metrics?.stop();
    ctx.deps.transport.disconnect();
    ctx.dispatch({ type: "SET_ERROR_BANNER", message: info.reason || null });
    ctx.dispatch({ type: "SET_ROUTE", route: "LOCKED" });
    return;
  }

  if (info.code === WS_CLOSE_CODE.DEVICE_REVOKED) {
    callbacks.clearPendingAuth();
    clearAuthenticatedSessionState(ctx);
    ctx.dispatch({ type: "CLOSE_MODAL" });
    ctx.dispatch({ type: "SET_LAST_CLOSE_REASON", reason: info.reason || null });
    ctx.dispatch({ type: "SET_ERROR_BANNER", message: info.reason || null });
    ctx.dispatch({ type: "SET_ROUTE", route: "PIN" });
    callbacks.scheduleReload(DISCONNECT_RELOAD_DELAY_MS, () => {
      if (ctx.deps.onReload !== undefined) {
        ctx.deps.onReload();
        return;
      }
      triggerLocationReload();
    });
    return;
  }

  if (
    info.code === WS_CLOSE_CODE.SESSION_SUPERSEDED ||
    info.code === WS_CLOSE_CODE.SESSION_CONFLICT
  ) {
    callbacks.clearPendingAuth();
    ctx.clearOperationalTimers();
    ctx.deps.metrics?.stop();
    ctx.dispatch({ type: "SET_LAST_CLOSE_REASON", reason: info.reason || null });
    ctx.dispatch({
      type: "SET_ROUTE",
      route: info.code === WS_CLOSE_CODE.SESSION_SUPERSEDED ? "SUPERSEDED_4000" : "CONFLICT_4009",
    });
    return;
  }

  callbacks.clearPendingAuth();
  const stats = ctx.deps.playback.getStatsSnapshot();
  const survival = stats.localVideoBufferedMs > LOCAL_SURVIVAL_MIN_BUFFERED_MS;
  ctx.dispatch({ type: "SET_LOCAL_BUFFER_SURVIVAL", active: survival });
  ctx.syncPlaybackHudMetrics({ rttMs: null });
}
