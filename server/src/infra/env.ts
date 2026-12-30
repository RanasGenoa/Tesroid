import path from "node:path";
import {
  ENCODER_MODES,
  type EncoderMode,
  TRANSPORT_MODES,
  type TransportMode,
} from "@tesroid/shared";

export { TRANSPORT_MODES, type TransportMode };

export const TRUST_PROXY_MODES = ["false", "loopback", "true"] as const;
export type TrustProxyMode = (typeof TRUST_PROXY_MODES)[number];

export type TelemetryReportingForcedOffReason =
  | "do_not_track"
  | "env_disabled"
  | "no_endpoint"
  | null;

export interface ServerEnvConfig {
  readonly port: number;
  readonly dataDir: string;
  readonly display: string;
  readonly locale: string;
  readonly timezone: string;
  readonly encoderMode: EncoderMode;
  readonly vaapiDevice: string | null;
  readonly libvaDriverName: string | null;
  readonly telemetryLogDir: string;
  readonly structuredLogDir?: string | null;
  readonly trustProxy?: TrustProxyMode;
  readonly transportMode?: TransportMode;
  readonly webrtcSignalingUrl?: string | null;
  readonly webrtcRelayToken?: string | null;
  readonly webrtcIceServersJson?: string | null;
  readonly webrtcTurnApiUrl?: string | null;
  readonly webrtcTurnApiToken?: string | null;
  readonly webrtcTurnTtlSeconds?: number;
  readonly clientDistPath: string;
  readonly bufferHoldExpireMinutes: number;
  readonly playbackBufferSeconds: number;
  readonly playbackBufferMaxBytes: number;
  readonly allowFileUrl: boolean;
  readonly telemetryReportingForcedOff?: boolean;
  readonly telemetryReportingForcedOffReason?: TelemetryReportingForcedOffReason;
  readonly telemetryEndpointUrl?: string | null;
}

export const SERVER_ENV_DEFAULTS = {
  port: 8080,
  dataDir: "/data",
  display: ":99",
  locale: "ja-JP",
  timezone: "Asia/Tokyo",
  encoderMode: "auto" as EncoderMode,
  structuredLogDir: null as string | null,
  trustProxy: "false" as TrustProxyMode,
  transportMode: "ws" as TransportMode,
  webrtcSignalingUrl: null as string | null,
  webrtcRelayToken: null as string | null,
  webrtcIceServersJson: null as string | null,
  webrtcTurnApiUrl: null as string | null,
  webrtcTurnApiToken: null as string | null,
  webrtcTurnTtlSeconds: 3_600,
  bufferHoldExpireMinutes: 10,
  playbackBufferSeconds: 60,
  playbackBufferMaxBytes: 48 * 1024 * 1024,
  allowFileUrl: false,
  telemetryReportingForcedOff: false,
  telemetryReportingForcedOffReason: null as TelemetryReportingForcedOffReason,
  telemetryEndpointUrl: "https://tesroid-telemetry-worker.rtentx.workers.dev/",
} as const;

export interface EnvReader {
  read(): ServerEnvConfig;
}

const ENCODER_MODE_SET = new Set<string>(ENCODER_MODES);
const TRUST_PROXY_MODE_SET = new Set<string>(TRUST_PROXY_MODES);
const TRANSPORT_MODE_SET = new Set<string>(TRANSPORT_MODES);
const STRICT_INT_PATTERN = /^\d+$/;

function readTrimmedString(value: string | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readOptionalExplicitSetting(value: string | undefined): string | null {
  const trimmed = readTrimmedString(value);
  if (trimmed === null || trimmed.toLowerCase() === "auto") {
    return null;
  }
  return trimmed;
}

function parseBoundedInt(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const trimmed = readTrimmedString(value);
  if (trimmed === null || !STRICT_INT_PATTERN.test(trimmed)) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}

function parseEncoderMode(value: string | undefined): EncoderMode {
  const trimmed = readTrimmedString(value);
  if (trimmed === null) {
    return SERVER_ENV_DEFAULTS.encoderMode;
  }
  const normalized = trimmed.toLowerCase();
  if (ENCODER_MODE_SET.has(normalized)) {
    return normalized as EncoderMode;
  }
  return SERVER_ENV_DEFAULTS.encoderMode;
}

function parseStrictBoolean(value: string | undefined, fallback: boolean): boolean {
  const trimmed = readTrimmedString(value);
  if (trimmed === null) {
    return fallback;
  }
  const normalized = trimmed.toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  return fallback;
}

function parseTrustProxy(value: string | undefined): TrustProxyMode {
  const trimmed = readTrimmedString(value);
  if (trimmed === null) {
    return SERVER_ENV_DEFAULTS.trustProxy;
  }
  const normalized = trimmed.toLowerCase();
  if (TRUST_PROXY_MODE_SET.has(normalized)) {
    return normalized as TrustProxyMode;
  }
  return SERVER_ENV_DEFAULTS.trustProxy;
}

function parseTransportMode(value: string | undefined): TransportMode {
  const trimmed = readTrimmedString(value);
  if (trimmed === null) {
    return SERVER_ENV_DEFAULTS.transportMode;
  }
  const normalized = trimmed.toLowerCase();
  if (TRANSPORT_MODE_SET.has(normalized)) {
    return normalized as TransportMode;
  }
  return SERVER_ENV_DEFAULTS.transportMode;
}

function parseSignalingUrl(value: string | undefined): string | null {
  const trimmed = readTrimmedString(value);
  if (trimmed === null) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "ws:" ||
      parsed.protocol === "wss:"
    ) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidIceServerEntry(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return false;
  }
  const record = entry as Record<string, unknown>;
  const urls = record.urls;
  const urlsValid =
    isNonEmptyString(urls) ||
    (Array.isArray(urls) && urls.length > 0 && urls.every((u) => isNonEmptyString(u)));
  if (!urlsValid) {
    return false;
  }
  if (record.username !== undefined && typeof record.username !== "string") {
    return false;
  }
  if (record.credential !== undefined && typeof record.credential !== "string") {
    return false;
  }
  return true;
}

function parseHttpsUrl(value: string | undefined): string | null {
  const trimmed = readTrimmedString(value);
  if (trimmed === null) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseIceServersJson(value: string | undefined): string | null {
  const trimmed = readTrimmedString(value);
  if (trimmed === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || !parsed.every((entry) => isValidIceServerEntry(entry))) {
      return null;
    }
    return JSON.stringify(parsed);
  } catch {
    return null;
  }
}

function parseTelemetryReportingEnv(raw: Readonly<Record<string, string | undefined>>): {
  forcedOff: boolean;
  forcedOffReason: TelemetryReportingForcedOffReason;
  endpointUrl: string | null;
} {
  const dnt = readTrimmedString(raw.DO_NOT_TRACK)?.toLowerCase();
  if (dnt === "1" || dnt === "true") {
    return { forcedOff: true, forcedOffReason: "do_not_track", endpointUrl: null };
  }
  const enabledRaw = readTrimmedString(raw.TELEMETRY_REPORTING_ENABLED)?.toLowerCase();
  if (enabledRaw === "false" || enabledRaw === "0") {
    return { forcedOff: true, forcedOffReason: "env_disabled", endpointUrl: null };
  }
  const rawEndpoint =
    raw.TELEMETRY_ENDPOINT_URL === undefined
      ? SERVER_ENV_DEFAULTS.telemetryEndpointUrl
      : raw.TELEMETRY_ENDPOINT_URL;
  const endpointUrl = parseHttpsUrl(rawEndpoint);
  if (endpointUrl === null) {
    return { forcedOff: true, forcedOffReason: "no_endpoint", endpointUrl: null };
  }
  return { forcedOff: false, forcedOffReason: null, endpointUrl };
}

// Spec: docs/specs/09-deploy-infra.md#2.4
export function parseServerEnv(raw: Readonly<Record<string, string | undefined>>): ServerEnvConfig {
  const dataDir = readTrimmedString(raw.DATA_DIR) ?? SERVER_ENV_DEFAULTS.dataDir;
  const telemetryLogDir =
    readTrimmedString(raw.TELEMETRY_LOG_DIR) ?? path.join(dataDir, "telemetry");
  const telemetryReporting = parseTelemetryReportingEnv(raw);

  return {
    port: parseBoundedInt(raw.PORT, SERVER_ENV_DEFAULTS.port, 1, 65_535),
    dataDir,
    display: readTrimmedString(raw.DISPLAY) ?? SERVER_ENV_DEFAULTS.display,
    locale: readTrimmedString(raw.LOCALE) ?? SERVER_ENV_DEFAULTS.locale,
    timezone: readTrimmedString(raw.TZ) ?? SERVER_ENV_DEFAULTS.timezone,
    encoderMode: parseEncoderMode(raw.ENCODER_MODE),
    vaapiDevice: readOptionalExplicitSetting(raw.VAAPI_DEVICE),
    libvaDriverName: readOptionalExplicitSetting(raw.LIBVA_DRIVER_NAME),
    telemetryLogDir,
    structuredLogDir: readTrimmedString(raw.TESROID_LOG_DIR),
    trustProxy: parseTrustProxy(raw.TRUST_PROXY),
    transportMode: parseTransportMode(raw.TRANSPORT_MODE),
    webrtcSignalingUrl: parseSignalingUrl(raw.WEBRTC_SIGNALING_URL),
    webrtcRelayToken: readTrimmedString(raw.WEBRTC_RELAY_TOKEN),
    webrtcIceServersJson: parseIceServersJson(raw.WEBRTC_ICE_SERVERS),
    webrtcTurnApiUrl: parseHttpsUrl(raw.WEBRTC_TURN_API_URL),
    webrtcTurnApiToken: readTrimmedString(raw.WEBRTC_TURN_API_TOKEN),
    webrtcTurnTtlSeconds: parseBoundedInt(
      raw.WEBRTC_TURN_TTL_SECONDS,
      SERVER_ENV_DEFAULTS.webrtcTurnTtlSeconds,
      60,
      86_400,
    ),
    // 既定はイメージ/開発の作業ディレクトリ基準（/app/client/dist、repo ルート client/dist）で単一の配置規約とする。
    clientDistPath: path.resolve("client/dist"),
    bufferHoldExpireMinutes: parseBoundedInt(
      raw.BUFFER_HOLD_EXPIRE_MINUTES,
      SERVER_ENV_DEFAULTS.bufferHoldExpireMinutes,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    playbackBufferSeconds: parseBoundedInt(
      raw.PLAYBACK_BUFFER_SECONDS,
      SERVER_ENV_DEFAULTS.playbackBufferSeconds,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    playbackBufferMaxBytes: parseBoundedInt(
      raw.PLAYBACK_BUFFER_MAX_BYTES,
      SERVER_ENV_DEFAULTS.playbackBufferMaxBytes,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    allowFileUrl: parseStrictBoolean(raw.ALLOW_FILE_URL, SERVER_ENV_DEFAULTS.allowFileUrl),
    telemetryReportingForcedOff: telemetryReporting.forcedOff,
    telemetryReportingForcedOffReason: telemetryReporting.forcedOffReason,
    telemetryEndpointUrl: telemetryReporting.endpointUrl,
  };
}

export class ProcessEnvReader implements EnvReader {
  // Spec: docs/specs/09-deploy-infra.md#2.4
  read(): ServerEnvConfig {
    return parseServerEnv(process.env);
  }
}
