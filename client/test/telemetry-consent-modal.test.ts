import type { TelemetryReportingStatus, TelemetryReportPayload } from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import type { RestApiClientPort } from "../src/transport/ports.js";
import { createHarness } from "./helpers/ui-harness.js";

function makeStatus(overrides?: Partial<TelemetryReportingStatus>): TelemetryReportingStatus {
  return {
    enabled: false,
    consentDecided: false,
    effectiveEnabled: false,
    forcedOff: false,
    forcedOffReason: null,
    enrolled: false,
    instanceId: null,
    revoked: false,
    bufferedSamples: 0,
    dailySentCount: 0,
    dailyLimit: 400,
    ...overrides,
  };
}

const SAMPLE_PREVIEW: TelemetryReportPayload = {
  schemaVersion: 1,
  eventId: "11111111-2222-3333-4444-555555555555",
  eventType: "heartbeat",
  sentAt: "2026-12-30T06:00:00.000Z",
  env: {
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
  },
};

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("仕様 07 AC-36 v3 初回接続時の匿名テレメトリ協力依頼モーダル", () => {
  it("opens consent modal on first PRIMARY connection when undecided, shows preview, and saves ON", async () => {
    const h = createHarness();
    const rest: RestApiClientPort = h.rest;
    const savedValues: boolean[] = [];
    let previewCalls = 0;

    rest.getTelemetryReportingStatus = async () => ({
      ok: true,
      status: 200,
      data: makeStatus({ consentDecided: false, enabled: false }),
    });
    rest.setTelemetryReportingEnabled = async (enabled: boolean) => {
      savedValues.push(enabled);
      return {
        ok: true,
        status: 200,
        data: makeStatus({
          enabled,
          consentDecided: true,
          effectiveEnabled: enabled,
        }),
      };
    };
    rest.getTelemetryReportingPreview = async () => {
      previewCalls += 1;
      return { ok: true, status: 200, data: SAMPLE_PREVIEW };
    };

    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");
    await flushMicrotasks();

    expect(h.store.getState().activeModal).toEqual({ kind: "telemetry_consent" });
    const modal = h.appModalRoot.querySelector('[data-testid="modal-telemetry_consent"]');
    expect(modal).not.toBeNull();
    expect(modal?.textContent).toContain("収集する情報");
    expect(modal?.textContent).toContain("収集しない情報と注意点");
    expect(modal?.textContent).toContain("DO_NOT_TRACK=1");

    // Backdrop click does NOT close consent modal without explicit decision
    const backdrop = h.appModalRoot.querySelector(
      '[data-testid="modal-backdrop-telemetry_consent"]',
    ) as HTMLElement | null;
    backdrop?.click();
    await flushMicrotasks();
    expect(h.store.getState().activeModal).toEqual({ kind: "telemetry_consent" });

    // Non-sending preview toggle works inline
    const previewBtn = h.appModalRoot.querySelector(
      '[data-action="telemetry-consent-preview"]',
    ) as HTMLButtonElement | null;
    previewBtn?.click();
    await flushMicrotasks();
    expect(previewCalls).toBe(1);
    const previewEl = h.appModalRoot.querySelector('[data-testid="telemetry-consent-preview"]');
    expect(previewEl?.textContent).toContain('"schemaVersion": 1');

    // Accept (ON) persists via PUT and closes modal
    const acceptBtn = h.appModalRoot.querySelector(
      '[data-action="telemetry-consent-accept"]',
    ) as HTMLButtonElement | null;
    acceptBtn?.click();
    await flushMicrotasks();
    expect(savedValues).toEqual([true]);
    expect(h.store.getState().activeModal).toEqual({ kind: "none" });
  });

  it("saves OFF and closes modal when user declines cooperation", async () => {
    const h = createHarness();
    const rest: RestApiClientPort = h.rest;
    const savedValues: boolean[] = [];

    rest.getTelemetryReportingStatus = async () => ({
      ok: true,
      status: 200,
      data: makeStatus({ consentDecided: false, enabled: false }),
    });
    rest.setTelemetryReportingEnabled = async (enabled: boolean) => {
      savedValues.push(enabled);
      return {
        ok: true,
        status: 200,
        data: makeStatus({ enabled, consentDecided: true, effectiveEnabled: enabled }),
      };
    };

    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");
    await flushMicrotasks();

    expect(h.store.getState().activeModal).toEqual({ kind: "telemetry_consent" });
    const declineBtn = h.appModalRoot.querySelector(
      '[data-action="telemetry-consent-decline"]',
    ) as HTMLButtonElement | null;
    declineBtn?.click();
    await flushMicrotasks();

    expect(savedValues).toEqual([false]);
    expect(h.store.getState().activeModal).toEqual({ kind: "none" });
  });

  it("does not open consent modal when already decided, forcedOff, or SECONDARY role", async () => {
    // 1. Already decided
    const h1 = createHarness();
    const rest1: RestApiClientPort = h1.rest;
    rest1.getTelemetryReportingStatus = async () => ({
      ok: true,
      status: 200,
      data: makeStatus({ consentDecided: true, enabled: false }),
    });
    await h1.store.bootstrap();
    await h1.store.loginPrimaryPin("1234");
    h1.authenticateWs("PRIMARY");
    await flushMicrotasks();
    expect(h1.store.getState().activeModal).toEqual({ kind: "none" });

    // 2. Forced off by DO_NOT_TRACK=1
    const h2 = createHarness();
    const rest2: RestApiClientPort = h2.rest;
    rest2.getTelemetryReportingStatus = async () => ({
      ok: true,
      status: 200,
      data: makeStatus({
        consentDecided: false,
        forcedOff: true,
        forcedOffReason: "do_not_track",
      }),
    });
    await h2.store.bootstrap();
    await h2.store.loginPrimaryPin("1234");
    h2.authenticateWs("PRIMARY");
    await flushMicrotasks();
    expect(h2.store.getState().activeModal).toEqual({ kind: "none" });

    // 3. Secondary read-only role
    const h3 = createHarness();
    const rest3: RestApiClientPort = h3.rest;
    let statusCalls = 0;
    rest3.getTelemetryReportingStatus = async () => {
      statusCalls += 1;
      return {
        ok: true,
        status: 200,
        data: makeStatus({ consentDecided: false }),
      };
    };
    await h3.store.bootstrap();
    await h3.store.loginSecondaryPin("1234");
    h3.authenticateWs("SECONDARY_STREAMING");
    await flushMicrotasks();
    expect(statusCalls).toBe(0);
    expect(h3.store.getState().activeModal).toEqual({ kind: "none" });
  });

  it("preserves receiver `this` when invoking prototype-defined getTelemetryReportingStatus", async () => {
    class ProtoStatusRestClient {
      private readonly marker = "bound-ok";

      async getTelemetryReportingStatus() {
        if (this.marker !== "bound-ok") {
          throw new TypeError("Missing receiver binding");
        }
        return {
          ok: true as const,
          status: 200,
          data: makeStatus({ consentDecided: false, enabled: false }),
        };
      }
    }

    const h = createHarness();
    // Attach the unbound prototype method directly, matching FetchRestApiClient.
    Object.assign(h.rest, {
      getTelemetryReportingStatus: ProtoStatusRestClient.prototype.getTelemetryReportingStatus,
      marker: "bound-ok",
    });

    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");
    await flushMicrotasks();

    expect(h.store.getState().activeModal).toEqual({ kind: "telemetry_consent" });
  });
});
