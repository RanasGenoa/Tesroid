import {
  nextHudBitrate,
  type PublicAppSettings,
  resolveClientProfile,
  type SettingsUpdateInput,
  type TelemetryReportingStatus,
  type TelemetryReportPayload,
} from "@tesroid/shared";
import type { ClientTimerHandle } from "../transport/ports.js";
import {
  dispatchSettingsUpdatedDomEvent,
  HUD_QUICK_TOGGLE_DEBOUNCE_MS,
  nextAllowedFps,
} from "./app-state.js";
import type { SettingsSyncContext } from "./store-kernel.js";

export class SettingsSyncSlice {
  private pendingFpsValue: number | null = null;
  private pendingBitrateValue: number | null = null;
  private fpsDebounceTimer: ClientTimerHandle | null = null;
  private bitrateDebounceTimer: ClientTimerHandle | null = null;

  constructor(private readonly ctx: SettingsSyncContext) {}

  // Spec: docs/specs/07-ui-hud-settings.md#2.4
  async saveSettings(patch: SettingsUpdateInput): Promise<boolean> {
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    const result = await this.ctx.deps.rest.updateSettings(patch);
    if (this.ctx.isDisposed()) {
      return false;
    }
    if (!result.ok) {
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: result.error });
      return false;
    }
    // Spec 01 §2.1 / AC-20: PIN 変更時はサーバー側で全トークンが即時失効するため、
    // 不要な再有効化・DOM 通知を行わずにモーダルを閉じて再認証状態（PIN 画面）へ戻る。
    if (typeof patch.pin === "string" && patch.pin.trim().length > 0) {
      this.ctx.dispatch({ type: "SET_SETTINGS", settings: result.data });
      this.ctx.closeModal();
      this.ctx.returnToPin();
      return true;
    }
    this.applyAuthoritativeSettings(result.data);
    return true;
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  async cycleFps(): Promise<void> {
    const settings = this.ctx.getState().settings;
    if (settings === null) {
      return;
    }
    this.ctx.recordHudActivity();
    const resolved = resolveClientProfile(settings.stream.clientProfile);
    const baseFps = this.pendingFpsValue ?? settings.stream.fps;
    const nextFps = nextAllowedFps(baseFps, resolved.allowedFps);
    this.pendingFpsValue = nextFps;

    if (this.fpsDebounceTimer !== null) {
      this.ctx.clock.clearTimeout(this.fpsDebounceTimer);
    }
    this.fpsDebounceTimer = this.ctx.clock.setTimeout(() => {
      this.fpsDebounceTimer = null;
      const targetFps = this.pendingFpsValue;
      this.pendingFpsValue = null;
      if (targetFps !== null) {
        void this.saveSettings({ stream: { fps: targetFps } });
      }
    }, HUD_QUICK_TOGGLE_DEBOUNCE_MS);
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  async cycleBitrate(): Promise<void> {
    const settings = this.ctx.getState().settings;
    if (settings === null) {
      return;
    }
    this.ctx.recordHudActivity();
    const baseBitrate = this.pendingBitrateValue ?? settings.stream.videoBitrate;
    const nextBitrate = nextHudBitrate(baseBitrate);
    this.pendingBitrateValue = nextBitrate;

    if (this.bitrateDebounceTimer !== null) {
      this.ctx.clock.clearTimeout(this.bitrateDebounceTimer);
    }
    this.bitrateDebounceTimer = this.ctx.clock.setTimeout(() => {
      this.bitrateDebounceTimer = null;
      const targetBitrate = this.pendingBitrateValue;
      this.pendingBitrateValue = null;
      if (targetBitrate !== null) {
        void this.saveSettings({ stream: { videoBitrate: targetBitrate } });
      }
    }, HUD_QUICK_TOGGLE_DEBOUNCE_MS);
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.4
  async fetchHealth(): Promise<void> {
    const result = await this.ctx.deps.rest.getHealth();
    if (this.ctx.isDisposed() || !result.ok) {
      return;
    }
    this.ctx.dispatch({ type: "SET_HEALTH", health: result.data });
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.4
  async refreshSettings(): Promise<void> {
    const result = await this.ctx.deps.rest.getSettings();
    if (this.ctx.isDisposed() || !result.ok) {
      return;
    }
    this.applyAuthoritativeSettings(result.data);
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.4
  async fetchMetricsSummary(): Promise<void> {
    const transportKind = this.ctx.deps.transport.getTransportKind?.() ?? "ws";
    this.ctx.dispatch({
      type: "SET_TRANSPORT_KIND",
      transportKind,
    });
    const icePathPromise =
      transportKind === "webrtc" && typeof this.ctx.deps.transport.getWebRtcIcePath === "function"
        ? this.ctx.deps.transport.getWebRtcIcePath().catch(() => "unknown" as const)
        : Promise.resolve("unknown" as const);
    const [result, icePath] = await Promise.all([
      this.ctx.deps.rest.getMetricsSummary(),
      icePathPromise,
    ]);
    if (this.ctx.isDisposed()) {
      return;
    }
    this.ctx.dispatch({ type: "SET_WEBRTC_ICE_PATH", icePath });
    if (!result.ok) {
      return;
    }
    this.ctx.dispatch({ type: "SET_METRICS_SUMMARY", summary: result.data });
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.4
  async deleteTelemetryLogs(): Promise<boolean> {
    const result = await this.ctx.deps.rest.deleteTelemetrySessions();
    if (this.ctx.isDisposed()) {
      return false;
    }
    if (!result.ok) {
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: result.error });
      return false;
    }
    return true;
  }
  // Spec: docs/specs/07-ui-hud-settings.md (AC-35)
  async getTelemetryReportingStatus(): Promise<TelemetryReportingStatus | null> {
    const fn = this.ctx.deps.rest.getTelemetryReportingStatus;
    if (typeof fn !== "function") {
      return null;
    }
    const result = await fn.call(this.ctx.deps.rest);
    if (this.ctx.isDisposed() || !result.ok) {
      return null;
    }
    return result.data;
  }
  // Spec: docs/specs/07-ui-hud-settings.md (AC-35)
  async setTelemetryReportingEnabled(enabled: boolean): Promise<TelemetryReportingStatus | null> {
    const fn = this.ctx.deps.rest.setTelemetryReportingEnabled;
    if (typeof fn !== "function") {
      return null;
    }
    const result = await fn.call(this.ctx.deps.rest, enabled);
    if (this.ctx.isDisposed()) {
      return null;
    }
    if (!result.ok) {
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: result.error });
      return null;
    }
    return result.data;
  }
  // Spec: docs/specs/07-ui-hud-settings.md (AC-35) / Spec 08 AC-22
  async getTelemetryReportingPreview(): Promise<TelemetryReportPayload | null> {
    const fn = this.ctx.deps.rest.getTelemetryReportingPreview;
    if (typeof fn !== "function") {
      return null;
    }
    const result = await fn.call(this.ctx.deps.rest);
    if (this.ctx.isDisposed() || !result.ok) {
      return null;
    }
    return result.data;
  }
  // Spec: docs/specs/07-ui-hud-settings.md (AC-35) / Spec 08 AC-19
  async resetTelemetryReportingId(): Promise<TelemetryReportingStatus | null> {
    const fn = this.ctx.deps.rest.resetTelemetryReportingId;
    if (typeof fn !== "function") {
      return null;
    }
    const result = await fn.call(this.ctx.deps.rest);
    if (this.ctx.isDisposed()) {
      return null;
    }
    if (!result.ok) {
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: result.error });
      return null;
    }
    return result.data;
  }
  applyAuthoritativeSettings(settings: PublicAppSettings): void {
    this.ctx.dispatch({ type: "SET_SETTINGS", settings });
    this.ctx.deps.playback.setTargetFps(settings.stream.fps);
    this.ctx.deps.playback.setTargetBufferMs(settings.stream.targetBufferMs);
    this.ctx.deps.telemetry?.setEnabled(settings.stream.telemetryEnabled);
    this.ctx.deps.onSettingsUpdated?.(settings);
    dispatchSettingsUpdatedDomEvent(settings);
  }
  clearSettingsTimers(): void {
    if (this.fpsDebounceTimer !== null) {
      this.ctx.clock.clearTimeout(this.fpsDebounceTimer);
      this.fpsDebounceTimer = null;
    }
    if (this.bitrateDebounceTimer !== null) {
      this.ctx.clock.clearTimeout(this.bitrateDebounceTimer);
      this.bitrateDebounceTimer = null;
    }
    this.pendingFpsValue = null;
    this.pendingBitrateValue = null;
  }
}
