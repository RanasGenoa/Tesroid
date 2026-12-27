import { AUTH_SECURITY_CONSTANTS } from "@tesroid/shared";
import type { AuthSessionContext } from "./store-kernel.js";

// Spec: docs/specs/01-auth-security.md#2.1
export function openSettingsWithAuthCheck(ctx: AuthSessionContext, initialPin = ""): void {
  if (!ctx.getState().isAuthenticated) {
    ctx.openModal({ kind: "pin_reauth", initialPin });
    return;
  }
  ctx.openModal({ kind: "settings", activeTab: "browser" });
  void ctx.fetchHealth();
  void ctx.refreshSettings();
}

// Spec: docs/specs/01-auth-security.md#2.5 (AC-31) / docs/specs/07-ui-hud-settings.md#2.6 (AC-30)
export async function openSettingsWithDeviceAuth(ctx: AuthSessionContext): Promise<boolean> {
  if (ctx.getState().isAuthenticated) {
    ctx.openModal({ kind: "settings", activeTab: "browser" });
    void ctx.fetchHealth();
    void ctx.refreshSettings();
    return true;
  }
  ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
  const result = await ctx.deps.rest.verifyDevice();
  if (ctx.isDisposed()) {
    return false;
  }
  if (!result.ok || !result.data.ok || typeof result.data.token !== "string") {
    const systemStatus = ctx.getState().systemStatus;
    if (systemStatus !== null) {
      ctx.dispatch({
        type: "SET_SYSTEM_STATUS",
        status: { ...systemStatus, devicePinlessEligible: false },
      });
    }
    if (result.ok || result.code !== "DEVICE_NOT_TRUSTED") {
      ctx.dispatch({
        type: "SET_ERROR_BANNER",
        message: !result.ok ? result.error : (result.data.error ?? "端末認証に失敗しました"),
      });
    }
    ctx.openModal({ kind: "pin_reauth", initialPin: "" });
    return false;
  }

  const role = result.data.role ?? ctx.getState().role ?? "PRIMARY";
  ctx.deps.rest.setToken(result.data.token);
  ctx.deps.sessionStorage.save({ token: result.data.token, role });
  ctx.dispatch({ type: "SET_AUTHENTICATED", authenticated: true });
  ctx.dispatch({
    type: "SET_PIN_ATTEMPTS",
    remainingAttempts: AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures,
  });
  ctx.openModal({ kind: "settings", activeTab: "browser" });
  void ctx.fetchHealth();
  void ctx.refreshSettings();
  return true;
}

// Spec: docs/specs/01-auth-security.md#2.1
export async function submitPinReauth(ctx: AuthSessionContext, pin: string): Promise<boolean> {
  ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
  const result = await ctx.deps.rest.verifyPin(pin);
  if (ctx.isDisposed()) {
    return false;
  }
  if (!result.ok || !result.data.ok || typeof result.data.token !== "string") {
    const remaining =
      !result.ok && typeof result.data?.remainingAttempts === "number"
        ? result.data.remainingAttempts
        : ctx.getState().remainingPinAttempts;
    ctx.dispatch({ type: "SET_PIN_ATTEMPTS", remainingAttempts: remaining });
    const message = !result.ok ? result.error : (result.data.error ?? "PIN 認証に失敗しました");
    ctx.dispatch({ type: "SET_ERROR_BANNER", message });
    if (remaining <= 0) {
      ctx.clearOperationalTimers();
      ctx.deps.transport.disconnect();
      ctx.dispatch({ type: "CLOSE_MODAL" });
      ctx.dispatch({ type: "SET_ROUTE", route: "LOCKED" });
    }
    return false;
  }

  const role = result.data.role ?? ctx.getState().role ?? "PRIMARY";
  ctx.deps.rest.setToken(result.data.token);
  ctx.deps.sessionStorage.save({ token: result.data.token, role });
  ctx.dispatch({ type: "SET_AUTHENTICATED", authenticated: true });
  ctx.dispatch({
    type: "SET_PIN_ATTEMPTS",
    remainingAttempts: AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures,
  });
  ctx.openModal({ kind: "settings", activeTab: "browser" });
  void ctx.fetchHealth();
  void ctx.refreshSettings();
  return true;
}
