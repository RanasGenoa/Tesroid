import type { EncoderBackend, VideoPerformancePreset, X264Preset } from "../types/index.js";
import { STREAM_BOUNDS } from "./constants.js";
import { isPresetCompatibleWithBackend } from "./presets.js";
import type {
  ClientProfileName,
  SettingsUpdateInput,
  SettingsValidationResult,
  StreamSettings,
} from "./schema.js";
import {
  ALL_PRESET_SET,
  CLIENT_PROFILE_NAME_SET,
  isFiniteInRange,
  isRecord,
  normalizeCustomAllowedFps,
  X264_PRESET_SET,
} from "./validation-helpers.js";
import { clampDisplayScale, clampVideoBitrate } from "./validation-scalars.js";

export function validateStreamUpdate(
  rawStream: unknown,
  backend: EncoderBackend,
): SettingsValidationResult<NonNullable<SettingsUpdateInput["stream"]>> {
  if (!isRecord(rawStream)) {
    return {
      ok: false,
      code: "INVALID_SETTINGS",
      message: "stream must be an object",
      field: "stream",
    };
  }

  const out: {
    fps?: number;
    videoBitrate?: number;
    audioBitrate?: number;
    maxSize?: number;
    preset?: VideoPerformancePreset;
    x264Preset?: X264Preset;
    vaapi?: Partial<StreamSettings["vaapi"]>;
    clientProfile?: {
      active?: ClientProfileName;
      custom?: {
        scale?: number;
        allowedFps?: readonly number[];
        bitrateDefault?: number;
      };
    };
    displayScale?: number;
    targetBufferMs?: number;
    autoSleepMinutes?: number;
    telemetryEnabled?: boolean;
  } = {};

  if (rawStream.fps !== undefined) {
    if (!isFiniteInRange(rawStream.fps, STREAM_BOUNDS.fps.min, STREAM_BOUNDS.fps.max)) {
      return {
        ok: false,
        code: "INVALID_SETTINGS",
        message: `fps must be between ${STREAM_BOUNDS.fps.min} and ${STREAM_BOUNDS.fps.max}`,
        field: "stream.fps",
      };
    }
    out.fps = Math.round(rawStream.fps);
  }

  if (rawStream.videoBitrate !== undefined) {
    if (
      typeof rawStream.videoBitrate !== "number" ||
      !Number.isFinite(rawStream.videoBitrate) ||
      rawStream.videoBitrate <= 0
    ) {
      return {
        ok: false,
        code: "INVALID_BITRATE",
        message: "videoBitrate must be a positive finite number",
        field: "stream.videoBitrate",
      };
    }
    out.videoBitrate = clampVideoBitrate(rawStream.videoBitrate);
  }

  if (rawStream.audioBitrate !== undefined) {
    if (
      !isFiniteInRange(
        rawStream.audioBitrate,
        STREAM_BOUNDS.audioBitrate.min,
        STREAM_BOUNDS.audioBitrate.max,
      )
    ) {
      return {
        ok: false,
        code: "INVALID_BITRATE",
        message: `audioBitrate must be between ${STREAM_BOUNDS.audioBitrate.min} and ${STREAM_BOUNDS.audioBitrate.max}`,
        field: "stream.audioBitrate",
      };
    }
    out.audioBitrate = Math.round(rawStream.audioBitrate);
  }

  if (rawStream.maxSize !== undefined) {
    if (!isFiniteInRange(rawStream.maxSize, STREAM_BOUNDS.maxSize.min, STREAM_BOUNDS.maxSize.max)) {
      return {
        ok: false,
        code: "INVALID_DIMENSIONS",
        message: `maxSize must be between ${STREAM_BOUNDS.maxSize.min} and ${STREAM_BOUNDS.maxSize.max}`,
        field: "stream.maxSize",
      };
    }
    out.maxSize = Math.round(rawStream.maxSize);
  }

  if (rawStream.preset !== undefined) {
    if (
      typeof rawStream.preset !== "string" ||
      !ALL_PRESET_SET.has(rawStream.preset) ||
      !isPresetCompatibleWithBackend(rawStream.preset as VideoPerformancePreset, backend)
    ) {
      return {
        ok: false,
        code: "INVALID_PRESET_FOR_BACKEND",
        message: `Preset is incompatible with backend ${backend}`,
        field: "stream.preset",
      };
    }
    out.preset = rawStream.preset as VideoPerformancePreset;
  }

  if (rawStream.x264Preset !== undefined) {
    if (typeof rawStream.x264Preset !== "string" || !X264_PRESET_SET.has(rawStream.x264Preset)) {
      return {
        ok: false,
        code: "INVALID_SETTINGS",
        message: "Invalid x264Preset",
        field: "stream.x264Preset",
      };
    }
    out.x264Preset = rawStream.x264Preset as X264Preset;
  }

  if (rawStream.vaapi !== undefined) {
    if (!isRecord(rawStream.vaapi)) {
      return {
        ok: false,
        code: "INVALID_SETTINGS",
        message: "stream.vaapi must be an object",
        field: "stream.vaapi",
      };
    }
    const vaapiOut: {
      compressionLevel?: number;
      lowPower?: boolean;
      gpuColorConvert?: boolean;
    } = {};
    if (rawStream.vaapi.compressionLevel !== undefined) {
      if (
        !isFiniteInRange(
          rawStream.vaapi.compressionLevel,
          STREAM_BOUNDS.vaapiCompressionLevel.min,
          STREAM_BOUNDS.vaapiCompressionLevel.max,
        )
      ) {
        return {
          ok: false,
          code: "INVALID_SETTINGS",
          message: "Invalid vaapi.compressionLevel",
          field: "stream.vaapi.compressionLevel",
        };
      }
      vaapiOut.compressionLevel = Math.round(rawStream.vaapi.compressionLevel);
    }
    if (rawStream.vaapi.lowPower !== undefined) {
      if (typeof rawStream.vaapi.lowPower !== "boolean") {
        return {
          ok: false,
          code: "INVALID_SETTINGS",
          message: "vaapi.lowPower must be a boolean",
          field: "stream.vaapi.lowPower",
        };
      }
      vaapiOut.lowPower = rawStream.vaapi.lowPower;
    }
    if (rawStream.vaapi.gpuColorConvert !== undefined) {
      if (typeof rawStream.vaapi.gpuColorConvert !== "boolean") {
        return {
          ok: false,
          code: "INVALID_SETTINGS",
          message: "vaapi.gpuColorConvert must be a boolean",
          field: "stream.vaapi.gpuColorConvert",
        };
      }
      vaapiOut.gpuColorConvert = rawStream.vaapi.gpuColorConvert;
    }
    out.vaapi = vaapiOut;
  }

  if (rawStream.clientProfile !== undefined) {
    if (!isRecord(rawStream.clientProfile)) {
      return {
        ok: false,
        code: "INVALID_CLIENT_PROFILE",
        message: "clientProfile must be an object",
        field: "stream.clientProfile",
      };
    }
    const cpOut: {
      active?: ClientProfileName;
      custom?: {
        scale?: number;
        allowedFps?: readonly number[];
        bitrateDefault?: number;
      };
    } = {};

    if (rawStream.clientProfile.active !== undefined) {
      if (
        typeof rawStream.clientProfile.active !== "string" ||
        !CLIENT_PROFILE_NAME_SET.has(rawStream.clientProfile.active)
      ) {
        return {
          ok: false,
          code: "INVALID_CLIENT_PROFILE",
          message: "Invalid clientProfile.active",
          field: "stream.clientProfile.active",
        };
      }
      cpOut.active = rawStream.clientProfile.active as ClientProfileName;
    }

    if (rawStream.clientProfile.custom !== undefined) {
      if (!isRecord(rawStream.clientProfile.custom)) {
        return {
          ok: false,
          code: "INVALID_CLIENT_PROFILE",
          message: "clientProfile.custom must be an object",
          field: "stream.clientProfile.custom",
        };
      }
      const customRaw = rawStream.clientProfile.custom;
      const customOut: {
        scale?: number;
        allowedFps?: readonly number[];
        bitrateDefault?: number;
      } = {};

      if (customRaw.scale !== undefined) {
        if (
          !isFiniteInRange(
            customRaw.scale,
            STREAM_BOUNDS.clientProfileScale.min,
            STREAM_BOUNDS.clientProfileScale.max,
          )
        ) {
          return {
            ok: false,
            code: "INVALID_CLIENT_PROFILE",
            message: "Invalid clientProfile.custom.scale",
            field: "stream.clientProfile.custom.scale",
          };
        }
        customOut.scale = customRaw.scale;
      }

      if (customRaw.allowedFps !== undefined) {
        const normalizedFps = normalizeCustomAllowedFps(customRaw.allowedFps);
        if (normalizedFps === null) {
          return {
            ok: false,
            code: "INVALID_CLIENT_PROFILE",
            message: "Invalid clientProfile.custom.allowedFps",
            field: "stream.clientProfile.custom.allowedFps",
          };
        }
        customOut.allowedFps = normalizedFps;
      }

      if (customRaw.bitrateDefault !== undefined) {
        if (
          typeof customRaw.bitrateDefault !== "number" ||
          !Number.isFinite(customRaw.bitrateDefault) ||
          customRaw.bitrateDefault <= 0
        ) {
          return {
            ok: false,
            code: "INVALID_BITRATE",
            message: "clientProfile.custom.bitrateDefault must be a positive finite number",
            field: "stream.clientProfile.custom.bitrateDefault",
          };
        }
        customOut.bitrateDefault = clampVideoBitrate(customRaw.bitrateDefault);
      }

      cpOut.custom = customOut;
    }

    out.clientProfile = cpOut;
  }

  if (rawStream.displayScale !== undefined) {
    if (typeof rawStream.displayScale !== "number" || !Number.isFinite(rawStream.displayScale)) {
      return {
        ok: false,
        code: "INVALID_SETTINGS",
        message: "displayScale must be a finite number",
        field: "stream.displayScale",
      };
    }
    out.displayScale = clampDisplayScale(rawStream.displayScale);
  }

  if (rawStream.targetBufferMs !== undefined) {
    if (
      !isFiniteInRange(
        rawStream.targetBufferMs,
        STREAM_BOUNDS.targetBufferMs.min,
        STREAM_BOUNDS.targetBufferMs.max,
      )
    ) {
      return {
        ok: false,
        code: "INVALID_SETTINGS",
        message: "Invalid targetBufferMs",
        field: "stream.targetBufferMs",
      };
    }
    out.targetBufferMs = Math.round(rawStream.targetBufferMs);
  }

  if (rawStream.autoSleepMinutes !== undefined) {
    if (
      !isFiniteInRange(
        rawStream.autoSleepMinutes,
        STREAM_BOUNDS.autoSleepMinutes.min,
        STREAM_BOUNDS.autoSleepMinutes.max,
      )
    ) {
      return {
        ok: false,
        code: "INVALID_SETTINGS",
        message: "Invalid autoSleepMinutes",
        field: "stream.autoSleepMinutes",
      };
    }
    out.autoSleepMinutes = Math.round(rawStream.autoSleepMinutes);
  }

  if (rawStream.telemetryEnabled !== undefined) {
    if (typeof rawStream.telemetryEnabled !== "boolean") {
      return {
        ok: false,
        code: "INVALID_SETTINGS",
        message: "telemetryEnabled must be a boolean",
        field: "stream.telemetryEnabled",
      };
    }
    out.telemetryEnabled = rawStream.telemetryEnabled;
  }

  return { ok: true, value: out };
}
