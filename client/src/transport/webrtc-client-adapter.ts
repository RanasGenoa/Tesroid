import {
  assertNever,
  type ClientTransportKind,
  createInitialSignalingState,
  DataChannelReassembler,
  DC_DEFAULT_MAX_CHUNK_PAYLOAD,
  encodeDataChannelFrames,
  encodeTransportCloseFrame,
  isTerminalCloseCode,
  type SignalingEvent,
  type SignalingState,
  transitionSignalingState,
  WS_CLOSE_CODE,
  type WsCloseCode,
} from "@tesroid/shared";
import {
  type ClientClock,
  type ClientTimerHandle,
  createBrowserClock,
  type WebRtcClientChannelFactory,
  type WebRtcClientChannelLike,
  type WebRtcIcePath,
  type WsClientHandlers,
  type WsConnectionStatus,
  type WsTransportPort,
} from "./ports.js";

export interface WebRtcClientTransportOptions {
  readonly createChannel: WebRtcClientChannelFactory;
  readonly clock?: ClientClock;
  readonly maxChunkPayload?: number;
}

function detachChannelHandlers(channel: WebRtcClientChannelLike): void {
  channel.onopen = null;
  channel.onmessage = null;
  channel.onclose = null;
  channel.onerror = null;
  channel.onphasechange = null;
}

function mapSignalingToWsStatus(state: SignalingState): WsConnectionStatus {
  switch (state.kind) {
    case "IDLE":
      return "DISCONNECTED";
    case "OFFERING":
    case "ANSWERING":
    case "RECONNECTING":
      return "CONNECTING";
    case "CONNECTED":
      return "CONNECTED";
    case "CLOSED":
      return isTerminalCloseCode(state.code) ? "TERMINAL_CLOSED" : "DISCONNECTED";
    default:
      return assertNever(state);
  }
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-32, AC-33, AC-34, AC-35)
export class WebRtcClientTransport implements WsTransportPort {
  private readonly createChannel: WebRtcClientChannelFactory;
  private readonly clock: ClientClock;
  private readonly maxChunkPayload: number;
  private readonly reassembler = new DataChannelReassembler();

  private state: SignalingState = createInitialSignalingState();
  private channel: WebRtcClientChannelLike | null = null;
  private handlers: WsClientHandlers | null = null;
  private currentUrl: string | null = null;
  private reconnectTimer: ClientTimerHandle | null = null;
  private nextMessageId = 0;
  private pendingCloseInfo: { readonly code: number; readonly reason: string } | null = null;

  constructor(options: WebRtcClientTransportOptions) {
    this.createChannel = options.createChannel;
    this.clock = options.clock ?? createBrowserClock();
    this.maxChunkPayload = options.maxChunkPayload ?? DC_DEFAULT_MAX_CHUNK_PAYLOAD;
  }

  connect(url: string, handlers: WsClientHandlers): void {
    this.currentUrl = url;
    this.handlers = handlers;
    this.pendingCloseInfo = null;
    if (this.state.kind === "CLOSED") {
      this.state = createInitialSignalingState();
    }
    this.dispatch({ type: "START_OFFER" });
  }

  sendBinary(data: Uint8Array): boolean {
    if (
      this.channel === null ||
      this.state.kind !== "CONNECTED" ||
      this.channel.readyState !== "open"
    ) {
      return false;
    }
    const frames = encodeDataChannelFrames(data, this.nextMessageId, this.maxChunkPayload);
    this.nextMessageId = (this.nextMessageId + 1) & 0xffff;
    try {
      for (const frame of frames) {
        this.channel.send(frame);
      }
      return true;
    } catch {
      return false;
    }
  }

  disconnect(code: WsCloseCode = WS_CLOSE_CODE.NORMAL, reason = ""): void {
    this.dispatch({ type: "CLOSE_REQUESTED", code, reason });
  }

  getStatus(): WsConnectionStatus {
    return mapSignalingToWsStatus(this.state);
  }

  getTransportKind(): ClientTransportKind {
    return "webrtc";
  }

  async getWebRtcIcePath(): Promise<WebRtcIcePath> {
    if (
      this.state.kind !== "CONNECTED" ||
      this.channel === null ||
      typeof this.channel.getIcePath !== "function"
    ) {
      return "unknown";
    }
    return this.channel.getIcePath();
  }

  getSignalingState(): SignalingState {
    return this.state;
  }

  private dispatch(event: SignalingEvent): void {
    const { nextState, effects } = transitionSignalingState(this.state, event);
    this.state = nextState;
    for (const effect of effects) {
      switch (effect.type) {
        case "CREATE_OFFER":
        case "CREATE_ANSWER":
          this.openChannel();
          break;
        case "SEND_CLOSE_FRAME":
          this.sendCloseAndTeardown(effect.code, effect.reason);
          break;
        case "SCHEDULE_RECONNECT":
          this.scheduleReconnect(effect.delayMs);
          break;
        case "CANCEL_RECONNECT":
          this.clearReconnectTimer();
          break;
        case "NOTIFY_OPEN":
          this.handlers?.onOpen?.();
          break;
        case "NOTIFY_CLOSE":
          this.teardownChannel();
          this.handlers?.onClose?.({
            code: effect.code,
            reason: effect.reason,
            terminal: isTerminalCloseCode(effect.code),
          });
          break;
        default:
          assertNever(effect);
      }
    }
  }

  private openChannel(): void {
    this.teardownChannel();
    if (this.currentUrl === null) {
      return;
    }
    const channel = this.createChannel(this.currentUrl);
    this.channel = channel;
    this.reassembler.reset();

    channel.onopen = () => {
      if (this.channel !== channel) return;
      this.dispatch({ type: "DATA_CHANNEL_OPEN" });
    };

    channel.onphasechange = (phase) => {
      if (this.channel !== channel) return;
      this.handlers?.onPhaseChange?.(phase);
    };

    channel.onmessage = (chunk) => {
      if (this.channel !== channel) return;
      const result = this.reassembler.push(chunk);
      switch (result.kind) {
        case "incomplete":
          return;
        case "data":
          this.handlers?.onBinaryMessage(result.payload);
          return;
        case "close":
          this.pendingCloseInfo = { code: result.code, reason: result.reason };
          this.dispatch({
            type: "REMOTE_CLOSED",
            code: result.code,
            reason: result.reason,
          });
          return;
        case "invalid":
          this.dispatch({
            type: "CLOSE_REQUESTED",
            code: WS_CLOSE_CODE.POLICY_VIOLATION,
            reason: result.reason,
          });
          return;
      }
    };

    channel.onclose = () => {
      if (this.channel !== channel) return;
      const closeInfo = this.pendingCloseInfo;
      this.pendingCloseInfo = null;
      this.teardownChannel();
      if (closeInfo !== null) {
        this.dispatch({ type: "REMOTE_CLOSED", code: closeInfo.code, reason: closeInfo.reason });
        return;
      }
      if (this.state.kind !== "CLOSED") {
        this.dispatch({ type: "TRANSPORT_DROPPED" });
      }
    };

    channel.onerror = () => {
      if (this.channel !== channel) return;
      this.handlers?.onError?.();
    };

    if (channel.readyState === "open") {
      this.dispatch({ type: "DATA_CHANNEL_OPEN" });
    }
  }

  private sendCloseAndTeardown(code: number, reason: string): void {
    const channel = this.channel;
    if (channel !== null && channel.readyState === "open") {
      try {
        channel.send(encodeTransportCloseFrame(code, reason));
      } catch {
        // 切断処理中の送信エラーは無視し、直後の teardownChannel で確実に解放する。
      }
    }
    this.teardownChannel();
  }

  private teardownChannel(): void {
    const channel = this.channel;
    this.channel = null;
    this.reassembler.reset();
    if (channel !== null) {
      detachChannelHandlers(channel);
      if (channel.readyState === "open" || channel.readyState === "connecting") {
        channel.close();
      }
    }
  }

  private scheduleReconnect(delayMs: number): void {
    this.clearReconnectTimer();
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = null;
      this.dispatch({ type: "RETRY_TIMER_FIRED" });
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.clock.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
