import {
  CHANNEL_ID,
  type ClientControlMessage,
  DEFAULT_FAVORITES,
  decodeMediaFrame,
  decodeServerControlFrame,
  encodeClientControlFrame,
  encodeResizeFrame,
  encodeTouchFrame,
  isAllowedNavigationUrl,
  type ResizeFrame,
  resolveHomeUrl,
  type SpecialKey,
  type TouchFrame,
} from "@tesroid/shared";
import { isPrimaryAuthorityRole } from "./app-state.js";
import type { WsFramesContext } from "./store-kernel.js";

export class WsFramesSlice {
  constructor(private readonly ctx: WsFramesContext) {}

  handleWsBinaryMessage(data: Uint8Array): void {
    if (data.byteLength === 0) {
      return;
    }
    const channel = data[0];
    if (channel === CHANNEL_ID.VIDEO || channel === CHANNEL_ID.AUDIO) {
      let frame: ReturnType<typeof decodeMediaFrame>;
      try {
        frame = decodeMediaFrame(data);
      } catch {
        return;
      }
      if (channel === CHANNEL_ID.VIDEO) {
        this.ctx.noteVideoFrameArrived();
        this.ctx.deps.metrics?.recordVideoPacket(data.byteLength);
      } else {
        this.ctx.deps.metrics?.recordAudioPacket();
      }
      this.ctx.deps.playback.handleMediaFrame(frame);
      return;
    }

    if (channel !== CHANNEL_ID.CONTROL_RESPONSE) {
      return;
    }

    let message: ReturnType<typeof decodeServerControlFrame>;
    try {
      message = decodeServerControlFrame(data);
    } catch {
      return;
    }

    switch (message.type) {
      case "AUTH_REQUIRED":
        this.ctx.handleAuthRequired(message);
        return;
      case "AUTH_OK":
        this.ctx.handleAuthOk(message);
        return;
      case "AUTH_FAILED":
        this.ctx.handleAuthFailed(message);
        return;
      case "SESSION_CONFLICT":
        this.ctx.dispatch({ type: "SET_LAST_CLOSE_REASON", reason: message.reason });
        this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: message.reason });
        return;
      case "SESSION_ROLE_CHANGED":
        this.ctx.handleSessionRoleChanged(message);
        return;
      case "PRIMARY_SESSION_STATUS":
        this.ctx.handlePrimarySessionStatus(message);
        return;
      case "PONG":
        this.ctx.handlePong(message);
        return;
      case "STREAM_STATE": {
        if (this.ctx.getState().role === "SECONDARY_STANDBY" && message.state.kind !== "STANDBY") {
          return;
        }
        this.ctx.dispatch({ type: "SET_STREAMING_STATE", streamingState: message.state });
        if (message.state.kind === "STANDBY") {
          this.ctx.deps.telemetry?.resetPlaybackStall?.();
          this.ctx.deps.playback.dispatchStreamingEvent({
            type: "ENTER_STANDBY",
            reason: message.state.reason,
          });
        } else if (message.state.kind === "BUFFER_HOLD") {
          this.ctx.deps.playback.dispatchStreamingEvent({
            type: "HOLD_THRESHOLD_REACHED",
            atMs: message.state.holdSinceMs,
          });
        } else if (message.state.kind === "CATCHUP") {
          this.ctx.deps.playback.dispatchStreamingEvent({
            type: "SESSION_ACTIVATED",
            streamEpoch: message.state.streamEpoch,
            resumeCatchup: {
              targetBufferMs: message.state.targetBufferMs,
              resumePtsUs: message.state.resumePtsUs,
            },
          });
        } else if (message.state.kind === "LIVE") {
          this.ctx.deps.playback.dispatchStreamingEvent({
            type: "SESSION_ACTIVATED",
            streamEpoch: message.state.streamEpoch,
          });
        }
        this.ctx.syncPlaybackHudMetrics();
        return;
      }
      case "BUFFER_HOLD": {
        if (this.ctx.getState().role === "SECONDARY_STANDBY") {
          return;
        }
        this.ctx.dispatch({
          type: "SET_POWER_STATE",
          powerState: message.active ? "BUFFER_HOLD" : "ACTIVE",
        });
        if (message.active) {
          this.ctx.deps.playback.dispatchStreamingEvent({
            type: "HOLD_THRESHOLD_REACHED",
            atMs: this.ctx.clock.nowMs(),
          });
        } else {
          this.ctx.deps.playback.dispatchStreamingEvent({
            type: "HOLD_DRAINED",
            newStreamEpoch: message.streamEpoch,
          });
        }
        this.ctx.syncPlaybackStateFromController();
        return;
      }
      case "BROWSER_STATUS": {
        if (this.ctx.getState().role === "SECONDARY_STANDBY") {
          // Spec 02 §4.2: Standby overlay must never be overwritten by power notifications.
          return;
        }
        this.ctx.dispatch({ type: "SET_POWER_STATE", powerState: message.powerState });
        if (message.powerState === "SLEEP_PAUSED") {
          this.ctx.deps.telemetry?.resetPlaybackStall?.();
          this.ctx.deps.playback.dispatchStreamingEvent({ type: "POWER_SLEEP" });
        } else if (
          message.powerState === "ACTIVE" &&
          this.ctx.deps.playback.getStreamingState().kind === "STANDBY"
        ) {
          this.ctx.deps.playback.dispatchStreamingEvent({
            type: "SESSION_ACTIVATED",
            streamEpoch: message.streamEpoch,
          });
        }
        this.ctx.syncPlaybackStateFromController();
        return;
      }
      case "PAGE_INFO":
        this.ctx.dispatch({ type: "UPDATE_PAGE_INFO", url: message.url, title: message.title });
        return;
      case "SETTINGS_UPDATED":
        this.ctx.applyAuthoritativeSettings(message.settings);
        return;
      case "ERROR":
        this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: message.message });
        return;
    }
  }
  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  sendTouchFrame(frame: TouchFrame): void {
    if (this.ctx.getState().role === "SECONDARY_STANDBY") {
      return;
    }
    this.ctx.deps.transport.sendBinary(encodeTouchFrame(frame));
  }
  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  notifyUserInteraction(atMs: number): void {
    if (this.ctx.getState().role === "SECONDARY_STANDBY") {
      return;
    }
    const streamEpoch = this.ctx.deps.playback.getStreamingState().streamEpoch;
    this.ctx.deps.playback.dispatchStreamingEvent({
      type: "USER_INTERACTION",
      atMs,
      newStreamEpoch: streamEpoch,
    });
    this.ctx.syncPlaybackStateFromController();
    this.ctx.recordHudActivity();
  }
  // Spec: docs/specs/03-streaming-transport.md#2.1
  sendResizeFrame(frame: ResizeFrame): void {
    if (!isPrimaryAuthorityRole(this.ctx.getState().role)) {
      return;
    }
    this.ctx.deps.transport.sendBinary(encodeResizeFrame(frame));
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  navigateToUrl(url: string): void {
    if (this.ctx.getState().role === "SECONDARY_STANDBY") {
      return;
    }
    const trimmed = url.trim();
    const allowFileUrl = this.ctx.getState().systemStatus?.allowFileUrl === true;
    if (!isAllowedNavigationUrl(trimmed, { allowFileUrl })) {
      this.ctx.dispatch({
        type: "SET_ERROR_BANNER",
        message: allowFileUrl
          ? "有効な http(s):// または file:/// URL を入力してください"
          : "有効な http(s):// URL を入力してください",
      });
      return;
    }
    this.ctx.recordHudActivity();
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.sendControl({ type: "NAVIGATE", url: trimmed });
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  navigateBack(): void {
    if (this.ctx.getState().role === "SECONDARY_STANDBY") {
      return;
    }
    this.ctx.recordHudActivity();
    this.sendControl({ type: "HISTORY_BACK" });
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  navigateHome(): void {
    if (this.ctx.getState().role === "SECONDARY_STANDBY") {
      return;
    }
    this.ctx.recordHudActivity();
    const allowFileUrl = this.ctx.getState().systemStatus?.allowFileUrl === true;
    const homeUrl = resolveHomeUrl(this.ctx.getState().settings?.favorites ?? DEFAULT_FAVORITES, {
      allowFileUrl,
    });
    this.sendControl({ type: "NAVIGATE", url: homeUrl });
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  sendInputText(text: string): void {
    if (this.ctx.getState().role === "SECONDARY_STANDBY" || text.length === 0) {
      return;
    }
    this.ctx.recordHudActivity();
    this.sendControl({ type: "INPUT_TEXT", text });
  }
  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  sendInputKey(key: SpecialKey): void {
    if (this.ctx.getState().role === "SECONDARY_STANDBY") {
      return;
    }
    this.ctx.recordHudActivity();
    this.sendControl({ type: "INPUT_KEY", key });
  }
  sendControl(message: ClientControlMessage): boolean {
    if (this.ctx.getState().wsStatus !== "CONNECTED") {
      return false;
    }
    return this.ctx.deps.transport.sendBinary(encodeClientControlFrame(message));
  }
}
