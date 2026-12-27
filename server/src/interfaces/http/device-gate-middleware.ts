import { DEVICE_AUTH_CONSTANTS } from "@tesroid/shared";
import type { FastifyRequest, onRequestHookHandler, preHandlerHookHandler } from "fastify";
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
    const pathname = rawUrl.split("?")[0] ?? "/";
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
