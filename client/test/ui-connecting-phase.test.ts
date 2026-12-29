import { describe, expect, it } from "vitest";
import type { ConnectionAttemptPhase } from "../src/state/connection-phase.js";
import {
  type BrowserRtcDataChannelLike,
  type BrowserRtcPeerConnectionLike,
  type BrowserRtcStatsReportLike,
  type ClientClock,
  createBrowserWebRtcChannelFactory,
  type TransportAttemptPhase,
} from "../src/transport/index.js";
import { createHarness } from "./helpers/ui-harness.js";

function makeManualClock(): ClientClock {
  return {
    nowMs: () => 1_000,
    setTimeout: () => ({ cancel: () => undefined }),
    clearTimeout: () => undefined,
  };
}

function makeStatsReport(localType: "srflx" | "relay"): BrowserRtcStatsReportLike {
  const entries = new Map<string, unknown>([
    ["t1", { id: "t1", type: "transport", selectedCandidatePairId: "pair-1" }],
    [
      "pair-1",
      {
        id: "pair-1",
        type: "candidate-pair",
        localCandidateId: "loc-1",
        remoteCandidateId: "rem-1",
      },
    ],
    ["loc-1", { id: "loc-1", type: "local-candidate", candidateType: localType }],
    ["rem-1", { id: "rem-1", type: "remote-candidate", candidateType: "srflx" }],
  ]);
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
  send(): void {}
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
  constructor(private readonly statsType: "srflx" | "relay") {}
  createDataChannel(): BrowserRtcDataChannelLike {
    return this.channel;
  }
  async createOffer() {
    return this.localDescription;
  }
  async setLocalDescription(): Promise<void> {}
  async setRemoteDescription(): Promise<void> {}
  async getStats(): Promise<BrowserRtcStatsReportLike> {
    return makeStatsReport(this.statsType);
  }
  close(): void {
    this.connectionState = "closed";
  }
}

async function flushMicrotasks(count = 6): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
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

  it("emits real-time WebRTC phases including ICE path updates from oniceconnectionstatechange and channel open", async () => {
    const peer = new FakePhasePeerConnection("relay");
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

    peer.channel.readyState = "open";
    peer.channel.onopen?.({});
    await flushMicrotasks(6);

    expect(phases).toEqual([
      { kind: "webrtc_fetching_ice" },
      { kind: "webrtc_gathering_ice", policy: "all" },
      { kind: "webrtc_signaling", policy: "all" },
      { kind: "webrtc_ice_connecting", policy: "all", icePath: "unknown" },
      { kind: "webrtc_ice_connecting", policy: "all", icePath: "turn" },
      { kind: "transport_open", transport: "webrtc", icePath: "turn" },
    ]);

    channel.close();
  });
});
