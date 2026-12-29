import {
  classifyWebRtcIcePath,
  normalizeWebRtcIceCandidateType,
  normalizeWebRtcIceProtocol,
  WEBRTC_SIGNALING_LIMITS,
  type WebRtcIceCandidateType,
  type WebRtcIcePath,
  type WebRtcIceProtocol,
  type WebRtcIceServerConfig,
} from "@tesroid/shared";
import { type RTCDataChannel, RTCPeerConnection } from "werift";
import type {
  WebRtcChannelReadyState,
  WebRtcDataChannelLike,
} from "./webrtc-data-channel-adapter.js";

export interface WebRtcSelectedIcePairInfo {
  readonly localType: WebRtcIceCandidateType;
  readonly remoteType: WebRtcIceCandidateType;
  readonly protocol: WebRtcIceProtocol;
  readonly path: WebRtcIcePath;
}

export interface WebRtcServerPeerPort {
  acceptOfferAndCreateAnswer(offerSdp: string): Promise<string>;
  onDataChannel(handler: (channel: WebRtcDataChannelLike) => void): void;
  onDisconnected(handler: () => void): void;
  getSelectedIcePair?(): WebRtcSelectedIcePairInfo | null;
  close(): void;
}

export interface WeriftServerPeerOptions {
  readonly iceServersJson?: string | null;
  readonly iceServers?: readonly WebRtcIceServerConfig[];
  readonly iceGatheringTimeoutMs?: number;
}

interface ParsedIceServerEntry {
  readonly urls: string | readonly string[];
  readonly username?: string;
  readonly credential?: string;
}

interface WeriftIceServerConfig {
  readonly urls: string;
  readonly username?: string;
  readonly credential?: string;
}

function parseIceServersForWerift(json: string | null | undefined): WeriftIceServerConfig[] {
  if (typeof json !== "string" || json.trim().length === 0) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const result: WeriftIceServerConfig[] = [];
    for (const raw of parsed) {
      if (typeof raw !== "object" || raw === null) {
        continue;
      }
      const entry = raw as ParsedIceServerEntry;
      const urlsList = typeof entry.urls === "string" ? [entry.urls] : entry.urls;
      if (!Array.isArray(urlsList)) {
        continue;
      }
      for (const url of urlsList) {
        if (typeof url === "string" && url.trim().length > 0) {
          result.push({
            urls: url.trim(),
            ...(entry.username !== undefined ? { username: entry.username } : {}),
            ...(entry.credential !== undefined ? { credential: entry.credential } : {}),
          });
        }
      }
    }
    return result;
  } catch {
    return [];
  }
}

function mapReadyState(state: string): WebRtcChannelReadyState {
  switch (state) {
    case "open":
      return "open";
    case "closing":
      return "closing";
    case "closed":
      return "closed";
    default:
      return "connecting";
  }
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  return null;
}

function wrapWeriftDataChannel(dc: RTCDataChannel): WebRtcDataChannelLike {
  let currentState: WebRtcChannelReadyState = mapReadyState(dc.readyState);
  let closeNotified = false;

  const wrapper: WebRtcDataChannelLike = {
    get readyState() {
      return currentState;
    },
    get bufferedAmount() {
      return dc.bufferedAmount;
    },
    send(data: Uint8Array) {
      dc.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    },
    close() {
      if (currentState === "closed") {
        return;
      }
      currentState = "closing";
      try {
        dc.close();
      } catch {
        // 既に切断済みのチャネルに対する close 例外を吸収する。
      }
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };

  dc.onMessage.subscribe((raw) => {
    const bytes = toUint8Array(raw);
    if (bytes !== null) {
      wrapper.onmessage?.(bytes);
    }
  });

  dc.stateChanged.subscribe((nextState) => {
    currentState = mapReadyState(nextState);
    if (currentState === "open") {
      wrapper.onopen?.();
    } else if (currentState === "closed" && !closeNotified) {
      closeNotified = true;
      wrapper.onclose?.();
    }
  });

  dc.error.subscribe((error) => {
    wrapper.onerror?.(error);
  });

  return wrapper;
}

function waitForIceGatheringComplete(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === "complete") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      globalThis.clearTimeout(timer);
      subscription.unSubscribe();
      resolve();
    };
    const timer = globalThis.setTimeout(finish, timeoutMs);
    const subscription = pc.iceGatheringStateChange.subscribe((state) => {
      if (state === "complete") {
        finish();
      }
    });
  });
}

function flattenIceServersForWerift(
  servers: readonly WebRtcIceServerConfig[],
): WeriftIceServerConfig[] {
  const result: WeriftIceServerConfig[] = [];
  for (const entry of servers) {
    const urlsList = typeof entry.urls === "string" ? [entry.urls] : entry.urls;
    for (const url of urlsList) {
      if (typeof url === "string" && url.trim().length > 0) {
        result.push({
          urls: url.trim(),
          ...(entry.username !== undefined ? { username: entry.username } : {}),
          ...(entry.credential !== undefined ? { credential: entry.credential } : {}),
        });
      }
    }
  }
  return result;
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-36) — werift 依存を本モジュールへ完全隔離
export function createWeriftServerPeer(options?: WeriftServerPeerOptions): WebRtcServerPeerPort {
  const iceServers =
    options?.iceServers !== undefined
      ? flattenIceServersForWerift(options.iceServers)
      : parseIceServersForWerift(options?.iceServersJson);
  const iceGatheringTimeoutMs =
    options?.iceGatheringTimeoutMs ?? WEBRTC_SIGNALING_LIMITS.iceGatheringTimeoutMs;
  const pc = new RTCPeerConnection({
    ...(iceServers.length > 0 ? { iceServers } : {}),
  });

  let dataChannelHandler: ((channel: WebRtcDataChannelLike) => void) | null = null;
  let disconnectedHandler: (() => void) | null = null;
  let closed = false;
  let disconnectNotified = false;

  const notifyDisconnected = () => {
    if (disconnectNotified) {
      return;
    }
    disconnectNotified = true;
    disconnectedHandler?.();
  };

  pc.onDataChannel.subscribe((dc) => {
    if (closed) {
      try {
        dc.close();
      } catch {
        // 終了済み Peer への遅延到着チャネルは安全に破棄する。
      }
      return;
    }
    // 既存多重化プロトコルは順序・信頼保証を前提とするため unordered チャネルは拒否する。
    if (dc.ordered === false) {
      try {
        dc.close();
      } catch {
        // 無視
      }
      return;
    }
    dataChannelHandler?.(wrapWeriftDataChannel(dc));
  });

  pc.connectionStateChange.subscribe((state) => {
    if (state === "failed" || state === "closed") {
      notifyDisconnected();
    }
  });

  return {
    async acceptOfferAndCreateAnswer(offerSdp: string): Promise<string> {
      if (closed) {
        throw new Error("Peer connection is closed");
      }
      await pc.setRemoteDescription({ type: "offer", sdp: offerSdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceGatheringComplete(pc, iceGatheringTimeoutMs);
      const localSdp = pc.localDescription?.sdp ?? answer.sdp;
      if (typeof localSdp !== "string" || localSdp.length === 0) {
        throw new Error("Failed to generate local answer SDP");
      }
      return localSdp;
    },

    onDataChannel(handler: (channel: WebRtcDataChannelLike) => void): void {
      dataChannelHandler = handler;
    },

    onDisconnected(handler: () => void): void {
      disconnectedHandler = handler;
    },

    getSelectedIcePair(): WebRtcSelectedIcePairInfo | null {
      try {
        for (const transport of pc.iceTransports) {
          const pair = transport.getSelectedCandidatePair();
          if (pair === null) {
            continue;
          }
          const localType = normalizeWebRtcIceCandidateType(pair.local.type);
          const remoteType = normalizeWebRtcIceCandidateType(pair.remote.type);
          const protocol = normalizeWebRtcIceProtocol(pair.local.protocol ?? pair.remote.protocol);
          return {
            localType,
            remoteType,
            protocol,
            path: classifyWebRtcIcePath(localType, remoteType),
          };
        }
        return null;
      } catch {
        return null;
      }
    },

    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      void pc.close().catch(() => undefined);
    },
  };
}
