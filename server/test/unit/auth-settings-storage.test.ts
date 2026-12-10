import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AUTH_SECURITY_CONSTANTS, DEFAULT_TIMEZONE, MAX_FAVORITES } from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import {
  CryptoTokenGenerator,
  LockoutManager,
  SessionTokenStore,
} from "../../src/domains/auth/index.js";
import { SettingsDomainError, SettingsService } from "../../src/domains/settings/index.js";
import {
  NodeAtomicJsonStore,
  parseServerEnv,
  type StructuredLogger,
} from "../../src/infra/index.js";
import {
  FakeAtomicJsonStore,
  FakeClock,
  FakeProcessExit,
  FakeProcessExitError,
} from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-p2-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Unit: Atomic Storage, Settings, TokenStore & LockoutManager (Spec 01)", () => {
  it("NodeAtomicJsonStore writes atomically without leaving temp files and detects corrupted JSON", async () => {
    const dir = await makeTempDir();
    const store = new NodeAtomicJsonStore();
    const filePath = path.join(dir, "nested", "data.json");

    expect(await store.exists(filePath)).toBe(false);
    expect(await store.readJson(filePath)).toBeNull();

    await store.writeJsonAtomic(filePath, { hello: "world", count: 1 });
    expect(await store.exists(filePath)).toBe(true);
    expect(await store.readJson(filePath)).toEqual({ hello: "world", count: 1 });

    const entries = await fs.readdir(path.dirname(filePath));
    expect(entries).toEqual(["data.json"]);

    await fs.writeFile(filePath, "{broken-json", "utf8");
    await expect(store.readJson(filePath)).rejects.toThrow();

    await store.remove(filePath);
    await store.remove(filePath);
    expect(await store.exists(filePath)).toBe(false);
  });

  it("SettingsService falls back to unconfigured defaults on corrupted JSON and enforces favorite uniqueness & limit", async () => {
    const store = new FakeAtomicJsonStore();
    const filePath = "/data/settings.json";
    store.setRawText(filePath, "{not-valid-json");

    const service = new SettingsService({ store, filePath });
    const loaded = await service.load();
    expect(loaded.isSetupCompleted).toBe(false);
    expect(loaded.pinHash).toBeNull();
    expect(loaded.timezone).toBe(DEFAULT_TIMEZONE);

    await service.completeSetup({ pinHash: "$2a$10$hashvalue", timezone: "Asia/Tokyo" });

    await expect(
      service.updateSettings(
        {
          favorites: [
            { id: "a", title: "A", url: "https://example.com/1", isHome: true },
            { id: "b", title: "B", url: "https://example.com/1", isHome: false },
          ],
        },
        { backend: "vaapi" },
      ),
    ).rejects.toBeInstanceOf(SettingsDomainError);

    const tooMany = Array.from({ length: MAX_FAVORITES + 1 }, (_, i) => ({
      id: `item-${i}`,
      title: `Item ${i}`,
      url: `https://example.com/${i}`,
      isHome: i === 0,
    }));

    await expect(
      service.updateSettings({ favorites: tooMany }, { backend: "vaapi" }),
    ).rejects.toBeInstanceOf(SettingsDomainError);
  });

  it("SessionTokenStore issues 64-hex tokens, enforces 24h TTL, sweeps every 10 minutes, and revokes all", () => {
    const clock = new FakeClock(1_700_000_000_000);
    const tokenStore = new SessionTokenStore({
      clock,
      tokenGenerator: new CryptoTokenGenerator(),
    });
    tokenStore.startSweep();

    const record = tokenStore.issue("PRIMARY");
    expect(record.token).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenStore.verify(record.token)).not.toBeNull();

    clock.advanceByMs(AUTH_SECURITY_CONSTANTS.tokenTtlMs - 1);
    expect(tokenStore.verify(record.token)).not.toBeNull();

    clock.advanceByMs(1);
    expect(tokenStore.verify(record.token)).toBeNull();

    const t2 = tokenStore.issue("PRIMARY");
    clock.advanceByMs(
      AUTH_SECURITY_CONSTANTS.tokenTtlMs + AUTH_SECURITY_CONSTANTS.tokenSweepIntervalMs,
    );
    expect(tokenStore.verify(t2.token)).toBeNull();

    const t3 = tokenStore.issue("SECONDARY_STREAMING");
    tokenStore.revokeAll();
    expect(tokenStore.verify(t3.token)).toBeNull();

    tokenStore.stopSweep();
  });

  it("LockoutManager persists each failure, exits(1) at startup when locked or corrupted, and exits(1) after 200ms", async () => {
    const dir = await makeTempDir();
    const store = new NodeAtomicJsonStore();
    const filePath = path.join(dir, "lockout.json");
    const clock = new FakeClock(1_700_000_000_000);
    const processExit = new FakeProcessExit();

    const manager = new LockoutManager({ clock, store, filePath, processExit });
    await manager.loadAndAssertUnlocked();

    for (let i = 1; i <= 9; i += 1) {
      const status = await manager.recordFailure();
      expect(status.consecutiveFailures).toBe(i);
      expect(status.isLocked).toBe(false);
      expect(status.remainingAttempts).toBe(10 - i);
    }

    const tenth = await manager.recordFailure();
    expect(tenth.isLocked).toBe(true);
    expect(tenth.remainingAttempts).toBe(0);

    await manager.triggerLockoutShutdown();
    expect(processExit.exitCodes).toEqual([]);
    expect(() => clock.advanceByMs(AUTH_SECURITY_CONSTANTS.lockoutShutdownDelayMs)).toThrow(
      FakeProcessExitError,
    );
    expect(processExit.exitCodes).toEqual([1]);

    const restartedExit = new FakeProcessExit();
    const restarted = new LockoutManager({
      clock,
      store,
      filePath,
      processExit: restartedExit,
    });
    await expect(restarted.loadAndAssertUnlocked()).rejects.toThrow(FakeProcessExitError);
    expect(restartedExit.exitCodes).toEqual([1]);

    await fs.writeFile(filePath, "{corrupt", "utf8");
    const corruptExit = new FakeProcessExit();
    const corruptManager = new LockoutManager({
      clock,
      store,
      filePath,
      processExit: corruptExit,
    });
    await expect(corruptManager.loadAndAssertUnlocked()).rejects.toThrow(FakeProcessExitError);
    expect(corruptExit.exitCodes).toEqual([1]);
  });
});

function createRecordingLogger(): {
  readonly logger: StructuredLogger;
  readonly entries: Array<{ readonly event: string; readonly fields: Record<string, unknown> }>;
} {
  const entries: Array<{ readonly event: string; readonly fields: Record<string, unknown> }> = [];
  return {
    entries,
    logger: {
      info: (event, fields) => {
        entries.push({ event, fields: { ...fields } });
      },
    },
  };
}

describe("仕様 01 AC-16 (V0.X 形式 lockout.json の未ロック読み込みと失敗回数引き継ぎ)", () => {
  it("loads unlocked V0.X lockout.json with lastFailureTimestamp=0 without exiting", async () => {
    const dir = await makeTempDir();
    const store = new NodeAtomicJsonStore();
    const filePath = path.join(dir, "lockout.json");
    const clock = new FakeClock(1_700_000_000_000);
    const processExit = new FakeProcessExit();

    await fs.writeFile(
      filePath,
      JSON.stringify({ consecutiveFailures: 0, lastFailureTimestamp: 0, isLocked: false }),
      "utf8",
    );

    const manager = new LockoutManager({ clock, store, filePath, processExit });
    const record = await manager.loadAndAssertUnlocked();

    expect(processExit.exitCodes).toEqual([]);
    expect(record).toEqual({
      consecutiveFailures: 0,
      isLocked: false,
      lastFailureAt: null,
    });
    expect(manager.getStatus()).toEqual({
      consecutiveFailures: 0,
      isLocked: false,
      remainingAttempts: 10,
      lastFailureAt: null,
    });
  });

  it("loads unlocked V0.X lockout.json with nonzero lastFailureTimestamp and preserves failure count", async () => {
    const dir = await makeTempDir();
    const store = new NodeAtomicJsonStore();
    const filePath = path.join(dir, "lockout.json");
    const clock = new FakeClock(1_700_000_100_000);
    const processExit = new FakeProcessExit();
    const lastTs = 1_700_000_000_000;

    await fs.writeFile(
      filePath,
      JSON.stringify({ consecutiveFailures: 3, lastFailureTimestamp: lastTs, isLocked: false }),
      "utf8",
    );

    const manager = new LockoutManager({ clock, store, filePath, processExit });
    const record = await manager.loadAndAssertUnlocked();

    expect(processExit.exitCodes).toEqual([]);
    expect(record).toEqual({
      consecutiveFailures: 3,
      isLocked: false,
      lastFailureAt: new Date(lastTs).toISOString(),
    });
    expect(manager.getStatus().remainingAttempts).toBe(7);

    const nextStatus = await manager.recordFailure();
    expect(nextStatus.consecutiveFailures).toBe(4);
    expect(nextStatus.remainingAttempts).toBe(6);
  });
});

describe("仕様 01 AC-17 (起動時ロックアウト・破損による fail-closed 終了時の構造化エラーログ)", () => {
  it("exits(1) and logs structured error when V0.X lockout.json has isLocked=true", async () => {
    const dir = await makeTempDir();
    const store = new NodeAtomicJsonStore();
    const filePath = path.join(dir, "lockout.json");
    const clock = new FakeClock(1_700_000_000_000);
    const processExit = new FakeProcessExit();
    const { logger, entries } = createRecordingLogger();

    await fs.writeFile(
      filePath,
      JSON.stringify({
        consecutiveFailures: 10,
        lastFailureTimestamp: 1_700_000_000_000,
        isLocked: true,
      }),
      "utf8",
    );

    const manager = new LockoutManager({ clock, store, filePath, processExit, logger });
    await expect(manager.loadAndAssertUnlocked()).rejects.toThrow(FakeProcessExitError);
    expect(processExit.exitCodes).toEqual([1]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.event).toBe("auth_lockout_startup_blocked");
    expect(entries[0]?.fields.level).toBe("error");
    expect(entries[0]?.fields.reason).toBe("lockout_active");
    expect(entries[0]?.fields.filePath).toBe(filePath);
    expect(String(entries[0]?.fields.recovery)).toContain("lockout.json");
  });

  it("exits(1) and logs structured error when V0.X lockout.json has consecutiveFailures >= 10 even with isLocked=false", async () => {
    const dir = await makeTempDir();
    const store = new NodeAtomicJsonStore();
    const filePath = path.join(dir, "lockout.json");
    const clock = new FakeClock(1_700_000_000_000);
    const processExit = new FakeProcessExit();
    const { logger, entries } = createRecordingLogger();

    await fs.writeFile(
      filePath,
      JSON.stringify({
        consecutiveFailures: 10,
        lastFailureTimestamp: 1_700_000_000_000,
        isLocked: false,
      }),
      "utf8",
    );

    const manager = new LockoutManager({ clock, store, filePath, processExit, logger });
    await expect(manager.loadAndAssertUnlocked()).rejects.toThrow(FakeProcessExitError);
    expect(processExit.exitCodes).toEqual([1]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.event).toBe("auth_lockout_startup_blocked");
    expect(entries[0]?.fields.level).toBe("error");
    expect(entries[0]?.fields.reason).toBe("lockout_active");
    expect(entries[0]?.fields.filePath).toBe(filePath);
    expect(String(entries[0]?.fields.recovery)).toContain("lockout.json");
  });

  it("exits(1) and logs structured error when lockout.json contains corrupted JSON", async () => {
    const dir = await makeTempDir();
    const store = new NodeAtomicJsonStore();
    const filePath = path.join(dir, "lockout.json");
    const clock = new FakeClock(1_700_000_000_000);
    const processExit = new FakeProcessExit();
    const { logger, entries } = createRecordingLogger();

    await fs.writeFile(filePath, "{corrupt", "utf8");

    const manager = new LockoutManager({ clock, store, filePath, processExit, logger });
    await expect(manager.loadAndAssertUnlocked()).rejects.toThrow(FakeProcessExitError);
    expect(processExit.exitCodes).toEqual([1]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.event).toBe("auth_lockout_startup_blocked");
    expect(entries[0]?.fields.level).toBe("error");
    expect(entries[0]?.fields.reason).toBe("lockout_read_error");
    expect(entries[0]?.fields.filePath).toBe(filePath);
    expect(String(entries[0]?.fields.recovery)).toContain("lockout.json");
  });

  it("exits(1) and logs structured error for invalid lockout.json schemas", async () => {
    const dir = await makeTempDir();
    const store = new NodeAtomicJsonStore();
    const filePath = path.join(dir, "lockout.json");
    const clock = new FakeClock(1_700_000_000_000);

    const invalidPayloads: readonly unknown[] = [
      { consecutiveFailures: 0, isLocked: false },
      { consecutiveFailures: 0, lastFailureTimestamp: -1, isLocked: false },
      { consecutiveFailures: 0, lastFailureTimestamp: 1.5, isLocked: false },
      { consecutiveFailures: 0, lastFailureTimestamp: 9_000_000_000_000_000, isLocked: false },
      { consecutiveFailures: 0, isLocked: false, lastFailureAt: 123, lastFailureTimestamp: 0 },
    ];

    for (const payload of invalidPayloads) {
      await fs.writeFile(filePath, JSON.stringify(payload), "utf8");
      const processExit = new FakeProcessExit();
      const { logger, entries } = createRecordingLogger();
      const manager = new LockoutManager({ clock, store, filePath, processExit, logger });

      await expect(manager.loadAndAssertUnlocked()).rejects.toThrow(FakeProcessExitError);
      expect(processExit.exitCodes).toEqual([1]);

      expect(entries).toHaveLength(1);
      expect(entries[0]?.event).toBe("auth_lockout_startup_blocked");
      expect(entries[0]?.fields.level).toBe("error");
      expect(entries[0]?.fields.reason).toBe("lockout_invalid_schema");
      expect(entries[0]?.fields.filePath).toBe(filePath);
      expect(String(entries[0]?.fields.recovery)).toContain("lockout.json");
    }
  });

  it("wires container logger to LockoutManager on startup lockout exit", async () => {
    const dataDir = await makeTempDir();
    const lockoutPath = path.join(dataDir, "lockout.json");
    await fs.writeFile(
      lockoutPath,
      JSON.stringify({
        consecutiveFailures: 10,
        lastFailureTimestamp: 1_700_000_000_000,
        isLocked: true,
      }),
      "utf8",
    );

    const clock = new FakeClock(1_700_000_000_000);
    const processExit = new FakeProcessExit();
    const { logger, entries } = createRecordingLogger();
    const container = createAppContainer(parseServerEnv({ DATA_DIR: dataDir }), {
      clock,
      processExit,
      logger,
    });

    try {
      await expect(container.coordinator.initialize()).rejects.toThrow(FakeProcessExitError);
      expect(processExit.exitCodes).toEqual([1]);
      expect(entries).toContainEqual(
        expect.objectContaining({
          event: "auth_lockout_startup_blocked",
          fields: expect.objectContaining({
            level: "error",
            reason: "lockout_active",
            filePath: lockoutPath,
          }),
        }),
      );
    } finally {
      await container.dispose();
    }
  });
});
