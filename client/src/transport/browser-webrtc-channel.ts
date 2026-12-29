import {
  encodeTransportCloseFrame,
  WEBRTC_SIGNALING_LIMITS,
  type WebRtcSignalOfferRequest,
  WS_CLOSE_CODE,
} from "@tesroid/shared";
import {
  type BrowserRtcDataChannelLike,
  type BrowserRtcPeerConnectionFactory,
  type BrowserRtcPeerConnectionLike,
  type BrowserRtcSessionDescriptionLike,
  defaultCreatePeerConnection,
  fetchIceServers,
  hasTurnServerInIceConfig,
  isDeviceUnapprovedResponse,
  mapReadyState,
  parseAnswerResponse,
  toUint8Array,
  waitForIceGathering,
} from "./browser-webrtc-signaling.js";
import {
  type ClientClock,
  createBrowserClock,
  type FetchLike,
  type WebRtcChannelState,
  type WebRtcClientChannelFactory,
  type WebRtcClientChannelLike,
  type WebRtcIcePath,
} from "./ports.js";
import { classifyWebRtcIcePathFromStats } from "./webrtc-ice-stats.js";

export type {
  BrowserRtcDataChannelLike,
  BrowserRtcPeerConnectionFactory,
  BrowserRtcPeerConnectionLike,
  BrowserRtcSessionDescriptionLike,
};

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

type ChannelLifecycle = "connecting" | "open" | "closed";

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
    let lifecycle: ChannelLifecycle = "connecting";
    let currentState: WebRtcChannelState = "connecting";
    let closeNotified = false;
    let pc: BrowserRtcPeerConnectionLike | null = null;
    let dc: BrowserRtcDataChannelLike | null = null;
    let lastDetectedPath: WebRtcIcePath = "unknown";
    const abortController = typeof AbortController === "function" ? new AbortController() : null;
    const isClosed = (): boolean => lifecycle === "closed";
    const isConnecting = (): boolean => lifecycle === "connecting";

    const emitPhase = (
      phase: Parameters<NonNullable<WebRtcClientChannelLike["onphasechange"]>>[0],
    ) => {
      if (lifecycle === "closed") return;
      wrapper.onphasechange?.(phase);
    };

    const probeIcePath = async (): Promise<WebRtcIcePath> => {
      if (lifecycle === "closed" || pc === null || typeof pc.getStats !== "function") {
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
      if (lifecycle === "closed") return;
      lifecycle = "closed";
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
      if (lifecycle === "closed") return;
      wrapper.onerror?.(error);
      cleanup();
      notifyCloseOnce();
    };

    const closeAsDeviceRevoked = () => {
      if (lifecycle === "closed") return;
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
        if (lifecycle !== "open" || dc === null || currentState !== "open") {
          throw new Error("WebRTC DataChannel is not open");
        }
        dc.send(data);
      },
      close() {
        if (lifecycle === "closed") return;
        currentState = "closing";
        cleanup();
        notifyCloseOnce();
      },
      async getIcePath(): Promise<WebRtcIcePath> {
        if (lifecycle === "closed" || pc === null || typeof pc.getStats !== "function") {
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
        if (isClosed()) {
          return;
        }
        emitPhase({ kind: "webrtc_fetching_ice" });
        let resolvedIceServers: RTCIceServer[];
        if (iceServers !== undefined) {
          resolvedIceServers = [...iceServers];
        } else {
          const iceResult = await fetchIceServers(baseUrl, fetchImpl, abortController?.signal);
          if (isClosed()) {
            return;
          }
          if (iceResult.deviceUnapproved) {
            closeAsDeviceRevoked();
            return;
          }
          resolvedIceServers = iceResult.iceServers;
        }
        if (isClosed()) {
          return;
        }
        const policy: RTCIceTransportPolicy = getIceTransportPolicy?.() ?? iceTransportPolicy;
        const rtcConfig: RTCConfiguration = {
          iceTransportPolicy: policy,
          ...(resolvedIceServers.length > 0 ? { iceServers: resolvedIceServers } : {}),
        };
        const peer = createPeerConnection(rtcConfig);
        if (isClosed()) {
          peer.close();
          return;
        }
        pc = peer;

        peer.oniceconnectionstatechange = () => {
          if (!isConnecting()) return;
          const iceState = peer.iceConnectionState;
          if (iceState === "checking" || iceState === "connected" || iceState === "completed") {
            void probeIcePath().then((icePath) => {
              if (isConnecting() && icePath !== "unknown") {
                emitPhase({ kind: "webrtc_ice_connecting", policy, icePath });
              }
            });
          }
        };

        peer.onconnectionstatechange = () => {
          if (isClosed()) return;
          if (peer.connectionState === "failed" || peer.connectionState === "closed") {
            cleanup();
            notifyCloseOnce();
          }
        };

        const channel = peer.createDataChannel("tesroid", { ordered: true });
        channel.binaryType = "arraybuffer";
        dc = channel;

        channel.onopen = () => {
          if (isClosed()) return;
          lifecycle = "open";
          currentState = "open";
          emitPhase({ kind: "transport_open", transport: "webrtc", icePath: lastDetectedPath });
          wrapper.onopen?.();
          const prevPath = lastDetectedPath;
          void probeIcePath().then((icePath) => {
            if (!isClosed() && icePath !== "unknown" && icePath !== prevPath) {
              emitPhase({ kind: "webrtc_ice_path_updated", icePath });
            }
          });
        };
        channel.onmessage = (event) => {
          if (isClosed()) return;
          const bytes = toUint8Array(event.data);
          if (bytes !== null) {
            wrapper.onmessage?.(bytes);
          }
        };
        channel.onerror = (event) => {
          if (isClosed()) return;
          wrapper.onerror?.(event);
        };
        channel.onclose = () => {
          if (isClosed()) return;
          currentState = mapReadyState(channel.readyState);
          cleanup();
          notifyCloseOnce();
        };

        emitPhase({
          kind: "webrtc_gathering_ice",
          policy,
          hasTurnServer: hasTurnServerInIceConfig(resolvedIceServers),
        });
        const offer = await peer.createOffer();
        if (isClosed()) return;
        await peer.setLocalDescription(offer);
        if (isClosed()) return;
        await waitForIceGathering(peer, clock, iceGatheringTimeoutMs);
        if (isClosed()) return;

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
        if (isClosed()) return;
        if (!response.ok) {
          if (await isDeviceUnapprovedResponse(response)) {
            closeAsDeviceRevoked();
            return;
          }
          throw new Error(`WebRTC signaling failed with HTTP ${response.status}`);
        }

        const parsedAnswer = parseAnswerResponse(await response.json());
        if (isClosed()) return;
        if (parsedAnswer === null) {
          throw new Error("Invalid WebRTC signaling answer response");
        }

        await peer.setRemoteDescription(parsedAnswer);
        if (!isConnecting()) return;
        emitPhase({ kind: "webrtc_ice_connecting", policy, icePath: lastDetectedPath });
      } catch (error) {
        failAndClose(error);
      }
    })();

    return wrapper;
  };
}
