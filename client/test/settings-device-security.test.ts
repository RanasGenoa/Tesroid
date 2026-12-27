import { describe, expect, it } from "vitest";
import { createHarness } from "./helpers/ui-harness.js";

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
}

describe("仕様 07 AC-24 設定モーダルの端末承認ゲート既定 OFF とオンデマンド QR 招待 UI", () => {
  it("renders gate OFF with toggle disabled when 0 admins and shows QR modal only after tapping invite button", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await flushMicrotasks();

    const badge = h.settingsModalRoot.querySelector('[data-testid="device-gate-badge"]');
    const toggle = h.settingsModalRoot.querySelector('[data-action="device-gate-toggle"]');
    const inviteBtn = h.settingsModalRoot.querySelector('[data-action="admin-invite-create"]');

    expect(badge?.textContent).toContain("OFF");
    expect(toggle?.disabled).toBe(true);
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
