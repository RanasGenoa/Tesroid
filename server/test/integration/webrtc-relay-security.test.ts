import * as fs from "node:fs/promises";
import {
  type AdminInviteResponse,
  CHANNEL_ID,
  decodeServerControlFrame,
  encodeAuthFrame,
  type ServerControlMessage,
  WS_CLOSE_CODE,
} from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { RTCPeerConnection } from "werift";
import {
  WebRtcClientTransport,
  type WsCloseEventInfo,
} from "../../../client/src/transport/index.js";
import { createAppContainer } from "../../src/app/container.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import type { WebRtcServerPeerPort } from "../../src/interfaces/transport/index.js";
import {
  cookiePair,
  decodeBodyJson,
  FakeRelayServer,
  makeFakeBrowser,
  makeFakeEncoder,
  makeRelayEnv,
  makeTempDir,
  waitForCondition,
  wrapClientWeriftChannel,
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

describe("仕様 01 AC-35 外向き外部リレー経由の clientIp レート制限と非ループバック扱い", () => {
  it("enforces AuthRateLimiter per relay clientIp (429 on 21st attempt) and denies unauthenticated /api/metrics/summary even via app.inject()", async () => {
    const relay = await FakeRelayServer.start(relayServers);
    const dataDir = await makeTempDir("tesroid-relay-ac35-", tempDirs);
    const clock = new FakeClock(Date.parse("2026-12-28T12:00:00.000Z"));
    const container = createAppContainer(makeRelayEnv(dataDir, "both", relay.wsUrl, "token-ac35"), {
      clock,
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    await container.coordinator.completeSetup({ pin: "1234" });

    const createPeer = (): WebRtcServerPeerPort => ({
      acceptOfferAndCreateAnswer: async () => "v=0\r\ns=a\r\n",
      onDataChannel: () => {},
      onDisconnected: () => {},
      close: () => {},
    });
    const app = createHttpServer(container, { webrtc: { createPeer, maxConcurrentPeers: 30 } });

    try {
      await waitForCondition(() => relay.isConnected);

      const metricsWithIp = await relay.sendRpc({
        type: "http_request",
        id: "rpc-metrics-1",
        method: "GET",
        url: "/api/metrics/summary",
        headers: {},
        clientIp: "198.51.100.42",
      });
      expect(metricsWithIp.statusCode).toBe(401);

      const metricsWithoutIp = await relay.sendRpc({
        type: "http_request",
        id: "rpc-metrics-2",
        method: "GET",
        url: "/api/metrics/summary",
        headers: {},
      });
      expect(metricsWithoutIp.statusCode).toBe(401);

      for (let i = 0; i < 20; i += 1) {
        const res = await relay.sendRpc({
          type: "http_request",
          id: `rpc-rl-${i}`,
          method: "POST",
          url: "/api/webrtc/signal",
          headers: { "content-type": "application/json" },
          bodyBase64: Buffer.from(JSON.stringify({ type: "offer", sdp: "v=0\r\n" })).toString(
            "base64",
          ),
          clientIp: "198.51.100.42",
        });
        expect(res.statusCode).toBe(200);
      }

      const rateLimited = await relay.sendRpc({
        type: "http_request",
        id: "rpc-rl-21",
        method: "POST",
        url: "/api/webrtc/signal",
        headers: { "content-type": "application/json" },
        bodyBase64: Buffer.from(JSON.stringify({ type: "offer", sdp: "v=0\r\n" })).toString(
          "base64",
        ),
        clientIp: "198.51.100.42",
      });
      expect(rateLimited.statusCode).toBe(429);
      expect(Number(rateLimited.headers["retry-after"])).toBeGreaterThanOrEqual(1);
      expect(container.auth.getLockoutStatus().consecutiveFailures).toBe(0);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 01 AC-36 外向き外部リレー経由の未承認端末遮断と 2 鍵 Cookie 認証・遠隔解除 4401", () => {
  it("blocks unapproved relay callers with 401 without Answer SDP and supports pinless 2-key Cookie DataChannel auth + 4401 revoke", async () => {
    const relay = await FakeRelayServer.start(relayServers);
    const dataDir = await makeTempDir("tesroid-relay-ac36-", tempDirs);
    const container = createAppContainer(makeRelayEnv(dataDir, "both", relay.wsUrl, "token-ac36"), {
      clock: new FakeClock(),
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      await waitForCondition(() => relay.isConnected);

      await app.inject({ method: "POST", url: "/api/setup", payload: { pin: "1234" } });
      const verify = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        payload: { pin: "1234" },
      });
      const primaryToken = (verify.json() as { token: string }).token;
      const invite = (
        await app.inject({
          method: "POST",
          url: "/api/auth/admin-invite",
          headers: { authorization: `Bearer ${primaryToken}` },
        })
      ).json() as AdminInviteResponse;
      const enroll = await app.inject({
        method: "POST",
        url: "/pair/api/admin/enroll",
        payload: { invite: new URL(invite.inviteUrl).searchParams.get("invite"), name: "Phone" },
      });
      const adminCookie = cookiePair(enroll.headers["set-cookie"], "tesroid_admin");

      await app.inject({
        method: "POST",
        url: "/api/auth/device-gate/complete-onboarding",
        headers: { authorization: `Bearer ${primaryToken}` },
        payload: { deviceName: "Onboarding Car", pinless: false },
      });
      const started = (await app.inject({ method: "POST", url: "/pair/api/start" })).json() as {
        id: string;
      };
      const approved = await app.inject({
        method: "POST",
        url: `/pair/api/admin/pairings/${started.id}/approve`,
        headers: { cookie: adminCookie },
        payload: { name: "Model 3", pinless: true },
      });
      const carDeviceId = (approved.json() as { device: { id: string } }).device.id;
      const pairStatus = await app.inject({ method: "GET", url: `/pair/api/status/${started.id}` });
      const carCookie = cookiePair(pairStatus.headers["set-cookie"], "tesroid_device");
      const verifyCar = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        headers: { cookie: carCookie },
        payload: { pin: "1234" },
      });
      const trustCookie = cookiePair(verifyCar.headers["set-cookie"], "tesroid_trust");

      const blocked = await relay.sendRpc({
        type: "http_request",
        id: "rpc-unapproved",
        method: "POST",
        url: "/api/webrtc/signal",
        headers: { "content-type": "application/json" },
        bodyBase64: Buffer.from(JSON.stringify({ type: "offer", sdp: "v=0\r\n" })).toString(
          "base64",
        ),
        clientIp: "198.51.100.77",
      });
      expect(blocked.statusCode).toBe(401);
      expect(decodeBodyJson<{ code: string }>(blocked)).toMatchObject({
        code: "DEVICE_UNAPPROVED",
      });
      expect(container.auth.getLockoutStatus().consecutiveFailures).toBe(0);

      const pc = new RTCPeerConnection({});
      const dc = pc.createDataChannel("tesroid", { ordered: true });
      const channelWrapper = wrapClientWeriftChannel(dc);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await new Promise<void>((resolve) => {
        if (pc.iceGatheringState === "complete") {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 2_000);
        const sub = pc.iceGatheringStateChange.subscribe((state) => {
          if (state === "complete") {
            clearTimeout(timer);
            sub.unSubscribe();
            resolve();
          }
        });
      });

      const signalRes = await relay.sendRpc({
        type: "http_request",
        id: "rpc-approved-signal",
        method: "POST",
        url: "/api/webrtc/signal",
        headers: {
          "content-type": "application/json",
          cookie: `${carCookie}; ${trustCookie}`,
        },
        bodyBase64: Buffer.from(
          JSON.stringify({ type: "offer", sdp: pc.localDescription?.sdp ?? offer.sdp }),
        ).toString("base64"),
        clientIp: "198.51.100.78",
      });
      expect(signalRes.statusCode).toBe(200);
      const answer = decodeBodyJson<{ type: "answer"; sdp: string }>(signalRes);

      const controls: ServerControlMessage[] = [];
      const closes: WsCloseEventInfo[] = [];
      const transport = new WebRtcClientTransport({ createChannel: () => channelWrapper });
      transport.connect("rtc://relay/signal", {
        onBinaryMessage: (data) => {
          if (data[0] === CHANNEL_ID.CONTROL_RESPONSE) {
            controls.push(decodeServerControlFrame(data));
          }
        },
        onClose: (info) => closes.push(info),
      });

      try {
        await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
        await waitForCondition(() => channelWrapper.readyState === "open", 5_000);

        expect(transport.sendBinary(encodeAuthFrame({ kind: "DEVICE" }))).toBe(true);
        await waitForCondition(() =>
          controls.some((m) => m.type === "AUTH_OK" && m.role === "PRIMARY"),
        );

        const revokeRes = await relay.sendRpc({
          type: "http_request",
          id: "rpc-revoke",
          method: "DELETE",
          url: `/pair/api/admin/devices/${carDeviceId}`,
          headers: { cookie: adminCookie },
          clientIp: "198.51.100.79",
        });
        expect(revokeRes.statusCode).toBe(200);

        await waitForCondition(() => closes.length > 0);
        expect(closes[0]).toMatchObject({
          code: WS_CLOSE_CODE.DEVICE_REVOKED,
          terminal: true,
        });
      } finally {
        transport.disconnect();
        await pc.close();
      }
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});
