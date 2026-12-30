import {
  type SessionRole,
  type SettingsUpdateInput,
  type SetupRequestInput,
  toPublicSettings,
} from "@tesroid/shared";
import type { FastifyInstance } from "fastify";
import type { AppContainer } from "../../app/index.js";
import { isWebRtcTurnConfigured } from "../transport/webrtc-ice-provider.js";
import { INTERNAL_RELAY_HEADER, isInternalRelayRequest } from "../transport/webrtc-relay-client.js";
import {
  createAuthRateLimitHook,
  createRequireBearerHook,
  createRequirePrimaryAuthorityHook,
} from "./auth-middleware.js";
import {
  appendSetCookieHeader,
  buildTrustCookieHeader,
  createDeviceGateApiHook,
  extractVerifiedCarDeviceId,
  extractVerifiedPinlessDeviceId,
  isRequestPinlessEligible,
} from "./device-gate-middleware.js";
import { buildServerOnlineHelpInfo, resolveServerAppVersion } from "./help-info.js";

export interface AuthAndSettingsRouteOptions {
  readonly internalRelayMarker?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const PIN_VERIFY_FAILURE_MESSAGES = {
  EMPTY_PIN: "PIN is required",
  NOT_SETUP: "Initial setup has not been completed",
  INVALID_PIN: "Invalid PIN",
  LOCKED: "Authentication locked due to too many failed attempts",
} as const;

// Spec: docs/specs/01-auth-security.md#2.1
export function registerAuthAndSettingsRoutes(
  app: FastifyInstance,
  container: AppContainer,
  options?: AuthAndSettingsRouteOptions,
): void {
  const requireBearer = createRequireBearerHook(container.auth);
  const requirePrimaryAuthority = createRequirePrimaryAuthorityHook(
    container.auth,
    container.session,
  );
  const trustProxy = container.env.trustProxy ?? "false";
  const rateLimitAuth = createAuthRateLimitHook({
    rateLimiter: container.authRateLimiter,
    trustProxy,
    logger: container.logger,
    surface: "http_auth",
  });
  const rateLimitSetup = createAuthRateLimitHook({
    rateLimiter: container.authRateLimiter,
    trustProxy,
    logger: container.logger,
    surface: "http_setup",
  });
  const rateLimitResetLegacy = createAuthRateLimitHook({
    rateLimiter: container.authRateLimiter,
    trustProxy,
    logger: container.logger,
    surface: "http_reset_legacy",
  });

  const deviceGate = createDeviceGateApiHook(container.deviceAuth);

  app.get("/api/status", { preHandler: deviceGate }, (request, reply) => {
    const appVersion = resolveServerAppVersion();
    const requestViaRelay = isInternalRelayRequest(
      request.headers[INTERNAL_RELAY_HEADER],
      options?.internalRelayMarker,
    );
    return reply.header("cache-control", "no-store").send({
      ...container.coordinator.getSystemStatus(),
      devicePinlessEligible: isRequestPinlessEligible(request, container.deviceAuth),
      transportMode: container.env.transportMode ?? "ws",
      requestViaRelay,
      webrtcTurnConfigured: isWebRtcTurnConfigured(container.env),
      ...(appVersion !== null ? { appVersion } : {}),
    });
  });

  // Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-33)
  app.get("/api/help", { preHandler: deviceGate }, async (_request, reply) => {
    const info = await buildServerOnlineHelpInfo();
    return reply.header("cache-control", "no-store").send(info);
  });

  app.post("/api/setup", { preHandler: [rateLimitSetup, deviceGate] }, async (request) => {
    return container.coordinator.completeSetup(request.body as SetupRequestInput);
  });

  app.post(
    "/api/auth/verify",
    { preHandler: [rateLimitAuth, deviceGate] },
    async (request, reply) => {
      const body = request.body;
      const bodyRecord = isRecord(body) ? body : {};

      let role: Extract<SessionRole, "PRIMARY" | "SECONDARY_STREAMING"> = "PRIMARY";
      if (bodyRecord.role !== undefined) {
        if (bodyRecord.role !== "PRIMARY" && bodyRecord.role !== "SECONDARY_STREAMING") {
          return reply.code(400).send({
            ok: false,
            code: "INVALID_ROLE",
            error: "Invalid session role",
          });
        }
        role = bodyRecord.role;
      }

      reply.header("cache-control", "no-store");
      const pin = typeof bodyRecord.pin === "string" ? bodyRecord.pin : "";
      const verifiedDeviceId = extractVerifiedCarDeviceId(request, container.deviceAuth);
      const result = await container.auth.verifyPin(pin, role, verifiedDeviceId);
      if (result.ok) {
        if (result.role === "PRIMARY" && verifiedDeviceId !== null) {
          const trustToken = await container.deviceAuth.issueDeviceTrust(verifiedDeviceId);
          if (trustToken !== null) {
            appendSetCookieHeader(reply, buildTrustCookieHeader(trustToken));
          }
        }
        return {
          ok: true,
          token: result.token,
          role: result.role,
        };
      }

      return reply.code(result.statusCode).send({
        ok: false,
        code: result.reason,
        error: PIN_VERIFY_FAILURE_MESSAGES[result.reason],
        remainingAttempts: result.remainingAttempts,
      });
    },
  );

  // Spec: docs/specs/01-auth-security.md#2.5 (AC-31) — 記憶済み 2 鍵 Cookie から無 PIN で PRIMARY Bearer トークンを発行
  app.post(
    "/api/auth/verify-device",
    { preHandler: [rateLimitAuth, deviceGate] },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      if (!container.settings.getCurrent().isSetupCompleted) {
        return reply.code(401).send({
          ok: false,
          code: "NOT_SETUP",
          error: PIN_VERIFY_FAILURE_MESSAGES.NOT_SETUP,
        });
      }
      if (container.auth.getLockoutStatus().isLocked) {
        return reply.code(401).send({
          ok: false,
          code: "LOCKED",
          error: PIN_VERIFY_FAILURE_MESSAGES.LOCKED,
        });
      }
      const deviceId = extractVerifiedPinlessDeviceId(request, container.deviceAuth);
      if (deviceId === null) {
        return reply.code(401).send({
          ok: false,
          code: "DEVICE_NOT_TRUSTED",
          error: "Device trust verification failed",
        });
      }
      const issued = container.auth.issueToken("PRIMARY", deviceId);
      return {
        ok: true,
        token: issued.token,
        role: issued.role,
      };
    },
  );

  // Spec: docs/specs/01-auth-security.md#2.5 (AC-26) — WS PRIMARY 認証成功後に HttpOnly 記憶 Cookie を発行
  app.post(
    "/api/auth/trust",
    { preHandler: [requirePrimaryAuthority, deviceGate] },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const deviceId = extractVerifiedCarDeviceId(request, container.deviceAuth);
      if (deviceId === null) {
        return { ok: true, issued: false };
      }
      const trustToken = await container.deviceAuth.issueDeviceTrust(deviceId);
      if (trustToken === null) {
        return { ok: true, issued: false };
      }
      appendSetCookieHeader(reply, buildTrustCookieHeader(trustToken));
      return { ok: true, issued: true };
    },
  );

  app.get("/api/settings", { preHandler: requireBearer }, () => {
    return toPublicSettings(container.settings.getCurrent());
  });

  app.put("/api/settings", { preHandler: requirePrimaryAuthority }, async (request) => {
    return container.coordinator.updateSettings(request.body as SettingsUpdateInput);
  });

  app.post(
    "/api/system/reset-legacy",
    { preHandler: [rateLimitResetLegacy, deviceGate] },
    async (request, reply) => {
      const body = isRecord(request.body) ? request.body : {};
      const pin = typeof body.pin === "string" ? body.pin : undefined;
      const result = await container.coordinator.resetLegacyData(pin);
      if (result.ok) {
        return result.response;
      }
      return reply.code(result.statusCode).send({
        ok: false,
        code: result.code,
        error: result.error,
        ...(result.remainingAttempts !== undefined
          ? { remainingAttempts: result.remainingAttempts }
          : {}),
      });
    },
  );

  app.post(
    "/api/system/factory-reset",
    { preHandler: requirePrimaryAuthority },
    async (request, reply) => {
      const body = isRecord(request.body) ? request.body : {};
      const pin = typeof body.pin === "string" ? body.pin : undefined;
      const result = await container.coordinator.factoryReset(pin);
      if (result.ok) {
        return result.response;
      }
      return reply.code(result.statusCode).send({
        ok: false,
        code: result.code,
        error: result.error,
        ...(result.remainingAttempts !== undefined
          ? { remainingAttempts: result.remainingAttempts }
          : {}),
      });
    },
  );
}
