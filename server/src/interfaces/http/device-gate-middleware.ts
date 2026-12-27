import { DEVICE_AUTH_CONSTANTS } from "@tesroid/shared";
import type {
  FastifyReply,
  FastifyRequest,
  onRequestHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { buildSignedCookieHeader, parseCookieHeader } from "../../domains/auth/device-cookie.js";
import type { DeviceAuthPort } from "../../domains/auth/ports.js";

function verifyCarFromRequest(
  request: Pick<FastifyRequest, "headers">,
  deviceAuth: DeviceAuthPort,
): { readonly deviceId: string; readonly setCookieHeader: string } | null {
  const cookies = parseCookieHeader(request.headers.cookie);
  const raw = cookies[DEVICE_AUTH_CONSTANTS.deviceCookieName];
  const verified = deviceAuth.verifyCarCookie(raw);
  if (verified === null) {
    return null;
  }
  return {
    deviceId: verified.device.id,
    setCookieHeader: buildSignedCookieHeader(
      DEVICE_AUTH_CONSTANTS.deviceCookieName,
      verified.refreshedCookieValue,
      {
        path: "/",
        maxAgeSec: DEVICE_AUTH_CONSTANTS.cookieMaxAgeSec,
        secure: true,
      },
    ),
  };
}

// Spec: docs/specs/01-auth-security.md#2.5 (AC-23)
export function extractVerifiedCarDeviceId(
  request: Pick<FastifyRequest, "headers">,
  deviceAuth: DeviceAuthPort,
): string | null {
  return verifyCarFromRequest(request, deviceAuth)?.deviceId ?? null;
}

// Spec: docs/specs/01-auth-security.md#2.5 (AC-26)
export function extractRawTrustCookie(request: Pick<FastifyRequest, "headers">): string | null {
  const cookies = parseCookieHeader(request.headers.cookie);
  const raw = cookies[DEVICE_AUTH_CONSTANTS.trustCookieName];
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

// Spec: docs/specs/01-auth-security.md#2.5 (AC-26)
export function buildTrustCookieHeader(rawToken: string): string {
  return buildSignedCookieHeader(DEVICE_AUTH_CONSTANTS.trustCookieName, rawToken, {
    path: "/",
    maxAgeSec: DEVICE_AUTH_CONSTANTS.cookieMaxAgeSec,
    secure: true,
  });
}

// Spec: docs/specs/01-auth-security.md#2.5 (AC-26) — 既存の Set-Cookie を上書きせずに追記する
export function appendSetCookieHeader(reply: FastifyReply, cookieHeader: string): void {
  const existing = reply.getHeader("set-cookie");
  if (existing === undefined) {
    reply.header("set-cookie", cookieHeader);
    return;
  }
  const list = Array.isArray(existing) ? existing.map(String) : [String(existing)];
  reply.header("set-cookie", [...list, cookieHeader]);
}

// Spec: docs/specs/01-auth-security.md#2.5 (AC-26, AC-31)
export function extractVerifiedPinlessDeviceId(
  request: Pick<FastifyRequest, "headers">,
  deviceAuth: DeviceAuthPort,
): string | null {
  const deviceId = extractVerifiedCarDeviceId(request, deviceAuth);
  if (deviceId === null) {
    return null;
  }
  return deviceAuth.isDeviceTrustEligible(deviceId, extractRawTrustCookie(request))
    ? deviceId
    : null;
}

// Spec: docs/specs/01-auth-security.md#2.5 (AC-26)
export function isRequestPinlessEligible(
  request: Pick<FastifyRequest, "headers">,
  deviceAuth: DeviceAuthPort,
): boolean {
  return extractVerifiedPinlessDeviceId(request, deviceAuth) !== null;
}

// Spec: docs/specs/01-auth-security.md#2.5 (AC-23: PIN 照合・lockout.json 更新前に未承認端末を 401 遮断)
export function createDeviceGateApiHook(deviceAuth: DeviceAuthPort): preHandlerHookHandler {
  return async (request, reply) => {
    if (!deviceAuth.isGateEnabled()) {
      return;
    }
    const verified = verifyCarFromRequest(request, deviceAuth);
    if (verified === null) {
      return reply.code(401).send({
        ok: false,
        code: "DEVICE_UNAPPROVED",
        error: "Device approval required",
      });
    }
    reply.header("set-cookie", verified.setCookieHeader);
  };
}

// Spec: docs/specs/01-auth-security.md#2.5 (AC-23: 未承認端末の GET / を /pair/ へ転送)
export function createDeviceGatePageHook(deviceAuth: DeviceAuthPort): onRequestHookHandler {
  return async (request, reply) => {
    if (!deviceAuth.isGateEnabled()) {
      return;
    }
    const rawUrl = request.raw.url ?? request.url;
    const rawPathname = rawUrl.split("?")[0] ?? "/";
    let decodedPathname = rawPathname;
    try {
      decodedPathname = decodeURIComponent(rawPathname);
    } catch {
      // 不正な percent-encoding はそのまま正規化する。
    }
    const pathname = decodedPathname.replace(/\/+/g, "/");
    if (pathname !== "/" && pathname !== "/index.html") {
      return;
    }
    const verified = verifyCarFromRequest(request, deviceAuth);
    if (verified === null) {
      return reply
        .code(302)
        .header("cache-control", "no-store")
        .header("location", "/pair/")
        .send();
    }
    reply.header("set-cookie", verified.setCookieHeader);
  };
}
