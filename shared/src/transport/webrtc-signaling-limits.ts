export const TRANSPORT_MODES = ["ws", "webrtc", "both"] as const;
export type TransportMode = (typeof TRANSPORT_MODES)[number];

export const WEBRTC_SIGNALING_LIMITS = {
  maxOfferSdpBytes: 65_536,
  maxConcurrentPeers: 8,
  handshakeTimeoutMs: 15_000,
  iceGatheringTimeoutMs: 3_000,
  dataChannelLabel: "tesroid",
} as const;

export interface WebRtcSignalOfferRequest {
  readonly type: "offer";
  readonly sdp: string;
}

export interface WebRtcSignalAnswerResponse {
  readonly type: "answer";
  readonly sdp: string;
}

export interface WebRtcIceServerConfig {
  readonly urls: string | readonly string[];
  readonly username?: string;
  readonly credential?: string;
}

export interface WebRtcIceConfigResponse {
  readonly iceServers: readonly WebRtcIceServerConfig[];
}
