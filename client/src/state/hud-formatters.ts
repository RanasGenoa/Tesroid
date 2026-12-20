import {
  BUFFER_HOLD_CONSTANTS,
  DEFAULT_STREAM_SETTINGS,
  isAllowedNavigationUrl,
  type NavigationUrlOptions,
} from "@tesroid/shared";
import type { WsConnectionStatus } from "../transport/ports.js";
import {
  type HudUiState,
  SIGNAL_DEGRADED_RTT_MS,
  SIGNAL_DEGRADED_THRESHOLD_MS,
  SIGNAL_STALL_THRESHOLD_MS,
  type SignalQualityLevel,
} from "./app-state-types.js";

// Spec: docs/specs/07-ui-hud-settings.md#2.1
export function computeSignalQuality(
  wsStatus: WsConnectionStatus,
  nowMs: number,
  lastPongAtMs: number | null,
  lastVideoAtMs: number | null,
  rttMs: number | null,
): SignalQualityLevel {
  if (wsStatus === "DISCONNECTED" || wsStatus === "TERMINAL_CLOSED") {
    return "disconnected";
  }
  if (wsStatus === "CONNECTING") {
    return "reconnecting";
  }

  let maxInactivityGapMs = 0;
  if (lastPongAtMs !== null) {
    maxInactivityGapMs = Math.max(maxInactivityGapMs, nowMs - lastPongAtMs);
  }
  if (lastVideoAtMs !== null) {
    maxInactivityGapMs = Math.max(maxInactivityGapMs, nowMs - lastVideoAtMs);
  }

  if (maxInactivityGapMs > SIGNAL_STALL_THRESHOLD_MS) {
    return "stall";
  }
  if (
    maxInactivityGapMs > SIGNAL_DEGRADED_THRESHOLD_MS ||
    (rttMs !== null && rttMs >= SIGNAL_DEGRADED_RTT_MS)
  ) {
    return "degraded";
  }
  return "good";
}

function formatSecondsOneDecimal(ms: number): string {
  const sec = Math.max(0, ms) / 1_000;
  return `${sec.toFixed(1)}s`;
}

// Spec: docs/specs/07-ui-hud-settings.md#2.1
// 仕様 07 AC-07A: モード排他バッジの色分け（LIVE 緑 / HOLD オレンジ発光 / BUF・WAIT シアン）。
export function hudModeBadgeModifier(hud: HudUiState): string {
  switch (hud.modeBadge) {
    case "LIVE":
    case "DIRECT_LIVE":
      return "hud-live-btn--live";
    case "HOLD":
      return "hud-live-btn--catchup";
    case "BUF":
    case "WAIT":
      return "hud-live-btn--buffering";
    case "STANDBY":
      return "";
  }
}

export type HudModeSecondaryDisplay =
  | { readonly kind: "none" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "buffers"; readonly localText: string; readonly serverText: string };

export interface HudModeDisplay {
  readonly primary: string;
  readonly secondary: HudModeSecondaryDisplay;
  readonly showGauge: boolean;
  readonly localRatio: number;
  readonly serverRatio: number;
}

export interface HudBufferLimits {
  readonly localMaxMs?: number;
  readonly serverMaxMs?: number;
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function computeBufferGaugeRatio(bufferedMs: number, maxMs: number): number {
  if (maxMs <= 0) {
    return bufferedMs > 0 ? 1 : 0;
  }
  return clampUnit(bufferedMs / maxMs);
}

// Spec: docs/specs/07-ui-hud-settings.md#2.1
export function buildHudModeDisplay(hud: HudUiState, limits?: HudBufferLimits): HudModeDisplay {
  const localMaxMs = limits?.localMaxMs ?? DEFAULT_STREAM_SETTINGS.targetBufferMs;
  const serverMaxMs = limits?.serverMaxMs ?? BUFFER_HOLD_CONSTANTS.maxServerBufferSeconds * 1_000;
  const localSec = formatSecondsOneDecimal(hud.localBufferedMs);
  const serverSec = formatSecondsOneDecimal(hud.serverBufferedMs);
  const totalSec = formatSecondsOneDecimal(hud.localBufferedMs + hud.serverBufferedMs);
  const localRatio = computeBufferGaugeRatio(hud.localBufferedMs, localMaxMs);
  const serverRatio = computeBufferGaugeRatio(hud.serverBufferedMs, serverMaxMs);

  switch (hud.modeBadge) {
    case "HOLD":
      return {
        primary: `HOLD ${totalSec}`,
        secondary: {
          kind: "buffers",
          localText: `Loc ${localSec}`,
          serverText: `Srv ${serverSec}`,
        },
        showGauge: true,
        localRatio,
        serverRatio,
      };
    case "DIRECT_LIVE":
      return {
        primary: "DIRECT LIVE",
        secondary: { kind: "none" },
        showGauge: false,
        localRatio: 0,
        serverRatio: 0,
      };
    case "WAIT":
      return {
        primary: "WAIT",
        secondary: {
          kind: "buffers",
          localText: `Loc ${localSec}`,
          serverText: `Srv ${serverSec}`,
        },
        showGauge: true,
        localRatio,
        serverRatio,
      };
    case "BUF":
      return {
        primary: `BUF ${totalSec}`,
        secondary: {
          kind: "buffers",
          localText: `Loc ${localSec}`,
          serverText: `Srv ${serverSec}`,
        },
        showGauge: true,
        localRatio,
        serverRatio,
      };
    case "LIVE":
      return {
        primary: "LIVE",
        secondary:
          hud.liveLatencyOffsetMs > 0
            ? { kind: "text", text: `+${Math.round(hud.liveLatencyOffsetMs)}ms` }
            : { kind: "none" },
        showGauge: false,
        localRatio: 0,
        serverRatio: 0,
      };
    case "STANDBY":
      return {
        primary: "STANDBY",
        secondary: { kind: "none" },
        showGauge: false,
        localRatio: 0,
        serverRatio: 0,
      };
  }
}

export function formatHudModeLabel(hud: HudUiState): string {
  const d = buildHudModeDisplay(hud);
  if (d.secondary.kind === "buffers") {
    return `${d.primary} (${d.secondary.localText} · ${d.secondary.serverText})`;
  }
  if (d.secondary.kind === "text") {
    return `${d.primary} (${d.secondary.text})`;
  }
  return d.primary;
}

// Spec: docs/specs/07-ui-hud-settings.md#2.1
export function formatBitrateLabel(bps: number): string {
  const mbps = bps / 1_000_000;
  if (Math.abs(mbps - 0.25) < 0.01) {
    return "0.25M";
  }
  if (Math.abs(mbps - 0.75) < 0.01) {
    return "0.75M";
  }
  return `${mbps.toFixed(1)}M`;
}

// Spec: docs/specs/07-ui-hud-settings.md#2.1
export function buildYouTubeSearchUrl(
  rawInput: string,
  options?: NavigationUrlOptions,
): string | null {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (isAllowedNavigationUrl(trimmed, options)) {
    return trimmed;
  }
  return `https://www.youtube.com/results?search_query=${encodeURIComponent(trimmed)}`;
}

// Spec: docs/specs/07-ui-hud-settings.md#2.1
export function formatFavoriteHostLabel(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.length > 0) {
      return parsed.hostname;
    }
    if (parsed.protocol === "file:") {
      return parsed.pathname.length > 0 ? parsed.pathname : url;
    }
    return url;
  } catch {
    return url;
  }
}

// Spec: docs/specs/07-ui-hud-settings.md#2.1
export function nextAllowedFps(currentFps: number, allowedFps: readonly number[]): number {
  if (allowedFps.length === 0) {
    return currentFps;
  }
  const exactIndex = allowedFps.indexOf(currentFps);
  if (exactIndex >= 0) {
    const next = allowedFps[(exactIndex + 1) % allowedFps.length];
    return next ?? currentFps;
  }
  return allowedFps[0] ?? currentFps;
}
