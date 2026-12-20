import { describe, expect, it } from "vitest";
import {
  BUILTIN_USER_AGENT_PRESETS,
  DEFAULT_FAVORITES,
  DEFAULT_USER_AGENT_SETTINGS,
  reconcileUserAgentReferences,
  resolveEffectiveUserAgent,
  sanitizeStoredSettings,
  validateUserAgentSettingsUpdate,
} from "../src/index.js";

describe("user-agent presets", () => {
  it("lists built-in presets and sets default favorite UA", () => {
    expect(BUILTIN_USER_AGENT_PRESETS.map((p) => p.id)).toEqual(["default", "windows", "android"]);
    const secondFav = DEFAULT_FAVORITES[1];
    expect(secondFav?.id).toBe("tver");
    expect(secondFav?.userAgentPresetId).toBe("windows");
  });

  it("restores missing userAgent in legacy settings and sets TVer UA to windows only on first migration", () => {
    const migrated = sanitizeStoredSettings({
      isSetupCompleted: false,
      timezone: "Asia/Tokyo",
      favorites: [
        { id: "youtube", title: "YouTube", url: "https://www.youtube.com", isHome: true },
        { id: "tver", title: "TVer", url: "https://tver.jp", isHome: false },
      ],
    });
    expect(migrated.userAgent).toEqual(DEFAULT_USER_AGENT_SETTINGS);
    expect(migrated.favorites[0]?.userAgentPresetId).toBeUndefined();
    expect(migrated.favorites[1]?.userAgentPresetId).toBe("windows");

    const alreadyMigrated = sanitizeStoredSettings({
      isSetupCompleted: false,
      timezone: "Asia/Tokyo",
      userAgent: DEFAULT_USER_AGENT_SETTINGS,
      favorites: [
        { id: "youtube", title: "YouTube", url: "https://www.youtube.com", isHome: true },
        { id: "tver", title: "TVer", url: "https://tver.jp", isHome: false },
      ],
    });
    expect(alreadyMigrated.favorites[1]?.userAgentPresetId).toBeUndefined();
  });

  it("validates custom presets", () => {
    expect(
      validateUserAgentSettingsUpdate({
        globalPresetId: "custom-1",
        customPresets: [{ id: "custom-1", name: "Tablet", userAgent: "Browser/1.0" }],
      }).ok,
    ).toBe(true);
    expect(
      validateUserAgentSettingsUpdate({
        customPresets: [{ id: "windows", name: "My Win", userAgent: "Browser/1.0" }],
      }).ok,
    ).toBe(false);
  });

  it("reconciles dangling global and favorite references on custom preset deletion", () => {
    const reconciled = reconcileUserAgentReferences(
      { globalPresetId: "deleted-id", customPresets: [] },
      [
        {
          id: "a",
          title: "A",
          url: "https://www.example.com",
          isHome: true,
          userAgentPresetId: "deleted-id",
        },
        {
          id: "b",
          title: "B",
          url: "https://example.jp",
          isHome: false,
          userAgentPresetId: "windows",
        },
      ],
    );
    expect(reconciled.userAgent.globalPresetId).toBe("default");
    expect(reconciled.favorites[0]?.userAgentPresetId).toBeNull();
    expect(reconciled.favorites[1]?.userAgentPresetId).toBe("windows");
  });

  it("falls back safely to globalPresetId or default for file:// URLs without host matching errors", () => {
    const withGlobalWindows = resolveEffectiveUserAgent("file:///media/player.html", {
      userAgent: { globalPresetId: "windows", customPresets: [] },
      favorites: [
        {
          id: "nas",
          title: "NAS",
          url: "file:///media/player.html",
          isHome: true,
          userAgentPresetId: "android",
        },
      ],
    });
    expect(withGlobalWindows.presetId).toBe("windows");
    expect(withGlobalWindows.source).toBe("global");

    const withDefault = resolveEffectiveUserAgent("file:///media/player.html", {
      userAgent: DEFAULT_USER_AGENT_SETTINGS,
      favorites: DEFAULT_FAVORITES,
    });
    expect(withDefault.presetId).toBe("default");
    expect(withDefault.isDefault).toBe(true);
  });
});
