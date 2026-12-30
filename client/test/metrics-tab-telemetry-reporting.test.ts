import type { TelemetryReportingStatus, TelemetryReportPayload } from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import type { RestApiClientPort } from "../src/transport/ports.js";
import { createHarness } from "./helpers/ui-harness.js";

function makeStatus(overrides?: Partial<TelemetryReportingStatus>): TelemetryReportingStatus {
  return {
    enabled: false,
    consentDecided: true,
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
}

describe("仕様 07 AC-35 品質メトリクスタブの匿名テレメトリ送信 UI（ON/OFF・プレビュー・匿名 ID リセット）", () => {
  it("loads server status, toggles opt-in, renders non-sending JSON preview, and resets anonymous ID with 2-tap confirm", async () => {
    const h = createHarness();
    const rest: RestApiClientPort = h.rest;
    let currentStatus = makeStatus();
    const toggleCalls: boolean[] = [];
    let previewCalls = 0;
    let resetCalls = 0;

    rest.getTelemetryReportingStatus = async () => ({
      ok: true,
      status: 200,
      data: currentStatus,
    });
    rest.setTelemetryReportingEnabled = async (enabled: boolean) => {
      toggleCalls.push(enabled);
      currentStatus = makeStatus({
        enabled,
        effectiveEnabled: enabled,
        enrolled: enabled,
        instanceId: enabled ? "abcdef1234567890abcdef1234567890" : null,
      });
      return { ok: true, status: 200, data: currentStatus };
    };
    rest.getTelemetryReportingPreview = async () => {
      previewCalls += 1;
      return { ok: true, status: 200, data: SAMPLE_PREVIEW };
    };
    rest.resetTelemetryReportingId = async () => {
      resetCalls += 1;
      currentStatus = makeStatus({
        enabled: currentStatus.enabled,
        effectiveEnabled: currentStatus.enabled,
        enrolled: false,
        instanceId: null,
      });
      return { ok: true, status: 200, data: currentStatus };
    };

    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "metrics" });
    await flushMicrotasks();

    const toggleBtn = h.settingsModalRoot.querySelector(
      '[data-action="settings-toggle-telemetry-reporting"]',
    ) as HTMLButtonElement | null;
    expect(toggleBtn?.textContent).toBe("匿名送信: OFF");
    expect(toggleBtn?.disabled).toBe(false);

    // Toggle ON -> persists via server API
    toggleBtn?.click();
    await flushMicrotasks();
    expect(toggleCalls).toEqual([true]);
    const toggleBtnAfter = h.settingsModalRoot.querySelector(
      '[data-action="settings-toggle-telemetry-reporting"]',
    ) as HTMLButtonElement | null;
    expect(toggleBtnAfter?.textContent).toBe("匿名送信: ON");

    // Preview button -> renders formatted JSON inline
    const previewBtn = h.settingsModalRoot.querySelector(
      '[data-action="settings-preview-telemetry-reporting"]',
    ) as HTMLButtonElement | null;
    previewBtn?.click();
    await flushMicrotasks();
    expect(previewCalls).toBe(1);
    const previewEl = h.settingsModalRoot.querySelector(
      '[data-testid="telemetry-reporting-preview"]',
    );
    expect(previewEl?.textContent).toContain('"schemaVersion": 1');
    expect(previewEl?.textContent).toContain('"appVersion": "3.0.0"');

    // Reset ID requires 2-tap confirmation (no window.confirm)
    const resetBtn1 = h.settingsModalRoot.querySelector(
      '[data-action="settings-reset-telemetry-id"]',
    ) as HTMLButtonElement | null;
    resetBtn1?.click();
    await flushMicrotasks();
    expect(resetCalls).toBe(0);
    const resetBtn2 = h.settingsModalRoot.querySelector(
      '[data-action="settings-reset-telemetry-id"]',
    ) as HTMLButtonElement | null;
    expect(resetBtn2?.textContent).toBe("もう一度タップして確定");
    resetBtn2?.click();
    await flushMicrotasks();
    expect(resetCalls).toBe(1);
  });

  it("disables toggle and shows DO_NOT_TRACK notice when forcedOff by environment", async () => {
    const h = createHarness();
    const rest: RestApiClientPort = h.rest;
    rest.getTelemetryReportingStatus = async () => ({
      ok: true,
      status: 200,
      data: makeStatus({ forcedOff: true, forcedOffReason: "do_not_track" }),
    });

    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.openModal({ kind: "settings", activeTab: "metrics" });
    await flushMicrotasks();

    const toggleBtn = h.settingsModalRoot.querySelector(
      '[data-action="settings-toggle-telemetry-reporting"]',
    ) as HTMLButtonElement | null;
    expect(toggleBtn?.disabled).toBe(true);
    expect(toggleBtn?.textContent).toBe("環境変数で停止");

    const note = h.settingsModalRoot.querySelector('[data-testid="telemetry-reporting-note"]');
    expect(note?.textContent).toContain("DO_NOT_TRACK=1");
  });

  it("disables toggle and reset-id buttons in SECONDARY read-only mode", async () => {
    const h = createHarness();
    const rest: RestApiClientPort = h.rest;
    rest.getTelemetryReportingStatus = async () => ({
      ok: true,
      status: 200,
      data: makeStatus({ enabled: false }),
    });

    await h.store.bootstrap();
    await h.store.loginSecondaryPin("1234");
    h.authenticateWs("SECONDARY_STREAMING");

    h.store.openModal({ kind: "settings", activeTab: "metrics" });
    await flushMicrotasks();

    const toggleBtn = h.settingsModalRoot.querySelector(
      '[data-action="settings-toggle-telemetry-reporting"]',
    ) as HTMLButtonElement | null;
    const resetBtn = h.settingsModalRoot.querySelector(
      '[data-action="settings-reset-telemetry-id"]',
    ) as HTMLButtonElement | null;
    expect(toggleBtn?.disabled).toBe(true);
    expect(resetBtn?.disabled).toBe(true);
  });
});
