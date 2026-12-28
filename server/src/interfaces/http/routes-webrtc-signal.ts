import {
  WEBRTC_SIGNALING_LIMITS,
  type WebRtcIceConfigResponse,
  type WebRtcIceServerConfig,
} from "@tesroid/shared";
import type { FastifyInstance } from "fastify";
import type { AppContainer } from "../../app/index.js";
import {
  WebRtcPeerRegistry,
  type WebRtcServerPeerFactory,
} from "../transport/webrtc-peer-registry.js";
import { createWeriftServerPeer } from "../transport/werift-peer-adapter.js";
import { createAuthRateLimitHook } from "./auth-middleware.js";
import {
  createDeviceGateApiHook,
  extractRawTrustCookie,
  extractVerifiedCarDeviceId,
} from "./device-gate-middleware.js";

export interface WebRtcSignalRouteOptions {
  readonly createPeer?: WebRtcServerPeerFactory;
  readonly maxConcurrentPeers?: number;
  readonly handshakeTimeoutMs?: number;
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

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-42)
export function parseClientIceServers(
  json: string | null | undefined,
  includeCredentials: boolean,
): WebRtcIceServerConfig[] {
  if (typeof json !== "string" || json.trim().length === 0) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const out: WebRtcIceServerConfig[] = [];
  for (const raw of parsed) {
    if (!isRecord(raw)) {
      continue;
    }
    let normalizedUrls: string | string[] | null = null;
    if (typeof raw.urls === "string" && raw.urls.trim().length > 0) {
      normalizedUrls = raw.urls.trim();
    } else if (Array.isArray(raw.urls)) {
      const list = raw.urls
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim());
      if (list.length > 0) {
        normalizedUrls = list;
      }
    }
    if (normalizedUrls === null) {
      continue;
    }
    const username =
      typeof raw.username === "string" && raw.username.length > 0 ? raw.username : undefined;
    const credential =
      typeof raw.credential === "string" && raw.credential.length > 0 ? raw.credential : undefined;
    const hasCredentials = username !== undefined || credential !== undefined;
    if (hasCredentials && !includeCredentials) {
      continue;
    }
    out.push({
      urls: normalizedUrls,
      ...(username !== undefined ? { username } : {}),
      ...(credential !== undefined ? { credential } : {}),
    });
  }
  return out;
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

  const createPeer: WebRtcServerPeerFactory =
    options?.createPeer ??
    (() =>
      createWeriftServerPeer({
        iceServersJson: container.env.webrtcIceServersJson,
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

  // Spec: docs/specs/03-streaming-transport.md#2.7 (AC-42)
  app.get(
    "/api/webrtc/ice-config",
    { preHandler: [rateLimitSignal, deviceGate] },
    (request, reply): WebRtcIceConfigResponse => {
      reply.header("cache-control", "no-store");
      const includeCredentials =
        container.deviceAuth.isGateEnabled() &&
        extractVerifiedCarDeviceId(request, container.deviceAuth) !== null;
      return {
        iceServers: parseClientIceServers(container.env.webrtcIceServersJson, includeCredentials),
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
      const result = await registry.acceptOffer({
        offerSdp,
        deviceId,
        trustToken,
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
