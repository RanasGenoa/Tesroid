import { WEBRTC_SIGNALING_LIMITS, type WebRtcIceConfigResponse } from "@tesroid/shared";
import type { FastifyInstance } from "fastify";
import type { AppContainer } from "../../app/index.js";
import {
  parseClientIceServers,
  WebRtcIceServerProvider,
  type WebRtcTurnFetchLike,
} from "../transport/webrtc-ice-provider.js";
import {
  WebRtcPeerRegistry,
  type WebRtcServerPeerFactory,
} from "../transport/webrtc-peer-registry.js";
import { INTERNAL_RELAY_HEADER, isInternalRelayRequest } from "../transport/webrtc-relay-client.js";
import { createWeriftServerPeer } from "../transport/werift-peer-adapter.js";
import { createAuthRateLimitHook } from "./auth-middleware.js";
import {
  createDeviceGateApiHook,
  extractRawTrustCookie,
  extractVerifiedCarDeviceId,
} from "./device-gate-middleware.js";

export { parseClientIceServers };

export interface WebRtcSignalRouteOptions {
  readonly createPeer?: WebRtcServerPeerFactory;
  readonly maxConcurrentPeers?: number;
  readonly handshakeTimeoutMs?: number;
  readonly iceProvider?: WebRtcIceServerProvider;
  readonly turnFetch?: WebRtcTurnFetchLike;
  readonly internalRelayMarker?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateOfferBody(body: unknown): string | null {
  if (!isRecord(body) || body.type !== "offer" || typeof body.sdp !== "string") {
    return null;
  }
  const sdp = body.sdp;
  if (sdp.trim().length === 0 || !sdp.includes("v=0")) {
    return null;
  }
  if (Buffer.byteLength(sdp, "utf8") > WEBRTC_SIGNALING_LIMITS.maxOfferSdpBytes) {
    return null;
  }
  return sdp;
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-36, AC-37) / docs/specs/01-auth-security.md (AC-33, AC-34)
export function registerWebRtcSignalRoutes(
  app: FastifyInstance,
  container: AppContainer,
  options?: WebRtcSignalRouteOptions,
): WebRtcPeerRegistry | null {
  const transportMode = container.env.transportMode ?? "ws";
  if (transportMode === "ws") {
    return null;
  }

  const iceProvider =
    options?.iceProvider ??
    new WebRtcIceServerProvider({
      env: container.env,
      clock: container.clock,
      logger: container.logger,
      fetchImpl: options?.turnFetch,
    });

  const createPeer: WebRtcServerPeerFactory =
    options?.createPeer ??
    ((iceServers) =>
      createWeriftServerPeer({
        iceServersJson: container.env.webrtcIceServersJson,
        ...(iceServers !== undefined ? { iceServers } : {}),
      }));

  const registry = new WebRtcPeerRegistry({
    clock: container.clock,
    coordinator: container.coordinator,
    logger: container.logger,
    createPeer,
    maxConcurrentPeers: options?.maxConcurrentPeers,
    handshakeTimeoutMs: options?.handshakeTimeoutMs,
  });

  app.addHook("onClose", async () => {
    registry.closeAll();
  });

  const rateLimitSignal = createAuthRateLimitHook({
    rateLimiter: container.authRateLimiter,
    trustProxy: container.env.trustProxy ?? "false",
    logger: container.logger,
    surface: "webrtc_signal",
  });
  const deviceGate = createDeviceGateApiHook(container.deviceAuth);

  // Spec: docs/specs/03-streaming-transport.md#2.7 (AC-42, AC-43)
  app.get(
    "/api/webrtc/ice-config",
    { preHandler: [rateLimitSignal, deviceGate] },
    async (request, reply): Promise<WebRtcIceConfigResponse> => {
      reply.header("cache-control", "no-store");
      const includeCredentials =
        container.deviceAuth.isGateEnabled() &&
        extractVerifiedCarDeviceId(request, container.deviceAuth) !== null;
      return {
        iceServers: await iceProvider.getIceServers({ includeCredentials }),
      };
    },
  );

  app.post(
    "/api/webrtc/signal",
    { preHandler: [rateLimitSignal, deviceGate] },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const offerSdp = validateOfferBody(request.body);
      if (offerSdp === null) {
        return reply.code(400).send({
          ok: false,
          code: "INVALID_SDP",
          error: "Valid SDP offer (max 64 KiB) is required",
        });
      }

      const deviceId = extractVerifiedCarDeviceId(request, container.deviceAuth);
      const trustToken = extractRawTrustCookie(request);
      const viaRelay = isInternalRelayRequest(
        request.headers[INTERNAL_RELAY_HEADER],
        options?.internalRelayMarker,
      );
      const iceServers = await iceProvider.getIceServers({
        includeCredentials: container.deviceAuth.isGateEnabled() && deviceId !== null,
      });
      const result = await registry.acceptOffer({
        offerSdp,
        deviceId,
        trustToken,
        iceServers,
        viaRelay,
      });

      if (!result.ok) {
        return reply.code(result.statusCode).send({
          ok: false,
          code: result.code,
          error: result.error,
        });
      }

      return {
        type: "answer" as const,
        sdp: result.answerSdp,
      };
    },
  );

  return registry;
}
