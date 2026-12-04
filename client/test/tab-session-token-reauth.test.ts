import {
  CHANNEL_ID,
  DEFAULT_APP_SETTINGS,
  encodeServerControlFrame,
  toPublicSettings,
} from "@tesroid/shared";
import { afterAll, describe, expect, it } from "vitest";
import { AppStore } from "../src/state/index.js";
import { BrowserTabSessionStorage } from "../src/state/session-storage.js";
import { ReconnectingWsClient } from "../src/transport/index.js";
import type { WebSocketLike, WebSocketMessageEventLike } from "../src/transport/ports.js";
import { NullPlaybackController, NullRestClient } from "./helpers/fakes.js";
import { FakeClock, FakeMemoryStorage } from "./helpers/ui-harness.js";

class FakeSocket implements WebSocketLike {
  binaryType = "arraybuffer";
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: WebSocketMessageEventLike) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  readonly sent: Uint8Array[] = [];
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  serverSend(bytes: Uint8Array): void {
    this.onmessage?.({ data: bytes });
  }
  send(data: unknown): void {
    if (data instanceof Uint8Array) this.sent.push(data);
  }
  close(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code, reason: "" });
  }
}

function authFrames(sock: FakeSocket): string[] {
  return sock.sent
    .filter((f) => f[0] === CHANNEL_ID.AUTH)
    .map((f) => new TextDecoder().decode(f.subarray(1)));
}

describe("仕様 01 AC-12 タブトークンのブラウザ永続化と再接続時自動再認証", () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");

  function defineAccessorSessionStorage(store: FakeMemoryStorage): void {
    // Window のようにアクセッサ（getter）として定義する。data property ではない。
    Object.defineProperty(globalThis, "sessionStorage", {
      get: () => store,
      configurable: true,
    });
  }

  afterAll(() => {
    if (originalDescriptor !== undefined) {
      Object.defineProperty(globalThis, "sessionStorage", originalDescriptor);
    } else {
      delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
    }
  });

  it("デフォルトバッキングエンドはアクセッサ環境で固定キーに実永続化し load で復元できる", () => {
    const backend = new FakeMemoryStorage();
    defineAccessorSessionStorage(backend);
    try {
      const storage = new BrowserTabSessionStorage();
      storage.save({ token: "tok-1", role: "PRIMARY" });
      const raw = backend.getItem("tesroid.tabSession.v1");
      expect(raw).not.toBeNull();
      expect(JSON.parse(raw as string)).toEqual({ token: "tok-1", role: "PRIMARY" });
      expect(storage.load()).toEqual({ token: "tok-1", role: "PRIMARY" });
    } finally {
      if (originalDescriptor !== undefined) {
        Object.defineProperty(globalThis, "sessionStorage", originalDescriptor);
      } else {
        delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
      }
    }
  });

  it("close 1006 後の自動再接続で PIN 画面に戻らず TOKEN 認証フレームが送信される", async () => {
    const clock = new FakeClock();
    const sockets: FakeSocket[] = [];
    const wsClient = new ReconnectingWsClient({
      clock,
      createSocket: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s as unknown as WebSocketLike;
      },
    });
    const storage = new BrowserTabSessionStorage(new FakeMemoryStorage());
    const store = new AppStore({
      rest: new NullRestClient(),
      transport: wsClient,
      playback: new NullPlaybackController(),
      sessionStorage: storage,
      clock,
      wsUrl: "ws://in-car.example/ws",
    });

    try {
      void store.loginPrimaryPin("1234");
      await new Promise((r) => setTimeout(r, 0));
      expect(sockets).toHaveLength(1);
      const s1 = sockets[0];
      if (s1 === undefined) {
        throw new Error("initial socket missing");
      }
      s1.open();
      s1.serverSend(encodeServerControlFrame({ type: "AUTH_REQUIRED", isSetupCompleted: true }));
      expect(authFrames(s1)).toEqual(["1234"]);
      s1.serverSend(
        encodeServerControlFrame({
          type: "AUTH_OK",
          role: "PRIMARY",
          token: "tok-1",
          streamEpoch: 1,
          settings: toPublicSettings(DEFAULT_APP_SETTINGS),
          powerState: "ACTIVE",
        }),
      );

      s1.close(1006);
      await new Promise((r) => setTimeout(r, 0));
      clock.advanceBy(1_000);
      expect(sockets.length).toBeGreaterThanOrEqual(2);
      const s2 = sockets[1];
      if (s2 === undefined) {
        throw new Error("reconnect socket missing");
      }
      s2.open();

      // onOpen 直後（AUTH_REQUIRED 受信前）に TOKEN 認証が自動送信される。
      expect(authFrames(s2)).toEqual(["TOKEN:tok-1"]);
    } finally {
      store.dispose();
    }
  });
});
