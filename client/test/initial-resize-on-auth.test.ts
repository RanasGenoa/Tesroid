import {
  CHANNEL_ID,
  DEFAULT_APP_SETTINGS,
  decodeResizeFrame,
  encodeServerControlFrame,
  PROTOCOL_TIMING,
  type ResizeFrame,
  type ServerControlMessage,
  toPublicSettings,
} from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import { ViewportResizeReporter } from "../src/input/index.js";
import { AppStore } from "../src/state/index.js";
import { BrowserTabSessionStorage } from "../src/state/session-storage.js";
import {
  FakeClock,
  FakeMemoryStorage,
  FakePlaybackController,
  FakeRestClient,
  FakeWsTransport,
} from "./helpers/ui-harness.js";

function extractResizeFrames(sentFrames: readonly Uint8Array[]): ResizeFrame[] {
  const frames: ResizeFrame[] = [];
  for (const raw of sentFrames) {
    if (raw[0] === CHANNEL_ID.RESIZE) {
      frames.push(decodeResizeFrame(raw));
    }
  }
  return frames;
}

function createResizeWiredHarness(viewport: { width: number; height: number; dpr: number }) {
  const clock = new FakeClock(1_000);
  const rest = new FakeRestClient();
  const transport = new FakeWsTransport();
  const playback = new FakePlaybackController();
  const sessionStorage = new BrowserTabSessionStorage(new FakeMemoryStorage());

  let reporter: ViewportResizeReporter | null = null;
  const store = new AppStore({
    rest,
    transport,
    playback,
    sessionStorage,
    clock,
    wsUrl: "wss://example.test/ws",
    onPrimaryAuthorityActivated: () => {
      reporter?.triggerImmediate();
    },
  });

  const observerHolder: { trigger: (() => void) | null } = { trigger: null };
  const fakeViewport = {
    getBoundingClientRect: () =>
      ({ left: 0, top: 0, width: viewport.width, height: viewport.height }) as DOMRect,
    clientWidth: viewport.width,
    clientHeight: viewport.height,
    ownerDocument: { defaultView: null },
  } as unknown as HTMLElement;

  reporter = new ViewportResizeReporter(
    {
      onResizeFrame: (frame) => {
        store.sendResizeFrame(frame);
      },
    },
    {
      clock,
      getDpr: () => viewport.dpr,
      createResizeObserver: (cb) => ({
        observe: () => {
          observerHolder.trigger = cb;
        },
        disconnect: () => {
          observerHolder.trigger = null;
        },
      }),
    },
  );
  reporter.attach(fakeViewport);

  const settings = toPublicSettings(DEFAULT_APP_SETTINGS);
  const sendServerControl = (msg: ServerControlMessage) => {
    transport.handlers?.onBinaryMessage(encodeServerControlFrame(msg));
  };

  return {
    clock,
    transport,
    store,
    reporter,
    settings,
    triggerObserver: () => observerHolder.trigger?.(),
    sendServerControl,
    dispose: () => {
      reporter?.detach();
      store.dispose();
    },
  };
}

describe("仕様 03 AC-31 プライマリ権限確立・昇格・再接続時の初期 RESIZE 即時送信", () => {
  it("未認証時の初回 ResizeObserver 発火が破棄された後でも、PRIMARY の AUTH_OK で現在ビューポート寸法の RESIZE を即時送信する", () => {
    const harness = createResizeWiredHarness({ width: 773, height: 553, dpr: 1.53 });
    try {
      // 未認証（PIN 画面待機中）に初回 ResizeObserver が発火し、デバウンス完了後に破棄される
      harness.triggerObserver();
      harness.clock.advanceBy(PROTOCOL_TIMING.clientResizeDebounceMs);
      expect(extractResizeFrames(harness.transport.sentFrames)).toEqual([]);

      // PRIMARY ログイン完了（AUTH_OK）
      void harness.store.loginPrimaryPin("1234");
      harness.transport.triggerOpen();
      harness.sendServerControl({
        type: "AUTH_OK",
        role: "PRIMARY",
        token: "tok-primary-1",
        streamEpoch: 1,
        settings: harness.settings,
        powerState: "ACTIVE",
      });

      // 後続リサイズやデバウンス待ちなしで即時送信される
      expect(extractResizeFrames(harness.transport.sentFrames)).toEqual([
        { width: 773, height: 553, dprX100: 153 },
      ]);
    } finally {
      harness.dispose();
    }
  });

  it("SECONDARY_STREAMING から ACTING_PRIMARY へ昇格した瞬間に RESIZE を即時送信する", () => {
    const harness = createResizeWiredHarness({ width: 960, height: 640, dpr: 1.25 });
    try {
      harness.triggerObserver();
      harness.clock.advanceBy(PROTOCOL_TIMING.clientResizeDebounceMs);

      void harness.store.loginSecondaryPin("1234");
      harness.transport.triggerOpen();
      harness.sendServerControl({
        type: "AUTH_OK",
        role: "SECONDARY_STREAMING",
        token: "tok-secondary-1",
        streamEpoch: 1,
        settings: harness.settings,
        powerState: "ACTIVE",
      });
      expect(extractResizeFrames(harness.transport.sentFrames)).toEqual([]);

      // プライマリ離脱による代理昇格
      harness.sendServerControl({
        type: "SESSION_ROLE_CHANGED",
        role: "ACTING_PRIMARY",
        streamEpoch: 2,
      });

      expect(extractResizeFrames(harness.transport.sentFrames)).toEqual([
        { width: 960, height: 640, dprX100: 125 },
      ]);
    } finally {
      harness.dispose();
    }
  });

  it("一時切断後の TOKEN 再接続で PRIMARY の AUTH_OK を再受信した際も RESIZE を再送する", () => {
    const harness = createResizeWiredHarness({ width: 773, height: 553, dpr: 1.53 });
    try {
      void harness.store.loginPrimaryPin("1234");
      harness.transport.triggerOpen();
      harness.sendServerControl({
        type: "AUTH_OK",
        role: "PRIMARY",
        token: "tok-primary-1",
        streamEpoch: 1,
        settings: harness.settings,
        powerState: "ACTIVE",
      });
      expect(extractResizeFrames(harness.transport.sentFrames)).toHaveLength(1);

      // 一時切断 → 再接続（サーバー再起動後の再認証などを含む）
      harness.transport.triggerClose(1006, "abnormal", false);
      harness.transport.triggerOpen();
      harness.sendServerControl({
        type: "AUTH_OK",
        role: "PRIMARY",
        token: "tok-primary-1",
        streamEpoch: 1,
        settings: harness.settings,
        powerState: "ACTIVE",
      });

      expect(extractResizeFrames(harness.transport.sentFrames)).toEqual([
        { width: 773, height: 553, dprX100: 153 },
        { width: 773, height: 553, dprX100: 153 },
      ]);
    } finally {
      harness.dispose();
    }
  });

  it("SECONDARY_STREAMING / SECONDARY_STANDBY 認証および待機からの視聴開始では RESIZE を送信しない", () => {
    const harness = createResizeWiredHarness({ width: 773, height: 553, dpr: 1.53 });
    try {
      void harness.store.loginSecondaryPin("1234", true);
      harness.transport.triggerOpen();
      harness.sendServerControl({
        type: "AUTH_OK",
        role: "SECONDARY_STANDBY",
        token: "tok-standby-1",
        streamEpoch: 1,
        settings: harness.settings,
        powerState: "SLEEP_PAUSED",
      });

      harness.sendServerControl({
        type: "PRIMARY_SESSION_STATUS",
        active: true,
        streamEpoch: 2,
      });

      expect(extractResizeFrames(harness.transport.sentFrames)).toEqual([]);
    } finally {
      harness.dispose();
    }
  });
});
