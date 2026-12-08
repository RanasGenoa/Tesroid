export interface ParsedOpusPacket {
  readonly kind: "CONFIG" | "AUDIO_PACKET";
  readonly data: Uint8Array;
  readonly frameBuffer?: Uint8Array;
}

export interface OggOpusParserOptions {
  readonly headerReserveBytes?: number;
}

const OGG_CAPTURE = [0x4f, 0x67, 0x67, 0x53] as const; // "OggS"
const OPUS_HEAD_PREFIX = [0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64] as const; // "OpusHead"
const OPUS_TAGS_PREFIX = [0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73] as const; // "OpusTags"
const OGG_MIN_HEADER_BYTES = 27;
const OPUS_HEAD_MIN_BYTES = 19;

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) {
    return b;
  }
  if (b.byteLength === 0) {
    return a;
  }
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function joinChunks(chunks: readonly Uint8Array[], headerReserveBytes: number): Uint8Array {
  const first = chunks[0];
  if (chunks.length === 1 && first !== undefined) {
    if (headerReserveBytes === 0) {
      return new Uint8Array(first);
    }
    const out = new Uint8Array(headerReserveBytes + first.byteLength);
    out.set(first, headerReserveBytes);
    return out;
  }
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const out = new Uint8Array(headerReserveBytes + total);
  let offset = headerReserveBytes;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function findOggCapture(buf: Uint8Array, fromOffset: number): number {
  const len = buf.byteLength;
  let i = fromOffset;
  while (i + 3 < len) {
    const pos = buf.indexOf(OGG_CAPTURE[0], i);
    if (pos < 0 || pos + 3 >= len) {
      return -1;
    }
    if (
      buf[pos + 1] === OGG_CAPTURE[1] &&
      buf[pos + 2] === OGG_CAPTURE[2] &&
      buf[pos + 3] === OGG_CAPTURE[3]
    ) {
      return pos;
    }
    i = pos + 1;
  }
  return -1;
}

function startsWithBytes(buf: Uint8Array, prefix: readonly number[]): boolean {
  if (buf.byteLength < prefix.length) {
    return false;
  }
  for (let i = 0; i < prefix.length; i += 1) {
    if (buf[i] !== prefix[i]) {
      return false;
    }
  }
  return true;
}

export class OggOpusParser {
  private readonly headerReserveBytes: number;
  private buffer: Uint8Array = new Uint8Array(0);
  private pendingPacketChunks: Uint8Array[] = [];

  constructor(options?: OggOpusParserOptions) {
    this.headerReserveBytes = Math.max(0, Math.round(options?.headerReserveBytes ?? 0));
  }

  // Spec: docs/specs/05-encoder-gpu.md#2.1 / #3（オフセット前進方式で毎ページの残余複製を排除）
  push(chunk: Uint8Array): readonly ParsedOpusPacket[] {
    if (chunk.byteLength === 0) {
      return [];
    }

    const buf = concatBytes(this.buffer, chunk);
    const len = buf.byteLength;
    const packets: ParsedOpusPacket[] = [];
    let offset = 0;

    while (offset < len) {
      const captureOffset = findOggCapture(buf, offset);
      if (captureOffset < 0) {
        if (len - offset > 3) {
          offset = len - 3;
        }
        break;
      }

      offset = captureOffset;
      if (len - offset < OGG_MIN_HEADER_BYTES) {
        break;
      }

      const headerType = buf[offset + 5] ?? 0;
      const pageSegments = buf[offset + 26] ?? 0;
      const headerTotalBytes = OGG_MIN_HEADER_BYTES + pageSegments;
      if (len - offset < headerTotalBytes) {
        break;
      }

      let bodyBytes = 0;
      for (let i = 0; i < pageSegments; i += 1) {
        bodyBytes += buf[offset + OGG_MIN_HEADER_BYTES + i] ?? 0;
      }

      const pageTotalBytes = headerTotalBytes + bodyBytes;
      if (len - offset < pageTotalBytes) {
        break;
      }

      if ((headerType & 0x01) === 0) {
        this.pendingPacketChunks = [];
      }

      let dataOffset = offset + headerTotalBytes;
      for (let i = 0; i < pageSegments; i += 1) {
        const segLen = buf[offset + OGG_MIN_HEADER_BYTES + i] ?? 0;
        if (segLen > 0) {
          this.pendingPacketChunks.push(buf.subarray(dataOffset, dataOffset + segLen));
          dataOffset += segLen;
        }
        if (segLen < 255) {
          const frameBuffer = joinChunks(this.pendingPacketChunks, this.headerReserveBytes);
          this.pendingPacketChunks = [];
          this.classifyPacket(frameBuffer, packets);
        }
      }

      offset += pageTotalBytes;
    }

    if (offset >= len) {
      this.buffer = new Uint8Array(0);
    } else if (offset === 0 && buf === this.buffer) {
      // 未処理のまま変化なし
    } else {
      this.buffer = buf.slice(offset);
    }

    return packets;
  }

  // Spec: docs/specs/05-encoder-gpu.md#2.1
  reset(): void {
    this.buffer = new Uint8Array(0);
    this.pendingPacketChunks = [];
  }

  private classifyPacket(frameBuffer: Uint8Array, out: ParsedOpusPacket[]): void {
    const reserve = this.headerReserveBytes;
    const packet = reserve > 0 ? frameBuffer.subarray(reserve) : frameBuffer;
    if (packet.byteLength === 0) {
      return;
    }
    if (startsWithBytes(packet, OPUS_HEAD_PREFIX)) {
      if (packet.byteLength >= OPUS_HEAD_MIN_BYTES) {
        out.push({ kind: "CONFIG", data: packet, ...(reserve > 0 ? { frameBuffer } : {}) });
      }
      return;
    }
    if (startsWithBytes(packet, OPUS_TAGS_PREFIX)) {
      return;
    }
    out.push({ kind: "AUDIO_PACKET", data: packet, ...(reserve > 0 ? { frameBuffer } : {}) });
  }
}
