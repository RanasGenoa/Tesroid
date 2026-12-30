import {
  summarizeSdpIceCandidates,
  type TelemetryTransportPath,
  WEBRTC_SIGNALING_LIMITS,
  type WebRtcIceServerConfig,
} from "@tesroid/shared";
import type { Clock, StructuredLogger, TimerHandle } from "../../infra/index.js";
import {
  attachWebRtcDataChannelToCoordinator,
  type WebRtcCoordinatorPort,
  type WebRtcDataChannelLike,
} from "./webrtc-data-channel-adapter.js";
import type { WebRtcServerPeerPort } from "./werift-peer-adapter.js";

export type WebRtcServerPeerFactory = (
  iceServers?: readonly WebRtcIceServerConfig[],
) => WebRtcServerPeerPort;

export interface WebRtcPeerRegistryOptions {
  readonly clock: Clock;
  readonly coordinator: WebRtcCoordinatorPort;
  readonly logger: StructuredLogger;
  readonly createPeer: WebRtcServerPeerFactory;
  readonly maxConcurrentPeers?: number;
  readonly handshakeTimeoutMs?: number;
}

export interface AcceptWebRtcOfferInput {
  readonly offerSdp: string;
  readonly deviceId: string | null;
  readonly trustToken: string | null;
  readonly iceServers?: readonly WebRtcIceServerConfig[];
  readonly viaRelay?: boolean;
}

export type AcceptWebRtcOfferResult =
  | { readonly ok: true; readonly answerSdp: string; readonly peerId: string }
  | {
      readonly ok: false;
      readonly statusCode: 400 | 503;
      readonly code: "INVALID_SDP" | "WEBRTC_PEER_LIMIT_REACHED" | "SERVER_CLOSING";
      readonly error: string;
    };

interface ActivePeerEntry {
  readonly peerId: string;
  readonly peer: WebRtcServerPeerPort;
  readonly startedAtMs: number;
  readonly viaRelay: boolean;
  handshakeTimer: TimerHandle | null;
  channelAttached: boolean;
  channelOpened: boolean;
  lifecycleTerminalLogged: boolean;
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-36, AC-37) / docs/specs/01-auth-security.md (AC-34)
export class WebRtcPeerRegistry {
  private readonly clock: Clock;
  private readonly coordinator: WebRtcCoordinatorPort;
  private readonly logger: StructuredLogger;
  private readonly createPeer: WebRtcServerPeerFactory;
  private readonly maxConcurrentPeers: number;
  private readonly handshakeTimeoutMs: number;
  private readonly entries = new Map<string, ActivePeerEntry>();
  private nextPeerSeq = 1;
  private disposed = false;

  constructor(options: WebRtcPeerRegistryOptions) {
    this.clock = options.clock;
    this.coordinator = options.coordinator;
    this.logger = options.logger;
    this.createPeer = options.createPeer;
    this.maxConcurrentPeers =
      options.maxConcurrentPeers ?? WEBRTC_SIGNALING_LIMITS.maxConcurrentPeers;
    this.handshakeTimeoutMs =
      options.handshakeTimeoutMs ?? WEBRTC_SIGNALING_LIMITS.handshakeTimeoutMs;
  }

  getActiveCount(): number {
    return this.entries.size;
  }

  async acceptOffer(input: AcceptWebRtcOfferInput): Promise<AcceptWebRtcOfferResult> {
    if (this.disposed) {
      return {
        ok: false,
        statusCode: 503,
        code: "SERVER_CLOSING",
        error: "Server is shutting down",
      };
    }

    if (this.entries.size >= this.maxConcurrentPeers) {
      return {
        ok: false,
        statusCode: 503,
        code: "WEBRTC_PEER_LIMIT_REACHED",
        error: "Maximum concurrent WebRTC connections reached",
      };
    }

    const peerId = `webrtc-${this.nextPeerSeq++}`;
    const peer = this.createPeer(input.iceServers);
    const startedAtMs = this.clock.nowMs();
    const entry: ActivePeerEntry = {
      peerId,
      peer,
      startedAtMs,
      viaRelay: input.viaRelay === true,
      handshakeTimer: null,
      channelAttached: false,
      channelOpened: false,
      lifecycleTerminalLogged: false,
    };
    this.entries.set(peerId, entry);

    entry.handshakeTimer = this.clock.setTimeout(() => {
      entry.handshakeTimer = null;
      this.logIceOutcome(entry, "timeout");
      this.releasePeer(peerId);
    }, this.handshakeTimeoutMs);

    peer.onDataChannel((channel) => {
      if (this.disposed || !this.entries.has(peerId) || entry.channelAttached) {
        channel.close();
        return;
      }
      entry.channelAttached = true;
      this.bindChannelLifecycle(entry, channel, input.deviceId, input.trustToken);
    });

    peer.onDisconnected(() => {
      if (!entry.channelOpened) {
        this.logIceOutcome(entry, "failed");
      }
      this.releasePeer(peerId);
    });

    try {
      const answerSdp = await peer.acceptOfferAndCreateAnswer(input.offerSdp);
      if (this.disposed || !this.entries.has(peerId)) {
        peer.close();
        return {
          ok: false,
          statusCode: 503,
          code: "SERVER_CLOSING",
          error: "Peer connection closed during negotiation",
        };
      }
      const offerCounts = summarizeSdpIceCandidates(input.offerSdp);
      const answerCounts = summarizeSdpIceCandidates(answerSdp);
      this.logger.info("webrtc_ice_lifecycle", {
        phase: "negotiated",
        viaRelay: input.viaRelay === true,
        answerGatherMs: Math.max(0, this.clock.nowMs() - startedAtMs),
        offerHost: offerCounts.host,
        offerSrflx: offerCounts.srflx,
        offerRelay: offerCounts.relay,
        offerUdp: offerCounts.udp,
        offerTcp: offerCounts.tcp,
        answerHost: answerCounts.host,
        answerSrflx: answerCounts.srflx,
        answerRelay: answerCounts.relay,
        answerUdp: answerCounts.udp,
        answerTcp: answerCounts.tcp,
      });
      return { ok: true, answerSdp, peerId };
    } catch {
      this.logIceOutcome(entry, "failed");
      this.releasePeer(peerId);
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_SDP",
        error: "Invalid WebRTC SDP offer",
      };
    }
  }

  closeAll(): void {
    this.disposed = true;
    const ids = [...this.entries.keys()];
    for (const peerId of ids) {
      this.releasePeer(peerId);
    }
  }

  private bindChannelLifecycle(
    entry: ActivePeerEntry,
    channel: WebRtcDataChannelLike,
    deviceId: string | null,
    trustToken: string | null,
  ): void {
    const clearHandshakeTimer = () => {
      if (entry.handshakeTimer !== null) {
        this.clock.clearTimeout(entry.handshakeTimer);
        entry.handshakeTimer = null;
      }
    };

    attachWebRtcDataChannelToCoordinator({
      connectionId: entry.peerId,
      channel,
      coordinator: this.coordinator,
      logger: this.logger,
      deviceId,
      trustToken,
      getTransportPath: (): TelemetryTransportPath => {
        const path = entry.peer.getSelectedIcePair?.()?.path;
        if (path === "turn") {
          return entry.viaRelay ? "webrtc_relay_turn" : "webrtc_direct_turn";
        }
        if (path === "p2p") {
          return entry.viaRelay ? "webrtc_relay_p2p" : "webrtc_direct_p2p";
        }
        return "unknown";
      },
    });

    const coordinatorOnOpen = channel.onopen;
    const coordinatorOnClose = channel.onclose;

    if (channel.readyState === "open") {
      clearHandshakeTimer();
      entry.channelOpened = true;
      this.logIceOutcome(entry, "connected");
    }

    channel.onopen = () => {
      clearHandshakeTimer();
      entry.channelOpened = true;
      this.logIceOutcome(entry, "connected");
      coordinatorOnOpen?.();
    };

    channel.onclose = () => {
      clearHandshakeTimer();
      if (!entry.channelOpened) {
        this.logIceOutcome(entry, "failed");
      }
      try {
        coordinatorOnClose?.();
      } finally {
        this.releasePeer(entry.peerId);
      }
    };
  }

  private logIceOutcome(entry: ActivePeerEntry, phase: "connected" | "failed" | "timeout"): void {
    if (entry.lifecycleTerminalLogged) {
      return;
    }
    entry.lifecycleTerminalLogged = true;
    const selected = entry.peer.getSelectedIcePair?.() ?? null;
    this.logger.info("webrtc_ice_lifecycle", {
      phase,
      path: selected?.path ?? "unknown",
      localType: selected?.localType ?? "unknown",
      remoteType: selected?.remoteType ?? "unknown",
      protocol: selected?.protocol ?? "unknown",
      elapsedMs: Math.max(0, this.clock.nowMs() - entry.startedAtMs),
    });
  }

  private releasePeer(peerId: string): void {
    const entry = this.entries.get(peerId);
    if (entry === undefined) {
      return;
    }
    this.entries.delete(peerId);
    if (entry.handshakeTimer !== null) {
      this.clock.clearTimeout(entry.handshakeTimer);
      entry.handshakeTimer = null;
    }
    entry.peer.close();
  }
}
