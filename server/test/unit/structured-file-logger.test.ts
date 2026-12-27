import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import { parseServerEnv, SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import { FileTeeStructuredLogger } from "../../src/infra/file-logger.js";
import type { ServerLogEvent, ServerLogFields, StructuredLogger } from "../../src/infra/logger.js";
import { FakeClock } from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class RecordingLogger implements StructuredLogger {
  readonly entries: Array<{ event: ServerLogEvent; fields: ServerLogFields }> = [];

  info(event: ServerLogEvent, fields: ServerLogFields): void {
    this.entries.push({ event, fields });
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("仕様 08 AC-11 TESROID_LOG_DIR 日次ファイル出力・14 日保持・fail-open・既定 OFF", () => {
  it("writes daily UTC JSONL files across rollover and prunes files strictly older than 14 days", async () => {
    const logDir = await makeTempDir("tesroid-file-log-");
    const staleFile = path.join(logDir, "tesroid-2026-12-02.jsonl");
    const boundaryFile = path.join(logDir, "tesroid-2026-12-03.jsonl");
    const unrelatedFile = path.join(logDir, "notes.txt");
    await fs.writeFile(staleFile, '{"event":"old"}\n', "utf8");
    await fs.writeFile(boundaryFile, '{"event":"keep"}\n', "utf8");
    await fs.writeFile(unrelatedFile, "keep me", "utf8");

    const clock = new FakeClock(Date.parse("2026-12-16T23:59:50.000Z"));
    const inner = new RecordingLogger();
    const logger = new FileTeeStructuredLogger({ inner, dir: logDir, clock });

    logger.info("power_transition", { from: "STOPPED", to: "STARTING" });
    clock.advanceByMs(20_000);
    logger.info("power_transition", { from: "STARTING", to: "ACTIVE" });
    await logger.close();

    const files = (await fs.readdir(logDir)).sort();
    expect(files).toEqual([
      "notes.txt",
      "tesroid-2026-12-03.jsonl",
      "tesroid-2026-12-16.jsonl",
      "tesroid-2026-12-17.jsonl",
    ]);

    const day1 = JSON.parse(
      (await fs.readFile(path.join(logDir, "tesroid-2026-12-16.jsonl"), "utf8")).trim(),
    ) as Record<string, unknown>;
    expect(day1).toEqual({
      event: "power_transition",
      at: "2026-12-16T23:59:50.000Z",
      from: "STOPPED",
      to: "STARTING",
    });

    const day2 = JSON.parse(
      (await fs.readFile(path.join(logDir, "tesroid-2026-12-17.jsonl"), "utf8")).trim(),
    ) as Record<string, unknown>;
    expect(day2).toEqual({
      event: "power_transition",
      at: "2026-12-17T00:00:10.000Z",
      from: "STARTING",
      to: "ACTIVE",
    });
    expect(inner.entries).toHaveLength(2);
  });

  it("stays fail-open and still forwards to inner logger when the log directory cannot be created", async () => {
    const parent = await makeTempDir("tesroid-file-log-fail-");
    const blockingFile = path.join(parent, "not-a-directory");
    await fs.writeFile(blockingFile, "block", "utf8");

    const inner = new RecordingLogger();
    const logger = new FileTeeStructuredLogger({ inner, dir: blockingFile });

    expect(() => {
      logger.info("ws_close", { closeCode: 1000, authenticated: true });
    }).not.toThrow();
    await logger.close();
    expect(inner.entries).toEqual([
      { event: "ws_close", fields: { closeCode: 1000, authenticated: true } },
    ]);
  });

  it("performs zero disk I/O when TESROID_LOG_DIR is unset (null)", async () => {
    const dataDir = await makeTempDir("tesroid-file-log-off-");
    const env: ServerEnvConfig = {
      port: SERVER_ENV_DEFAULTS.port,
      dataDir,
      display: SERVER_ENV_DEFAULTS.display,
      locale: SERVER_ENV_DEFAULTS.locale,
      timezone: SERVER_ENV_DEFAULTS.timezone,
      encoderMode: "auto",
      vaapiDevice: null,
      libvaDriverName: null,
      telemetryLogDir: path.join(dataDir, "telemetry"),
      structuredLogDir: null,
      trustProxy: "false",
      clientDistPath: path.resolve(dataDir, "client-dist-unused"),
      bufferHoldExpireMinutes: SERVER_ENV_DEFAULTS.bufferHoldExpireMinutes,
      playbackBufferSeconds: SERVER_ENV_DEFAULTS.playbackBufferSeconds,
      playbackBufferMaxBytes: SERVER_ENV_DEFAULTS.playbackBufferMaxBytes,
      allowFileUrl: false,
    };

    const container = createAppContainer(env, { clock: new FakeClock() });
    try {
      const entries = await fs.readdir(dataDir);
      expect(entries).toEqual([]);
    } finally {
      await container.dispose();
    }
  });
});

describe("仕様 09 AC-07 TESROID_LOG_DIR / TRUST_PROXY の厳密パースと安全側フォールバック", () => {
  it("parses TESROID_LOG_DIR and strictly parses TRUST_PROXY with safe default false", () => {
    expect(parseServerEnv({}).structuredLogDir).toBeNull();
    expect(parseServerEnv({ TESROID_LOG_DIR: "" }).structuredLogDir).toBeNull();
    expect(parseServerEnv({ TESROID_LOG_DIR: "   " }).structuredLogDir).toBeNull();
    expect(parseServerEnv({ TESROID_LOG_DIR: "  /data/logs  " }).structuredLogDir).toBe(
      "/data/logs",
    );

    expect(parseServerEnv({}).trustProxy).toBe("false");
    expect(parseServerEnv({ TRUST_PROXY: "" }).trustProxy).toBe("false");
    expect(parseServerEnv({ TRUST_PROXY: "   " }).trustProxy).toBe("false");
    expect(parseServerEnv({ TRUST_PROXY: "1" }).trustProxy).toBe("false");
    expect(parseServerEnv({ TRUST_PROXY: "invalid" }).trustProxy).toBe("false");
    expect(parseServerEnv({ TRUST_PROXY: "false" }).trustProxy).toBe("false");
    expect(parseServerEnv({ TRUST_PROXY: "  loopback  " }).trustProxy).toBe("loopback");
    expect(parseServerEnv({ TRUST_PROXY: "LOOPBACK" }).trustProxy).toBe("loopback");
    expect(parseServerEnv({ TRUST_PROXY: "TRUE" }).trustProxy).toBe("true");
    expect(parseServerEnv({ TRUST_PROXY: "  true " }).trustProxy).toBe("true");
  });
});
