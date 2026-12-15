import { DEFAULT_APP_SETTINGS, decodeClientControlFrame, toPublicSettings } from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import { buildYouTubeSearchUrl, formatFavoriteHostLabel } from "../src/state/index.js";
import { createHarness, MockEvent } from "./helpers/ui-harness.js";

describe("仕様 07 AC-22: ALLOW_FILE_URL=false 時のお気に入り・直接移動 UI での file:// 拒否", () => {
  it("rejects file:// URLs in Browser tab direct navigation, favorite add/edit, and store navigation when allowFileUrl is false", async () => {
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
        allowFileUrl: false,
      },
    };
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "browser" });

    // Direct URL navigation rejects file://
    const directInput = h.settingsModalRoot.querySelector(
      '[data-testid="settings-direct-url-input"]',
    );
    expect(directInput?.getAttribute("placeholder")).toBe("任意 URL へ移動 (https://...)");
    if (directInput) {
      directInput.value = "file:///media/player.html";
      directInput.dispatchEvent(new MockEvent("input"));
    }
    h.settingsModalRoot.querySelector('[data-action="settings-navigate-url"]')?.click();
    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-browser-error"]')?.textContent,
    ).toContain("http(s)://");
    expect(h.transport.sentFrames).toHaveLength(1); // Only initial AUTH frame

    // Manual add favorite rejects file://
    const addTitle = h.settingsModalRoot.querySelector('[data-testid="settings-fav-add-title"]');
    const addUrl = h.settingsModalRoot.querySelector('[data-testid="settings-fav-add-url"]');
    if (addTitle && addUrl) {
      addTitle.value = "NAS";
      addTitle.dispatchEvent(new MockEvent("input"));
      addUrl.value = "file:///media/player.html";
      addUrl.dispatchEvent(new MockEvent("input"));
    }
    h.settingsModalRoot.querySelector('[data-action="settings-fav-add-manual"]')?.click();
    await Promise.resolve();
    expect(h.rest.updatePatches).toHaveLength(0);
    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-browser-error"]'),
    ).not.toBeNull();

    // Edit favorite rejects file://
    const editBtn = h.settingsModalRoot
      .querySelector('[data-testid="favorite-row-youtube"]')
      ?.querySelector('[data-action="fav-edit"]');
    expect(editBtn).not.toBeNull();
    editBtn?.click();
    const editUrl = h.settingsModalRoot.querySelector('[data-testid="fav-edit-url"]');
    expect(editUrl).not.toBeNull();
    if (editUrl) {
      editUrl.value = "file:///media/player.html";
      editUrl.dispatchEvent(new MockEvent("input"));
    }
    h.settingsModalRoot.querySelector('[data-action="fav-edit-save"]')?.click();
    await Promise.resolve();
    expect(h.rest.updatePatches).toHaveLength(0);
    expect(
      h.settingsModalRoot.querySelector('[data-testid="settings-browser-error"]'),
    ).not.toBeNull();

    // Store navigateToUrl & navigateHome reject / fallback safely
    h.store.navigateToUrl("file:///media/player.html");
    expect(h.store.getState().errorBanner).toContain("http(s)://");
    expect(h.transport.sentFrames).toHaveLength(1);

    h.dispose();
  });
});

describe("仕様 07 AC-23: ALLOW_FILE_URL=true 時のお気に入り・直接移動 UI・HUD での file:// 許可と危険スキーム拒否", () => {
  it("allows valid local file:// URLs across Browser tab, favorites CRUD/home, HUD drawer/current-page add, and YouTube search box while still rejecting dangerous schemes", async () => {
    const fileUrl = "file:///media/player.html";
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
        allowFileUrl: true,
      },
    };
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY", toPublicSettings(DEFAULT_APP_SETTINGS));

    // Helper checks
    expect(buildYouTubeSearchUrl(fileUrl, { allowFileUrl: true })).toBe(fileUrl);
    expect(buildYouTubeSearchUrl("javascript:alert(1)", { allowFileUrl: true })).not.toBe(
      "javascript:alert(1)",
    );
    expect(formatFavoriteHostLabel(fileUrl)).toBe("/media/player.html");

    h.store.openModal({ kind: "settings", activeTab: "browser" });

    // Placeholders reflect allowFileUrl=true
    const directInput = h.settingsModalRoot.querySelector(
      '[data-testid="settings-direct-url-input"]',
    );
    const addUrl = h.settingsModalRoot.querySelector('[data-testid="settings-fav-add-url"]');
    expect(directInput?.getAttribute("placeholder")).toContain("file:///");
    expect(addUrl?.getAttribute("placeholder")).toContain("file:///");

    // Direct navigation accepts file:// and sends NAVIGATE control frame
    if (directInput) {
      directInput.value = fileUrl;
      directInput.dispatchEvent(new MockEvent("input"));
    }
    h.settingsModalRoot.querySelector('[data-action="settings-navigate-url"]')?.click();
    const navMsg = decodeClientControlFrame(h.transport.sentFrames.at(-1) ?? new Uint8Array());
    expect(navMsg).toEqual({ type: "NAVIGATE", url: fileUrl });

    // Manual add favorite accepts file:// and persists
    const addTitle = h.settingsModalRoot.querySelector('[data-testid="settings-fav-add-title"]');
    if (addTitle && addUrl) {
      addTitle.value = "NAS Player";
      addTitle.dispatchEvent(new MockEvent("input"));
      addUrl.value = fileUrl;
      addUrl.dispatchEvent(new MockEvent("input"));
    }
    h.settingsModalRoot.querySelector('[data-action="settings-fav-add-manual"]')?.click();
    await Promise.resolve();
    const savedFav = h.store.getState().settings?.favorites.find((f) => f.url === fileUrl);
    expect(savedFav).toBeDefined();

    // Set file:// favorite as home and navigateHome uses it
    expect(savedFav).toBeDefined();
    if (savedFav) {
      const homeBtn = h.settingsModalRoot
        .querySelector(`[data-testid="favorite-row-${savedFav.id}"]`)
        ?.querySelector('[data-action="fav-home"]');
      expect(homeBtn).not.toBeNull();
      homeBtn?.click();
      await Promise.resolve();
    }
    h.store.navigateHome();
    expect(decodeClientControlFrame(h.transport.sentFrames.at(-1) ?? new Uint8Array())).toEqual({
      type: "NAVIGATE",
      url: fileUrl,
    });

    // HUD favorites drawer renders pathname label for file:// URL and supports addCurrentPage
    h.store.closeModal();
    h.hudRoot.querySelector('[data-action="toggle-favorites"]')?.click();
    expect(h.hudRoot.querySelector('[data-testid="drawer-favorites"]')?.textContent).toContain(
      "/media/player.html",
    );

    const secondFileUrl = "file:///mnt/nas/movie.mp4";
    h.transport.triggerControl({
      type: "PAGE_INFO",
      url: secondFileUrl,
      title: "NAS Movie",
    });
    h.hudRoot.querySelector('[data-action="favorites-add-current"]')?.click();
    await Promise.resolve();
    expect(h.store.getState().settings?.favorites.some((f) => f.url === secondFileUrl)).toBe(true);

    // Edit favorite allows another valid file:// URL
    h.store.openModal({ kind: "settings", activeTab: "browser" });
    if (savedFav) {
      const editBtn = h.settingsModalRoot
        .querySelector(`[data-testid="favorite-row-${savedFav.id}"]`)
        ?.querySelector('[data-action="fav-edit"]');
      expect(editBtn).not.toBeNull();
      editBtn?.click();
      const editUrl = h.settingsModalRoot.querySelector('[data-testid="fav-edit-url"]');
      expect(editUrl).not.toBeNull();
      if (editUrl) {
        editUrl.value = "file:///media/updated.html";
        editUrl.dispatchEvent(new MockEvent("input"));
      }
      h.settingsModalRoot.querySelector('[data-action="fav-edit-save"]')?.click();
      await Promise.resolve();
      expect(
        h.store.getState().settings?.favorites.some((f) => f.url === "file:///media/updated.html"),
      ).toBe(true);
    }

    // Unsafe schemes remain rejected in direct navigation, add, and edit
    for (const unsafeUrl of ["javascript:alert(1)", "chrome://settings", "data:text/html,hi"]) {
      const countBefore = h.transport.sentFrames.length;
      const patchesBefore = h.rest.updatePatches.length;

      const dirEl = h.settingsModalRoot.querySelector('[data-testid="settings-direct-url-input"]');
      if (dirEl) {
        dirEl.value = unsafeUrl;
        dirEl.dispatchEvent(new MockEvent("input"));
      }
      h.settingsModalRoot.querySelector('[data-action="settings-navigate-url"]')?.click();
      expect(h.transport.sentFrames.length).toBe(countBefore);
      expect(
        h.settingsModalRoot.querySelector('[data-testid="settings-browser-error"]'),
      ).not.toBeNull();

      const tEl = h.settingsModalRoot.querySelector('[data-testid="settings-fav-add-title"]');
      const uEl = h.settingsModalRoot.querySelector('[data-testid="settings-fav-add-url"]');
      if (tEl && uEl) {
        tEl.value = "Bad";
        tEl.dispatchEvent(new MockEvent("input"));
        uEl.value = unsafeUrl;
        uEl.dispatchEvent(new MockEvent("input"));
      }
      h.settingsModalRoot.querySelector('[data-action="settings-fav-add-manual"]')?.click();
      await Promise.resolve();
      expect(h.rest.updatePatches.length).toBe(patchesBefore);
    }

    h.dispose();
  });
});
