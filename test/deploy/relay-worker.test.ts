import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

interface FakeRelaySocket {
  acceptCalled: boolean;
  sent: string[];
  closedWith: Array<{ code?: number; reason?: string }>;
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

interface FakeDurableState {
  acceptWebSocket(ws: FakeRelaySocket, tags?: readonly string[]): void;
  getWebSockets(tag?: string): FakeRelaySocket[];
}

interface RelayWorkerInstance {
  fetch(request: Request): Promise<Response>;
  webSocketMessage(ws: FakeRelaySocket, message: string | ArrayBuffer): void;
  webSocketClose(ws: FakeRelaySocket, code: number): void;
  webSocketError(ws: FakeRelaySocket): void;
}

interface RelayWorkerModule {
  TesroidRelayObject: new (
    state: FakeDurableState,
    env: { WEBRTC_RELAY_TOKEN?: string },
  ) => RelayWorkerInstance;
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const workerModuleUrl = pathToFileURL(
  path.resolve(currentDir, "../../deploy/relay-worker/src/index.mjs"),
).href;

function makeFakeSocket(): FakeRelaySocket {
  const socket: FakeRelaySocket = {
    acceptCalled: false,
    sent: [],
    closedWith: [],
    accept() {
      socket.acceptCalled = true;
    },
    send(data: string) {
      socket.sent.push(data);
    },
    close(code?: number, reason?: string) {
      socket.closedWith.push({ code, reason });
    },
  };
  return socket;
}

function makeFakeDurableState(): FakeDurableState & { remove(ws: FakeRelaySocket): void } {
  const entries: Array<{ ws: FakeRelaySocket; tags: Set<string> }> = [];
  return {
    acceptWebSocket(ws, tags = []) {
      entries.push({ ws, tags: new Set(tags) });
    },
    getWebSockets(tag) {
      return entries.filter((e) => (tag === undefined ? true : e.tags.has(tag))).map((e) => e.ws);
    },
    remove(ws) {
      const idx = entries.findIndex((e) => e.ws === ws);
      if (idx >= 0) {
        entries.splice(idx, 1);
      }
    },
  };
}

async function withCfGlobals<T>(
  createdPairs: Array<{ client: FakeRelaySocket; server: FakeRelaySocket }>,
  fn: () => Promise<T>,
): Promise<T> {
  const globals = globalThis as Record<string, unknown>;
  const origPair = globals.WebSocketPair;
  const origResponse = globals.Response;

  class FakeWebSocketPair {
    0: FakeRelaySocket;
    1: FakeRelaySocket;
    constructor() {
      const client = makeFakeSocket();
      const server = makeFakeSocket();
      this[0] = client;
      this[1] = server;
      createdPairs.push({ client, server });
    }
  }

  function PatchedResponse(body: BodyInit | null | undefined, init?: ResponseInit) {
    if (init?.status === 101) {
      return {
        status: 101,
        webSocket: (init as { webSocket?: unknown }).webSocket,
      } as unknown as Response;
    }
    return new (origResponse as typeof Response)(body, init);
  }

  globals.WebSocketPair = FakeWebSocketPair;
  globals.Response = PatchedResponse;
  try {
    return await fn();
  } finally {
    if (origPair === undefined) {
      delete globals.WebSocketPair;
    } else {
      globals.WebSocketPair = origPair;
    }
    globals.Response = origResponse;
  }
}

describe("deploy/relay-worker WebSocket Hibernation API", () => {
  it("accepts home relay via state.acceptWebSocket, survives instance recreation, isolates stale socket events, and fails pending requests on final disconnect", async () => {
    const mod = (await import(workerModuleUrl)) as RelayWorkerModule;
    const state = makeFakeDurableState();
    const env = { WEBRTC_RELAY_TOKEN: "test-relay-token" };
    const createdPairs: Array<{ client: FakeRelaySocket; server: FakeRelaySocket }> = [];

    await withCfGlobals(createdPairs, async () => {
      // 1. Initial upgrade uses Hibernation API (acceptWebSocket, never server.accept)
      const firstObj = new mod.TesroidRelayObject(state, env);
      const upgradeRes = await firstObj.fetch(
        new Request("https://relay.example.test/_relay/connect", {
          headers: {
            upgrade: "websocket",
            authorization: "Bearer test-relay-token",
          },
        }),
      );
      expect(upgradeRes.status).toBe(101);
      const firstServer = createdPairs[0]?.server;
      expect(firstServer).toBeDefined();
      if (firstServer === undefined) return;
      expect(firstServer.acceptCalled).toBe(false);
      expect(state.getWebSockets("home")).toEqual([firstServer]);

      // 2. Simulate hibernation wake-up with a brand-new TesroidRelayObject instance
      const wokenObj = new mod.TesroidRelayObject(state, env);
      const reqPromise = wokenObj.fetch(new Request("https://relay.example.test/api/health"));
      expect(firstServer.sent).toHaveLength(1);
      const sentEnv = JSON.parse(firstServer.sent[0] ?? "{}") as { id: string; url: string };
      expect(sentEnv.url).toBe("/api/health");

      wokenObj.webSocketMessage(
        firstServer,
        JSON.stringify({
          type: "http_response",
          id: sentEnv.id,
          statusCode: 200,
          headers: { "content-type": "application/json" },
          bodyBase64: Buffer.from('{"ok":true}').toString("base64"),
        }),
      );
      const res = await reqPromise;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });

      // 3. Replace socket and verify stale socket events do not disturb the new socket
      const upgradeRes2 = await wokenObj.fetch(
        new Request("https://relay.example.test/_relay/connect", {
          headers: {
            upgrade: "websocket",
            authorization: "Bearer test-relay-token",
          },
        }),
      );
      expect(upgradeRes2.status).toBe(101);
      const secondServer = createdPairs[1]?.server;
      expect(secondServer).toBeDefined();
      if (secondServer === undefined) return;
      expect(firstServer.closedWith).toHaveLength(1);

      const secondReqPromise = wokenObj.fetch(new Request("https://relay.example.test/api/status"));
      const sentEnv2 = JSON.parse(secondServer.sent[0] ?? "{}") as { id: string };

      // Stale socket message & close must be ignored while secondServer is active
      wokenObj.webSocketMessage(
        firstServer,
        JSON.stringify({
          type: "http_response",
          id: sentEnv2.id,
          statusCode: 500,
          headers: { "content-type": "application/json" },
          bodyBase64: Buffer.from('{"ok":false}').toString("base64"),
        }),
      );
      state.remove(firstServer);
      wokenObj.webSocketClose(firstServer, 1000);

      // Final socket close rejects pending request with 503 HOME_OFFLINE
      state.remove(secondServer);
      wokenObj.webSocketClose(secondServer, 1006);
      const offlineRes = await secondReqPromise;
      expect(offlineRes.status).toBe(503);
      expect(await offlineRes.json()).toMatchObject({ code: "HOME_OFFLINE" });
    });
  });
});
