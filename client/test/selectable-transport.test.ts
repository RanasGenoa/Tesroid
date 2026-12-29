import { WS_CLOSE_CODE } from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import {
  type BrowserRtcDataChannelLike,
  type BrowserRtcPeerConnectionLike,
  type ClientClock,
  type ClientTimerHandle,
  createBrowserWebRtcChannelFactory,
  resolveClientIceTransportPolicy,
  resolveClientTransportKind,
  SelectableClientTransport,
  WebRtcClientTransport,
  type WsClientHandlers,
  type WsCloseEventInfo,
  type WsConnectionStatus,
  type WsTransportPort,
} from "../src/transport/index.js";

class StubTransport implements WsTransportPort {
  connectCalls: string[] = [];
  sentFrames: Uint8Array[] = [];
  disconnectCalls = 0;
  status: WsConnectionStatus = "DISCONNECTED";

  connect(url: string, _handlers: WsClientHandlers): void {
    this.connectCalls.push(url);
    this.status = "CONNECTED";
  }

  sendBinary(data: Uint8Array): boolean {
    this.sentFrames.push(data);
    return true;
  }

  disconnect(): void {
    this.disconnectCalls += 1;
    this.status = "DISCONNECTED";
  }

  getStatus(): WsConnectionStatus {
    return this.status;
  }
}

class FakeBrowserRtcPeer implements BrowserRtcPeerConnectionLike {
  iceGatheringState = "gathering";
  connectionState = "new";
  localDescription: { type: string; sdp?: string } | null = null;
  remoteDescription: { type: string; sdp?: string } | null = null;
  closed = false;
  createdChannels: Array<{ label: string; ordered?: boolean; dc: FakeBrowserDataChannel }> = [];
  onicegatheringstatechange: ((event: unknown) => void) | null = null;
  onconnectionstatechange: ((event: unknown) => void) | null = null;

  createDataChannel(
    label: string,
    init?: { readonly ordered?: boolean },
  ): BrowserRtcDataChannelLike {
    const dc = new FakeBrowserDataChannel();
    this.createdChannels.push({ label, ordered: init?.ordered, dc });
    return dc;
  }

  async createOffer() {
    return { type: "offer", sdp: "v=0\r\ns=client-offer\r\n" };
  }

  async setLocalDescription(desc: { readonly type: string; readonly sdp?: string }) {
    this.localDescription = { type: desc.type, sdp: desc.sdp };
    this.iceGatheringState = "complete";
    this.onicegatheringstatechange?.({});
  }

  async setRemoteDescription(desc: { readonly type: string; readonly sdp?: string }) {
    this.remoteDescription = { type: desc.type, sdp: desc.sdp };
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }
}

class FakeBrowserDataChannel implements BrowserRtcDataChannelLike {
  binaryType = "blob";
  readyState = "connecting";
  bufferedAmount = 0;
  sent: Array<Uint8Array | ArrayBuffer> = [];
  closed = false;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  send(data: Uint8Array | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = "closed";
  }
}

function makeManualClock(): ClientClock {
  const now = 0;
  return {
    nowMs: () => now,
    setTimeout: (_cb, _delay): ClientTimerHandle => ({ cancel: () => {} }),
    clearTimeout: (handle) => handle.cancel(),
  };
}

describe("仕様 03 AC-38 GET /api/status と ?transport=webrtc に基づくクライアントトランスポート自動切替", () => {
  it("resolves transport kind strictly from server transportMode and URL query without touching localStorage", () => {
    expect(resolveClientTransportKind("ws", "")).toBe("ws");
    expect(resolveClientTransportKind("ws", "?transport=webrtc")).toBe("ws");
    expect(resolveClientTransportKind("webrtc", "")).toBe("webrtc");
    expect(resolveClientTransportKind("webrtc", "?transport=ws")).toBe("webrtc");
    expect(resolveClientTransportKind("both", "")).toBe("ws");
    expect(resolveClientTransportKind("both", "", false)).toBe("ws");
    expect(resolveClientTransportKind("both", "", true)).toBe("webrtc");
    expect(resolveClientTransportKind("both", "?transport=ws", true)).toBe("webrtc");
    expect(resolveClientTransportKind("both", "?transport=ws")).toBe("ws");
    expect(resolveClientTransportKind("both", "?foo=1&transport=webrtc")).toBe("webrtc");
    expect(resolveClientTransportKind("both", "?transport=WEBRTC")).toBe("webrtc");

    // Ensure SelectableClientTransport never accesses localStorage and delegates cleanly.
    let localStorageAccessed = false;
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        localStorageAccessed = true;
        throw new Error("localStorage must not be accessed");
      },
    });

    try {
      const ws = new StubTransport();
      const rtc = new StubTransport();
      let search = "";
      const selectable = new SelectableClientTransport({
        wsTransport: ws,
        webrtcTransport: rtc,
        getSearchQuery: () => search,
      });

      // Default ws mode
      selectable.connect("ws://localhost:3000/ws", { onBinaryMessage: () => {} });
      expect(selectable.getSelectedKind()).toBe("ws");
      expect(ws.connectCalls).toHaveLength(1);
      expect(rtc.connectCalls).toHaveLength(0);

      // Server announces "both" with ?transport=webrtc -> switches cleanly to webrtc
      search = "?transport=webrtc";
      selectable.setServerTransportMode("both");
      expect(ws.disconnectCalls).toBe(1);
      expect(selectable.getSelectedKind()).toBe("webrtc");
      selectable.connect("ws://localhost:3000/ws", { onBinaryMessage: () => {} });
      expect(rtc.connectCalls).toHaveLength(1);
      expect(selectable.sendBinary(new Uint8Array([1, 2, 3]))).toBe(true);
      expect(rtc.sentFrames).toHaveLength(1);
      expect(selectable.getStatus()).toBe("CONNECTED");
      selectable.disconnect(WS_CLOSE_CODE.NORMAL, "bye");
      expect(rtc.disconnectCalls).toBe(1);

      // Server announces "both" without query on direct access -> falls back to ws
      search = "";
      selectable.setServerTransportMode("both", { requestViaRelay: false });
      expect(selectable.getSelectedKind()).toBe("ws");

      // Server announces "both" without query via external relay -> auto-selects webrtc
      selectable.setServerTransportMode("both", { requestViaRelay: true });
      expect(selectable.getSelectedKind()).toBe("webrtc");

      // Server announces "webrtc" -> forces webrtc regardless of query
      selectable.setServerTransportMode("webrtc");
      expect(selectable.getSelectedKind()).toBe("webrtc");
      expect(localStorageAccessed).toBe(false);
    } finally {
      if (prevStorage !== undefined) {
        Object.defineProperty(globalThis, "localStorage", prevStorage);
      } else {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      }
    }
  });

  it("negotiates Vanilla ICE offer/answer via POST /api/webrtc/signal with same-origin credentials and iceTransportPolicy=all, and closes peer on signaling error", async () => {
    const configs: RTCConfiguration[] = [];
    const peers: FakeBrowserRtcPeer[] = [];
    const requests: Array<{ input: string; init?: RequestInit }> = [];

    const factory = createBrowserWebRtcChannelFactory({
      clock: makeManualClock(),
      iceServers: [],
      createPeerConnection: (cfg) => {
        configs.push(cfg);
        const peer = new FakeBrowserRtcPeer();
        peers.push(peer);
        return peer;
      },
      fetchImpl: async (input, init) => {
        requests.push({ input, init });
        return new Response(JSON.stringify({ type: "answer", sdp: "v=0\r\ns=server-answer\r\n" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const channel = factory("ws://localhost:3000/ws");
    let opened = false;
    const received: Uint8Array[] = [];
    channel.onopen = () => {
      opened = true;
    };
    channel.onmessage = (bytes) => received.push(bytes);

    await new Promise((r) => setTimeout(r, 20));
    expect(configs[0]?.iceTransportPolicy).toBe("all");
    expect(peers[0]?.createdChannels[0]?.label).toBe("tesroid");
    expect(peers[0]?.createdChannels[0]?.ordered).toBe(true);
    expect(requests[0]?.input).toBe("/api/webrtc/signal");
    expect(requests[0]?.init?.credentials).toBe("same-origin");
    expect(peers[0]?.remoteDescription).toEqual({
      type: "answer",
      sdp: "v=0\r\ns=server-answer\r\n",
    });

    const dc = peers[0]?.createdChannels[0]?.dc;
    if (dc === undefined) throw new Error("Expected DataChannel");
    dc.readyState = "open";
    dc.onopen?.({});
    expect(opened).toBe(true);
    expect(channel.readyState).toBe("open");

    channel.send(new Uint8Array([0x01, 0x02]));
    expect(dc.sent).toHaveLength(1);
    dc.onmessage?.({ data: new Uint8Array([0x09, 0x0a]).buffer });
    expect(received).toEqual([new Uint8Array([0x09, 0x0a])]);

    channel.close();
    expect(peers[0]?.closed).toBe(true);

    // Signaling HTTP 500 failure closes PeerConnection and notifies onerror + onclose.
    const failPeers: FakeBrowserRtcPeer[] = [];
    const failFactory = createBrowserWebRtcChannelFactory({
      clock: makeManualClock(),
      iceServers: [],
      createPeerConnection: () => {
        const peer = new FakeBrowserRtcPeer();
        failPeers.push(peer);
        return peer;
      },
      fetchImpl: async () => new Response(JSON.stringify({ ok: false }), { status: 500 }),
    });

    const failChannel = failFactory("ws://localhost:3000/ws");
    let errorCount = 0;
    let closeCount = 0;
    failChannel.onerror = () => {
      errorCount += 1;
    };
    failChannel.onclose = () => {
      closeCount += 1;
    };
    await new Promise((r) => setTimeout(r, 20));
    expect(errorCount).toBe(1);
    expect(closeCount).toBe(1);
    expect(failPeers[0]?.closed).toBe(true);
  });

  it("emits terminal DEVICE_REVOKED (4401) close without retry loop when ice-config or signal returns 401 DEVICE_UNAPPROVED", async () => {
    const closesFromSignal: WsCloseEventInfo[] = [];
    const signalFactory = createBrowserWebRtcChannelFactory({
      clock: makeManualClock(),
      iceServers: [],
      createPeerConnection: () => new FakeBrowserRtcPeer(),
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: false, code: "DEVICE_UNAPPROVED" }), { status: 401 }),
    });
    const signalTransport = new WebRtcClientTransport({
      clock: makeManualClock(),
      createChannel: (url) => signalFactory(url),
    });
    signalTransport.connect("rtc://local/session", {
      onBinaryMessage: () => {},
      onClose: (info) => closesFromSignal.push(info),
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(signalTransport.getStatus()).toBe("TERMINAL_CLOSED");
    expect(closesFromSignal).toEqual([
      { code: WS_CLOSE_CODE.DEVICE_REVOKED, reason: "DEVICE_UNAPPROVED", terminal: true },
    ]);

    let signalCalled = false;
    const iceCloses: WsCloseEventInfo[] = [];
    const iceFactory = createBrowserWebRtcChannelFactory({
      clock: makeManualClock(),
      createPeerConnection: () => new FakeBrowserRtcPeer(),
      fetchImpl: async (input) => {
        if (input === "/api/webrtc/signal") {
          signalCalled = true;
        }
        return new Response(JSON.stringify({ ok: false, code: "DEVICE_UNAPPROVED" }), {
          status: 401,
        });
      },
    });
    const iceTransport = new WebRtcClientTransport({
      clock: makeManualClock(),
      createChannel: (url) => iceFactory(url),
    });
    iceTransport.connect("rtc://local/session", {
      onBinaryMessage: () => {},
      onClose: (info) => iceCloses.push(info),
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(signalCalled).toBe(false);
    expect(iceTransport.getStatus()).toBe("TERMINAL_CLOSED");
    expect(iceCloses).toEqual([
      { code: WS_CLOSE_CODE.DEVICE_REVOKED, reason: "DEVICE_UNAPPROVED", terminal: true },
    ]);
  });

  it("delivers onerror and onclose even when createPeerConnection throws synchronously", async () => {
    const syncThrowFactory = createBrowserWebRtcChannelFactory({
      clock: makeManualClock(),
      iceServers: [],
      createPeerConnection: () => {
        throw new Error("RTCPeerConnection is unavailable");
      },
    });

    const channel = syncThrowFactory("ws://localhost:3000/ws");
    const errors: unknown[] = [];
    let closeCount = 0;
    channel.onerror = (err) => {
      errors.push(err);
    };
    channel.onclose = () => {
      closeCount += 1;
    };

    await new Promise((r) => setTimeout(r, 20));
    expect(errors).toHaveLength(1);
    expect(closeCount).toBe(1);
    expect(channel.readyState).toBe("closed");
  });
});

describe("仕様 03 AC-42 クライアントの GET /api/webrtc/ice-config 取得とフォールバック", () => {
  it("fetches iceServers from GET /api/webrtc/ice-config with same-origin credentials before creating RTCPeerConnection, and falls back to empty array on failure", async () => {
    const configs: RTCConfiguration[] = [];
    const requests: Array<{ input: string; init?: RequestInit }> = [];

    const factory = createBrowserWebRtcChannelFactory({
      clock: makeManualClock(),
      createPeerConnection: (cfg) => {
        configs.push(cfg);
        return new FakeBrowserRtcPeer();
      },
      fetchImpl: async (input, init) => {
        requests.push({ input, init });
        if (input === "/api/webrtc/ice-config") {
          return new Response(
            JSON.stringify({
              iceServers: [
                { urls: "stun:stun.example.test:3478" },
                {
                  urls: "turn:turn.example.test:3478",
                  username: "u",
                  credential: "p",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ type: "answer", sdp: "v=0\r\ns=answer\r\n" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const channel = factory("ws://localhost:3000/ws");
    await new Promise((r) => setTimeout(r, 20));

    expect(requests.map((r) => r.input)).toEqual(["/api/webrtc/ice-config", "/api/webrtc/signal"]);
    expect(requests[0]?.init?.method).toBe("GET");
    expect(requests[0]?.init?.credentials).toBe("same-origin");
    expect(configs[0]?.iceServers).toEqual([
      { urls: "stun:stun.example.test:3478" },
      { urls: "turn:turn.example.test:3478", username: "u", credential: "p" },
    ]);
    channel.close();

    // Error fallback: GET /api/webrtc/ice-config returns 500 -> proceeds with no iceServers
    const fallbackConfigs: RTCConfiguration[] = [];
    const fallbackRequests: string[] = [];
    const fallbackFactory = createBrowserWebRtcChannelFactory({
      clock: makeManualClock(),
      createPeerConnection: (cfg) => {
        fallbackConfigs.push(cfg);
        return new FakeBrowserRtcPeer();
      },
      fetchImpl: async (input) => {
        fallbackRequests.push(input);
        if (input === "/api/webrtc/ice-config") {
          return new Response("server error", { status: 500 });
        }
        return new Response(JSON.stringify({ type: "answer", sdp: "v=0\r\ns=answer\r\n" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const fallbackChannel = fallbackFactory("ws://localhost:3000/ws");
    await new Promise((r) => setTimeout(r, 20));
    expect(fallbackRequests).toEqual(["/api/webrtc/ice-config", "/api/webrtc/signal"]);
    expect(fallbackConfigs[0]?.iceServers).toBeUndefined();
    fallbackChannel.close();
  });
});

describe("仕様 03 AC-43 クライアント ?ice=relay による RTCIceTransportPolicy 切替", () => {
  it("defaults to iceTransportPolicy=all and switches to relay only when ?ice=relay is set without touching localStorage", async () => {
    expect(resolveClientIceTransportPolicy("")).toBe("all");
    expect(resolveClientIceTransportPolicy("?transport=webrtc")).toBe("all");
    expect(resolveClientIceTransportPolicy("?ice=all")).toBe("all");
    expect(resolveClientIceTransportPolicy("?ice=relay")).toBe("relay");
    expect(resolveClientIceTransportPolicy("?transport=webrtc&ice=RELAY")).toBe("relay");

    const configs: RTCConfiguration[] = [];
    const factory = createBrowserWebRtcChannelFactory({
      clock: makeManualClock(),
      iceServers: [{ urls: "stun:stun.example.test:3478" }],
      getIceTransportPolicy: () => resolveClientIceTransportPolicy("?transport=webrtc&ice=relay"),
      createPeerConnection: (cfg) => {
        configs.push(cfg);
        return new FakeBrowserRtcPeer();
      },
      fetchImpl: async () =>
        new Response(JSON.stringify({ type: "answer", sdp: "v=0\r\ns=answer\r\n" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const channel = factory("ws://localhost:3000/ws");
    await new Promise((r) => setTimeout(r, 20));
    expect(configs[0]?.iceTransportPolicy).toBe("relay");
    channel.close();
  });
});
