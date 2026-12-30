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
  type TransportMode,
  WEBRTC_SIGNALING_LIMITS,
  WS_CLOSE_CODE,
} from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { type RTCDataChannel, RTCPeerConnection } from "werift";
import {
  type WebRtcClientChannelLike,
  WebRtcClientTransport,
  type WsCloseEventInfo,
} from "../../../client/src/transport/index.js";
import { createAppContainer } from "../../src/app/container.js";
import type { BrowserControlPort } from "../../src/domains/browser/ports.js";
import type { EncoderControlPort } from "../../src/domains/encoder/ports.js";
import { SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import type { ServerLogEvent, ServerLogFields, StructuredLogger } from "../../src/infra/logger.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import type {
  WebRtcChannelReadyState,
  WebRtcDataChannelLike,
  WebRtcServerPeerPort,
} from "../../src/interfaces/transport/index.js";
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

const noopAsync = async (): Promise<void> => {};

function makeFakeBrowser(): BrowserControlPort {
  return {
    start: noopAsync,
    stop: noopAsync,
    freezeTree: noopAsync,
    resumeTree: noopAsync,
    restartBrowser: noopAsync,
    setMonitoringPaused: () => {},
    getCurrentPageInfo: () => ({ url: null, title: null }),
    navigate: noopAsync,
    goBack: noopAsync,
    goForward: noopAsync,
    reload: noopAsync,
    toggleFullscreen: noopAsync,
    setDisplayScale: noopAsync,
    applyUserAgentSettings: noopAsync,
    resizeViewport: noopAsync,
    getCurrentViewport: () => ({ width: 1280, height: 720 }),
    injectTouch: noopAsync,
    injectText: noopAsync,
    injectKey: noopAsync,
  };
}

function makeFakeEncoder(): EncoderControlPort {
  let epoch = STREAM_EPOCH_INITIAL;
  return {
    ensureDualRunning: noopAsync,
    stopAll: noopAsync,
    advanceEpochAndResetClock: () => ++epoch,
    pauseWithTimelineComp: noopAsync,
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
    reconfigureDimensions: noopAsync,
    applySettingsUpdate: noopAsync,
    restartVideoOnly: noopAsync,
    restartAudioOnly: noopAsync,
    reemitCachedAudioConfig: () => {},
    subscribePackets: () => () => {},
  };
}

function makeEnv(
  dataDir: string,
  transportMode: TransportMode,
  webrtcIceServersJson: string | null = null,
): ServerEnvConfig {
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
    transportMode,
    webrtcSignalingUrl: null,
    webrtcIceServersJson,
    clientDistPath: path.join(dataDir, "dist"),
    bufferHoldExpireMinutes: SERVER_ENV_DEFAULTS.bufferHoldExpireMinutes,
    playbackBufferSeconds: SERVER_ENV_DEFAULTS.playbackBufferSeconds,
    playbackBufferMaxBytes: SERVER_ENV_DEFAULTS.playbackBufferMaxBytes,
    allowFileUrl: false,
  };
}

function mapState(raw: string): WebRtcChannelReadyState {
  if (raw === "open" || raw === "closing" || raw === "closed") return raw;
  return "connecting";
}

function wrapClientWeriftChannel(dc: RTCDataChannel): WebRtcClientChannelLike {
  let state: WebRtcChannelReadyState = mapState(dc.readyState);
  let closeNotified = false;
  const wrapper: WebRtcClientChannelLike = {
    get readyState() {
      return state;
    },
    get bufferedAmount() {
      return dc.bufferedAmount;
    },
    send(data: Uint8Array) {
      dc.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    },
    close() {
      if (state === "closed") return;
      state = "closing";
      try {
        dc.close();
      } catch {
        // ignore
      }
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  dc.onMessage.subscribe((raw) => {
    if (raw instanceof Uint8Array) {
      wrapper.onmessage?.(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    }
  });
  dc.stateChanged.subscribe((next) => {
    state = mapState(next);
    if (state === "open") {
      wrapper.onopen?.();
    } else if (state === "closed" && !closeNotified) {
      closeNotified = true;
      wrapper.onclose?.();
    }
  });
  return wrapper;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

async function connectRealWeriftClient(
  app: ReturnType<typeof createHttpServer>,
  cookieHeader?: string,
) {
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

  const res = await app.inject({
    method: "POST",
    url: "/api/webrtc/signal",
    headers: cookieHeader !== undefined ? { cookie: cookieHeader } : undefined,
    payload: { type: "offer", sdp: pc.localDescription?.sdp ?? offer.sdp },
  });

  const controls: ServerControlMessage[] = [];
  const closes: WsCloseEventInfo[] = [];
  const transport = new WebRtcClientTransport({ createChannel: () => channelWrapper });
  const cacheControl = res.headers["cache-control"] as string | undefined;

  if (res.statusCode !== 200) {
    await pc.close();
    return {
      transport,
      controls,
      closes,
      statusCode: res.statusCode,
      cacheControl,
      close: noopAsync,
    };
  }

  const body = res.json() as { type: "answer"; sdp: string };
  expect(body.type).toBe("answer");
  expect(body.sdp).toContain("v=0");

  transport.connect("rtc://local/signal", {
    onBinaryMessage: (data) => {
      if (data[0] === CHANNEL_ID.CONTROL_RESPONSE) {
        controls.push(decodeServerControlFrame(data));
      }
    },
    onClose: (info) => closes.push(info),
  });

  await pc.setRemoteDescription({ type: "answer", sdp: body.sdp });
  await waitForCondition(() => channelWrapper.readyState === "open", 5_000);

  return {
    transport,
    controls,
    closes,
    statusCode: res.statusCode,
    cacheControl,
    close: async () => {
      transport.disconnect();
      await pc.close();
    },
  };
}

function cookiePair(header: string | string[] | undefined, name: string): string {
  const list = header === undefined ? [] : Array.isArray(header) ? header : [header];
  const raw = list.map(String).find((entry) => entry.startsWith(`${name}=`)) ?? "";
  return raw.split(";")[0] ?? "";
}

async function setupWithPinlessCar(app: ReturnType<typeof createHttpServer>, pin = "1234") {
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
  const status = await app.inject({ method: "GET", url: `/pair/api/status/${started.id}` });
  const carCookie = cookiePair(status.headers["set-cookie"], "tesroid_device");

  const verifyCar = await app.inject({
    method: "POST",
    url: "/api/auth/verify",
    headers: { cookie: carCookie },
    payload: { pin },
  });
  const trustCookie = cookiePair(verifyCar.headers["set-cookie"], "tesroid_trust");
  return { adminCookie, carDeviceId, carCookie, trustCookie };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("仕様 03 AC-36 同一オリジン WebRTC シグナリング（POST /api/webrtc/signal）と実 DataChannel 疎通", () => {
  it("returns 404 under ws mode, exposes transportMode without ICE credentials, and completes real DTLS/SCTP DataChannel PIN auth under webrtc mode", async () => {
    const wsDir = await makeTempDir("tesroid-signal-ws-");
    const wsContainer = createAppContainer(makeEnv(wsDir, "ws"), {
      clock: new FakeClock(),
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await wsContainer.coordinator.initialize();
    const wsApp = createHttpServer(wsContainer);
    try {
      const statusRes = await wsApp.inject({ method: "GET", url: "/api/status" });
      expect((statusRes.json() as SystemStatusResponse).transportMode).toBe("ws");
      const notFound = await wsApp.inject({
        method: "POST",
        url: "/api/webrtc/signal",
        payload: { type: "offer", sdp: "v=0\r\n" },
      });
      expect(notFound.statusCode).toBe(404);
    } finally {
      await wsApp.close();
      await wsContainer.dispose();
    }

    const rtcDir = await makeTempDir("tesroid-signal-rtc-");
    const iceJson = '[{"urls":"turn:turn.example:3478","username":"u","credential":"secret-pw"}]';
    const rtcContainer = createAppContainer(makeEnv(rtcDir, "webrtc", iceJson), {
      clock: new FakeClock(),
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await rtcContainer.coordinator.initialize();
    await rtcContainer.coordinator.completeSetup({ pin: "1234" });
    const rtcApp = createHttpServer(rtcContainer);

    try {
      const statusRes = await rtcApp.inject({ method: "GET", url: "/api/status" });
      expect((statusRes.json() as SystemStatusResponse).transportMode).toBe("webrtc");
      expect(statusRes.body).not.toContain("secret-pw");

      const wsDisabled = await rtcApp.inject({
        method: "GET",
        url: "/ws",
        headers: { upgrade: "websocket", connection: "Upgrade" },
      });
      expect(wsDisabled.statusCode).toBe(404);

      const client = await connectRealWeriftClient(rtcApp);
      try {
        expect(client.statusCode).toBe(200);
        expect(client.cacheControl).toBe("no-store");
        expect(
          client.transport.sendBinary(encodeAuthFrame({ kind: "PRIMARY_PIN", pin: "1234" })),
        ).toBe(true);
        await waitForCondition(() =>
          client.controls.some((m) => m.type === "AUTH_OK" && m.role === "PRIMARY"),
        );
      } finally {
        await client.close();
      }
    } finally {
      await rtcApp.close();
      await rtcContainer.dispose();
    }
  });
});

describe("仕様 03 AC-37 シグナリング入力検証・同時 Peer 上限・ハンドシェイクタイムアウトと終了時解放", () => {
  it("rejects invalid/oversized SDP with 400, enforces 8-peer limit with 503, times out unopened peers at 15s, and closes remaining peers on server shutdown", async () => {
    const dataDir = await makeTempDir("tesroid-signal-ac37-");
    const clock = new FakeClock(Date.parse("2026-12-28T01:00:00.000Z"));
    const container = createAppContainer(makeEnv(dataDir, "both"), {
      clock,
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();

    const createdPeers: Array<{ closed: boolean }> = [];
    const createPeer = (): WebRtcServerPeerPort => {
      const state = { closed: false };
      createdPeers.push(state);
      return {
        acceptOfferAndCreateAnswer: async () => "v=0\r\ns=fake-answer\r\n",
        onDataChannel: (_handler: (ch: WebRtcDataChannelLike) => void) => {},
        onDisconnected: () => {},
        close: () => {
          state.closed = true;
        },
      };
    };

    const app = createHttpServer(container, { webrtc: { createPeer } });
    try {
      for (const payload of [
        { type: "answer", sdp: "v=0\r\n" },
        { type: "offer", sdp: "not-an-sdp" },
        { type: "offer", sdp: `v=0\r\n${"a".repeat(WEBRTC_SIGNALING_LIMITS.maxOfferSdpBytes)}` },
      ]) {
        const res = await app.inject({ method: "POST", url: "/api/webrtc/signal", payload });
        expect(res.statusCode).toBe(400);
      }

      for (let i = 0; i < WEBRTC_SIGNALING_LIMITS.maxConcurrentPeers; i += 1) {
        const ok = await app.inject({
          method: "POST",
          url: "/api/webrtc/signal",
          remoteAddress: `198.51.100.${i + 1}`,
          payload: { type: "offer", sdp: "v=0\r\ns=offer\r\n" },
        });
        expect(ok.statusCode).toBe(200);
      }

      const overflow = await app.inject({
        method: "POST",
        url: "/api/webrtc/signal",
        remoteAddress: "198.51.100.99",
        payload: { type: "offer", sdp: "v=0\r\ns=offer\r\n" },
      });
      expect(overflow.statusCode).toBe(503);
      expect(overflow.json()).toMatchObject({ code: "WEBRTC_PEER_LIMIT_REACHED" });

      clock.advanceByMs(WEBRTC_SIGNALING_LIMITS.handshakeTimeoutMs);
      expect(createdPeers.every((p) => p.closed)).toBe(true);

      const afterTimeout = await app.inject({
        method: "POST",
        url: "/api/webrtc/signal",
        remoteAddress: "198.51.100.100",
        payload: { type: "offer", sdp: "v=0\r\ns=offer\r\n" },
      });
      expect(afterTimeout.statusCode).toBe(200);
      const lastPeer = createdPeers[createdPeers.length - 1];
      expect(lastPeer?.closed).toBe(false);

      await app.close();
      expect(lastPeer?.closed).toBe(true);
    } finally {
      await container.dispose();
    }
  });
});

describe("仕様 01 AC-33 POST /api/webrtc/signal の AuthRateLimiter 保護と未承認端末ゲート遮断", () => {
  it("rate-limits 21st request with 429 without consuming lockout and blocks unapproved devices with 401 before creating a peer", async () => {
    const dataDir = await makeTempDir("tesroid-signal-ac33-");
    const clock = new FakeClock(Date.parse("2026-12-28T02:00:00.000Z"));
    const logger = new RecordingLogger();
    const container = createAppContainer(makeEnv(dataDir, "both"), {
      clock,
      logger,
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();

    let peerCreatedCount = 0;
    const createPeer = (): WebRtcServerPeerPort => {
      peerCreatedCount += 1;
      return {
        acceptOfferAndCreateAnswer: async () => "v=0\r\ns=fake\r\n",
        onDataChannel: () => {},
        onDisconnected: () => {},
        close: () => {},
      };
    };
    const app = createHttpServer(container, { webrtc: { createPeer } });

    try {
      await setupWithPinlessCar(app, "1234");

      const unapproved = await app.inject({
        method: "POST",
        url: "/api/webrtc/signal",
        remoteAddress: "198.51.100.50",
        payload: { type: "offer", sdp: "v=0\r\ns=unapproved\r\n" },
      });
      expect(unapproved.statusCode).toBe(401);
      expect(unapproved.json()).toMatchObject({ code: "DEVICE_UNAPPROVED" });
      expect(peerCreatedCount).toBe(0);

      for (let i = 0; i < 19; i += 1) {
        const res = await app.inject({
          method: "POST",
          url: "/api/webrtc/signal",
          remoteAddress: "198.51.100.50",
          payload: { type: "offer", sdp: "v=0\r\ns=unapproved\r\n" },
        });
        expect(res.statusCode).toBe(401);
      }

      const rateLimited = await app.inject({
        method: "POST",
        url: "/api/webrtc/signal",
        remoteAddress: "198.51.100.50",
        payload: { type: "offer", sdp: "v=0\r\ns=unapproved\r\n" },
      });
      expect(rateLimited.statusCode).toBe(429);
      expect(Number(rateLimited.headers["retry-after"])).toBeGreaterThanOrEqual(1);
      expect(container.auth.getLockoutStatus().consecutiveFailures).toBe(0);

      const events = logger.entries.filter((e) => e.event === "auth_rate_limited");
      expect(events).toEqual([
        { event: "auth_rate_limited", fields: { surface: "webrtc_signal" } },
      ]);
      expect(JSON.stringify(events)).not.toContain("198.51.100.50");
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 01 AC-34 WebRTC DataChannel 上の 2 鍵 Cookie 無 PIN 認証と端末解除時の 4401 即時切断", () => {
  it("authenticates DEVICE and SECONDARY_DEVICE pinlessly over real DataChannel and immediately closes with 4401 DEVICE_REVOKED on admin revoke", async () => {
    const dataDir = await makeTempDir("tesroid-signal-ac34-");
    const container = createAppContainer(makeEnv(dataDir, "both"), {
      clock: new FakeClock(),
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const { adminCookie, carDeviceId, carCookie, trustCookie } = await setupWithPinlessCar(
        app,
        "1234",
      );
      const dualCookie = `${carCookie}; ${trustCookie}`;

      const primary = await connectRealWeriftClient(app, dualCookie);
      const secondary = await connectRealWeriftClient(app, dualCookie);
      try {
        expect(primary.transport.sendBinary(encodeAuthFrame({ kind: "DEVICE" }))).toBe(true);
        await waitForCondition(() =>
          primary.controls.some((m) => m.type === "AUTH_OK" && m.role === "PRIMARY"),
        );

        expect(secondary.transport.sendBinary(encodeAuthFrame({ kind: "SECONDARY_DEVICE" }))).toBe(
          true,
        );
        await waitForCondition(() =>
          secondary.controls.some((m) => m.type === "AUTH_OK" && m.role === "SECONDARY_STREAMING"),
        );

        const revokeRes = await app.inject({
          method: "DELETE",
          url: `/pair/api/admin/devices/${carDeviceId}`,
          headers: { cookie: adminCookie },
        });
        expect(revokeRes.statusCode).toBe(200);

        await waitForCondition(() => primary.closes.length > 0 && secondary.closes.length > 0);
        expect(primary.closes[0]).toMatchObject({
          code: WS_CLOSE_CODE.DEVICE_REVOKED,
          terminal: true,
        });
        expect(primary.transport.getStatus()).toBe("TERMINAL_CLOSED");
        expect(secondary.closes[0]).toMatchObject({
          code: WS_CLOSE_CODE.DEVICE_REVOKED,
          terminal: true,
        });
        expect(secondary.transport.getStatus()).toBe("TERMINAL_CLOSED");
      } finally {
        await primary.close();
        await secondary.close();
      }
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 03 AC-42 GET /api/webrtc/ice-config のモード制御・deviceGate 保護・TURN 資格情報の fail-safe フィルタ", () => {
  it("returns 404 in ws mode, filters TURN credentials when deviceGate is OFF, blocks unapproved devices with 401, and returns STUN+TURN to approved cars with no-store", async () => {
    const iceServersJson = JSON.stringify([
      { urls: "stun:stun.example.test:3478" },
      {
        urls: "turn:turn.example.test:3478",
        username: "turn-user",
        credential: "turn-secret",
      },
      {
        urls: "turn:partial.example.test:3478",
        credential: "partial-secret",
      },
    ]);

    const wsDir = await makeTempDir("tesroid-ice-ws-");
    const wsContainer = createAppContainer(
      { ...makeEnv(wsDir, "ws"), webrtcIceServersJson: iceServersJson },
      { clock: new FakeClock(), browser: makeFakeBrowser(), encoder: makeFakeEncoder() },
    );
    await wsContainer.coordinator.initialize();
    const wsApp = createHttpServer(wsContainer);
    try {
      const wsRes = await wsApp.inject({ method: "GET", url: "/api/webrtc/ice-config" });
      expect(wsRes.statusCode).toBe(404);
    } finally {
      await wsApp.close();
      await wsContainer.dispose();
    }

    const bothDir = await makeTempDir("tesroid-ice-both-");
    const bothContainer = createAppContainer(
      { ...makeEnv(bothDir, "both"), webrtcIceServersJson: iceServersJson },
      { clock: new FakeClock(), browser: makeFakeBrowser(), encoder: makeFakeEncoder() },
    );
    await bothContainer.coordinator.initialize();
    const bothApp = createHttpServer(bothContainer);
    try {
      // deviceGate OFF: STUN only, TURN credentials stripped fail-safe
      const offRes = await bothApp.inject({ method: "GET", url: "/api/webrtc/ice-config" });
      expect(offRes.statusCode).toBe(200);
      expect(offRes.headers["cache-control"]).toBe("no-store");
      expect(offRes.json()).toEqual({
        iceServers: [{ urls: "stun:stun.example.test:3478" }],
      });
      expect(offRes.body).not.toContain("turn-user");
      expect(offRes.body).not.toContain("turn-secret");
      expect(offRes.body).not.toContain("partial-secret");

      // /api/status never exposes ICE servers
      const statusRes = await bothApp.inject({ method: "GET", url: "/api/status" });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.body).not.toContain("stun.example.test");
      expect(statusRes.body).not.toContain("turn-secret");

      // deviceGate ON: unapproved blocked with 401, approved car gets STUN + TURN
      const { carCookie } = await setupWithPinlessCar(bothApp, "1234");
      const unapprovedRes = await bothApp.inject({ method: "GET", url: "/api/webrtc/ice-config" });
      expect(unapprovedRes.statusCode).toBe(401);
      expect(unapprovedRes.json()).toMatchObject({ code: "DEVICE_UNAPPROVED" });
      expect(unapprovedRes.body).not.toContain("stun.example.test");
      expect(unapprovedRes.body).not.toContain("turn-secret");

      const approvedRes = await bothApp.inject({
        method: "GET",
        url: "/api/webrtc/ice-config",
        headers: { cookie: carCookie },
      });
      expect(approvedRes.statusCode).toBe(200);
      expect(approvedRes.headers["cache-control"]).toBe("no-store");
      expect(approvedRes.json()).toEqual({
        iceServers: [
          { urls: "stun:stun.example.test:3478" },
          {
            urls: "turn:turn.example.test:3478",
            username: "turn-user",
            credential: "turn-secret",
          },
          {
            urls: "turn:partial.example.test:3478",
            credential: "partial-secret",
          },
        ],
      });
    } finally {
      await bothApp.close();
      await bothContainer.dispose();
    }
  });
});
