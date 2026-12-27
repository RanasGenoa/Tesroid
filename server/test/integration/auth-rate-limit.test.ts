import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import {
  SERVER_ENV_DEFAULTS,
  type ServerEnvConfig,
  type TrustProxyMode,
} from "../../src/infra/env.js";
import type { ServerLogEvent, ServerLogFields, StructuredLogger } from "../../src/infra/logger.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import { FakeClock } from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDataDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-rate-limit-"));
  tempDirs.push(dir);
  return dir;
}

class RecordingLogger implements StructuredLogger {
  readonly entries: Array<{ event: ServerLogEvent; fields: ServerLogFields }> = [];

  info(event: ServerLogEvent, fields: ServerLogFields): void {
    this.entries.push({ event, fields });
  }
}

function makeEnv(dataDir: string, trustProxy: TrustProxyMode): ServerEnvConfig {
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
    trustProxy,
    clientDistPath: path.resolve(dataDir, "client-dist-unused"),
    bufferHoldExpireMinutes: SERVER_ENV_DEFAULTS.bufferHoldExpireMinutes,
    playbackBufferSeconds: SERVER_ENV_DEFAULTS.playbackBufferSeconds,
    playbackBufferMaxBytes: SERVER_ENV_DEFAULTS.playbackBufferMaxBytes,
    allowFileUrl: false,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("仕様 01 AC-21 認証 IP レート制限と転送ヘッダー偽装耐性", () => {
  it("returns 429 with Retry-After after 20 attempts ignoring spoofed X-Forwarded-For under TRUST_PROXY=false without mutating lockout count", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock(Date.parse("2026-12-27T01:00:00.000Z"));
    const logger = new RecordingLogger();
    const container = createAppContainer(makeEnv(dataDir, "false"), { clock, logger });
    await container.coordinator.initialize();
    const app = await createHttpServer(container);

    try {
      for (let i = 0; i < 20; i++) {
        const res = await app.inject({
          method: "POST",
          url: "/api/auth/verify",
          remoteAddress: "198.51.100.10",
          headers: { "x-forwarded-for": `203.0.113.${i + 1}` },
          payload: { pin: "" },
        });
        expect(res.statusCode).toBe(400);
      }

      const blocked = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        remoteAddress: "198.51.100.10",
        headers: { "x-forwarded-for": "203.0.113.250" },
        payload: { pin: "9999" },
      });
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
      expect(container.auth.getLockoutStatus().consecutiveFailures).toBe(0);

      clock.advanceByMs(60_000);
      const recovered = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        remoteAddress: "198.51.100.10",
        payload: { pin: "" },
      });
      expect(recovered.statusCode).toBe(400);
    } finally {
      await app.close();
      await container.dispose();
    }
  });

  it("uses rightmost X-Forwarded-For under TRUST_PROXY=loopback, rate-limits /ws upgrades, and keeps metrics loopback exemption fail-closed", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock(Date.parse("2026-12-27T02:00:00.000Z"));
    const logger = new RecordingLogger();
    const container = createAppContainer(makeEnv(dataDir, "loopback"), { clock, logger });
    await container.coordinator.initialize();
    const app = await createHttpServer(container);

    try {
      for (let i = 0; i < 20; i++) {
        const res = await app.inject({
          method: "POST",
          url: "/api/auth/verify",
          remoteAddress: "127.0.0.1",
          headers: { "x-forwarded-for": `203.0.113.${i + 1}, 198.51.100.20` },
          payload: { pin: "" },
        });
        expect(res.statusCode).toBe(400);
      }

      const otherClient = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        remoteAddress: "127.0.0.1",
        headers: { "x-forwarded-for": "198.51.100.21" },
        payload: { pin: "" },
      });
      expect(otherClient.statusCode).toBe(400);

      const wsBlocked = await app.inject({
        method: "GET",
        url: "/ws",
        remoteAddress: "127.0.0.1",
        headers: {
          "x-forwarded-for": "198.51.100.20",
          upgrade: "websocket",
          connection: "Upgrade",
        },
      });
      expect(wsBlocked.statusCode).toBe(429);

      const metricsWithProxyHeader = await app.inject({
        method: "GET",
        url: "/api/metrics/summary",
        remoteAddress: "127.0.0.1",
        headers: { "x-forwarded-for": "198.51.100.20" },
      });
      expect(metricsWithProxyHeader.statusCode).toBe(401);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 08 AC-12 auth_rate_limited の機密・IP 非出力", () => {
  it("emits auth_rate_limited with surface only and omits IP, PIN, and tokens", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock(Date.parse("2026-12-27T03:00:00.000Z"));
    const logger = new RecordingLogger();
    const container = createAppContainer(makeEnv(dataDir, "false"), { clock, logger });
    await container.coordinator.initialize();
    const app = await createHttpServer(container);

    try {
      for (let i = 0; i < 21; i++) {
        await app.inject({
          method: "POST",
          url: "/api/auth/verify",
          remoteAddress: "198.51.100.77",
          payload: { pin: "4321" },
        });
      }

      const rateLimitEvents = logger.entries.filter((e) => e.event === "auth_rate_limited");
      expect(rateLimitEvents).toEqual([
        { event: "auth_rate_limited", fields: { surface: "http_auth" } },
      ]);
      const serialized = JSON.stringify(rateLimitEvents);
      expect(serialized).not.toContain("198.51.100.77");
      expect(serialized).not.toContain("4321");
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});
