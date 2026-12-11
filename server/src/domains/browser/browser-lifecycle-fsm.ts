import { assertNever } from "@tesroid/shared";

export type BrowserLifecycleState =
  | { readonly kind: "IDLE" }
  | { readonly kind: "STARTING" }
  | { readonly kind: "RUNNING" }
  | {
      readonly kind: "FROZEN";
      readonly previousKind: "IDLE" | "RUNNING";
      readonly pendingViewportSync: boolean;
      readonly pendingDisplayScaleSync: boolean;
      readonly pendingUserAgentSync: boolean;
    }
  | { readonly kind: "RESTARTING"; readonly previousKind: "IDLE" | "RUNNING" }
  | { readonly kind: "STOPPING" };

export type BrowserPendingSyncTarget = "viewport" | "displayScale" | "userAgent";

export type BrowserLifecycleEvent =
  | { readonly type: "START_REQUESTED" }
  | { readonly type: "MARK_RUNNING" }
  | { readonly type: "BEGIN_RESTART" }
  | { readonly type: "END_RESTART" }
  | { readonly type: "BEGIN_FREEZE" }
  | { readonly type: "ROLLBACK_FREEZE"; readonly restoreState: BrowserLifecycleState }
  | { readonly type: "RESUME_FROM_FREEZE" }
  | { readonly type: "MARK_PENDING_SYNC"; readonly target: BrowserPendingSyncTarget }
  | { readonly type: "BEGIN_STOP" }
  | { readonly type: "FINISH_STOP" };

// Spec: docs/specs/06-browser-input-cdp.md#2.5 / docs/specs/10-power-lifecycle.md#5 (AC-08)
export function transitionBrowserLifecycle(
  state: BrowserLifecycleState,
  event: BrowserLifecycleEvent,
): BrowserLifecycleState {
  switch (event.type) {
    case "START_REQUESTED":
      return { kind: "STARTING" };

    case "MARK_RUNNING":
      return state.kind === "STOPPING" ? state : { kind: "RUNNING" };

    case "BEGIN_RESTART": {
      if (state.kind === "STOPPING") {
        return state;
      }
      const previousKind =
        state.kind === "RUNNING" || (state.kind === "FROZEN" && state.previousKind === "RUNNING")
          ? "RUNNING"
          : "IDLE";
      return { kind: "RESTARTING", previousKind };
    }

    case "END_RESTART":
      return state.kind === "RESTARTING" ? { kind: state.previousKind } : state;

    case "BEGIN_FREEZE": {
      if (
        state.kind === "STOPPING" ||
        state.kind === "STARTING" ||
        state.kind === "RESTARTING" ||
        state.kind === "FROZEN"
      ) {
        return state;
      }
      return {
        kind: "FROZEN",
        previousKind: state.kind,
        pendingViewportSync: false,
        pendingDisplayScaleSync: false,
        pendingUserAgentSync: false,
      };
    }

    case "ROLLBACK_FREEZE":
      return state.kind === "FROZEN" ? event.restoreState : state;

    case "RESUME_FROM_FREEZE":
      return state.kind === "FROZEN" ? { kind: state.previousKind } : state;

    case "MARK_PENDING_SYNC": {
      if (state.kind !== "FROZEN") {
        return state;
      }
      switch (event.target) {
        case "viewport":
          return state.pendingViewportSync ? state : { ...state, pendingViewportSync: true };
        case "displayScale":
          return state.pendingDisplayScaleSync
            ? state
            : { ...state, pendingDisplayScaleSync: true };
        case "userAgent":
          return state.pendingUserAgentSync ? state : { ...state, pendingUserAgentSync: true };
        default:
          return assertNever(event.target);
      }
    }

    case "BEGIN_STOP":
      return { kind: "STOPPING" };

    case "FINISH_STOP":
      return state.kind === "STOPPING" ? { kind: "IDLE" } : state;

    default:
      return assertNever(event);
  }
}

export function isBrowserStarted(state: BrowserLifecycleState): boolean {
  return state.kind === "RUNNING" || state.kind === "FROZEN";
}

export function isBrowserStopping(state: BrowserLifecycleState): boolean {
  return state.kind === "STOPPING";
}

export function isBrowserRestarting(state: BrowserLifecycleState): boolean {
  return state.kind === "RESTARTING";
}

export function isBrowserFrozen(state: BrowserLifecycleState): boolean {
  return state.kind === "FROZEN";
}

export function isCdpOperationBlocked(state: BrowserLifecycleState): boolean {
  return state.kind === "STOPPING" || state.kind === "RESTARTING" || state.kind === "FROZEN";
}
