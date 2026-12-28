import fs from "node:fs";
import path from "node:path";
import { DEFAULT_APP_SETTINGS, type HealthResponse, toPublicSettings } from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import {
  dispatchSettingsUpdatedDomEvent,
  SETTINGS_UPDATED_EVENT_NAME,
} from "../src/state/index.js";
import { clientDir, createHarness, type MockElement, MockEvent } from "./helpers/ui-harness.js";

describe("client/ui & client/state (Spec 01, 02, 07)", () => {
  it("Spec 07 AC-03: rejects duplicate favorite URLs in UI, escapes XSS payloads on render, and updates HUD on settings save without optimistic overwrite on failure", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    // Current page matches existing YouTube favorite -> rejected in HUD favorites drawer
    h.transport.triggerControl({
      type: "PAGE_INFO",
      url: "https://www.youtube.com",
      title: "YouTube",
    });
    h.hudRoot.querySelector('[data-action="toggle-favorites"]')?.click();
    h.hudRoot.querySelector('[data-action="favorites-add-current"]')?.click();
    await Promise.resolve();
    expect(h.hudRoot.querySelector('[data-testid="favorites-drawer-error"]')).not.toBeNull();
    expect(h.rest.updatePatches).toHaveLength(0);

    // Settings Browser tab: reject duplicate manual add, reject duplicate edit, escape XSS payload
    h.store.openModal({ kind: "settings", activeTab: "browser" });
    const titleInput = h.settingsModalRoot.querySelector('[data-testid="settings-fav-add-title"]');
    const urlInput = h.settingsModalRoot.querySelector('[data-testid="settings-fav-add-url"]');
    expect(titleInput).not.toBeNull();
    expect(urlInput).not.toBeNull();

    if (titleInput && urlInput) {
      titleInput.value = "Dup YT";
      titleInput.dispatchEvent(new MockEvent("input"));
      urlInput.value = "https://www.youtube.com";
      urlInput.dispatchEvent(new MockEvent("input"));
    }
    h.settingsModalRoot.querySelector('[data-action="settings-fav-add-manual"]')?.click();
    await Promise.resolve();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-browser-error"]'),
    ).not.toBeNull();
    expect(h.rest.updatePatches).toHaveLength(0);

    // Valid XSS-containing title is saved and HTML-escaped on render
    if (titleInput && urlInput) {
      titleInput.value = "<img src=x onerror=alert(1)>";
      titleInput.dispatchEvent(new MockEvent("input"));
      urlInput.value = "https://example.org/safe";
      urlInput.dispatchEvent(new MockEvent("input"));
    }
    h.settingsModalRoot.querySelector('[data-action="settings-fav-add-manual"]')?.click();
    await Promise.resolve();
    expect(
      h.store.getState().settings?.favorites.some((f) => f.url === "https://example.org/safe"),
    ).toBe(true);
    expect(h.settingsModalRoot.innerHTML).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(h.settingsModalRoot.innerHTML).not.toContain("<img src=x");

    // Failed PUT /api/settings never optimistically overwrites settings
    const beforeFavorites = h.store.getState().settings?.favorites;
    h.rest.updateSettingsResults.push({
      ok: false,
      status: 500,
      error: "Write failed",
      code: "INTERNAL_ERROR",
    });
    const saveOk = await h.store.saveSettings({
      favorites: DEFAULT_APP_SETTINGS.favorites.slice(0, 1),
    });
    expect(saveOk).toBe(false);
    expect(h.store.getState().settings?.favorites).toEqual(beforeFavorites);
    expect(h.store.getState().errorBanner).toBe("Write failed");

    // Successful save notifies via callback and CustomEvent
    const ok2 = await h.store.saveSettings({ stream: { fps: 60 } });
    expect(ok2).toBe(true);
    expect(h.settingsEvents.at(-1)?.stream.fps).toBe(60);
    expect(h.hudRoot.querySelector('[data-action="cycle-fps"]')?.textContent).toBe("60 FPS");
    expect(SETTINGS_UPDATED_EVENT_NAME).toBe("tesroid:settings-updated");

    h.dispose();
  });
  it("Spec 07 AC-04: display scale offers fixed 10% steps 60..130 via the touch picker, falls back invalid/out-of-range saved values to 100% without dynamic options, and persists displayScale: 60 immediately on option tap", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY", {
      ...toPublicSettings(DEFAULT_APP_SETTINGS),
      stream: {
        ...DEFAULT_APP_SETTINGS.stream,
        displayScale: 150,
      },
    });

    h.store.openModal({ kind: "settings", activeTab: "general" });
    const control = h.settingsModalRoot.querySelector('[data-testid="settings-display-scale"]');
    expect(control).not.toBeNull();
    // Out-of-range 150 falls back to the default label without a dynamic option
    expect(control?.textContent).toBe("100% (既定)");

    control?.click();
    const rows =
      h.doc.body
        .querySelector('[data-testid="picker-settings-display-scale"]')
        ?.querySelectorAll(".picker-option") ?? [];
    expect(rows.map((r) => r.getAttribute("data-option-value"))).toEqual([
      "60",
      "70",
      "80",
      "90",
      "100",
      "110",
      "120",
      "130",
    ]);
    expect(rows.some((r) => r.getAttribute("data-option-value") === "150")).toBe(false);

    rows.find((r) => r.getAttribute("data-option-value") === "60")?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    expect(h.rest.updatePatches.at(-1)?.stream?.displayScale).toBe(60);
    expect(h.store.getState().settings?.stream.displayScale).toBe(60);

    h.dispose();
  });
  it("Spec 07 AC-06: client source and index.html contain zero native <select> elements (all selection flows use the in-app touch picker)", () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith(".ts")) {
          const source = fs.readFileSync(full, "utf8");
          if (
            /el\(\s*doc,\s*"select"/.test(source) ||
            source.includes('createElement("select")') ||
            source.includes("<select") ||
            source.includes("form-select")
          ) {
            offenders.push(path.relative(clientDir, full));
          }
        }
      }
    };
    walk(path.join(clientDir, "src"));
    const indexHtml = fs.readFileSync(path.join(clientDir, "index.html"), "utf8");
    expect(indexHtml.includes("<select")).toBe(false);
    expect(offenders).toEqual([]);
  });
  it("Spec 07 AC-06: tapping the display scale control opens an in-app picker with the fixed steps and no native option elements", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    h.settingsModalRoot.querySelector('[data-testid="settings-display-scale"]')?.click();

    const picker = h.doc.body.querySelector('[data-testid="picker-settings-display-scale"]');
    expect(picker).not.toBeNull();
    const rows = picker?.querySelectorAll(".picker-option") ?? [];
    expect(rows.map((r) => r.getAttribute("data-option-value"))).toEqual([
      "60",
      "70",
      "80",
      "90",
      "100",
      "110",
      "120",
      "130",
    ]);
    expect(picker?.querySelectorAll("option")).toHaveLength(0);

    h.dispose();
  });
  it("Spec 07 AC-10: tapping a picker option confirms immediately, saves via PUT /api/settings for that field only, and closes the picker", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    h.settingsModalRoot.querySelector('[data-testid="settings-target-buffer"]')?.click();
    const picker = h.doc.body.querySelector('[data-testid="picker-settings-target-buffer"]');
    expect(picker).not.toBeNull();
    const rows = picker?.querySelectorAll(".picker-option") ?? [];
    expect(rows.map((r) => r.getAttribute("data-option-value"))).toEqual([
      "0",
      "2000",
      "5000",
      "10000",
      "20000",
      "30000",
    ]);

    const rowFor = (value: string): MockElement | undefined =>
      rows.find((r) => r.getAttribute("data-option-value") === value);
    rowFor("5000")?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));

    // 混入検知を固めるため対象フィールド参照ではなく送信ペイロード全体を厳密比較する。
    expect(h.rest.updatePatches.at(-1)).toEqual({ stream: { targetBufferMs: 5000 } });
    expect(h.store.getState().settings?.stream.targetBufferMs).toBe(5000);
    expect(h.doc.body.querySelector('[data-testid="picker-settings-target-buffer"]')).toBeNull();

    h.dispose();
  });
  it("Spec 07 AC-11: tapping the picker background closes only the picker and changes no value", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    const patchesBefore = h.rest.updatePatches.length;
    h.settingsModalRoot.querySelector('[data-testid="settings-audio-bitrate"]')?.click();
    const backdrop = h.doc.body.querySelector('[data-testid="picker-settings-audio-bitrate"]');
    expect(backdrop).not.toBeNull();

    backdrop?.dispatchEvent(new MockEvent("click"));

    expect(h.rest.updatePatches.length).toBe(patchesBefore);
    expect(h.store.getState().settings?.stream.audioBitrate).toBe(
      DEFAULT_APP_SETTINGS.stream.audioBitrate,
    );
    expect(h.doc.body.querySelector('[data-testid="picker-settings-audio-bitrate"]')).toBeNull();

    h.dispose();
  });
  it("Spec 07 AC-06: preset and client profile controls open pickers with backend-compatible fixed choices", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    h.settingsModalRoot.querySelector('[data-testid="settings-video-preset"]')?.click();
    const presetRows =
      h.doc.body
        .querySelector('[data-testid="picker-settings-video-preset"]')
        ?.querySelectorAll(".picker-option") ?? [];
    expect(presetRows.map((r) => r.getAttribute("data-option-value"))).toEqual([
      "high",
      "balanced",
      "low_power",
      "custom",
    ]);

    h.settingsModalRoot.querySelector('[data-testid="settings-client-profile"]')?.click();
    const profileRows =
      h.doc.body
        .querySelector('[data-testid="picker-settings-client-profile"]')
        ?.querySelectorAll(".picker-option") ?? [];
    expect(profileRows.map((r) => r.getAttribute("data-option-value"))).toEqual([
      "standard",
      "lightweight",
      "custom",
    ]);

    h.dispose();
  });
});
describe("仕様 07 AC-09 VAAPI custom 詳細編集の保存と反映", () => {
  it("仕様 07 AC-09: 非 custom プリセットでは詳細設定を隠し、custom 選択時に圧縮優先度 1〜7 ピッカーと 2 トグルを表示して各変更を即時 PUT /api/settings へ保存・トースト通知する", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");
    await h.store.fetchHealth();

    h.store.openModal({ kind: "settings", activeTab: "general" });
    expect(h.settingsModalRoot.querySelector('[data-action="settings-general-save"]')).toBeNull();
    // 既定プリセット（balanced）では最大辺長・VAAPI 詳細ともに非表示
    expect(h.settingsModalRoot.querySelector('[data-testid="settings-max-size"]')).toBeNull();
    expect(h.settingsModalRoot.querySelector('[data-testid="settings-vaapi-details"]')).toBeNull();

    // プリセットを custom へ切替えると詳細編集が展開される
    h.settingsModalRoot.querySelector('[data-testid="settings-video-preset"]')?.click();
    const presetRows =
      h.doc.body
        .querySelector('[data-testid="picker-settings-video-preset"]')
        ?.querySelectorAll(".picker-option") ?? [];
    presetRows.find((r) => r.getAttribute("data-option-value") === "custom")?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));

    const details = h.settingsModalRoot.querySelector('[data-testid="settings-vaapi-details"]');
    expect(details).not.toBeNull();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-vaapi-disabled-reason"]'),
    ).toBeNull();

    details?.querySelector('[data-testid="settings-vaapi-compression"]')?.click();
    const rows =
      h.doc.body
        .querySelector('[data-testid="picker-settings-vaapi-compression"]')
        ?.querySelectorAll(".picker-option") ?? [];
    expect(rows.map((r) => r.getAttribute("data-option-value"))).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
    ]);
    rows.find((r) => r.getAttribute("data-option-value") === "3")?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    expect(h.rest.updatePatches.at(-1)?.stream?.vaapi).toEqual({ compressionLevel: 3 });

    h.settingsModalRoot.querySelector('[data-action="settings-toggle-vaapi-color"]')?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    expect(h.rest.updatePatches.at(-1)?.stream?.vaapi).toEqual({ gpuColorConvert: false });

    h.settingsModalRoot.querySelector('[data-action="settings-toggle-vaapi-lowpower"]')?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    expect(h.rest.updatePatches.at(-1)?.stream?.vaapi).toEqual({ lowPower: true });

    expect(h.store.getState().settings?.stream.vaapi).toEqual({
      compressionLevel: 3,
      lowPower: true,
      gpuColorConvert: false,
    });
    expect(h.doc.body.querySelector('[data-testid="app-toast"]')?.textContent).toContain(
      "設定を保存しました",
    );

    // PIN 変更は誤送信防止のため専用のインライン確定ボタンで保存する
    const pinInput = h.settingsModalRoot.querySelector('[data-testid="settings-pin-input"]');
    expect(pinInput).not.toBeNull();
    if (pinInput !== null) {
      pinInput.value = "5678";
      pinInput.dispatchEvent(new MockEvent("input"));
    }
    h.settingsModalRoot.querySelector('[data-action="settings-pin-save"]')?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    expect(h.rest.updatePatches.at(-1)).toEqual({ pin: "5678" });

    h.dispose();
  });
});
describe("仕様 07 AC-12 他バックエンドでの VAAPI 詳細コントロール抑止", () => {
  it("仕様 07 AC-12: NVENC 稼働時に custom プリセットを選んだ場合も VAAPI 詳細コントロールを非表示とし、無効化理由の文案を表示する", async () => {
    const h = createHarness();
    expect(h.rest.healthResult.ok).toBe(true);
    const base = (h.rest.healthResult.ok ? h.rest.healthResult.data : null) as HealthResponse;
    h.rest.healthResult = {
      ok: true,
      status: 200,
      data: { ...base, encoder: { ...base.encoder, backend: "nvenc" } },
    };
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");
    await h.store.fetchHealth();

    h.store.openModal({ kind: "settings", activeTab: "general" });
    h.settingsModalRoot.querySelector('[data-testid="settings-video-preset"]')?.click();
    const presetRows =
      h.doc.body
        .querySelector('[data-testid="picker-settings-video-preset"]')
        ?.querySelectorAll(".picker-option") ?? [];
    presetRows.find((r) => r.getAttribute("data-option-value") === "custom")?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));

    expect(h.settingsModalRoot.querySelector('[data-testid="settings-vaapi-details"]')).toBeNull();
    const reason = h.settingsModalRoot.querySelector(
      '[data-testid="settings-vaapi-disabled-reason"]',
    );
    expect(reason?.textContent).toContain("NVENC");

    h.dispose();
  });
});

describe("仕様 07 AC-13 設定モーダルの定期テレメトリ更新時 DOM・スクロール保持", () => {
  it("仕様 07 AC-01 付則: 1秒周期の PONG / HUD 更新および同一内容のヘルス応答で設定モーダルが再構築されない", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await Promise.resolve();
    const modalBefore = h.settingsModalRoot.querySelector('[data-testid="settings-modal"]');
    expect(modalBefore).not.toBeNull();

    h.transport.triggerControl({
      type: "PONG",
      clientTimestampMs: h.clock.nowMs() - 28,
      serverTimestampMs: h.clock.nowMs(),
      latestMediaPtsUs: 0,
      mode: "LIVE",
      serverRemainingBufferMs: 0,
      primaryRenderedPts: null,
      primaryFeedbackAgeMs: null,
      primaryTargetBufferMs: 10_000,
      primaryMode: "LIVE",
    });
    h.playback.stats = { ...h.playback.stats, renderedFps: 58 };
    h.store.syncPlaybackHudMetrics();
    await h.store.fetchHealth();

    const modalAfter = h.settingsModalRoot.querySelector('[data-testid="settings-modal"]');
    expect(modalAfter).toBe(modalBefore);

    h.dispose();
  });
});

describe("仕様 07 AC-16 設定コンソールの固定ヘッダー高密度構成と即時反映・PIN 専用確定", () => {
  it("仕様 07 AC-16: 固定ヘッダーと本文スクロールが分離され、一括保存ボタンなしで custom 選択時の maxSize・カスタムプロファイル変更が即時保存され、不正 PIN は API 送信せず拒否される", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await Promise.resolve();

    // 固定ヘッダー（タイトル＋3タブ＋閉じる）とスクロール本文が分離されている
    const header = h.settingsModalRoot.querySelector(".settings-header");
    const body = h.settingsModalRoot.querySelector('[data-testid="settings-body"]');
    expect(header).not.toBeNull();
    expect(body).not.toBeNull();
    expect(header?.querySelector('[data-testid="settings-tabs"]')).not.toBeNull();
    expect(h.settingsModalRoot.querySelector('[data-action="settings-general-save"]')).toBeNull();

    // 非 custom プリセット時は maxSize 欄を隠し、custom 選択で露出する
    expect(h.settingsModalRoot.querySelector('[data-testid="settings-max-size"]')).toBeNull();
    h.settingsModalRoot.querySelector('[data-testid="settings-video-preset"]')?.click();
    const presetRows =
      h.doc.body
        .querySelector('[data-testid="picker-settings-video-preset"]')
        ?.querySelectorAll(".picker-option") ?? [];
    presetRows.find((r) => r.getAttribute("data-option-value") === "custom")?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));

    // maxSize の change で preset=custom とともに即時保存される
    const maxSizeInput = h.settingsModalRoot.querySelector('[data-testid="settings-max-size"]');
    expect(maxSizeInput).not.toBeNull();
    if (maxSizeInput !== null) {
      maxSizeInput.value = "1600";
      maxSizeInput.dispatchEvent(new MockEvent("change"));
    }
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    expect(h.rest.updatePatches.at(-1)).toEqual({
      stream: { preset: "custom", maxSize: 1600 },
    });

    // クライアント負荷プロファイルを custom へ切替え、scale / allowedFps の change で即時保存される
    h.settingsModalRoot.querySelector('[data-testid="settings-client-profile"]')?.click();
    const profileRows =
      h.doc.body
        .querySelector('[data-testid="picker-settings-client-profile"]')
        ?.querySelectorAll(".picker-option") ?? [];
    profileRows.find((r) => r.getAttribute("data-option-value") === "custom")?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));

    const customScaleInput = h.settingsModalRoot.querySelector(
      '[data-testid="settings-custom-scale"]',
    );
    const customFpsInput = h.settingsModalRoot.querySelector('[data-testid="settings-custom-fps"]');
    expect(customScaleInput).not.toBeNull();
    expect(customFpsInput).not.toBeNull();

    if (customScaleInput !== null) {
      customScaleInput.value = "0.75";
      customScaleInput.dispatchEvent(new MockEvent("change"));
    }
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    expect(h.rest.updatePatches.at(-1)?.stream?.clientProfile?.custom?.scale).toBe(0.75);

    if (customFpsInput !== null) {
      customFpsInput.value = "24,30";
      customFpsInput.dispatchEvent(new MockEvent("change"));
    }
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    expect(h.rest.updatePatches.at(-1)?.stream?.clientProfile?.custom?.allowedFps).toEqual([
      24, 30,
    ]);

    // 不正な PIN（3 桁）ではエラーバナーを表示し PUT /api/settings を呼ばない
    const patchCountBeforeInvalidPin = h.rest.updatePatches.length;
    const pinInput = h.settingsModalRoot.querySelector('[data-testid="settings-pin-input"]');
    if (pinInput !== null) {
      pinInput.value = "123";
      pinInput.dispatchEvent(new MockEvent("input"));
    }
    h.settingsModalRoot.querySelector('[data-action="settings-pin-save"]')?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    expect(h.rest.updatePatches.length).toBe(patchCountBeforeInvalidPin);
    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-general-error"]')?.textContent,
    ).toContain("4〜8 桁");

    h.dispose();
  });
});

describe("仕様 07 AC-19 グローバル User-Agent 選択とカスタムプリセット管理", () => {
  it("表示名ピッカーでグローバル UA を即時保存でき、折りたたみ管理パネルからカスタムプリセットを追加・編集・削除できる", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "browser" });
    await Promise.resolve();

    const globalPicker = h.settingsModalRoot.querySelector('[data-testid="settings-global-ua"]');
    expect(globalPicker?.textContent).toBe("標準 (Linux / Chrome)");

    globalPicker?.click();
    const pickerRows =
      h.doc.body
        .querySelector('[data-testid="picker-settings-global-ua"]')
        ?.querySelectorAll(".picker-option") ?? [];
    expect(pickerRows.map((r) => r.textContent)).toEqual([
      "標準 (Linux / Chrome)",
      "Windows (Chrome)",
      "Android (モバイル Chrome)",
    ]);

    pickerRows.find((r) => r.getAttribute("data-option-value") === "windows")?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    expect(h.rest.updatePatches.at(-1)).toEqual({ userAgent: { globalPresetId: "windows" } });
    expect(h.store.getState().settings?.userAgent.globalPresetId).toBe("windows");

    // プリセット管理パネルを開いてカスタムプリセットを追加・編集・削除
    expect(h.settingsModalRoot.querySelector('[data-testid="ua-preset-manager"]')).toBeNull();
    h.settingsModalRoot.querySelector('[data-action="ua-manager-toggle"]')?.click();
    expect(h.settingsModalRoot.querySelector('[data-testid="ua-preset-manager"]')).not.toBeNull();
    // 内蔵プリセットには編集・削除ボタンが無い
    const defaultRow = h.settingsModalRoot.querySelector('[data-testid="ua-preset-row-default"]');
    expect(defaultRow?.querySelector('[data-action="ua-preset-delete"]')).toBeNull();

    const addName = h.settingsModalRoot.querySelector('[data-testid="ua-preset-add-name"]');
    const addVal = h.settingsModalRoot.querySelector('[data-testid="ua-preset-add-value"]');
    if (addName && addVal) {
      addName.value = "My Tablet";
      addName.dispatchEvent(new MockEvent("input"));
      addVal.value = "TabletAgent/2.0";
      addVal.dispatchEvent(new MockEvent("input"));
    }
    h.settingsModalRoot.querySelector('[data-action="ua-preset-add"]')?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));

    const added = h.store.getState().settings?.userAgent.customPresets[0];
    expect(added?.name).toBe("My Tablet");
    expect(added?.userAgent).toBe("TabletAgent/2.0");

    // 編集
    h.settingsModalRoot.querySelector('[data-action="ua-preset-edit"]')?.click();
    const editName = h.settingsModalRoot.querySelector('[data-testid="ua-preset-edit-name"]');
    if (editName) {
      editName.value = "My Tablet Pro";
      editName.dispatchEvent(new MockEvent("input"));
    }
    h.settingsModalRoot.querySelector('[data-action="ua-preset-edit-save"]')?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    expect(h.store.getState().settings?.userAgent.customPresets[0]?.name).toBe("My Tablet Pro");

    // 削除
    h.settingsModalRoot.querySelector('[data-action="ua-preset-delete"]')?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    expect(h.store.getState().settings?.userAgent.customPresets).toEqual([]);

    h.dispose();
  });
});

describe("仕様 07 AC-20 お気に入り別 User-Agent 選択とバッジ表示", () => {
  it("TVer 行に既定 UA バッジが表示され、お気に入り編集からタッチ専用ピッカーでサイト別 UA を変更・解除できる", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "browser" });
    await Promise.resolve();

    const tverRow = h.settingsModalRoot.querySelector('[data-testid="favorite-row-tver"]');
    expect(tverRow?.textContent).toContain("UA: Windows (Chrome)");

    const ytRow = h.settingsModalRoot.querySelector('[data-testid="favorite-row-youtube"]');
    expect(ytRow?.textContent).not.toContain("UA:");

    // YouTube の編集を開き、タッチ専用ピッカーで Android プリセットを選択して保存
    ytRow?.querySelector('[data-action="fav-edit"]')?.click();
    const editUaBtn = h.settingsModalRoot.querySelector('[data-testid="fav-edit-ua-picker"]');
    expect(editUaBtn?.textContent).toBe("グローバル設定を使用");

    editUaBtn?.click();
    const rows =
      h.doc.body
        .querySelector('[data-testid="picker-fav-edit-ua"]')
        ?.querySelectorAll(".picker-option") ?? [];
    expect(rows[0]?.textContent).toBe("グローバル設定を使用");
    rows.find((r) => r.getAttribute("data-option-value") === "android")?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));

    h.settingsModalRoot.querySelector('[data-action="fav-edit-save"]')?.click();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));

    const updatedYt = h.store.getState().settings?.favorites.find((f) => f.id === "youtube");
    expect(updatedYt?.userAgentPresetId).toBe("android");
    expect(
      h.settingsModalRoot.querySelector('[data-testid="favorite-row-youtube"]')?.textContent,
    ).toContain("UA: Android (モバイル Chrome)");

    h.dispose();
  });
});

describe("仕様 07 AC-21 セカンダリ端末での設定モーダル閲覧専用表示と昇格後解除", () => {
  it("SECONDARY_STREAMING / SECONDARY_STANDBY では閲覧専用バナーを表示して編集・リセット操作を無効化し、ACTING_PRIMARY 昇格後と PIN 再認証経由では編集を有効化する", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginSecondaryPin("1234");
    h.authenticateWs("SECONDARY_STREAMING");

    h.store.openModal({ kind: "settings", activeTab: "general" });
    await Promise.resolve();

    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-secondary-readonly-notice"]'),
    ).not.toBeNull();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-display-scale"]')?.disabled,
    ).toBe(true);
    expect(h.settingsModalRoot.querySelector('[data-testid="settings-pin-input"]')?.disabled).toBe(
      true,
    );
    expect(h.settingsModalRoot.querySelector('[data-action="settings-pin-save"]')?.disabled).toBe(
      true,
    );
    expect(
      h.settingsModalRoot.querySelector('[data-action="settings-factory-reset"]')?.disabled,
    ).toBe(true);

    // ブラウザタブ: 編集系は無効、SECONDARY_STREAMING での URL 移動は許可、STANDBY で無効
    h.store.openModal({ kind: "settings", activeTab: "browser" });
    await Promise.resolve();
    expect(h.settingsModalRoot.querySelector('[data-testid="settings-global-ua"]')?.disabled).toBe(
      true,
    );
    expect(
      h.settingsModalRoot.querySelector('[data-action="settings-fav-add-manual"]')?.disabled,
    ).toBe(true);
    expect(
      h.settingsModalRoot.querySelector('[data-action="settings-navigate-url"]')?.disabled,
    ).toBe(false);

    // メトリクスタブ: 詳細収集トグルおよびサーバーログ全消去は閲覧専用のため無効
    h.store.openModal({ kind: "settings", activeTab: "metrics" });
    await Promise.resolve();
    expect(
      h.settingsModalRoot.querySelector('[data-action="settings-toggle-telemetry"]')?.disabled,
    ).toBe(true);
    expect(
      h.settingsModalRoot.querySelector('[data-action="settings-clear-telemetry"]')?.disabled,
    ).toBe(true);
    h.settingsModalRoot.querySelector('[data-action="settings-toggle-telemetry"]')?.click();
    expect(h.rest.updatePatches).toEqual([]);

    // SECONDARY_STANDBY へ降格すると URL 移動も無効化される
    h.transport.triggerControl({
      type: "PRIMARY_SESSION_STATUS",
      active: false,
      streamEpoch: 2,
    });
    h.store.openModal({ kind: "settings", activeTab: "browser" });
    await Promise.resolve();
    expect(
      h.settingsModalRoot.querySelector('[data-action="settings-navigate-url"]')?.disabled,
    ).toBe(true);

    // ACTING_PRIMARY へ昇格すると閲覧専用が解除され、編集コントロールが有効化される
    h.transport.triggerControl({
      type: "SESSION_ROLE_CHANGED",
      role: "ACTING_PRIMARY",
      streamEpoch: 3,
    });
    h.store.openModal({ kind: "settings", activeTab: "general" });
    await Promise.resolve();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-secondary-readonly-notice"]'),
    ).toBeNull();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-display-scale"]')?.disabled,
    ).toBe(false);
    expect(
      h.settingsModalRoot.querySelector('[data-action="settings-factory-reset"]')?.disabled,
    ).toBe(false);

    h.dispose();

    // PIN 画面からの再認証経由（role: null, isAuthenticated: true）は編集可能
    const reauthHarness = createHarness();
    await reauthHarness.store.bootstrap();
    reauthHarness.store.openSettingsWithAuthCheck("1234");
    expect(await reauthHarness.store.submitPinReauth("1234")).toBe(true);
    await Promise.resolve();
    reauthHarness.store.openModal({ kind: "settings", activeTab: "general" });
    await Promise.resolve();
    expect(
      reauthHarness.settingsModalRoot.querySelector(
        '[data-testid="settings-secondary-readonly-notice"]',
      ),
    ).toBeNull();
    expect(
      reauthHarness.settingsModalRoot.querySelector('[data-testid="settings-display-scale"]')
        ?.disabled,
    ).toBe(false);
    reauthHarness.dispose();
  });

  it("dispatches SETTINGS_UPDATED_EVENT_NAME when dispatchEvent is inherited from a prototype with receiver binding", () => {
    const proto = Object.getPrototypeOf(globalThis) as Record<string, unknown>;
    const originalCustomEvent = Object.getOwnPropertyDescriptor(globalThis, "CustomEvent");
    const originalDispatchEvent = Object.getOwnPropertyDescriptor(proto, "dispatchEvent");
    const captured: Array<{ type: string; detail: unknown; receiverIsGlobal: boolean }> = [];

    class FakeCustomEvent {
      readonly type: string;
      readonly detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    }

    Object.defineProperty(globalThis, "CustomEvent", {
      value: FakeCustomEvent,
      configurable: true,
    });
    Object.defineProperty(proto, "dispatchEvent", {
      value: function (this: unknown, event: FakeCustomEvent) {
        captured.push({
          type: event.type,
          detail: event.detail,
          receiverIsGlobal: this === globalThis,
        });
        return true;
      },
      configurable: true,
    });

    try {
      const sample = toPublicSettings(DEFAULT_APP_SETTINGS);
      dispatchSettingsUpdatedDomEvent(sample);
      expect(captured).toHaveLength(1);
      expect(captured[0]).toEqual({
        type: SETTINGS_UPDATED_EVENT_NAME,
        detail: sample,
        receiverIsGlobal: true,
      });
    } finally {
      if (originalCustomEvent !== undefined) {
        Object.defineProperty(globalThis, "CustomEvent", originalCustomEvent);
      } else {
        delete (globalThis as Record<string, unknown>).CustomEvent;
      }
      if (originalDispatchEvent !== undefined) {
        Object.defineProperty(proto, "dispatchEvent", originalDispatchEvent);
      } else {
        delete proto.dispatchEvent;
      }
    }
  });
});

describe("仕様 07 AC-31 品質統計タブの接続状況・エンコーダ・サーバー CPU 表示", () => {
  it("renders WebSocket直結, WebRTC直結, WebRTCリレー経由, encoder state, and server CPU with safe '-' fallbacks", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    const baseSummary = h.rest.metricsSummaryResult.ok ? h.rest.metricsSummaryResult.data : null;
    const baseHealth = h.rest.healthResult.ok ? h.rest.healthResult.data : null;
    expect(baseSummary).not.toBeNull();
    expect(baseHealth).not.toBeNull();
    if (baseSummary === null || baseHealth === null) {
      return;
    }

    const readCards = (): Map<string, string> => {
      const result = new Map<string, string>();
      for (const card of h.settingsModalRoot.querySelectorAll(".metric-card")) {
        const label = card.querySelector(".metric-label")?.textContent ?? "";
        const value = card.querySelector(".metric-value")?.textContent ?? "";
        if (label.length > 0) {
          result.set(label, value);
        }
      }
      return result;
    };

    // 1. WebSocket直結 + 未取得時の "-" フォールバック
    h.store.openModal({ kind: "settings", activeTab: "metrics" });
    await Promise.resolve();
    const initialCards = readCards();
    expect(initialCards.get("接続状況")).toBe("WebSocket直結");
    expect(initialCards.get("エンコーダ")).toBe("VAAPI (iHD) 1280×720");
    expect(initialCards.get("サーバー CPU")).toBe("-");

    // 2. WebRTC直結 + CPU 使用率あり
    h.transport.transportKind = "webrtc";
    h.rest.metricsSummaryResult = {
      ok: true,
      status: 200,
      data: {
        ...baseSummary,
        server: {
          cpuUsagePercent: 24.5,
          loadAvg1m: 1.25,
          cpuCores: 8,
          requestViaRelay: false,
        },
      },
    };
    await h.store.fetchMetricsSummary();
    const webrtcDirectCards = readCards();
    expect(webrtcDirectCards.get("接続状況")).toBe("WebRTC直結");
    expect(webrtcDirectCards.get("サーバー CPU")).toBe("24.5% (LA 1.25 / 8c)");

    // 3. WebRTCリレー経由 + LA のみ + 停止中エンコーダ
    h.rest.metricsSummaryResult = {
      ok: true,
      status: 200,
      data: {
        ...baseSummary,
        server: {
          cpuUsagePercent: null,
          loadAvg1m: 0.5,
          cpuCores: 4,
          requestViaRelay: true,
        },
      },
    };
    h.rest.healthResult = {
      ok: true,
      status: 200,
      data: {
        ...baseHealth,
        encoder: {
          ...baseHealth.encoder,
          running: false,
        },
      },
    };
    await h.store.fetchHealth();
    await h.store.fetchMetricsSummary();
    const relayCards = readCards();
    expect(relayCards.get("接続状況")).toBe("WebRTCリレー経由");
    expect(relayCards.get("エンコーダ")).toBe("停止中 (VAAPI)");
    expect(relayCards.get("サーバー CPU")).toBe("LA 0.50 / 4c");

    // 4. NVENC / CPU エンコーダ表示
    h.rest.healthResult = {
      ok: true,
      status: 200,
      data: {
        ...baseHealth,
        encoder: {
          ...baseHealth.encoder,
          running: true,
          backend: "nvenc",
          vaapiDriver: null,
          x264Preset: null,
        },
      },
    };
    await h.store.fetchHealth();
    expect(readCards().get("エンコーダ")).toBe("NVENC 1280×720");

    h.rest.healthResult = {
      ok: true,
      status: 200,
      data: {
        ...baseHealth,
        encoder: {
          ...baseHealth.encoder,
          running: true,
          backend: "software",
          vaapiDriver: null,
          x264Preset: "veryfast",
        },
      },
    };
    await h.store.fetchHealth();
    expect(readCards().get("エンコーダ")).toBe("CPU (veryfast) 1280×720");

    // 5. health 未取得時は "-"
    h.store.openModal({ kind: "none" });
    const h2 = createHarness();
    h2.rest.healthResult = { ok: false, status: 503, error: "unavailable" };
    await h2.store.bootstrap();
    await h2.store.loginPrimaryPin("1234");
    h2.authenticateWs("PRIMARY");
    h2.store.openModal({ kind: "settings", activeTab: "metrics" });
    await Promise.resolve();
    const missingEncoder = h2.settingsModalRoot
      .querySelectorAll(".metric-card")
      .find((c) => c.querySelector(".metric-label")?.textContent === "エンコーダ")
      ?.querySelector(".metric-value")?.textContent;
    expect(missingEncoder).toBe("-");

    h.dispose();
    h2.dispose();
  });
});
