import {
  DISPLAY_SCALE_UI_OPTIONS,
  PIN_PATTERN,
  STREAM_BOUNDS,
  TIMEZONE_MAX_LENGTH,
} from "./constants.js";
import { clamp } from "./validation-helpers.js";

const DISPLAY_SCALE_UI_SET = new Set<number>(DISPLAY_SCALE_UI_OPTIONS);

// Spec: docs/specs/01-auth-security.md#2.1
export function isValidPin(pin: string): boolean {
  return typeof pin === "string" && PIN_PATTERN.test(pin);
}

// Spec: docs/specs/01-auth-security.md#2.3
export function isValidTimezone(timezone: string): boolean {
  if (
    typeof timezone !== "string" ||
    timezone.length === 0 ||
    timezone.length > TIMEZONE_MAX_LENGTH ||
    timezone.trim() !== timezone
  ) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

// Spec: docs/specs/06-browser-input-cdp.md#2.4
export function clampDisplayScale(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return STREAM_BOUNDS.displayScale.default;
  }
  return clamp(Math.round(value), STREAM_BOUNDS.displayScale.min, STREAM_BOUNDS.displayScale.max);
}

// Spec: docs/specs/07-ui-hud-settings.md#2.4
export function normalizeDisplayScaleForUi(value: unknown): number {
  let numeric: number;
  if (typeof value === "number") {
    numeric = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return STREAM_BOUNDS.displayScale.default;
    }
    numeric = Number(trimmed);
  } else {
    return STREAM_BOUNDS.displayScale.default;
  }

  if (!Number.isFinite(numeric) || !DISPLAY_SCALE_UI_SET.has(numeric)) {
    return STREAM_BOUNDS.displayScale.default;
  }
  return numeric;
}

// Spec: docs/specs/05-encoder-gpu.md#2.3
export function clampVideoBitrate(bps: number): number {
  if (typeof bps !== "number" || !Number.isFinite(bps)) {
    return STREAM_BOUNDS.videoBitrate.default;
  }
  return clamp(Math.round(bps), STREAM_BOUNDS.videoBitrate.min, STREAM_BOUNDS.videoBitrate.max);
}
