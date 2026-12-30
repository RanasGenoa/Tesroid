import type { FastifyRequest, preHandlerHookHandler } from "fastify";
import type { AuthRateLimiterPort, AuthServicePort } from "../../domains/auth/ports.js";
import type { SessionServicePort } from "../../domains/session/ports.js";
import type { StructuredLogger, TrustProxyMode } from "../../infra/index.js";

const BEARER_HEADER_PATTERN = /^Bearer\s+(\S+)$/i;
const IPV4_LOOPBACK_OCTETS = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const PROXY_CLIENT_HEADERS = [
  "x-forwarded-for",
  "cf-connecting-ip",
  "x-real-ip",
  "forwarded",
] as const;

function isValidIpv4Loopback(candidate: string): boolean {
  const match = IPV4_LOOPBACK_OCTETS.exec(candidate);
  if (match === null) {
    return false;
  }
  return [match[1], match[2], match[3]].every((part) => {
    const octet = Number(part);
    return Number.isInteger(octet) && octet >= 0 && octet <= 255;
  });
}

function hasForwardingHeaders(headers: Record<string, unknown>): boolean {
  for (const name of PROXY_CLIENT_HEADERS) {
    const value = headers[name];
    if (typeof value === "string" && value.trim().length > 0) {
      return true;
    }
    if (
      Array.isArray(value) &&
      value.some((item) => typeof item === "string" && item.trim().length > 0)
    ) {
      return true;
    }
  }
  return false;
}

// Spec: docs/specs/01-auth-security.md#2.1
export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (typeof remoteAddress !== "string") {
    return false;
  }
  const normalized = remoteAddress.trim().toLowerCase();
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") {
    return true;
  }
  if (normalized.startsWith("::ffff:")) {
    return isValidIpv4Loopback(normalized.slice("::ffff:".length));
  }
  return isValidIpv4Loopback(normalized);
}

// Spec: docs/specs/01-auth-security.md#2.1
export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (typeof authorizationHeader !== "string") {
    return null;
  }
  const match = BEARER_HEADER_PATTERN.exec(authorizationHeader.trim());
  return match?.[1] ?? null;
}

// Spec: docs/specs/01-auth-security.md#2.1
export function createRequireBearerHook(auth: AuthServicePort): preHandlerHookHandler {
  return async (request, reply) => {
    const token = extractBearerToken(request.headers.authorization);
    if (token === null || auth.verifyToken(token) === null) {
      return reply.code(401).send({
        error: "Unauthorized",
        code: "UNAUTHORIZED",
      });
    }
  };
}

// Spec: docs/specs/01-auth-security.md#2.1 / docs/specs/02-session-multidisplay.md#2.1 (AC-13)
export function createRequirePrimaryAuthorityHook(
  auth: AuthServicePort,
  session: SessionServicePort,
): preHandlerHookHandler {
  return async (request, reply) => {
    const token = extractBearerToken(request.headers.authorization);
    const tokenRecord = token === null ? null : auth.verifyToken(token);
    if (token === null || tokenRecord === null) {
      return reply.code(401).send({
        error: "Unauthorized",
        code: "UNAUTHORIZED",
      });
    }

    const authority = session.getPrimaryAuthority();
    const isPrimaryOrActing =
      tokenRecord.role === "PRIMARY" || (authority !== null && authority.token === token);
    if (!isPrimaryOrActing) {
      return reply.code(403).send({
        ok: false,
        error: "Primary or acting primary role required",
        code: "FORBIDDEN_SECONDARY",
      });
    }
  };
}

// Spec: docs/specs/08-observability.md#2.1
export function createLoopbackOrBearerHook(auth: AuthServicePort): preHandlerHookHandler {
  return async (request, reply) => {
    const socketRemote = request.socket?.remoteAddress;
    const isDirectLoopback =
      !hasForwardingHeaders(request.headers) &&
      isLoopbackAddress(request.ip) &&
      (socketRemote === undefined || isLoopbackAddress(socketRemote));

    if (isDirectLoopback) {
      return;
    }

    const token = extractBearerToken(request.headers.authorization);
    if (token === null || auth.verifyToken(token) === null) {
      return reply.code(401).send({
        error: "Unauthorized",
        code: "UNAUTHORIZED",
      });
    }
  };
}

// Spec: docs/specs/08-observability.md#2.4 / docs/specs/07-ui-hud-settings.md (AC-35)
export function createLoopbackOrPrimaryAuthorityHook(
  auth: AuthServicePort,
  session: SessionServicePort,
): preHandlerHookHandler {
  return async (request, reply) => {
    const socketRemote = request.socket?.remoteAddress;
    const isDirectLoopback =
      !hasForwardingHeaders(request.headers) &&
      isLoopbackAddress(request.ip) &&
      (socketRemote === undefined || isLoopbackAddress(socketRemote));

    if (isDirectLoopback) {
      return;
    }

    const token = extractBearerToken(request.headers.authorization);
    const tokenRecord = token === null ? null : auth.verifyToken(token);
    if (token === null || tokenRecord === null) {
      return reply.code(401).send({
        error: "Unauthorized",
        code: "UNAUTHORIZED",
      });
    }

    const authority = session.getPrimaryAuthority();
    const isPrimaryOrActing =
      tokenRecord.role === "PRIMARY" || (authority !== null && authority.token === token);
    if (!isPrimaryOrActing) {
      return reply.code(403).send({
        ok: false,
        error: "Primary or acting primary role required",
        code: "FORBIDDEN_SECONDARY",
      });
    }
  };
}

export type AuthRateLimitSurface =
  | "http_auth"
  | "http_setup"
  | "http_reset_legacy"
  | "ws_upgrade"
  | "webrtc_signal";

function normalizeClientIp(raw: string | undefined): string {
  if (typeof raw !== "string") {
    return "unknown";
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) {
    return "unknown";
  }
  if (normalized.startsWith("::ffff:")) {
    return normalized.slice("::ffff:".length);
  }
  return normalized;
}

function readHeaderString(value: string | string[] | undefined): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(value)) {
    const joined = value
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .join(",");
    return joined.length > 0 ? joined : null;
  }
  return null;
}

// Spec: docs/specs/01-auth-security.md#2.2 / docs/specs/09-deploy-infra.md#2.4
export function shouldTrustForwardingHeaders(
  request: Pick<FastifyRequest, "ip" | "socket">,
  trustProxy: TrustProxyMode,
): boolean {
  if (trustProxy === "false") {
    return false;
  }
  if (trustProxy === "true") {
    return true;
  }
  const socketIp = normalizeClientIp(request.socket?.remoteAddress ?? request.ip);
  return isLoopbackAddress(socketIp);
}

// Spec: docs/specs/01-auth-security.md#2.2 / docs/specs/09-deploy-infra.md#2.4
export function resolveRateLimitClientIp(
  request: Pick<FastifyRequest, "headers" | "ip" | "socket">,
  trustProxy: TrustProxyMode,
): string {
  const socketIp = normalizeClientIp(request.socket?.remoteAddress ?? request.ip);
  if (!shouldTrustForwardingHeaders(request, trustProxy)) {
    return socketIp;
  }

  const forwarded = readHeaderString(request.headers["x-forwarded-for"]);
  if (forwarded !== null) {
    const hops = forwarded
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    // 左端はクライアントが偽装可能なため、直近の信頼プロキシが付与した右端の要素を採用する。
    const rightmost = hops[hops.length - 1];
    if (rightmost !== undefined) {
      return normalizeClientIp(rightmost);
    }
  }

  const realIp = readHeaderString(request.headers["x-real-ip"]);
  if (realIp !== null) {
    return normalizeClientIp(realIp);
  }

  return socketIp;
}

export interface AuthRateLimitHookDeps {
  readonly rateLimiter: AuthRateLimiterPort;
  readonly trustProxy: TrustProxyMode;
  readonly logger: StructuredLogger;
  readonly surface: AuthRateLimitSurface;
}

// Spec: docs/specs/01-auth-security.md#2.2 / docs/specs/08-observability.md#2.3
export function createAuthRateLimitHook(deps: AuthRateLimitHookDeps): preHandlerHookHandler {
  return async (request, reply) => {
    const clientIp = resolveRateLimitClientIp(request, deps.trustProxy);
    const decision = deps.rateLimiter.consume(clientIp);
    if (!decision.allowed) {
      deps.logger.info("auth_rate_limited", { surface: deps.surface });
      return reply.code(429).header("retry-after", String(decision.retryAfterSec)).send({
        ok: false,
        code: "RATE_LIMITED",
        error: "Too many authentication attempts. Please retry later.",
        retryAfterSec: decision.retryAfterSec,
      });
    }
  };
}
