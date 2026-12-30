import { describe, expect, it } from "vitest";
import {
  buildTelemetryReportPayload,
  normalizeErrorCode,
  normalizeStackTopFrame,
  TELEMETRY_MAX_PAYLOAD_BYTES,
  TELEMETRY_MAX_SAMPLES_PER_BATCH,
  type TelemetryReportEnvInfo,
  type TelemetryReportSample,
} from "../src/telemetry/index.js";

const BASE_ENV: TelemetryReportEnvInfo = {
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

function makeSample(index: number): TelemetryReportSample {
  return {
    ts: new Date(Date.parse("2026-12-30T06:00:00.000Z") + index * 10_000).toISOString(),
    transportPath: "webrtc_relay_p2p",
    streamingState: "LIVE",
    fps: 59.4,
    minFps: 48.2,
    rttMs: 28.5,
    bitrateKbps: 2_400,
    droppedFrames: 1,
    decoderErrors: 0,
    signedDriftMs: -2.1,
    playbackStallCount: 0,
  };
}

describe("仕様 08 AC-18 匿名テレメトリ allowlist 再構成・PII 除去・32 KiB / 60 サンプル上限", () => {
  it("strips forbidden extra fields via allowlist reconstruction", () => {
    const dirtyEnv = {
      ...BASE_ENV,
      publicOrigin: "private.internal.local:9001",
      pin: "987654",
      token: "secret-bearer-token",
      cookie: "tesroid_session=abc",
      turnCredential: "turn-secret",
      clientIp: "203.0.113.50",
    } as TelemetryReportEnvInfo;

    const dirtySample = {
      ...makeSample(0),
      chromeUrl: "internal.corp.local/secret-page",
      pageTitle: "Private Banking",
      frameData: "base64-jpeg-bytes",
    } as TelemetryReportSample;

    const { payload, rawJson, byteLength } = buildTelemetryReportPayload({
      eventId: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
      eventType: "metrics_batch",
      sentAtIso: "2026-12-30T06:05:00.000Z",
      env: dirtyEnv,
      samples: [dirtySample],
    });

    expect(payload.schemaVersion).toBe(1);
    expect(payload.eventId).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(byteLength).toBeLessThanOrEqual(TELEMETRY_MAX_PAYLOAD_BYTES);

    for (const forbidden of [
      "private.internal.local",
      "987654",
      "secret-bearer-token",
      "tesroid_session",
      "turn-secret",
      "203.0.113.50",
      "internal.corp.local",
      "Private Banking",
      "base64-jpeg-bytes",
    ]) {
      expect(rawJson).not.toContain(forbidden);
    }
  });

  it("normalizes stackTopFrame to in-repo relative path + line only", () => {
    const stack = [
      "Error: connection dropped for 203.0.113.50",
      "    at WebRtcSession.onIce (/workspace/tesroid/server/src/domains/streaming/webrtc-session.ts:142:17)",
      "    at processTicksAndRejections (node:internal/process/task_queues:95:5)",
    ].join("\n");

    expect(normalizeStackTopFrame(stack)).toBe(
      "server/src/domains/streaming/webrtc-session.ts:142",
    );
    expect(
      normalizeStackTopFrame(
        "Error: external only\n    at /usr/lib/node_modules/foo/index.js:10:2",
      ),
    ).toBeUndefined();
    expect(
      normalizeStackTopFrame("Error: traversal\n    at server/src/../../etc/passwd:1:1"),
    ).toBeUndefined();
  });

  it("caps metrics_batch at 60 samples and normalizes error codes", () => {
    const manySamples = Array.from({ length: 85 }, (_, i) => makeSample(i));
    const { payload, byteLength } = buildTelemetryReportPayload({
      eventId: "11111111-2222-3333-4444-555555555555",
      eventType: "metrics_batch",
      sentAtIso: "2026-12-30T06:20:00.000Z",
      env: BASE_ENV,
      samples: manySamples,
    });

    expect(payload.samples).toHaveLength(TELEMETRY_MAX_SAMPLES_PER_BATCH);
    // Keeps the newest 60 samples (indices 25..84)
    expect(payload.samples?.[0]?.ts).toBe(makeSample(25).ts);
    expect(byteLength).toBeLessThanOrEqual(TELEMETRY_MAX_PAYLOAD_BYTES);

    expect(normalizeErrorCode("ice_failed:203.0.113.1")).toBe("ICE_FAILED");
    expect(normalizeErrorCode("ice_failed:[2001:db8::1]:443")).toBe("ICE_FAILED");
    expect(normalizeErrorCode("connect_failed:https://secret.example.com/path")).toBe(
      "CONNECT_FAILED",
    );
    expect(normalizeErrorCode("dns_fail_my-nas.internal.local:9001")).toBe("DNS_FAIL");
    expect(normalizeErrorCode("203.0.113.1")).toBe("UNKNOWN_ERROR");
    expect(normalizeErrorCode("   ")).toBe("UNKNOWN_ERROR");
  });
});
