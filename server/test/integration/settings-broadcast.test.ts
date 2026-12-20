import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CHANNEL_ID,
  decodeServerControlFrame,
  type PublicAppSettings,
  type ServerControlMessage,
  type WsCloseCode,
} from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import type { SessionTransportPort } from "../../src/domains/session/ports.js";
import { SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import { FakeClock } from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDataDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-settings-broadcast-"));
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

interface RecordingTransport {
  readonly transport: SessionTransportPort;
  readonly controlMessages: ServerControlMessage[];
  readonly closeCodes: WsCloseCode[];
}

function createRecordingTransport(
  id: string,
  options?: { readonly failSend?: boolean },
): RecordingTransport {
  const controlMessages: ServerControlMessage[] = [];
  const closeCodes: WsCloseCode[] = [];
  return {
    controlMessages,
    closeCodes,
    transport: {
      id,
      sendBinary: (data: Uint8Array) => {
        if (options?.failSend) {
          throw new Error("SOCKET_WRITE_FAILED");
        }
        if (data.byteLength > 0 && data[0] === CHANNEL_ID.CONTROL_RESPONSE) {
          controlMessages.push(decodeServerControlFrame(data));
        }
      },
      getBufferedAmount: () => 0,
      close: (code: WsCloseCode, _reason?: string) => {
        closeCodes.push(code);
      },
    },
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

describe("仕様 02 AC-14 (設定更新時の全接続セッションへの SETTINGS_UPDATED ブロードキャスト)", () => {
  it("PUT /api/settings 成功時に認証済みのプライマリおよび全セカンダリへ最新 PublicAppSettings の SETTINGS_UPDATED を配信する", async () => {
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

      const primary = createRecordingTransport("ws-primary");
      const brokenSecondary = createRecordingTransport("ws-secondary-broken", { failSend: true });
      const healthySecondary = createRecordingTransport("ws-secondary-healthy");

      const pAuth = await container.session.authenticatePrimaryPin(primary.transport, "1234");
      expect(pAuth.ok).toBe(true);
      if (!pAuth.ok) {
        return;
      }
      const s1Auth = await container.session.authenticateSecondaryPin(
        brokenSecondary.transport,
        "1234",
      );
      expect(s1Auth.ok).toBe(true);
      const s2Auth = await container.session.authenticateSecondaryPin(
        healthySecondary.transport,
        "1234",
      );
      expect(s2Auth.ok).toBe(true);

      // 認証時フレームをクリア
      primary.controlMessages.length = 0;
      healthySecondary.controlMessages.length = 0;

      const putRes = await app.inject({
        method: "PUT",
        url: "/api/settings",
        headers: { authorization: `Bearer ${pAuth.session.token}` },
        payload: {
          stream: {
            fps: 60,
            targetBufferMs: 20_000,
            preset: "custom",
            maxSize: 1280,
          },
          favorites: [
            { id: "youtube", title: "YouTube", url: "https://www.youtube.com/", isHome: true },
            { id: "custom-site", title: "Example", url: "https://example.com/", isHome: false },
          ],
        },
      });
      expect(putRes.statusCode).toBe(200);
      const saved = putRes.json() as PublicAppSettings;

      // 1 台のソケット送信が失敗しても HTTP 200 で保存され、他のプライマリ・セカンダリ双方へ SETTINGS_UPDATED が届く
      for (const peer of [primary, healthySecondary]) {
        const updatedFrames = peer.controlMessages.filter((m) => m.type === "SETTINGS_UPDATED");
        expect(updatedFrames).toHaveLength(1);
        const frame = updatedFrames[0];
        if (frame?.type === "SETTINGS_UPDATED") {
          expect(frame.settings).toEqual(saved);
          expect(frame.settings.stream.fps).toBe(60);
          expect(frame.settings.stream.targetBufferMs).toBe(20_000);
          expect(frame.settings.stream.maxSize).toBe(1280);
          expect(frame.settings.favorites.map((f) => f.id)).toEqual(["youtube", "custom-site"]);
        }
      }
    } finally {
      await app.close();
      await container.dispose();
    }
  });

  it("PIN 変更を伴う PUT /api/settings では全セッションが切断され SETTINGS_UPDATED は送信されない", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock(1_700_000_000_000);
    const container = createAppContainer(makeEnv(dataDir), { clock });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      await app.inject({
        method: "POST",
        url: "/api/setup",
        payload: { pin: "1234" },
      });

      const primary = createRecordingTransport("ws-primary");
      const secondary = createRecordingTransport("ws-secondary");

      const pAuth = await container.session.authenticatePrimaryPin(primary.transport, "1234");
      expect(pAuth.ok).toBe(true);
      if (!pAuth.ok) {
        return;
      }
      const sAuth = await container.session.authenticateSecondaryPin(secondary.transport, "1234");
      expect(sAuth.ok).toBe(true);

      primary.controlMessages.length = 0;
      secondary.controlMessages.length = 0;

      const putRes = await app.inject({
        method: "PUT",
        url: "/api/settings",
        headers: { authorization: `Bearer ${pAuth.session.token}` },
        payload: { pin: "5678", stream: { fps: 60 } },
      });
      expect(putRes.statusCode).toBe(200);

      expect(primary.controlMessages.filter((m) => m.type === "SETTINGS_UPDATED")).toEqual([]);
      expect(secondary.controlMessages.filter((m) => m.type === "SETTINGS_UPDATED")).toEqual([]);
      expect(primary.closeCodes).toContain(1000);
      expect(secondary.closeCodes).toContain(1000);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});
