import * as fs from "node:fs/promises";
import {
  type AdminInviteResponse,
  type RelayHttpResponseEnvelope,
  WEBRTC_RELAY_LIMITS,
} from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import { parseServerEnv } from "../../src/infra/env.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import {
  resolveWebRtcRelayConfig,
  type WebRtcServerPeerPort,
} from "../../src/interfaces/transport/index.js";
import {
  cookiePair,
  decodeBodyJson,
  FakeRelayServer,
  makeFakeBrowser,
  makeFakeEncoder,
  makeRelayEnv,
  makeTempDir,
  RecordingLogger,
  waitForCondition,
} from "../helpers/fake-relay.js";
import { FakeClock } from "../helpers/fakes.js";

const tempDirs: string[] = [];
const relayServers: FakeRelayServer[] = [];

afterEach(async () => {
  while (relayServers.length > 0) {
    const server = relayServers.pop();
    if (server !== undefined) {
      await server.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("仕様 09 AC-10 WEBRTC_RELAY_TOKEN の厳密パース・fail-closed 起動条件・機密非露出", () => {
  it("normalizes blank tokens to null, stays fail-closed unless both URL and token are present, and never leaks the token in query, logs, or /api/status", async () => {
    expect(parseServerEnv({}).webrtcRelayToken).toBeNull();
    expect(parseServerEnv({ WEBRTC_RELAY_TOKEN: "   " }).webrtcRelayToken).toBeNull();
    expect(parseServerEnv({ WEBRTC_RELAY_TOKEN: "  top-secret-relay  " }).webrtcRelayToken).toBe(
      "top-secret-relay",
    );

    const relay = await FakeRelayServer.start(relayServers);
    expect(
      resolveWebRtcRelayConfig({
        transportMode: "ws",
        webrtcSignalingUrl: relay.wsUrl,
        webrtcRelayToken: "secret",
      }),
    ).toBeNull();
    expect(
      resolveWebRtcRelayConfig({
        transportMode: "both",
        webrtcSignalingUrl: relay.wsUrl,
        webrtcRelayToken: null,
      }),
    ).toBeNull();
    expect(
      resolveWebRtcRelayConfig({
        transportMode: "both",
        webrtcSignalingUrl: null,
        webrtcRelayToken: "secret",
      }),
    ).toBeNull();

    const secretToken = "relay-super-secret-token-xyz";
    const dataDir = await makeTempDir("tesroid-relay-ac10-", tempDirs);
    const logger = new RecordingLogger();
    const container = createAppContainer(makeRelayEnv(dataDir, "both", relay.wsUrl, secretToken), {
      clock: new FakeClock(),
      logger,
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);
    try {
      await waitForCondition(() => relay.connections.length === 1);
      expect(relay.connections[0]?.authHeader).toBe(`Bearer ${secretToken}`);
      expect(relay.connections[0]?.requestUrl).toBe("/relay");
      expect(relay.connections[0]?.requestUrl).not.toContain(secretToken);

      const status = await app.inject({ method: "GET", url: "/api/status" });
      expect(status.body).not.toContain(secretToken);
      expect(JSON.stringify(logger.entries)).not.toContain(secretToken);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 03 AC-39 外向き外部リレー正常 RPC 転送・Bearer 認証・Set-Cookie / Answer SDP 透過", () => {
  it("authenticates outbound WS via Bearer header and transparently forwards Set-Cookie headers and /api/webrtc/signal Answer SDP through app.inject()", async () => {
    const relay = await FakeRelayServer.start(relayServers);
    const dataDir = await makeTempDir("tesroid-relay-ac39-", tempDirs);
    const container = createAppContainer(makeRelayEnv(dataDir, "both", relay.wsUrl, "token-ac39"), {
      clock: new FakeClock(),
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    await container.coordinator.completeSetup({ pin: "1234" });

    const createPeer = (): WebRtcServerPeerPort => ({
      acceptOfferAndCreateAnswer: async () => "v=0\r\ns=relay-answer\r\n",
      onDataChannel: () => {},
      onDisconnected: () => {},
      close: () => {},
    });
    const app = createHttpServer(container, { webrtc: { createPeer } });
    try {
      await waitForCondition(() => relay.isConnected);
      expect(relay.connections[0]?.authHeader).toBe("Bearer token-ac39");

      const verifyRes = await relay.sendRpc({
        type: "http_request",
        id: "rpc-verify",
        method: "POST",
        url: "/api/auth/verify",
        headers: { "content-type": "application/json" },
        bodyBase64: Buffer.from(JSON.stringify({ pin: "1234" })).toString("base64"),
        clientIp: "203.0.113.10",
      });
      expect(verifyRes.statusCode).toBe(200);
      const token = decodeBodyJson<{ token: string }>(verifyRes).token;

      const inviteRes = await relay.sendRpc({
        type: "http_request",
        id: "rpc-invite",
        method: "POST",
        url: "/api/auth/admin-invite",
        headers: { authorization: `Bearer ${token}` },
        clientIp: "203.0.113.10",
      });
      const inviteToken = new URL(
        decodeBodyJson<AdminInviteResponse>(inviteRes).inviteUrl,
      ).searchParams.get("invite");

      const enrollRes = await relay.sendRpc({
        type: "http_request",
        id: "rpc-enroll",
        method: "POST",
        url: "/pair/api/admin/enroll",
        headers: { "content-type": "application/json" },
        bodyBase64: Buffer.from(JSON.stringify({ invite: inviteToken, name: "Phone" })).toString(
          "base64",
        ),
        clientIp: "203.0.113.10",
      });
      expect(enrollRes.statusCode).toBe(201);
      expect(cookiePair(enrollRes.headers["set-cookie"], "tesroid_admin")).toContain(
        "tesroid_admin=",
      );

      const signalRes = await relay.sendRpc({
        type: "http_request",
        id: "rpc-signal",
        method: "POST",
        url: "/api/webrtc/signal",
        headers: { "content-type": "application/json" },
        bodyBase64: Buffer.from(JSON.stringify({ type: "offer", sdp: "v=0\r\ns=o\r\n" })).toString(
          "base64",
        ),
        clientIp: "203.0.113.10",
      });
      expect(signalRes.statusCode).toBe(200);
      expect(signalRes.headers["cache-control"]).toBe("no-store");
      expect(decodeBodyJson<{ type: string; sdp: string }>(signalRes)).toEqual({
        type: "answer",
        sdp: "v=0\r\ns=relay-answer\r\n",
      });
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 03 AC-40 外向き外部リレー RPC のボディ上限 413・同時実行上限 503・タイムアウト 504", () => {
  it("rejects >256 KiB bodies with 413 without calling app.inject(), 17th concurrent RPC with 503, and stalled RPC after 15,000 ms with 504", async () => {
    const relay = await FakeRelayServer.start(relayServers);
    const dataDir = await makeTempDir("tesroid-relay-ac40-", tempDirs);
    const clock = new FakeClock(Date.parse("2026-12-28T10:00:00.000Z"));
    const container = createAppContainer(makeRelayEnv(dataDir, "both", relay.wsUrl, "token-ac40"), {
      clock,
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    const releaseSlowHandlers: Array<() => void> = [];
    let slowInvocations = 0;
    app.post("/api/test-slow-relay", async () => {
      slowInvocations += 1;
      await new Promise<void>((resolve) => releaseSlowHandlers.push(resolve));
      return { ok: true };
    });

    try {
      await waitForCondition(() => relay.isConnected);

      const oversized = await relay.sendRpc({
        type: "http_request",
        id: "rpc-oversized",
        method: "POST",
        url: "/api/test-slow-relay",
        headers: { "content-type": "application/octet-stream" },
        bodyBase64: Buffer.alloc(WEBRTC_RELAY_LIMITS.maxBodyBytes + 1, 0x41).toString("base64"),
        clientIp: "203.0.113.20",
      });
      expect(oversized.statusCode).toBe(413);
      expect(slowInvocations).toBe(0);

      const inFlightPromises: Array<Promise<RelayHttpResponseEnvelope>> = [];
      for (let i = 0; i < WEBRTC_RELAY_LIMITS.maxConcurrentRequests; i += 1) {
        inFlightPromises.push(
          relay.sendRpc({
            type: "http_request",
            id: `rpc-slow-${i}`,
            method: "POST",
            url: "/api/test-slow-relay",
            headers: {},
            clientIp: "203.0.113.20",
          }),
        );
      }
      await waitForCondition(() => slowInvocations === WEBRTC_RELAY_LIMITS.maxConcurrentRequests);

      const overflow = await relay.sendRpc({
        type: "http_request",
        id: "rpc-overflow",
        method: "POST",
        url: "/api/test-slow-relay",
        headers: {},
        clientIp: "203.0.113.20",
      });
      expect(overflow.statusCode).toBe(503);

      clock.advanceByMs(WEBRTC_RELAY_LIMITS.requestTimeoutMs);
      const timedOutResponses = await Promise.all(inFlightPromises);
      expect(timedOutResponses.every((res) => res.statusCode === 504)).toBe(true);

      for (const release of releaseSlowHandlers) {
        release();
      }
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 03 AC-41 transitionRelayConnectionState の指数バックオフ再接続と終了時 CLOSED 解放", () => {
  it("reconnects after exponential backoff delay and stops reconnecting cleanly upon server onClose", async () => {
    const relay = await FakeRelayServer.start(relayServers);
    const dataDir = await makeTempDir("tesroid-relay-ac41-", tempDirs);
    const clock = new FakeClock(Date.parse("2026-12-28T11:00:00.000Z"));
    const logger = new RecordingLogger();
    const container = createAppContainer(makeRelayEnv(dataDir, "both", relay.wsUrl, "token-ac41"), {
      clock,
      logger,
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      await waitForCondition(() => relay.connections.length === 1 && relay.isConnected);
      relay.dropActiveConnection();
      await waitForCondition(() =>
        logger.entries.some(
          (entry) =>
            entry.event === "webrtc_relay_lifecycle" && entry.fields.phase === "disconnected",
        ),
      );

      clock.advanceByMs(WEBRTC_RELAY_LIMITS.reconnectInitialDelayMs - 1);
      expect(relay.connections).toHaveLength(1);

      clock.advanceByMs(1);
      await waitForCondition(() => relay.connections.length === 2 && relay.isConnected);

      await app.close();
      await waitForCondition(() => !relay.isConnected);
      clock.advanceByMs(WEBRTC_RELAY_LIMITS.reconnectMaxDelayMs * 2);
      expect(relay.connections).toHaveLength(2);
    } finally {
      await container.dispose();
    }
  });
});

describe("仕様 03 AC-44 BYO 外部リレー経由の POST /api/auth/admin-invite における公開オリジン生成", () => {
  it("derives inviteUrl origin from WEBRTC_SIGNALING_URL instead of localhost or spoofed Host/X-Forwarded-Host headers", async () => {
    const relay = await FakeRelayServer.start(relayServers);
    const dataDir = await makeTempDir("tesroid-relay-ac44-", tempDirs);
    const container = createAppContainer(makeRelayEnv(dataDir, "both", relay.wsUrl, "token-ac44"), {
      clock: new FakeClock(),
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    await container.coordinator.completeSetup({ pin: "1234" });
    const app = createHttpServer(container);

    try {
      await waitForCondition(() => relay.connections.length === 1);
      const authRes = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        remoteAddress: "127.0.0.1",
        payload: { pin: "1234" },
      });
      const bearer = authRes.json<{ token: string }>().token;

      const expectedOrigin = new URL(relay.wsUrl.replace(/^ws:/, "http:")).origin;
      const inviteRes = await relay.sendRpc({
        type: "http_request",
        id: "ac44-invite-1",
        method: "POST",
        url: "/api/auth/admin-invite",
        headers: {
          authorization: `Bearer ${bearer}`,
          host: "evil.example",
          "x-forwarded-host": "evil.example",
        },
        clientIp: "203.0.113.55",
      });
      expect(inviteRes.statusCode).toBe(200);
      const body = decodeBodyJson<AdminInviteResponse>(inviteRes);
      expect(body.inviteUrl.startsWith(`${expectedOrigin}/pair/admin/?invite=`)).toBe(true);
      expect(body.inviteUrl).not.toContain("localhost");
      expect(body.inviteUrl).not.toContain("evil.example");
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});
