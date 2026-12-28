import { WEBRTC_SIGNALING_LIMITS, type WebRtcIceServerConfig } from "@tesroid/shared";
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
  handshakeTimer: TimerHandle | null;
  channelAttached: boolean;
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
    const entry: ActivePeerEntry = {
      peerId,
      peer,
      handshakeTimer: null,
      channelAttached: false,
    };
    this.entries.set(peerId, entry);

    entry.handshakeTimer = this.clock.setTimeout(() => {
      entry.handshakeTimer = null;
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
      return { ok: true, answerSdp, peerId };
    } catch {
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
    });

    const coordinatorOnOpen = channel.onopen;
    const coordinatorOnClose = channel.onclose;

    if (channel.readyState === "open") {
      clearHandshakeTimer();
    }

    channel.onopen = () => {
      clearHandshakeTimer();
      coordinatorOnOpen?.();
    };

    channel.onclose = () => {
      clearHandshakeTimer();
      try {
        coordinatorOnClose?.();
      } finally {
        this.releasePeer(entry.peerId);
      }
    };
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
