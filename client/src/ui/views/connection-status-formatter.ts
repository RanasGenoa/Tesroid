import { assertNever, type ConnectionRouteKind, type WebRtcIcePath } from "@tesroid/shared";
import type { ConnectionAttemptPhase } from "../../state/connection-phase.js";

export interface FormattedConnectionAttempt {
  readonly badge: string;
  readonly detail: string;
  readonly tone: "neutral" | "ws" | "p2p" | "turn";
}

function webrtcPrefix(route: ConnectionRouteKind): string {
  return route === "relay" ? "WebRTC リレー経由" : "WebRTC 直結";
}

function formatWebRtcBadge(
  route: ConnectionRouteKind,
  icePath: WebRtcIcePath,
  policy?: RTCIceTransportPolicy,
): string {
  const prefix = webrtcPrefix(route);
  if (icePath === "turn") {
    return `${prefix} (TURN)`;
  }
  if (icePath === "p2p") {
    return `${prefix} (P2P)`;
  }
  if (policy === "relay") {
    return `${prefix} (TURN 強制)`;
  }
  return prefix;
}

// Spec: docs/specs/07-ui-hud-settings.md#2.7 (AC-34)
export function formatConnectionAttemptDetail(
  phase: ConnectionAttemptPhase,
): FormattedConnectionAttempt {
  switch (phase.kind) {
    case "idle":
      return { badge: "待機中", detail: "接続待機中です。", tone: "neutral" };
    case "bootstrapping":
      return { badge: "確認中", detail: "サーバー状態を確認中...", tone: "neutral" };
    case "reconnecting":
      if (phase.transport === "ws") {
        return {
          badge: "WebSocket 直結",
          detail: "再接続を待機中...",
          tone: "ws",
        };
      }
      return {
        badge: webrtcPrefix(phase.route),
        detail: "再接続を待機中...",
        tone: "neutral",
      };
    case "ws_connecting":
      return {
        badge: "WebSocket 直結",
        detail: "WebSocket 直結で接続中...",
        tone: "ws",
      };
    case "webrtc_fetching_ice":
      return {
        badge: webrtcPrefix(phase.route),
        detail: "ICE 設定を取得中...",
        tone: "neutral",
      };
    case "webrtc_gathering_ice":
      if (phase.policy === "relay") {
        return {
          badge: formatWebRtcBadge(phase.route, "unknown", phase.policy),
          detail: "TURN リレー候補を収集中...",
          tone: "turn",
        };
      }
      return {
        badge: webrtcPrefix(phase.route),
        detail: phase.turnConfigured ? "P2P / TURN 候補を収集中..." : "P2P 候補を収集中...",
        tone: "neutral",
      };
    case "webrtc_signaling":
      return {
        badge: formatWebRtcBadge(phase.route, "unknown", phase.policy),
        detail: "シグナリング応答待機中...",
        tone: phase.policy === "relay" ? "turn" : "neutral",
      };
    case "webrtc_ice_connecting":
      if (phase.icePath === "turn") {
        return {
          badge: formatWebRtcBadge(phase.route, "turn", phase.policy),
          detail: "TURN リレーで接続中...",
          tone: "turn",
        };
      }
      if (phase.icePath === "p2p") {
        return {
          badge: formatWebRtcBadge(phase.route, "p2p", phase.policy),
          detail: "P2P で接続中...",
          tone: "p2p",
        };
      }
      if (phase.policy === "relay") {
        return {
          badge: formatWebRtcBadge(phase.route, "unknown", phase.policy),
          detail: "TURN 接続待機中...",
          tone: "turn",
        };
      }
      return {
        badge: webrtcPrefix(phase.route),
        detail: "P2P 接続待機中...",
        tone: "neutral",
      };
    case "authenticating":
      if (phase.transport === "ws") {
        return { badge: "WebSocket 直結", detail: "認証中...", tone: "ws" };
      }
      return {
        badge: formatWebRtcBadge(phase.route, phase.icePath),
        detail: "認証中...",
        tone: phase.icePath === "turn" ? "turn" : phase.icePath === "p2p" ? "p2p" : "neutral",
      };
    case "connected":
      if (phase.transport === "ws") {
        return { badge: "WebSocket 直結", detail: "接続完了", tone: "ws" };
      }
      return {
        badge: formatWebRtcBadge(phase.route, phase.icePath),
        detail: "接続完了",
        tone: phase.icePath === "turn" ? "turn" : phase.icePath === "p2p" ? "p2p" : "neutral",
      };
    default:
      return assertNever(phase);
  }
}
