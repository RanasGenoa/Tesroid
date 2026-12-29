import {
  assertNever,
  type ClientTransportKind,
  type ConnectionRouteKind,
  type SystemStatusResponse,
  type WebRtcIcePath,
} from "@tesroid/shared";
import type { TransportAttemptPhase } from "../transport/ports.js";

export type ConnectionAttemptPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "bootstrapping" }
  | {
      readonly kind: "reconnecting";
      readonly transport: ClientTransportKind;
      readonly route: ConnectionRouteKind;
    }
  | { readonly kind: "ws_connecting"; readonly route: ConnectionRouteKind }
  | { readonly kind: "webrtc_fetching_ice"; readonly route: ConnectionRouteKind }
  | {
      readonly kind: "webrtc_gathering_ice";
      readonly route: ConnectionRouteKind;
      readonly policy: RTCIceTransportPolicy;
      readonly turnConfigured: boolean;
    }
  | {
      readonly kind: "webrtc_signaling";
      readonly route: ConnectionRouteKind;
      readonly policy: RTCIceTransportPolicy;
    }
  | {
      readonly kind: "webrtc_ice_connecting";
      readonly route: ConnectionRouteKind;
      readonly policy: RTCIceTransportPolicy;
      readonly icePath: WebRtcIcePath;
    }
  | {
      readonly kind: "authenticating";
      readonly transport: ClientTransportKind;
      readonly route: ConnectionRouteKind;
      readonly icePath: WebRtcIcePath;
    }
  | {
      readonly kind: "connected";
      readonly transport: ClientTransportKind;
      readonly route: ConnectionRouteKind;
      readonly icePath: WebRtcIcePath;
    };

export type ConnectionPhaseEvent =
  | { readonly type: "RESET_IDLE" }
  | { readonly type: "START_BOOTSTRAP" }
  | {
      readonly type: "TRANSPORT_PHASE";
      readonly phase: TransportAttemptPhase;
      readonly status: SystemStatusResponse | null;
    }
  | {
      readonly type: "TRANSPORT_OPENED";
      readonly transport: ClientTransportKind;
      readonly status: SystemStatusResponse | null;
      readonly webrtcIcePath: WebRtcIcePath;
    }
  | {
      readonly type: "AUTH_SUCCEEDED";
      readonly transport: ClientTransportKind;
      readonly status: SystemStatusResponse | null;
      readonly webrtcIcePath: WebRtcIcePath;
    }
  | {
      readonly type: "TRANSPORT_DISCONNECTED";
      readonly terminal: boolean;
      readonly transport: ClientTransportKind;
      readonly status: SystemStatusResponse | null;
    };

export function resolveConnectionRoute(status: SystemStatusResponse | null): ConnectionRouteKind {
  if (status?.requestViaRelay === true) {
    return "relay";
  }
  if (status?.requestViaRelay === false) {
    return "direct";
  }
  return "unknown";
}

// Spec: docs/specs/07-ui-hud-settings.md#2.7 (AC-34)
export function transitionConnectionPhase(
  state: ConnectionAttemptPhase,
  event: ConnectionPhaseEvent,
): ConnectionAttemptPhase {
  switch (event.type) {
    case "RESET_IDLE":
      return { kind: "idle" };

    case "START_BOOTSTRAP":
      return { kind: "bootstrapping" };

    case "TRANSPORT_DISCONNECTED":
      if (event.terminal) {
        return { kind: "idle" };
      }
      return {
        kind: "reconnecting",
        transport: event.transport,
        route: resolveConnectionRoute(event.status),
      };

    case "TRANSPORT_OPENED": {
      const route = resolveConnectionRoute(event.status);
      const icePath = event.transport === "webrtc" ? event.webrtcIcePath : "unknown";
      return {
        kind: "authenticating",
        transport: event.transport,
        route,
        icePath,
      };
    }

    case "AUTH_SUCCEEDED": {
      const route = resolveConnectionRoute(event.status);
      const icePath = event.transport === "webrtc" ? event.webrtcIcePath : "unknown";
      return {
        kind: "connected",
        transport: event.transport,
        route,
        icePath,
      };
    }

    case "TRANSPORT_PHASE": {
      const route = resolveConnectionRoute(event.status);
      const { phase } = event;
      switch (phase.kind) {
        case "ws_connecting":
          return { kind: "ws_connecting", route };
        case "webrtc_fetching_ice":
          return { kind: "webrtc_fetching_ice", route };
        case "webrtc_gathering_ice":
          return {
            kind: "webrtc_gathering_ice",
            route,
            policy: phase.policy,
            turnConfigured: phase.hasTurnServer ?? event.status?.webrtcTurnConfigured === true,
          };
        case "webrtc_signaling":
          return { kind: "webrtc_signaling", route, policy: phase.policy };
        case "webrtc_ice_connecting":
          return {
            kind: "webrtc_ice_connecting",
            route,
            policy: phase.policy,
            icePath: phase.icePath,
          };
        case "transport_open":
          if (state.kind === "connected" && state.transport === phase.transport) {
            return phase.icePath !== "unknown" ? { ...state, icePath: phase.icePath } : state;
          }
          return {
            kind: "authenticating",
            transport: phase.transport,
            route,
            icePath: phase.icePath,
          };
        case "webrtc_ice_path_updated":
          if (phase.icePath === "unknown") {
            return state;
          }
          if (
            (state.kind === "connected" || state.kind === "authenticating") &&
            state.transport === "webrtc"
          ) {
            return { ...state, icePath: phase.icePath };
          }
          if (state.kind === "webrtc_ice_connecting") {
            return { ...state, icePath: phase.icePath };
          }
          return state;
        default:
          return assertNever(phase);
      }
    }

    default:
      return assertNever(event);
  }
}

export function isSameConnectionPhase(
  a: ConnectionAttemptPhase,
  b: ConnectionAttemptPhase,
): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case "idle":
    case "bootstrapping":
      return true;
    case "reconnecting": {
      const other = b as typeof a;
      return a.transport === other.transport && a.route === other.route;
    }
    case "ws_connecting":
    case "webrtc_fetching_ice":
      return a.route === (b as typeof a).route;
    case "webrtc_gathering_ice": {
      const other = b as typeof a;
      return (
        a.route === other.route &&
        a.policy === other.policy &&
        a.turnConfigured === other.turnConfigured
      );
    }
    case "webrtc_signaling": {
      const other = b as typeof a;
      return a.route === other.route && a.policy === other.policy;
    }
    case "webrtc_ice_connecting": {
      const other = b as typeof a;
      return a.route === other.route && a.policy === other.policy && a.icePath === other.icePath;
    }
    case "authenticating":
    case "connected": {
      const other = b as typeof a;
      return (
        a.transport === other.transport && a.route === other.route && a.icePath === other.icePath
      );
    }
    default:
      return assertNever(a);
  }
}

export function connectionPhaseRenderKey(phase: ConnectionAttemptPhase): string {
  switch (phase.kind) {
    case "idle":
    case "bootstrapping":
      return phase.kind;
    case "reconnecting":
      return `${phase.kind}:${phase.transport}:${phase.route}`;
    case "ws_connecting":
    case "webrtc_fetching_ice":
      return `${phase.kind}:${phase.route}`;
    case "webrtc_gathering_ice":
      return `${phase.kind}:${phase.route}:${phase.policy}:${phase.turnConfigured ? "1" : "0"}`;
    case "webrtc_signaling":
      return `${phase.kind}:${phase.route}:${phase.policy}`;
    case "webrtc_ice_connecting":
      return `${phase.kind}:${phase.route}:${phase.policy}:${phase.icePath}`;
    case "authenticating":
    case "connected":
      return `${phase.kind}:${phase.transport}:${phase.route}:${phase.icePath}`;
    default:
      return assertNever(phase);
  }
}
