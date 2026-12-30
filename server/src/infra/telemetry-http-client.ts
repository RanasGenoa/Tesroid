import { TELEMETRY_POW_MAX_DIFFICULTY } from "@tesroid/shared";

const DEFAULT_TIMEOUT_MS = 3_000;
const MINIMAL_USER_AGENT = "Tesroid";

export interface TelemetryHttpChallengeResponse {
  readonly challenge: string;
  readonly difficulty: number;
  readonly expiresAt: number;
}

export interface TelemetryHttpEnrollRequest {
  readonly challenge: string;
  readonly nonce: string;
  readonly publicKey: string;
  readonly appVersion: string;
}

export interface TelemetryHttpEnrollResponse {
  readonly instanceId: string;
  readonly enrolledAt: string;
}

export interface TelemetryHttpPostRequest {
  readonly instanceId: string;
  readonly timestampSec: number;
  readonly signature: string;
  readonly rawBody: string;
}

export interface TelemetryHttpPostResult {
  readonly status: number;
  readonly ok: boolean;
}

function isChallengeResponse(value: unknown): value is TelemetryHttpChallengeResponse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.challenge === "string" &&
    rec.challenge.length > 0 &&
    typeof rec.difficulty === "number" &&
    Number.isInteger(rec.difficulty) &&
    rec.difficulty >= 0 &&
    rec.difficulty <= TELEMETRY_POW_MAX_DIFFICULTY &&
    typeof rec.expiresAt === "number" &&
    Number.isFinite(rec.expiresAt)
  );
}

function isEnrollResponse(value: unknown): value is TelemetryHttpEnrollResponse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.instanceId === "string" &&
    rec.instanceId.length > 0 &&
    typeof rec.enrolledAt === "string"
  );
}

// Spec: docs/specs/08-observability.md#2.4 (AC-19, AC-21)
export class NodeTelemetryHttpClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(deps: {
    readonly endpointUrl: string;
    readonly timeoutMs?: number;
    readonly fetchFn?: typeof fetch;
  }) {
    this.baseUrl = deps.endpointUrl.replace(/\/+$/, "");
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = deps.fetchFn ?? fetch;
  }

  async fetchChallenge(): Promise<TelemetryHttpChallengeResponse | null> {
    try {
      const response = await this.fetchFn(`${this.baseUrl}/v1/challenge`, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": MINIMAL_USER_AGENT,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        return null;
      }
      const parsed: unknown = await response.json();
      return isChallengeResponse(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async enroll(
    req: TelemetryHttpEnrollRequest,
  ): Promise<{ readonly status: number; readonly data: TelemetryHttpEnrollResponse | null }> {
    try {
      const response = await this.fetchFn(`${this.baseUrl}/v1/enroll`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": MINIMAL_USER_AGENT,
        },
        body: JSON.stringify({
          challenge: req.challenge,
          nonce: req.nonce,
          publicKey: req.publicKey,
          appVersion: req.appVersion,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        return { status: response.status, data: null };
      }
      const parsed: unknown = await response.json();
      return {
        status: response.status,
        data: isEnrollResponse(parsed) ? parsed : null,
      };
    } catch {
      return { status: 0, data: null };
    }
  }

  async postMetrics(req: TelemetryHttpPostRequest): Promise<TelemetryHttpPostResult> {
    try {
      const response = await this.fetchFn(`${this.baseUrl}/v1/metrics`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Instance-Id": req.instanceId,
          "X-Timestamp": String(req.timestampSec),
          "X-Signature": req.signature,
          "User-Agent": MINIMAL_USER_AGENT,
        },
        body: req.rawBody,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return { status: response.status, ok: response.ok };
    } catch {
      return { status: 0, ok: false };
    }
  }
}

// Guaranteed zero-network adapter when TELEMETRY_ENDPOINT_URL is unset or invalid.
export class NoopTelemetryHttpClient {
  async fetchChallenge(): Promise<TelemetryHttpChallengeResponse | null> {
    return null;
  }

  async enroll(): Promise<{
    readonly status: number;
    readonly data: TelemetryHttpEnrollResponse | null;
  }> {
    return { status: 0, data: null };
  }

  async postMetrics(): Promise<TelemetryHttpPostResult> {
    return { status: 0, ok: false };
  }
}
