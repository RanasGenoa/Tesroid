import type { VideoPerformancePreset, X264Preset } from "../types/index.js";
import {
  DEFAULT_APP_SETTINGS,
  DEFAULT_FAVORITES,
  DEFAULT_STREAM_SETTINGS,
  DEFAULT_TIMEZONE,
  STREAM_BOUNDS,
} from "./constants.js";
import { type NavigationUrlOptions, validateFavorites } from "./favorites.js";
import type {
  AppSettings,
  ClientProfileName,
  PublicAppSettings,
  StreamSettings,
} from "./schema.js";
import {
  cloneDefaultUserAgentSettings,
  reconcileUserAgentReferences,
  sanitizeUserAgentSettings,
} from "./user-agent.js";
import {
  ALL_PRESET_SET,
  CLIENT_PROFILE_NAME_SET,
  clamp,
  cloneDefaultStreamSettings,
  isFiniteInRange,
  isRecord,
  normalizeCustomAllowedFps,
  X264_PRESET_SET,
} from "./validation-helpers.js";
import { clampDisplayScale, clampVideoBitrate, isValidTimezone } from "./validation-scalars.js";

function sanitizeStreamSettings(rawStream: unknown): StreamSettings {
  if (!isRecord(rawStream)) {
    return cloneDefaultStreamSettings();
  }

  const defaults = DEFAULT_STREAM_SETTINGS;
  const rawVaapi = isRecord(rawStream.vaapi) ? rawStream.vaapi : null;
  const rawCp = isRecord(rawStream.clientProfile) ? rawStream.clientProfile : null;
  const rawCustom = rawCp !== null && isRecord(rawCp.custom) ? rawCp.custom : null;

  const activeProfile: ClientProfileName =
    rawCp !== null && typeof rawCp.active === "string" && CLIENT_PROFILE_NAME_SET.has(rawCp.active)
      ? (rawCp.active as ClientProfileName)
      : defaults.clientProfile.active;

  const customScale =
    rawCustom !== null && typeof rawCustom.scale === "number" && Number.isFinite(rawCustom.scale)
      ? clamp(
          rawCustom.scale,
          STREAM_BOUNDS.clientProfileScale.min,
          STREAM_BOUNDS.clientProfileScale.max,
        )
      : defaults.clientProfile.custom.scale;

  const normalizedCustomFps =
    rawCustom !== null ? normalizeCustomAllowedFps(rawCustom.allowedFps) : null;
  const customAllowedFps = normalizedCustomFps ?? [...defaults.clientProfile.custom.allowedFps];

  const customBitrateDefault =
    rawCustom !== null &&
    typeof rawCustom.bitrateDefault === "number" &&
    Number.isFinite(rawCustom.bitrateDefault) &&
    rawCustom.bitrateDefault > 0
      ? clampVideoBitrate(rawCustom.bitrateDefault)
      : undefined;

  return {
    fps:
      typeof rawStream.fps === "number" && Number.isFinite(rawStream.fps)
        ? clamp(Math.round(rawStream.fps), STREAM_BOUNDS.fps.min, STREAM_BOUNDS.fps.max)
        : defaults.fps,
    videoBitrate:
      typeof rawStream.videoBitrate === "number" &&
      Number.isFinite(rawStream.videoBitrate) &&
      rawStream.videoBitrate > 0
        ? clampVideoBitrate(rawStream.videoBitrate)
        : defaults.videoBitrate,
    audioBitrate: isFiniteInRange(
      rawStream.audioBitrate,
      STREAM_BOUNDS.audioBitrate.min,
      STREAM_BOUNDS.audioBitrate.max,
    )
      ? Math.round(rawStream.audioBitrate)
      : defaults.audioBitrate,
    maxSize:
      typeof rawStream.maxSize === "number" && Number.isFinite(rawStream.maxSize)
        ? clamp(Math.round(rawStream.maxSize), STREAM_BOUNDS.maxSize.min, STREAM_BOUNDS.maxSize.max)
        : defaults.maxSize,
    preset:
      typeof rawStream.preset === "string" && ALL_PRESET_SET.has(rawStream.preset)
        ? (rawStream.preset as VideoPerformancePreset)
        : defaults.preset,
    x264Preset:
      typeof rawStream.x264Preset === "string" && X264_PRESET_SET.has(rawStream.x264Preset)
        ? (rawStream.x264Preset as X264Preset)
        : defaults.x264Preset,
    vaapi: {
      compressionLevel:
        rawVaapi !== null &&
        typeof rawVaapi.compressionLevel === "number" &&
        Number.isFinite(rawVaapi.compressionLevel)
          ? clamp(
              Math.round(rawVaapi.compressionLevel),
              STREAM_BOUNDS.vaapiCompressionLevel.min,
              STREAM_BOUNDS.vaapiCompressionLevel.max,
            )
          : defaults.vaapi.compressionLevel,
      lowPower:
        rawVaapi !== null && typeof rawVaapi.lowPower === "boolean"
          ? rawVaapi.lowPower
          : defaults.vaapi.lowPower,
      gpuColorConvert:
        rawVaapi !== null && typeof rawVaapi.gpuColorConvert === "boolean"
          ? rawVaapi.gpuColorConvert
          : defaults.vaapi.gpuColorConvert,
    },
    clientProfile: {
      active: activeProfile,
      custom:
        customBitrateDefault !== undefined
          ? {
              scale: customScale,
              allowedFps: customAllowedFps,
              bitrateDefault: customBitrateDefault,
            }
          : {
              scale: customScale,
              allowedFps: customAllowedFps,
            },
    },
    displayScale: clampDisplayScale(rawStream.displayScale),
    targetBufferMs:
      typeof rawStream.targetBufferMs === "number" && Number.isFinite(rawStream.targetBufferMs)
        ? clamp(
            Math.round(rawStream.targetBufferMs),
            STREAM_BOUNDS.targetBufferMs.min,
            STREAM_BOUNDS.targetBufferMs.max,
          )
        : defaults.targetBufferMs,
    autoSleepMinutes:
      typeof rawStream.autoSleepMinutes === "number" && Number.isFinite(rawStream.autoSleepMinutes)
        ? clamp(
            Math.round(rawStream.autoSleepMinutes),
            STREAM_BOUNDS.autoSleepMinutes.min,
            STREAM_BOUNDS.autoSleepMinutes.max,
          )
        : defaults.autoSleepMinutes,
    telemetryEnabled:
      typeof rawStream.telemetryEnabled === "boolean"
        ? rawStream.telemetryEnabled
        : defaults.telemetryEnabled,
  };
}

// Spec: docs/specs/01-auth-security.md#4
export function sanitizeStoredSettings(raw: unknown, options?: NavigationUrlOptions): AppSettings {
  if (!isRecord(raw)) {
    return {
      isSetupCompleted: DEFAULT_APP_SETTINGS.isSetupCompleted,
      pinHash: DEFAULT_APP_SETTINGS.pinHash,
      timezone: DEFAULT_APP_SETTINGS.timezone,
      stream: cloneDefaultStreamSettings(),
      favorites: DEFAULT_FAVORITES.map((item) => ({ ...item })),
      userAgent: cloneDefaultUserAgentSettings(),
    };
  }

  const pinHash = typeof raw.pinHash === "string" && raw.pinHash.length > 0 ? raw.pinHash : null;
  const isSetupCompleted = raw.isSetupCompleted === true && pinHash !== null;
  const timezone =
    typeof raw.timezone === "string" && isValidTimezone(raw.timezone)
      ? raw.timezone
      : DEFAULT_TIMEZONE;
  const stream = sanitizeStreamSettings(raw.stream);
  const favoritesValidation = validateFavorites(raw.favorites, options);
  const rawFavorites = favoritesValidation.ok
    ? favoritesValidation.value
    : DEFAULT_FAVORITES.map((item) => ({ ...item }));
  const isLegacyWithoutUserAgent = raw.userAgent === undefined;
  const migratedFavorites = isLegacyWithoutUserAgent
    ? rawFavorites.map((fav) =>
        fav.id === "tver" && fav.userAgentPresetId === undefined
          ? { ...fav, userAgentPresetId: "windows" }
          : fav,
      )
    : rawFavorites;
  const rawUserAgent = sanitizeUserAgentSettings(raw.userAgent);
  const reconciled = reconcileUserAgentReferences(rawUserAgent, migratedFavorites);

  return {
    isSetupCompleted,
    pinHash,
    timezone,
    stream,
    favorites: reconciled.favorites,
    userAgent: reconciled.userAgent,
  };
}

// Spec: docs/specs/01-auth-security.md#2.1
export function toPublicSettings(settings: AppSettings): PublicAppSettings {
  const { pinHash: _pinHash, ...publicSettings } = settings;
  return publicSettings;
}
