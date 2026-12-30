import { describe, expect, it } from "vitest";
import {
  type BrowserRtcDataChannelLike,
  type BrowserRtcPeerConnectionLike,
  type BrowserRtcStatsReportLike,
  type ClientClock,
  classifyWebRtcIcePathFromStats,
  createBrowserWebRtcChannelFactory,
  SelectableClientTransport,
  type WebRtcIcePath,
  type WsTransportPort,
} from "../src/transport/index.js";
import { createHarness } from "./helpers/ui-harness.js";

function makeReport(entries: ReadonlyArray<readonly [string, unknown]>): BrowserRtcStatsReportLike {
  const map = new Map<string, unknown>(entries);
  return {
    forEach(callback) {
      map.forEach((value, key) => {
        callback(value, key);
      });
    },
  };
}

function makeManualClock(): ClientClock {
  return {
    nowMs: () => 1_000,
    setTimeout: () => ({ cancel: () => undefined }),
    clearTimeout: () => undefined,
  };
}

class FakeStatsRtcDataChannel implements BrowserRtcDataChannelLike {
  binaryType = "arraybuffer";
  readyState = "open";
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

class FakeStatsRtcPeer implements BrowserRtcPeerConnectionLike {
  iceGatheringState = "complete";
  connectionState = "connected";
  localDescription = { type: "offer", sdp: "v=0\r\ns=offer\r\n" };
  onicegatheringstatechange: ((event: unknown) => void) | null = null;
  onconnectionstatechange: ((event: unknown) => void) | null = null;
  constructor(private readonly getStatsImpl: () => Promise<BrowserRtcStatsReportLike>) {}
  createDataChannel(): BrowserRtcDataChannelLike {
    return new FakeStatsRtcDataChannel();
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
    this.connectionState = "closed";
  }
}

function makeStubTransport(icePath: WebRtcIcePath): WsTransportPort {
  return {
    connect: () => undefined,
    sendBinary: () => true,
    disconnect: () => undefined,
    getStatus: () => "CONNECTED",
    getWebRtcIcePath: async () => icePath,
  };
}

describe("仕様 07 AC-32 品質統計タブの WebRTC P2P / TURN 経路判別表示", () => {
  it("classifies ICE path from RTCStatsReport and transport wrappers with safe unknown fallbacks", async () => {
    expect(
      classifyWebRtcIcePathFromStats(
        makeReport([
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
          ["loc-1", { id: "loc-1", type: "local-candidate", candidateType: "srflx" }],
          ["rem-1", { id: "rem-1", type: "remote-candidate", candidateType: "host" }],
        ]),
      ),
    ).toBe("p2p");

    expect(
      classifyWebRtcIcePathFromStats(
        makeReport([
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
          ["loc-1", { id: "loc-1", type: "local-candidate", candidateType: "relay" }],
          ["rem-1", { id: "rem-1", type: "remote-candidate", candidateType: "host" }],
        ]),
      ),
    ).toBe("turn");

    expect(
      classifyWebRtcIcePathFromStats(
        makeReport([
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
          ["loc-1", { id: "loc-1", type: "local-candidate", candidateType: "host" }],
          ["rem-1", { id: "rem-1", type: "remote-candidate", candidateType: "relay" }],
        ]),
      ),
    ).toBe("turn");

    // transport.selectedCandidatePairId 不在時の selected / nominated フォールバック
    expect(
      classifyWebRtcIcePathFromStats(
        makeReport([
          [
            "pair-selected",
            {
              id: "pair-selected",
              type: "candidate-pair",
              selected: true,
              localCandidateId: "loc-1",
              remoteCandidateId: "rem-1",
            },
          ],
          ["loc-1", { id: "loc-1", type: "local-candidate", candidateType: "prflx" }],
          ["rem-1", { id: "rem-1", type: "remote-candidate", candidateType: "srflx" }],
        ]),
      ),
    ).toBe("p2p");

    expect(
      classifyWebRtcIcePathFromStats(
        makeReport([
          [
            "pair-nom",
            {
              id: "pair-nom",
              type: "candidate-pair",
              nominated: true,
              state: "succeeded",
              localCandidateId: "loc-1",
              remoteCandidateId: "rem-1",
            },
          ],
          ["loc-1", { id: "loc-1", type: "local-candidate", candidateType: "relay" }],
          ["rem-1", { id: "rem-1", type: "remote-candidate", candidateType: "srflx" }],
        ]),
      ),
    ).toBe("turn");

    expect(classifyWebRtcIcePathFromStats(makeReport([]))).toBe("unknown");

    // 共有 SSOT (normalizeWebRtcIceCandidateType / classifyWebRtcIcePath) による大文字正規化・未知種別の安全拒否
    expect(
      classifyWebRtcIcePathFromStats(
        makeReport([
          ["t1", { id: "t1", type: "transport", selectedCandidatePairId: "pair-upper" }],
          [
            "pair-upper",
            {
              id: "pair-upper",
              type: "candidate-pair",
              localCandidateId: "loc-upper",
              remoteCandidateId: "rem-upper",
            },
          ],
          ["loc-upper", { id: "loc-upper", type: "local-candidate", candidateType: "RELAY" }],
          ["rem-upper", { id: "rem-upper", type: "remote-candidate", candidateType: "HOST" }],
        ]),
      ),
    ).toBe("turn");

    expect(
      classifyWebRtcIcePathFromStats(
        makeReport([
          ["t1", { id: "t1", type: "transport", selectedCandidatePairId: "pair-bogus" }],
          [
            "pair-bogus",
            {
              id: "pair-bogus",
              type: "candidate-pair",
              localCandidateId: "loc-bogus",
              remoteCandidateId: "rem-bogus",
            },
          ],
          ["loc-bogus", { id: "loc-bogus", type: "local-candidate", candidateType: "bogus" }],
          ["rem-bogus", { id: "rem-bogus", type: "remote-candidate", candidateType: "invalid" }],
        ]),
      ),
    ).toBe("unknown");

    // getStats() が例外を投げた場合・close 済みチャネルは unknown にフォールバックする
    let shouldThrow = false;
    const factory = createBrowserWebRtcChannelFactory({
      clock: makeManualClock(),
      iceServers: [],
      createPeerConnection: () =>
        new FakeStatsRtcPeer(async () => {
          if (shouldThrow) {
            throw new Error("stats unavailable");
          }
          return makeReport([
            ["t1", { id: "t1", type: "transport", selectedCandidatePairId: "p1" }],
            [
              "p1",
              { id: "p1", type: "candidate-pair", localCandidateId: "l1", remoteCandidateId: "r1" },
            ],
            ["l1", { id: "l1", type: "local-candidate", candidateType: "relay" }],
            ["r1", { id: "r1", type: "remote-candidate", candidateType: "host" }],
          ]);
        }),
      fetchImpl: async () =>
        new Response(JSON.stringify({ type: "answer", sdp: "v=0\r\ns=answer\r\n" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const channel = factory("ws://localhost:3000/ws");
    await new Promise((r) => setTimeout(r, 20));
    expect(await channel.getIcePath?.()).toBe("turn");
    shouldThrow = true;
    expect(await channel.getIcePath?.()).toBe("unknown");
    channel.close();
    expect(await channel.getIcePath?.()).toBe("unknown");

    const wsSelectable = new SelectableClientTransport({
      initialServerMode: "ws",
      wsTransport: makeStubTransport("p2p"),
      webrtcTransport: makeStubTransport("turn"),
    });
    expect(await wsSelectable.getWebRtcIcePath()).toBe("unknown");

    const webrtcSelectable = new SelectableClientTransport({
      initialServerMode: "webrtc",
      wsTransport: makeStubTransport("unknown"),
      webrtcTransport: makeStubTransport("p2p"),
    });
    expect(await webrtcSelectable.getWebRtcIcePath()).toBe("p2p");
  });

  it("renders P2P/TURN labels with relay indicator and falls back safely when unknown or on WS", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    const baseSummary = h.rest.metricsSummaryResult.ok ? h.rest.metricsSummaryResult.data : null;
    expect(baseSummary).not.toBeNull();
    if (baseSummary === null) {
      return;
    }

    const readConnectionLabel = (): string | undefined => {
      for (const card of h.settingsModalRoot.querySelectorAll(".metric-card")) {
        if (card.querySelector(".metric-label")?.textContent === "接続状況") {
          return card.querySelector(".metric-value")?.textContent ?? undefined;
        }
      }
      return undefined;
    };

    const assertCase = async (
      transportKind: "ws" | "webrtc",
      requestViaRelay: boolean,
      icePath: WebRtcIcePath,
      expected: string,
    ): Promise<void> => {
      h.transport.transportKind = transportKind;
      h.transport.webrtcIcePath = icePath;
      h.rest.metricsSummaryResult = {
        ok: true,
        status: 200,
        data: {
          ...baseSummary,
          server: {
            cpuUsagePercent: 12.0,
            loadAvg1m: 0.4,
            cpuCores: 4,
            requestViaRelay,
          },
        },
      };
      await h.store.fetchMetricsSummary();
      expect(readConnectionLabel()).toBe(expected);
    };

    h.store.openModal({ kind: "settings", activeTab: "metrics" });
    await Promise.resolve();

    await assertCase("webrtc", false, "p2p", "WebRTC直結 (P2P)");
    await assertCase("webrtc", false, "turn", "WebRTC直結 (TURN)");
    await assertCase("webrtc", true, "p2p", "WebRTCリレー (P2P)");
    await assertCase("webrtc", true, "turn", "WebRTCリレー (TURN)");
    await assertCase("webrtc", false, "unknown", "WebRTC直結");
    await assertCase("webrtc", true, "unknown", "WebRTCリレー経由");
    await assertCase("ws", true, "turn", "WebSocket直結");
  });
});
