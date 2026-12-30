import type { TelemetryEncoderBackend } from "@tesroid/shared";
import type { EncoderControlPort } from "../domains/encoder/ports.js";
import type { TelemetryReporter } from "../domains/observability/telemetry-reporter.js";
import type {
  ServerEnvConfig,
  ServerLogEvent,
  ServerLogFields,
  StructuredLogger,
} from "../infra/index.js";

function hasTurnSchemeUrl(urls: unknown): boolean {
  const check = (value: unknown): boolean => {
    if (typeof value !== "string") {
      return false;
    }
    const lower = value.trim().toLowerCase();
    return lower.startsWith("turn:") || lower.startsWith("turns:");
  };
  if (typeof urls === "string") {
    return check(urls);
  }
  if (Array.isArray(urls)) {
    return urls.some(check);
  }
  return false;
}

function hasTurnUrlInIceServersJson(json: string | null | undefined): boolean {
  if (typeof json !== "string" || json.trim().length === 0) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) {
      return false;
    }
    return parsed.some((entry) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        return false;
      }
      return hasTurnSchemeUrl((entry as { urls?: unknown }).urls);
    });
  } catch {
    return false;
  }
}

export function isTelemetryRelayEnabled(env: ServerEnvConfig): boolean {
  return (
    (env.transportMode ?? "ws") !== "ws" &&
    Boolean(env.webrtcSignalingUrl && env.webrtcRelayToken?.trim())
  );
}

export function isTelemetryTurnConfigured(env: ServerEnvConfig): boolean {
  if ((env.transportMode ?? "ws") === "ws") {
    return false;
  }
  if (env.webrtcTurnApiUrl && env.webrtcTurnApiToken?.trim()) {
    return true;
  }
  return hasTurnUrlInIceServersJson(env.webrtcIceServersJson);
}

export function mapTelemetryEncoderBackend(
  backend: ReturnType<EncoderControlPort["getHealthStatus"]>["backend"],
): TelemetryEncoderBackend {
  return backend === "software" ? "libx264" : backend;
}

export interface EncoderFallbackTracker {
  getCount(): number;
  checkAndReport(reporter: TelemetryReporter | undefined): void;
}

export function createEncoderFallbackTracker(
  encoder: Pick<EncoderControlPort, "getHealthStatus">,
): EncoderFallbackTracker {
  let lastSeenAt: string | null = null;
  let fallbackCount = 0;

  return {
    getCount: () => fallbackCount,
    checkAndReport: (reporter) => {
      let health: ReturnType<EncoderControlPort["getHealthStatus"]>;
      try {
        health = encoder.getHealthStatus();
      } catch {
        return;
      }
      if (health.lastFallbackAt === null || health.lastFallbackAt === lastSeenAt) {
        return;
      }
      lastSeenAt = health.lastFallbackAt;
      fallbackCount += 1;
      if (reporter?.isEffectiveEnabled()) {
        const code = health.lastFallbackReason ?? "ENCODER_FALLBACK";
        void reporter.recordError("encoder_fallback", code).catch(() => undefined);
      }
    },
  };
}

function forwardLogEventToTelemetry(
  event: ServerLogEvent,
  fields: ServerLogFields,
  reporter: TelemetryReporter | undefined,
): void {
  if (!reporter?.isEffectiveEnabled()) {
    return;
  }
  if (event === "webrtc_ice_lifecycle") {
    if (fields.phase === "failed") {
      void reporter.recordError("webrtc_ice_failed", "ICE_FAILED").catch(() => undefined);
    } else if (fields.phase === "timeout") {
      void reporter.recordError("webrtc_ice_failed", "ICE_TIMEOUT").catch(() => undefined);
    }
    return;
  }
  if (event === "webrtc_turn_fetch_failed") {
    void reporter.recordError("webrtc_ice_failed", "TURN_FETCH_FAILED").catch(() => undefined);
    return;
  }
  if (event === "ws_handler_error") {
    const code = fields.phase === "close" ? "WS_CLOSE_HANDLER_ERROR" : "WS_MESSAGE_HANDLER_ERROR";
    void reporter.recordError("ws_transport_error", code).catch(() => undefined);
  }
}

export function createTelemetryObservingLogger(
  inner: StructuredLogger,
  getReporter: () => TelemetryReporter | undefined,
): StructuredLogger {
  return {
    info(event, fields) {
      inner.info(event, fields);
      forwardLogEventToTelemetry(event, fields, getReporter());
    },
    ...(inner.close ? { close: () => inner.close?.() ?? Promise.resolve() } : {}),
  };
}
