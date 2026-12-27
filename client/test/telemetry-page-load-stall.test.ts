import { CHANNEL_ID, decodeTelemetryFrame, type TelemetryEventInput } from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import { detectPageNavigationType } from "../src/observability/playback-stall-watcher.js";
import { ClientTelemetryReporter } from "../src/observability/telemetry-client.js";
import { FakeClock, FakeWsTransport } from "./helpers/ui-harness.js";

function collectEvents(transport: FakeWsTransport): TelemetryEventInput[] {
  const events: TelemetryEventInput[] = [];
  for (const frame of transport.sentFrames) {
    if (frame[0] === CHANNEL_ID.TELEMETRY) {
      events.push(...decodeTelemetryFrame(frame).events);
    }
  }
  return events;
}

describe("仕様 08 AC-13 network/page_load および pacer/playback_stall の既存テレメトリ統合", () => {
  it("emits network/page_load and pacer/playback_stall start/end (>= 2000 ms) over WS 0x15 when enabled", () => {
    const clock = new FakeClock(1_700_000_000_000);
    const transport = new FakeWsTransport();
    transport.status = "CONNECTED";
    const reporter = new ClientTelemetryReporter({
      transport,
      clock,
      navigationTypeProvider: () => "reload",
    });

    reporter.setEnabled(true);
    reporter.noteFrameRendered();
    clock.advanceBy(2_500);
    reporter.noteFrameRendered();
    reporter.flush();

    const events = collectEvents(transport);
    expect(events.find((e) => e.category === "network" && e.event === "page_load")?.data).toEqual({
      navigation: "reload",
    });

    const stalls = events.filter((e) => e.category === "pacer" && e.event === "playback_stall");
    expect(stalls).toHaveLength(2);
    expect(stalls[0]?.data).toEqual({ phase: "start" });
    expect(stalls[1]?.data?.phase).toBe("end");
    expect(Number(stalls[1]?.data?.durationMs)).toBeGreaterThanOrEqual(2_000);
    reporter.dispose();
  });

  it("records and sends nothing over WS 0x15 when telemetry is disabled", () => {
    const clock = new FakeClock(1_700_000_000_000);
    const transport = new FakeWsTransport();
    transport.status = "CONNECTED";
    const reporter = new ClientTelemetryReporter({
      transport,
      clock,
      navigationTypeProvider: () => "navigate",
    });

    reporter.noteFrameRendered();
    clock.advanceBy(3_000);
    reporter.noteFrameRendered();
    reporter.flush();

    expect(transport.sentFrames).toHaveLength(0);
    reporter.dispose();
  });

  it("suppresses false playback_stall events across standby/sleep gaps after resetPlaybackStall()", () => {
    const clock = new FakeClock(1_700_000_000_000);
    const transport = new FakeWsTransport();
    transport.status = "CONNECTED";
    const reporter = new ClientTelemetryReporter({
      transport,
      clock,
      navigationTypeProvider: () => "navigate",
    });

    reporter.setEnabled(true);
    reporter.noteFrameRendered();
    reporter.resetPlaybackStall();
    clock.advanceBy(3_000);
    reporter.noteFrameRendered();
    reporter.flush();

    const stalls = collectEvents(transport).filter(
      (e) => e.category === "pacer" && e.event === "playback_stall",
    );
    expect(stalls).toHaveLength(0);
    reporter.dispose();
  });

  it("reads navigation type when globalThis.performance is exposed via a getter accessor", () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "performance");
    Object.defineProperty(globalThis, "performance", {
      get: () => ({ getEntriesByType: () => [{ type: "reload" }] }),
      configurable: true,
    });
    try {
      expect(detectPageNavigationType()).toBe("reload");
    } finally {
      if (originalDescriptor !== undefined) {
        Object.defineProperty(globalThis, "performance", originalDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).performance;
      }
    }
  });
});
