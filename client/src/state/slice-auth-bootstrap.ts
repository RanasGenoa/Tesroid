import { AUTH_SECURITY_CONSTANTS, type AuthPayload, type SetupRequestInput } from "@tesroid/shared";
import { transitionConnectionPhase } from "./connection-phase.js";
import { isPausedLocationHash, navigateToPairingPage } from "./device-trust-pause.js";
import type { AuthSessionContext } from "./store-kernel.js";

export interface AuthBootstrapCallbacks {
  readonly connectWithAuthPayload: (payload: AuthPayload) => void;
  readonly setAutoDeviceAuthInFlight: (inFlight: boolean) => void;
}

// Spec: docs/specs/01-auth-security.md#2.2
export async function runAuthBootstrap(
  ctx: AuthSessionContext,
  callbacks: AuthBootstrapCallbacks,
): Promise<void> {
  ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTING" });
  ctx.dispatch({
    type: "SET_CONNECTION_PHASE",
    phase: transitionConnectionPhase(ctx.getState().connectionPhase, {
      type: "START_BOOTSTRAP",
    }),
  });
  ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });

  const statusResult = await ctx.deps.rest.getStatus();
  if (ctx.isDisposed()) {
    return;
  }
  if (!statusResult.ok) {
    if (statusResult.code === "DEVICE_UNAPPROVED" && navigateToPairingPage()) {
      return;
    }
    ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTION_ERROR" });
    ctx.dispatch({ type: "SET_ERROR_BANNER", message: statusResult.error });
    return;
  }

  const status = statusResult.data;
  ctx.dispatch({ type: "SET_SYSTEM_STATUS", status });
  ctx.dispatch({ type: "SET_PIN_ATTEMPTS", remainingAttempts: status.remainingAttempts });
  ctx.dispatch({ type: "SET_POWER_STATE", powerState: status.powerState });

  if (
    status.isLocked ||
    status.consecutiveFailures >= AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures
  ) {
    ctx.dispatch({ type: "SET_ROUTE", route: "LOCKED" });
    return;
  }

  if (status.legacyDataDetected === true) {
    ctx.dispatch({ type: "SET_ROUTE", route: "LEGACY_MIGRATION" });
    return;
  }

  if (!status.isSetupCompleted) {
    ctx.dispatch({ type: "SET_ROUTE", route: "SETUP" });
    void ctx.fetchHealth();
    return;
  }

  const stored = ctx.deps.sessionStorage.load();
  if (stored !== null) {
    ctx.deps.rest.setToken(stored.token);
    ctx.dispatch({ type: "SET_ROLE", role: stored.role });
    callbacks.connectWithAuthPayload({ kind: "TOKEN", token: stored.token });
    return;
  }

  if (status.devicePinlessEligible === true && !isPausedLocationHash()) {
    callbacks.setAutoDeviceAuthInFlight(true);
    callbacks.connectWithAuthPayload({ kind: "DEVICE" });
    return;
  }

  ctx.dispatch({ type: "SET_ROUTE", route: "PIN" });
}

// Spec: docs/specs/01-auth-security.md#2.3
export async function runSubmitSetup(
  ctx: AuthSessionContext,
  input: SetupRequestInput,
): Promise<boolean> {
  ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
  const result = await ctx.deps.rest.completeSetup(input);
  if (ctx.isDisposed()) {
    return false;
  }
  if (!result.ok) {
    ctx.dispatch({ type: "SET_ERROR_BANNER", message: result.error });
    return false;
  }

  ctx.applyAuthoritativeSettings(result.data);
  const systemStatus = ctx.getState().systemStatus;
  if (systemStatus !== null) {
    ctx.dispatch({
      type: "SET_SYSTEM_STATUS",
      status: { ...systemStatus, isSetupCompleted: true },
    });
  }
  ctx.dispatch({ type: "SET_ROUTE", route: "PIN" });
  return true;
}
