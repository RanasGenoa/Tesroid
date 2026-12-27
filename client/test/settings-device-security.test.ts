import { describe, expect, it } from "vitest";
import { createHarness } from "./helpers/ui-harness.js";

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

describe("仕様 07 AC-24 設定モーダルのデバイス認証既定 OFF とオンデマンド QR 招待 UI", () => {
  it("renders device auth OFF with QR hidden initially and shows SVG QR only after tapping invite button", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await flushMicrotasks();

    const badge = h.settingsModalRoot.querySelector('[data-testid="device-gate-badge"]');
    const inviteBtn = h.settingsModalRoot.querySelector('[data-action="admin-invite-create"]');

    expect(badge?.textContent).toContain("OFF");
    expect(h.settingsModalRoot.querySelector('[data-testid="admin-invite-qr-modal"]')).toBeNull();

    inviteBtn?.click();
    await flushMicrotasks();

    expect(
      h.settingsModalRoot.querySelector('[data-testid="admin-invite-qr-modal"]'),
    ).not.toBeNull();
    expect(h.settingsModalRoot.querySelector('[data-testid="admin-invite-qr-svg"]')).not.toBeNull();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="admin-invite-url"]')?.textContent,
    ).toContain("/pair/admin/?invite=");
    expect(h.rest.calls).toContain("POST /api/auth/admin-invite");
  });
});

describe("仕様 07 AC-26 デバイス認証の 3 ステップ初回ウィザード・注意事項確認", () => {
  it("runs notice -> QR auto-detect -> PIN registration and atomically turns device auth ON, and cancels cleanly", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await flushMicrotasks();

    // Start wizard -> Step 1 notices
    h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]')?.click();
    await flushMicrotasks();
    const noticeStep = h.settingsModalRoot.querySelector('[data-testid="device-auth-notice-step"]');
    expect(noticeStep?.textContent).toContain("固定ドメイン");
    expect(noticeStep?.textContent).toContain("device-auth.json");

    // Cancel at Step 1 -> stays OFF without calling enable API
    h.settingsModalRoot.querySelector('[data-action="device-onboarding-cancel"]')?.click();
    await flushMicrotasks();
    expect(h.rest.calls).not.toContain("PUT /api/auth/device-gate");
    expect(h.rest.calls).not.toContain("POST /api/auth/device-gate/complete-onboarding");

    // Restart -> Step 2 QR displayed
    h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]')?.click();
    await flushMicrotasks();
    h.settingsModalRoot.querySelector('[data-action="device-onboarding-next"]')?.click();
    await flushMicrotasks();
    expect(h.settingsModalRoot.querySelector('[data-testid="device-auth-qr-step"]')).not.toBeNull();

    // Smartphone consumes invite -> poll auto-advances to Step 3
    h.rest.adminInviteStatusResult = { ok: true, status: 200, data: { state: "consumed" } };
    h.clock.advanceBy(2_000);
    await flushMicrotasks();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-auth-pin-step"]'),
    ).not.toBeNull();

    // Enter PIN and complete onboarding
    const pinInput = h.settingsModalRoot.querySelector(
      '[data-testid="device-onboarding-pin-input"]',
    ) as unknown as { value: string; dispatchEvent(e: { type: string }): boolean };
    pinInput.value = "1234";
    pinInput.dispatchEvent({ type: "input" });
    h.settingsModalRoot.querySelector('[data-action="device-onboarding-complete"]')?.click();
    await flushMicrotasks();

    expect(h.rest.onboardingInputs).toEqual([
      { pin: "1234", deviceName: "車載ブラウザ", pinless: false },
    ]);
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-gate-badge"]')?.textContent,
    ).toContain("ON");
  });

  it("starts fresh QR wizard even when stale admin and car counts exist while OFF", async () => {
    const h = createHarness();
    h.rest.deviceGateStatus = { enabled: false, adminCount: 1, carCount: 1 };
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await flushMicrotasks();

    h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]')?.click();
    await flushMicrotasks();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-auth-notice-step"]'),
    ).not.toBeNull();

    h.settingsModalRoot.querySelector('[data-action="device-onboarding-next"]')?.click();
    await flushMicrotasks();
    expect(h.settingsModalRoot.querySelector('[data-testid="device-auth-qr-step"]')).not.toBeNull();
    expect(h.rest.calls).toContain("POST /api/auth/admin-invite");
  });
});

describe("仕様 07 AC-27 デバイス認証 OFF 時のアプリ内初期化確認パネルと完全リセット", () => {
  it("shows inline reset confirmation before disabling, preserves ON on cancel, and resets counts to 0/0 on confirm", async () => {
    const h = createHarness();
    h.rest.deviceGateStatus = { enabled: true, adminCount: 1, carCount: 2 };
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await flushMicrotasks();

    h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]')?.click();
    await flushMicrotasks();
    const confirmPanel = h.settingsModalRoot.querySelector(
      '[data-testid="device-auth-disable-confirm"]',
    );
    expect(confirmPanel?.textContent).toContain("すべて削除");

    // Cancel keeps ON and does not call API
    h.settingsModalRoot.querySelector('[data-action="device-gate-cancel"]')?.click();
    await flushMicrotasks();
    expect(h.rest.calls).not.toContain("PUT /api/auth/device-gate");
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-gate-badge"]')?.textContent,
    ).toContain("ON");

    // Re-open and confirm OFF -> resets status to 0/0 and badge to OFF
    h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]')?.click();
    await flushMicrotasks();
    h.settingsModalRoot.querySelector('[data-action="device-gate-confirm-off"]')?.click();
    await flushMicrotasks();
    expect(h.rest.calls).toContain("PUT /api/auth/device-gate");
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-gate-badge"]')?.textContent,
    ).toContain("OFF");
    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-device-security"]')?.textContent,
    ).toContain("管理用スマホ: 0 台 / 承認済み車載端末: 0 台");
  });
});
