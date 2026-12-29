import {
  encodeTransportCloseFrame,
  WEBRTC_SIGNALING_LIMITS,
  type WebRtcSignalAnswerResponse,
  type WebRtcSignalOfferRequest,
  WS_CLOSE_CODE,
} from "@tesroid/shared";
import {
  type ClientClock,
  createBrowserClock,
  type FetchLike,
  type WebRtcChannelState,
  type WebRtcClientChannelFactory,
  type WebRtcClientChannelLike,
  type WebRtcIcePath,
} from "./ports.js";
import {
  type BrowserRtcStatsReportLike,
  classifyWebRtcIcePathFromStats,
} from "./webrtc-ice-stats.js";

export interface BrowserRtcDataChannelLike {
  binaryType: string;
  readonly readyState: string;
  readonly bufferedAmount: number;
  send(data: Uint8Array | ArrayBuffer): void;
  close(): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface BrowserRtcSessionDescriptionLike {
  readonly type: string;
  readonly sdp?: string;
}

export interface BrowserRtcPeerConnectionLike {
  readonly iceGatheringState: string;
  readonly iceConnectionState?: string;
  readonly connectionState?: string;
  readonly localDescription: BrowserRtcSessionDescriptionLike | null;
  createDataChannel(
    label: string,
    init?: { readonly ordered?: boolean },
  ): BrowserRtcDataChannelLike;
  createOffer(): Promise<BrowserRtcSessionDescriptionLike>;
  setLocalDescription(description: BrowserRtcSessionDescriptionLike): Promise<void>;
  setRemoteDescription(description: BrowserRtcSessionDescriptionLike): Promise<void>;
  getStats?(): Promise<BrowserRtcStatsReportLike>;
  close(): void;
  onicegatheringstatechange: ((event: unknown) => void) | null;
  oniceconnectionstatechange?: ((event: unknown) => void) | null;
  onconnectionstatechange: ((event: unknown) => void) | null;
}

export type BrowserRtcPeerConnectionFactory = (
  config: RTCConfiguration,
) => BrowserRtcPeerConnectionLike;

export interface BrowserWebRtcChannelFactoryOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly createPeerConnection?: BrowserRtcPeerConnectionFactory;
  readonly clock?: ClientClock;
  readonly iceGatheringTimeoutMs?: number;
  readonly iceServers?: readonly RTCIceServer[];
  readonly iceTransportPolicy?: RTCIceTransportPolicy;
  readonly getIceTransportPolicy?: () => RTCIceTransportPolicy;
}

function defaultCreatePeerConnection(config: RTCConfiguration): BrowserRtcPeerConnectionLike {
  if (typeof globalThis.RTCPeerConnection !== "function") {
    throw new Error("RTCPeerConnection is not available in this environment");
  }
  return new globalThis.RTCPeerConnection(config) as unknown as BrowserRtcPeerConnectionLike;
}

function mapReadyState(raw: string): WebRtcChannelState {
  switch (raw) {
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
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function waitForIceGathering(
  pc: BrowserRtcPeerConnectionLike,
  clock: ClientClock,
  timeoutMs: number,
): Promise<void> {
  if (pc.iceGatheringState === "complete") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      pc.onicegatheringstatechange = null;
      clock.clearTimeout(timer);
      resolve();
    };
    const timer = clock.setTimeout(finish, timeoutMs);
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === "complete") {
        finish();
      }
    };
  });
}

function parseAnswerResponse(raw: unknown): WebRtcSignalAnswerResponse | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (record.type !== "answer" || typeof record.sdp !== "string" || record.sdp.length === 0) {
    return null;
  }
  return { type: "answer", sdp: record.sdp };
}

function parseIceConfigResponse(raw: unknown): RTCIceServer[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  const iceServers = (raw as Record<string, unknown>).iceServers;
  if (!Array.isArray(iceServers)) return [];
  const result: RTCIceServer[] = [];
  for (const item of iceServers) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const urls =
      typeof entry.urls === "string" && entry.urls.trim().length > 0
        ? entry.urls.trim()
        : Array.isArray(entry.urls)
          ? entry.urls
              .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
              .map((u) => u.trim())
          : [];
    if (urls.length === 0) continue;
    result.push({
      urls,
      ...(typeof entry.username === "string" && entry.username.length > 0
        ? { username: entry.username }
        : {}),
      ...(typeof entry.credential === "string" && entry.credential.length > 0
        ? { credential: entry.credential }
        : {}),
    });
  }
  return result;
}

async function isDeviceUnapprovedResponse(response: {
  readonly status: number;
  json(): Promise<unknown>;
}): Promise<boolean> {
  if (response.status !== 401) {
    return false;
  }
  try {
    const body = await response.json();
    return (
      typeof body === "object" &&
      body !== null &&
      !Array.isArray(body) &&
      (body as Record<string, unknown>).code === "DEVICE_UNAPPROVED"
    );
  } catch {
    return false;
  }
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-42) — 取得失敗時は空配列へ安全フォールバックする
async function fetchIceServers(
  baseUrl: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<{ readonly iceServers: RTCIceServer[]; readonly deviceUnapproved: boolean }> {
  try {
    const response = await fetchImpl(`${baseUrl}/api/webrtc/ice-config`, {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!response.ok) {
      return {
        iceServers: [],
        deviceUnapproved: await isDeviceUnapprovedResponse(response),
      };
    }
    return {
      iceServers: parseIceConfigResponse(await response.json()),
      deviceUnapproved: false,
    };
  } catch {
    return { iceServers: [], deviceUnapproved: false };
  }
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-36, AC-38)
export function createBrowserWebRtcChannelFactory(
  options?: BrowserWebRtcChannelFactoryOptions,
): WebRtcClientChannelFactory {
  const baseUrl = (options?.baseUrl ?? "").replace(/\/+$/, "");
  const fetchImpl: FetchLike =
    options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const createPeerConnection = options?.createPeerConnection ?? defaultCreatePeerConnection;
  const clock = options?.clock ?? createBrowserClock();
  const iceGatheringTimeoutMs =
    options?.iceGatheringTimeoutMs ?? WEBRTC_SIGNALING_LIMITS.iceGatheringTimeoutMs;
  const iceTransportPolicy: RTCIceTransportPolicy = options?.iceTransportPolicy ?? "all";
  const getIceTransportPolicy = options?.getIceTransportPolicy;
  const iceServers = options?.iceServers;

  return () => {
    let currentState: WebRtcChannelState = "connecting";
    let closed = false;
    let closeNotified = false;
    let pc: BrowserRtcPeerConnectionLike | null = null;
    let dc: BrowserRtcDataChannelLike | null = null;
    let channelOpened = false;
    let lastDetectedPath: WebRtcIcePath = "unknown";
    const abortController = typeof AbortController === "function" ? new AbortController() : null;

    const emitPhase = (
      phase: Parameters<NonNullable<WebRtcClientChannelLike["onphasechange"]>>[0],
    ) => {
      if (closed) return;
      wrapper.onphasechange?.(phase);
    };

    const probeIcePath = async (): Promise<WebRtcIcePath> => {
      if (closed || pc === null || typeof pc.getStats !== "function") {
        return lastDetectedPath;
      }
      try {
        const path = classifyWebRtcIcePathFromStats(await pc.getStats());
        if (path !== "unknown") {
          lastDetectedPath = path;
        }
        return lastDetectedPath;
      } catch {
        return lastDetectedPath;
      }
    };

    const notifyCloseOnce = () => {
      if (closeNotified) return;
      closeNotified = true;
      currentState = "closed";
      wrapper.onclose?.();
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      abortController?.abort();
      if (dc !== null) {
        dc.onopen = null;
        dc.onmessage = null;
        dc.onclose = null;
        dc.onerror = null;
        try {
          dc.close();
        } catch {
          // 既に閉じているチャネルの例外を吸収する。
        }
        dc = null;
      }
      if (pc !== null) {
        pc.onicegatheringstatechange = null;
        pc.oniceconnectionstatechange = null;
        pc.onconnectionstatechange = null;
        try {
          pc.close();
        } catch {
          // 既に閉じている PeerConnection の例外を吸収する。
        }
        pc = null;
      }
    };

    const failAndClose = (error: unknown) => {
      if (closed) return;
      wrapper.onerror?.(error);
      cleanup();
      notifyCloseOnce();
    };

    const closeAsDeviceRevoked = () => {
      if (closed) return;
      wrapper.onmessage?.(
        encodeTransportCloseFrame(WS_CLOSE_CODE.DEVICE_REVOKED, "DEVICE_UNAPPROVED"),
      );
      cleanup();
      notifyCloseOnce();
    };

    const wrapper: WebRtcClientChannelLike = {
      get readyState() {
        return currentState;
      },
      get bufferedAmount() {
        return dc?.bufferedAmount ?? 0;
      },
      send(data: Uint8Array) {
        if (closed || dc === null || currentState !== "open") {
          throw new Error("WebRTC DataChannel is not open");
        }
        dc.send(data);
      },
      close() {
        if (closed) return;
        currentState = "closing";
        cleanup();
        notifyCloseOnce();
      },
      async getIcePath(): Promise<WebRtcIcePath> {
        if (closed || pc === null || typeof pc.getStats !== "function") {
          return "unknown";
        }
        try {
          return classifyWebRtcIcePathFromStats(await pc.getStats());
        } catch {
          return "unknown";
        }
      },
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      onphasechange: null,
    };

    void (async () => {
      try {
        // 呼び出し元が返却された wrapper へ onerror / onclose を登録した後に初期化・例外通知する。
        await Promise.resolve();
        if (closed) {
          return;
        }
        emitPhase({ kind: "webrtc_fetching_ice" });
        let resolvedIceServers: RTCIceServer[];
        if (iceServers !== undefined) {
          resolvedIceServers = [...iceServers];
        } else {
          const iceResult = await fetchIceServers(baseUrl, fetchImpl, abortController?.signal);
          if (closed) {
            return;
          }
          if (iceResult.deviceUnapproved) {
            closeAsDeviceRevoked();
            return;
          }
          resolvedIceServers = iceResult.iceServers;
        }
        if (closed) {
          return;
        }
        const policy: RTCIceTransportPolicy = getIceTransportPolicy?.() ?? iceTransportPolicy;
        const rtcConfig: RTCConfiguration = {
          iceTransportPolicy: policy,
          ...(resolvedIceServers.length > 0 ? { iceServers: resolvedIceServers } : {}),
        };
        const peer = createPeerConnection(rtcConfig);
        if (closed) {
          peer.close();
          return;
        }
        pc = peer;

        peer.oniceconnectionstatechange = () => {
          if (closed || channelOpened) return;
          const iceState = peer.iceConnectionState;
          if (iceState === "checking" || iceState === "connected" || iceState === "completed") {
            void probeIcePath().then((icePath) => {
              if (!closed && !channelOpened && icePath !== "unknown") {
                emitPhase({ kind: "webrtc_ice_connecting", policy, icePath });
              }
            });
          }
        };

        peer.onconnectionstatechange = () => {
          if (closed) return;
          if (peer.connectionState === "failed" || peer.connectionState === "closed") {
            cleanup();
            notifyCloseOnce();
          }
        };

        const channel = peer.createDataChannel("tesroid", { ordered: true });
        channel.binaryType = "arraybuffer";
        dc = channel;

        channel.onopen = () => {
          if (closed) return;
          channelOpened = true;
          currentState = "open";
          emitPhase({ kind: "transport_open", transport: "webrtc", icePath: lastDetectedPath });
          wrapper.onopen?.();
          const prevPath = lastDetectedPath;
          void probeIcePath().then((icePath) => {
            if (!closed && icePath !== "unknown" && icePath !== prevPath) {
              emitPhase({ kind: "transport_open", transport: "webrtc", icePath });
            }
          });
        };
        channel.onmessage = (event) => {
          if (closed) return;
          const bytes = toUint8Array(event.data);
          if (bytes !== null) {
            wrapper.onmessage?.(bytes);
          }
        };
        channel.onerror = (event) => {
          if (closed) return;
          wrapper.onerror?.(event);
        };
        channel.onclose = () => {
          if (closed) return;
          currentState = mapReadyState(channel.readyState);
          cleanup();
          notifyCloseOnce();
        };

        emitPhase({ kind: "webrtc_gathering_ice", policy });
        const offer = await peer.createOffer();
        if (closed) return;
        await peer.setLocalDescription(offer);
        if (closed) return;
        await waitForIceGathering(peer, clock, iceGatheringTimeoutMs);
        if (closed) return;

        const offerSdp = peer.localDescription?.sdp ?? offer.sdp ?? "";
        if (offerSdp.length === 0) {
          throw new Error("Failed to create local offer SDP");
        }

        emitPhase({ kind: "webrtc_signaling", policy });
        const requestBody: WebRtcSignalOfferRequest = { type: "offer", sdp: offerSdp };
        const response = await fetchImpl(`${baseUrl}/api/webrtc/signal`, {
          method: "POST",
          credentials: "same-origin",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(requestBody),
          ...(abortController !== null ? { signal: abortController.signal } : {}),
        });
        if (closed) return;
        if (!response.ok) {
          if (await isDeviceUnapprovedResponse(response)) {
            closeAsDeviceRevoked();
            return;
          }
          throw new Error(`WebRTC signaling failed with HTTP ${response.status}`);
        }

        const parsedAnswer = parseAnswerResponse(await response.json());
        if (closed) return;
        if (parsedAnswer === null) {
          throw new Error("Invalid WebRTC signaling answer response");
        }

        await peer.setRemoteDescription(parsedAnswer);
        if (closed || channelOpened) return;
        emitPhase({ kind: "webrtc_ice_connecting", policy, icePath: lastDetectedPath });
      } catch (error) {
        failAndClose(error);
      }
    })();

    return wrapper;
  };
}
