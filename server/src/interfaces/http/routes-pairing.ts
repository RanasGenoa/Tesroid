import {
  type AdminInviteResponse,
  type AdminInviteStatusResponse,
  DEVICE_AUTH_CONSTANTS,
  type DeviceOnboardingCompleteResponse,
  type PairingRequestHint,
  type PairingStatusResponse,
} from "@tesroid/shared";
import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from "fastify";
import QRCode from "qrcode";
import type { AppContainer } from "../../app/index.js";
import {
  buildExpiredCookieHeader,
  buildSignedCookieHeader,
  parseCookieHeader,
} from "../../domains/auth/device-cookie.js";
import {
  createAuthRateLimitHook,
  createRequireBearerHook,
  createRequirePrimaryAuthorityHook,
} from "./auth-middleware.js";
import {
  appendSetCookieHeader,
  buildTrustCookieHeader,
  extractVerifiedCarDeviceId,
} from "./device-gate-middleware.js";
import { renderAdminPairingHtml, renderCarPairingHtml } from "./pair-pages.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 生 IP は保持・返却しない（Spec 01 §2.5 / Spec 08 §2.3）。
function buildPairingHint(request: FastifyRequest): PairingRequestHint {
  const ua = typeof request.headers["user-agent"] === "string" ? request.headers["user-agent"] : "";
  const isTesla = /\bTesla\//i.test(ua);
  const deviceLabel = isTesla ? "Tesla" : /iPhone|iPad|Android/i.test(ua) ? "Mobile" : "Browser";
  const browserMatch = /(Chrome|Safari|Firefox|Edg)\/(\d+)/i.exec(ua);
  const browserSummary = browserMatch
    ? `${browserMatch[1]} ${browserMatch[2]}`
    : ua.length > 0
      ? "Unknown Browser"
      : "No UA";
  const proxied =
    typeof request.headers["x-forwarded-for"] === "string" ||
    typeof request.headers["x-real-ip"] === "string";
  return {
    deviceLabel,
    browserSummary,
    networkHint: proxied ? "proxied" : "direct",
  };
}

function resolvePublicOrigin(request: FastifyRequest): string {
  const forwardedProto = request.headers["x-forwarded-proto"];
  const protoRaw = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
  const proto =
    typeof protoRaw === "string" && (protoRaw.startsWith("https") || protoRaw.startsWith("http"))
      ? protoRaw.split(",")[0]?.trim() || request.protocol
      : request.protocol;
  const hostHeader = request.headers["x-forwarded-host"] ?? request.headers.host;
  const hostRaw = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  const host =
    typeof hostRaw === "string" && hostRaw.trim().length > 0 ? hostRaw.trim() : "localhost";
  return `${proto}://${host}`;
}

function createRequireAdminCookieHook(container: AppContainer): preHandlerHookHandler {
  return async (request, reply) => {
    const cookies = parseCookieHeader(request.headers.cookie);
    const admin = container.deviceAuth.verifyAdminCookie(
      cookies[DEVICE_AUTH_CONSTANTS.adminCookieName],
    );
    if (admin === null) {
      return reply
        .code(401)
        .send({ ok: false, code: "UNAUTHORIZED", error: "Admin cookie required" });
    }
  };
}

// Spec: docs/specs/01-auth-security.md#2.5 / docs/specs/07-ui-hud-settings.md#2.6
export function registerPairingRoutes(app: FastifyInstance, container: AppContainer): void {
  const requireBearer = createRequireBearerHook(container.auth);
  const requirePrimary = createRequirePrimaryAuthorityHook(container.auth, container.session);
  const requireAdmin = createRequireAdminCookieHook(container);
  const rateLimitPairing = createAuthRateLimitHook({
    rateLimiter: container.authRateLimiter,
    trustProxy: container.env.trustProxy ?? "false",
    logger: container.logger,
    surface: "http_auth",
  });

  // --- Settings-side endpoints (main app) ---
  app.get("/api/auth/device-gate", { preHandler: requireBearer }, () => {
    return container.deviceAuth.getGateStatus();
  });

  app.put("/api/auth/device-gate", { preHandler: requirePrimary }, async (request, reply) => {
    const body = isRecord(request.body) ? request.body : {};
    if (typeof body.enabled !== "boolean") {
      return reply
        .code(400)
        .send({ ok: false, code: "BAD_REQUEST", error: "enabled must be boolean" });
    }
    const status = await container.deviceAuth.setGateEnabled(body.enabled);
    if (!body.enabled) {
      appendSetCookieHeader(
        reply,
        buildExpiredCookieHeader(DEVICE_AUTH_CONSTANTS.deviceCookieName, "/", true),
      );
      appendSetCookieHeader(
        reply,
        buildExpiredCookieHeader(DEVICE_AUTH_CONSTANTS.trustCookieName, "/", true),
      );
    }
    return status;
  });

  app.post("/api/auth/admin-invite", { preHandler: requirePrimary }, async (request) => {
    const invite = container.deviceAuth.createAdminInvite();
    const invitePath = `/pair/admin/?invite=${encodeURIComponent(invite.token)}`;
    const inviteUrl = `${resolvePublicOrigin(request)}${invitePath}`;
    const qrSvg = await QRCode.toString(inviteUrl, { type: "svg", margin: 2, width: 220 });
    const response: AdminInviteResponse = {
      inviteId: invite.id,
      invitePath,
      inviteUrl,
      qrSvg,
      expiresAtMs: invite.expiresAtMs,
    };
    return response;
  });

  app.get<{ Params: { id: string } }>(
    "/api/auth/admin-invite/:id/status",
    { preHandler: requirePrimary },
    (request, reply) => {
      const body: AdminInviteStatusResponse = {
        state: container.deviceAuth.checkAdminInviteStatus(request.params.id),
      };
      return reply.header("cache-control", "no-store").send(body);
    },
  );

  // Spec: docs/specs/01-auth-security.md#2.5 (AC-28) — PIN 照合・車載登録・デバイス認証 ON を原子的に実行する。
  app.post(
    "/api/auth/device-gate/complete-onboarding",
    { preHandler: [rateLimitPairing, requirePrimary] },
    async (request, reply) => {
      if (container.deviceAuth.getGateStatus().adminCount === 0) {
        return reply.code(400).send({
          ok: false,
          code: "ADMIN_DEVICE_REQUIRED",
          error: "Register at least one admin smartphone before enabling device authentication.",
        });
      }
      const body = isRecord(request.body) ? request.body : {};
      const pin = typeof body.pin === "string" ? body.pin : "";
      const currentSettings = container.settings.getCurrent();
      const pinCheck = await container.auth.verifyPinAgainstHash(pin, currentSettings.pinHash);
      if (!pinCheck.ok) {
        return reply.code(pinCheck.statusCode).send({
          ok: false,
          code: pinCheck.reason,
          error: pinCheck.reason === "INVALID_PIN" ? "Invalid PIN" : "PIN verification failed",
          remainingAttempts: pinCheck.remainingAttempts,
        });
      }
      const existingCarDeviceId = extractVerifiedCarDeviceId(request, container.deviceAuth);
      const done = await container.deviceAuth.completeOnboarding({
        existingCarDeviceId,
        name: typeof body.deviceName === "string" ? body.deviceName : undefined,
        pinless: body.pinless === true,
      });
      appendSetCookieHeader(
        reply,
        buildSignedCookieHeader(DEVICE_AUTH_CONSTANTS.deviceCookieName, done.deviceCookieValue, {
          path: "/",
          maxAgeSec: DEVICE_AUTH_CONSTANTS.cookieMaxAgeSec,
          secure: true,
        }),
      );
      if (done.trustToken !== null) {
        appendSetCookieHeader(reply, buildTrustCookieHeader(done.trustToken));
      }
      const response: DeviceOnboardingCompleteResponse = {
        ok: true,
        gate: done.gate,
        device: done.device,
      };
      return reply.code(200).header("cache-control", "no-store").send(response);
    },
  );

  // --- Public car pairing UI & API ---
  const sendCarHtml = (
    _request: FastifyRequest,
    reply: {
      code(n: number): {
        header(
          k: string,
          v: string,
        ): { header(k2: string, v2: string): { send(b: string): unknown } };
      };
    },
  ) =>
    reply
      .code(200)
      .header("cache-control", "no-store")
      .header("content-type", "text/html; charset=utf-8")
      .send(renderCarPairingHtml());

  app.get("/pair", sendCarHtml);
  app.get("/pair/", sendCarHtml);

  app.post("/pair/api/start", { preHandler: rateLimitPairing }, async (request, reply) => {
    const started = container.deviceAuth.startPairing(buildPairingHint(request));
    return reply.code(201).header("cache-control", "no-store").send(started);
  });

  app.get<{ Params: { id: string } }>("/pair/api/status/:id", async (request, reply) => {
    const result = container.deviceAuth.checkPairingStatus(request.params.id);
    reply.header("cache-control", "no-store");
    if (result.cookieValue !== undefined) {
      reply.header(
        "set-cookie",
        buildSignedCookieHeader(DEVICE_AUTH_CONSTANTS.deviceCookieName, result.cookieValue, {
          path: "/",
          maxAgeSec: DEVICE_AUTH_CONSTANTS.cookieMaxAgeSec,
          secure: true,
        }),
      );
    }
    const body: PairingStatusResponse = { state: result.state };
    return body;
  });

  // --- Admin smartphone UI & enrollment ---
  const sendAdminHtml = (
    _request: FastifyRequest,
    reply: {
      code(n: number): {
        header(
          k: string,
          v: string,
        ): { header(k2: string, v2: string): { send(b: string): unknown } };
      };
    },
  ) =>
    reply
      .code(200)
      .header("cache-control", "no-store")
      .header("content-type", "text/html; charset=utf-8")
      .send(renderAdminPairingHtml());

  app.get("/pair/admin", sendAdminHtml);
  app.get("/pair/admin/", sendAdminHtml);

  app.post("/pair/api/admin/enroll", { preHandler: rateLimitPairing }, async (request, reply) => {
    const body = isRecord(request.body) ? request.body : {};
    const invite = typeof body.invite === "string" ? body.invite : "";
    const name = typeof body.name === "string" ? body.name : undefined;
    const enrolled = await container.deviceAuth.redeemAdminInvite(invite, name);
    if (enrolled === null) {
      return reply
        .code(404)
        .header("cache-control", "no-store")
        .send({ ok: false, code: "INVITE_INVALID" });
    }
    return reply
      .code(201)
      .header("cache-control", "no-store")
      .header(
        "set-cookie",
        buildSignedCookieHeader(DEVICE_AUTH_CONSTANTS.adminCookieName, enrolled.cookieValue, {
          path: "/pair/",
          maxAgeSec: DEVICE_AUTH_CONSTANTS.cookieMaxAgeSec,
          secure: true,
        }),
      )
      .send({ ok: true, device: enrolled.device });
  });

  // --- Admin-protected pairing management endpoints ---
  app.get("/pair/api/admin/state", { preHandler: requireAdmin }, (_request, reply) => {
    return reply.header("cache-control", "no-store").send(container.deviceAuth.getAdminState());
  });

  app.put("/pair/api/admin/gate", { preHandler: requireAdmin }, async (request, reply) => {
    const body = isRecord(request.body) ? request.body : {};
    if (typeof body.enabled !== "boolean") {
      return reply.code(400).send({ ok: false, code: "BAD_REQUEST" });
    }
    const status = await container.deviceAuth.setGateEnabled(body.enabled);
    if (!body.enabled) {
      appendSetCookieHeader(
        reply,
        buildExpiredCookieHeader(DEVICE_AUTH_CONSTANTS.adminCookieName, "/pair/", true),
      );
      appendSetCookieHeader(
        reply,
        buildExpiredCookieHeader(DEVICE_AUTH_CONSTANTS.deviceCookieName, "/", true),
      );
      appendSetCookieHeader(
        reply,
        buildExpiredCookieHeader(DEVICE_AUTH_CONSTANTS.trustCookieName, "/", true),
      );
    }
    return status;
  });

  app.post<{ Params: { id: string } }>(
    "/pair/api/admin/pairings/:id/approve",
    { preHandler: requireAdmin },
    async (request, reply) => {
      const body = isRecord(request.body) ? request.body : {};
      const device = await container.deviceAuth.approvePairing(request.params.id, {
        name: typeof body.name === "string" ? body.name : undefined,
        pinless: body.pinless === true,
      });
      if (device === null) {
        return reply.code(404).send({ ok: false, code: "PAIRING_NOT_FOUND" });
      }
      return { ok: true, device };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/pair/api/admin/pairings/:id/reject",
    { preHandler: requireAdmin },
    async (request, reply) => {
      if (!container.deviceAuth.rejectPairing(request.params.id)) {
        return reply.code(404).send({ ok: false, code: "PAIRING_NOT_FOUND" });
      }
      return { ok: true };
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/pair/api/admin/devices/:id",
    { preHandler: requireAdmin },
    async (request, reply) => {
      const body = isRecord(request.body) ? request.body : {};
      const updated = await container.deviceAuth.updateDevice(request.params.id, {
        name: typeof body.name === "string" ? body.name : undefined,
        pinless: typeof body.pinless === "boolean" ? body.pinless : undefined,
      });
      if (updated === null) {
        return reply.code(404).send({ ok: false, code: "DEVICE_NOT_FOUND" });
      }
      return { ok: true, device: updated };
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/pair/api/admin/devices/:id",
    { preHandler: requireAdmin },
    async (request, reply) => {
      const revoked = await container.coordinator.revokeApprovedDevice(request.params.id);
      if (!revoked) {
        return reply.code(404).send({ ok: false, code: "DEVICE_NOT_FOUND" });
      }
      return { ok: true };
    },
  );
}
