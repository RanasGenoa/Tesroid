import {
  DataChannelReassembler,
  DC_DEFAULT_MAX_CHUNK_PAYLOAD,
  encodeDataChannelFrames,
  encodeTransportCloseFrame,
  type TelemetryTransportPath,
  WS_CLOSE_CODE,
  type WsCloseCode,
} from "@tesroid/shared";
import type { SessionConnectionId, SessionTransportPort } from "../../domains/session/ports.js";
import type { StructuredLogger } from "../../infra/index.js";

export type WebRtcChannelReadyState = "connecting" | "open" | "closing" | "closed";

export interface WebRtcDataChannelLike {
  readonly readyState: WebRtcChannelReadyState;
  readonly bufferedAmount: number;
  send(data: Uint8Array): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((data: Uint8Array) => void) | null;
  onclose: (() => void) | null;
  onerror: ((error: unknown) => void) | null;
}

export interface WebRtcPeerPort {
  createOffer(): Promise<string>;
  acceptOfferAndCreateAnswer(offerSdp: string): Promise<string>;
  applyAnswer(answerSdp: string): Promise<void>;
  close(): void;
}

export interface WebRtcDataChannelAdapterOptions {
  readonly maxChunkPayload?: number;
  readonly deviceId?: string | null;
  readonly trustToken?: string | null;
  readonly onLocalClose?: (code: WsCloseCode) => void;
  readonly getTransportPath?: () => TelemetryTransportPath;
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-35)
export class WebRtcDataChannelAdapter implements SessionTransportPort {
  readonly id: SessionConnectionId;
  readonly deviceId: string | null;
  readonly trustToken: string | null;
  private readonly channel: WebRtcDataChannelLike;
  private readonly maxChunkPayload: number;
  private readonly onLocalClose?: (code: WsCloseCode) => void;
  private readonly transportPathResolver?: () => TelemetryTransportPath;
  private nextMessageId = 0;
  private closeFrameSent = false;

  constructor(
    id: SessionConnectionId,
    channel: WebRtcDataChannelLike,
    options?: WebRtcDataChannelAdapterOptions,
  ) {
    this.id = id;
    this.channel = channel;
    this.deviceId = options?.deviceId ?? null;
    this.trustToken = options?.trustToken ?? null;
    this.maxChunkPayload = options?.maxChunkPayload ?? DC_DEFAULT_MAX_CHUNK_PAYLOAD;
    this.onLocalClose = options?.onLocalClose;
    this.transportPathResolver = options?.getTransportPath;
  }

  getTransportPath(): TelemetryTransportPath {
    return this.transportPathResolver?.() ?? "unknown";
  }

  sendBinary(data: Uint8Array): void {
    if (this.channel.readyState !== "open") {
      return;
    }
    const frames = encodeDataChannelFrames(data, this.nextMessageId, this.maxChunkPayload);
    this.nextMessageId = (this.nextMessageId + 1) & 0xffff;
    try {
      for (const frame of frames) {
        this.channel.send(frame);
      }
    } catch {
      // 送信途中の SCTP 切断でブロードキャストループを落とさず、後続の onclose で片付ける。
    }
  }

  getBufferedAmount(): number {
    return this.channel.bufferedAmount;
  }

  close(code: WsCloseCode, reason = ""): void {
    this.onLocalClose?.(code);
    if (!this.closeFrameSent && this.channel.readyState === "open") {
      this.closeFrameSent = true;
      try {
        this.channel.send(encodeTransportCloseFrame(code, reason));
      } catch {
        // クローズ封筒送信失敗時もチャネルクローズへ進める。
      }
    }
    if (this.channel.readyState === "open" || this.channel.readyState === "connecting") {
      this.channel.close();
    }
  }
}

export interface WebRtcCoordinatorPort {
  handleWsOpen(transport: SessionTransportPort): void;
  handleWsBinaryMessage(connectionId: SessionConnectionId, data: Uint8Array): Promise<void>;
  handleWsClose(connectionId: SessionConnectionId, closeCode: number): void;
}

export interface AttachWebRtcDataChannelOptions {
  readonly connectionId: SessionConnectionId;
  readonly channel: WebRtcDataChannelLike;
  readonly coordinator: WebRtcCoordinatorPort;
  readonly logger: StructuredLogger;
  readonly maxChunkPayload?: number;
  readonly deviceId?: string | null;
  readonly trustToken?: string | null;
  readonly getTransportPath?: () => TelemetryTransportPath;
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-32, AC-33, AC-35)
export function attachWebRtcDataChannelToCoordinator(
  options: AttachWebRtcDataChannelOptions,
): WebRtcDataChannelAdapter {
  const { connectionId, channel, coordinator, logger } = options;
  let effectiveCloseCode = 1006;
  const adapter = new WebRtcDataChannelAdapter(connectionId, channel, {
    maxChunkPayload: options.maxChunkPayload,
    deviceId: options.deviceId,
    trustToken: options.trustToken,
    getTransportPath: options.getTransportPath,
    onLocalClose: (code) => {
      effectiveCloseCode = code;
    },
  });
  const reassembler = new DataChannelReassembler();
  let messageChain = Promise.resolve();

  const notifyOpen = (): void => {
    coordinator.handleWsOpen(adapter);
  };

  channel.onopen = notifyOpen;

  channel.onmessage = (chunk) => {
    const result = reassembler.push(chunk);
    switch (result.kind) {
      case "incomplete":
        return;
      case "data": {
        const payload = result.payload;
        messageChain = messageChain
          .then(() => coordinator.handleWsBinaryMessage(connectionId, payload))
          .catch((error: unknown) => {
            logger.info("ws_handler_error", {
              phase: "message",
              message: error instanceof Error ? error.message : String(error),
            });
          });
        return;
      }
      case "close":
        effectiveCloseCode = result.code;
        if (channel.readyState === "open" || channel.readyState === "connecting") {
          channel.close();
        }
        return;
      case "invalid":
        effectiveCloseCode = WS_CLOSE_CODE.POLICY_VIOLATION;
        adapter.close(WS_CLOSE_CODE.POLICY_VIOLATION, result.reason);
        return;
    }
  };

  channel.onclose = () => {
    reassembler.reset();
    messageChain = messageChain
      .then(() => {
        coordinator.handleWsClose(connectionId, effectiveCloseCode);
      })
      .catch((error: unknown) => {
        logger.info("ws_handler_error", {
          phase: "close",
          closeCode: effectiveCloseCode,
          message: error instanceof Error ? error.message : String(error),
        });
      });
  };

  channel.onerror = () => {
    // Cleanup is serialized through the subsequent close callback.
  };

  if (channel.readyState === "open") {
    notifyOpen();
  }

  return adapter;
}
