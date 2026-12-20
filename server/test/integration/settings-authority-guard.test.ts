import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type PublicAppSettings, WS_CLOSE_CODE, type WsCloseCode } from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import type { SessionTransportPort } from "../../src/domains/session/ports.js";
import { SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import { FakeClock } from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDataDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-settings-authz-"));
  tempDirs.push(dir);
  return dir;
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
    clientDistPath: path.resolve(dataDir, "client-dist-unused"),
    bufferHoldExpireMinutes: SERVER_ENV_DEFAULTS.bufferHoldExpireMinutes,
    playbackBufferSeconds: SERVER_ENV_DEFAULTS.playbackBufferSeconds,
    playbackBufferMaxBytes: SERVER_ENV_DEFAULTS.playbackBufferMaxBytes,
    allowFileUrl: SERVER_ENV_DEFAULTS.allowFileUrl,
  };
}

function createFakeTransport(id: string): SessionTransportPort {
  return {
    id,
    sendBinary: () => {},
    getBufferedAmount: () => 0,
    close: (_code: WsCloseCode, _reason?: string) => {},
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

describe("仕様 02 AC-13 (セカンダリ端末による設定更新・完全リセットの 403 拒否と代理プライマリ昇格後の許可)", () => {
  it("セカンダリトークンの PUT /api/settings（PIN 変更含む）と factory-reset を 403 で拒否し、GET /api/settings と ACTING_PRIMARY 昇格後の PUT を許可する", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock(1_700_000_000_000);
    const container = createAppContainer(makeEnv(dataDir), { clock });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const setupRes = await app.inject({
        method: "POST",
        url: "/api/setup",
        payload: { pin: "1234" },
      });
      expect(setupRes.statusCode).toBe(200);

      // 未認証は 401
      const unauthPut = await app.inject({
        method: "PUT",
        url: "/api/settings",
        payload: { stream: { fps: 60 } },
      });
      expect(unauthPut.statusCode).toBe(401);

      const pAuth = await container.session.authenticatePrimaryPin(
        createFakeTransport("ws-p"),
        "1234",
      );
      expect(pAuth.ok).toBe(true);
      if (!pAuth.ok) {
        return;
      }
      const sAuth = await container.session.authenticateSecondaryPin(
        createFakeTransport("ws-s"),
        "1234",
      );
      expect(sAuth.ok).toBe(true);
      if (!sAuth.ok) {
        return;
      }

      const primaryToken = pAuth.session.token;
      const secondaryToken = sAuth.session.token;

      // セカンダリの GET /api/settings は 200 で許可
      const secGet = await app.inject({
        method: "GET",
        url: "/api/settings",
        headers: { authorization: `Bearer ${secondaryToken}` },
      });
      expect(secGet.statusCode).toBe(200);
      const initialFps = (secGet.json() as PublicAppSettings).stream.fps;

      // セカンダリの PUT /api/settings（通常設定・PIN 変更）は 403 FORBIDDEN_SECONDARY
      const secPutStream = await app.inject({
        method: "PUT",
        url: "/api/settings",
        headers: { authorization: `Bearer ${secondaryToken}` },
        payload: { stream: { fps: 60 } },
      });
      expect(secPutStream.statusCode).toBe(403);
      expect(secPutStream.json()).toMatchObject({ code: "FORBIDDEN_SECONDARY" });

      const secPutPin = await app.inject({
        method: "PUT",
        url: "/api/settings",
        headers: { authorization: `Bearer ${secondaryToken}` },
        payload: { pin: "5678" },
      });
      expect(secPutPin.statusCode).toBe(403);
      expect(secPutPin.json()).toMatchObject({ code: "FORBIDDEN_SECONDARY" });

      // セカンダリの POST /api/system/factory-reset も 403 FORBIDDEN_SECONDARY
      const secReset = await app.inject({
        method: "POST",
        url: "/api/system/factory-reset",
        headers: { authorization: `Bearer ${secondaryToken}` },
        payload: { pin: "1234" },
      });
      expect(secReset.statusCode).toBe(403);
      expect(secReset.json()).toMatchObject({ code: "FORBIDDEN_SECONDARY" });

      // 設定も PIN もプライマリトークンも改ざんされていない
      expect(container.settings.getCurrent().stream.fps).toBe(initialFps);
      expect(container.auth.verifyToken(primaryToken)).not.toBeNull();

      // プライマリが明示切断しセカンダリが ACTING_PRIMARY へ昇格すると PUT /api/settings が許可される
      const disconnect = container.session.handleDisconnect("ws-p", WS_CLOSE_CODE.NORMAL);
      expect(disconnect.promotedSessionId).toBe("ws-s");

      const actingPut = await app.inject({
        method: "PUT",
        url: "/api/settings",
        headers: { authorization: `Bearer ${secondaryToken}` },
        payload: { stream: { fps: 60 } },
      });
      expect(actingPut.statusCode).toBe(200);
      expect((actingPut.json() as PublicAppSettings).stream.fps).toBe(60);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});
