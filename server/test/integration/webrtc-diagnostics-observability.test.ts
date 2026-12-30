import * as fs from "node:fs/promises";
import type { SystemStatusResponse } from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import type { ServerLogEvent, ServerLogFields, StructuredLogger } from "../../src/infra/index.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import type { WebRtcDataChannelLike } from "../../src/interfaces/transport/webrtc-data-channel-adapter.js";
import { INTERNAL_RELAY_HEADER } from "../../src/interfaces/transport/webrtc-relay-client.js";
import type {
  WebRtcSelectedIcePairInfo,
  WebRtcServerPeerPort,
} from "../../src/interfaces/transport/werift-peer-adapter.js";
import {
  decodeBodyJson,
  FakeRelayServer,
  makeFakeBrowser,
  makeFakeEncoder,
  makeRelayEnv,
  makeTempDir,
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

interface RecordedLogEntry {
  readonly event: ServerLogEvent;
  readonly fields: ServerLogFields;
}

class RecordingLogger implements StructuredLogger {
  readonly entries: RecordedLogEntry[] = [];
  info(event: ServerLogEvent, fields: ServerLogFields): void {
    this.entries.push({ event, fields });
  }
}

class FakeSignalingDataChannel implements WebRtcDataChannelLike {
  readyState: "connecting" | "open" | "closing" | "closed" = "connecting";
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((data: Uint8Array) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  send(): void {}
  close(): void {
    this.readyState = "closed";
  }
  simulateOpen(): void {
    this.readyState = "open";
    this.onopen?.();
  }
  simulateClose(): void {
    this.readyState = "closed";
    this.onclose?.();
  }
}

const SAMPLE_OFFER_SDP = [
  "v=0",
  "o=- 1 2 IN IP4 127.0.0.1",
  "s=-",
  "a=candidate:1 1 UDP 2122260223 192.0.2.10 50000 typ host",
  "a=candidate:2 1 UDP 1686052607 198.51.100.20 51000 typ srflx raddr 192.0.2.10 rport 50000",
  "a=candidate:3 1 TCP 1518280447 192.0.2.11 9 typ host tcptype active",
  "",
].join("\r\n");

const SAMPLE_ANSWER_SDP = [
  "v=0",
  "o=- 3 4 IN IP4 127.0.0.1",
  "s=-",
  "a=candidate:1 1 udp 2122260223 192.0.2.30 52000 typ host",
  "a=candidate:2 1 udp 1686052607 203.0.113.40 53000 typ srflx raddr 192.0.2.30 rport 52000",
  "a=candidate:3 1 udp 41885439 203.0.113.99 3478 typ relay raddr 203.0.113.40 rport 53000",
  "",
].join("\r\n");

class FakeDiagnosticPeer implements WebRtcServerPeerPort {
  private dcHandler: ((ch: WebRtcDataChannelLike) => void) | null = null;
  private disconnectedHandler: (() => void) | null = null;
  readonly channel = new FakeSignalingDataChannel();
  closed = false;

  constructor(
    private readonly onAnswer: () => void,
    private readonly selectedPair: WebRtcSelectedIcePairInfo | null,
  ) {}

  async acceptOfferAndCreateAnswer(): Promise<string> {
    this.onAnswer();
    return SAMPLE_ANSWER_SDP;
  }

  onDataChannel(handler: (channel: WebRtcDataChannelLike) => void): void {
    this.dcHandler = handler;
  }

  onDisconnected(handler: () => void): void {
    this.disconnectedHandler = handler;
  }

  getSelectedIcePair(): WebRtcSelectedIcePairInfo | null {
    return this.selectedPair;
  }

  attachChannel(): void {
    this.dcHandler?.(this.channel);
  }

  triggerDisconnect(): void {
    this.disconnectedHandler?.();
  }

  close(): void {
    this.closed = true;
  }
}

describe("仕様 08 AC-15 GET /api/status の requestViaRelay・webrtcTurnConfigured 診断フィールドと偽装拒否", () => {
  it("reports requestViaRelay accurately (ignoring spoofed headers) and exposes webrtcTurnConfigured without secrets", async () => {
    const relayToken = "relay-secret-ac15-token";
    const turnApiUrl = "https://turn.example.test/v1/turn/keys/key-secret/credentials";
    const turnApiToken = "turn-bearer-secret-ac15";
    const relay = await FakeRelayServer.start(relayServers);

    const noTurnDir = await makeTempDir("tesroid-status-ac15-noturn-", tempDirs);
    const noTurnContainer = createAppContainer(
      makeRelayEnv(noTurnDir, "both", relay.wsUrl, relayToken),
      {
        clock: new FakeClock(),
        browser: makeFakeBrowser(),
        encoder: makeFakeEncoder(),
      },
    );
    await noTurnContainer.coordinator.initialize();
    const noTurnApp = createHttpServer(noTurnContainer);

    try {
      await waitForCondition(() => relay.connections.length === 1);

      const direct = await noTurnApp.inject({
        method: "GET",
        url: "/api/status",
        remoteAddress: "127.0.0.1",
        headers: { [INTERNAL_RELAY_HEADER]: "spoofed-internal-marker" },
      });
      expect(direct.statusCode).toBe(200);
      const directStatus = direct.json<SystemStatusResponse>();
      expect(directStatus.requestViaRelay).toBe(false);
      expect(directStatus.webrtcTurnConfigured).toBe(false);

      const viaRelay = await relay.sendRpc({
        type: "http_request",
        id: "ac15-status-1",
        method: "GET",
        url: "/api/status",
        headers: { [INTERNAL_RELAY_HEADER]: "spoofed-by-client" },
        clientIp: "203.0.113.11",
      });
      expect(viaRelay.statusCode).toBe(200);
      const relayStatus = decodeBodyJson<SystemStatusResponse>(viaRelay);
      expect(relayStatus.requestViaRelay).toBe(true);
      expect(relayStatus.webrtcTurnConfigured).toBe(false);
    } finally {
      await noTurnApp.close();
      await noTurnContainer.dispose();
    }

    const withTurnDir = await makeTempDir("tesroid-status-ac15-turn-", tempDirs);
    const withTurnContainer = createAppContainer(
      {
        ...makeRelayEnv(withTurnDir, "webrtc", relay.wsUrl, relayToken),
        webrtcTurnApiUrl: turnApiUrl,
        webrtcTurnApiToken: turnApiToken,
      },
      {
        clock: new FakeClock(),
        browser: makeFakeBrowser(),
        encoder: makeFakeEncoder(),
      },
    );
    await withTurnContainer.coordinator.initialize();
    const withTurnApp = createHttpServer(withTurnContainer);

    try {
      const res = await withTurnApp.inject({
        method: "GET",
        url: "/api/status",
        remoteAddress: "127.0.0.1",
      });
      expect(res.statusCode).toBe(200);
      const status = res.json<SystemStatusResponse>();
      expect(status.requestViaRelay).toBe(false);
      expect(status.webrtcTurnConfigured).toBe(true);
      const raw = res.body;
      expect(raw).not.toContain(turnApiUrl);
      expect(raw).not.toContain(turnApiToken);
      expect(raw).not.toContain(relayToken);
      expect(raw).not.toContain("203.0.113.11");
    } finally {
      await withTurnApp.close();
      await withTurnContainer.dispose();
    }

    const staticTurnDir = await makeTempDir("tesroid-status-ac15-static-", tempDirs);
    const staticTurnContainer = createAppContainer(
      {
        ...makeRelayEnv(staticTurnDir, "webrtc", relay.wsUrl, relayToken),
        webrtcIceServersJson: JSON.stringify([
          {
            urls: "turns:coturn.example.test:5349?transport=tcp",
            username: "static-turn-user",
            credential: "static-turn-secret",
          },
        ]),
      },
      { clock: new FakeClock(), browser: makeFakeBrowser(), encoder: makeFakeEncoder() },
    );
    await staticTurnContainer.coordinator.initialize();
    const staticTurnApp = createHttpServer(staticTurnContainer);
    try {
      const res = await staticTurnApp.inject({
        method: "GET",
        url: "/api/status",
        remoteAddress: "127.0.0.1",
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<SystemStatusResponse>().webrtcTurnConfigured).toBe(true);
      expect(res.body).not.toContain("static-turn-user");
      expect(res.body).not.toContain("static-turn-secret");
    } finally {
      await staticTurnApp.close();
      await staticTurnContainer.dispose();
    }

    const wsModeDir = await makeTempDir("tesroid-status-ac15-ws-", tempDirs);
    const wsModeContainer = createAppContainer(
      {
        ...makeRelayEnv(wsModeDir, "ws", relay.wsUrl, relayToken),
        webrtcTurnApiUrl: turnApiUrl,
        webrtcTurnApiToken: turnApiToken,
      },
      { clock: new FakeClock(), browser: makeFakeBrowser(), encoder: makeFakeEncoder() },
    );
    await wsModeContainer.coordinator.initialize();
    const wsModeApp = createHttpServer(wsModeContainer);
    try {
      const res = await wsModeApp.inject({
        method: "GET",
        url: "/api/status",
        remoteAddress: "127.0.0.1",
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<SystemStatusResponse>().webrtcTurnConfigured).toBe(false);
    } finally {
      await wsModeApp.close();
      await wsModeContainer.dispose();
    }

    const partialDir = await makeTempDir("tesroid-status-ac15-partial-", tempDirs);
    const partialContainer = createAppContainer(
      {
        ...makeRelayEnv(partialDir, "webrtc", relay.wsUrl, relayToken),
        webrtcTurnApiUrl: turnApiUrl,
        webrtcTurnApiToken: null,
      },
      { clock: new FakeClock(), browser: makeFakeBrowser(), encoder: makeFakeEncoder() },
    );
    await partialContainer.coordinator.initialize();
    const partialApp = createHttpServer(partialContainer);
    try {
      const res = await partialApp.inject({
        method: "GET",
        url: "/api/status",
        remoteAddress: "127.0.0.1",
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<SystemStatusResponse>().webrtcTurnConfigured).toBe(false);
    } finally {
      await partialApp.close();
      await partialContainer.dispose();
    }
  });
});

describe("仕様 08 AC-16 webrtc_ice_lifecycle 構造化ログの候補件数・経路サマリ記録と機密非出力", () => {
  it("logs negotiated candidate counts and connected/failed/timeout outcomes without leaking IPs, ports, or raw SDP", async () => {
    const relayToken = "relay-secret-ac16-token";
    const relay = await FakeRelayServer.start(relayServers);
    const dataDir = await makeTempDir("tesroid-ice-ac16-", tempDirs);
    const clock = new FakeClock();
    const logger = new RecordingLogger();
    const createdPeers: FakeDiagnosticPeer[] = [];

    const scenarios: Array<WebRtcSelectedIcePairInfo | null> = [
      { localType: "relay", remoteType: "srflx", protocol: "udp", path: "turn" },
      { localType: "srflx", remoteType: "host", protocol: "udp", path: "p2p" },
      null,
    ];

    const container = createAppContainer(makeRelayEnv(dataDir, "webrtc", relay.wsUrl, relayToken), {
      clock,
      logger,
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container, {
      webrtc: {
        handshakeTimeoutMs: 5_000,
        createPeer: () => {
          const selected = scenarios[createdPeers.length] ?? null;
          const peer = new FakeDiagnosticPeer(() => {
            clock.advanceByMs(120);
          }, selected);
          createdPeers.push(peer);
          return peer;
        },
      },
    });

    try {
      await waitForCondition(() => relay.connections.length === 1);

      // 1. connected via TURN (through relay)
      const sig1 = await relay.sendRpc({
        type: "http_request",
        id: "ac16-sig-1",
        method: "POST",
        url: "/api/webrtc/signal",
        headers: { "content-type": "application/json" },
        bodyBase64: Buffer.from(
          JSON.stringify({ type: "offer", sdp: SAMPLE_OFFER_SDP }),
          "utf8",
        ).toString("base64"),
        clientIp: "203.0.113.55",
      });
      expect(sig1.statusCode).toBe(200);
      clock.advanceByMs(350);
      createdPeers[0]?.attachChannel();
      createdPeers[0]?.channel.simulateOpen();

      // 2. failed before open (direct)
      const sig2 = await app.inject({
        method: "POST",
        url: "/api/webrtc/signal",
        remoteAddress: "127.0.0.1",
        payload: { type: "offer", sdp: SAMPLE_OFFER_SDP },
      });
      expect(sig2.statusCode).toBe(200);
      clock.advanceByMs(200);
      createdPeers[1]?.triggerDisconnect();

      // 3. timeout before open (direct)
      const sig3 = await app.inject({
        method: "POST",
        url: "/api/webrtc/signal",
        remoteAddress: "127.0.0.1",
        payload: { type: "offer", sdp: SAMPLE_OFFER_SDP },
      });
      expect(sig3.statusCode).toBe(200);
      clock.advanceByMs(5_000);

      const iceLogs = logger.entries.filter((e) => e.event === "webrtc_ice_lifecycle");
      expect(iceLogs).toHaveLength(6);

      expect(iceLogs[0]?.fields).toEqual({
        phase: "negotiated",
        viaRelay: true,
        answerGatherMs: 120,
        offerHost: 2,
        offerSrflx: 1,
        offerRelay: 0,
        offerUdp: 2,
        offerTcp: 1,
        answerHost: 1,
        answerSrflx: 1,
        answerRelay: 1,
        answerUdp: 3,
        answerTcp: 0,
      });
      expect(iceLogs[1]?.fields).toEqual({
        phase: "connected",
        path: "turn",
        localType: "relay",
        remoteType: "srflx",
        protocol: "udp",
        elapsedMs: 470,
      });
      expect(iceLogs[2]?.fields.viaRelay).toBe(false);
      expect(iceLogs[3]?.fields).toEqual({
        phase: "failed",
        path: "p2p",
        localType: "srflx",
        remoteType: "host",
        protocol: "udp",
        elapsedMs: 320,
      });
      expect(iceLogs[5]?.fields).toEqual({
        phase: "timeout",
        path: "unknown",
        localType: "unknown",
        remoteType: "unknown",
        protocol: "unknown",
        elapsedMs: 5_000,
      });

      const serialized = JSON.stringify(iceLogs);
      expect(serialized).not.toContain("192.0.2.");
      expect(serialized).not.toContain("198.51.100.");
      expect(serialized).not.toContain("203.0.113.");
      expect(serialized).not.toContain("50000");
      expect(serialized).not.toContain("52000");
      expect(serialized).not.toContain("a=candidate:");
      expect(serialized).not.toContain(relayToken);
      expect(serialized).not.toContain("webrtc-1");
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});
