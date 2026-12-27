import { HUD_RESET_DEBOUNCE_MS, isPrimaryAuthorityRole, RESUME_DEBOUNCE_MS } from "./app-state.js";
import type { PowerCommandsContext } from "./store-kernel.js";

export class PowerCommandsSlice {
  private lastResumeClickedAtMs = -RESUME_DEBOUNCE_MS;

  constructor(private readonly ctx: PowerCommandsContext) {}

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  async requestStreamReset(): Promise<void> {
    if (!isPrimaryAuthorityRole(this.ctx.getState().role)) {
      return;
    }
    const nowMs = this.ctx.clock.nowMs();
    if (nowMs - this.ctx.getState().hud.lastResetClickedAtMs < HUD_RESET_DEBOUNCE_MS) {
      return;
    }
    this.ctx.recordHudActivity();
    this.ctx.dispatch({ type: "SET_LAST_RESET_CLICKED_AT", atMs: nowMs });

    const result = await this.ctx.deps.rest.resetStream();
    if (this.ctx.isDisposed()) {
      return;
    }
    if (!result.ok) {
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: result.error });
      return;
    }
    this.ctx.dispatch({ type: "SET_POWER_STATE", powerState: result.data.state });
    this.ctx.deps.playback.resetForNewEpoch(result.data.streamEpoch);
    this.ctx.syncPlaybackHudMetrics();
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.2
  async sleepSystem(): Promise<void> {
    if (!isPrimaryAuthorityRole(this.ctx.getState().role)) {
      return;
    }
    this.ctx.closeModal();
    const result = await this.ctx.deps.rest.sleepPower();
    if (this.ctx.isDisposed()) {
      return;
    }
    if (!result.ok) {
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: result.error });
      return;
    }
    this.ctx.dispatch({ type: "SET_POWER_STATE", powerState: result.data.state });
    this.ctx.deps.telemetry?.resetPlaybackStall?.();
    this.ctx.deps.playback.dispatchStreamingEvent({ type: "POWER_SLEEP" });
    this.ctx.syncPlaybackStateFromController();
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  async resumeSystem(): Promise<void> {
    if (!isPrimaryAuthorityRole(this.ctx.getState().role)) {
      return;
    }
    const nowMs = this.ctx.clock.nowMs();
    if (nowMs - this.lastResumeClickedAtMs < RESUME_DEBOUNCE_MS) {
      return;
    }
    this.lastResumeClickedAtMs = nowMs;

    const result = await this.ctx.deps.rest.resumePower();
    if (this.ctx.isDisposed()) {
      return;
    }
    if (!result.ok) {
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: result.error });
      return;
    }
    this.ctx.dispatch({ type: "SET_POWER_STATE", powerState: result.data.state });
    this.ctx.deps.playback.resetForNewEpoch(result.data.streamEpoch);
    this.ctx.deps.playback.dispatchStreamingEvent({
      type: "SESSION_ACTIVATED",
      streamEpoch: result.data.streamEpoch,
    });
    this.ctx.syncPlaybackStateFromController();
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.2
  async restartBrowser(): Promise<void> {
    if (!isPrimaryAuthorityRole(this.ctx.getState().role)) {
      return;
    }
    this.ctx.closeModal();
    const result = await this.ctx.deps.rest.restartBrowser();
    if (this.ctx.isDisposed()) {
      return;
    }
    if (!result.ok) {
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: result.error });
      return;
    }
    this.ctx.dispatch({ type: "SET_POWER_STATE", powerState: result.data.state });
    this.ctx.deps.playback.resetForNewEpoch(result.data.streamEpoch);
    this.ctx.syncPlaybackStateFromController();
  }
}
