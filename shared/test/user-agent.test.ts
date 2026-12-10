import { describe, expect, it } from "vitest";
import {
  BUILTIN_USER_AGENT_PRESETS,
  DEFAULT_FAVORITES,
  DEFAULT_USER_AGENT_SETTINGS,
  reconcileUserAgentReferences,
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

  it("restores missing userAgent in legacy settings", () => {
    const sanitized = sanitizeStoredSettings({
      isSetupCompleted: false,
      timezone: "Asia/Tokyo",
      favorites: [],
    });
    expect(sanitized.userAgent).toEqual(DEFAULT_USER_AGENT_SETTINGS);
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
});
