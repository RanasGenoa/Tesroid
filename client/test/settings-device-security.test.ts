import { describe, expect, it } from "vitest";
import { createHarness } from "./helpers/ui-harness.js";

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

describe("仕様 07 AC-24 設定モーダルのデバイス認証既定 OFF と ON 時限定オンデマンド QR 招待 UI", () => {
  it("hides extra admin invite button while OFF and shows SVG QR only after tapping invite button while ON", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await flushMicrotasks();

    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-gate-badge"]')?.textContent,
    ).toContain("OFF");
    expect(h.settingsModalRoot.querySelector('[data-action="admin-invite-create"]')).toBeNull();
    expect(h.settingsModalRoot.querySelector('[data-testid="admin-invite-qr-modal"]')).toBeNull();

    // Switch to ON state and reopen settings modal
    h.store.closeModal();
    h.rest.deviceGateStatus = { enabled: true, adminCount: 1, carCount: 1 };
    h.store.openModal({ kind: "settings", activeTab: "general" });
    await flushMicrotasks();

    const inviteBtn = h.settingsModalRoot.querySelector('[data-action="admin-invite-create"]');
    expect(inviteBtn).not.toBeNull();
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

  it("shows loading state with disabled toggle while status is pending and opens DISABLE_CONFIRM once ON status resolves", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    let resolveStatus: () => void = () => {};
    h.rest.getDeviceGateStatus = async () => {
      h.rest.calls.push("GET /api/auth/device-gate");
      await new Promise<void>((resolve) => {
        resolveStatus = resolve;
      });
      return {
        ok: true,
        status: 200,
        data: { enabled: true, adminCount: 1, carCount: 1 },
      };
    };

    h.store.openModal({ kind: "settings", activeTab: "general" });
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-gate-badge"]')?.textContent,
    ).toBe("確認中...");
    const pendingToggle = h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]');
    expect(pendingToggle?.disabled).toBe(true);
    pendingToggle?.click();
    await flushMicrotasks();
    expect(h.settingsModalRoot.querySelector('[data-testid="device-auth-notice-step"]')).toBeNull();

    resolveStatus();
    await flushMicrotasks();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-gate-badge"]')?.textContent,
    ).toContain("ON");
    const readyToggle = h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]');
    expect(readyToggle?.disabled).toBe(false);
    readyToggle?.click();
    await flushMicrotasks();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-auth-disable-confirm"]'),
    ).not.toBeNull();
  });

  it("shows error state with disabled toggle on load failure and recovers via retry button", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    let shouldFail = true;
    h.rest.getDeviceGateStatus = async () => {
      h.rest.calls.push("GET /api/auth/device-gate");
      if (shouldFail) {
        return { ok: false, status: 500, error: "Temporary failure", code: "INTERNAL_ERROR" };
      }
      return { ok: true, status: 200, data: { enabled: true, adminCount: 1, carCount: 2 } };
    };

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await flushMicrotasks();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-gate-badge"]')?.textContent,
    ).toBe("取得失敗");
    expect(h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]')?.disabled).toBe(
      true,
    );
    const retryBtn = h.settingsModalRoot.querySelector('[data-action="device-gate-retry"]');
    expect(retryBtn).not.toBeNull();

    shouldFail = false;
    retryBtn?.click();
    await flushMicrotasks();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-gate-badge"]')?.textContent,
    ).toContain("ON");
    expect(h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]')?.disabled).toBe(
      false,
    );
    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-device-security"]')?.textContent,
    ).toContain("管理用スマホ: 1 台 / 承認済み車載端末: 2 台");
  });
});

describe("仕様 07 AC-26 デバイス認証の 3 ステップ初回ウィザード・注意事項確認", () => {
  it("runs notice -> QR auto-detect -> vehicle confirmation and atomically turns device auth ON, and cancels cleanly", async () => {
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

    // Smartphone consumes invite -> poll auto-advances to Step 3 (confirmation + PIN-less toggle only, no inputs)
    h.rest.adminInviteStatusResult = { ok: true, status: 200, data: { state: "consumed" } };
    h.clock.advanceBy(2_000);
    await flushMicrotasks();
    const confirmStep = h.settingsModalRoot.querySelector(
      '[data-testid="device-auth-confirm-step"]',
    );
    expect(confirmStep).not.toBeNull();
    expect(confirmStep?.querySelector("input")).toBeNull();
    expect(confirmStep?.textContent).toContain("登録が完了しました");
    expect(confirmStep?.textContent).toContain("PIN 省略");

    h.settingsModalRoot.querySelector('[data-action="device-onboarding-pinless-toggle"]')?.click();
    await flushMicrotasks();
    h.settingsModalRoot.querySelector('[data-action="device-onboarding-complete"]')?.click();
    await flushMicrotasks();

    expect(h.rest.onboardingInputs).toEqual([{ pinless: true }]);
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-gate-badge"]')?.textContent,
    ).toContain("ON");
  });

  it("resets stale admin/car counts before issuing fresh QR when starting wizard while OFF", async () => {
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
    const resetIdx = h.rest.calls.indexOf("PUT /api/auth/device-gate");
    const inviteIdx = h.rest.calls.indexOf("POST /api/auth/admin-invite");
    expect(resetIdx).toBeGreaterThanOrEqual(0);
    expect(inviteIdx).toBeGreaterThan(resetIdx);
    expect(h.settingsModalRoot.querySelector('[data-testid="device-auth-qr-step"]')).not.toBeNull();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-device-security"]')?.textContent,
    ).toContain("管理用スマホ: 0 台 / 承認済み車載端末: 0 台");
  });

  it("ignores double-tap on Step 1 next and disables PIN-less toggle while Step 3 submit is in flight", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    let resolveInvite: () => void = () => {};
    h.rest.createAdminInvite = async () => {
      h.rest.calls.push("POST /api/auth/admin-invite");
      await new Promise<void>((resolve) => {
        resolveInvite = resolve;
      });
      return {
        ok: true,
        status: 200,
        data: {
          inviteId: "inv-1",
          invitePath: "/pair/admin/?invite=inv-1",
          inviteUrl: "https://example.test/pair/admin/?invite=inv-1",
          qrSvg: "<svg></svg>",
          expiresAtMs: Date.now() + 600_000,
        },
      };
    };

    let resolveOnboarding: () => void = () => {};
    h.rest.completeDeviceOnboarding = async (input) => {
      h.rest.calls.push("POST /api/auth/device-gate/complete-onboarding");
      h.rest.onboardingInputs.push(input);
      await new Promise<void>((resolve) => {
        resolveOnboarding = resolve;
      });
      return {
        ok: true,
        status: 200,
        data: {
          ok: true,
          gate: { enabled: true, adminCount: 1, carCount: 1 },
          device: {
            id: "dev-car-1",
            kind: "car",
            name: "車載ブラウザ",
            pinless: Boolean(input.pinless),
            createdAtMs: 0,
            lastSeenMs: 0,
          },
        },
      };
    };

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await flushMicrotasks();
    h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]')?.click();
    await flushMicrotasks();

    const nextBtn = h.settingsModalRoot.querySelector('[data-action="device-onboarding-next"]');
    nextBtn?.click();
    h.settingsModalRoot.querySelector('[data-action="device-onboarding-next"]')?.click();
    expect(
      h.settingsModalRoot.querySelector('[data-action="device-onboarding-next"]')?.disabled,
    ).toBe(true);
    expect(h.rest.calls.filter((c) => c === "POST /api/auth/admin-invite")).toHaveLength(1);

    resolveInvite();
    await flushMicrotasks();
    h.rest.adminInviteStatusResult = { ok: true, status: 200, data: { state: "consumed" } };
    h.clock.advanceBy(2_000);
    await flushMicrotasks();

    h.settingsModalRoot.querySelector('[data-action="device-onboarding-complete"]')?.click();
    expect(
      h.settingsModalRoot.querySelector('[data-action="device-onboarding-pinless-toggle"]')
        ?.disabled,
    ).toBe(true);
    resolveOnboarding();
    await flushMicrotasks();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-gate-badge"]')?.textContent,
    ).toContain("ON");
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
    expect(confirmPanel?.textContent).not.toContain("車載 PIN 登録");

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

  it("ignores double-tap on disable confirm while PUT /api/auth/device-gate is in flight", async () => {
    const h = createHarness();
    h.rest.deviceGateStatus = { enabled: true, adminCount: 1, carCount: 2 };
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    let resolveDisable: () => void = () => {};
    h.rest.setDeviceGateEnabled = async (enabled) => {
      h.rest.calls.push("PUT /api/auth/device-gate");
      await new Promise<void>((resolve) => {
        resolveDisable = resolve;
      });
      return { ok: true, status: 200, data: { enabled, adminCount: 0, carCount: 0 } };
    };

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await flushMicrotasks();
    h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]')?.click();
    await flushMicrotasks();

    const confirmBtn = h.settingsModalRoot.querySelector('[data-action="device-gate-confirm-off"]');
    confirmBtn?.click();
    h.settingsModalRoot.querySelector('[data-action="device-gate-confirm-off"]')?.click();
    expect(
      h.settingsModalRoot.querySelector('[data-action="device-gate-confirm-off"]')?.disabled,
    ).toBe(true);
    expect(h.settingsModalRoot.querySelector('[data-action="device-gate-cancel"]')?.disabled).toBe(
      true,
    );
    expect(h.rest.calls.filter((c) => c === "PUT /api/auth/device-gate")).toHaveLength(1);

    resolveDisable();
    await flushMicrotasks();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-gate-badge"]')?.textContent,
    ).toContain("OFF");
  });
});

describe("仕様 07 AC-28 初期セットアップ Step 2 / Step 3 キャンセルおよびモーダル閉鎖時の即時初期化", () => {
  it("calls PUT /api/auth/device-gate reset when cancelling at Step 2 or Step 3, and when closing the modal mid-wizard", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await flushMicrotasks();

    // Cancel at Step 2 (QR waiting) -> calls reset
    h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]')?.click();
    await flushMicrotasks();
    h.settingsModalRoot.querySelector('[data-action="device-onboarding-next"]')?.click();
    await flushMicrotasks();
    expect(h.settingsModalRoot.querySelector('[data-testid="device-auth-qr-step"]')).not.toBeNull();

    h.settingsModalRoot.querySelector('[data-action="device-onboarding-cancel"]')?.click();
    await flushMicrotasks();
    expect(h.rest.calls.filter((c) => c === "PUT /api/auth/device-gate")).toHaveLength(1);
    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-device-security"]')?.textContent,
    ).toContain("管理用スマホ: 0 台 / 承認済み車載端末: 0 台");

    // Cancel at Step 3 (after smartphone enrolled) -> calls reset and clears adminCount
    h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]')?.click();
    await flushMicrotasks();
    h.settingsModalRoot.querySelector('[data-action="device-onboarding-next"]')?.click();
    await flushMicrotasks();
    h.rest.adminInviteStatusResult = { ok: true, status: 200, data: { state: "consumed" } };
    h.clock.advanceBy(2_000);
    await flushMicrotasks();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-auth-confirm-step"]'),
    ).not.toBeNull();

    h.settingsModalRoot.querySelector('[data-action="device-onboarding-cancel"]')?.click();
    await flushMicrotasks();
    expect(h.rest.calls.filter((c) => c === "PUT /api/auth/device-gate")).toHaveLength(2);
    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-device-security"]')?.textContent,
    ).toContain("管理用スマホ: 0 台 / 承認済み車載端末: 0 台");

    // Closing settings modal during Step 3 -> also calls reset
    h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]')?.click();
    await flushMicrotasks();
    h.settingsModalRoot.querySelector('[data-action="device-onboarding-next"]')?.click();
    await flushMicrotasks();
    h.clock.advanceBy(2_000);
    await flushMicrotasks();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="device-auth-confirm-step"]'),
    ).not.toBeNull();

    h.store.closeModal();
    await flushMicrotasks();
    expect(h.rest.calls.filter((c) => c === "PUT /api/auth/device-gate")).toHaveLength(3);
  });

  it("does not abort onboarding when closing modal while Step 3 submit is in-flight, and ignores stale invite responses after cancel", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    const onboardingGate: { resolve: () => void } = { resolve: () => {} };
    h.rest.completeDeviceOnboarding = async (input) => {
      h.rest.calls.push("POST /api/auth/device-gate/complete-onboarding");
      h.rest.onboardingInputs.push(input);
      await new Promise<void>((resolve) => {
        onboardingGate.resolve = resolve;
      });
      return {
        ok: true,
        status: 200,
        data: {
          ok: true,
          gate: { enabled: true, adminCount: 1, carCount: 1 },
          device: {
            id: "dev-car-1",
            kind: "car",
            name: "車載ブラウザ",
            pinless: Boolean(input.pinless),
            createdAtMs: 0,
            lastSeenMs: 0,
          },
        },
      };
    };

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await flushMicrotasks();
    h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]')?.click();
    await flushMicrotasks();
    h.settingsModalRoot.querySelector('[data-action="device-onboarding-next"]')?.click();
    await flushMicrotasks();
    h.rest.adminInviteStatusResult = { ok: true, status: 200, data: { state: "consumed" } };
    h.clock.advanceBy(2_000);
    await flushMicrotasks();

    h.settingsModalRoot.querySelector('[data-action="device-onboarding-complete"]')?.click();
    h.store.closeModal();
    onboardingGate.resolve();
    await flushMicrotasks();
    expect(h.rest.calls.filter((c) => c === "PUT /api/auth/device-gate")).toHaveLength(0);

    // Cancel before createAdminInvite resolves -> stale response must not reopen Step 2 QR.
    const inviteGate: { resolve: () => void } = { resolve: () => {} };
    h.rest.createAdminInvite = async () => {
      h.rest.calls.push("POST /api/auth/admin-invite");
      await new Promise<void>((resolve) => {
        inviteGate.resolve = resolve;
      });
      return {
        ok: true,
        status: 200,
        data: {
          inviteId: "stale-inv",
          invitePath: "/pair/admin/?invite=stale",
          inviteUrl: "https://example.test/pair/admin/?invite=stale",
          qrSvg: "<svg></svg>",
          expiresAtMs: Date.now() + 600_000,
        },
      };
    };

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await flushMicrotasks();
    h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]')?.click();
    await flushMicrotasks();
    h.settingsModalRoot.querySelector('[data-action="device-onboarding-next"]')?.click();
    h.settingsModalRoot.querySelector('[data-action="device-onboarding-cancel"]')?.click();
    inviteGate.resolve();
    await flushMicrotasks();
    expect(h.settingsModalRoot.querySelector('[data-testid="device-auth-qr-step"]')).toBeNull();
  });
});
