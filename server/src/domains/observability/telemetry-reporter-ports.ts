export interface TelemetryIdentity {
  readonly instanceId: string;
  readonly publicKeyB64: string;
  readonly privateKeyPem: string;
  readonly enrolledAt: string;
}

export type TelemetryForcedOffReason = "do_not_track" | "env_disabled" | "no_endpoint";

export interface TelemetryReportingEnvPolicy {
  readonly forcedOff: boolean;
  readonly forcedOffReason: TelemetryForcedOffReason | null;
  readonly endpointUrl: string | null;
}

export interface TelemetryChallengeResponse {
  readonly challenge: string;
  readonly difficulty: number;
  readonly expiresAt: number;
}

export interface TelemetryEnrollRequest {
  readonly challenge: string;
  readonly nonce: string;
  readonly publicKey: string;
  readonly appVersion: string;
}

export interface TelemetryEnrollResponse {
  readonly instanceId: string;
  readonly enrolledAt: string;
}

export interface TelemetryPostRequest {
  readonly instanceId: string;
  readonly timestampSec: number;
  readonly signature: string;
  readonly rawBody: string;
}

export interface TelemetryHttpResult {
  readonly status: number;
  readonly ok: boolean;
}

export interface TelemetryIdentityStorePort {
  load(): Promise<TelemetryIdentity | null>;
  save(identity: TelemetryIdentity): Promise<void>;
  clear(): Promise<void>;
}

export interface TelemetryHttpClientPort {
  fetchChallenge(): Promise<TelemetryChallengeResponse | null>;
  enroll(
    req: TelemetryEnrollRequest,
  ): Promise<{ status: number; data: TelemetryEnrollResponse | null }>;
  postMetrics(req: TelemetryPostRequest): Promise<TelemetryHttpResult>;
}

export interface TelemetryCryptoPort {
  generateIdentity(): {
    readonly instanceId: string;
    readonly publicKeyB64: string;
    readonly privateKeyPem: string;
  };
  sign(privateKeyPem: string, timestampSec: number, rawBody: string): string;
  solvePow(challenge: string, difficulty: number): Promise<string | null>;
}
