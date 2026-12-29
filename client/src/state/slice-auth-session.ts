import {
  AUTH_SECURITY_CONSTANTS,
  type AuthPayload,
  encodeAuthFrame,
  type SetupRequestInput,
  WS_CLOSE_CODE,
} from "@tesroid/shared";
import type { ClientTimerHandle, WsCloseEventInfo } from "../transport/ports.js";
import {
  DISCONNECT_RELOAD_DELAY_MS,
  isPrimaryAuthorityRole,
  LOCAL_SURVIVAL_MIN_BUFFERED_MS,
} from "./app-state.js";
import {
  buildConnectionSessionPhase,
  mapTransportPhaseToConnectionPhase,
} from "./connection-phase.js";
import {
  clearPausedLocationHash,
  isPausedLocationHash,
  markPausedLocationHash,
  navigateToPairingPage,
  triggerLocationReload,
} from "./device-trust-pause.js";
import {
  openSettingsWithAuthCheck as openSettingsWithAuthCheckImpl,
  openSettingsWithDeviceAuth as openSettingsWithDeviceAuthImpl,
  submitPinReauth as submitPinReauthImpl,
} from "./slice-auth-reauth.js";
import { applyPrimarySessionStatus, applySessionRoleChanged } from "./slice-auth-role-frames.js";
import type {
  AuthFailedFrame,
  AuthOkFrame,
  AuthRequiredFrame,
  AuthSessionContext,
  PrimarySessionStatusFrame,
  SessionRoleChangedFrame,
} from "./store-kernel.js";

export class AuthSessionSlice {
  private pendingAuth: AuthPayload | null = null;
  // 接続試行（ソケット生成）単位で認証フレームの送信済みを追う。AUTH_REQUIRED は同一接続で複数届き得るため、応答は 1 回に限定する（仕様 01 AC-08）
  private authFrameSentOnCurrentConnection = false;
  private autoDeviceAuthInFlight = false;
  private reloadTimer: ClientTimerHandle | null = null;

  constructor(private readonly ctx: AuthSessionContext) {}

  // Spec: docs/specs/01-auth-security.md#2.2
  async bootstrap(): Promise<void> {
    this.ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTING" });
    this.ctx.dispatch({ type: "SET_CONNECTION_PHASE", phase: { kind: "bootstrapping" } });
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });

    const statusResult = await this.ctx.deps.rest.getStatus();
    if (this.ctx.isDisposed()) {
      return;
    }
    if (!statusResult.ok) {
      if (statusResult.code === "DEVICE_UNAPPROVED" && navigateToPairingPage()) {
        return;
      }
      this.ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTION_ERROR" });
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: statusResult.error });
      return;
    }

    const status = statusResult.data;
    this.ctx.dispatch({ type: "SET_SYSTEM_STATUS", status });
    this.ctx.dispatch({ type: "SET_PIN_ATTEMPTS", remainingAttempts: status.remainingAttempts });
    this.ctx.dispatch({ type: "SET_POWER_STATE", powerState: status.powerState });

    if (
      status.isLocked ||
      status.consecutiveFailures >= AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures
    ) {
      this.ctx.dispatch({ type: "SET_ROUTE", route: "LOCKED" });
      return;
    }

    if (status.legacyDataDetected === true) {
      this.ctx.dispatch({ type: "SET_ROUTE", route: "LEGACY_MIGRATION" });
      return;
    }

    if (!status.isSetupCompleted) {
      this.ctx.dispatch({ type: "SET_ROUTE", route: "SETUP" });
      void this.ctx.fetchHealth();
      return;
    }

    const stored = this.ctx.deps.sessionStorage.load();
    if (stored !== null) {
      this.ctx.deps.rest.setToken(stored.token);
      this.ctx.dispatch({ type: "SET_ROLE", role: stored.role });
      this.connectWithAuthPayload({ kind: "TOKEN", token: stored.token });
      return;
    }

    if (status.devicePinlessEligible === true && !isPausedLocationHash()) {
      this.autoDeviceAuthInFlight = true;
      this.connectWithAuthPayload({ kind: "DEVICE" });
      return;
    }

    this.ctx.dispatch({ type: "SET_ROUTE", route: "PIN" });
  }
  // Spec: docs/specs/01-auth-security.md#2.3
  async submitSetup(input: SetupRequestInput): Promise<boolean> {
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    const result = await this.ctx.deps.rest.completeSetup(input);
    if (this.ctx.isDisposed()) {
      return false;
    }
    if (!result.ok) {
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: result.error });
      return false;
    }

    this.ctx.applyAuthoritativeSettings(result.data);
    const systemStatus = this.ctx.getState().systemStatus;
    if (systemStatus !== null) {
      this.ctx.dispatch({
        type: "SET_SYSTEM_STATUS",
        status: { ...systemStatus, isSetupCompleted: true },
      });
    }
    this.ctx.dispatch({ type: "SET_ROUTE", route: "PIN" });
    return true;
  }
  // Spec: docs/specs/02-session-multidisplay.md#2.2
  async loginPrimaryPin(pin: string): Promise<void> {
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTING" });
    this.connectWithAuthPayload({ kind: "PRIMARY_PIN", pin });
  }
  // Spec: docs/specs/02-session-multidisplay.md#2.2
  async loginSecondaryPin(pin: string): Promise<void> {
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTING" });
    this.connectWithAuthPayload({ kind: "SECONDARY_PIN", pin });
  }
  // Spec: docs/specs/01-auth-security.md#2.5 (AC-26, AC-27)
  async loginPrimaryDevice(): Promise<void> {
    clearPausedLocationHash();
    this.autoDeviceAuthInFlight = false;
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTING" });
    this.connectWithAuthPayload({ kind: "DEVICE" });
  }
  // Spec: docs/specs/01-auth-security.md#2.5 (AC-32)
  async loginSecondaryDevice(): Promise<void> {
    clearPausedLocationHash();
    this.autoDeviceAuthInFlight = false;
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTING" });
    this.connectWithAuthPayload({ kind: "SECONDARY_DEVICE" });
  }
  // Spec: docs/specs/02-session-multidisplay.md#2.3
  disconnectExplicit(): void {
    markPausedLocationHash();
    this.ctx.sendControl({ type: "DISCONNECT" });
    this.pendingAuth = null;
    this.autoDeviceAuthInFlight = false;
    this.ctx.clearOperationalTimers();
    this.ctx.deps.metrics?.stop();
    this.ctx.deps.telemetry?.setEnabled(false);
    this.ctx.deps.sessionStorage.clear();
    this.ctx.deps.rest.setToken(null);
    this.ctx.dispatch({ type: "SET_AUTHENTICATED", authenticated: false });
    this.ctx.dispatch({ type: "SET_ROLE", role: null });
    this.ctx.dispatch({ type: "CLOSE_MODAL" });
    this.ctx.deps.transport.disconnect(WS_CLOSE_CODE.NORMAL, "User disconnected");
    this.ctx.dispatch({ type: "SET_WS_STATUS", wsStatus: "DISCONNECTED" });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "PIN" });

    this.clearReloadTimer();
    this.reloadTimer = this.ctx.clock.setTimeout(() => {
      this.reloadTimer = null;
      if (this.ctx.deps.onReload !== undefined) {
        this.ctx.deps.onReload();
        return;
      }
      triggerLocationReload();
    }, DISCONNECT_RELOAD_DELAY_MS);
  }
  // Spec: docs/specs/01-auth-security.md#2.1
  openSettingsWithAuthCheck(initialPin = ""): void {
    openSettingsWithAuthCheckImpl(this.ctx, initialPin);
  }
  // Spec: docs/specs/01-auth-security.md#2.5 (AC-31)
  openSettingsWithDeviceAuth(): Promise<boolean> {
    return openSettingsWithDeviceAuthImpl(this.ctx);
  }
  // Spec: docs/specs/01-auth-security.md#2.1
  submitPinReauth(pin: string): Promise<boolean> {
    return submitPinReauthImpl(this.ctx, pin);
  }
  // Spec: docs/specs/02-session-multidisplay.md#2.2
  reconnectFromSuperseded(): void {
    const stored = this.ctx.deps.sessionStorage.load();
    if (stored === null) {
      this.returnToPin();
      return;
    }
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTING" });
    this.ctx.deps.rest.setToken(stored.token);
    this.connectWithAuthPayload({ kind: "TOKEN", token: stored.token });
  }
  // Spec: docs/specs/02-session-multidisplay.md#2.2
  returnToPin(): void {
    this.pendingAuth = null;
    this.clearAuthenticatedSessionState();
    this.ctx.dispatch({ type: "SET_LAST_CLOSE_REASON", reason: null });
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "PIN" });
  }
  private clearAuthenticatedSessionState(): void {
    this.ctx.clearOperationalTimers();
    this.ctx.deps.metrics?.stop();
    this.ctx.deps.telemetry?.setEnabled(false);
    this.ctx.deps.sessionStorage.clear();
    this.ctx.deps.rest.setToken(null);
    this.ctx.deps.transport.disconnect();
    this.ctx.deps.playback.dispatchStreamingEvent({
      type: "ENTER_STANDBY",
      reason: "UNAUTHENTICATED",
    });
    this.ctx.syncPlaybackStateFromController();
    this.ctx.dispatch({ type: "SET_WS_STATUS", wsStatus: "DISCONNECTED" });
    this.ctx.dispatch({ type: "SET_CONNECTION_PHASE", phase: { kind: "idle" } });
    this.ctx.dispatch({ type: "SET_LOCAL_BUFFER_SURVIVAL", active: false });
    this.ctx.dispatch({ type: "SET_AUTHENTICATED", authenticated: false });
    this.ctx.dispatch({ type: "SET_ROLE", role: null });
  }
  private connectWithAuthPayload(payload: AuthPayload): void {
    this.pendingAuth = payload;
    this.ctx.dispatch({ type: "SET_WS_STATUS", wsStatus: "CONNECTING" });

    this.ctx.deps.transport.connect(this.ctx.wsUrl, {
      onPhaseChange: (phase) => {
        if (this.ctx.isDisposed()) return;
        this.ctx.dispatch({
          type: "SET_CONNECTION_PHASE",
          phase: mapTransportPhaseToConnectionPhase(phase, this.ctx.getState().systemStatus),
        });
        if (phase.kind === "transport_open" && phase.icePath !== "unknown") {
          this.ctx.dispatch({ type: "SET_WEBRTC_ICE_PATH", icePath: phase.icePath });
        }
      },
      onOpen: () => {
        if (this.ctx.isDisposed()) return;
        this.authFrameSentOnCurrentConnection = false;
        const transportKind = this.ctx.deps.transport.getTransportKind?.() ?? "ws";
        const { systemStatus, webrtcIcePath } = this.ctx.getState();
        this.ctx.dispatch({ type: "SET_WS_STATUS", wsStatus: "CONNECTED" });
        this.ctx.dispatch({ type: "SET_TRANSPORT_KIND", transportKind });
        this.ctx.dispatch({
          type: "SET_CONNECTION_PHASE",
          phase: buildConnectionSessionPhase(
            "authenticating",
            transportKind,
            systemStatus,
            webrtcIcePath,
          ),
        });
        this.ctx.dispatch({ type: "SET_LOCAL_BUFFER_SURVIVAL", active: false });
        if (this.ctx.deps.playback.getStreamingState().kind !== "STANDBY") {
          // 仕様 04 AC-18: 再接続で切断ギャップを跨いだ旧キュー・音声スケジュール・旧クロックを継承しない。
          this.ctx.deps.playback.dispatchStreamingEvent({ type: "TRANSPORT_RECONNECTED" });
        }
        const authPayload = this.resolveReconnectAuthPayload();
        if (
          authPayload !== null &&
          this.ctx.deps.transport.sendBinary(encodeAuthFrame(authPayload))
        ) {
          this.pendingAuth = authPayload;
          this.authFrameSentOnCurrentConnection = true;
        }
      },
      onBinaryMessage: (data) => {
        if (!this.ctx.isDisposed()) {
          this.ctx.handleWsBinaryMessage(data);
        }
      },
      onClose: (info) => {
        if (!this.ctx.isDisposed()) {
          this.handleWsClose(info);
        }
      },
      onError: () => {
        if (!this.ctx.isDisposed()) {
          this.ctx.syncPlaybackHudMetrics();
        }
      },
    });
  }
  private resolveReconnectAuthPayload(): AuthPayload | null {
    if (this.pendingAuth !== null) {
      return this.pendingAuth;
    }
    const stored = this.ctx.deps.sessionStorage.load();
    if (stored !== null) {
      return { kind: "TOKEN", token: stored.token };
    }
    return null;
  }
  private handleWsClose(info: WsCloseEventInfo): void {
    this.ctx.dispatch({
      type: "SET_WS_STATUS",
      wsStatus: info.terminal ? "TERMINAL_CLOSED" : "DISCONNECTED",
    });

    if (info.code === WS_CLOSE_CODE.POLICY_VIOLATION) {
      this.pendingAuth = null;
      this.ctx.clearOperationalTimers();
      this.ctx.deps.metrics?.stop();
      this.ctx.deps.transport.disconnect();
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: info.reason || null });
      this.ctx.dispatch({ type: "SET_ROUTE", route: "LOCKED" });
      return;
    }

    if (info.code === WS_CLOSE_CODE.DEVICE_REVOKED) {
      this.pendingAuth = null;
      this.clearAuthenticatedSessionState();
      this.ctx.dispatch({ type: "CLOSE_MODAL" });
      this.ctx.dispatch({ type: "SET_LAST_CLOSE_REASON", reason: info.reason || null });
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: info.reason || null });
      this.ctx.dispatch({ type: "SET_ROUTE", route: "PIN" });
      this.clearReloadTimer();
      this.reloadTimer = this.ctx.clock.setTimeout(() => {
        this.reloadTimer = null;
        if (this.ctx.deps.onReload !== undefined) {
          this.ctx.deps.onReload();
          return;
        }
        triggerLocationReload();
      }, DISCONNECT_RELOAD_DELAY_MS);
      return;
    }

    if (
      info.code === WS_CLOSE_CODE.SESSION_SUPERSEDED ||
      info.code === WS_CLOSE_CODE.SESSION_CONFLICT
    ) {
      this.pendingAuth = null;
      this.ctx.clearOperationalTimers();
      this.ctx.deps.metrics?.stop();
      this.ctx.dispatch({ type: "SET_LAST_CLOSE_REASON", reason: info.reason || null });
      this.ctx.dispatch({
        type: "SET_ROUTE",
        route: info.code === WS_CLOSE_CODE.SESSION_SUPERSEDED ? "SUPERSEDED_4000" : "CONFLICT_4009",
      });
      return;
    }

    this.pendingAuth = null;
    const stats = this.ctx.deps.playback.getStatsSnapshot();
    const survival = stats.localVideoBufferedMs > LOCAL_SURVIVAL_MIN_BUFFERED_MS;
    this.ctx.dispatch({ type: "SET_LOCAL_BUFFER_SURVIVAL", active: survival });
    this.ctx.syncPlaybackHudMetrics({ rttMs: null });
  }
  clearReloadTimer(): void {
    if (this.reloadTimer !== null) {
      this.ctx.clock.clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
  }

  handleAuthRequired(message: AuthRequiredFrame): void {
    if (this.authFrameSentOnCurrentConnection) {
      return;
    }
    const authPayload = this.resolveReconnectAuthPayload();
    if (authPayload !== null) {
      if (this.ctx.deps.transport.sendBinary(encodeAuthFrame(authPayload))) {
        this.pendingAuth = authPayload;
        this.authFrameSentOnCurrentConnection = true;
      }
      return;
    }
    this.ctx.dispatch({
      type: "SET_ROUTE",
      route: message.isSetupCompleted ? "PIN" : "SETUP",
    });
    return;
  }

  handleAuthOk(message: AuthOkFrame): void {
    clearPausedLocationHash();
    const prevAuthKind = this.pendingAuth?.kind;
    this.autoDeviceAuthInFlight = false;
    this.pendingAuth = { kind: "TOKEN", token: message.token };
    this.ctx.deps.sessionStorage.save({ token: message.token, role: message.role });
    this.ctx.deps.rest.setToken(message.token);
    if (prevAuthKind === "PRIMARY_PIN" && message.role === "PRIMARY") {
      void this.ctx.deps.rest.issueDeviceTrust().catch(() => undefined);
    }
    this.ctx.dispatch({ type: "SET_AUTHENTICATED", authenticated: true });
    this.ctx.dispatch({ type: "SET_ROLE", role: message.role });
    this.ctx.dispatch({ type: "SET_POWER_STATE", powerState: message.powerState });
    this.ctx.dispatch({
      type: "SET_PIN_ATTEMPTS",
      remainingAttempts: AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures,
    });
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.ctx.dispatch({ type: "SET_LAST_CLOSE_REASON", reason: null });
    this.ctx.dispatch({ type: "SET_AUDIO_UNLOCK_NEEDED", needed: false });
    const transport = this.ctx.deps.transport.getTransportKind?.() ?? "ws";
    const { systemStatus, webrtcIcePath } = this.ctx.getState();
    this.ctx.dispatch({
      type: "SET_CONNECTION_PHASE",
      phase: buildConnectionSessionPhase("connected", transport, systemStatus, webrtcIcePath),
    });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "STREAMING" });
    this.ctx.applyAuthoritativeSettings(message.settings);

    const primaryAuthority = isPrimaryAuthorityRole(message.role);
    this.ctx.deps.playback.setPrimaryAuthority(primaryAuthority);
    this.ctx.deps.playback.setAudioEnabled(primaryAuthority);
    // サーバー再起動を跨いだ未リロードタブの再認証で旧大きい epoch に閉じないよう、認証確立時はサーバー正典へ再同期する（仕様 04 AC-41）。
    this.ctx.deps.playback.rebaselineEpoch(message.streamEpoch);

    if (message.role === "SECONDARY_STANDBY") {
      this.ctx.deps.telemetry?.resetPlaybackStall?.();
      this.ctx.deps.playback.dispatchStreamingEvent({
        type: "ENTER_STANDBY",
        reason: "REAR_STANDBY",
      });
    } else if (message.powerState === "SLEEP_PAUSED") {
      this.ctx.deps.telemetry?.resetPlaybackStall?.();
      this.ctx.deps.playback.dispatchStreamingEvent({ type: "POWER_SLEEP" });
    } else {
      this.ctx.deps.playback.dispatchStreamingEvent({
        type: "SESSION_ACTIVATED",
        streamEpoch: message.streamEpoch,
      });
    }

    this.ctx.syncPlaybackStateFromController();
    this.ctx.deps.metrics?.start();
    this.ctx.startPingTicker();
    this.ctx.rearmAutoDimTimer();
    if (primaryAuthority) {
      this.ctx.deps.onPrimaryAuthorityActivated?.();
    }
    return;
  }

  handleAuthFailed(message: AuthFailedFrame): void {
    const failedKind = this.pendingAuth?.kind;
    const wasAutoDevice = this.autoDeviceAuthInFlight;
    this.autoDeviceAuthInFlight = false;
    this.pendingAuth = null;
    if (message.remainingAttempts !== null) {
      this.ctx.dispatch({ type: "SET_PIN_ATTEMPTS", remainingAttempts: message.remainingAttempts });
    }
    if (failedKind === "DEVICE" || failedKind === "SECONDARY_DEVICE") {
      const currentStatus = this.ctx.getState().systemStatus;
      if (currentStatus !== null) {
        this.ctx.dispatch({
          type: "SET_SYSTEM_STATUS",
          status: { ...currentStatus, devicePinlessEligible: false },
        });
      }
    }
    const silentFallback =
      wasAutoDevice && failedKind === "DEVICE" && message.reason === "DEVICE_NOT_TRUSTED";
    this.ctx.dispatch({
      type: "SET_ERROR_BANNER",
      message: silentFallback ? null : message.reason,
    });
    if (failedKind === "TOKEN") {
      this.clearAuthenticatedSessionState();
      this.ctx.closeModal();
    }
    // LOCKED 遷移は PIN 試行回数に紐づく失敗（数値で 0 以下）のみ。null は残回数を保持したまま PIN 画面へ復帰する（仕様 02 AC-12）。
    if (message.remainingAttempts !== null && message.remainingAttempts <= 0) {
      this.ctx.clearOperationalTimers();
      this.ctx.deps.transport.disconnect();
      this.ctx.dispatch({ type: "SET_ROUTE", route: "LOCKED" });
      return;
    }
    this.ctx.dispatch({ type: "SET_ROUTE", route: "PIN" });
    return;
  }

  handleSessionRoleChanged(message: SessionRoleChangedFrame): void {
    applySessionRoleChanged(this.ctx, message);
  }

  handlePrimarySessionStatus(message: PrimarySessionStatusFrame): void {
    applyPrimarySessionStatus(this.ctx, message);
  }
}
