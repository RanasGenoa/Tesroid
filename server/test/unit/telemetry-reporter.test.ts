import {
  TELEMETRY_BATCH_FLUSH_INTERVAL_MS,
  TELEMETRY_ERROR_DEDUP_WINDOW_MS,
  TELEMETRY_POW_MAX_DIFFICULTY,
  type TelemetryReportEnvInfo,
  type TelemetryReportSample,
} from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import {
  type TelemetryCryptoPort,
  type TelemetryEnrollRequest,
  type TelemetryHttpClientPort,
  type TelemetryIdentity,
  type TelemetryIdentityStorePort,
  type TelemetryPostRequest,
  TelemetryReporter,
  type TelemetryReportingEnvPolicy,
} from "../../src/domains/observability/index.js";
import { parseServerEnv } from "../../src/infra/env.js";
import {
  generateEd25519Identity,
  signTelemetryRequest,
  solvePowChallenge,
  verifyTelemetrySignature,
} from "../../src/infra/telemetry-crypto.js";

const SAMPLE_ENV: TelemetryReportEnvInfo = {
  appVersion: "3.0.0",
  nodeMajor: 22,
  osPlatform: "linux",
  osArch: "x64",
  inDocker: true,
  transportMode: "both",
  relayEnabled: true,
  turnConfigured: true,
  deviceGateEnabled: true,
  encoderBackend: "vaapi",
  encoderFallbackCount: 0,
};

function makeSample(offsetSec = 0): TelemetryReportSample {
  return {
    ts: new Date(Date.parse("2026-12-30T06:00:00.000Z") + offsetSec * 1000).toISOString(),
    transportPath: "webrtc_relay_p2p",
    streamingState: "LIVE",
    fps: 58.9,
    minFps: 50.0,
    rttMs: 31.2,
    bitrateKbps: 2000,
    droppedFrames: 0,
    decoderErrors: 0,
    signedDriftMs: -3.5,
    playbackStallCount: 0,
  };
}

class InMemoryIdentityStore implements TelemetryIdentityStorePort {
  saved: TelemetryIdentity | null = null;
  clearCount = 0;

  async load(): Promise<TelemetryIdentity | null> {
    return this.saved;
  }
  async save(identity: TelemetryIdentity): Promise<void> {
    this.saved = identity;
  }
  async clear(): Promise<void> {
    this.saved = null;
    this.clearCount += 1;
  }
}

class FakeTelemetryHttpClient implements TelemetryHttpClientPort {
  challengeCalls = 0;
  enrollCalls: TelemetryEnrollRequest[] = [];
  postCalls: TelemetryPostRequest[] = [];
  nextPostStatus = 202;
  throwOnPost = false;

  async fetchChallenge() {
    this.challengeCalls += 1;
    return { challenge: "test-challenge-token", difficulty: 8, expiresAt: 1_900_000_000 };
  }

  async enroll(req: TelemetryEnrollRequest) {
    this.enrollCalls.push(req);
    return {
      status: 201,
      data: {
        instanceId: `inst-${this.enrollCalls.length}`.padEnd(32, "0"),
        enrolledAt: "2026-12-30T06:00:00.000Z",
      },
    };
  }

  async postMetrics(req: TelemetryPostRequest) {
    if (this.throwOnPost) {
      throw new Error("Network timeout");
    }
    this.postCalls.push(req);
    return {
      status: this.nextPostStatus,
      ok: this.nextPostStatus >= 200 && this.nextPostStatus < 300,
    };
  }
}

const REAL_CRYPTO: TelemetryCryptoPort = {
  generateIdentity: generateEd25519Identity,
  sign: signTelemetryRequest,
  solvePow: solvePowChallenge,
};

const ACTIVE_POLICY: TelemetryReportingEnvPolicy = {
  forcedOff: false,
  forcedOffReason: null,
  endpointUrl: "https://telemetry.example.workers.dev",
};

describe("仕様 08 AC-17 匿名テレメトリ既定 OFF・DO_NOT_TRACK 優先・外部通信ゼロ", () => {
  it("performs zero crypto, PoW, or HTTP calls when disabled by default or forcedOff", async () => {
    const store = new InMemoryIdentityStore();
    const http = new FakeTelemetryHttpClient();
    const reporter = new TelemetryReporter({
      envPolicy: ACTIVE_POLICY,
      identityStore: store,
      httpClient: http,
      crypto: REAL_CRYPTO,
      getEnvInfo: () => SAMPLE_ENV,
    });

    await reporter.recordSample(makeSample());
    await reporter.flushSessionEnd();
    await reporter.recordError("cdp_disconnect", "CDP_CLOSED");
    await reporter.maybeSendHeartbeat();

    expect(http.challengeCalls).toBe(0);
    expect(http.enrollCalls).toHaveLength(0);
    expect(http.postCalls).toHaveLength(0);
    expect(store.saved).toBeNull();

    // Even when user toggles enabled=true, DO_NOT_TRACK forcedOff blocks all traffic
    const forcedOffReporter = new TelemetryReporter({
      envPolicy: { forcedOff: true, forcedOffReason: "do_not_track", endpointUrl: null },
      identityStore: store,
      httpClient: http,
      crypto: REAL_CRYPTO,
      getEnvInfo: () => SAMPLE_ENV,
    });
    forcedOffReporter.setEnabled(true);
    await forcedOffReporter.maybeSendHeartbeat();
    expect(http.challengeCalls).toBe(0);
    expect(http.postCalls).toHaveLength(0);
    expect(forcedOffReporter.getStatus().effectiveEnabled).toBe(false);
  });
});

describe("仕様 08 AC-19 オプトイン登録・Ed25519 署名・匿名 ID リセット", () => {
  it("enrolls with PoW + Ed25519, signs requests validly, and rotates identity on reset", async () => {
    const store = new InMemoryIdentityStore();
    const http = new FakeTelemetryHttpClient();
    let nowMs = Date.parse("2026-12-30T06:00:00.000Z");

    const reporter = new TelemetryReporter({
      envPolicy: ACTIVE_POLICY,
      identityStore: store,
      httpClient: http,
      crypto: REAL_CRYPTO,
      getEnvInfo: () => SAMPLE_ENV,
      now: () => nowMs,
    });

    reporter.setEnabled(true);
    const sent = await reporter.maybeSendHeartbeat();
    expect(sent).toBe(true);
    expect(http.enrollCalls).toHaveLength(1);
    expect(http.postCalls).toHaveLength(1);

    const firstReq = http.postCalls[0];
    const firstPub = http.enrollCalls[0]?.publicKey;
    expect(firstReq).toBeDefined();
    expect(firstPub).toBeDefined();
    if (!firstReq || !firstPub) {
      throw new Error("Expected first request and public key");
    }
    expect(
      verifyTelemetrySignature(
        firstPub,
        firstReq.timestampSec,
        firstReq.rawBody,
        firstReq.signature,
      ),
    ).toBe(true);

    // Reset identity -> clears store and enrolls fresh keypair on next send
    await reporter.resetIdentity();
    expect(store.clearCount).toBe(1);
    expect(reporter.getStatus().enrolled).toBe(false);

    nowMs += 7 * 60 * 60 * 1000;
    const sentAfterReset = await reporter.maybeSendHeartbeat();
    expect(sentAfterReset).toBe(true);
    expect(http.enrollCalls).toHaveLength(2);
    expect(http.enrollCalls[1]?.publicKey).not.toBe(firstPub);
  });

  it("coalesces concurrent enrollment calls and discards stale enrollment across resetIdentity", async () => {
    let loadCalls = 0;
    let challengeCalls = 0;
    let enrollCalls = 0;
    let savedIdentity: TelemetryIdentity | null = null;
    const loadDeferred: { resolve: (value: TelemetryIdentity | null) => void } = {
      resolve: () => {
        throw new Error("loadDeferred not initialized");
      },
    };
    const enrollDeferred: {
      resolve: (value: {
        status: number;
        data: { instanceId: string; enrolledAt: string };
      }) => void;
    } = {
      resolve: () => {
        throw new Error("enrollDeferred not initialized");
      },
    };

    const slowStore: TelemetryIdentityStorePort = {
      async load() {
        loadCalls += 1;
        return new Promise<TelemetryIdentity | null>((resolve) => {
          loadDeferred.resolve = resolve;
        });
      },
      async save(identity: TelemetryIdentity) {
        savedIdentity = identity;
      },
      async clear() {
        savedIdentity = null;
      },
    };

    const slowHttp: TelemetryHttpClientPort = {
      async fetchChallenge() {
        challengeCalls += 1;
        return { challenge: "ch-slow", difficulty: 4, expiresAt: 1_900_000_000 };
      },
      async enroll() {
        enrollCalls += 1;
        if (enrollCalls === 1) {
          return new Promise<{
            status: number;
            data: { instanceId: string; enrolledAt: string };
          }>((resolve) => {
            enrollDeferred.resolve = resolve;
          });
        }
        return {
          status: 201,
          data: {
            instanceId: `fresh-${enrollCalls}`.padEnd(32, "0"),
            enrolledAt: "2026-12-30T06:01:00.000Z",
          },
        };
      },
      async postMetrics() {
        return { status: 202, ok: true };
      },
    };

    let nowMs = Date.parse("2026-12-30T06:00:00.000Z");
    const reporter = new TelemetryReporter({
      envPolicy: ACTIVE_POLICY,
      identityStore: slowStore,
      httpClient: slowHttp,
      crypto: REAL_CRYPTO,
      getEnvInfo: () => SAMPLE_ENV,
      now: () => nowMs,
    });
    reporter.setEnabled(true);

    const p1 = reporter.maybeSendHeartbeat();
    const p2 = reporter.recordError("cdp_disconnect", "CDP_LOST");

    // Both concurrent sends must share the single in-flight load/challenge/enroll.
    expect(loadCalls).toBe(1);
    loadDeferred.resolve(null);
    const deadline = Date.now() + 5_000;
    while (enrollCalls < 1) {
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for initial enroll call");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(challengeCalls).toBe(1);
    expect(enrollCalls).toBe(1);

    // Reset while enroll is in-flight -> stale enroll result must be discarded.
    await reporter.resetIdentity();
    enrollDeferred.resolve({
      status: 201,
      data: {
        instanceId: "stale".padEnd(32, "0"),
        enrolledAt: "2026-12-30T06:00:00.000Z",
      },
    });
    await Promise.all([p1, p2]);

    expect(reporter.getStatus().enrolled).toBe(false);
    expect(reporter.getStatus().instanceId).toBeNull();
    expect(savedIdentity).toBeNull();

    // Next send enrolls fresh identity cleanly.
    nowMs += 7 * 60 * 60 * 1000;
    expect(await reporter.maybeSendHeartbeat()).toBe(true);
    expect(enrollCalls).toBe(2);
    expect(reporter.getStatus().instanceId).toBe("fresh-2".padEnd(32, "0"));
  });

  it("restores persisted identity only when enabled and performs zero store I/O when disabled", async () => {
    let loadCalls = 0;
    const saved = generateEd25519Identity();
    const store: TelemetryIdentityStorePort = {
      async load() {
        loadCalls += 1;
        return { ...saved, enrolledAt: "2026-12-30T06:00:00.000Z" };
      },
      async save() {},
      async clear() {},
    };
    const http = new FakeTelemetryHttpClient();

    const offReporter = new TelemetryReporter({
      envPolicy: ACTIVE_POLICY,
      identityStore: store,
      httpClient: http,
      crypto: REAL_CRYPTO,
      getEnvInfo: () => SAMPLE_ENV,
    });
    await offReporter.loadPersistedIdentity();
    expect(loadCalls).toBe(0);
    expect(offReporter.getStatus().enrolled).toBe(false);

    offReporter.setEnabled(true);
    await offReporter.loadPersistedIdentity();
    expect(loadCalls).toBe(1);
    expect(offReporter.getStatus().enrolled).toBe(true);
    expect(offReporter.getStatus().instanceId).toBe(saved.instanceId);
  });
});

describe("仕様 08 AC-20 10 秒サンプル 5 分バッチ・重複排除・日次上限・403 自動停止", () => {
  it("flushes metrics_batch after 5 minutes and on session end, deduplicates errors, enforces daily cap, and stops on 403", async () => {
    const store = new InMemoryIdentityStore();
    const http = new FakeTelemetryHttpClient();
    let nowMs = Date.parse("2026-12-30T06:00:00.000Z");

    const reporter = new TelemetryReporter({
      envPolicy: ACTIVE_POLICY,
      identityStore: store,
      httpClient: http,
      crypto: REAL_CRYPTO,
      getEnvInfo: () => SAMPLE_ENV,
      now: () => nowMs,
      dailyLimit: 4,
    });
    reporter.setEnabled(true);

    // Buffered before 5-min window
    expect(await reporter.recordSample(makeSample(0))).toBe(false);
    expect(http.postCalls).toHaveLength(0);

    // After 5 min -> triggers batch flush (1/4)
    nowMs += TELEMETRY_BATCH_FLUSH_INTERVAL_MS;
    expect(await reporter.recordSample(makeSample(300))).toBe(true);
    expect(http.postCalls).toHaveLength(1);
    const batchBody = JSON.parse(http.postCalls[0]?.rawBody ?? "{}") as {
      eventType: string;
      samples: unknown[];
    };
    expect(batchBody.eventType).toBe("metrics_batch");
    expect(batchBody.samples).toHaveLength(2);

    // Session end flushes remaining sample (2/4)
    nowMs += 10_000;
    expect(await reporter.recordSample(makeSample(310))).toBe(false);
    expect(await reporter.flushSessionEnd()).toBe(true);
    expect(http.postCalls).toHaveLength(2);

    // Error deduplication within 10 minutes (3/4)
    expect(await reporter.recordError("webrtc_ice_failed", "ICE_TIMEOUT")).toBe(true);
    expect(await reporter.recordError("webrtc_ice_failed", "ICE_TIMEOUT")).toBe(false);
    expect(http.postCalls).toHaveLength(3);

    // After 10 min window -> sends aggregated occurrences=2 (4/4)
    nowMs += TELEMETRY_ERROR_DEDUP_WINDOW_MS;
    expect(await reporter.recordError("webrtc_ice_failed", "ICE_TIMEOUT")).toBe(true);
    const errBody = JSON.parse(http.postCalls[3]?.rawBody ?? "{}") as {
      error: { occurrences: number };
    };
    expect(errBody.error.occurrences).toBe(2);

    // 5th event in same UTC day blocked by dailyLimit=4
    expect(await reporter.maybeSendHeartbeat()).toBe(false);
    expect(http.postCalls).toHaveLength(4);

    // Next UTC day resets quota, then 403 revokes and permanently halts auto-sending
    nowMs += 24 * 60 * 60 * 1000;
    http.nextPostStatus = 403;
    expect(await reporter.maybeSendHeartbeat()).toBe(false);
    expect(reporter.getStatus().revoked).toBe(true);
    expect(reporter.isEffectiveEnabled()).toBe(false);

    const callsAfterRevoke = http.postCalls.length;
    await reporter.recordError("cdp_disconnect", "CDP_LOST");
    expect(http.postCalls.length).toBe(callsAfterRevoke);
  });

  it("backs off temporarily after HTTP 429 and resumes after cooldown", async () => {
    const store = new InMemoryIdentityStore();
    const http = new FakeTelemetryHttpClient();
    let nowMs = Date.parse("2026-12-30T06:00:00.000Z");

    const reporter = new TelemetryReporter({
      envPolicy: ACTIVE_POLICY,
      identityStore: store,
      httpClient: http,
      crypto: REAL_CRYPTO,
      getEnvInfo: () => SAMPLE_ENV,
      now: () => nowMs,
    });
    reporter.setEnabled(true);

    http.nextPostStatus = 429;
    expect(await reporter.maybeSendHeartbeat()).toBe(false);
    expect(http.postCalls).toHaveLength(1);

    // During 15-min backoff window, subsequent events are dropped without hitting HTTP.
    nowMs += 5 * 60 * 1000;
    expect(await reporter.recordError("cdp_disconnect", "CDP_LOST")).toBe(false);
    expect(http.postCalls).toHaveLength(1);

    // After backoff expires, sending resumes.
    nowMs += 11 * 60 * 1000;
    http.nextPostStatus = 202;
    expect(await reporter.recordError("cdp_disconnect", "CDP_LOST_AFTER_BACKOFF")).toBe(true);
    expect(http.postCalls).toHaveLength(2);
  });
});

describe("仕様 08 AC-21 テレメトリ送信器の fail-open・非ブロッキング PoW", () => {
  it("never throws on network failure", async () => {
    const store = new InMemoryIdentityStore();
    const http = new FakeTelemetryHttpClient();
    http.throwOnPost = true;

    const reporter = new TelemetryReporter({
      envPolicy: ACTIVE_POLICY,
      identityStore: store,
      httpClient: http,
      crypto: REAL_CRYPTO,
      getEnvInfo: () => SAMPLE_ENV,
    });
    reporter.setEnabled(true);

    await expect(reporter.maybeSendHeartbeat()).resolves.toBe(false);
  });

  it("rejects excessive PoW difficulty, yields to the event loop, and honors iteration/time caps", async () => {
    expect(await solvePowChallenge("ch", TELEMETRY_POW_MAX_DIFFICULTY + 1)).toBeNull();
    expect(await solvePowChallenge("ch", 28)).toBeNull();

    let yielded = false;
    const timer = setImmediate(() => {
      yielded = true;
    });
    const nonce = await solvePowChallenge("yield-test", 8, {
      chunkSize: 1,
      maxIterations: 10_000,
    });
    clearImmediate(timer);
    expect(nonce).not.toBeNull();
    expect(yielded).toBe(true);

    expect(await solvePowChallenge("cap-test", 20, { maxIterations: 3, chunkSize: 1 })).toBeNull();
    expect(
      await solvePowChallenge("time-test", 20, {
        maxIterations: 5_000_000,
        chunkSize: 1,
        maxDurationMs: 1,
      }),
    ).toBeNull();
  });
});

describe("仕様 08 AC-22 テレメトリ送信器のプレビュー生成（外部非送信）", () => {
  it("generates preview without HTTP calls", () => {
    const store = new InMemoryIdentityStore();
    const http = new FakeTelemetryHttpClient();

    const reporter = new TelemetryReporter({
      envPolicy: ACTIVE_POLICY,
      identityStore: store,
      httpClient: http,
      crypto: REAL_CRYPTO,
      getEnvInfo: () => SAMPLE_ENV,
    });
    reporter.setEnabled(true);

    const preview = reporter.buildPreview();
    expect(preview.schemaVersion).toBe(1);
    expect(preview.eventType).toBe("heartbeat");
    expect(http.challengeCalls).toBe(0);
    expect(http.enrollCalls).toHaveLength(0);
    expect(http.postCalls).toHaveLength(0);
  });
});

describe("仕様 09 AC-12 TELEMETRY_REPORTING_ENABLED / TELEMETRY_ENDPOINT_URL / DO_NOT_TRACK 環境変数パース", () => {
  it("enforces forcedOff on DO_NOT_TRACK=1, false/0, or non-https/empty endpoint URL", () => {
    expect(
      parseServerEnv({
        DO_NOT_TRACK: "1",
        TELEMETRY_ENDPOINT_URL: "https://telemetry.example.workers.dev",
      }).telemetryReportingForcedOffReason,
    ).toBe("do_not_track");

    expect(
      parseServerEnv({
        TELEMETRY_REPORTING_ENABLED: "false",
        TELEMETRY_ENDPOINT_URL: "https://telemetry.example.workers.dev",
      }).telemetryReportingForcedOffReason,
    ).toBe("env_disabled");

    expect(
      parseServerEnv({
        TELEMETRY_ENDPOINT_URL: "",
      }).telemetryReportingForcedOffReason,
    ).toBe("no_endpoint");

    expect(
      parseServerEnv({
        TELEMETRY_ENDPOINT_URL: "http://insecure.example.com",
      }).telemetryReportingForcedOffReason,
    ).toBe("no_endpoint");

    const defaultEnv = parseServerEnv({});
    expect(defaultEnv.telemetryReportingForcedOff).toBe(false);
    expect(defaultEnv.telemetryEndpointUrl).toBe(
      "https://tesroid-telemetry-worker.rtentx.workers.dev/",
    );

    const okEnv = parseServerEnv({
      TELEMETRY_ENDPOINT_URL: "https://telemetry.example.workers.dev",
    });
    expect(okEnv.telemetryReportingForcedOff).toBe(false);
    expect(okEnv.telemetryEndpointUrl).toBe("https://telemetry.example.workers.dev/");
  });
});
