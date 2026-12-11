import { describe, expect, it } from "vitest";
import { createHarness } from "./helpers/ui-harness.js";

describe("仕様 01 AC-20 (PIN 変更時のクライアント自動 PIN 画面復帰・再生停止と残回数保持)", () => {
  it("有効な PIN を保存すると設定モーダルを閉じ、トークン・セッションストレージ破棄と WS 切断・再生 STANDBY 化のうえ PIN 画面へ自動遷移する", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY", undefined, "tok-old");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    expect(h.store.getState().activeModal.kind).toBe("settings");
    expect(h.store.getState().wsStatus).toBe("CONNECTED");
    expect(h.playback.getStreamingState().kind).toBe("LIVE");
    expect(h.rest.token).toBe("tok-old");
    expect(h.sessionStorage.load()?.token).toBe("tok-old");

    // 空文字 PIN や通常設定更新ではセッション・モーダルが維持され、通常の設定反映が行われる
    const eventsBeforeEmpty = h.settingsEvents.length;
    expect(await h.store.saveSettings({ pin: "" })).toBe(true);
    expect(h.store.getState().route).toBe("STREAMING");
    expect(h.store.getState().activeModal.kind).toBe("settings");
    expect(h.rest.token).toBe("tok-old");
    expect(h.sessionStorage.load()?.token).toBe("tok-old");
    expect(h.settingsEvents.length).toBe(eventsBeforeEmpty + 1);

    // 有効な PIN 変更が成功すると不要な設定イベントを発火せず即座に再認証状態（PIN 画面）へ戻る
    const eventsBeforePinChange = h.settingsEvents.length;
    const disconnectsBefore = h.transport.disconnectCalls.length;
    expect(await h.store.saveSettings({ pin: "5678" })).toBe(true);

    expect(h.settingsEvents.length).toBe(eventsBeforePinChange);
    expect(h.store.getState().activeModal.kind).toBe("none");
    expect(h.store.getState().route).toBe("PIN");
    expect(h.store.getState().wsStatus).toBe("DISCONNECTED");
    expect(h.store.getState().localBufferSurvivalActive).toBe(false);
    expect(h.store.getState().isAuthenticated).toBe(false);
    expect(h.store.getState().role).toBeNull();
    expect(h.playback.getStreamingState().kind).toBe("STANDBY");
    expect(h.rest.token).toBeNull();
    expect(h.sessionStorage.load()).toBeNull();
    expect(h.transport.disconnectCalls.length).toBeGreaterThan(disconnectsBefore);

    h.dispose();
  });

  it("他端末で WS 切断後の自動再接続で旧トークンが INVALID_TOKEN (remainingAttempts: null) となった場合、再生を STANDBY 化しセッション情報を破棄してロックアウトせず PIN 画面へ復帰する", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginSecondaryPin("1234");
    h.authenticateWs("SECONDARY_STREAMING", undefined, "tok-sec-old");
    h.store.openModal({ kind: "settings", activeTab: "general" });
    h.playback.stats = { ...h.playback.stats, localVideoBufferedMs: 1_200 };

    // サーバーが PIN 変更に伴い WS を NORMAL(1000) で切断
    h.transport.triggerClose(1000, "PIN changed; re-authentication required", false);
    expect(h.store.getState().localBufferSurvivalActive).toBe(true);

    // 再接続で onOpen が発火し、sessionStorage の旧トークンで TOKEN 認証が送信される
    h.transport.triggerOpen();
    const disconnectsBefore = h.transport.disconnectCalls.length;

    // サーバーから旧トークン失効の AUTH_FAILED (remainingAttempts: null) を受信
    h.transport.triggerControl({
      type: "AUTH_FAILED",
      reason: "INVALID_TOKEN",
      remainingAttempts: null,
    });

    expect(h.store.getState().route).toBe("PIN");
    expect(h.store.getState().wsStatus).toBe("DISCONNECTED");
    expect(h.store.getState().localBufferSurvivalActive).toBe(false);
    expect(h.store.getState().activeModal.kind).toBe("none");
    expect(h.store.getState().isAuthenticated).toBe(false);
    expect(h.store.getState().role).toBeNull();
    expect(h.store.getState().remainingPinAttempts).toBe(10);
    expect(h.playback.getStreamingState().kind).toBe("STANDBY");
    expect(h.rest.token).toBeNull();
    expect(h.sessionStorage.load()).toBeNull();
    expect(h.transport.disconnectCalls.length).toBeGreaterThan(disconnectsBefore);

    h.dispose();
  });
});
