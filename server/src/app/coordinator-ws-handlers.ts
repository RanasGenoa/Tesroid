// WS トランスポート配線と認証・制御コマンドハンドラ（app 配線層）。
// docs/domain/streaming.md §7 裁定 3 に従い `preserveBufferHold` / `PrimaryConnectMode` 判定は本モジュールに残留する。
// 遷移条件は評価せず、`isInputAllowed` 等のセレクタ照会とドメイン Port へのコマンド転送のみを行う。
import {
  type AlignedDimensions,
  CHANNEL_ID,
  decodeAuthFrame,
  decodeClientControlFrame,
  decodeMetricsFrame,
  decodeResizeFrame,
  decodeTouchFrame,
  encodeServerControlFrame,
  isInputAllowed,
  TELEMETRY_LIMITS,
  type TelemetryEventInput,
  toPublicSettings,
  WS_CLOSE_CODE,
} from "@tesroid/shared";
import type { BrowserControlPort } from "../domains/browser/ports.js";
import type { TelemetryServicePort } from "../domains/observability/ports.js";
import type { PowerControllerPort, PrimaryConnectMode } from "../domains/power/ports.js";
import type {
  ClientSessionRecord,
  SessionAuthOutcome,
  SessionConnectionId,
  SessionServicePort,
  SessionTransportPort,
} from "../domains/session/ports.js";
import type { SettingsRepository } from "../domains/settings/ports.js";
import type { StreamingControlPort } from "../domains/streaming/ports.js";
import type { Clock, StructuredLogger } from "../infra/index.js";

export interface WsHandlersDeps {
  readonly clock: Clock;
  readonly settings: SettingsRepository;
  readonly session: SessionServicePort;
  readonly browser: BrowserControlPort;
  readonly streaming: StreamingControlPort;
  readonly power: PowerControllerPort;
  readonly telemetry: TelemetryServicePort;
  readonly logger: StructuredLogger;
  /** RESIZE フレームの寸法保持・デバウンス（ResizeController へ委譲、裁定 4）。 */
  recordViewport(width: number, height: number, dprX100: number): void;
  alignViewport(width: number, height: number, dprX100: number, maxSize: number): AlignedDimensions;
  scheduleResize(aligned: AlignedDimensions): void;
  /** stream reset saga（AppSagas へ委譲、裁定 1）。 */
  resetDualEncoderPipeline(): Promise<number>;
  /** metrics 窓への記録（所有は observability。facade が `MetricsServicePort.recordSample` で結線）。 */
  recordMetricsSample(sample: ReturnType<typeof decodeMetricsFrame>): void;
  /** encoder の現在 epoch 読み取り（facade が結線、ドメイン跨ぎの直接参照を防ぐ）。 */
  getCurrentEpoch(): number;
  reemitCachedAudioConfig(): void;
}

export class WsHandlers {
  private readonly pendingTransports = new Map<SessionConnectionId, SessionTransportPort>();
  // 認証は await を伴うため、セッション登録完了前の同一接続 2 枚目フレームも遮断する（仕様 01 AC-11 の直列性保証）。
  private readonly authInFlight = new Set<SessionConnectionId>();

  constructor(private readonly deps: WsHandlersDeps) {}

  // Spec: docs/specs/03-streaming-transport.md#2.1
  handleOpen(transport: SessionTransportPort): void {
    this.pendingTransports.set(transport.id, transport);
    transport.sendBinary(
      encodeServerControlFrame({
        type: "AUTH_REQUIRED",
        isSetupCompleted: this.deps.settings.getCurrent().isSetupCompleted,
      }),
    );
  }

  // Spec: docs/specs/03-streaming-transport.md#2.1
  async handleBinaryMessage(connectionId: SessionConnectionId, payload: Uint8Array): Promise<void> {
    if (payload.byteLength === 0) {
      return;
    }
    const channel = payload[0];

    if (channel === CHANNEL_ID.AUTH) {
      await this.handleAuthMessage(connectionId, payload);
      return;
    }

    const session = this.deps.session.getSession(connectionId);
    if (session === null) {
      const pending = this.pendingTransports.get(connectionId);
      if (pending !== undefined) {
        pending.sendBinary(
          encodeServerControlFrame({
            type: "AUTH_REQUIRED",
            isSetupCompleted: this.deps.settings.getCurrent().isSetupCompleted,
          }),
        );
      }
      return;
    }

    const isPrimaryAuthority = session.role === "PRIMARY" || session.role === "ACTING_PRIMARY";
    const isStandby = session.role === "SECONDARY_STANDBY";

    switch (channel) {
      case CHANNEL_ID.RESIZE: {
        if (!isPrimaryAuthority) {
          return;
        }
        try {
          const frame = decodeResizeFrame(payload);
          this.deps.recordViewport(frame.width, frame.height, frame.dprX100);
          const aligned = this.deps.alignViewport(
            frame.width,
            frame.height,
            frame.dprX100,
            this.deps.settings.getCurrent().stream.maxSize,
          );
          this.deps.scheduleResize(aligned);
        } catch {
          // Ignore malformed resize frames.
        }
        return;
      }
      case CHANNEL_ID.TOUCH: {
        if (isStandby) {
          return;
        }
        let frame: ReturnType<typeof decodeTouchFrame>;
        try {
          frame = decodeTouchFrame(payload);
        } catch {
          return;
        }
        await this.runInteractiveAction(() => this.deps.browser.injectTouch(frame));
        return;
      }
      case CHANNEL_ID.CONTROL_COMMAND: {
        await this.handleAuthenticatedControlMessage(
          session,
          payload,
          isPrimaryAuthority,
          isStandby,
        );
        return;
      }
      case CHANNEL_ID.METRICS: {
        try {
          const sample = decodeMetricsFrame(payload);
          this.deps.recordMetricsSample(sample);
        } catch {
          // Ignore malformed metrics frames.
        }
        return;
      }
      case CHANNEL_ID.TELEMETRY: {
        if (!this.deps.settings.getCurrent().stream.telemetryEnabled) {
          return;
        }
        if (payload.byteLength > TELEMETRY_LIMITS.maxPayloadBytes) {
          return;
        }
        await this.handleTelemetryPayload(payload.subarray(1));
        return;
      }
      default:
        return;
    }
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.3
  handleClose(connectionId: SessionConnectionId, closeCode: number): void {
    this.pendingTransports.delete(connectionId);
    this.authInFlight.delete(connectionId);
    const closingSession = this.deps.session.getSession(connectionId);
    // Spec: docs/specs/08-observability.md#2.3 — 未認証ソケットの切断も区別して記録する（P5-B 切り分け）。
    this.deps.logger.info("ws_close", { closeCode, authenticated: closingSession !== null });
    if (closingSession === null) {
      return;
    }
    const outcome = this.deps.session.handleDisconnect(connectionId, closeCode);
    this.deps.streaming.handleSocketRemoved(connectionId);
    if (outcome.allPrimariesAbsent) {
      this.deps.power.onPrimaryDisconnected();
    }
  }

  clearPendingTransports(): void {
    this.pendingTransports.clear();
    this.authInFlight.clear();
  }

  private async handleTelemetryPayload(payload: Uint8Array): Promise<void> {
    if (payload.byteLength === 0) {
      return;
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
      const parsed: unknown = JSON.parse(text);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed) ||
        !("events" in parsed) ||
        !Array.isArray((parsed as { readonly events?: unknown }).events)
      ) {
        return;
      }
      const events = (parsed as { readonly events: readonly TelemetryEventInput[] }).events;
      await this.deps.telemetry.appendBatch(events);
    } catch {
      // Ignore malformed telemetry frames.
    }
  }

  private async runInteractiveAction(action: () => Promise<void>): Promise<void> {
    if (!isInputAllowed(this.deps.streaming.getState())) {
      return;
    }
    try {
      await this.deps.streaming.handleUserInteraction(this.deps.clock.nowMs());
      await action();
    } catch {
      // Ignore transient browser input or navigation errors.
    }
  }

  private async handleAuthMessage(
    connectionId: SessionConnectionId,
    payload: Uint8Array,
  ): Promise<void> {
    // セッション確立済みの接続へ届く 2 枚目以降の認証フレームは無視する（仕様 01 AC-11）
    if (this.deps.session.getSession(connectionId) !== null) {
      return;
    }
    // 認証処理中の同一接続フレームは、登録完了前でも同一ガードで遮断する（仕様 01 AC-11）。
    if (this.authInFlight.has(connectionId)) {
      return;
    }

    const transport = this.pendingTransports.get(connectionId);
    if (transport === undefined) {
      return;
    }

    let authPayload: ReturnType<typeof decodeAuthFrame>;
    try {
      authPayload = decodeAuthFrame(payload);
    } catch {
      return;
    }

    this.authInFlight.add(connectionId);
    try {
      const powerState = this.deps.power.getStatus().state;
      const pipelineRunning =
        powerState === "ACTIVE" || powerState === "BUFFER_HOLD" || powerState === "STARTING";

      let outcome: SessionAuthOutcome;
      switch (authPayload.kind) {
        case "PRIMARY_PIN":
          outcome = await this.deps.session.authenticatePrimaryPin(transport, authPayload.pin);
          break;
        case "SECONDARY_PIN":
          outcome = await this.deps.session.authenticateSecondaryPin(transport, authPayload.pin);
          break;
        case "TOKEN":
          outcome = await this.deps.session.authenticateToken(
            transport,
            authPayload.token,
            pipelineRunning,
          );
      }

      if (!outcome.ok) {
        // Spec: docs/specs/08-observability.md#2.3 — 生 PIN・トークンは fields に含めない（kind と reason のみ）。
        this.deps.logger.info("ws_auth_lifecycle", {
          kind: authPayload.kind,
          ok: false,
          reason: outcome.reason ?? null,
          closeCode: outcome.closeCode ?? null,
        });
        if (outcome.closeCode !== WS_CLOSE_CODE.SESSION_CONFLICT) {
          transport.sendBinary(
            encodeServerControlFrame({
              type: "AUTH_FAILED",
              reason: outcome.reason,
              remainingAttempts: outcome.remainingAttempts ?? null,
            }),
          );
        }
        return;
      }

      this.pendingTransports.delete(connectionId);

      if (outcome.requiresDualEncoderReset) {
        const newEpoch = await this.deps.resetDualEncoderPipeline();
        this.deps.streaming.handleStreamReset(newEpoch);
        this.deps.reemitCachedAudioConfig();
        if (outcome.demotedActingPrimaryId !== undefined) {
          const demoted = this.deps.session.getSession(outcome.demotedActingPrimaryId);
          demoted?.transport.sendBinary(
            encodeServerControlFrame({
              type: "SESSION_ROLE_CHANGED",
              role: "SECONDARY_STREAMING",
              streamEpoch: newEpoch,
            }),
          );
        }
      }

      const isPrimaryAuthorityRole =
        outcome.session.role === "PRIMARY" || outcome.session.role === "ACTING_PRIMARY";
      // 裁定 3: preserveBufferHold / PrimaryConnectMode 判定は transport 配線と密着するため app に残留。
      const preserveBufferHold =
        (authPayload.kind === "TOKEN" || outcome.sessionContinued === true) &&
        isPrimaryAuthorityRole &&
        !outcome.requiresDualEncoderReset &&
        outcome.displacedSessionId === undefined;
      const connectMode: PrimaryConnectMode = preserveBufferHold ? "RECONNECT" : "NEW_SESSION";
      this.deps.logger.info("ws_auth_lifecycle", {
        kind: authPayload.kind,
        ok: true,
        role: outcome.session.role,
        connectMode,
      });

      if (isPrimaryAuthorityRole) {
        await this.deps.power.onPrimaryConnected(connectMode);
      }

      const activeEpoch = this.deps.getCurrentEpoch();
      const currentPowerState = this.deps.power.getStatus().state;
      outcome.session.transport.sendBinary(
        encodeServerControlFrame({
          type: "AUTH_OK",
          role: outcome.session.role,
          streamEpoch: activeEpoch,
          token: outcome.session.token,
          settings: toPublicSettings(this.deps.settings.getCurrent()),
          powerState: currentPowerState,
        }),
      );

      // 既に開いているページの URL/タイトルを認証直後に同期し、YouTube 検索ボタンやお気に入り追加へ即時反映する。
      const currentPage = this.deps.browser.getCurrentPageInfo();
      if (currentPage.url !== null) {
        outcome.session.transport.sendBinary(
          encodeServerControlFrame({
            type: "PAGE_INFO",
            url: currentPage.url,
            title: currentPage.title ?? "",
          }),
        );
      }

      if (outcome.session.role !== "SECONDARY_STANDBY") {
        const lastAckPtsUs = preserveBufferHold
          ? this.deps.session.getPrimaryConfirmedPtsUs(activeEpoch)
          : null;
        this.deps.streaming.handleSessionActivated(outcome.session.id, activeEpoch, lastAckPtsUs);
        if (isPrimaryAuthorityRole) {
          this.deps.reemitCachedAudioConfig();
        }
      }
    } finally {
      this.authInFlight.delete(connectionId);
    }
  }

  private async handleAuthenticatedControlMessage(
    session: ClientSessionRecord,
    payload: Uint8Array,
    isPrimaryAuthority: boolean,
    isStandby: boolean,
  ): Promise<void> {
    let command: ReturnType<typeof decodeClientControlFrame>;
    try {
      command = decodeClientControlFrame(payload);
    } catch {
      return;
    }

    switch (command.type) {
      case "PING": {
        session.transport.sendBinary(
          this.deps.streaming.buildPongPayload(command.clientTimestampMs),
        );
        return;
      }
      case "DISCONNECT": {
        this.handleClose(session.id, WS_CLOSE_CODE.NORMAL);
        session.transport.close(WS_CLOSE_CODE.NORMAL, "Client requested disconnect");
        return;
      }
      default:
        break;
    }

    if (isStandby) {
      return;
    }

    switch (command.type) {
      case "PLAYBACK_FEEDBACK": {
        if (!isPrimaryAuthority) {
          return;
        }
        this.deps.streaming.handlePrimaryFeedback(
          session.id,
          command.streamEpoch,
          command.renderedPtsUs,
          command.videoBufferedMs,
          command.audioBufferedMs,
        );
        return;
      }
      case "PAUSE_BROWSER": {
        if (!isPrimaryAuthority) {
          return;
        }
        await this.deps.power.sleep();
        return;
      }
      case "RESUME_BROWSER": {
        if (!isPrimaryAuthority) {
          return;
        }
        await this.deps.power.resume();
        return;
      }
      case "RESTART_BROWSER": {
        if (!isPrimaryAuthority) {
          return;
        }
        await this.deps.power.restartBrowser();
        return;
      }
      case "NAVIGATE":
        await this.runInteractiveAction(() => this.deps.browser.navigate(command.url));
        return;
      case "HISTORY_BACK":
        await this.runInteractiveAction(() => this.deps.browser.goBack());
        return;
      case "HISTORY_FORWARD":
        await this.runInteractiveAction(() => this.deps.browser.goForward());
        return;
      case "RELOAD":
        await this.runInteractiveAction(() => this.deps.browser.reload());
        return;
      case "TOGGLE_FULLSCREEN":
        await this.runInteractiveAction(() => this.deps.browser.toggleFullscreen());
        return;
      case "SET_ZOOM": {
        try {
          await this.deps.browser.setDisplayScale(command.scale);
        } catch {
          // Ignore transient zoom errors.
        }
        return;
      }
      case "INPUT_TEXT":
        await this.runInteractiveAction(() => this.deps.browser.injectText(command.text));
        return;
      case "INPUT_KEY":
        await this.runInteractiveAction(() => this.deps.browser.injectKey(command.key));
        return;
    }
  }
}
