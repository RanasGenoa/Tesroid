import { textDecoder, textEncoder } from "../protocol/codec-guards.js";
import type { WsCloseCode } from "../protocol/index.js";

export const DC_FRAME_MAGIC = 0xdc;
export const DC_FRAME_FLAG_DATA = 0x01;
export const DC_FRAME_FLAG_CLOSE = 0x02;
export const DC_HEADER_BYTES = 8;
export const DC_DEFAULT_MAX_CHUNK_PAYLOAD = 16_384;
export const DC_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
export const DC_MAX_INFLIGHT_MESSAGES = 8;
export const DC_MAX_CHUNKS_PER_MESSAGE = 0xffff;

export type DataChannelReassemblyResult =
  | { readonly kind: "incomplete" }
  | { readonly kind: "data"; readonly payload: Uint8Array }
  | { readonly kind: "close"; readonly code: number; readonly reason: string }
  | { readonly kind: "invalid"; readonly reason: string };

interface InflightMessage {
  readonly totalChunks: number;
  readonly chunks: Map<number, Uint8Array>;
  receivedBytes: number;
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-32)
export function encodeDataChannelFrames(
  payload: Uint8Array,
  messageId: number,
  maxChunkPayload = DC_DEFAULT_MAX_CHUNK_PAYLOAD,
): Uint8Array[] {
  if (payload.byteLength === 0) {
    throw new RangeError("DataChannel payload must not be empty");
  }
  if (payload.byteLength > DC_MAX_MESSAGE_BYTES) {
    throw new RangeError(`DataChannel payload exceeds ${DC_MAX_MESSAGE_BYTES} bytes`);
  }
  if (!Number.isInteger(maxChunkPayload) || maxChunkPayload <= 0) {
    throw new RangeError("maxChunkPayload must be a positive integer");
  }
  const totalChunks = Math.ceil(payload.byteLength / maxChunkPayload);
  if (totalChunks > DC_MAX_CHUNKS_PER_MESSAGE) {
    throw new RangeError(`DataChannel chunk count exceeds ${DC_MAX_CHUNKS_PER_MESSAGE}`);
  }

  const normalizedMessageId = messageId & 0xffff;
  const frames: Uint8Array[] = [];
  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
    const start = chunkIndex * maxChunkPayload;
    const end = Math.min(payload.byteLength, start + maxChunkPayload);
    const sliceLen = end - start;
    const frame = new Uint8Array(DC_HEADER_BYTES + sliceLen);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    view.setUint8(0, DC_FRAME_MAGIC);
    view.setUint8(1, DC_FRAME_FLAG_DATA);
    view.setUint16(2, normalizedMessageId, false);
    view.setUint16(4, chunkIndex, false);
    view.setUint16(6, totalChunks, false);
    frame.set(payload.subarray(start, end), DC_HEADER_BYTES);
    frames.push(frame);
  }
  return frames;
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-33)
export function encodeTransportCloseFrame(code: WsCloseCode | number, reason = ""): Uint8Array {
  const reasonBytes = textEncoder.encode(reason);
  const frameLen = DC_HEADER_BYTES + 2 + reasonBytes.byteLength;
  if (frameLen > DC_HEADER_BYTES + DC_DEFAULT_MAX_CHUNK_PAYLOAD) {
    throw new RangeError("DataChannel close frame exceeds maximum chunk payload");
  }
  const frame = new Uint8Array(frameLen);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint8(0, DC_FRAME_MAGIC);
  view.setUint8(1, DC_FRAME_FLAG_CLOSE);
  view.setUint16(2, 0, false);
  view.setUint16(4, 0, false);
  view.setUint16(6, 1, false);
  view.setUint16(DC_HEADER_BYTES, code & 0xffff, false);
  frame.set(reasonBytes, DC_HEADER_BYTES + 2);
  return frame;
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-33)
export function decodeTransportCloseFrame(
  frame: Uint8Array,
): { readonly code: number; readonly reason: string } | null {
  if (
    frame.byteLength < DC_HEADER_BYTES + 2 ||
    frame.byteLength > DC_HEADER_BYTES + DC_DEFAULT_MAX_CHUNK_PAYLOAD
  ) {
    return null;
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  if (
    view.getUint8(0) !== DC_FRAME_MAGIC ||
    view.getUint8(1) !== DC_FRAME_FLAG_CLOSE ||
    view.getUint16(4, false) !== 0 ||
    view.getUint16(6, false) !== 1
  ) {
    return null;
  }
  const code = view.getUint16(DC_HEADER_BYTES, false);
  const reason = textDecoder.decode(frame.subarray(DC_HEADER_BYTES + 2));
  return { code, reason };
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-32, AC-33)
export class DataChannelReassembler {
  private readonly inflight = new Map<number, InflightMessage>();

  push(chunk: Uint8Array): DataChannelReassemblyResult {
    if (chunk.byteLength < DC_HEADER_BYTES) {
      return { kind: "invalid", reason: "HEADER_TOO_SHORT" };
    }
    const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const magic = view.getUint8(0);
    if (magic !== DC_FRAME_MAGIC) {
      return { kind: "invalid", reason: "BAD_MAGIC" };
    }
    const flags = view.getUint8(1);
    if (flags === DC_FRAME_FLAG_CLOSE) {
      const decoded = decodeTransportCloseFrame(chunk);
      if (decoded === null) {
        return { kind: "invalid", reason: "BAD_CLOSE_FRAME" };
      }
      return { kind: "close", code: decoded.code, reason: decoded.reason };
    }
    if (flags !== DC_FRAME_FLAG_DATA) {
      return { kind: "invalid", reason: "UNKNOWN_FLAGS" };
    }

    const messageId = view.getUint16(2, false);
    const chunkIndex = view.getUint16(4, false);
    const totalChunks = view.getUint16(6, false);
    if (totalChunks === 0 || chunkIndex >= totalChunks) {
      return { kind: "invalid", reason: "INVALID_CHUNK_INDEX" };
    }

    const payload = chunk.subarray(DC_HEADER_BYTES);
    if (payload.byteLength === 0) {
      return { kind: "invalid", reason: "EMPTY_PAYLOAD" };
    }
    if (payload.byteLength > DC_MAX_MESSAGE_BYTES) {
      return { kind: "invalid", reason: "MESSAGE_TOO_LARGE" };
    }

    if (totalChunks === 1) {
      return { kind: "data", payload };
    }

    let entry = this.inflight.get(messageId);
    if (entry === undefined) {
      if (this.inflight.size >= DC_MAX_INFLIGHT_MESSAGES) {
        const oldestKey = this.inflight.keys().next().value;
        if (oldestKey !== undefined) {
          this.inflight.delete(oldestKey);
        }
      }
      entry = {
        totalChunks,
        chunks: new Map<number, Uint8Array>(),
        receivedBytes: 0,
      };
      this.inflight.set(messageId, entry);
    } else if (entry.totalChunks !== totalChunks) {
      this.inflight.delete(messageId);
      return { kind: "invalid", reason: "CONFLICTING_TOTAL_CHUNKS" };
    }

    if (!entry.chunks.has(chunkIndex)) {
      if (entry.receivedBytes + payload.byteLength > DC_MAX_MESSAGE_BYTES) {
        this.inflight.delete(messageId);
        return { kind: "invalid", reason: "MESSAGE_TOO_LARGE" };
      }
      // 受信バッファの再利用・上書きや過大 ArrayBuffer 固定を避けるため、結合待ちチャンクのみ複製する。
      entry.chunks.set(chunkIndex, chunk.slice(DC_HEADER_BYTES));
      entry.receivedBytes += payload.byteLength;
    }

    if (entry.chunks.size < entry.totalChunks) {
      return { kind: "incomplete" };
    }

    const assembled = new Uint8Array(entry.receivedBytes);
    let offset = 0;
    for (let i = 0; i < entry.totalChunks; i += 1) {
      const part = entry.chunks.get(i);
      if (part === undefined) {
        this.inflight.delete(messageId);
        return { kind: "invalid", reason: "MISSING_CHUNK" };
      }
      assembled.set(part, offset);
      offset += part.byteLength;
    }
    this.inflight.delete(messageId);
    return { kind: "data", payload: assembled };
  }

  getInflightCount(): number {
    return this.inflight.size;
  }

  reset(): void {
    this.inflight.clear();
  }
}
