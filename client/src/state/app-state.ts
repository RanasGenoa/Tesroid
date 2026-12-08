import {
  AUTH_SECURITY_CONSTANTS,
  BUFFER_HOLD_CONSTANTS,
  createInitialStreamingState,
  DEFAULT_STREAM_SETTINGS,
  type HealthResponse,
  type HudModeBadge,
  isAllowedHttpUrl,
  isStrictYouTubeUrl,
  type MetricsSummary,
  type PowerState,
  type PublicAppSettings,
  type SessionRole,
  type StreamingState,
  type SystemStatusResponse,
} from "@tesroid/shared";
import type { PlaybackControllerPort } from "../media/ports.js";
import type { ClientMetricsCollector } from "../observability/metrics-collector.js";
import type { ClientTelemetryReporter } from "../observability/telemetry-client.js";
import type {
  ClientClock,
  RestApiClientPort,
  WsConnectionStatus,
  WsTransportPort,
} from "../transport/ports.js";
import type { TabSessionStoragePort } from "./session-storage.js";

export type AppRoute =
  | "CONNECTING"
  | "CONNECTION_ERROR"
  | "SETUP"
  | "PIN"
  | "STREAMING"
  | "LOCKED"
  | "SUPERSEDED_4000"
  | "CONFLICT_4009";

export type HudDrawerState = "none" | "keyboard" | "favorites" | "youtube_search";

export type SettingsTabId = "browser" | "general" | "metrics";

export type ActiveModalState =
  | { readonly kind: "none" }
  | { readonly kind: "onboarding_guide" }
  | { readonly kind: "power_control" }
  | { readonly kind: "restart_confirm" }
  | { readonly kind: "pin_reauth"; readonly initialPin?: string }
  | { readonly kind: "settings"; readonly activeTab: SettingsTabId };

export type SignalQualityLevel = "disconnected" | "reconnecting" | "stall" | "degraded" | "good";

export interface HudUiState {
  readonly drawer: HudDrawerState;
  readonly dimmed: boolean;
  readonly modeBadge: HudModeBadge;
  readonly localBufferedMs: number;
  readonly serverBufferedMs: number;
  readonly rttMs: number | null;
  readonly signalLevel: SignalQualityLevel;
  readonly renderedFps: number;
  readonly isStaticScreen: boolean;
  readonly waitingForKeyframe: boolean;
  readonly liveLatencyOffsetMs: number;
  readonly currentUrl: string | null;
  readonly currentTitle: string | null;
  readonly isYouTubePage: boolean;
  readonly lastResetClickedAtMs: number;
}

export interface AppState {
  readonly route: AppRoute;
  readonly wsStatus: WsConnectionStatus;
  readonly powerState: PowerState;
  readonly streamingState: StreamingState;
  readonly role: SessionRole | null;
  readonly isAuthenticated: boolean;
  readonly systemStatus: SystemStatusResponse | null;
  readonly settings: PublicAppSettings | null;
  readonly health: HealthResponse | null;
  readonly metricsSummary: MetricsSummary | null;
  readonly activeModal: ActiveModalState;
  readonly hud: HudUiState;
  readonly remainingPinAttempts: number;
  readonly errorBanner: string | null;
  readonly lastCloseReason: string | null;
  readonly audioUnlockNeeded: boolean;
  readonly localBufferSurvivalActive: boolean;
  readonly preferSecondaryStandby: boolean;
}

export type AppAction =
  | { readonly type: "SET_ROUTE"; readonly route: AppRoute }
  | { readonly type: "SET_SYSTEM_STATUS"; readonly status: SystemStatusResponse }
  | { readonly type: "SET_WS_STATUS"; readonly wsStatus: WsConnectionStatus }
  | { readonly type: "SET_POWER_STATE"; readonly powerState: PowerState }
  | { readonly type: "SET_STREAMING_STATE"; readonly streamingState: StreamingState }
  | { readonly type: "SET_ROLE"; readonly role: SessionRole | null }
  | { readonly type: "SET_AUTHENTICATED"; readonly authenticated: boolean }
  | { readonly type: "SET_SETTINGS"; readonly settings: PublicAppSettings }
  | { readonly type: "SET_HEALTH"; readonly health: HealthResponse | null }
  | { readonly type: "SET_METRICS_SUMMARY"; readonly summary: MetricsSummary | null }
  | { readonly type: "SET_DRAWER"; readonly drawer: HudDrawerState }
  | { readonly type: "SET_HUD_DIMMED"; readonly dimmed: boolean }
  | { readonly type: "OPEN_MODAL"; readonly modal: ActiveModalState }
  | { readonly type: "CLOSE_MODAL" }
  | { readonly type: "SET_PIN_ATTEMPTS"; readonly remainingAttempts: number }
  | { readonly type: "SET_ERROR_BANNER"; readonly message: string | null }
  | { readonly type: "SET_LAST_CLOSE_REASON"; readonly reason: string | null }
  | { readonly type: "SET_AUDIO_UNLOCK_NEEDED"; readonly needed: boolean }
  | { readonly type: "SET_LOCAL_BUFFER_SURVIVAL"; readonly active: boolean }
  | { readonly type: "SET_PREFER_SECONDARY_STANDBY"; readonly prefer: boolean }
  | { readonly type: "SET_LAST_RESET_CLICKED_AT"; readonly atMs: number }
  | {
      readonly type: "UPDATE_HUD_TELEMETRY";
      readonly patch: Partial<
        Pick<
          HudUiState,
          | "modeBadge"
          | "localBufferedMs"
          | "serverBufferedMs"
          | "rttMs"
          | "signalLevel"
          | "renderedFps"
          | "isStaticScreen"
          | "waitingForKeyframe"
          | "liveLatencyOffsetMs"
        >
      >;
    }
  | {
      readonly type: "UPDATE_PAGE_INFO";
      readonly url: string | null;
      readonly title: string | null;
    };

export type AppStateListener = (state: AppState) => void;

export type AppTelemetryPort = Pick<ClientTelemetryReporter, "setEnabled">;

export type AppMetricsPort = Pick<
  ClientMetricsCollector,
  | "start"
  | "stop"
  | "recordRttSample"
  | "recordVideoPacket"
  | "recordAudioPacket"
  | "setAvDriftMs"
  | "setDecodeQueueSize"
  | "setViewportMetrics"
>;

export interface AppStoreDeps {
  readonly rest: RestApiClientPort;
  readonly transport: WsTransportPort;
  readonly playback: PlaybackControllerPort;
  readonly sessionStorage: TabSessionStoragePort;
  readonly clock?: ClientClock;
  readonly wsUrl?: string;
  readonly telemetry?: AppTelemetryPort;
  readonly metrics?: AppMetricsPort;
  readonly onReload?: () => void;
  readonly onSettingsUpdated?: (settings: PublicAppSettings) => void;
}

export const HUD_AUTO_DIM_MS = 4_000;
export const HUD_RESET_DEBOUNCE_MS = 1_000;
export const HUD_QUICK_TOGGLE_DEBOUNCE_MS = 300;
export const RESUME_DEBOUNCE_MS = 800;
export const STATIC_SCREEN_THRESHOLD_MS = 1_500;
export const SIGNAL_STALL_THRESHOLD_MS = 1_200;
export const SIGNAL_DEGRADED_THRESHOLD_MS = 400;
export const SIGNAL_DEGRADED_RTT_MS = 90;
export const LOCAL_SURVIVAL_MIN_BUFFERED_MS = 250;
export const DISCONNECT_RELOAD_DELAY_MS = 50;
export const SETTINGS_UPDATED_EVENT_NAME = "tesroid:settings-updated";

// Spec: docs/specs/02-session-multidisplay.md#2.1
export function isPrimaryAuthorityRole(role: SessionRole | null): boolean {
  return role === "PRIMARY" || role === "ACTING_PRIMARY";
}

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
export function buildYouTubeSearchUrl(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (isAllowedHttpUrl(trimmed)) {
    return trimmed;
  }
  return `https://www.youtube.com/results?search_query=${encodeURIComponent(trimmed)}`;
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

export function defaultWsUrl(): string {
  // 実ブラウザの location はアクセッサプロパティであり、値ディスクリプタ経由の読み出しでは必ず undefined になる（仕様 03 AC-15）
  const loc = (
    globalThis as { readonly location?: { readonly protocol?: string; readonly host?: string } }
  ).location;
  if (loc !== undefined && typeof loc.host === "string" && loc.host.length > 0) {
    const wsProtocol = loc.protocol === "https:" ? "wss:" : "ws:";
    return `${wsProtocol}//${loc.host}/ws`;
  }
  return "ws://127.0.0.1/ws";
}

export function createInitialHudState(): HudUiState {
  return {
    drawer: "none",
    dimmed: false,
    modeBadge: "STANDBY",
    localBufferedMs: 0,
    serverBufferedMs: 0,
    rttMs: null,
    signalLevel: "disconnected",
    renderedFps: 0,
    isStaticScreen: false,
    waitingForKeyframe: false,
    liveLatencyOffsetMs: 0,
    currentUrl: null,
    currentTitle: null,
    isYouTubePage: false,
    lastResetClickedAtMs: -HUD_RESET_DEBOUNCE_MS,
  };
}

export function createInitialAppState(): AppState {
  return {
    route: "CONNECTING",
    wsStatus: "DISCONNECTED",
    powerState: "STOPPED",
    streamingState: createInitialStreamingState(),
    role: null,
    isAuthenticated: false,
    systemStatus: null,
    settings: null,
    health: null,
    metricsSummary: null,
    activeModal: { kind: "none" },
    hud: createInitialHudState(),
    remainingPinAttempts: AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures,
    errorBanner: null,
    lastCloseReason: null,
    audioUnlockNeeded: false,
    localBufferSurvivalActive: false,
    preferSecondaryStandby: false,
  };
}

export function reduceAppState(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case "SET_ROUTE":
      return state.route === action.route ? state : { ...state, route: action.route };
    case "SET_SYSTEM_STATUS":
      return { ...state, systemStatus: action.status };
    case "SET_WS_STATUS":
      return state.wsStatus === action.wsStatus ? state : { ...state, wsStatus: action.wsStatus };
    case "SET_POWER_STATE":
      return state.powerState === action.powerState
        ? state
        : { ...state, powerState: action.powerState };
    case "SET_STREAMING_STATE":
      return { ...state, streamingState: action.streamingState };
    case "SET_ROLE":
      return state.role === action.role ? state : { ...state, role: action.role };
    case "SET_AUTHENTICATED":
      return state.isAuthenticated === action.authenticated
        ? state
        : { ...state, isAuthenticated: action.authenticated };
    case "SET_SETTINGS":
      return { ...state, settings: action.settings };
    case "SET_HEALTH":
      return { ...state, health: action.health };
    case "SET_METRICS_SUMMARY":
      return { ...state, metricsSummary: action.summary };
    case "SET_DRAWER":
      return state.hud.drawer === action.drawer
        ? state
        : { ...state, hud: { ...state.hud, drawer: action.drawer } };
    case "SET_HUD_DIMMED":
      return state.hud.dimmed === action.dimmed
        ? state
        : { ...state, hud: { ...state.hud, dimmed: action.dimmed } };
    case "OPEN_MODAL":
      return { ...state, activeModal: action.modal };
    case "CLOSE_MODAL":
      return state.activeModal.kind === "none"
        ? state
        : { ...state, activeModal: { kind: "none" } };
    case "SET_PIN_ATTEMPTS":
      return state.remainingPinAttempts === action.remainingAttempts
        ? state
        : { ...state, remainingPinAttempts: action.remainingAttempts };
    case "SET_ERROR_BANNER":
      return state.errorBanner === action.message
        ? state
        : { ...state, errorBanner: action.message };
    case "SET_LAST_CLOSE_REASON":
      return state.lastCloseReason === action.reason
        ? state
        : { ...state, lastCloseReason: action.reason };
    case "SET_AUDIO_UNLOCK_NEEDED":
      return state.audioUnlockNeeded === action.needed
        ? state
        : { ...state, audioUnlockNeeded: action.needed };
    case "SET_LOCAL_BUFFER_SURVIVAL":
      return state.localBufferSurvivalActive === action.active
        ? state
        : { ...state, localBufferSurvivalActive: action.active };
    case "SET_PREFER_SECONDARY_STANDBY":
      return state.preferSecondaryStandby === action.prefer
        ? state
        : { ...state, preferSecondaryStandby: action.prefer };
    case "SET_LAST_RESET_CLICKED_AT":
      return state.hud.lastResetClickedAtMs === action.atMs
        ? state
        : { ...state, hud: { ...state.hud, lastResetClickedAtMs: action.atMs } };
    case "UPDATE_HUD_TELEMETRY": {
      const patch = action.patch;
      const hud = state.hud;
      let changed = false;
      for (const key of Object.keys(patch) as (keyof typeof patch)[]) {
        if (patch[key] !== undefined && hud[key] !== patch[key]) {
          changed = true;
          break;
        }
      }
      return changed ? { ...state, hud: { ...hud, ...patch } } : state;
    }
    case "UPDATE_PAGE_INFO": {
      const isYouTubePage = action.url !== null && isStrictYouTubeUrl(action.url);
      const nextDrawer =
        !isYouTubePage && state.hud.drawer === "youtube_search" ? "none" : state.hud.drawer;
      if (
        state.hud.currentUrl === action.url &&
        state.hud.currentTitle === action.title &&
        state.hud.isYouTubePage === isYouTubePage &&
        state.hud.drawer === nextDrawer
      ) {
        return state;
      }
      return {
        ...state,
        hud: {
          ...state.hud,
          currentUrl: action.url,
          currentTitle: action.title,
          isYouTubePage,
          drawer: nextDrawer,
        },
      };
    }
  }
}

export function dispatchSettingsUpdatedDomEvent(settings: PublicAppSettings): void {
  const dispatchEventFn = Object.getOwnPropertyDescriptor(globalThis, "dispatchEvent")?.value;
  const customEventCtor = Object.getOwnPropertyDescriptor(globalThis, "CustomEvent")?.value;
  if (typeof dispatchEventFn === "function" && typeof customEventCtor === "function") {
    try {
      const ctor = customEventCtor as new (type: string, init?: { detail?: unknown }) => Event;
      dispatchEventFn(new ctor(SETTINGS_UPDATED_EVENT_NAME, { detail: settings }));
    } catch {
      // Ignore environments without DOM CustomEvent support.
    }
  }
}
