import * as fs from "node:fs/promises";
import type { MetricsSummary } from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import {
  computeCpuUsagePercent,
  parseProcStatCpuLine,
  type SystemCpuProbePort,
} from "../../src/infra/system-cpu-probe.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import { INTERNAL_RELAY_HEADER } from "../../src/interfaces/transport/webrtc-relay-client.js";
import {
  decodeBodyJson,
  FakeRelayServer,
  makeFakeBrowser,
  makeFakeEncoder,
  makeRelayEnv,
  makeTempDir,
  waitForCondition,
} from "../helpers/fake-relay.js";
import { FakeClock } from "../helpers/fakes.js";

const tempDirs: string[] = [];
const relayServers: FakeRelayServer[] = [];

afterEach(async () => {
  while (relayServers.length > 0) {
    const server = relayServers.pop();
    if (server !== undefined) {
      await server.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("仕様 08 AC-14 GET /api/metrics/summary のオンデマンドサーバー CPU 診断・リレー経路判定・偽装拒否", () => {
  it("computes CPU usage percentage strictly from /proc/stat deltas and returns null on first or invalid input", () => {
    const first = parseProcStatCpuLine("cpu  100 0 50 850 0 0 0 0 0 0\ncpu0 50 0 25 425");
    const second = parseProcStatCpuLine("cpu  150 0 100 950 0 0 0 0 0 0\ncpu0 75 0 50 475");

    expect(first).toEqual({ total: 1000, idle: 850 });
    expect(second).toEqual({ total: 1200, idle: 950 });
    expect(computeCpuUsagePercent(null, first)).toBeNull();
    expect(computeCpuUsagePercent(first, second)).toBe(50);
    expect(computeCpuUsagePercent(second, first)).toBeNull();
    expect(parseProcStatCpuLine("invalid header")).toBeNull();
    expect(parseProcStatCpuLine("cpu  10 20")).toBeNull();
  });

  it("returns server CPU diagnostics with requestViaRelay=false directly (even with spoofed header) and true only via internal relay without leaking secrets", async () => {
    const relayToken = "relay-secret-ac14-token";
    const relay = await FakeRelayServer.start(relayServers);
    const dataDir = await makeTempDir("tesroid-metrics-ac14-", tempDirs);
    const cpuProbe: SystemCpuProbePort = {
      sample: () => ({ cpuUsagePercent: 24.5, loadAvg1m: 1.25, cpuCores: 8 }),
    };

    const container = createAppContainer(makeRelayEnv(dataDir, "both", relay.wsUrl, relayToken), {
      clock: new FakeClock(),
      browser: makeFakeBrowser(),
      encoder: makeFakeEncoder(),
    });
    await container.coordinator.initialize();
    await container.coordinator.completeSetup({ pin: "1234" });
    const app = createHttpServer(container, { cpuProbe });

    try {
      await waitForCondition(() => relay.connections.length === 1);

      const direct = await app.inject({
        method: "GET",
        url: "/api/metrics/summary",
        remoteAddress: "127.0.0.1",
      });
      expect(direct.statusCode).toBe(200);
      const directBody = direct.json<MetricsSummary>();
      expect(directBody.server).toEqual({
        cpuUsagePercent: 24.5,
        loadAvg1m: 1.25,
        cpuCores: 8,
        requestViaRelay: false,
      });

      const spoofed = await app.inject({
        method: "GET",
        url: "/api/metrics/summary",
        remoteAddress: "127.0.0.1",
        headers: { [INTERNAL_RELAY_HEADER]: "spoofed-value" },
      });
      expect(spoofed.statusCode).toBe(200);
      expect(spoofed.json<MetricsSummary>().server?.requestViaRelay).toBe(false);

      const login = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        remoteAddress: "127.0.0.1",
        payload: { pin: "1234" },
      });
      expect(login.statusCode).toBe(200);
      const token = login.json<{ token: string }>().token;

      const relaySpoofed = await relay.sendRpc({
        type: "http_request",
        id: "ac14-metrics-1",
        method: "GET",
        url: "/api/metrics/summary",
        headers: {
          authorization: `Bearer ${token}`,
          [INTERNAL_RELAY_HEADER]: "external-spoof",
        },
        clientIp: "203.0.113.10",
      });
      expect(relaySpoofed.statusCode).toBe(200);
      const relaySummary = decodeBodyJson<MetricsSummary>(relaySpoofed);
      expect(relaySummary.server).toEqual({
        cpuUsagePercent: 24.5,
        loadAvg1m: 1.25,
        cpuCores: 8,
        requestViaRelay: true,
      });

      const rawRelayJson = JSON.stringify(relaySummary);
      expect(rawRelayJson).not.toContain(relayToken);
      expect(rawRelayJson).not.toContain(INTERNAL_RELAY_HEADER);
      expect(rawRelayJson).not.toContain("203.0.113.10");
      expect(rawRelayJson).not.toContain(relay.wsUrl);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});
