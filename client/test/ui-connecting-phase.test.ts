import {
  DataChannelReassembler,
  DEFAULT_APP_SETTINGS,
  decodeAuthFrame,
  encodeDataChannelFrames,
  encodeServerControlFrame,
  type ServerControlMessage,
  toPublicSettings,
} from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import {
  AppStore,
  BrowserTabSessionStorage,
  type ConnectionAttemptPhase,
} from "../src/state/index.js";
import {
  type BrowserRtcDataChannelLike,
  type BrowserRtcPeerConnectionLike,
  type BrowserRtcStatsReportLike,
  type ClientClock,
  createBrowserWebRtcChannelFactory,
  type TransportAttemptPhase,
  WebRtcClientTransport,
} from "../src/transport/index.js";
import { PinAndStatusViews, ViewportOverlayView } from "../src/ui/index.js";
import {
  createHarness,
  FakeClock,
  FakeMemoryStorage,
  FakePlaybackController,
  FakeRestClient,
  MockDocument,
} from "./helpers/ui-harness.js";

function makeManualClock(): ClientClock {
  return {
    nowMs: () => 1_000,
    setTimeout: () => ({ cancel: () => undefined }),
    clearTimeout: () => undefined,
  };
}

function makeStatsReport(localType: "srflx" | "relay" | null): BrowserRtcStatsReportLike {
  const entries = new Map<string, unknown>();
  if (localType !== null) {
    entries.set("t1", { id: "t1", type: "transport", selectedCandidatePairId: "pair-1" });
    entries.set("pair-1", {
      id: "pair-1",
      type: "candidate-pair",
      localCandidateId: "loc-1",
      remoteCandidateId: "rem-1",
    });
    entries.set("loc-1", { id: "loc-1", type: "local-candidate", candidateType: localType });
    entries.set("rem-1", { id: "rem-1", type: "remote-candidate", candidateType: "srflx" });
  }
  return {
    forEach(cb) {
      entries.forEach((v, k) => {
        cb(v, k);
      });
    },
  };
}

class FakePhaseDataChannel implements BrowserRtcDataChannelLike {
  binaryType = "arraybuffer";
  readyState = "connecting";
  bufferedAmount = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sentChunks: Uint8Array[] = [];
  readonly sentFrames: Uint8Array[] = [];
  readonly closedFrames: Array<{ readonly code: number; readonly reason: string }> = [];
  private readonly reassembler = new DataChannelReassembler();

  send(data: Uint8Array | ArrayBuffer): void {
    const chunk = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
    this.sentChunks.push(chunk);
    const result = this.reassembler.push(chunk);
    if (result.kind === "data") {
      this.sentFrames.push(result.payload);
    } else if (result.kind === "close") {
      this.closedFrames.push({ code: result.code, reason: result.reason });
    }
  }

  deliverControl(msg: ServerControlMessage): void {
    const payload = encodeServerControlFrame(msg);
    for (const chunk of encodeDataChannelFrames(payload, 1)) {
      this.onmessage?.({ data: chunk });
    }
  }

  simulateOpen(): void {
    this.readyState = "open";
    this.onopen?.({});
  }

  simulateDrop(): void {
    this.readyState = "closed";
    this.onclose?.({});
  }

  close(): void {
    this.readyState = "closed";
  }
}

class FakePhasePeerConnection implements BrowserRtcPeerConnectionLike {
  iceGatheringState = "complete";
  iceConnectionState = "new";
  connectionState = "new";
  localDescription = { type: "offer", sdp: "v=0\r\ns=offer\r\n" };
  onicegatheringstatechange: ((event: unknown) => void) | null = null;
  oniceconnectionstatechange: ((event: unknown) => void) | null = null;
  onconnectionstatechange: ((event: unknown) => void) | null = null;
  readonly channel = new FakePhaseDataChannel();
  closed = false;

  constructor(private readonly getStatsImpl: () => Promise<BrowserRtcStatsReportLike>) {}

  createDataChannel(): BrowserRtcDataChannelLike {
    return this.channel;
  }
  async createOffer() {
    return this.localDescription;
  }
  async setLocalDescription(): Promise<void> {}
  async setRemoteDescription(): Promise<void> {}
  getStats(): Promise<BrowserRtcStatsReportLike> {
    return this.getStatsImpl();
  }
  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }
}

async function flushMicrotasks(count = 10): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

function createWebRtcIntegrationHarness(options: {
  readonly peers: FakePhasePeerConnection[];
  readonly createPeer: (index: number) => FakePhasePeerConnection;
  readonly iceServers?: readonly RTCIceServer[];
}) {
  const clock = new FakeClock(10_000);
  const rest = new FakeRestClient();
  rest.statusResult = {
    ok: true,
    status: 200,
    data: {
      isSetupCompleted: true,
      hasActiveSession: false,
      powerState: "ACTIVE",
      consecutiveFailures: 0,
      isLocked: false,
      remainingAttempts: 10,
      locale: "ja-JP",
      transportMode: "webrtc",
      requestViaRelay: true,
      webrtcTurnConfigured: true,
    },
  };
  const playback = new FakePlaybackController();
  const storage = new BrowserTabSessionStorage(new FakeMemoryStorage());
  const channelFactory = createBrowserWebRtcChannelFactory({
    baseUrl: "https://relay.example.test",
    clock,
    iceTransportPolicy: "all",
    iceServers: options.iceServers ?? [
      { urls: "stun:stun.example.test:3478" },
      { urls: "turn:turn.example.test:3478", username: "u", credential: "p" },
    ],
    createPeerConnection: () => {
      const peer = options.createPeer(options.peers.length);
      options.peers.push(peer);
      return peer;
    },
    fetchImpl: async () =>
      new Response(JSON.stringify({ type: "answer", sdp: "v=0\r\ns=answer\r\n" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  const transport = new WebRtcClientTransport({
    createChannel: channelFactory,
    clock,
  });
  const store = new AppStore({
    rest,
    transport,
    playback,
    sessionStorage: storage,
    clock,
    wsUrl: "wss://relay.example.test/ws",
  });

  const doc = new MockDocument();
  const statusRoot = doc.createElement("div");
  const overlayRoot = doc.createElement("div");
  const statusView = new PinAndStatusViews(store);
  const overlayView = new ViewportOverlayView(store);
  statusView.mount(statusRoot as unknown as HTMLElement);
  overlayView.mount(overlayRoot as unknown as HTMLElement);
  const unsubscribe = store.subscribe((next) => {
    statusView.render(next);
    overlayView.render(next);
  });

  return {
    clock,
    rest,
    playback,
    transport,
    store,
    statusRoot,
    overlayRoot,
    dispose: () => {
      unsubscribe();
      statusView.unmount();
      overlayView.unmount();
      store.dispose();
    },
  };
}

describe("仕様 07 AC-34 接続中・再接続中モーダルのリアルタイム経路・接続フェーズ表示", () => {
  it("renders every ConnectionAttemptPhase in both CONNECTING card and reconnecting overlay without forbidden APIs", () => {
    const h = createHarness();
    const pinStatusHost = h.statusRoot;
    const overlayHost = h.overlayRoot;

    const cases: ReadonlyArray<{
      readonly phase: ConnectionAttemptPhase;
      readonly badge: string;
      readonly detail: string;
    }> = [
      {
        phase: { kind: "bootstrapping" },
        badge: "確認中",
        detail: "サーバー状態を確認中...",
      },
      {
        phase: { kind: "reconnecting", transport: "ws", route: "direct" },
        badge: "WebSocket 直結",
        detail: "再接続を待機中...",
      },
      {
        phase: { kind: "reconnecting", transport: "webrtc", route: "relay" },
        badge: "WebRTC リレー経由",
        detail: "再接続を待機中...",
      },
      {
        phase: { kind: "ws_connecting", route: "direct" },
        badge: "WebSocket 直結",
        detail: "WebSocket 直結で接続中...",
      },
      {
        phase: { kind: "webrtc_fetching_ice", route: "relay" },
        badge: "WebRTC リレー経由",
        detail: "ICE 設定を取得中...",
      },
      {
        phase: {
          kind: "webrtc_gathering_ice",
          route: "relay",
          policy: "all",
          turnConfigured: false,
        },
        badge: "WebRTC リレー経由",
        detail: "P2P 候補を収集中...",
      },
      {
        phase: {
          kind: "webrtc_gathering_ice",
          route: "relay",
          policy: "all",
          turnConfigured: true,
        },
        badge: "WebRTC リレー経由",
        detail: "P2P / TURN 候補を収集中...",
      },
      {
        phase: {
          kind: "webrtc_gathering_ice",
          route: "relay",
          policy: "relay",
          turnConfigured: true,
        },
        badge: "WebRTC リレー経由 (TURN 強制)",
        detail: "TURN リレー候補を収集中...",
      },
      {
        phase: { kind: "webrtc_signaling", route: "direct", policy: "all" },
        badge: "WebRTC 直結",
        detail: "シグナリング応答待機中...",
      },
      {
        phase: {
          kind: "webrtc_ice_connecting",
          route: "relay",
          policy: "all",
          icePath: "unknown",
        },
        badge: "WebRTC リレー経由",
        detail: "P2P 接続待機中...",
      },
      {
        phase: {
          kind: "webrtc_ice_connecting",
          route: "relay",
          policy: "relay",
          icePath: "unknown",
        },
        badge: "WebRTC リレー経由 (TURN 強制)",
        detail: "TURN 接続待機中...",
      },
      {
        phase: {
          kind: "webrtc_ice_connecting",
          route: "relay",
          policy: "all",
          icePath: "p2p",
        },
        badge: "WebRTC リレー経由 (P2P)",
        detail: "P2P で接続中...",
      },
      {
        phase: {
          kind: "webrtc_ice_connecting",
          route: "relay",
          policy: "all",
          icePath: "turn",
        },
        badge: "WebRTC リレー経由 (TURN)",
        detail: "TURN リレーで接続中...",
      },
      {
        phase: {
          kind: "authenticating",
          transport: "ws",
          route: "direct",
          icePath: "unknown",
        },
        badge: "WebSocket 直結",
        detail: "認証中...",
      },
      {
        phase: {
          kind: "authenticating",
          transport: "webrtc",
          route: "relay",
          icePath: "turn",
        },
        badge: "WebRTC リレー経由 (TURN)",
        detail: "認証中...",
      },
    ];

    h.store.dispatch({ type: "SET_ROUTE", route: "CONNECTING" });
    for (const entry of cases) {
      h.store.dispatch({ type: "SET_CONNECTION_PHASE", phase: entry.phase });
      expect(
        pinStatusHost.querySelector('[data-testid="connecting-transport-badge"]')?.textContent,
      ).toBe(entry.badge);
      expect(
        pinStatusHost.querySelector('[data-testid="connecting-transport-detail"]')?.textContent,
      ).toBe(entry.detail);
    }

    h.store.dispatch({ type: "SET_ROUTE", route: "STREAMING" });
    h.store.dispatch({ type: "SET_POWER_STATE", powerState: "ACTIVE" });
    h.store.dispatch({ type: "SET_ROLE", role: "PRIMARY" });
    h.store.dispatch({ type: "SET_WS_STATUS", wsStatus: "CONNECTING" });
    h.store.dispatch({ type: "SET_LOCAL_BUFFER_SURVIVAL", active: false });

    for (const entry of cases) {
      h.store.dispatch({ type: "SET_CONNECTION_PHASE", phase: entry.phase });
      expect(
        overlayHost.querySelector('[data-testid="reconnecting-transport-badge"]')?.textContent,
      ).toBe(entry.badge);
      expect(
        overlayHost.querySelector('[data-testid="reconnecting-transport-detail"]')?.textContent,
      ).toBe(entry.detail);
    }

    expect(pinStatusHost.querySelector("video")).toBeNull();
    expect(overlayHost.querySelector("video")).toBeNull();
    h.dispose();
  });

  it("emits real-time WebRTC phases including hasTurnServer and separated ICE path updates", async () => {
    const peer = new FakePhasePeerConnection(async () => makeStatsReport("relay"));
    const phases: TransportAttemptPhase[] = [];

    const factory = createBrowserWebRtcChannelFactory({
      baseUrl: "https://example.test",
      clock: makeManualClock(),
      iceTransportPolicy: "all",
      iceServers: [{ urls: "stun:stun.example.test:3478" }],
      createPeerConnection: () => peer,
      fetchImpl: async () =>
        new Response(JSON.stringify({ type: "answer", sdp: "v=0\r\ns=answer\r\n" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const channel = factory("/ws");
    channel.onphasechange = (phase) => {
      phases.push(phase);
    };

    await flushMicrotasks(12);

    peer.iceConnectionState = "checking";
    peer.oniceconnectionstatechange?.({});
    await flushMicrotasks(6);

    peer.channel.simulateOpen();
    await flushMicrotasks(6);

    expect(phases).toEqual([
      { kind: "webrtc_fetching_ice" },
      { kind: "webrtc_gathering_ice", policy: "all", hasTurnServer: false },
      { kind: "webrtc_signaling", policy: "all" },
      { kind: "webrtc_ice_connecting", policy: "all", icePath: "unknown" },
      { kind: "webrtc_ice_connecting", policy: "all", icePath: "turn" },
      { kind: "transport_open", transport: "webrtc", icePath: "turn" },
    ]);

    channel.close();
  });

  it("recovers cleanly on WebRTC retry after wrong PIN or DEVICE_NOT_TRUSTED without freezing on CONNECTING", async () => {
    const peers: FakePhasePeerConnection[] = [];
    const h = createWebRtcIntegrationHarness({
      peers,
      createPeer: () => new FakePhasePeerConnection(async () => makeStatsReport("srflx")),
    });

    try {
      await h.store.bootstrap();
      expect(h.store.getState().route).toBe("PIN");

      // 1st attempt: wrong PIN -> server replies AUTH_FAILED without closing the DataChannel
      await h.store.loginPrimaryPin("9999");
      await flushMicrotasks(12);
      expect(peers).toHaveLength(1);
      peers[0]?.channel.simulateOpen();
      await flushMicrotasks(6);
      expect(decodeAuthFrame(peers[0]?.channel.sentFrames[0] ?? new Uint8Array())).toEqual({
        kind: "PRIMARY_PIN",
        pin: "9999",
      });

      peers[0]?.channel.deliverControl({
        type: "AUTH_FAILED",
        reason: "INVALID_PIN",
        remainingAttempts: 9,
      });
      await flushMicrotasks(4);
      expect(h.store.getState().route).toBe("PIN");
      expect(h.store.getState().remainingPinAttempts).toBe(9);

      // 2nd attempt: correct PIN must tear down the previous peer and open a fresh offer
      await h.store.loginPrimaryPin("1234");
      await flushMicrotasks(12);
      expect(peers).toHaveLength(2);
      expect(peers[0]?.closed).toBe(true);
      expect(peers[0]?.channel.closedFrames).toEqual([{ code: 1000, reason: "Reconnecting" }]);

      peers[1]?.channel.simulateOpen();
      await flushMicrotasks(6);
      expect(decodeAuthFrame(peers[1]?.channel.sentFrames[0] ?? new Uint8Array())).toEqual({
        kind: "PRIMARY_PIN",
        pin: "1234",
      });

      peers[1]?.channel.deliverControl({
        type: "AUTH_OK",
        token: "tok-retry-ok",
        role: "PRIMARY",
        powerState: "ACTIVE",
        streamEpoch: 1,
        settings: toPublicSettings(DEFAULT_APP_SETTINGS),
      });
      await flushMicrotasks(4);

      expect(h.store.getState().route).toBe("STREAMING");
      expect(h.store.getState().connectionPhase.kind).toBe("connected");
    } finally {
      h.dispose();
    }

    // DEVICE_NOT_TRUSTED fallback -> PIN login must also succeed without freezing on CONNECTING
    const devicePeers: FakePhasePeerConnection[] = [];
    const dh = createWebRtcIntegrationHarness({
      peers: devicePeers,
      createPeer: () => new FakePhasePeerConnection(async () => makeStatsReport("relay")),
    });
    if (dh.rest.statusResult.ok) {
      dh.rest.statusResult = {
        ...dh.rest.statusResult,
        data: { ...dh.rest.statusResult.data, devicePinlessEligible: true },
      };
    }

    try {
      await dh.store.bootstrap();
      await flushMicrotasks(12);
      expect(devicePeers).toHaveLength(1);
      devicePeers[0]?.channel.simulateOpen();
      await flushMicrotasks(6);
      expect(decodeAuthFrame(devicePeers[0]?.channel.sentFrames[0] ?? new Uint8Array())).toEqual({
        kind: "DEVICE",
      });

      devicePeers[0]?.channel.deliverControl({
        type: "AUTH_FAILED",
        reason: "DEVICE_NOT_TRUSTED",
        remainingAttempts: null,
      });
      await flushMicrotasks(4);
      expect(dh.store.getState().route).toBe("PIN");
      expect(dh.store.getState().systemStatus?.devicePinlessEligible).toBe(false);

      await dh.store.loginPrimaryPin("1234");
      await flushMicrotasks(12);
      expect(devicePeers).toHaveLength(2);
      expect(devicePeers[0]?.closed).toBe(true);
      devicePeers[1]?.channel.simulateOpen();
      await flushMicrotasks(6);
      devicePeers[1]?.channel.deliverControl({
        type: "AUTH_OK",
        token: "tok-pin-after-device",
        role: "PRIMARY",
        powerState: "ACTIVE",
        streamEpoch: 2,
        settings: toPublicSettings(DEFAULT_APP_SETTINGS),
      });
      await flushMicrotasks(4);

      expect(dh.store.getState().route).toBe("STREAMING");
      expect(dh.store.getState().connectionPhase).toEqual({
        kind: "connected",
        transport: "webrtc",
        route: "relay",
        icePath: "turn",
      });
    } finally {
      dh.dispose();
    }
  });

  it("shows reconnecting overlay with consistent waiting detail on TRANSPORT_DROPPED and resets stale webrtcIcePath across reconnect", async () => {
    const peers: FakePhasePeerConnection[] = [];
    const statsByAttempt: Array<"srflx" | "relay" | null> = ["srflx", null];
    const h = createWebRtcIntegrationHarness({
      peers,
      createPeer: (idx) => {
        const statsType = statsByAttempt[idx] ?? null;
        return new FakePhasePeerConnection(async () => makeStatsReport(statsType));
      },
    });

    try {
      await h.store.bootstrap();
      await h.store.loginPrimaryPin("1234");
      await flushMicrotasks(12);

      peers[0]?.channel.simulateOpen();
      await flushMicrotasks(6);
      peers[0]?.channel.deliverControl({
        type: "AUTH_OK",
        token: "tok-drop-1",
        role: "PRIMARY",
        powerState: "ACTIVE",
        streamEpoch: 1,
        settings: toPublicSettings(DEFAULT_APP_SETTINGS),
      });
      await flushMicrotasks(6);

      expect(h.store.getState().route).toBe("STREAMING");
      expect(h.store.getState().webrtcIcePath).toBe("p2p");
      expect(h.overlayRoot.querySelector('[data-testid="overlay-disconnected"]')).toBeNull();

      // Unexpected WebRTC drop (no close frame) -> overlay-disconnected must appear with waiting detail (never "接続完了")
      peers[0]?.channel.simulateDrop();
      await flushMicrotasks(4);

      expect(h.store.getState().wsStatus).toBe("DISCONNECTED");
      expect(h.store.getState().webrtcIcePath).toBe("unknown");
      expect(h.store.getState().connectionPhase).toEqual({
        kind: "reconnecting",
        transport: "webrtc",
        route: "relay",
      });
      expect(h.overlayRoot.querySelector('[data-testid="overlay-disconnected"]')).not.toBeNull();
      expect(
        h.overlayRoot.querySelector('[data-testid="reconnecting-transport-badge"]')?.textContent,
      ).toBe("WebRTC リレー経由");
      expect(
        h.overlayRoot.querySelector('[data-testid="reconnecting-transport-detail"]')?.textContent,
      ).toBe("再接続を待機中...");

      // Advance backoff timer -> 2nd WebRTC attempt starts and updates overlay live without leaking stale "p2p"
      h.clock.advanceBy(1_000);
      await flushMicrotasks(12);
      expect(peers).toHaveLength(2);
      expect(
        h.overlayRoot.querySelector('[data-testid="reconnecting-transport-detail"]')?.textContent,
      ).toBe("P2P 接続待機中...");

      peers[1]?.channel.simulateOpen();
      await flushMicrotasks(6);
      expect(h.store.getState().webrtcIcePath).toBe("unknown");

      peers[1]?.channel.deliverControl({
        type: "AUTH_OK",
        token: "tok-drop-1",
        role: "PRIMARY",
        powerState: "ACTIVE",
        streamEpoch: 1,
        settings: toPublicSettings(DEFAULT_APP_SETTINGS),
      });
      await flushMicrotasks(4);

      expect(h.store.getState().connectionPhase).toEqual({
        kind: "connected",
        transport: "webrtc",
        route: "relay",
        icePath: "unknown",
      });
      expect(h.store.getState().webrtcIcePath).toBe("unknown");
      expect(h.overlayRoot.querySelector('[data-testid="overlay-disconnected"]')).toBeNull();
    } finally {
      h.dispose();
    }
  });

  it("keeps connectionPhase at connected while updating icePath when async probeIcePath resolves after AUTH_OK", async () => {
    const peers: FakePhasePeerConnection[] = [];
    let resolveStats!: (report: BrowserRtcStatsReportLike) => void;
    const statsPromise = new Promise<BrowserRtcStatsReportLike>((resolve) => {
      resolveStats = resolve;
    });

    const h = createWebRtcIntegrationHarness({
      peers,
      createPeer: () => new FakePhasePeerConnection(() => statsPromise),
    });

    try {
      await h.store.bootstrap();
      await h.store.loginPrimaryPin("1234");
      await flushMicrotasks(12);

      peers[0]?.channel.simulateOpen();
      // AUTH_OK arrives BEFORE getStats() resolves
      peers[0]?.channel.deliverControl({
        type: "AUTH_OK",
        token: "tok-race-1",
        role: "PRIMARY",
        powerState: "ACTIVE",
        streamEpoch: 1,
        settings: toPublicSettings(DEFAULT_APP_SETTINGS),
      });
      await flushMicrotasks(4);

      expect(h.store.getState().route).toBe("STREAMING");
      expect(h.store.getState().connectionPhase).toEqual({
        kind: "connected",
        transport: "webrtc",
        route: "relay",
        icePath: "unknown",
      });

      // Now delayed getStats() resolves with TURN -> must stay "connected" and update icePath to "turn"
      resolveStats(makeStatsReport("relay"));
      await flushMicrotasks(6);

      expect(h.store.getState().webrtcIcePath).toBe("turn");
      expect(h.store.getState().connectionPhase).toEqual({
        kind: "connected",
        transport: "webrtc",
        route: "relay",
        icePath: "turn",
      });
    } finally {
      h.dispose();
    }
  });
});
