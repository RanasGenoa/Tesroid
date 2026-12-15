import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  decodeServerControlFrame,
  encodeAuthFrame,
  WS_CLOSE_CODE,
  type WsCloseCode,
} from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import type { SessionTransportPort } from "../../src/domains/session/ports.js";
import { SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import {
  FakeCdpClient,
  FakeClock,
  FakeGpuHardwareProbe,
  FakeProcessRunner,
  FakeProcessTreeController,
} from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDataDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-pin-reauth-"));
  tempDirs.push(dir);
  return dir;
}

function makeEnv(dataDir: string): ServerEnvConfig {
  return {
    port: SERVER_ENV_DEFAULTS.port,
    dataDir,
    display: SERVER_ENV_DEFAULTS.display,
    locale: SERVER_ENV_DEFAULTS.locale,
    timezone: SERVER_ENV_DEFAULTS.timezone,
    encoderMode: "auto",
    vaapiDevice: null,
    libvaDriverName: null,
    telemetryLogDir: path.join(dataDir, "telemetry"),
    clientDistPath: path.resolve(dataDir, "client-dist-unused"),
    bufferHoldExpireMinutes: SERVER_ENV_DEFAULTS.bufferHoldExpireMinutes,
    playbackBufferSeconds: SERVER_ENV_DEFAULTS.playbackBufferSeconds,
    playbackBufferMaxBytes: SERVER_ENV_DEFAULTS.playbackBufferMaxBytes,
    allowFileUrl: SERVER_ENV_DEFAULTS.allowFileUrl,
  };
}

function createFakeTransport(id: string): {
  transport: SessionTransportPort;
  sentFrames: Uint8Array[];
  closed: Array<{ code: WsCloseCode; reason?: string }>;
} {
  const sentFrames: Uint8Array[] = [];
  const closed: Array<{ code: WsCloseCode; reason?: string }> = [];
  return {
    sentFrames,
    closed,
    transport: {
      id,
      sendBinary: (data: Uint8Array) => {
        sentFrames.push(new Uint8Array(data));
      },
      getBufferedAmount: () => 0,
      close: (code: WsCloseCode, reason?: string) => {
        closed.push({ code, reason });
      },
    },
  };
}

async function flushAsyncWork(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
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

describe("仕様 01 AC-19 (PIN 変更時のサーバー側全 WS 切断・トークン失効と非昇格)", () => {
  it("有効な PIN 変更で全アクティブ WS を 1000 で切断し、ACTING_PRIMARY 昇格を起こさず旧トークン・セッション継続を完全失効させ電源管理へ不在を通知する", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock(1_700_000_000_000);
    const processRunner = new FakeProcessRunner();
    const cdp = new FakeCdpClient();
    const processTree = new FakeProcessTreeController();
    const gpuProbe = new FakeGpuHardwareProbe();
    gpuProbe.driRenderNodes = [{ path: "/dev/dri/renderD128", vendorId: "0x8086" }];
    gpuProbe.vaapiProbeHandler = async () => true;

    const container = createAppContainer(makeEnv(dataDir), {
      clock,
      processRunner,
      cdp,
      processTree,
      gpuProbe,
    });
    await container.coordinator.initialize();
    await container.coordinator.completeSetup({ pin: "1234" });
    await container.coordinator.updateSettings({ stream: { autoSleepMinutes: 1 } });

    try {
      const primarySocket = createFakeTransport("ws-primary");
      const secondarySocket = createFakeTransport("ws-secondary");

      container.coordinator.handleWsOpen(primarySocket.transport);
      await container.coordinator.handleWsBinaryMessage(
        "ws-primary",
        encodeAuthFrame({ kind: "PRIMARY_PIN", pin: "1234" }),
      );
      const primaryAuthOk = primarySocket.sentFrames
        .map((frame) => decodeServerControlFrame(frame))
        .find((msg) => msg.type === "AUTH_OK");
      expect(primaryAuthOk?.type).toBe("AUTH_OK");
      if (primaryAuthOk?.type !== "AUTH_OK") {
        return;
      }

      container.coordinator.handleWsOpen(secondarySocket.transport);
      await container.coordinator.handleWsBinaryMessage(
        "ws-secondary",
        encodeAuthFrame({ kind: "SECONDARY_PIN", pin: "1234" }),
      );
      expect(container.power.getStatus().state).toBe("ACTIVE");

      // 空 PIN 送信ではセッションもトークンも電源状態も維持される
      await container.coordinator.updateSettings({ pin: "" });
      expect(primarySocket.closed).toEqual([]);
      expect(secondarySocket.closed).toEqual([]);
      expect(container.session.getAllSessions()).toHaveLength(2);
      expect(container.auth.verifyToken(primaryAuthOk.token)).not.toBeNull();

      // 有効な新 PIN へ変更すると全 WS が NORMAL(1000) で切断され、ACTING_PRIMARY 昇格は起きない
      await container.coordinator.updateSettings({ pin: "5678" });

      expect(primarySocket.closed).toHaveLength(1);
      expect(primarySocket.closed[0]?.code).toBe(WS_CLOSE_CODE.NORMAL);
      expect(secondarySocket.closed).toHaveLength(1);
      expect(secondarySocket.closed[0]?.code).toBe(WS_CLOSE_CODE.NORMAL);

      const secondaryRoleChanges = secondarySocket.sentFrames
        .map((frame) => decodeServerControlFrame(frame))
        .filter((msg) => msg.type === "SESSION_ROLE_CHANGED");
      expect(secondaryRoleChanges).toEqual([]);

      expect(container.session.getAllSessions()).toEqual([]);
      expect(container.session.hasActivePrimaryOrActing()).toBe(false);

      // 旧トークンでの WS 再認証は INVALID_TOKEN / remainingAttempts: null で拒否される（ロックアウト対象外）
      const reconnectSocket = createFakeTransport("ws-reconnect");
      container.coordinator.handleWsOpen(reconnectSocket.transport);
      await container.coordinator.handleWsBinaryMessage(
        "ws-reconnect",
        encodeAuthFrame({ kind: "TOKEN", token: primaryAuthOk.token }),
      );
      const authFailed = reconnectSocket.sentFrames
        .map((frame) => decodeServerControlFrame(frame))
        .find((msg) => msg.type === "AUTH_FAILED");
      expect(authFailed).toMatchObject({
        type: "AUTH_FAILED",
        reason: "INVALID_TOKEN",
        remainingAttempts: null,
      });
      expect(container.auth.getLockoutStatus().consecutiveFailures).toBe(0);

      // 電源管理へプライマリ不在が通知されているため、autoSleepMinutes (1分) 経過で SLEEP_PAUSED へ遷移する
      clock.advanceByMs(60_000);
      await flushAsyncWork();
      expect(container.power.getStatus().state).toBe("SLEEP_PAUSED");
    } finally {
      await container.dispose();
    }
  });
});
