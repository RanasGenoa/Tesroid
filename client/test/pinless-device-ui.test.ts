import { decodeAuthFrame, WS_CLOSE_CODE } from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness } from "./helpers/ui-harness.js";

const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
const originalHistory = Object.getOwnPropertyDescriptor(globalThis, "history");

function installFakeLocation(initialHash = ""): {
  location: { hash: string; pathname: string; search: string; reload: () => void };
} {
  const location = {
    hash: initialHash,
    pathname: "/",
    search: "",
    reload: () => {},
  };
  const historyObj = {
    replaceState: (_data: unknown, _unused: string, url?: string | null) => {
      if (typeof url !== "string") return;
      const hashIdx = url.indexOf("#");
      location.hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
    },
  };
  // 実ブラウザ同様の getter アクセッサで定義し、descriptor.value 依存の退行を検知する。
  Object.defineProperty(globalThis, "location", {
    get: () => location,
    configurable: true,
  });
  Object.defineProperty(globalThis, "history", {
    get: () => historyObj,
    configurable: true,
  });
  return { location };
}

afterEach(() => {
  if (originalLocation !== undefined) {
    Object.defineProperty(globalThis, "location", originalLocation);
  } else {
    delete (globalThis as Record<string, unknown>).location;
  }
  if (originalHistory !== undefined) {
    Object.defineProperty(globalThis, "history", originalHistory);
  } else {
    delete (globalThis as Record<string, unknown>).history;
  }
});

describe("仕様 01 AC-27 明示停止時の #paused=1 自動ログイン抑止とフォールバック", () => {
  it("auto-authenticates with DEVICE frame when eligible, silently falls back to PIN on DEVICE_NOT_TRUSTED, and pauses auto-login after explicit disconnect", async () => {
    const { location } = installFakeLocation("");
    const h = createHarness();
    h.rest.statusResult = {
      ok: true,
      status: 200,
      data: {
        isSetupCompleted: true,
        hasActiveSession: false,
        powerState: "ACTIVE",
        consecutiveFailures: 0,
        isLocked: false,
        remainingAttempts: 8,
        locale: "ja-JP",
        devicePinlessEligible: true,
      },
    };

    await h.store.bootstrap();
    expect(h.transport.status).toBe("CONNECTING");
    h.transport.triggerOpen();
    expect(h.transport.sentFrames.length).toBeGreaterThanOrEqual(1);
    const firstFrame = h.transport.sentFrames[0];
    expect(firstFrame).toBeDefined();
    expect(decodeAuthFrame(firstFrame ?? new Uint8Array())).toEqual({ kind: "DEVICE" });

    // Silent fallback when trust token was invalidated server-side.
    h.transport.triggerControl({
      type: "AUTH_FAILED",
      reason: "DEVICE_NOT_TRUSTED",
      remainingAttempts: null,
    });
    expect(h.store.getState().route).toBe("PIN");
    expect(h.store.getState().errorBanner).toBeNull();
    expect(h.store.getState().remainingPinAttempts).toBe(8);
    expect(h.store.getState().systemStatus?.devicePinlessEligible).toBe(false);

    // Explicit disconnect marks #paused=1 so reload does not auto-login.
    h.store.disconnectExplicit();
    expect(location.hash).toBe("#paused=1");

    const hReloaded = createHarness();
    hReloaded.rest.statusResult = {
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
        devicePinlessEligible: true,
      },
    };
    await hReloaded.store.bootstrap();
    expect(hReloaded.store.getState().route).toBe("PIN");
    expect(hReloaded.transport.status).toBe("DISCONNECTED");
  });

  it("clears session and schedules reload without #paused=1 on WS 4401, and clears #paused=1 after PIN AUTH_OK", async () => {
    const { location } = installFakeLocation("#paused=1");
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");
    expect(location.hash).toBe("");
    expect(h.sessionStorage.load()).not.toBeNull();

    h.transport.triggerClose(WS_CLOSE_CODE.DEVICE_REVOKED, "Device revoked");
    expect(h.sessionStorage.load()).toBeNull();
    expect(h.store.getState().isAuthenticated).toBe(false);
    expect(h.store.getState().route).toBe("PIN");
    expect(location.hash).toBe("");
    expect(h.wasReloaded()).toBe(false);
    h.clock.advanceBy(100);
    expect(h.wasReloaded()).toBe(true);
  });
});

describe("仕様 07 AC-25 PIN 画面のタッチ専用・PIN 省略再接続", () => {
  it("connects via the normal primary button with DEVICE frame while paused and clears #paused=1 without a separate device button", async () => {
    const { location } = installFakeLocation("#paused=1");
    const h = createHarness();
    h.rest.statusResult = {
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
        devicePinlessEligible: true,
      },
    };

    await h.store.bootstrap();
    expect(h.statusRoot.querySelector('[data-action="login-device"]')).toBeNull();
    const primaryBtn = h.statusRoot.querySelector('[data-action="login-primary"]');
    expect(primaryBtn).not.toBeNull();

    primaryBtn?.click();
    expect(location.hash).toBe("");
    expect(h.transport.status).toBe("CONNECTING");
    h.transport.triggerOpen();
    expect(decodeAuthFrame(h.transport.sentFrames[0] ?? new Uint8Array())).toEqual({
      kind: "DEVICE",
    });
  });
});

describe("仕様 07 AC-30 PIN 省略端末のログイン画面統合 UI・テンキー無効化・右上設定アイコンからの無 PIN 操作", () => {
  it("disables keypad, hides attempts, connects secondary via SECONDARY_DEVICE, and opens settings via verifyDevice without PIN", async () => {
    installFakeLocation("#paused=1");
    const h = createHarness();
    h.rest.statusResult = {
      ok: true,
      status: 200,
      data: {
        isSetupCompleted: true,
        hasActiveSession: true,
        powerState: "ACTIVE",
        consecutiveFailures: 0,
        isLocked: false,
        remainingAttempts: 10,
        locale: "ja-JP",
        devicePinlessEligible: true,
      },
    };

    await h.store.bootstrap();
    expect(h.statusRoot.querySelector('[data-action="login-device"]')).toBeNull();
    expect(h.statusRoot.querySelector('[data-testid="pin-attempts"]')).toBeNull();
    expect(h.statusRoot.querySelector('[data-testid="pin-display"]')?.textContent).toContain(
      "PIN 省略中",
    );
    const keypadBtns =
      h.statusRoot.querySelector('[data-testid="pin-keypad"]')?.querySelectorAll(".keypad-btn") ??
      [];
    expect(keypadBtns).toHaveLength(12);
    for (const btn of keypadBtns) {
      expect(btn.disabled).toBe(true);
    }

    // Secondary connect button sends SECONDARY_DEVICE without PIN.
    h.statusRoot.querySelector('[data-action="login-secondary"]')?.click();
    h.transport.triggerOpen();
    expect(decodeAuthFrame(h.transport.sentFrames[0] ?? new Uint8Array())).toEqual({
      kind: "SECONDARY_DEVICE",
    });

    // Header menu settings item uses POST /api/auth/verify-device without PIN.
    installFakeLocation("#paused=1");
    const h2 = createHarness();
    h2.rest.statusResult = h.rest.statusResult;
    await h2.store.bootstrap();
    h2.statusRoot.querySelector('[data-action="toggle-pin-menu"]')?.click();
    h2.statusRoot.querySelector('[data-action="open-settings-from-pin"]')?.click();
    expect(h2.statusRoot.querySelector(".pin-menu-backdrop")).toBeNull();
    expect(h2.statusRoot.querySelector('[data-testid="pin-menu-popover"]')).toBeNull();
    await Promise.resolve();
    await Promise.resolve();
    expect(h2.rest.calls).toContain("POST /api/auth/verify-device");
    expect(h2.store.getState().activeModal.kind).toBe("settings");
    h2.store.closeModal();
    expect(h2.statusRoot.querySelector(".pin-menu-backdrop")).toBeNull();
    expect(h2.statusRoot.querySelector('[data-testid="pin-menu-popover"]')).toBeNull();

    // Rear standby menu item sends SECONDARY_DEVICE without PIN.
    installFakeLocation("#paused=1");
    const h3 = createHarness();
    h3.rest.statusResult = h.rest.statusResult;
    await h3.store.bootstrap();
    h3.statusRoot.querySelector('[data-action="toggle-pin-menu"]')?.click();
    h3.statusRoot.querySelector('[data-action="connect-rear-standby"]')?.click();
    h3.transport.triggerOpen();
    expect(decodeAuthFrame(h3.transport.sentFrames[0] ?? new Uint8Array())).toEqual({
      kind: "SECONDARY_DEVICE",
    });

    // Untrusted verifyDevice falls back cleanly to pin_reauth and re-enables keypad.
    installFakeLocation("#paused=1");
    const h4 = createHarness();
    h4.rest.statusResult = h.rest.statusResult;
    h4.rest.verifyDeviceResult = {
      ok: false,
      status: 401,
      error: "Device trust verification failed",
      code: "DEVICE_NOT_TRUSTED",
    };
    await h4.store.bootstrap();
    h4.statusRoot.querySelector('[data-action="toggle-pin-menu"]')?.click();
    h4.statusRoot.querySelector('[data-action="open-settings-from-pin"]')?.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(h4.store.getState().activeModal.kind).toBe("pin_reauth");
    expect(h4.store.getState().systemStatus?.devicePinlessEligible).toBe(false);
    const recoveredKeypadBtns =
      h4.statusRoot.querySelector('[data-testid="pin-keypad"]')?.querySelectorAll(".keypad-btn") ??
      [];
    expect(recoveredKeypadBtns).toHaveLength(12);
    for (const btn of recoveredKeypadBtns) {
      expect(btn.disabled).toBe(false);
    }
  });
});
