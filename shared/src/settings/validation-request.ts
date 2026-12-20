import type { EncoderBackend } from "../types/index.js";
import { DEFAULT_TIMEZONE } from "./constants.js";
import { type NavigationUrlOptions, validateFavorites } from "./favorites.js";
import {
  isPresetCompatibleWithBackend,
  parseSetupClientProfile,
  parseSetupQualityChoice,
  parseSetupServerPreset,
} from "./presets.js";
import type {
  SettingsUpdateInput,
  SettingsValidationResult,
  SetupClientProfileChoice,
  SetupQualityChoice,
  SetupServerPreset,
} from "./schema.js";
import { validateUserAgentSettingsUpdate } from "./user-agent.js";
import { isRecord } from "./validation-helpers.js";
import { isValidPin, isValidTimezone } from "./validation-scalars.js";
import { validateStreamUpdate } from "./validation-stream-update.js";

// Spec: docs/specs/01-auth-security.md#2.3
export function validateSetupRequest(
  input: unknown,
  backend?: EncoderBackend,
): SettingsValidationResult<{
  readonly pin: string;
  readonly timezone: string;
  readonly qualityPreset: SetupQualityChoice | null;
  readonly serverPreset: SetupServerPreset | null;
  readonly clientProfile: SetupClientProfileChoice | null;
}> {
  if (!isRecord(input)) {
    return {
      ok: false,
      code: "INVALID_SETTINGS",
      message: "Setup request must be an object",
    };
  }

  if (typeof input.pin !== "string" || !isValidPin(input.pin)) {
    return {
      ok: false,
      code: "INVALID_PIN",
      message: "PIN must be 4 to 8 ASCII digits",
      field: "pin",
    };
  }

  let timezone: string = DEFAULT_TIMEZONE;
  if (input.timezone !== undefined) {
    if (typeof input.timezone !== "string" || !isValidTimezone(input.timezone)) {
      return {
        ok: false,
        code: "INVALID_TIMEZONE",
        message: "Invalid IANA timezone",
        field: "timezone",
      };
    }
    timezone = input.timezone;
  }

  let qualityPreset: SetupQualityChoice | null = null;
  if (input.qualityPreset !== undefined) {
    if (typeof input.qualityPreset !== "string") {
      return {
        ok: false,
        code: "INVALID_QUALITY_PRESET",
        message: "qualityPreset must be a string",
        field: "qualityPreset",
      };
    }
    const parsed = parseSetupQualityChoice(input.qualityPreset);
    if (parsed === null) {
      return {
        ok: false,
        code: "INVALID_QUALITY_PRESET",
        message: `Unknown qualityPreset: ${input.qualityPreset}`,
        field: "qualityPreset",
      };
    }
    qualityPreset = parsed;
  }

  let serverPreset: SetupServerPreset | null = null;
  if (input.serverPreset !== undefined) {
    if (typeof input.serverPreset !== "string") {
      return {
        ok: false,
        code: "INVALID_QUALITY_PRESET",
        message: "serverPreset must be a string",
        field: "serverPreset",
      };
    }
    const parsed = parseSetupServerPreset(input.serverPreset);
    if (parsed === null) {
      return {
        ok: false,
        code: "INVALID_QUALITY_PRESET",
        message: `Unknown serverPreset: ${input.serverPreset}`,
        field: "serverPreset",
      };
    }
    if (backend !== undefined && !isPresetCompatibleWithBackend(parsed, backend)) {
      return {
        ok: false,
        code: "INVALID_PRESET_FOR_BACKEND",
        message: `Preset "${parsed}" is incompatible with backend "${backend}"`,
        field: "serverPreset",
      };
    }
    serverPreset = parsed;
  }

  let clientProfile: SetupClientProfileChoice | null = null;
  if (input.clientProfile !== undefined) {
    if (typeof input.clientProfile !== "string") {
      return {
        ok: false,
        code: "INVALID_CLIENT_PROFILE",
        message: "clientProfile must be a string",
        field: "clientProfile",
      };
    }
    const parsed = parseSetupClientProfile(input.clientProfile);
    if (parsed === null) {
      return {
        ok: false,
        code: "INVALID_CLIENT_PROFILE",
        message: `Unknown clientProfile: ${input.clientProfile}`,
        field: "clientProfile",
      };
    }
    clientProfile = parsed;
  }

  return {
    ok: true,
    value: {
      pin: input.pin,
      timezone,
      qualityPreset,
      serverPreset,
      clientProfile,
    },
  };
}

// Spec: docs/specs/01-auth-security.md#2.1
export function validateSettingsUpdate(
  input: unknown,
  backend: EncoderBackend,
  options?: NavigationUrlOptions,
): SettingsValidationResult<SettingsUpdateInput> {
  if (!isRecord(input)) {
    return {
      ok: false,
      code: "INVALID_SETTINGS",
      message: "Settings update payload must be an object",
    };
  }

  const out: {
    pin?: string;
    timezone?: string;
    stream?: SettingsUpdateInput["stream"];
    favorites?: SettingsUpdateInput["favorites"];
    userAgent?: SettingsUpdateInput["userAgent"];
  } = {};

  if (input.pin !== undefined) {
    if (typeof input.pin !== "string") {
      return {
        ok: false,
        code: "INVALID_PIN",
        message: "PIN must be a string",
        field: "pin",
      };
    }
    if (input.pin.length > 0) {
      if (!isValidPin(input.pin)) {
        return {
          ok: false,
          code: "INVALID_PIN",
          message: "PIN must be 4 to 8 ASCII digits",
          field: "pin",
        };
      }
      out.pin = input.pin;
    }
  }

  if (input.timezone !== undefined) {
    if (typeof input.timezone !== "string" || !isValidTimezone(input.timezone)) {
      return {
        ok: false,
        code: "INVALID_TIMEZONE",
        message: "Invalid IANA timezone",
        field: "timezone",
      };
    }
    out.timezone = input.timezone;
  }

  if (input.stream !== undefined) {
    const streamResult = validateStreamUpdate(input.stream, backend);
    if (!streamResult.ok) {
      return streamResult;
    }
    out.stream = streamResult.value;
  }

  if (input.favorites !== undefined) {
    const favoritesResult = validateFavorites(input.favorites, options);
    if (!favoritesResult.ok) {
      return favoritesResult;
    }
    out.favorites = favoritesResult.value;
  }

  if (input.userAgent !== undefined) {
    const userAgentResult = validateUserAgentSettingsUpdate(input.userAgent);
    if (!userAgentResult.ok) {
      return userAgentResult;
    }
    out.userAgent = userAgentResult.value;
  }

  return { ok: true, value: out };
}
