import fastifyWebsocket from "@fastify/websocket";
import type { WsCloseCode } from "@tesroid/shared";
import type { FastifyInstance } from "fastify";
import { type RawData, WebSocket } from "ws";
import type { AppContainer } from "../../app/index.js";
import type { SessionConnectionId, SessionTransportPort } from "../../domains/session/ports.js";
import { createAuthRateLimitHook } from "../http/auth-middleware.js";
import {
  createDeviceGateApiHook,
  extractRawTrustCookie,
  extractVerifiedCarDeviceId,
} from "../http/device-gate-middleware.js";

function toUint8Array(data: RawData): Uint8Array {
  if (data instanceof Uint8Array) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  const merged = Buffer.concat(data);
  return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
}

export class WsTransportAdapter implements SessionTransportPort {
  readonly id: SessionConnectionId;
  readonly deviceId: string | null;
  readonly trustToken: string | null;
  private readonly socket: WebSocket;

  // Spec: docs/specs/03-streaming-transport.md#2.1
  constructor(
    id: SessionConnectionId,
    socket: WebSocket,
    deviceId: string | null = null,
    trustToken: string | null = null,
  ) {
    this.id = id;
    this.socket = socket;
    this.deviceId = deviceId;
    this.trustToken = trustToken;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.1
  sendBinary(data: Uint8Array): void {
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(data, { binary: true });
    }
  }

  // Spec: docs/specs/03-streaming-transport.md#2.3
  getBufferedAmount(): number {
    return this.socket.bufferedAmount;
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.2
  close(code: WsCloseCode, reason?: string): void {
    if (
      this.socket.readyState === WebSocket.OPEN ||
      this.socket.readyState === WebSocket.CONNECTING
    ) {
      this.socket.close(code, reason);
    }
  }
}

// Spec: docs/specs/03-streaming-transport.md#2.1
export function registerWebSocketGateway(app: FastifyInstance, container: AppContainer): void {
  let nextConnectionSeq = 1;
  const wsRateLimit = createAuthRateLimitHook({
    rateLimiter: container.authRateLimiter,
    trustProxy: container.env.trustProxy ?? "false",
    logger: container.logger,
    surface: "ws_upgrade",
  });
  const wsDeviceGate = createDeviceGateApiHook(container.deviceAuth);

  void app.register(fastifyWebsocket);
  void app.register(async (wsApp) => {
    wsApp.get(
      "/ws",
      { websocket: true, preHandler: [wsRateLimit, wsDeviceGate] },
      (socket, request) => {
        request.raw.socket?.setNoDelay?.(true);
        const connectionId = `ws-${nextConnectionSeq++}`;
        const deviceId = extractVerifiedCarDeviceId(request, container.deviceAuth);
        const trustToken = extractRawTrustCookie(request);
        const transport = new WsTransportAdapter(connectionId, socket, deviceId, trustToken);
        container.coordinator.handleWsOpen(transport);

        let messageChain = Promise.resolve();
        socket.on("message", (raw) => {
          const payload = toUint8Array(raw);
          messageChain = messageChain
            .then(() => container.coordinator.handleWsBinaryMessage(connectionId, payload))
            .catch((error: unknown) => {
              // 単一メッセージの例外で後続受信や close 時のセッション解放チェーンを停止させない。
              container.logger.info("ws_handler_error", {
                phase: "message",
                message: error instanceof Error ? error.message : String(error),
              });
            });
        });

        socket.on("close", (code) => {
          messageChain = messageChain
            .then(() => {
              container.coordinator.handleWsClose(connectionId, code);
            })
            .catch((error: unknown) => {
              container.logger.info("ws_handler_error", {
                phase: "close",
                closeCode: code,
                message: error instanceof Error ? error.message : String(error),
              });
            });
        });

        socket.on("error", () => {
          // Transport errors are cleaned up on the subsequent close event.
        });
      },
    );
  });
}
