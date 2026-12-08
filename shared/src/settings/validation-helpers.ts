import { CPU_PERFORMANCE_PRESETS, GPU_PERFORMANCE_PRESETS, X264_PRESETS } from "../types/index.js";
import { CLIENT_PROFILE_DEFINITIONS, DEFAULT_STREAM_SETTINGS, STREAM_BOUNDS } from "./constants.js";
import { CLIENT_PROFILE_NAMES, type StreamSettings } from "./schema.js";

export const CLIENT_PROFILE_NAME_SET = new Set<string>(CLIENT_PROFILE_NAMES);
export const X264_PRESET_SET = new Set<string>(X264_PRESETS);
export const ALL_PRESET_SET = new Set<string>([
  ...GPU_PERFORMANCE_PRESETS,
  ...CPU_PERFORMANCE_PRESETS,
]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function isFiniteInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

export function normalizeCustomAllowedFps(raw: unknown): number[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const deduped = new Set<number>();
  for (const item of raw) {
    if (typeof item !== "number" || !Number.isFinite(item)) {
      return null;
    }
    const rounded = Math.round(item);
    if (rounded >= STREAM_BOUNDS.fps.min && rounded <= STREAM_BOUNDS.fps.max) {
      deduped.add(rounded);
    }
  }
  if (deduped.size === 0) {
    return [...CLIENT_PROFILE_DEFINITIONS.standard.allowedFps];
  }
  return [...deduped].sort((a, b) => a - b);
}

export function cloneDefaultStreamSettings(): StreamSettings {
  return {
    ...DEFAULT_STREAM_SETTINGS,
    vaapi: { ...DEFAULT_STREAM_SETTINGS.vaapi },
    clientProfile: {
      active: DEFAULT_STREAM_SETTINGS.clientProfile.active,
      custom: {
        scale: DEFAULT_STREAM_SETTINGS.clientProfile.custom.scale,
        allowedFps: [...DEFAULT_STREAM_SETTINGS.clientProfile.custom.allowedFps],
      },
    },
  };
}
