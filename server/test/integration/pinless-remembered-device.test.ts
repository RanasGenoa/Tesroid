import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type AdminInviteResponse,
  CHANNEL_ID,
  decodeServerControlFrame,
  encodeAuthFrame,
  type ServerControlMessage,
  STREAM_EPOCH_INITIAL,
  type SystemStatusResponse,
} from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createAppContainer } from "../../src/app/container.js";
import type { BrowserControlPort } from "../../src/domains/browser/ports.js";
import type { EncoderControlPort } from "../../src/domains/encoder/ports.js";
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

function makeFakeBrowser(): BrowserControlPort {
  return {
    start: async () => {},
    stop: async () => {},
    freezeTree: async () => {},
    resumeTree: async () => {},
    restartBrowser: async () => {},
    setMonitoringPaused: () => {},
    getCurrentPageInfo: () => ({ url: null, title: null }),
    navigate: async () => {},
    goBack: async () => {},
    goForward: async () => {},
    reload: async () => {},
    toggleFullscreen: async () => {},
    setDisplayScale: async () => {},
    applyUserAgentSettings: async () => {},
    resizeViewport: async () => {},
    getCurrentViewport: () => ({ width: 1280, height: 720 }),
    injectTouch: async () => {},
    injectText: async () => {},
    injectKey: async () => {},
  };
}

function makeFakeEncoder(): EncoderControlPort {
  let epoch = STREAM_EPOCH_INITIAL;
  return {
    ensureDualRunning: async () => {},
    stopAll: async () => {},
    advanceEpochAndResetClock: () => {
      epoch += 1;
      return epoch;
    },
    pauseWithTimelineComp: async () => {},
    clearTimelineComp: () => {},
    getCurrentEpoch: () => epoch,
    detectBackend: async () => ({
      backend: "vaapi",
      vaapiDevice: null,
      vaapiDriver: null,
      reason: "fake",
    }),
    getActiveBackend: () => "vaapi",
    getRenderNode: () => null,
    getVaapiDriver: () => null,
    getHealthStatus: () => ({
      running: false,
      backend: "vaapi",
      mode: "auto",
      compressionLevel: 7,
      x264Preset: null,
      vaapiDriver: null,
      lastFallbackReason: null,
      lastFallbackAt: null,
      captureResolution: { width: 1280, height: 720 },
      encodeResolution: { width: 1280, height: 720 },
    }),
    reconfigureDimensions: async () => {},
    applySettingsUpdate: async () => {},
    restartVideoOnly: async () => {},
    restartAudioOnly: async () => {},
    reemitCachedAudioConfig: () => {},
    subscribePackets: () => () => {},
  };
}

function makeEnv(dataDir: string): ServerEnvConfig {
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
    clientDistPath: path.join(dataDir, "dist"),
    bufferHoldExpireMinutes: SERVER_ENV_DEFAULTS.bufferHoldExpireMinutes,
    playbackBufferSeconds: SERVER_ENV_DEFAULTS.playbackBufferSeconds,
    playbackBufferMaxBytes: SERVER_ENV_DEFAULTS.playbackBufferMaxBytes,
    allowFileUrl: false,
  };
}

function extractSetCookies(header: string | string[] | undefined): string[] {
  if (header === undefined) return [];
  return Array.isArray(header) ? header.map(String) : [String(header)];
}

function findCookieRaw(header: string | string[] | undefined, name: string): string | undefined {
  return extractSetCookies(header).find((entry) => entry.startsWith(`${name}=`));
}

function cookiePair(raw: string): string {
  return raw.split(";")[0] ?? "";
}

async function setupWithPinlessCar(
  app: ReturnType<typeof createHttpServer>,
  pin = "1234",
): Promise<{
  primaryToken: string;
  adminCookie: string;
  carDeviceId: string;
  carCookie: string;
}> {
  await app.inject({ method: "POST", url: "/api/setup", payload: { pin } });
  const verify = await app.inject({ method: "POST", url: "/api/auth/verify", payload: { pin } });
  const primaryToken = (verify.json() as { token: string }).token;

  const invite = (
    await app.inject({
      method: "POST",
      url: "/api/auth/admin-invite",
      headers: { authorization: `Bearer ${primaryToken}` },
    })
  ).json() as AdminInviteResponse;
  const inviteToken = new URL(invite.inviteUrl).searchParams.get("invite") ?? "";
  const enroll = await app.inject({
    method: "POST",
    url: "/pair/api/admin/enroll",
    payload: { invite: inviteToken, name: "Phone" },
  });
  const adminRaw = findCookieRaw(enroll.headers["set-cookie"], "tesroid_admin");
  if (!adminRaw) throw new Error("Missing admin cookie");
  const adminCookie = cookiePair(adminRaw);

  const onboard = await app.inject({
    method: "POST",
    url: "/api/auth/device-gate/complete-onboarding",
    headers: { authorization: `Bearer ${primaryToken}` },
    payload: { deviceName: "Onboarding Car", pinless: false },
  });
  expect(onboard.statusCode).toBe(200);

  const started = (await app.inject({ method: "POST", url: "/pair/api/start" })).json() as {
    id: string;
  };
  const approved = await app.inject({
    method: "POST",
    url: `/pair/api/admin/pairings/${started.id}/approve`,
    headers: { cookie: adminCookie },
    payload: { name: "Model Y", pinless: true },
  });
  const carDeviceId = (approved.json() as { device: { id: string } }).device.id;
  const status = await app.inject({ method: "GET", url: `/pair/api/status/${started.id}` });
  const carRaw = findCookieRaw(status.headers["set-cookie"], "tesroid_device");
  if (!carRaw) throw new Error("Missing car device cookie");

  return { primaryToken, adminCookie, carDeviceId, carCookie: cookiePair(carRaw) };
}

async function sendDeviceAuthOverWs(
  port: number,
  cookieHeader: string,
  kind: "DEVICE" | "SECONDARY_DEVICE" = "DEVICE",
  holdOpenMs = 0,
): Promise<{ msg: ServerControlMessage; close: () => void }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { cookie: cookieHeader },
    });
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("WS device auth timeout"));
    }, 5_000);
    ws.on("open", () => {
      ws.send(encodeAuthFrame({ kind }));
    });
    ws.on("message", (data) => {
      const buf = Buffer.isBuffer(data)
        ? new Uint8Array(data)
        : new Uint8Array(data as ArrayBuffer);
      if (buf[0] !== CHANNEL_ID.CONTROL_RESPONSE) return;
      const msg = decodeServerControlFrame(buf);
      if (msg.type === "AUTH_OK" || msg.type === "AUTH_FAILED") {
        clearTimeout(timer);
        if (holdOpenMs <= 0) {
          ws.close();
          resolve({ msg, close: () => {} });
        } else {
          resolve({ msg, close: () => ws.close() });
        }
      }
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("仕様 01 AC-26 2 鍵 HttpOnly Cookie による PIN 省略ログインと PIN 変更時全失効", () => {
  it("issues HttpOnly Secure SameSite=Strict tesroid_trust cookie, authenticates WS DEVICE without PIN, and revokes all trust tokens on PIN change", async () => {
    const dataDir = await makeTempDir("tesroid-pinless-ac26-");
    const container = createAppContainer(makeEnv(dataDir), {
      clock: new FakeClock(),
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected numeric server address");
    }

    try {
      const { primaryToken, carCookie } = await setupWithPinlessCar(app, "1234");

      // Issue trust cookie via POST /api/auth/trust and preserve refreshed tesroid_device cookie.
      const trustRes = await app.inject({
        method: "POST",
        url: "/api/auth/trust",
        headers: {
          authorization: `Bearer ${primaryToken}`,
          cookie: carCookie,
        },
        payload: {},
      });
      expect(trustRes.statusCode).toBe(200);
      expect(trustRes.json()).toEqual({ ok: true, issued: true });
      const trustRaw = findCookieRaw(trustRes.headers["set-cookie"], "tesroid_trust");
      expect(trustRaw).toBeDefined();
      expect(trustRaw).toContain("HttpOnly");
      expect(trustRaw).toContain("Secure");
      expect(trustRaw).toContain("SameSite=Strict");
      expect(findCookieRaw(trustRes.headers["set-cookie"], "tesroid_device")).toBeDefined();
      const trustCookie = cookiePair(trustRaw ?? "");

      const eligibleStatus = (
        await app.inject({
          method: "GET",
          url: "/api/status",
          headers: { cookie: `${carCookie}; ${trustCookie}` },
        })
      ).json() as SystemStatusResponse;
      expect(eligibleStatus.devicePinlessEligible).toBe(true);

      const ineligibleStatus = (
        await app.inject({ method: "GET", url: "/api/status", headers: { cookie: carCookie } })
      ).json() as SystemStatusResponse;
      expect(ineligibleStatus.devicePinlessEligible).toBe(false);

      // WS DEVICE authentication succeeds without PIN.
      const { msg: okMsg } = await sendDeviceAuthOverWs(
        address.port,
        `${carCookie}; ${trustCookie}`,
      );
      expect(okMsg.type).toBe("AUTH_OK");
      if (okMsg.type !== "AUTH_OK") return;
      expect(okMsg.role).toBe("PRIMARY");

      // Changing PIN revokes all remembered trust tokens immediately.
      const pinChange = await app.inject({
        method: "PUT",
        url: "/api/settings",
        headers: { authorization: `Bearer ${okMsg.token}` },
        payload: { pin: "5678" },
      });
      expect(pinChange.statusCode).toBe(200);

      const { msg: failMsg } = await sendDeviceAuthOverWs(
        address.port,
        `${carCookie}; ${trustCookie}`,
      );
      expect(failMsg).toEqual({
        type: "AUTH_FAILED",
        reason: "DEVICE_NOT_TRUSTED",
        remainingAttempts: null,
      });
      expect(container.auth.getLockoutStatus().consecutiveFailures).toBe(0);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 01 AC-27 端末別 pinless 切替による PIN 必須化", () => {
  it("rejects WS DEVICE auth with DEVICE_NOT_TRUSTED and null remainingAttempts after toggling pinless to false", async () => {
    const dataDir = await makeTempDir("tesroid-pinless-ac27-");
    const container = createAppContainer(makeEnv(dataDir), {
      clock: new FakeClock(),
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected numeric server address");
    }

    try {
      const { adminCookie, carDeviceId, carCookie } = await setupWithPinlessCar(app, "1234");
      const verifyRes = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        headers: { cookie: carCookie },
        payload: { pin: "1234" },
      });
      const trustRaw = findCookieRaw(verifyRes.headers["set-cookie"], "tesroid_trust");
      expect(trustRaw).toBeDefined();
      const trustCookie = cookiePair(trustRaw ?? "");

      const disablePinless = await app.inject({
        method: "PATCH",
        url: `/pair/api/admin/devices/${carDeviceId}`,
        headers: { cookie: adminCookie },
        payload: { pinless: false },
      });
      expect(disablePinless.statusCode).toBe(200);

      const { msg: failMsg } = await sendDeviceAuthOverWs(
        address.port,
        `${carCookie}; ${trustCookie}`,
      );
      expect(failMsg).toEqual({
        type: "AUTH_FAILED",
        reason: "DEVICE_NOT_TRUSTED",
        remainingAttempts: null,
      });
      expect(container.auth.getLockoutStatus().consecutiveFailures).toBe(0);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 08 AC-12 device_trust_lifecycle の機密・IP 非出力", () => {
  it("logs issued, verified, rejected, and revoked_all without leaking PIN, tokens, cookies, or IPs", async () => {
    const dataDir = await makeTempDir("tesroid-pinless-ac12-");
    const logger = new RecordingLogger();
    const container = createAppContainer(makeEnv(dataDir), {
      clock: new FakeClock(),
      logger,
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected numeric server address");
    }

    try {
      const { adminCookie, carDeviceId, carCookie } = await setupWithPinlessCar(app, "9876");
      const verifyRes = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        remoteAddress: "203.0.113.42",
        headers: { cookie: carCookie },
        payload: { pin: "9876" },
      });
      const primaryToken = (verifyRes.json() as { token: string }).token;
      const trustRaw = findCookieRaw(verifyRes.headers["set-cookie"], "tesroid_trust") ?? "";
      const trustCookie = cookiePair(trustRaw);
      const trustSecret = trustCookie.slice("tesroid_trust=".length);

      await sendDeviceAuthOverWs(address.port, `${carCookie}; ${trustCookie}`);
      await sendDeviceAuthOverWs(address.port, `${carCookie}; tesroid_trust=invalid-token-value`);
      await app.inject({
        method: "PUT",
        url: "/api/settings",
        remoteAddress: "203.0.113.42",
        headers: { authorization: `Bearer ${primaryToken}` },
        payload: { pin: "4321" },
      });
      // Re-issue a trust token under the new PIN, then disable pinless to emit "revoked".
      await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        remoteAddress: "203.0.113.42",
        headers: { cookie: carCookie },
        payload: { pin: "4321" },
      });
      await app.inject({
        method: "PATCH",
        url: `/pair/api/admin/devices/${carDeviceId}`,
        headers: { cookie: adminCookie },
        payload: { pinless: false },
      });

      const events = logger.entries.filter((e) => e.event === "device_trust_lifecycle");
      expect(events.map((e) => e.fields.action)).toEqual([
        "issued",
        "verified",
        "rejected",
        "revoked_all",
        "issued",
        "revoked",
      ]);
      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain("9876");
      expect(serialized).not.toContain("4321");
      expect(serialized).not.toContain(primaryToken);
      expect(serialized).not.toContain(trustSecret);
      expect(serialized).not.toContain(carDeviceId);
      expect(serialized).not.toContain("203.0.113.42");
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 01 AC-31 POST /api/auth/verify-device による無 PIN トークン発行と未信頼時の非消費フォールバック", () => {
  it("issues a PRIMARY Bearer token bound to the deviceId for trusted cookies and returns 401 DEVICE_NOT_TRUSTED without consuming attempts otherwise", async () => {
    const dataDir = await makeTempDir("tesroid-pinless-ac31-");
    const container = createAppContainer(makeEnv(dataDir), {
      clock: new FakeClock(),
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const { carCookie } = await setupWithPinlessCar(app, "1234");
      const verifyRes = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        headers: { cookie: carCookie },
        payload: { pin: "1234" },
      });
      const trustCookie = cookiePair(
        findCookieRaw(verifyRes.headers["set-cookie"], "tesroid_trust") ?? "",
      );

      const untrustedRes = await app.inject({
        method: "POST",
        url: "/api/auth/verify-device",
        headers: { cookie: carCookie },
        payload: {},
      });
      expect(untrustedRes.statusCode).toBe(401);
      expect(untrustedRes.headers["cache-control"]).toBe("no-store");
      expect(untrustedRes.json()).toMatchObject({ ok: false, code: "DEVICE_NOT_TRUSTED" });
      expect(container.auth.getLockoutStatus().consecutiveFailures).toBe(0);

      const okRes = await app.inject({
        method: "POST",
        url: "/api/auth/verify-device",
        headers: { cookie: `${carCookie}; ${trustCookie}` },
        payload: {},
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.headers["cache-control"]).toBe("no-store");
      const body = okRes.json() as { ok: boolean; token: string; role: string };
      expect(body.ok).toBe(true);
      expect(body.role).toBe("PRIMARY");

      const settingsRes = await app.inject({
        method: "GET",
        url: "/api/settings",
        headers: { authorization: `Bearer ${body.token}` },
      });
      expect(settingsRes.statusCode).toBe(200);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 01 AC-32 WS SECONDARY_DEVICE による無 PIN セカンダリ接続と未信頼時フォールバック", () => {
  it("authenticates as SECONDARY_STANDBY when no primary is active, SECONDARY_STREAMING when primary is active, and rejects untrusted cookies without consuming attempts", async () => {
    const dataDir = await makeTempDir("tesroid-pinless-ac32-");
    const container = createAppContainer(makeEnv(dataDir), {
      clock: new FakeClock(),
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected numeric server address");
    }

    try {
      const { carCookie } = await setupWithPinlessCar(app, "1234");
      const verifyRes = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        headers: { cookie: carCookie },
        payload: { pin: "1234" },
      });
      const trustCookie = cookiePair(
        findCookieRaw(verifyRes.headers["set-cookie"], "tesroid_trust") ?? "",
      );

      const { msg: untrustedMsg } = await sendDeviceAuthOverWs(
        address.port,
        carCookie,
        "SECONDARY_DEVICE",
      );
      expect(untrustedMsg).toEqual({
        type: "AUTH_FAILED",
        reason: "DEVICE_NOT_TRUSTED",
        remainingAttempts: null,
      });
      expect(container.auth.getLockoutStatus().consecutiveFailures).toBe(0);

      const { msg: standbyMsg } = await sendDeviceAuthOverWs(
        address.port,
        `${carCookie}; ${trustCookie}`,
        "SECONDARY_DEVICE",
      );
      expect(standbyMsg.type).toBe("AUTH_OK");
      if (standbyMsg.type === "AUTH_OK") {
        expect(standbyMsg.role).toBe("SECONDARY_STANDBY");
      }

      const primary = await sendDeviceAuthOverWs(
        address.port,
        `${carCookie}; ${trustCookie}`,
        "DEVICE",
        1_000,
      );
      try {
        expect(primary.msg.type).toBe("AUTH_OK");
        const { msg: streamingMsg } = await sendDeviceAuthOverWs(
          address.port,
          `${carCookie}; ${trustCookie}`,
          "SECONDARY_DEVICE",
        );
        expect(streamingMsg.type).toBe("AUTH_OK");
        if (streamingMsg.type === "AUTH_OK") {
          expect(streamingMsg.role).toBe("SECONDARY_STREAMING");
        }
      } finally {
        primary.close();
      }
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});
