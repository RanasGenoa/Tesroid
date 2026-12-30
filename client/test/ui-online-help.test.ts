import { buildOnlineHelpUrl, ONLINE_HELP_BASE_URL } from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import { createHarness } from "./helpers/ui-harness.js";

describe("仕様 07 AC-33: 設定ヘッダーおよびガイドモーダルからのバージョン別オンラインヘルプ導線と QR 表示", () => {
  it("設定ヘッダーのヘルプボタンからガイドモーダルを開き、appVersion に応じた URL・リンク・QR コードを表示する", async () => {
    const h = createHarness();
    h.rest.statusResult = {
      ok: true,
      status: 200,
      data: {
        ...(h.rest.statusResult.ok ? h.rest.statusResult.data : ({} as never)),
        appVersion: "2.4.0",
      },
    };
    const expectedUrl = buildOnlineHelpUrl("2.4.0");
    h.rest.onlineHelpResult = {
      ok: true,
      status: 200,
      data: {
        appVersion: "2.4.0",
        docsVersion: "v2.4",
        url: expectedUrl,
        latestUrl: `${ONLINE_HELP_BASE_URL}/latest/`,
        qrSvg:
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
      },
    };

    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await Promise.resolve();

    const helpBtn = h.settingsModalRoot.querySelector('[data-action="open-online-help"]');
    expect(helpBtn).not.toBeNull();
    helpBtn?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));

    expect(h.store.getState().activeModal.kind).toBe("onboarding_guide");
    const link = h.appModalRoot.querySelector('[data-testid="online-help-link"]');
    expect(link?.getAttribute("href")).toBe(expectedUrl);
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(h.appModalRoot.querySelector('[data-testid="online-help-version"]')?.textContent).toBe(
      "v2.4 対応",
    );
    expect(h.appModalRoot.querySelector('[data-testid="online-help-url"]')?.textContent).toBe(
      expectedUrl,
    );
    expect(h.appModalRoot.querySelector('[data-testid="online-help-qr-svg"]')).not.toBeNull();

    h.dispose();
  });

  it("GET /api/help が失敗し appVersion も未取得な場合は latest URL リンクのみへ安全フォールバックする", async () => {
    const h = createHarness();
    h.rest.onlineHelpResult = {
      ok: false,
      status: 503,
      error: "unavailable",
    };

    await h.store.bootstrap();
    h.store.openModal({ kind: "onboarding_guide" });
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));

    const link = h.appModalRoot.querySelector('[data-testid="online-help-link"]');
    expect(link?.getAttribute("href")).toBe(`${ONLINE_HELP_BASE_URL}/latest/`);
    expect(h.appModalRoot.querySelector('[data-testid="online-help-version"]')?.textContent).toBe(
      "最新版",
    );
    expect(h.appModalRoot.querySelector('[data-testid="online-help-qr-svg"]')).toBeNull();

    h.dispose();
  });

  it("初期セットアップウィザード Step 1 でも /api/help を読み込みバージョン対応 URL と QR を表示する", async () => {
    const h = createHarness();
    const expectedUrl = buildOnlineHelpUrl("2.4.0");
    h.rest.statusResult = {
      ok: true,
      status: 200,
      data: {
        ...(h.rest.statusResult.ok ? h.rest.statusResult.data : ({} as never)),
        isSetupCompleted: false,
        appVersion: "2.4.0",
      },
    };
    h.rest.onlineHelpResult = {
      ok: true,
      status: 200,
      data: {
        appVersion: "2.4.0",
        docsVersion: "v2.4",
        url: expectedUrl,
        latestUrl: `${ONLINE_HELP_BASE_URL}/latest/`,
        qrSvg:
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
      },
    };

    await h.store.bootstrap();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));

    expect(h.store.getState().route).toBe("SETUP");
    expect(h.statusRoot.querySelector('[data-testid="online-help-version"]')?.textContent).toBe(
      "v2.4 対応",
    );
    expect(h.statusRoot.querySelector('[data-testid="online-help-url"]')?.textContent).toBe(
      expectedUrl,
    );
    expect(h.statusRoot.querySelector('[data-testid="online-help-qr-svg"]')).not.toBeNull();

    h.dispose();
  });
});
