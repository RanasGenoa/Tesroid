import type { TransportMode } from "../transport/index.js";

export const TELEMETRY_REPORT_SCHEMA_VERSION = 1 as const;
export const TELEMETRY_MAX_PAYLOAD_BYTES = 32_768;
export const TELEMETRY_MAX_SAMPLES_PER_BATCH = 60;
export const TELEMETRY_DAILY_LOCAL_LIMIT = 400;
export const TELEMETRY_ERROR_DEDUP_WINDOW_MS = 10 * 60 * 1000;
export const TELEMETRY_BATCH_FLUSH_INTERVAL_MS = 5 * 60 * 1000;
export const TELEMETRY_HEARTBEAT_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const TELEMETRY_POW_MAX_DIFFICULTY = 22;

export type TelemetryReportEventType = "heartbeat" | "metrics_batch" | "error_summary";

export type TelemetryOsPlatform = "linux" | "darwin" | "win32" | "freebsd" | "other";
export type TelemetryOsArch = "x64" | "arm64" | "arm" | "ia32" | "other";
export type TelemetryEncoderBackend =
  | "nvenc"
  | "vaapi"
  | "qsv"
  | "videotoolbox"
  | "libx264"
  | "unknown";
export type TelemetryTransportPath =
  | "ws_direct"
  | "ws_relay"
  | "webrtc_direct_p2p"
  | "webrtc_direct_turn"
  | "webrtc_relay_p2p"
  | "webrtc_relay_turn"
  | "unknown";
export type TelemetryStreamingState = "STANDBY" | "LIVE" | "BUFFER_HOLD" | "CATCHUP" | "UNKNOWN";
export type TelemetryErrorCategory =
  | "webrtc_ice_failed"
  | "encoder_fallback"
  | "cdp_disconnect"
  | "unhandled_exception"
  | "ws_transport_error"
  | "other";

export interface TelemetryReportEnvInfo {
  readonly appVersion: string;
  readonly nodeMajor: number;
  readonly osPlatform: TelemetryOsPlatform;
  readonly osArch: TelemetryOsArch;
  readonly inDocker: boolean;
  readonly transportMode: TransportMode;
  readonly relayEnabled: boolean;
  readonly turnConfigured: boolean;
  readonly deviceGateEnabled: boolean;
  readonly encoderBackend: TelemetryEncoderBackend;
  readonly encoderFallbackCount: number;
}

export interface TelemetryReportSample {
  readonly ts: string;
  readonly transportPath: TelemetryTransportPath;
  readonly streamingState: TelemetryStreamingState;
  readonly fps: number;
  readonly minFps: number;
  readonly rttMs: number;
  readonly bitrateKbps: number;
  readonly droppedFrames: number;
  readonly decoderErrors: number;
  readonly signedDriftMs: number;
  readonly playbackStallCount: number;
}

export interface TelemetryReportErrorSummary {
  readonly category: TelemetryErrorCategory;
  readonly code: string;
  readonly stackTopFrame?: string;
  readonly occurrences: number;
}

export interface TelemetryReportPayload {
  readonly schemaVersion: 1;
  readonly eventId: string;
  readonly eventType: TelemetryReportEventType;
  readonly sentAt: string;
  readonly env: TelemetryReportEnvInfo;
  readonly samples?: readonly TelemetryReportSample[];
  readonly error?: TelemetryReportErrorSummary;
}

export type TelemetryReportingForcedOffReason = "do_not_track" | "env_disabled" | "no_endpoint";

export interface TelemetryReportingStatus {
  readonly enabled: boolean;
  readonly consentDecided: boolean;
  readonly effectiveEnabled: boolean;
  readonly forcedOff: boolean;
  readonly forcedOffReason: TelemetryReportingForcedOffReason | null;
  readonly enrolled: boolean;
  readonly instanceId: string | null;
  readonly revoked: boolean;
  readonly bufferedSamples: number;
  readonly dailySentCount: number;
  readonly dailyLimit: number;
}

const PLATFORM_SET = new Set<string>(["linux", "darwin", "win32", "freebsd"]);
const ARCH_SET = new Set<string>(["x64", "arm64", "arm", "ia32"]);
const ENCODER_SET = new Set<string>(["nvenc", "vaapi", "qsv", "videotoolbox", "libx264"]);
const TRANSPORT_PATH_SET = new Set<string>([
  "ws_direct",
  "ws_relay",
  "webrtc_direct_p2p",
  "webrtc_direct_turn",
  "webrtc_relay_p2p",
  "webrtc_relay_turn",
]);
const STREAMING_STATE_SET = new Set<string>(["STANDBY", "LIVE", "BUFFER_HOLD", "CATCHUP"]);
const ERROR_CATEGORY_SET = new Set<string>([
  "webrtc_ice_failed",
  "encoder_fallback",
  "cdp_disconnect",
  "unhandled_exception",
  "ws_transport_error",
  "other",
]);

const VERSION_PATTERN = /^[0-9A-Za-z._-]{1,32}$/;
const CODE_PATTERN = /^[A-Z0-9_-]{1,64}$/;
const URL_PATTERN = /(?:https?|wss?):\/\/\S+/gi;
const IPV4_PATTERN = /(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?/g;
const IPV6_BRACKET_PATTERN = /\[[0-9a-fA-F:]+\](?::\d{1,5})?/g;
const IPV6_PATTERN =
  /(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{0,4}|::(?:[0-9a-fA-F]{1,4}:){0,5}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,6}:/g;
const DOMAIN_PATTERN = /(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,63}(?::\d{1,5})?/g;
const APP_FRAME_PATTERN =
  /((?:shared|server|client)\/(?:src|dist)\/[A-Za-z0-9_./-]{1,120}):(\d{1,6})/;

function clampNumber(value: number, min: number, max: number, decimals = 1): number {
  if (!Number.isFinite(value)) return min;
  const clamped = Math.max(min, Math.min(max, value));
  if (decimals <= 0) return Math.round(clamped);
  const factor = 10 ** decimals;
  return Math.round(clamped * factor) / factor;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function normalizeOsPlatform(raw: string): TelemetryOsPlatform {
  return PLATFORM_SET.has(raw) ? (raw as TelemetryOsPlatform) : "other";
}

export function normalizeOsArch(raw: string): TelemetryOsArch {
  return ARCH_SET.has(raw) ? (raw as TelemetryOsArch) : "other";
}

export function normalizeEncoderBackend(raw: string): TelemetryEncoderBackend {
  const lower = raw.toLowerCase();
  return ENCODER_SET.has(lower) ? (lower as TelemetryEncoderBackend) : "unknown";
}

export function normalizeErrorCode(raw: string): string {
  const redacted = raw
    .replace(URL_PATTERN, " ")
    .replace(IPV6_BRACKET_PATTERN, " ")
    .replace(IPV4_PATTERN, " ")
    .replace(IPV6_PATTERN, " ")
    .replace(DOMAIN_PATTERN, " ");
  const cleaned = redacted
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return CODE_PATTERN.test(cleaned) ? cleaned : "UNKNOWN_ERROR";
}

/**
 * Extracts only the top in-repo relative path + line number from a stack trace.
 * Never returns user home paths, container paths, URLs, IPs, or tokens.
 */
export function normalizeStackTopFrame(rawStack?: string): string | undefined {
  if (typeof rawStack !== "string" || rawStack.length === 0) {
    return undefined;
  }
  const normalizedSeparators = rawStack.replace(/\\/g, "/");
  for (const line of normalizedSeparators.split("\n")) {
    const match = APP_FRAME_PATTERN.exec(line);
    if (match?.[1] && match[2]) {
      const relPath = match[1];
      if (!relPath.includes("..")) {
        return `${relPath}:${match[2]}`;
      }
    }
  }
  return undefined;
}

export function sanitizeTelemetryEnv(input: TelemetryReportEnvInfo): TelemetryReportEnvInfo {
  const version = VERSION_PATTERN.test(input.appVersion) ? input.appVersion : "0.0.0";
  return {
    appVersion: version,
    nodeMajor: clampInt(input.nodeMajor, 18, 99),
    osPlatform: normalizeOsPlatform(input.osPlatform),
    osArch: normalizeOsArch(input.osArch),
    inDocker: Boolean(input.inDocker),
    transportMode:
      input.transportMode === "ws" ||
      input.transportMode === "both" ||
      input.transportMode === "webrtc"
        ? input.transportMode
        : "ws",
    relayEnabled: Boolean(input.relayEnabled),
    turnConfigured: Boolean(input.turnConfigured),
    deviceGateEnabled: Boolean(input.deviceGateEnabled),
    encoderBackend: normalizeEncoderBackend(input.encoderBackend),
    encoderFallbackCount: clampInt(input.encoderFallbackCount, 0, 100_000),
  };
}

export function sanitizeTelemetrySample(input: TelemetryReportSample): TelemetryReportSample {
  const tsValid = typeof input.ts === "string" && !Number.isNaN(Date.parse(input.ts));
  return {
    ts: tsValid ? new Date(Date.parse(input.ts)).toISOString() : new Date(0).toISOString(),
    transportPath: TRANSPORT_PATH_SET.has(input.transportPath) ? input.transportPath : "unknown",
    streamingState: STREAMING_STATE_SET.has(input.streamingState)
      ? input.streamingState
      : "UNKNOWN",
    fps: clampNumber(input.fps, 0, 240, 1),
    minFps: clampNumber(input.minFps, 0, 240, 1),
    rttMs: clampNumber(input.rttMs, 0, 120_000, 1),
    bitrateKbps: clampInt(input.bitrateKbps, 0, 500_000),
    droppedFrames: clampInt(input.droppedFrames, 0, 100_000),
    decoderErrors: clampInt(input.decoderErrors, 0, 100_000),
    signedDriftMs: clampNumber(input.signedDriftMs, -600_000, 600_000, 1),
    playbackStallCount: clampInt(input.playbackStallCount, 0, 10_000),
  };
}

export function buildTelemetryReportPayload(params: {
  eventId: string;
  eventType: TelemetryReportEventType;
  sentAtIso: string;
  env: TelemetryReportEnvInfo;
  samples?: readonly TelemetryReportSample[];
  error?: {
    category: TelemetryErrorCategory;
    code: string;
    rawStack?: string;
    occurrences: number;
  };
}): { payload: TelemetryReportPayload; rawJson: string; byteLength: number } {
  const env = sanitizeTelemetryEnv(params.env);
  const base = {
    schemaVersion: TELEMETRY_REPORT_SCHEMA_VERSION,
    eventId: params.eventId.toLowerCase(),
    eventType: params.eventType,
    sentAt: params.sentAtIso,
    env,
  };

  let payload: TelemetryReportPayload;

  if (params.eventType === "metrics_batch") {
    const capped = (params.samples ?? [])
      .slice(-TELEMETRY_MAX_SAMPLES_PER_BATCH)
      .map((s) => sanitizeTelemetrySample(s));
    let working = capped;
    payload = { ...base, samples: working };
    let rawJson = JSON.stringify(payload);
    let byteLength = utf8ByteLength(rawJson);

    while (byteLength > TELEMETRY_MAX_PAYLOAD_BYTES && working.length > 1) {
      working = working.slice(1);
      payload = { ...base, samples: working };
      rawJson = JSON.stringify(payload);
      byteLength = utf8ByteLength(rawJson);
    }

    return { payload, rawJson, byteLength };
  }

  if (params.eventType === "error_summary" && params.error) {
    const category: TelemetryErrorCategory = ERROR_CATEGORY_SET.has(params.error.category)
      ? params.error.category
      : "other";
    const stackTopFrame = normalizeStackTopFrame(params.error.rawStack);
    payload = {
      ...base,
      error: {
        category,
        code: normalizeErrorCode(params.error.code),
        ...(stackTopFrame !== undefined ? { stackTopFrame } : {}),
        occurrences: clampInt(params.error.occurrences, 1, 1_000_000),
      },
    };
  } else {
    payload = base;
  }

  const rawJson = JSON.stringify(payload);
  const byteLength = utf8ByteLength(rawJson);
  return { payload, rawJson, byteLength };
}
