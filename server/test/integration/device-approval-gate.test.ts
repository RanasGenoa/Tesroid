import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type AdminInviteResponse,
  type AdminPairStateResponse,
  DEVICE_AUTH_CONSTANTS,
  FACTORY_RESET_DATA_ENTRIES,
  WS_CLOSE_CODE,
} from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import type { SessionTransportPort } from "../../src/domains/session/ports.js";
import { SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import type { ServerLogEvent, ServerLogFields, StructuredLogger } from "../../src/infra/logger.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import { FakeClock } from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class RecordingLogger implements StructuredLogger {
  readonly entries: Array<{ event: ServerLogEvent; fields: ServerLogFields }> = [];

  info(event: ServerLogEvent, fields: ServerLogFields): void {
    this.entries.push({ event, fields });
  }
}

function makeEnv(dataDir: string, clientDistPath: string): ServerEnvConfig {
  return {
    port: SERVER_ENV_DEFAULTS.port,
    dataDir,
    display: SERVER_ENV_DEFAULTS.display,
    locale: SERVER_ENV_DEFAULTS.locale,
    timezone: SERVER_ENV_DEFAULTS.timezone,
    encoderMode: "auto",
    vaapiDevice: null,
    libvaDriverName: null,
    telemetryLogDir: path.join(dataDir, "telemetry"),
    structuredLogDir: null,
    trustProxy: "false",
    clientDistPath,
    bufferHoldExpireMinutes: SERVER_ENV_DEFAULTS.bufferHoldExpireMinutes,
    playbackBufferSeconds: SERVER_ENV_DEFAULTS.playbackBufferSeconds,
    playbackBufferMaxBytes: SERVER_ENV_DEFAULTS.playbackBufferMaxBytes,
    allowFileUrl: false,
  };
}

function extractCookiePair(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (typeof raw !== "string") {
    throw new Error("Missing Set-Cookie header");
  }
  return raw.split(";")[0] ?? "";
}

async function setupWithPrimaryToken(
  app: ReturnType<typeof createHttpServer>,
  pin = "1234",
): Promise<string> {
  await app.inject({ method: "POST", url: "/api/setup", payload: { pin } });
  const verify = await app.inject({ method: "POST", url: "/api/auth/verify", payload: { pin } });
  return (verify.json() as { token: string }).token;
}

async function enrollAdminAndEnableGate(
  app: ReturnType<typeof createHttpServer>,
  token: string,
  pin = "1234",
): Promise<{ adminCookie: string; adminSetCookieRaw: string }> {
  const inviteRes = await app.inject({
    method: "POST",
    url: "/api/auth/admin-invite",
    headers: { authorization: `Bearer ${token}` },
  });
  expect(inviteRes.statusCode).toBe(200);
  const invite = inviteRes.json() as AdminInviteResponse;
  const inviteToken = new URL(invite.inviteUrl).searchParams.get("invite") ?? "";

  const enrollRes = await app.inject({
    method: "POST",
    url: "/pair/api/admin/enroll",
    payload: { invite: inviteToken, name: "iPhone" },
  });
  expect(enrollRes.statusCode).toBe(201);
  const adminSetCookieRaw = String(enrollRes.headers["set-cookie"]);
  const adminCookie = extractCookiePair(enrollRes.headers["set-cookie"]);

  const onboardRes = await app.inject({
    method: "POST",
    url: "/api/auth/device-gate/complete-onboarding",
    headers: { authorization: `Bearer ${token}` },
    payload: { deviceName: "Initial Car", pinless: false },
  });
  expect(onboardRes.statusCode).toBe(200);
  return { adminCookie, adminSetCookieRaw };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("仕様 01 AC-22 端末承認ゲートの既定 OFF とオンデマンド QR 招待", () => {
  it("defaults to gate OFF, rejects enabling without an admin device, and makes admin invites single-use with 10-min TTL", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac22-");
    const clock = new FakeClock(Date.parse("2026-12-27T04:00:00.000Z"));
    const logger = new RecordingLogger();
    const container = createAppContainer(makeEnv(dataDir, path.join(dataDir, "dist")), {
      clock,
      logger,
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const token = await setupWithPrimaryToken(app);
      const status = await app.inject({
        method: "GET",
        url: "/api/auth/device-gate",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(status.json()).toEqual({ enabled: false, adminCount: 0, carCount: 0 });

      const enableWithoutAdmin = await app.inject({
        method: "PUT",
        url: "/api/auth/device-gate",
        headers: { authorization: `Bearer ${token}` },
        payload: { enabled: true },
      });
      expect(enableWithoutAdmin.statusCode).toBe(400);

      const inviteRes = await app.inject({
        method: "POST",
        url: "/api/auth/admin-invite",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(inviteRes.statusCode).toBe(200);
      const invite = inviteRes.json() as AdminInviteResponse;
      expect(invite.qrSvg).toContain("<svg");
      const inviteToken = new URL(invite.inviteUrl).searchParams.get("invite") ?? "";

      const firstEnroll = await app.inject({
        method: "POST",
        url: "/pair/api/admin/enroll",
        payload: { invite: inviteToken },
      });
      expect(firstEnroll.statusCode).toBe(201);

      // Admin registered but 0 cars registered -> still rejected with 400 CAR_DEVICE_REQUIRED.
      const enableWithoutCar = await app.inject({
        method: "PUT",
        url: "/api/auth/device-gate",
        headers: { authorization: `Bearer ${token}` },
        payload: { enabled: true },
      });
      expect(enableWithoutCar.statusCode).toBe(400);
      expect((enableWithoutCar.json() as { code?: string }).code).toBe("CAR_DEVICE_REQUIRED");

      const secondEnroll = await app.inject({
        method: "POST",
        url: "/pair/api/admin/enroll",
        payload: { invite: inviteToken },
      });
      expect(secondEnroll.statusCode).toBe(404);

      const expiringInviteRes = await app.inject({
        method: "POST",
        url: "/api/auth/admin-invite",
        headers: { authorization: `Bearer ${token}` },
      });
      const expiringToken =
        new URL((expiringInviteRes.json() as AdminInviteResponse).inviteUrl).searchParams.get(
          "invite",
        ) ?? "";
      clock.advanceByMs(DEVICE_AUTH_CONSTANTS.adminInviteTtlMs);
      const expiredEnroll = await app.inject({
        method: "POST",
        url: "/pair/api/admin/enroll",
        payload: { invite: expiringToken },
      });
      expect(expiredEnroll.statusCode).toBe(404);
    } finally {
      await app.close();
      await container.dispose();
    }
  });

  it("ignores spoofed forwarding headers on admin-invite when TRUST_PROXY=false and applies Cache-Control: no-store", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac22-host-");
    const clock = new FakeClock(Date.parse("2026-12-27T04:00:00.000Z"));
    const container = createAppContainer(makeEnv(dataDir, path.join(dataDir, "dist")), { clock });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const token = await setupWithPrimaryToken(app);
      const spoofedRes = await app.inject({
        method: "POST",
        url: "/api/auth/admin-invite",
        remoteAddress: "198.51.100.12",
        headers: {
          authorization: `Bearer ${token}`,
          host: "tesroid.example.com",
          "x-forwarded-host": "evil.example.com",
          "x-forwarded-proto": "http.bad",
        },
      });
      expect(spoofedRes.statusCode).toBe(200);
      expect(spoofedRes.headers["cache-control"]).toBe("no-store");
      const invite = spoofedRes.json() as AdminInviteResponse;
      expect(invite.inviteUrl.startsWith("http://tesroid.example.com/pair/admin/?invite=")).toBe(
        true,
      );
    } finally {
      await app.close();
      await container.dispose();
    }

    const trustedDir = await makeTempDir("tesroid-gate-ac22-trusted-");
    const trustedEnv: ServerEnvConfig = {
      ...makeEnv(trustedDir, path.join(trustedDir, "dist")),
      trustProxy: "loopback",
    };
    const trustedContainer = createAppContainer(trustedEnv, { clock });
    await trustedContainer.coordinator.initialize();
    const trustedApp = createHttpServer(trustedContainer);

    try {
      const token = await setupWithPrimaryToken(trustedApp);
      const proxiedRes = await trustedApp.inject({
        method: "POST",
        url: "/api/auth/admin-invite",
        remoteAddress: "127.0.0.1",
        headers: {
          authorization: `Bearer ${token}`,
          host: "127.0.0.1:9001",
          "x-forwarded-host": "evil.example.com, car.example.com",
          "x-forwarded-proto": "http, https",
        },
      });
      expect(proxiedRes.statusCode).toBe(200);
      const invite = proxiedRes.json() as AdminInviteResponse;
      expect(invite.inviteUrl.startsWith("https://car.example.com/pair/admin/?invite=")).toBe(true);
    } finally {
      await trustedApp.close();
      await trustedContainer.dispose();
    }
  });
});

describe("仕様 01 AC-23 端末承認ゲート有効時の未承認遮断とロックアウト DoS 防止", () => {
  it("redirects GET / to /pair/ and rejects unapproved /api/auth/verify and /ws with 401 without incrementing lockout count", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac23-");
    const distDir = await makeTempDir("tesroid-dist-ac23-");
    await fs.writeFile(path.join(distDir, "index.html"), "<html><body>OK</body></html>", "utf8");
    const clock = new FakeClock(Date.parse("2026-12-27T04:00:00.000Z"));
    const container = createAppContainer(makeEnv(dataDir, distDir), { clock });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const token = await setupWithPrimaryToken(app);
      await enrollAdminAndEnableGate(app, token);

      const rootRes = await app.inject({ method: "GET", url: "/" });
      expect(rootRes.statusCode).toBe(302);
      expect(rootRes.headers.location).toBe("/pair/");

      const doubleSlashRes = await app.inject({ method: "GET", url: "//index.html" });
      expect(doubleSlashRes.statusCode).toBe(302);
      expect(doubleSlashRes.headers.location).toBe("/pair/");

      const encodedPathRes = await app.inject({ method: "GET", url: "/%69ndex.html" });
      expect(encodedPathRes.statusCode).toBe(302);
      expect(encodedPathRes.headers.location).toBe("/pair/");

      const statusRes = await app.inject({ method: "GET", url: "/api/status" });
      expect(statusRes.statusCode).toBe(401);
      expect((statusRes.json() as { code: string }).code).toBe("DEVICE_UNAPPROVED");

      const healthRes = await app.inject({ method: "GET", url: "/api/health" });
      expect(healthRes.statusCode).toBe(200);

      for (let i = 0; i < 12; i++) {
        const authRes = await app.inject({
          method: "POST",
          url: "/api/auth/verify",
          payload: { pin: "9999" },
        });
        expect(authRes.statusCode).toBe(401);
        expect((authRes.json() as { code: string }).code).toBe("DEVICE_UNAPPROVED");
      }
      expect(container.auth.getLockoutStatus().consecutiveFailures).toBe(0);

      const wsRes = await app.inject({
        method: "GET",
        url: "/ws",
        headers: { upgrade: "websocket", connection: "Upgrade" },
      });
      expect(wsRes.statusCode).toBe(401);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 01 AC-24 6 桁確認コード発行と管理用スマホ承認", () => {
  it("issues 6-digit code with browser hints, approves via admin cookie to set HttpOnly Secure SameSite=Strict cookie, and blocks expired codes", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac24-");
    const distDir = await makeTempDir("tesroid-dist-ac24-");
    await fs.writeFile(path.join(distDir, "index.html"), "<html><body>APP</body></html>", "utf8");
    const clock = new FakeClock(Date.parse("2026-12-27T04:00:00.000Z"));
    const container = createAppContainer(makeEnv(dataDir, distDir), { clock });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const token = await setupWithPrimaryToken(app);
      const { adminCookie } = await enrollAdminAndEnableGate(app, token);

      const startRes = await app.inject({
        method: "POST",
        url: "/pair/api/start",
        headers: { "user-agent": "Mozilla/5.0 Tesla/2026.12 Chrome/148.0.0.0" },
      });
      expect(startRes.statusCode).toBe(201);
      const started = startRes.json() as { id: string; code: string; expiresAtMs: number };
      expect(started.code).toMatch(/^\d{6}$/);

      const stateRes = await app.inject({
        method: "GET",
        url: "/pair/api/admin/state",
        headers: { cookie: adminCookie },
      });
      expect(stateRes.statusCode).toBe(200);
      const state = stateRes.json() as AdminPairStateResponse;
      expect(state.pending).toHaveLength(1);
      expect(state.pending[0]).toMatchObject({
        id: started.id,
        code: started.code,
        deviceLabel: "Tesla",
        browserSummary: "Chrome 148",
      });

      const approveRes = await app.inject({
        method: "POST",
        url: `/pair/api/admin/pairings/${started.id}/approve`,
        headers: { cookie: adminCookie },
        payload: { name: "Model Y Front" },
      });
      expect(approveRes.statusCode).toBe(200);

      const statusRes = await app.inject({
        method: "GET",
        url: `/pair/api/status/${started.id}`,
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json()).toEqual({ state: "approved" });
      const rawSetCookie = String(statusRes.headers["set-cookie"]);
      expect(rawSetCookie).toContain("tesroid_device=");
      expect(rawSetCookie).toContain("HttpOnly");
      expect(rawSetCookie).toContain("Secure");
      expect(rawSetCookie).toContain("SameSite=Strict");

      const carCookie = extractCookiePair(statusRes.headers["set-cookie"]);
      // Retry without cookie still receives Set-Cookie so packet loss does not lock the car out.
      const retryWithoutCookie = await app.inject({
        method: "GET",
        url: `/pair/api/status/${started.id}`,
      });
      expect(retryWithoutCookie.statusCode).toBe(200);
      expect(String(retryWithoutCookie.headers["set-cookie"])).toContain("tesroid_device=");

      const appRes = await app.inject({
        method: "GET",
        url: "/",
        headers: { cookie: carCookie },
      });
      expect(appRes.statusCode).toBe(200);

      // Unclaimed approved pairing expires after pairingCodeTtlMs and stops issuing Set-Cookie.
      const unclaimed = (await app.inject({ method: "POST", url: "/pair/api/start" })).json() as {
        id: string;
      };
      const unclaimedApprove = await app.inject({
        method: "POST",
        url: `/pair/api/admin/pairings/${unclaimed.id}/approve`,
        headers: { cookie: adminCookie },
        payload: { name: "Delayed Car" },
      });
      expect(unclaimedApprove.statusCode).toBe(200);
      clock.advanceByMs(DEVICE_AUTH_CONSTANTS.pairingCodeTtlMs);
      const unclaimedStatus = await app.inject({
        method: "GET",
        url: `/pair/api/status/${unclaimed.id}`,
      });
      expect(unclaimedStatus.json()).toEqual({ state: "expired" });
      expect(unclaimedStatus.headers["set-cookie"]).toBeUndefined();

      // Expired pairing cannot be approved.
      const start2 = (await app.inject({ method: "POST", url: "/pair/api/start" })).json() as {
        id: string;
      };
      clock.advanceByMs(DEVICE_AUTH_CONSTANTS.pairingCodeTtlMs);
      const approveExpired = await app.inject({
        method: "POST",
        url: `/pair/api/admin/pairings/${start2.id}/approve`,
        headers: { cookie: adminCookie },
      });
      expect(approveExpired.statusCode).toBe(404);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 01 AC-25 端末遠隔解除・Factory Reset 連携・緊急復旧", () => {
  it("revokes approved device immediately, includes device-auth.json in FACTORY_RESET_DATA_ENTRIES, and resets gate after deleting device-auth.json", async () => {
    expect(FACTORY_RESET_DATA_ENTRIES).toContain("device-auth.json");

    const dataDir = await makeTempDir("tesroid-gate-ac25-");
    const distDir = await makeTempDir("tesroid-dist-ac25-");
    await fs.writeFile(path.join(distDir, "index.html"), "<html><body>APP</body></html>", "utf8");
    const clock = new FakeClock(Date.parse("2026-12-27T04:00:00.000Z"));
    const container = createAppContainer(makeEnv(dataDir, distDir), { clock });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const token = await setupWithPrimaryToken(app);
      const { adminCookie } = await enrollAdminAndEnableGate(app, token);

      const start = (await app.inject({ method: "POST", url: "/pair/api/start" })).json() as {
        id: string;
      };
      const approve = await app.inject({
        method: "POST",
        url: `/pair/api/admin/pairings/${start.id}/approve`,
        headers: { cookie: adminCookie },
        payload: { name: "Car" },
      });
      const deviceId = (approve.json() as { device: { id: string } }).device.id;
      const carCookie = extractCookiePair(
        (await app.inject({ method: "GET", url: `/pair/api/status/${start.id}` })).headers[
          "set-cookie"
        ],
      );

      expect(
        (await app.inject({ method: "GET", url: "/", headers: { cookie: carCookie } })).statusCode,
      ).toBe(200);

      const revokeRes = await app.inject({
        method: "DELETE",
        url: `/pair/api/admin/devices/${deviceId}`,
        headers: { cookie: adminCookie },
      });
      expect(revokeRes.statusCode).toBe(200);
      expect(
        (await app.inject({ method: "GET", url: "/", headers: { cookie: carCookie } })).statusCode,
      ).toBe(302);
    } finally {
      await app.close();
      await container.dispose();
    }

    // Emergency recovery: deleting device-auth.json and restarting disables the gate.
    await fs.rm(path.join(dataDir, "device-auth.json"), { force: true });
    const recovered = createAppContainer(makeEnv(dataDir, distDir), { clock });
    await recovered.coordinator.initialize();
    try {
      expect(recovered.deviceAuth.isGateEnabled()).toBe(false);
    } finally {
      await recovered.dispose();
    }
  });

  it("revokes issued Bearer tokens and closes pending unauthenticated WS immediately on device revocation without mutating lockout count", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac25-tokens-");
    const distDir = await makeTempDir("tesroid-dist-ac25-tokens-");
    const clock = new FakeClock(Date.parse("2026-12-27T04:00:00.000Z"));
    const container = createAppContainer(makeEnv(dataDir, distDir), { clock });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    const pendingClosed: Array<{ code: number; reason?: string }> = [];
    const pendingTransport: SessionTransportPort = {
      id: "ws-pending-revoked",
      deviceId: "",
      sendBinary: () => {},
      getBufferedAmount: () => 0,
      close: (code, reason) => pendingClosed.push({ code, reason }),
    };

    try {
      const token = await setupWithPrimaryToken(app, "1234");
      const { adminCookie } = await enrollAdminAndEnableGate(app, token, "1234");

      const started = (await app.inject({ method: "POST", url: "/pair/api/start" })).json() as {
        id: string;
      };
      const approved = await app.inject({
        method: "POST",
        url: `/pair/api/admin/pairings/${started.id}/approve`,
        headers: { cookie: adminCookie },
        payload: { name: "Revokable Car" },
      });
      const deviceId = (approved.json() as { device: { id: string } }).device.id;
      const carCookie = extractCookiePair(
        (await app.inject({ method: "GET", url: `/pair/api/status/${started.id}` })).headers[
          "set-cookie"
        ],
      );

      const verifyRes = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        headers: { cookie: carCookie },
        payload: { pin: "1234" },
      });
      expect(verifyRes.statusCode).toBe(200);
      expect(verifyRes.headers["cache-control"]).toBe("no-store");
      const deviceBearer = (verifyRes.json() as { token: string }).token;

      const mutablePending = { ...pendingTransport, deviceId };
      container.coordinator.handleWsOpen(mutablePending);

      const revokeRes = await app.inject({
        method: "DELETE",
        url: `/pair/api/admin/devices/${deviceId}`,
        headers: { cookie: adminCookie },
      });
      expect(revokeRes.statusCode).toBe(200);
      expect(pendingClosed).toEqual([
        { code: WS_CLOSE_CODE.DEVICE_REVOKED, reason: "Device revoked" },
      ]);

      // Old Bearer token from revoked device must be rejected across privileged REST endpoints.
      const gateOffAttempt = await app.inject({
        method: "PUT",
        url: "/api/auth/device-gate",
        headers: { authorization: `Bearer ${deviceBearer}` },
        payload: { enabled: false },
      });
      expect(gateOffAttempt.statusCode).toBe(401);

      const settingsAttempt = await app.inject({
        method: "PUT",
        url: "/api/settings",
        headers: { authorization: `Bearer ${deviceBearer}` },
        payload: { pin: "9999" },
      });
      expect(settingsAttempt.statusCode).toBe(401);

      const resetAttempt = await app.inject({
        method: "POST",
        url: "/api/system/factory-reset",
        headers: { authorization: `Bearer ${deviceBearer}` },
        payload: { pin: "9999" },
      });
      expect(resetAttempt.statusCode).toBe(401);

      // Even if a stale WS socket sends wrong PIN after revocation, lockout count must stay 0.
      const { encodeAuthFrame } = await import("@tesroid/shared");
      await container.coordinator.handleWsBinaryMessage(
        mutablePending.id,
        encodeAuthFrame({ kind: "PRIMARY_PIN", pin: "9999" }),
      );
      expect(container.auth.getLockoutStatus().consecutiveFailures).toBe(0);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 02 AC-15 複数承認済みディスプレイ共存時の対象 deviceId 限定切断", () => {
  it("disconnects only the revoked deviceId with WS 4401 while keeping the other display connected", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac15-");
    const clock = new FakeClock(Date.parse("2026-12-27T04:00:00.000Z"));
    const container = createAppContainer(makeEnv(dataDir, path.join(dataDir, "dist")), { clock });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    const closedA: Array<{ code: number; reason?: string }> = [];
    const closedB: Array<{ code: number; reason?: string }> = [];

    try {
      const token = await setupWithPrimaryToken(app);
      const { adminCookie } = await enrollAdminAndEnableGate(app, token);

      const pair = async (name: string) => {
        const s = (await app.inject({ method: "POST", url: "/pair/api/start" })).json() as {
          id: string;
        };
        const a = await app.inject({
          method: "POST",
          url: `/pair/api/admin/pairings/${s.id}/approve`,
          headers: { cookie: adminCookie },
          payload: { name },
        });
        return (a.json() as { device: { id: string } }).device.id;
      };

      const deviceA = await pair("Front");
      const deviceB = await pair("Rear");

      const transportA: SessionTransportPort = {
        id: "ws-a",
        deviceId: deviceA,
        sendBinary: () => {},
        getBufferedAmount: () => 0,
        close: (code, reason) => closedA.push({ code, reason }),
      };
      const transportB: SessionTransportPort = {
        id: "ws-b",
        deviceId: deviceB,
        sendBinary: () => {},
        getBufferedAmount: () => 0,
        close: (code, reason) => closedB.push({ code, reason }),
      };

      expect((await container.session.authenticatePrimaryPin(transportA, "1234")).ok).toBe(true);
      expect((await container.session.authenticateSecondaryPin(transportB, "1234")).ok).toBe(true);

      const revoked = await container.coordinator.revokeApprovedDevice(deviceB);
      expect(revoked).toBe(true);
      expect(closedB).toEqual([{ code: WS_CLOSE_CODE.DEVICE_REVOKED, reason: "Device revoked" }]);
      expect(closedA).toEqual([]);
      expect(container.session.getSession("ws-a")).not.toBeNull();
      expect(container.session.getSession("ws-b")).toBeNull();
    } finally {
      await app.close();
      await container.dispose();
    }
  });

  it("promotes the remaining SECONDARY_STREAMING display to ACTING_PRIMARY when the PRIMARY deviceId is revoked", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac15-promote-");
    const clock = new FakeClock(Date.parse("2026-12-27T04:00:00.000Z"));
    const container = createAppContainer(makeEnv(dataDir, path.join(dataDir, "dist")), { clock });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    const closedA: Array<{ code: number; reason?: string }> = [];
    const closedB: Array<{ code: number; reason?: string }> = [];

    try {
      const token = await setupWithPrimaryToken(app);
      const { adminCookie } = await enrollAdminAndEnableGate(app, token);

      const pair = async (name: string) => {
        const s = (await app.inject({ method: "POST", url: "/pair/api/start" })).json() as {
          id: string;
        };
        const a = await app.inject({
          method: "POST",
          url: `/pair/api/admin/pairings/${s.id}/approve`,
          headers: { cookie: adminCookie },
          payload: { name },
        });
        return (a.json() as { device: { id: string } }).device.id;
      };

      const deviceA = await pair("Front");
      const deviceB = await pair("Rear");

      const transportA: SessionTransportPort = {
        id: "ws-front",
        deviceId: deviceA,
        sendBinary: () => {},
        getBufferedAmount: () => 0,
        close: (code, reason) => closedA.push({ code, reason }),
      };
      const transportB: SessionTransportPort = {
        id: "ws-rear",
        deviceId: deviceB,
        sendBinary: () => {},
        getBufferedAmount: () => 0,
        close: (code, reason) => closedB.push({ code, reason }),
      };

      expect((await container.session.authenticatePrimaryPin(transportA, "1234")).ok).toBe(true);
      expect((await container.session.authenticateSecondaryPin(transportB, "1234")).ok).toBe(true);

      const revoked = await container.coordinator.revokeApprovedDevice(deviceA);
      expect(revoked).toBe(true);
      expect(closedA).toEqual([{ code: WS_CLOSE_CODE.DEVICE_REVOKED, reason: "Device revoked" }]);
      expect(closedB).toEqual([]);
      expect(container.session.getSession("ws-front")).toBeNull();
      expect(container.session.getSession("ws-rear")?.role).toBe("ACTING_PRIMARY");
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 08 AC-12 device_pairing_lifecycle の機密・IP 非出力", () => {
  it("emits device_pairing_lifecycle events without leaking PIN, cookies, invite tokens, or IP addresses", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac12-");
    const clock = new FakeClock(Date.parse("2026-12-27T04:00:00.000Z"));
    const logger = new RecordingLogger();
    const container = createAppContainer(makeEnv(dataDir, path.join(dataDir, "dist")), {
      clock,
      logger,
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const token = await setupWithPrimaryToken(app, "5678");
      const inviteRes = await app.inject({
        method: "POST",
        url: "/api/auth/admin-invite",
        remoteAddress: "198.51.100.55",
        headers: { authorization: `Bearer ${token}` },
      });
      const inviteToken =
        new URL((inviteRes.json() as AdminInviteResponse).inviteUrl).searchParams.get("invite") ??
        "";
      await app.inject({
        method: "POST",
        url: "/pair/api/admin/enroll",
        remoteAddress: "198.51.100.55",
        payload: { invite: inviteToken },
      });

      const events = logger.entries.filter((e) => e.event === "device_pairing_lifecycle");
      expect(events.map((e) => e.fields.action)).toEqual(["invite_created", "invite_consumed"]);
      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain("5678");
      expect(serialized).not.toContain(token);
      expect(serialized).not.toContain(inviteToken);
      expect(serialized).not.toContain("198.51.100.55");
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 01 AC-28 初回ガイド付きオンボーディング: スマホ登録検知と PIN 再入力なしの車両登録・同時有効化", () => {
  it("rejects before admin enroll, tracks invite status pending -> consumed, and atomically registers default car name + enables gate without PIN", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac28-");
    const clock = new FakeClock(Date.parse("2026-12-27T04:00:00.000Z"));
    const container = createAppContainer(makeEnv(dataDir, path.join(dataDir, "dist")), { clock });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const token = await setupWithPrimaryToken(app, "2468");

      const beforeAdmin = await app.inject({
        method: "POST",
        url: "/api/auth/device-gate/complete-onboarding",
        headers: { authorization: `Bearer ${token}` },
        payload: { pinless: true },
      });
      expect(beforeAdmin.statusCode).toBe(400);
      expect((beforeAdmin.json() as { code?: string }).code).toBe("ADMIN_DEVICE_REQUIRED");

      const inviteRes = await app.inject({
        method: "POST",
        url: "/api/auth/admin-invite",
        headers: { authorization: `Bearer ${token}` },
      });
      const invite = inviteRes.json() as AdminInviteResponse;
      expect(invite.inviteId).toBeTruthy();

      const pendingStatus = await app.inject({
        method: "GET",
        url: `/api/auth/admin-invite/${invite.inviteId}/status`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(pendingStatus.statusCode).toBe(200);
      expect(pendingStatus.json()).toEqual({ state: "pending" });

      const inviteToken = new URL(invite.inviteUrl).searchParams.get("invite") ?? "";
      const enrollRes = await app.inject({
        method: "POST",
        url: "/pair/api/admin/enroll",
        payload: { invite: inviteToken },
      });
      expect(enrollRes.statusCode).toBe(201);

      const consumedStatus = await app.inject({
        method: "GET",
        url: `/api/auth/admin-invite/${invite.inviteId}/status`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(consumedStatus.statusCode).toBe(200);
      expect(consumedStatus.json()).toEqual({ state: "consumed" });

      const okOnboard = await app.inject({
        method: "POST",
        url: "/api/auth/device-gate/complete-onboarding",
        headers: { authorization: `Bearer ${token}` },
        payload: { pinless: true },
      });
      expect(okOnboard.statusCode).toBe(200);
      expect((okOnboard.json() as { device: { name: string } }).device.name).toBe("車載ブラウザ");
      const setCookies = Array.isArray(okOnboard.headers["set-cookie"])
        ? okOnboard.headers["set-cookie"].map(String)
        : [String(okOnboard.headers["set-cookie"])];
      expect(
        setCookies.some((c) => c.startsWith("tesroid_device=") && c.includes("HttpOnly")),
      ).toBe(true);
      expect(setCookies.some((c) => c.startsWith("tesroid_trust=") && c.includes("HttpOnly"))).toBe(
        true,
      );
      expect(container.deviceAuth.isGateEnabled()).toBe(true);
      expect(container.deviceAuth.getGateStatus()).toEqual({
        enabled: true,
        adminCount: 1,
        carCount: 1,
      });
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 07 AC-26 /pair/・/pair/admin/ のガイド・URL コピー/共有・ON/OFF 操作の車載画面一元化", () => {
  it("renders bookmark copy/share controls and notices without ON/OFF controls on /pair/admin/, and shows /pair/admin/ URL on /pair/", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac26-ui-");
    const container = createAppContainer(makeEnv(dataDir, path.join(dataDir, "dist")), {
      clock: new FakeClock(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const carRes = await app.inject({ method: "GET", url: "/pair/" });
      expect(carRes.body).toContain("デバイス認証");
      expect(carRes.body).toContain("/pair/admin/");

      const adminRes = await app.inject({ method: "GET", url: "/pair/admin/" });
      expect(adminRes.body).toContain("管理 URL をコピー");
      expect(adminRes.body).toContain("共有 / ブックマーク");
      expect(adminRes.body).toContain("固定ドメイン");
      expect(adminRes.body).toContain("device-auth.json");
      expect(adminRes.body).not.toContain("gate-toggle");
      expect(adminRes.body).not.toContain("gate-on-confirm");
      expect(adminRes.body).not.toContain("gate-off-confirm");
      expect(adminRes.body).not.toMatch(/\bconfirm\s*\(/);
      expect(adminRes.body).not.toMatch(/\blocalStorage\b/);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 07 AC-29 /pair/admin/ の初回限定ブックマーク案内・ホーム画面非対応明記・状態カード廃止", () => {
  it("hides bookmark guide by default, removes Home Screen add guidance and gate-box, and keeps refresh button near heading", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac29-ui-");
    const container = createAppContainer(makeEnv(dataDir, path.join(dataDir, "dist")), {
      clock: new FakeClock(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const adminRes = await app.inject({ method: "GET", url: "/pair/admin/" });
      expect(adminRes.body).toMatch(/<section id="bookmark-guide"[^>]*\bhidden\b/);
      expect(adminRes.body).not.toContain("ホーム画面に追加」");
      expect(adminRes.body).toContain("非対応");
      expect(adminRes.body).toContain("Cookie 領域が標準ブラウザと分離");
      expect(adminRes.body).not.toContain('id="gate-box"');
      expect(adminRes.body).not.toContain('id="gate-badge"');
      expect(adminRes.body).toContain('id="refresh-btn"');
      expect(adminRes.body).toContain("bookmarkGuideEl.hidden = false");
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 01 AC-29 デバイス認証 OFF 時の全登録端末・Cookie・PIN 省略の完全初期化", () => {
  it("resets all devices, pending pairings/invites, cookieSecret, and PIN-less trust on OFF via main route and removes PUT /pair/api/admin/gate", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac29-");
    const clock = new FakeClock(Date.parse("2026-12-27T04:00:00.000Z"));
    const logger = new RecordingLogger();
    const container = createAppContainer(makeEnv(dataDir, path.join(dataDir, "dist")), {
      clock,
      logger,
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const token = await setupWithPrimaryToken(app, "1234");
      const { adminCookie } = await enrollAdminAndEnableGate(app, token, "1234");

      const removedAdminGate = await app.inject({
        method: "PUT",
        url: "/pair/api/admin/gate",
        headers: { cookie: adminCookie },
        payload: { enabled: false },
      });
      expect(removedAdminGate.statusCode).toBe(404);
      expect(container.deviceAuth.isGateEnabled()).toBe(true);

      const pendingPairing = (
        await app.inject({ method: "POST", url: "/pair/api/start" })
      ).json() as {
        id: string;
      };
      const pendingInvite = (
        await app.inject({
          method: "POST",
          url: "/api/auth/admin-invite",
          headers: { authorization: `Bearer ${token}` },
        })
      ).json() as AdminInviteResponse;
      const pendingInviteToken = new URL(pendingInvite.inviteUrl).searchParams.get("invite") ?? "";

      const offMain = await app.inject({
        method: "PUT",
        url: "/api/auth/device-gate",
        headers: { authorization: `Bearer ${token}` },
        payload: { enabled: false },
      });
      expect(offMain.statusCode).toBe(200);
      expect(offMain.json()).toEqual({ enabled: false, adminCount: 0, carCount: 0 });
      const mainCookies = Array.isArray(offMain.headers["set-cookie"])
        ? offMain.headers["set-cookie"].map(String)
        : [String(offMain.headers["set-cookie"])];
      expect(
        mainCookies.some((c) => c.startsWith("tesroid_device=") && c.includes("Max-Age=0")),
      ).toBe(true);
      expect(
        mainCookies.some((c) => c.startsWith("tesroid_trust=") && c.includes("Max-Age=0")),
      ).toBe(true);

      // Pending pairing & invite cleared, old admin cookie rejected.
      expect(
        (await app.inject({ method: "GET", url: `/pair/api/status/${pendingPairing.id}` })).json(),
      ).toEqual({ state: "unknown" });
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/pair/api/admin/enroll",
            payload: { invite: pendingInviteToken },
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: "GET",
            url: "/pair/api/admin/state",
            headers: { cookie: adminCookie },
          })
        ).statusCode,
      ).toBe(401);
      expect(
        logger.entries.some(
          (e) =>
            e.event === "device_pairing_lifecycle" && e.fields.action === "gate_disabled_reset",
        ),
      ).toBe(true);
    } finally {
      await app.close();
      await container.dispose();
    }
  });

  it("keeps PIN-less login disabled when enabled is false even if residual trust data remains in device-auth.json", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac29-legacy-");
    const clock = new FakeClock(Date.parse("2026-12-27T04:00:00.000Z"));
    const container = createAppContainer(makeEnv(dataDir, path.join(dataDir, "dist")), { clock });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const token = await setupWithPrimaryToken(app, "1234");
      const invite = (
        await app.inject({
          method: "POST",
          url: "/api/auth/admin-invite",
          headers: { authorization: `Bearer ${token}` },
        })
      ).json() as AdminInviteResponse;
      const inviteToken = new URL(invite.inviteUrl).searchParams.get("invite") ?? "";
      await app.inject({
        method: "POST",
        url: "/pair/api/admin/enroll",
        payload: { invite: inviteToken, name: "Phone" },
      });
      const onboard = await app.inject({
        method: "POST",
        url: "/api/auth/device-gate/complete-onboarding",
        headers: { authorization: `Bearer ${token}` },
        payload: { deviceName: "Car", pinless: true },
      });
      const cookies = Array.isArray(onboard.headers["set-cookie"])
        ? onboard.headers["set-cookie"].map(String)
        : [String(onboard.headers["set-cookie"])];
      const carCookie =
        (cookies.find((c) => c.startsWith("tesroid_device=")) ?? "").split(";")[0] ?? "";
      const trustCookie =
        (cookies.find((c) => c.startsWith("tesroid_trust=")) ?? "").split(";")[0] ?? "";
      const trustToken = trustCookie.slice("tesroid_trust=".length);
      const carDeviceId = (onboard.json() as { device: { id: string } }).device.id;

      // Simulate pre-fix residual state: enabled=false on disk while device & trust hash remain.
      const filePath = path.join(dataDir, "device-auth.json");
      const persisted = JSON.parse(await fs.readFile(filePath, "utf8")) as Record<string, unknown>;
      persisted.enabled = false;
      await fs.writeFile(filePath, JSON.stringify(persisted), "utf8");
      await container.deviceAuth.load();

      const status = (
        await app.inject({
          method: "GET",
          url: "/api/status",
          headers: { cookie: `${carCookie}; ${trustCookie}` },
        })
      ).json() as { devicePinlessEligible?: boolean };
      expect(status.devicePinlessEligible).toBe(false);

      const issueRes = await app.inject({
        method: "POST",
        url: "/api/auth/trust",
        headers: { authorization: `Bearer ${token}`, cookie: carCookie },
        payload: {},
      });
      expect(issueRes.statusCode).toBe(200);
      expect(issueRes.json()).toEqual({ ok: true, issued: false });
      expect(container.deviceAuth.verifyDeviceTrust(carDeviceId, trustToken)).toBe(false);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 01 AC-30 オンボーディング途中キャンセル時の半端登録管理スマホ・未使用招待の即時破棄", () => {
  it("purges half-registered admin smartphone, revokes its tesroid_admin cookie, and invalidates unused invite on cancel", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac30-");
    const clock = new FakeClock(Date.parse("2026-12-27T04:00:00.000Z"));
    const container = createAppContainer(makeEnv(dataDir, path.join(dataDir, "dist")), { clock });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const token = await setupWithPrimaryToken(app, "1234");
      const invite1 = (
        await app.inject({
          method: "POST",
          url: "/api/auth/admin-invite",
          headers: { authorization: `Bearer ${token}` },
        })
      ).json() as AdminInviteResponse;
      const invite1Token = new URL(invite1.inviteUrl).searchParams.get("invite") ?? "";
      const enrollRes = await app.inject({
        method: "POST",
        url: "/pair/api/admin/enroll",
        payload: { invite: invite1Token, name: "Provisional Phone" },
      });
      expect(enrollRes.statusCode).toBe(201);
      const adminCookie = extractCookiePair(enrollRes.headers["set-cookie"]);
      expect(container.deviceAuth.getGateStatus()).toEqual({
        enabled: false,
        adminCount: 1,
        carCount: 0,
      });

      const unusedInvite = (
        await app.inject({
          method: "POST",
          url: "/api/auth/admin-invite",
          headers: { authorization: `Bearer ${token}` },
        })
      ).json() as AdminInviteResponse;
      const unusedToken = new URL(unusedInvite.inviteUrl).searchParams.get("invite") ?? "";

      const cancelRes = await app.inject({
        method: "PUT",
        url: "/api/auth/device-gate",
        headers: { authorization: `Bearer ${token}` },
        payload: { enabled: false },
      });
      expect(cancelRes.statusCode).toBe(200);
      expect(cancelRes.json()).toEqual({ enabled: false, adminCount: 0, carCount: 0 });
      expect(
        (
          await app.inject({
            method: "GET",
            url: "/pair/api/admin/state",
            headers: { cookie: adminCookie },
          })
        ).statusCode,
      ).toBe(401);
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/pair/api/admin/enroll",
            payload: { invite: unusedToken },
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 07 AC-25 /pair/・/pair/admin/ のタッチ専用・localStorage 不使用", () => {
  it("serves touch-only /pair/ and /pair/admin/ HTML with zero <video>, localStorage, prompt/confirm, or keydown handlers", async () => {
    const dataDir = await makeTempDir("tesroid-gate-ac25-ui-");
    const container = createAppContainer(makeEnv(dataDir, path.join(dataDir, "dist")), {
      clock: new FakeClock(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      for (const url of ["/pair/", "/pair/admin/"]) {
        const res = await app.inject({ method: "GET", url });
        expect(res.statusCode).toBe(200);
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.body).not.toMatch(/<video\b/i);
        expect(res.body).not.toMatch(/\blocalStorage\b/);
        expect(res.body).not.toMatch(/\b(?:prompt|confirm)\s*\(/);
        expect(res.body).not.toMatch(/\bkeydown\b/i);
        if (url === "/pair/admin/") {
          expect(res.body).toContain("document.activeElement");
        }
      }
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});
