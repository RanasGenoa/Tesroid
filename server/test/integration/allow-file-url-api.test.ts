import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PublicAppSettings, SystemStatusResponse } from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import { SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import { FakeClock } from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDataDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-allow-file-int-"));
  tempDirs.push(dir);
  return dir;
}

function makeEnv(dataDir: string, allowFileUrl: boolean): ServerEnvConfig {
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
    clientDistPath: path.resolve(dataDir, "client-dist-unused"),
    bufferHoldExpireMinutes: SERVER_ENV_DEFAULTS.bufferHoldExpireMinutes,
    playbackBufferSeconds: SERVER_ENV_DEFAULTS.playbackBufferSeconds,
    playbackBufferMaxBytes: SERVER_ENV_DEFAULTS.playbackBufferMaxBytes,
    allowFileUrl,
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

describe("Server API integration: ALLOW_FILE_URL status & settings persistence", () => {
  it("exposes allowFileUrl=false in /api/status and rejects file:// favorites on PUT /api/settings when disabled", async () => {
    const dataDir = await makeTempDataDir();
    const container = createAppContainer(makeEnv(dataDir, false), { clock: new FakeClock() });
    await container.coordinator.initialize();
    const app = await createHttpServer(container);

    try {
      const statusRes = await app.inject({ method: "GET", url: "/api/status" });
      expect(statusRes.statusCode).toBe(200);
      expect((statusRes.json() as SystemStatusResponse).allowFileUrl).toBe(false);

      await app.inject({
        method: "POST",
        url: "/api/setup",
        payload: { pin: "1234", timezone: "Asia/Tokyo" },
      });
      const verifyRes = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        payload: { pin: "1234" },
      });
      const token = (verifyRes.json() as { token: string }).token;

      const putRes = await app.inject({
        method: "PUT",
        url: "/api/settings",
        headers: { authorization: `Bearer ${token}` },
        payload: {
          favorites: [{ id: "nas", title: "NAS", url: "file:///media/player.html", isHome: true }],
        },
      });
      expect(putRes.statusCode).toBe(400);
    } finally {
      await app.close();
      await container.dispose();
    }
  });

  it("exposes allowFileUrl=true in /api/status, persists valid file:// favorites across reload, and still rejects unsafe schemes", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock();
    const container = createAppContainer(makeEnv(dataDir, true), { clock });
    await container.coordinator.initialize();
    const app = await createHttpServer(container);

    try {
      const statusRes = await app.inject({ method: "GET", url: "/api/status" });
      expect(statusRes.statusCode).toBe(200);
      expect((statusRes.json() as SystemStatusResponse).allowFileUrl).toBe(true);

      await app.inject({
        method: "POST",
        url: "/api/setup",
        payload: { pin: "1234", timezone: "Asia/Tokyo" },
      });
      const verifyRes = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        payload: { pin: "1234" },
      });
      const token = (verifyRes.json() as { token: string }).token;

      const fileFavorites = [
        { id: "nas", title: "NAS Media", url: "file:///media/player.html", isHome: true },
      ];
      const putValid = await app.inject({
        method: "PUT",
        url: "/api/settings",
        headers: { authorization: `Bearer ${token}` },
        payload: { favorites: fileFavorites },
      });
      expect(putValid.statusCode).toBe(200);
      expect((putValid.json() as PublicAppSettings).favorites).toEqual(fileFavorites);

      for (const unsafeUrl of ["javascript:alert(1)", "chrome://settings", "data:text/html,hi"]) {
        const putUnsafe = await app.inject({
          method: "PUT",
          url: "/api/settings",
          headers: { authorization: `Bearer ${token}` },
          payload: {
            favorites: [{ id: "bad", title: "Bad", url: unsafeUrl, isHome: true }],
          },
        });
        expect(putUnsafe.statusCode).toBe(400);
      }
    } finally {
      await app.close();
      await container.dispose();
    }

    // Verify persistence across server restart with ALLOW_FILE_URL=true
    const restarted = createAppContainer(makeEnv(dataDir, true), { clock });
    await restarted.coordinator.initialize();
    try {
      expect(restarted.settings.getCurrent().favorites).toEqual([
        { id: "nas", title: "NAS Media", url: "file:///media/player.html", isHome: true },
      ]);
    } finally {
      await restarted.dispose();
    }
  });
});
