import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TELEMETRY_POW_MAX_DIFFICULTY } from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/index.js";
import {
  generateEd25519Identity,
  NodeAtomicJsonStore,
  NodeTelemetryHttpClient,
  NodeTelemetryIdentityStore,
  NodeTelemetryReportingConfigStore,
  parseServerEnv,
  verifyTelemetrySignature,
} from "../../src/infra/index.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-telemetry-p2-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("仕様 08 AC-19 匿名 ID の 0600 永続化と HTTP ワイヤープロトコルヘッダー送信", () => {
  it("persists identity with 0600 permissions and config store defaults to false", async () => {
    const dir = await makeTempDir();
    const store = new NodeAtomicJsonStore();
    const idPath = path.join(dir, "telemetry-identity.json");
    const cfgPath = path.join(dir, "telemetry-reporting.json");

    const idStore = new NodeTelemetryIdentityStore({ store, filePath: idPath });
    const cfgStore = new NodeTelemetryReportingConfigStore({ store, filePath: cfgPath });

    expect(await idStore.load()).toBeNull();
    expect(await cfgStore.loadEnabled()).toBe(false);
    expect(await cfgStore.loadConfig()).toEqual({ enabled: false, consentDecided: false });

    const generated = generateEd25519Identity();
    const sampleIdentity = {
      ...generated,
      enrolledAt: "2026-12-30T06:00:00.000Z",
    };
    await idStore.save(sampleIdentity);
    const stat = await fs.stat(idPath);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(await idStore.load()).toEqual(sampleIdentity);

    await idStore.clear();
    expect(await idStore.load()).toBeNull();

    await cfgStore.saveEnabled(true);
    expect(await cfgStore.loadEnabled()).toBe(true);
    expect(await cfgStore.loadConfig()).toEqual({ enabled: true, consentDecided: true });
    await cfgStore.saveEnabled(false);
    expect(await cfgStore.loadEnabled()).toBe(false);
    expect(await cfgStore.loadConfig()).toEqual({ enabled: false, consentDecided: true });
  });

  it("sends wire-protocol headers for challenge, enroll, and signed metrics", async () => {
    const recordedRequests: Array<{ url: string; method: string; headers: Headers; body: string }> =
      [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : "";
      recordedRequests.push({ url, method: init?.method ?? "GET", headers, body });

      if (url.endsWith("/v1/challenge")) {
        return new Response(
          JSON.stringify({ challenge: "abc123", difficulty: 8, expiresAt: 1_900_000_000 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/enroll")) {
        return new Response(
          JSON.stringify({ instanceId: "b".repeat(32), enrolledAt: "2026-12-30T06:00:00.000Z" }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 202 });
    };

    const client = new NodeTelemetryHttpClient({
      endpointUrl: "https://telemetry.example.workers.dev/",
      fetchFn: fakeFetch,
    });

    const ch = await client.fetchChallenge();
    expect(ch?.challenge).toBe("abc123");

    const enroll = await client.enroll({
      challenge: "abc123",
      nonce: "42",
      publicKey: "pub",
      appVersion: "3.0.0",
    });
    expect(enroll.status).toBe(201);
    expect(enroll.data?.instanceId).toBe("b".repeat(32));

    const post = await client.postMetrics({
      instanceId: "b".repeat(32),
      timestampSec: 1_767_078_000,
      signature: "sig-xyz",
      rawBody: '{"schemaVersion":1}',
    });
    expect(post).toEqual({ status: 202, ok: true });
    expect(recordedRequests[2]?.headers.get("x-instance-id")).toBe("b".repeat(32));
    expect(recordedRequests[2]?.headers.get("x-timestamp")).toBe("1767078000");
    expect(recordedRequests[2]?.headers.get("x-signature")).toBe("sig-xyz");
    expect(recordedRequests[2]?.headers.get("user-agent")).toBe("Tesroid");
  });
});

describe("仕様 08 AC-21 HTTP クライアントの fail-open 挙動と過大 PoW difficulty 拒否", () => {
  it("fails open on network errors", async () => {
    const failingClient = new NodeTelemetryHttpClient({
      endpointUrl: "https://telemetry.example.workers.dev",
      fetchFn: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(await failingClient.fetchChallenge()).toBeNull();
    expect(
      await failingClient.enroll({
        challenge: "c",
        nonce: "0",
        publicKey: "p",
        appVersion: "3.0.0",
      }),
    ).toEqual({
      status: 0,
      data: null,
    });
    expect(
      await failingClient.postMetrics({
        instanceId: "i",
        timestampSec: 1,
        signature: "s",
        rawBody: "{}",
      }),
    ).toEqual({ status: 0, ok: false });
  });

  it("rejects challenges whose difficulty exceeds TELEMETRY_POW_MAX_DIFFICULTY", async () => {
    const highDiffClient = new NodeTelemetryHttpClient({
      endpointUrl: "https://telemetry.example.workers.dev",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            challenge: "too-hard",
            difficulty: TELEMETRY_POW_MAX_DIFFICULTY + 1,
            expiresAt: 1_900_000_000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(await highDiffClient.fetchChallenge()).toBeNull();
  });
});

describe("仕様 08 AC-22 匿名テレメトリ HTTP API 認証境界・プレビュー非送信・エンドツーエンド署名送信", () => {
  it("rejects unauthenticated external access with 401 and serves loopback status/toggle/preview/reset", async () => {
    const dir = await makeTempDir();
    let fetchCount = 0;
    let enrolledPubKey = "";
    const capturedMetricHeaders: Headers[] = [];
    let lastMetricBody = "";

    const fakeFetch: typeof fetch = async (input, init) => {
      fetchCount += 1;
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/challenge")) {
        return new Response(
          JSON.stringify({ challenge: "live-ch", difficulty: 8, expiresAt: 1_900_000_000 }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/enroll")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { publicKey: string };
        enrolledPubKey = parsed.publicKey;
        return new Response(
          JSON.stringify({ instanceId: "c".repeat(32), enrolledAt: "2026-12-30T06:00:00.000Z" }),
          { status: 201 },
        );
      }
      capturedMetricHeaders.push(new Headers(init?.headers));
      lastMetricBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    };

    const env = parseServerEnv({
      DATA_DIR: dir,
      TELEMETRY_ENDPOINT_URL: "https://telemetry.example.workers.dev",
    });
    const container = createAppContainer(env, {
      telemetryHttpClient: new NodeTelemetryHttpClient({
        endpointUrl: "https://telemetry.example.workers.dev",
        fetchFn: fakeFetch,
      }),
    });
    const app = createHttpServer(container);

    try {
      // External IP without Bearer token -> 401
      const extStatus = await app.inject({
        method: "GET",
        url: "/api/telemetry/reporting/status",
        remoteAddress: "203.0.113.10",
      });
      expect(extStatus.statusCode).toBe(401);

      const extPreview = await app.inject({
        method: "GET",
        url: "/api/telemetry/reporting/preview",
        remoteAddress: "203.0.113.10",
      });
      expect(extPreview.statusCode).toBe(401);

      // Loopback default status -> OFF & consentDecided=false
      const statusRes = await app.inject({
        method: "GET",
        url: "/api/telemetry/reporting/status",
        remoteAddress: "127.0.0.1",
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json()).toMatchObject({
        enabled: false,
        consentDecided: false,
        forcedOff: false,
        effectiveEnabled: false,
      });

      // Invalid PUT body -> 400
      const badPut = await app.inject({
        method: "PUT",
        url: "/api/telemetry/reporting",
        remoteAddress: "127.0.0.1",
        payload: { enabled: "yes" },
      });
      expect(badPut.statusCode).toBe(400);

      // Enable reporting via PUT -> persisted + consentDecided=true + effectiveEnabled=true
      const putRes = await app.inject({
        method: "PUT",
        url: "/api/telemetry/reporting",
        remoteAddress: "127.0.0.1",
        payload: { enabled: true },
      });
      expect(putRes.statusCode).toBe(200);
      expect(putRes.json()).toMatchObject({
        enabled: true,
        consentDecided: true,
        effectiveEnabled: true,
      });
      expect(await container.telemetryReportingConfig.loadEnabled()).toBe(true);

      // Preview makes ZERO external HTTP calls
      const previewRes = await app.inject({
        method: "GET",
        url: "/api/telemetry/reporting/preview",
        remoteAddress: "127.0.0.1",
      });
      expect(previewRes.statusCode).toBe(200);
      expect(previewRes.json()).toMatchObject({
        schemaVersion: 1,
        eventType: "heartbeat",
      });
      expect(fetchCount).toBe(0);

      // Trigger a heartbeat -> enrolls + sends Ed25519-signed request
      const sent = await container.telemetryReporter.maybeSendHeartbeat();
      expect(sent).toBe(true);
      expect(fetchCount).toBe(3); // challenge + enroll + metrics
      const metricHeaders = capturedMetricHeaders.at(-1);
      expect(metricHeaders).toBeDefined();
      const tsSec = Number(metricHeaders?.get("x-timestamp") ?? "0");
      const sig = metricHeaders?.get("x-signature") ?? "";
      expect(verifyTelemetrySignature(enrolledPubKey, tsSec, lastMetricBody, sig)).toBe(true);

      // Reset anonymous ID via POST
      const resetRes = await app.inject({
        method: "POST",
        url: "/api/telemetry/reporting/reset-id",
        remoteAddress: "127.0.0.1",
      });
      expect(resetRes.statusCode).toBe(200);
      expect(resetRes.json()).toMatchObject({
        enrolled: false,
      });
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});
