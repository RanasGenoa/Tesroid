import crypto from "node:crypto";
import {
  buildTelemetryReportPayload,
  normalizeErrorCode,
  normalizeStackTopFrame,
  sanitizeTelemetrySample,
  TELEMETRY_BATCH_FLUSH_INTERVAL_MS,
  TELEMETRY_DAILY_LOCAL_LIMIT,
  TELEMETRY_ERROR_DEDUP_WINDOW_MS,
  TELEMETRY_HEARTBEAT_INTERVAL_MS,
  TELEMETRY_MAX_SAMPLES_PER_BATCH,
  type TelemetryErrorCategory,
  type TelemetryReportEnvInfo,
  type TelemetryReportPayload,
  type TelemetryReportSample,
} from "@tesroid/shared";
import type {
  TelemetryCryptoPort,
  TelemetryForcedOffReason,
  TelemetryHttpClientPort,
  TelemetryIdentity,
  TelemetryIdentityStorePort,
  TelemetryReportingEnvPolicy,
} from "./telemetry-reporter-ports.js";

export interface TelemetryReporterStatus {
  readonly enabled: boolean;
  readonly consentDecided: boolean;
  readonly effectiveEnabled: boolean;
  readonly forcedOff: boolean;
  readonly forcedOffReason: TelemetryForcedOffReason | null;
  readonly enrolled: boolean;
  readonly instanceId: string | null;
  readonly revoked: boolean;
  readonly bufferedSamples: number;
  readonly dailySentCount: number;
  readonly dailyLimit: number;
}

export interface TelemetryReporterDeps {
  readonly envPolicy: TelemetryReportingEnvPolicy;
  readonly identityStore: TelemetryIdentityStorePort;
  readonly httpClient: TelemetryHttpClientPort;
  readonly crypto: TelemetryCryptoPort;
  readonly getEnvInfo: () => TelemetryReportEnvInfo;
  readonly now?: () => number;
  readonly generateEventId?: () => string;
  readonly dailyLimit?: number;
}

interface ErrorDedupEntry {
  readonly lastSentMs: number;
  pendingOccurrences: number;
}

export class TelemetryReporter {
  private readonly envPolicy: TelemetryReportingEnvPolicy;
  private readonly identityStore: TelemetryIdentityStorePort;
  private readonly httpClient: TelemetryHttpClientPort;
  private readonly crypto: TelemetryCryptoPort;
  private readonly getEnvInfo: () => TelemetryReportEnvInfo;
  private readonly now: () => number;
  private readonly generateEventId: () => string;
  private readonly dailyLimit: number;

  private userEnabled = false;
  private consentDecided = false;
  private revoked = false;
  private identityLoaded = false;
  private identity: TelemetryIdentity | null = null;
  private sampleBuffer: TelemetryReportSample[] = [];
  private lastBatchFlushMs = 0;
  private lastHeartbeatMs = 0;
  private dailyDate = "";
  private dailySentCount = 0;
  private readonly errorDedup = new Map<string, ErrorDedupEntry>();

  constructor(deps: TelemetryReporterDeps) {
    this.envPolicy = deps.envPolicy;
    this.identityStore = deps.identityStore;
    this.httpClient = deps.httpClient;
    this.crypto = deps.crypto;
    this.getEnvInfo = deps.getEnvInfo;
    this.now = deps.now ?? (() => Date.now());
    this.generateEventId = deps.generateEventId ?? (() => crypto.randomUUID());
    this.dailyLimit = deps.dailyLimit ?? TELEMETRY_DAILY_LOCAL_LIMIT;
  }

  isEffectiveEnabled(): boolean {
    return this.userEnabled && !this.envPolicy.forcedOff && !this.revoked;
  }

  setEnabled(enabled: boolean): void {
    this.userEnabled = Boolean(enabled);
    if (!this.userEnabled) {
      this.sampleBuffer = [];
    }
  }

  setConsentDecided(decided: boolean): void {
    this.consentDecided = Boolean(decided);
  }

  getStatus(): TelemetryReporterStatus {
    this.rolloverDailyCounterIfNeeded();
    return {
      enabled: this.userEnabled,
      consentDecided: this.consentDecided,
      effectiveEnabled: this.isEffectiveEnabled(),
      forcedOff: this.envPolicy.forcedOff,
      forcedOffReason: this.envPolicy.forcedOffReason,
      enrolled: this.identity !== null,
      instanceId: this.identity?.instanceId ?? null,
      revoked: this.revoked,
      bufferedSamples: this.sampleBuffer.length,
      dailySentCount: this.dailySentCount,
      dailyLimit: this.dailyLimit,
    };
  }

  /**
   * Builds a preview of the next sanitized payload without any network call or enrollment.
   */
  buildPreview(): TelemetryReportPayload {
    const nowIso = new Date(this.now()).toISOString();
    const env = this.getEnvInfo();
    if (this.sampleBuffer.length > 0) {
      return buildTelemetryReportPayload({
        eventId: this.generateEventId(),
        eventType: "metrics_batch",
        sentAtIso: nowIso,
        env,
        samples: this.sampleBuffer,
      }).payload;
    }
    return buildTelemetryReportPayload({
      eventId: this.generateEventId(),
      eventType: "heartbeat",
      sentAtIso: nowIso,
      env,
    }).payload;
  }

  async resetIdentity(): Promise<void> {
    this.identity = null;
    this.identityLoaded = true;
    this.revoked = false;
    try {
      await this.identityStore.clear();
    } catch {
      // fail-open
    }
  }

  async recordSample(sample: TelemetryReportSample): Promise<boolean> {
    if (!this.isEffectiveEnabled()) {
      return false;
    }
    const nowMs = this.now();
    if (this.sampleBuffer.length === 0 && this.lastBatchFlushMs === 0) {
      this.lastBatchFlushMs = nowMs;
    }
    this.sampleBuffer.push(sanitizeTelemetrySample(sample));
    if (this.sampleBuffer.length > TELEMETRY_MAX_SAMPLES_PER_BATCH) {
      this.sampleBuffer = this.sampleBuffer.slice(-TELEMETRY_MAX_SAMPLES_PER_BATCH);
    }

    const shouldFlush =
      this.sampleBuffer.length >= TELEMETRY_MAX_SAMPLES_PER_BATCH ||
      nowMs - this.lastBatchFlushMs >= TELEMETRY_BATCH_FLUSH_INTERVAL_MS;

    if (shouldFlush) {
      return this.flushSamples();
    }
    return false;
  }

  async flushSessionEnd(): Promise<boolean> {
    if (!this.isEffectiveEnabled() || this.sampleBuffer.length === 0) {
      this.sampleBuffer = [];
      return false;
    }
    return this.flushSamples();
  }

  async recordError(
    category: TelemetryErrorCategory,
    rawCode: string,
    rawStack?: string,
  ): Promise<boolean> {
    if (!this.isEffectiveEnabled()) {
      return false;
    }

    const code = normalizeErrorCode(rawCode);
    const stackTopFrame = normalizeStackTopFrame(rawStack);
    const fingerprint = `${category}|${code}|${stackTopFrame ?? ""}`;
    const nowMs = this.now();

    const prev = this.errorDedup.get(fingerprint);
    if (prev && nowMs - prev.lastSentMs < TELEMETRY_ERROR_DEDUP_WINDOW_MS) {
      prev.pendingOccurrences += 1;
      return false;
    }

    const occurrences = 1 + (prev?.pendingOccurrences ?? 0);
    this.errorDedup.set(fingerprint, { lastSentMs: nowMs, pendingOccurrences: 0 });

    if (this.sampleBuffer.length > 0) {
      await this.flushSamples();
    }

    const built = buildTelemetryReportPayload({
      eventId: this.generateEventId(),
      eventType: "error_summary",
      sentAtIso: new Date(nowMs).toISOString(),
      env: this.getEnvInfo(),
      error: {
        category,
        code,
        rawStack,
        occurrences,
      },
    });
    return this.sendSignedBody(built.rawJson, nowMs);
  }

  async maybeSendHeartbeat(): Promise<boolean> {
    if (!this.isEffectiveEnabled()) {
      return false;
    }
    const nowMs = this.now();
    if (
      this.lastHeartbeatMs > 0 &&
      nowMs - this.lastHeartbeatMs < TELEMETRY_HEARTBEAT_INTERVAL_MS
    ) {
      return false;
    }
    this.lastHeartbeatMs = nowMs;
    const built = buildTelemetryReportPayload({
      eventId: this.generateEventId(),
      eventType: "heartbeat",
      sentAtIso: new Date(nowMs).toISOString(),
      env: this.getEnvInfo(),
    });
    return this.sendSignedBody(built.rawJson, nowMs);
  }

  private async flushSamples(): Promise<boolean> {
    if (this.sampleBuffer.length === 0) {
      return false;
    }
    const nowMs = this.now();
    const batch = this.sampleBuffer;
    this.sampleBuffer = [];
    this.lastBatchFlushMs = nowMs;

    const built = buildTelemetryReportPayload({
      eventId: this.generateEventId(),
      eventType: "metrics_batch",
      sentAtIso: new Date(nowMs).toISOString(),
      env: this.getEnvInfo(),
      samples: batch,
    });
    return this.sendSignedBody(built.rawJson, nowMs);
  }

  private rolloverDailyCounterIfNeeded(): void {
    const utcDate = new Date(this.now()).toISOString().slice(0, 10);
    if (this.dailyDate !== utcDate) {
      this.dailyDate = utcDate;
      this.dailySentCount = 0;
    }
  }

  private async ensureEnrolled(): Promise<TelemetryIdentity | null> {
    if (!this.identityLoaded) {
      this.identityLoaded = true;
      try {
        this.identity = await this.identityStore.load();
      } catch {
        this.identity = null;
      }
    }
    if (this.identity !== null) {
      return this.identity;
    }

    try {
      const challengeRes = await this.httpClient.fetchChallenge();
      if (!challengeRes) return null;

      const nonce = await this.crypto.solvePow(challengeRes.challenge, challengeRes.difficulty);
      if (nonce === null) return null;

      const generated = this.crypto.generateIdentity();
      const enrollRes = await this.httpClient.enroll({
        challenge: challengeRes.challenge,
        nonce,
        publicKey: generated.publicKeyB64,
        appVersion: this.getEnvInfo().appVersion,
      });

      if (enrollRes.status === 403) {
        this.revoked = true;
        return null;
      }
      if (!enrollRes.data) {
        return null;
      }

      const identity: TelemetryIdentity = {
        instanceId: enrollRes.data.instanceId,
        publicKeyB64: generated.publicKeyB64,
        privateKeyPem: generated.privateKeyPem,
        enrolledAt: enrollRes.data.enrolledAt,
      };
      this.identity = identity;
      await this.identityStore.save(identity);
      return identity;
    } catch {
      return null;
    }
  }

  private async sendSignedBody(rawBody: string, nowMs: number): Promise<boolean> {
    if (!this.isEffectiveEnabled()) {
      return false;
    }
    this.rolloverDailyCounterIfNeeded();
    if (this.dailySentCount >= this.dailyLimit) {
      return false;
    }

    const identity = await this.ensureEnrolled();
    if (!identity) {
      return false;
    }

    try {
      const timestampSec = Math.floor(nowMs / 1000);
      const signature = this.crypto.sign(identity.privateKeyPem, timestampSec, rawBody);
      const res = await this.httpClient.postMetrics({
        instanceId: identity.instanceId,
        timestampSec,
        signature,
        rawBody,
      });

      if (res.status === 403) {
        this.revoked = true;
        return false;
      }
      if (res.ok) {
        this.dailySentCount += 1;
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }
}
