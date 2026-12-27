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

describe("仕様 07 AC-25 PIN 画面の「PIN なしで接続」ボタンによるタッチ再接続", () => {
  it("renders a touch-only pinless connect button while paused, clears #paused=1, and connects with DEVICE frame", async () => {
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
    const deviceBtn = h.statusRoot.querySelector('[data-action="login-device"]');
    expect(deviceBtn).not.toBeNull();
    expect(deviceBtn?.textContent).toContain("PIN なしで接続");

    deviceBtn?.click();
    expect(location.hash).toBe("");
    expect(h.transport.status).toBe("CONNECTING");
    h.transport.triggerOpen();
    expect(decodeAuthFrame(h.transport.sentFrames[0] ?? new Uint8Array())).toEqual({
      kind: "DEVICE",
    });
  });
});
