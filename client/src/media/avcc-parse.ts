import type { VideoDecoderConfigProbe } from "./ports.js";

export const VIDEO_DECODER_CONSTANTS = {
  errorRecoveryDelayMs: 150,
  minQueueLimit: 14,
  maxQueueLimit: 24,
  fpsQueueDivisor: 3,
} as const;

export interface ParsedAvccConfig {
  readonly codec: string;
  readonly description: Uint8Array<ArrayBuffer>;
}

function toHexByte(value: number): string {
  return value.toString(16).padStart(2, "0");
}

function formatAvcCodec(profile: number, compat: number, level: number): string {
  return `avc1.${toHexByte(profile)}${toHexByte(compat)}${toHexByte(level)}`;
}

export function bytesEqual(a: Uint8Array | null, b: Uint8Array): boolean {
  if (a === null || a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function extractAnnexBNals(bytes: Uint8Array): Uint8Array[] {
  const nals: Uint8Array[] = [];
  let i = 0;
  let nalStart = -1;

  while (i < bytes.byteLength) {
    const is4Byte =
      i + 3 < bytes.byteLength &&
      bytes[i] === 0 &&
      bytes[i + 1] === 0 &&
      bytes[i + 2] === 0 &&
      bytes[i + 3] === 1;
    const is3Byte =
      !is4Byte &&
      i + 2 < bytes.byteLength &&
      bytes[i] === 0 &&
      bytes[i + 1] === 0 &&
      bytes[i + 2] === 1;

    if (is4Byte || is3Byte) {
      if (nalStart >= 0 && i > nalStart) {
        nals.push(bytes.subarray(nalStart, i));
      }
      const scLen = is4Byte ? 4 : 3;
      i += scLen;
      nalStart = i;
      continue;
    }
    i += 1;
  }

  if (nalStart >= 0 && bytes.byteLength > nalStart) {
    nals.push(bytes.subarray(nalStart));
  }
  return nals;
}

// Spec: docs/specs/04-client-playback-avsync.md#2.1
export function parseAvccConfigRecord(configBytes: Uint8Array): ParsedAvccConfig | null {
  if (configBytes.byteLength === 0) {
    return null;
  }

  // Accept raw ISO 14496-15 AVCDecoderConfigurationRecord directly if already formatted.
  if (
    configBytes.byteLength >= 7 &&
    configBytes[0] === 0x01 &&
    (configBytes[4] ?? 0) >= 0xfc &&
    configBytes[1] !== undefined &&
    configBytes[2] !== undefined &&
    configBytes[3] !== undefined
  ) {
    return {
      codec: formatAvcCodec(configBytes[1], configBytes[2], configBytes[3]),
      description: new Uint8Array(configBytes),
    };
  }

  const nals = extractAnnexBNals(configBytes);
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;

  for (const nal of nals) {
    const header = nal[0];
    if (header === undefined) {
      continue;
    }
    const nalType = header & 0x1f;
    if (nalType === 7 && nal.byteLength >= 4) {
      sps = nal;
    } else if (nalType === 8 && nal.byteLength >= 1) {
      pps = nal;
    }
  }

  if (sps === null || pps === null) {
    return null;
  }

  const profile = sps[1] ?? 0;
  const compat = sps[2] ?? 0;
  const level = sps[3] ?? 0;
  const totalLen = 11 + sps.byteLength + pps.byteLength;
  const description = new Uint8Array(totalLen);
  const view = new DataView(description.buffer);

  let offset = 0;
  description[offset++] = 0x01;
  description[offset++] = profile;
  description[offset++] = compat;
  description[offset++] = level;
  description[offset++] = 0xff; // 4-byte NAL length prefix (lengthSizeMinusOne = 3)
  description[offset++] = 0xe1; // 1 SPS
  view.setUint16(offset, sps.byteLength, false);
  offset += 2;
  description.set(sps, offset);
  offset += sps.byteLength;
  description[offset++] = 0x01; // 1 PPS
  view.setUint16(offset, pps.byteLength, false);
  offset += 2;
  description.set(pps, offset);

  return {
    codec: formatAvcCodec(profile, compat, level),
    description,
  };
}

export function buildProbeCandidates(parsed: ParsedAvccConfig): readonly VideoDecoderConfigProbe[] {
  return [
    {
      codec: parsed.codec,
      description: parsed.description,
      hardwareAcceleration: "prefer-hardware",
      optimizeForLatency: true,
    },
    {
      codec: parsed.codec,
      description: parsed.description,
      hardwareAcceleration: "prefer-hardware",
    },
    {
      codec: parsed.codec,
      description: parsed.description,
      optimizeForLatency: true,
    },
    {
      codec: parsed.codec,
      description: parsed.description,
    },
  ];
}
