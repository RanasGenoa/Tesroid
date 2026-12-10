import type { FavoriteItem, SettingsValidationResult } from "./schema.js";

export const BUILTIN_USER_AGENT_PRESET_IDS = ["default", "windows", "android"] as const;

export type BuiltinUserAgentPresetId = (typeof BUILTIN_USER_AGENT_PRESET_IDS)[number];

export const MAX_CUSTOM_USER_AGENT_PRESETS = 20;
export const USER_AGENT_PRESET_NAME_MAX_LENGTH = 40;
export const USER_AGENT_STRING_MAX_LENGTH = 512;

export interface CdpUserAgentBrandVersion {
  readonly brand: string;
  readonly version: string;
}

export interface CdpUserAgentMetadata {
  readonly brands?: readonly CdpUserAgentBrandVersion[];
  readonly fullVersionList?: readonly CdpUserAgentBrandVersion[];
  readonly fullVersion?: string;
  readonly platform: string;
  readonly platformVersion: string;
  readonly architecture: string;
  readonly model: string;
  readonly mobile: boolean;
  readonly bitness?: string;
  readonly wow64?: boolean;
}

export interface CdpUserAgentOverrideParams {
  readonly userAgent: string;
  readonly platform?: string;
  readonly userAgentMetadata?: CdpUserAgentMetadata;
}

export interface UserAgentPreset {
  readonly id: string;
  readonly name: string;
  readonly userAgent: string;
  readonly builtin: boolean;
}

export interface CustomUserAgentPreset {
  readonly id: string;
  readonly name: string;
  readonly userAgent: string;
}

export interface UserAgentSettings {
  readonly globalPresetId: string;
  readonly customPresets: readonly CustomUserAgentPreset[];
}

export interface UserAgentSettingsUpdateInput {
  readonly globalPresetId?: string;
  readonly customPresets?: readonly CustomUserAgentPreset[];
}

export interface ResolvedUserAgent {
  readonly presetId: string;
  readonly presetName: string;
  readonly userAgent: string;
  readonly isDefault: boolean;
  readonly source: "favorite" | "global" | "default";
  readonly cdpOverride: CdpUserAgentOverrideParams;
}

export const BUILTIN_CHROME_MAJOR = "131";
export const BUILTIN_CHROME_FULL = "131.0.0.0";

export const BUILTIN_USER_AGENT_PRESETS: readonly UserAgentPreset[] = [
  {
    id: "default",
    name: "標準 (Linux / Chrome)",
    userAgent: "",
    builtin: true,
  },
  {
    id: "windows",
    name: "Windows (Chrome)",
    userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${BUILTIN_CHROME_FULL} Safari/537.36`,
    builtin: true,
  },
  {
    id: "android",
    name: "Android (モバイル Chrome)",
    userAgent: `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${BUILTIN_CHROME_FULL} Mobile Safari/537.36`,
    builtin: true,
  },
];

const BUILTIN_PRESET_ID_SET: ReadonlySet<string> = new Set(BUILTIN_USER_AGENT_PRESET_IDS);
const BUILTIN_PRESET_NAME_SET: ReadonlySet<string> = new Set(
  BUILTIN_USER_AGENT_PRESETS.map((preset) => preset.name.toLowerCase()),
);

export const DEFAULT_USER_AGENT_SETTINGS: Readonly<UserAgentSettings> = {
  globalPresetId: "default",
  customPresets: [],
};

// biome-ignore lint/suspicious/noControlCharactersInRegex: Explicitly reject ASCII control characters in UA names and strings.
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function cloneDefaultUserAgentSettings(): UserAgentSettings {
  return {
    globalPresetId: DEFAULT_USER_AGENT_SETTINGS.globalPresetId,
    customPresets: [],
  };
}

export function listAllUserAgentPresets(
  userAgent: UserAgentSettings | undefined,
): readonly UserAgentPreset[] {
  const customs = userAgent?.customPresets ?? [];
  return [
    ...BUILTIN_USER_AGENT_PRESETS,
    ...customs.map((preset) => ({
      id: preset.id,
      name: preset.name,
      userAgent: preset.userAgent,
      builtin: false,
    })),
  ];
}

export function findUserAgentPreset(
  userAgent: UserAgentSettings | undefined,
  presetId: string,
): UserAgentPreset | null {
  return listAllUserAgentPresets(userAgent).find((preset) => preset.id === presetId) ?? null;
}

export function isBuiltinUserAgentPresetId(id: string): id is BuiltinUserAgentPresetId {
  return BUILTIN_PRESET_ID_SET.has(id);
}

export function validateCustomUserAgentPresets(
  input: unknown,
): SettingsValidationResult<readonly CustomUserAgentPreset[]> {
  if (!Array.isArray(input)) {
    return {
      ok: false,
      code: "INVALID_USER_AGENT",
      message: "customPresets must be an array",
      field: "userAgent.customPresets",
    };
  }
  if (input.length > MAX_CUSTOM_USER_AGENT_PRESETS) {
    return {
      ok: false,
      code: "INVALID_USER_AGENT",
      message: `customPresets cannot exceed ${MAX_CUSTOM_USER_AGENT_PRESETS} items`,
      field: "userAgent.customPresets",
    };
  }

  const seenIds = new Set<string>();
  const seenNames = new Set<string>(BUILTIN_PRESET_NAME_SET);
  const normalized: CustomUserAgentPreset[] = [];

  for (let index = 0; index < input.length; index += 1) {
    const entry: unknown = input[index];
    if (!isRecord(entry)) {
      return {
        ok: false,
        code: "INVALID_USER_AGENT",
        message: `Custom UA preset at index ${index} must be an object`,
        field: `userAgent.customPresets[${index}]`,
      };
    }
    if (typeof entry.id !== "string" || entry.id.trim().length === 0) {
      return {
        ok: false,
        code: "INVALID_USER_AGENT",
        message: `Custom UA preset id at index ${index} must be a non-empty string`,
        field: `userAgent.customPresets[${index}].id`,
      };
    }
    const id = entry.id.trim();
    if (BUILTIN_PRESET_ID_SET.has(id) || seenIds.has(id)) {
      return {
        ok: false,
        code: "INVALID_USER_AGENT",
        message: `Duplicate or reserved UA preset id: ${id}`,
        field: `userAgent.customPresets[${index}].id`,
      };
    }
    if (typeof entry.name !== "string") {
      return {
        ok: false,
        code: "INVALID_USER_AGENT",
        message: `Custom UA preset name at index ${index} must be a string`,
        field: `userAgent.customPresets[${index}].name`,
      };
    }
    const name = entry.name.trim();
    if (
      name.length === 0 ||
      name.length > USER_AGENT_PRESET_NAME_MAX_LENGTH ||
      CONTROL_CHAR_PATTERN.test(name)
    ) {
      return {
        ok: false,
        code: "INVALID_USER_AGENT",
        message: `Custom UA preset name must be 1 to ${USER_AGENT_PRESET_NAME_MAX_LENGTH} characters without control characters`,
        field: `userAgent.customPresets[${index}].name`,
      };
    }
    const lowerName = name.toLowerCase();
    if (seenNames.has(lowerName)) {
      return {
        ok: false,
        code: "INVALID_USER_AGENT",
        message: `Duplicate UA preset name: ${name}`,
        field: `userAgent.customPresets[${index}].name`,
      };
    }
    if (typeof entry.userAgent !== "string") {
      return {
        ok: false,
        code: "INVALID_USER_AGENT",
        message: `Custom UA preset userAgent at index ${index} must be a string`,
        field: `userAgent.customPresets[${index}].userAgent`,
      };
    }
    const userAgent = entry.userAgent.trim();
    if (
      userAgent.length === 0 ||
      userAgent.length > USER_AGENT_STRING_MAX_LENGTH ||
      CONTROL_CHAR_PATTERN.test(userAgent)
    ) {
      return {
        ok: false,
        code: "INVALID_USER_AGENT",
        message: `Custom UA string must be 1 to ${USER_AGENT_STRING_MAX_LENGTH} characters without control characters`,
        field: `userAgent.customPresets[${index}].userAgent`,
      };
    }

    seenIds.add(id);
    seenNames.add(lowerName);
    normalized.push({ id, name, userAgent });
  }

  return { ok: true, value: normalized };
}

export function validateUserAgentSettingsUpdate(
  input: unknown,
): SettingsValidationResult<UserAgentSettingsUpdateInput> {
  if (!isRecord(input)) {
    return {
      ok: false,
      code: "INVALID_USER_AGENT",
      message: "userAgent must be an object",
      field: "userAgent",
    };
  }

  const out: {
    globalPresetId?: string;
    customPresets?: readonly CustomUserAgentPreset[];
  } = {};

  if (input.customPresets !== undefined) {
    const presetsResult = validateCustomUserAgentPresets(input.customPresets);
    if (!presetsResult.ok) {
      return presetsResult;
    }
    out.customPresets = presetsResult.value;
  }

  if (input.globalPresetId !== undefined) {
    if (typeof input.globalPresetId !== "string" || input.globalPresetId.trim().length === 0) {
      return {
        ok: false,
        code: "INVALID_USER_AGENT",
        message: "globalPresetId must be a non-empty string",
        field: "userAgent.globalPresetId",
      };
    }
    const presetId = input.globalPresetId.trim();
    if (
      out.customPresets !== undefined &&
      !BUILTIN_PRESET_ID_SET.has(presetId) &&
      !out.customPresets.some((preset) => preset.id === presetId)
    ) {
      return {
        ok: false,
        code: "INVALID_USER_AGENT",
        message: `Unknown globalPresetId: ${presetId}`,
        field: "userAgent.globalPresetId",
      };
    }
    out.globalPresetId = presetId;
  }

  return { ok: true, value: out };
}

export function sanitizeUserAgentSettings(raw: unknown): UserAgentSettings {
  if (!isRecord(raw)) {
    return cloneDefaultUserAgentSettings();
  }

  const sanitizedPresets: CustomUserAgentPreset[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>(BUILTIN_PRESET_NAME_SET);

  if (Array.isArray(raw.customPresets)) {
    for (const entry of raw.customPresets) {
      if (sanitizedPresets.length >= MAX_CUSTOM_USER_AGENT_PRESETS) {
        break;
      }
      if (!isRecord(entry)) {
        continue;
      }
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      const name = typeof entry.name === "string" ? entry.name.trim() : "";
      const userAgent = typeof entry.userAgent === "string" ? entry.userAgent.trim() : "";
      const lowerName = name.toLowerCase();
      if (
        id.length === 0 ||
        BUILTIN_PRESET_ID_SET.has(id) ||
        seenIds.has(id) ||
        name.length === 0 ||
        name.length > USER_AGENT_PRESET_NAME_MAX_LENGTH ||
        CONTROL_CHAR_PATTERN.test(name) ||
        seenNames.has(lowerName) ||
        userAgent.length === 0 ||
        userAgent.length > USER_AGENT_STRING_MAX_LENGTH ||
        CONTROL_CHAR_PATTERN.test(userAgent)
      ) {
        continue;
      }
      seenIds.add(id);
      seenNames.add(lowerName);
      sanitizedPresets.push({ id, name, userAgent });
    }
  }

  const rawGlobalId = typeof raw.globalPresetId === "string" ? raw.globalPresetId.trim() : "";
  const globalPresetId =
    BUILTIN_PRESET_ID_SET.has(rawGlobalId) || seenIds.has(rawGlobalId) ? rawGlobalId : "default";

  return {
    globalPresetId,
    customPresets: sanitizedPresets,
  };
}

// Spec: docs/specs/07-ui-hud-settings.md#2.3
export function reconcileUserAgentReferences(
  userAgent: UserAgentSettings,
  favorites: readonly FavoriteItem[],
): {
  readonly userAgent: UserAgentSettings;
  readonly favorites: readonly FavoriteItem[];
} {
  const validIds = new Set<string>(BUILTIN_USER_AGENT_PRESET_IDS);
  for (const preset of userAgent.customPresets) {
    validIds.add(preset.id);
  }

  const nextGlobalId = validIds.has(userAgent.globalPresetId)
    ? userAgent.globalPresetId
    : "default";
  const nextUserAgent: UserAgentSettings =
    nextGlobalId === userAgent.globalPresetId
      ? userAgent
      : { ...userAgent, globalPresetId: nextGlobalId };

  let favoritesChanged = false;
  const nextFavorites = favorites.map((fav) => {
    const presetId = fav.userAgentPresetId ?? null;
    if (presetId !== null && !validIds.has(presetId)) {
      favoritesChanged = true;
      return { ...fav, userAgentPresetId: null };
    }
    return fav;
  });

  return {
    userAgent: nextUserAgent,
    favorites: favoritesChanged ? nextFavorites : favorites,
  };
}
