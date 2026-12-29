import type { ConnectionRouteKind, SystemStatusResponse, WebRtcIcePath } from "@tesroid/shared";
import type { TransportAttemptPhase } from "../transport/ports.js";

export type ConnectionAttemptPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "bootstrapping" }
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
      readonly transport: "ws" | "webrtc";
      readonly route: ConnectionRouteKind;
      readonly icePath: WebRtcIcePath;
    }
  | {
      readonly kind: "connected";
      readonly transport: "ws" | "webrtc";
      readonly route: ConnectionRouteKind;
      readonly icePath: WebRtcIcePath;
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

export function buildConnectionSessionPhase(
  kind: "authenticating" | "connected",
  transport: "ws" | "webrtc",
  status: SystemStatusResponse | null,
  webrtcIcePath: WebRtcIcePath,
): ConnectionAttemptPhase {
  return {
    kind,
    transport,
    route: resolveConnectionRoute(status),
    icePath: transport === "webrtc" ? webrtcIcePath : "unknown",
  };
}

// Spec: docs/specs/07-ui-hud-settings.md#2.7 (AC-34)
export function mapTransportPhaseToConnectionPhase(
  phase: TransportAttemptPhase,
  status: SystemStatusResponse | null,
): ConnectionAttemptPhase {
  const route = resolveConnectionRoute(status);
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
        turnConfigured: status?.webrtcTurnConfigured === true,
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
      return {
        kind: "authenticating",
        transport: phase.transport,
        route,
        icePath: phase.icePath,
      };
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
  }
}

export function connectionPhaseRenderKey(phase: ConnectionAttemptPhase): string {
  switch (phase.kind) {
    case "idle":
    case "bootstrapping":
      return phase.kind;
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
  }
}
