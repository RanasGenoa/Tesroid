import { type PowerState, PROTOCOL_TIMING, selectHudModeBadge } from "@tesroid/shared";
import type { ClientTimerHandle } from "../transport/ports.js";
import {
  type ActiveModalState,
  computeSignalQuality,
  HUD_AUTO_DIM_MS,
  type HudDrawerState,
  STATIC_SCREEN_THRESHOLD_MS,
} from "./app-state.js";
import type { HudPresentationContext, PongFrame } from "./store-kernel.js";

export class HudPresentationSlice {
  private lastPongAtMs: number | null = null;
  private lastVideoFrameAtMs: number | null = null;
  private autoDimTimer: ClientTimerHandle | null = null;
  private overlayHealthTimer: ClientTimerHandle | null = null;
  private overlayHealthPollGen = 0;
  private pingTickerTimer: ClientTimerHandle | null = null;

  constructor(private readonly ctx: HudPresentationContext) {}

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  toggleDrawer(target: Exclude<HudDrawerState, "none">): void {
    const next: HudDrawerState = this.ctx.getState().hud.drawer === target ? "none" : target;
    this.ctx.dispatch({ type: "SET_DRAWER", drawer: next });
    this.recordHudActivity();
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  closeDrawer(): void {
    if (this.ctx.getState().hud.drawer !== "none") {
      this.ctx.dispatch({ type: "SET_DRAWER", drawer: "none" });
      this.recordHudActivity();
    }
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  recordHudActivity(): void {
    if (this.ctx.isDisposed()) {
      return;
    }
    this.ctx.dispatch({ type: "SET_HUD_DIMMED", dimmed: false });
    this.rearmAutoDimTimer();
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.2
  openModal(modal: ActiveModalState): void {
    this.ctx.dispatch({ type: "OPEN_MODAL", modal });
    this.recordHudActivity();
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.2
  closeModal(): void {
    this.ctx.dispatch({ type: "CLOSE_MODAL" });
    this.recordHudActivity();
  }
  syncPlaybackStateFromController(): void {
    const controllerState = this.ctx.deps.playback.getStreamingState();
    this.ctx.dispatch({ type: "SET_STREAMING_STATE", streamingState: controllerState });
    this.syncPlaybackHudMetrics();
  }
  syncPlaybackHudMetrics(overrides?: {
    readonly rttMs?: number | null;
    readonly serverBufferedMs?: number;
  }): void {
    const nowMs = this.ctx.clock.nowMs();
    const stats = this.ctx.deps.playback.getStatsSnapshot();
    const localBufferedMs = Math.max(stats.localVideoBufferedMs, stats.localAudioBufferedMs);
    const serverBufferedMs =
      overrides?.serverBufferedMs ?? this.ctx.getState().hud.serverBufferedMs;

    const rttStale =
      this.lastPongAtMs !== null && nowMs - this.lastPongAtMs > PROTOCOL_TIMING.rttStaleTimeoutMs;
    const rttMs =
      overrides !== undefined && "rttMs" in overrides
        ? (overrides.rttMs ?? null)
        : rttStale
          ? null
          : this.ctx.getState().hud.rttMs;

    const isStaticScreen =
      stats.isStaticScreen ||
      (this.lastVideoFrameAtMs !== null &&
        nowMs - this.lastVideoFrameAtMs >= STATIC_SCREEN_THRESHOLD_MS);

    const modeBadge = selectHudModeBadge(this.ctx.getState().streamingState, {
      localBufferedMs,
      serverBufferedMs,
      isWaitingForKeyframe: stats.waitingForKeyframe,
    });

    const liveLatencyOffsetMs =
      modeBadge === "LIVE"
        ? Math.max(0, Math.round(Math.max(localBufferedMs, serverBufferedMs)))
        : 0;

    const signalLevel = computeSignalQuality(
      this.ctx.getState().wsStatus,
      nowMs,
      this.lastPongAtMs,
      this.lastVideoFrameAtMs,
      rttMs,
    );

    this.ctx.deps.metrics?.setAvDriftMs(stats.avDriftMs);
    this.ctx.deps.metrics?.setDecodeQueueSize(stats.decodeQueueSize);

    this.ctx.dispatch({
      type: "UPDATE_HUD_TELEMETRY",
      patch: {
        modeBadge,
        localBufferedMs,
        serverBufferedMs,
        rttMs,
        signalLevel,
        renderedFps: stats.renderedFps,
        isStaticScreen,
        waitingForKeyframe: stats.waitingForKeyframe,
        liveLatencyOffsetMs,
      },
    });
  }
  startPingTicker(): void {
    this.stopPingTicker();
    const scheduleTick = () => {
      if (this.ctx.isDisposed() || this.ctx.getState().route !== "STREAMING") {
        return;
      }
      this.pingTickerTimer = this.ctx.clock.setTimeout(() => {
        this.pingTickerTimer = null;
        if (this.ctx.isDisposed() || this.ctx.getState().route !== "STREAMING") {
          return;
        }
        if (this.ctx.getState().wsStatus === "CONNECTED") {
          this.ctx.sendControl({ type: "PING", clientTimestampMs: this.ctx.clock.nowMs() });
        }
        this.syncPlaybackHudMetrics();
        scheduleTick();
      }, PROTOCOL_TIMING.pingIntervalMs);
    };
    scheduleTick();
  }
  stopPingTicker(): void {
    if (this.pingTickerTimer !== null) {
      this.ctx.clock.clearTimeout(this.pingTickerTimer);
      this.pingTickerTimer = null;
    }
  }
  rearmAutoDimTimer(): void {
    this.clearAutoDimTimer();
    if (
      this.ctx.isDisposed() ||
      this.ctx.getState().route !== "STREAMING" ||
      this.ctx.getState().hud.drawer !== "none" ||
      this.ctx.getState().activeModal.kind !== "none"
    ) {
      return;
    }
    this.autoDimTimer = this.ctx.clock.setTimeout(() => {
      this.autoDimTimer = null;
      if (
        !this.ctx.isDisposed() &&
        this.ctx.getState().route === "STREAMING" &&
        this.ctx.getState().hud.drawer === "none" &&
        this.ctx.getState().activeModal.kind === "none"
      ) {
        this.ctx.dispatch({ type: "SET_HUD_DIMMED", dimmed: true });
      }
    }, HUD_AUTO_DIM_MS);
  }
  clearAutoDimTimer(): void {
    if (this.autoDimTimer !== null) {
      this.ctx.clock.clearTimeout(this.autoDimTimer);
      this.autoDimTimer = null;
    }
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-07) — オーバーレイ表示中は稼働状態バッジをヘルス API 実データで追従させる。
  syncOverlayHealthPolling(powerState: PowerState): void {
    // 応答待ち中の再同期・dispose で旧チェーンが新規タイマーを再生起動しないよう世代で無効化する。
    const gen = ++this.overlayHealthPollGen;
    if (this.overlayHealthTimer !== null) {
      this.ctx.clock.clearTimeout(this.overlayHealthTimer);
      this.overlayHealthTimer = null;
    }
    if (powerState !== "STARTING" && powerState !== "STOPPED" && powerState !== "SLEEP_PAUSED") {
      return;
    }
    const overlayStates: readonly PowerState[] = ["STARTING", "STOPPED", "SLEEP_PAUSED"];
    const isStale = (): boolean =>
      gen !== this.overlayHealthPollGen ||
      this.ctx.isDisposed() ||
      !overlayStates.includes(this.ctx.getState().powerState);
    const schedule = (): void => {
      if (isStale()) {
        return;
      }
      this.overlayHealthTimer = this.ctx.clock.setTimeout(() => {
        this.overlayHealthTimer = null;
        if (isStale()) {
          return;
        }
        void this.ctx.fetchHealth().then(schedule);
      }, 2_000);
    };
    void this.ctx.fetchHealth();
    schedule();
  }
  noteVideoFrameArrived(): void {
    this.lastVideoFrameAtMs = this.ctx.clock.nowMs();
  }

  handlePong(message: PongFrame): void {
    const nowMs = this.ctx.clock.nowMs();
    const rawRttMs = Math.max(0, nowMs - message.clientTimestampMs);
    this.lastPongAtMs = nowMs;

    const stats = this.ctx.deps.playback.getStatsSnapshot();
    const isLiveZeroQueue =
      this.ctx.getState().streamingState.kind === "LIVE" && stats.localVideoBufferedMs <= 0;
    this.ctx.deps.metrics?.recordRttSample(rawRttMs, isLiveZeroQueue);
    this.ctx.deps.playback.recordRttSample(rawRttMs);

    this.ctx.deps.playback.updatePrimarySyncRef({
      primaryRenderedPts: message.primaryRenderedPts,
      primaryFeedbackAgeMs: message.primaryFeedbackAgeMs,
      primaryTargetBufferMs: message.primaryTargetBufferMs,
      primaryMode: message.primaryMode,
    });

    this.syncPlaybackHudMetrics({
      rttMs: rawRttMs,
      serverBufferedMs: message.serverRemainingBufferMs,
    });
    return;
  }

  clearHudTimers(): void {
    this.stopPingTicker();
    this.clearAutoDimTimer();
    this.overlayHealthPollGen += 1;
    if (this.overlayHealthTimer !== null) {
      this.ctx.clock.clearTimeout(this.overlayHealthTimer);
      this.overlayHealthTimer = null;
    }
  }
}
