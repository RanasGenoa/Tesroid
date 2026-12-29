export type WebRtcIcePath = "p2p" | "turn" | "unknown";

export type WebRtcIceCandidateType = "host" | "srflx" | "prflx" | "relay" | "unknown";

export type WebRtcIceProtocol = "udp" | "tcp" | "unknown";

export type ConnectionRouteKind = "direct" | "relay" | "unknown";

export interface WebRtcSdpCandidateCounts {
  readonly host: number;
  readonly srflx: number;
  readonly relay: number;
  readonly udp: number;
  readonly tcp: number;
}

export function normalizeWebRtcIceCandidateType(raw: unknown): WebRtcIceCandidateType {
  if (typeof raw !== "string") {
    return "unknown";
  }
  switch (raw.trim().toLowerCase()) {
    case "host":
      return "host";
    case "srflx":
      return "srflx";
    case "prflx":
      return "prflx";
    case "relay":
      return "relay";
    default:
      return "unknown";
  }
}

export function normalizeWebRtcIceProtocol(raw: unknown): WebRtcIceProtocol {
  if (typeof raw !== "string") {
    return "unknown";
  }
  switch (raw.trim().toLowerCase()) {
    case "udp":
      return "udp";
    case "tcp":
      return "tcp";
    default:
      return "unknown";
  }
}

// Spec: docs/specs/08-observability.md#2.3 (AC-16)
export function classifyWebRtcIcePath(
  localType: WebRtcIceCandidateType,
  remoteType: WebRtcIceCandidateType,
): WebRtcIcePath {
  if (localType === "relay" || remoteType === "relay") {
    return "turn";
  }
  if (localType !== "unknown" || remoteType !== "unknown") {
    return "p2p";
  }
  return "unknown";
}

// SDP 内の a=candidate 行から種別・プロトコル件数のみ集計する（IP・ポートは一切保持しない）。
// Spec: docs/specs/08-observability.md#2.3 (AC-16)
export function summarizeSdpIceCandidates(sdp: string): WebRtcSdpCandidateCounts {
  let host = 0;
  let srflx = 0;
  let relay = 0;
  let udp = 0;
  let tcp = 0;

  for (const rawLine of sdp.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("a=candidate:")) {
      continue;
    }
    const tokens = line.slice("a=candidate:".length).trim().split(/\s+/);
    if (tokens.length < 3) {
      continue;
    }
    const protocol = normalizeWebRtcIceProtocol(tokens[2]);
    if (protocol === "udp") {
      udp += 1;
    } else if (protocol === "tcp") {
      tcp += 1;
    }
    const typIndex = tokens.indexOf("typ");
    if (typIndex !== -1 && typIndex + 1 < tokens.length) {
      const candidateType = normalizeWebRtcIceCandidateType(tokens[typIndex + 1]);
      if (candidateType === "host") {
        host += 1;
      } else if (candidateType === "srflx") {
        srflx += 1;
      } else if (candidateType === "relay") {
        relay += 1;
      }
    }
  }

  return { host, srflx, relay, udp, tcp };
}
