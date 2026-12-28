import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AdminInviteResponse,
  WebRtcIceConfigResponse,
  WebRtcIceServerConfig,
} from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import { parseServerEnv, SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import {
  WebRtcIceServerProvider,
  type WebRtcServerPeerPort,
} from "../../src/interfaces/transport/index.js";
import {
  cookiePair,
  makeFakeBrowser,
  makeFakeEncoder,
  RecordingLogger,
} from "../helpers/fake-relay.js";
import { FakeClock } from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

function makeEnv(dataDir: string, overrides?: Partial<ServerEnvConfig>): ServerEnvConfig {
  return {
    port: 0,
    dataDir,
    display: ":99",
    locale: "ja-JP",
    timezone: "Asia/Tokyo",
    encoderMode: "software",
    vaapiDevice: null,
    libvaDriverName: null,
    telemetryLogDir: path.join(dataDir, "telemetry"),
    structuredLogDir: null,
    trustProxy: "false",
    transportMode: "both",
    webrtcSignalingUrl: null,
    webrtcRelayToken: null,
    webrtcIceServersJson: JSON.stringify([{ urls: "stun:stun.example.test:3478" }]),
    webrtcTurnApiUrl:
      "https://rtc.live.cloudflare.com/v1/turn/keys/test-key/credentials/generate-ice-servers",
    webrtcTurnApiToken: "turn-api-secret-token",
    webrtcTurnTtlSeconds: 3_600,
    clientDistPath: path.resolve("client/dist"),
    bufferHoldExpireMinutes: SERVER_ENV_DEFAULTS.bufferHoldExpireMinutes,
    playbackBufferSeconds: SERVER_ENV_DEFAULTS.playbackBufferSeconds,
    playbackBufferMaxBytes: SERVER_ENV_DEFAULTS.playbackBufferMaxBytes,
    allowFileUrl: false,
    ...overrides,
  };
}

async function setupApprovedCarCookie(
  app: ReturnType<typeof createHttpServer>,
  pin: string,
): Promise<string> {
  const setupRes = await app.inject({
    method: "POST",
    url: "/api/setup",
    remoteAddress: "127.0.0.1",
    payload: { pin },
  });
  expect(setupRes.statusCode).toBe(200);

  const authRes = await app.inject({
    method: "POST",
    url: "/api/auth/verify",
    remoteAddress: "127.0.0.1",
    payload: { pin },
  });
  const bearer = authRes.json<{ token: string }>().token;

  const inviteRes = await app.inject({
    method: "POST",
    url: "/api/auth/admin-invite",
    headers: { authorization: `Bearer ${bearer}` },
  });
  const inviteToken = new URL(inviteRes.json<AdminInviteResponse>().inviteUrl).searchParams.get(
    "invite",
  );
  const enrollRes = await app.inject({
    method: "POST",
    url: "/pair/api/admin/enroll",
    payload: { invite: inviteToken ?? "", name: "Phone" },
  });
  expect(enrollRes.statusCode).toBe(201);
  const adminCookie = cookiePair(enrollRes.headers["set-cookie"], "tesroid_admin");

  const onboardRes = await app.inject({
    method: "POST",
    url: "/api/auth/device-gate/complete-onboarding",
    headers: { authorization: `Bearer ${bearer}` },
    payload: { deviceName: "TestCar", pinless: false },
  });
  expect(onboardRes.statusCode).toBe(200);

  const pairStart = await app.inject({ method: "POST", url: "/pair/api/start" });
  expect(pairStart.statusCode).toBe(201);
  const pairId = pairStart.json<{ id: string }>().id;
  const approveRes = await app.inject({
    method: "POST",
    url: `/pair/api/admin/pairings/${pairId}/approve`,
    headers: { cookie: adminCookie },
    payload: { name: "TestCar", pinless: false },
  });
  expect(approveRes.statusCode).toBe(200);
  const statusRes = await app.inject({ method: "GET", url: `/pair/api/status/${pairId}` });
  expect(statusRes.statusCode).toBe(200);
  return cookiePair(statusRes.headers["set-cookie"], "tesroid_device");
}

describe("仕様 09 AC-11 WEBRTC_TURN_API_* 環境変数の厳密パース・fail-closed 起動条件・機密非露出", () => {
  it("accepts only https:// URLs, normalizes blank tokens to null, clamps TTL to default on invalid values, stays fail-closed unless fully configured, and never leaks token", async () => {
    const empty = parseServerEnv({});
    expect(empty.webrtcTurnApiUrl).toBeNull();
    expect(empty.webrtcTurnApiToken).toBeNull();
    expect(empty.webrtcTurnTtlSeconds).toBe(3_600);

    const invalid = parseServerEnv({
      WEBRTC_TURN_API_URL: "http://insecure.example/turn",
      WEBRTC_TURN_API_TOKEN: "   ",
      WEBRTC_TURN_TTL_SECONDS: "10",
    });
    expect(invalid.webrtcTurnApiUrl).toBeNull();
    expect(invalid.webrtcTurnApiToken).toBeNull();
    expect(invalid.webrtcTurnTtlSeconds).toBe(3_600);

    expect(parseServerEnv({ WEBRTC_TURN_API_URL: "not-a-url" }).webrtcTurnApiUrl).toBeNull();
    expect(parseServerEnv({ WEBRTC_TURN_TTL_SECONDS: "999999" }).webrtcTurnTtlSeconds).toBe(3_600);
    expect(parseServerEnv({ WEBRTC_TURN_TTL_SECONDS: "abc" }).webrtcTurnTtlSeconds).toBe(3_600);

    const valid = parseServerEnv({
      WEBRTC_TURN_API_URL:
        " https://rtc.live.cloudflare.com/v1/turn/keys/abc/credentials/generate-ice-servers ",
      WEBRTC_TURN_API_TOKEN: "  cf-turn-secret  ",
      WEBRTC_TURN_TTL_SECONDS: "7200",
    });
    expect(valid.webrtcTurnApiUrl).toBe(
      "https://rtc.live.cloudflare.com/v1/turn/keys/abc/credentials/generate-ice-servers",
    );
    expect(valid.webrtcTurnApiToken).toBe("cf-turn-secret");
    expect(valid.webrtcTurnTtlSeconds).toBe(7_200);

    const clock = new FakeClock();
    expect(
      new WebRtcIceServerProvider({
        env: { ...valid, transportMode: "ws" },
        clock,
      }).isDynamicTurnEnabled(),
    ).toBe(false);
    expect(
      new WebRtcIceServerProvider({
        env: { ...valid, transportMode: "both", webrtcTurnApiToken: null },
        clock,
      }).isDynamicTurnEnabled(),
    ).toBe(false);
    expect(
      new WebRtcIceServerProvider({
        env: { ...valid, transportMode: "both", webrtcTurnApiUrl: null },
        clock,
      }).isDynamicTurnEnabled(),
    ).toBe(false);

    const dataDir = await makeTempDir("tesroid-turn-ac11-");
    const logger = new RecordingLogger();
    const container = createAppContainer(makeEnv(dataDir), {
      clock,
      logger,
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);
    try {
      const status = await app.inject({ method: "GET", url: "/api/status" });
      expect(status.body).not.toContain("turn-api-secret-token");
      expect(JSON.stringify(logger.entries)).not.toContain("turn-api-secret-token");
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 03 AC-43 時限 TURN クレデンシャルのオンデマンド自動発行・キャッシュ・フォールバック", () => {
  it("skips TURN API when deviceGate is OFF, single-flights and caches single-object Cloudflare responses for approved cars, refreshes after TTL, falls back on failure, and passes dynamic TURN to createPeer", async () => {
    const clock = new FakeClock();
    let apiCalls = 0;
    let shouldFail = false;
    let generation = 1;
    const seenAuthHeaders: Array<string | null> = [];
    const seenPeerIceServers: Array<readonly WebRtcIceServerConfig[] | undefined> = [];

    const turnFetch = async (_input: string, init?: RequestInit): Promise<Response> => {
      apiCalls += 1;
      const headers = init?.headers as Record<string, string> | undefined;
      seenAuthHeaders.push(headers?.authorization ?? null);
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (shouldFail) {
        return new Response("upstream error", { status: 500 });
      }
      const n = generation++;
      return new Response(
        JSON.stringify({
          iceServers: {
            urls: [
              "turn:turn.cloudflare.test:3478?transport=udp",
              "turns:turn.cloudflare.test:5349?transport=tcp",
            ],
            username: `cf-user-${n}`,
            credential: `cf-pass-${n}`,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const createPeer = (iceServers?: readonly WebRtcIceServerConfig[]): WebRtcServerPeerPort => {
      seenPeerIceServers.push(iceServers);
      return {
        acceptOfferAndCreateAnswer: async () => "v=0\r\ns=turn-answer\r\n",
        onDataChannel: () => {},
        onDisconnected: () => {},
        close: () => {},
      };
    };

    const dataDir = await makeTempDir("tesroid-turn-ac43-");
    const container = createAppContainer(makeEnv(dataDir, { webrtcTurnTtlSeconds: 1_200 }), {
      clock,
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container, {
      webrtc: { turnFetch, createPeer },
    });

    try {
      // 1. deviceGate OFF: never calls TURN API
      const offRes = await app.inject({ method: "GET", url: "/api/webrtc/ice-config" });
      expect(offRes.statusCode).toBe(200);
      expect(offRes.json<WebRtcIceConfigResponse>()).toEqual({
        iceServers: [{ urls: "stun:stun.example.test:3478" }],
      });
      expect(apiCalls).toBe(0);

      // 2. deviceGate ON + approved car: concurrent requests single-flight into 1 API call
      const carCookie = await setupApprovedCarCookie(app, "1234");
      const [res1, res2] = await Promise.all([
        app.inject({
          method: "GET",
          url: "/api/webrtc/ice-config",
          headers: { cookie: carCookie },
        }),
        app.inject({
          method: "GET",
          url: "/api/webrtc/ice-config",
          headers: { cookie: carCookie },
        }),
      ]);
      expect(res1.statusCode).toBe(200);
      expect(res2.statusCode).toBe(200);
      expect(apiCalls).toBe(1);
      expect(seenAuthHeaders[0]).toBe("Bearer turn-api-secret-token");
      const expectedFirst = [
        { urls: "stun:stun.example.test:3478" },
        {
          urls: [
            "turn:turn.cloudflare.test:3478?transport=udp",
            "turns:turn.cloudflare.test:5349?transport=tcp",
          ],
          username: "cf-user-1",
          credential: "cf-pass-1",
        },
      ];
      expect(res1.json<WebRtcIceConfigResponse>().iceServers).toEqual(expectedFirst);
      expect(res2.json<WebRtcIceConfigResponse>().iceServers).toEqual(expectedFirst);

      // 3. Cached response reused on POST /api/webrtc/signal and passed to createPeer
      const sigRes = await app.inject({
        method: "POST",
        url: "/api/webrtc/signal",
        headers: { cookie: carCookie },
        payload: { type: "offer", sdp: "v=0\r\ns=client\r\n" },
      });
      expect(sigRes.statusCode).toBe(200);
      expect(apiCalls).toBe(1);
      expect(seenPeerIceServers[0]).toEqual(expectedFirst);

      // 4. Advance clock past half-TTL (600s) -> refreshes TURN credentials
      clock.advanceByMs(601_000);
      const refreshedRes = await app.inject({
        method: "GET",
        url: "/api/webrtc/ice-config",
        headers: { cookie: carCookie },
      });
      expect(apiCalls).toBe(2);
      expect(refreshedRes.json<WebRtcIceConfigResponse>().iceServers[1]).toMatchObject({
        username: "cf-user-2",
        credential: "cf-pass-2",
      });

      // 5. After cache expires again, API failure falls back safely to static STUN only
      shouldFail = true;
      clock.advanceByMs(601_000);
      const fallbackRes = await app.inject({
        method: "GET",
        url: "/api/webrtc/ice-config",
        headers: { cookie: carCookie },
      });
      expect(fallbackRes.statusCode).toBe(200);
      expect(apiCalls).toBe(3);
      expect(fallbackRes.json<WebRtcIceConfigResponse>().iceServers).toEqual([
        { urls: "stun:stun.example.test:3478" },
      ]);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});
