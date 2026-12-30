import {
  assertNever,
  type ClientTransportKind,
  isTerminalCloseCode,
  WS_CLOSE_CODE,
  type WsCloseCode,
} from "@tesroid/shared";
import {
  type ClientClock,
  type ClientTimerHandle,
  createBrowserClock,
  type WebSocketFactory,
  type WebSocketLike,
  WS_READY_STATE,
  type WsClientHandlers,
  type WsConnectionStatus,
  type WsTransportPort,
} from "./ports.js";
import {
  initialWsClientLifecycleState,
  selectWsConnectionStatus,
  transitionWsClientState,
  type WsClientLifecycleEvent,
  type WsClientLifecycleState,
} from "./ws-client-state.js";

export interface ReconnectingWsClientOptions {
  readonly clock?: ClientClock;
  readonly createSocket?: WebSocketFactory;
}

function defaultCreateSocket(url: string): WebSocketLike {
  if (typeof globalThis.WebSocket !== "function") {
    throw new Error("WebSocket is not available in this environment");
  }
  return new globalThis.WebSocket(url) as unknown as WebSocketLike;
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function detachSocketHandlers(ws: WebSocketLike): void {
  ws.onopen = null;
  ws.onmessage = null;
  ws.onclose = null;
  ws.onerror = null;
}

export class ReconnectingWsClient implements WsTransportPort {
  private readonly clock: ClientClock;
  private readonly createSocket: WebSocketFactory;

  private lifecycle: WsClientLifecycleState = initialWsClientLifecycleState();
  private socket: WebSocketLike | null = null;
  private handlers: WsClientHandlers | null = null;
  private reconnectTimer: ClientTimerHandle | null = null;

  // Spec: docs/specs/03-streaming-transport.md#2.1
  constructor(options?: ReconnectingWsClientOptions) {
    this.clock = options?.clock ?? createBrowserClock();
    this.createSocket = options?.createSocket ?? defaultCreateSocket;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.1
  connect(url: string, handlers: WsClientHandlers): void {
    this.handlers = handlers;
    this.dispatch({ type: "CONNECT", url }, WS_CLOSE_CODE.NORMAL, "Reconnecting");
  }

  // Spec: docs/specs/03-streaming-transport.md#2.1
  sendBinary(data: Uint8Array): boolean {
    if (
      this.socket === null ||
      this.lifecycle.kind !== "CONNECTED" ||
      this.socket.readyState !== WS_READY_STATE.OPEN
    ) {
      return false;
    }
    try {
      this.socket.send(data);
      return true;
    } catch {
      return false;
    }
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.3
  disconnect(code?: WsCloseCode, reason?: string): void {
    this.dispatch({ type: "MANUAL_DISCONNECT" }, code ?? WS_CLOSE_CODE.NORMAL, reason);
  }

  // Spec: docs/specs/02-session-multidisplay.md#3
  getStatus(): WsConnectionStatus {
    return selectWsConnectionStatus(this.lifecycle);
  }

  getTransportKind(): ClientTransportKind {
    return "ws";
  }

  private dispatch(
    event: WsClientLifecycleEvent,
    teardownCode: WsCloseCode = WS_CLOSE_CODE.NORMAL,
    teardownReason?: string,
  ): void {
    const { state, effects } = transitionWsClientState(this.lifecycle, event);
    this.lifecycle = state;
    for (const effect of effects) {
      switch (effect.type) {
        case "CLEAR_RECONNECT_TIMER":
          this.clearReconnectTimer();
          break;
        case "TEARDOWN_SOCKET":
          this.teardownCurrentSocket(teardownCode, teardownReason);
          break;
        case "OPEN_SOCKET":
          this.openSocket(effect.url);
          break;
        case "SCHEDULE_RECONNECT":
          this.scheduleReconnect(effect.delayMs);
          break;
        default:
          assertNever(effect);
      }
    }
  }

  private openSocket(url: string): void {
    if (this.handlers === null || this.lifecycle.kind !== "CONNECTING") {
      return;
    }

    const ws = this.createSocket(url);
    ws.binaryType = "arraybuffer";
    this.socket = ws;
    this.handlers.onPhaseChange?.({ kind: "ws_connecting" });

    ws.onopen = () => {
      if (this.socket !== ws || this.lifecycle.kind === "MANUAL_DISCONNECTED") {
        return;
      }
      this.dispatch({ type: "SOCKET_OPENED" });
      this.handlers?.onPhaseChange?.({
        kind: "transport_open",
        transport: "ws",
        icePath: "unknown",
      });
      this.handlers?.onOpen?.();
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws || this.lifecycle.kind === "MANUAL_DISCONNECTED") {
        return;
      }
      const bytes = toUint8Array(event.data);
      if (bytes !== null) {
        this.handlers?.onBinaryMessage(bytes);
      }
    };

    ws.onerror = () => {
      if (this.socket !== ws || this.lifecycle.kind === "MANUAL_DISCONNECTED") {
        return;
      }
      this.handlers?.onError?.();
    };

    ws.onclose = (event) => {
      if (this.socket !== ws) {
        return;
      }
      detachSocketHandlers(ws);
      this.socket = null;
      if (this.lifecycle.kind === "MANUAL_DISCONNECTED") {
        return;
      }

      const code = typeof event.code === "number" ? event.code : 1006;
      const reason = typeof event.reason === "string" ? event.reason : "";
      const terminal = isTerminalCloseCode(code);

      this.dispatch({ type: "SOCKET_CLOSED", code, reason });
      this.handlers?.onClose?.({ code, reason, terminal });
    };
  }

  private scheduleReconnect(delayMs: number): void {
    this.clearReconnectTimer();
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = null;
      this.dispatch({ type: "RECONNECT_TIMER_FIRED" });
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.clock.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private teardownCurrentSocket(code: WsCloseCode, reason?: string): void {
    const prev = this.socket;
    if (prev === null) {
      return;
    }
    this.socket = null;
    detachSocketHandlers(prev);
    if (prev.readyState === WS_READY_STATE.CONNECTING || prev.readyState === WS_READY_STATE.OPEN) {
      prev.close(code, reason);
    }
  }
}
