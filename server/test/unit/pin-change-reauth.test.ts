import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { decodeServerControlFrame, WS_CLOSE_CODE, type WsCloseCode } from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import type { SessionTransportPort } from "../../src/domains/session/ports.js";
import { SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import { FakeClock } from "../helpers/fakes.js";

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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("仕様 01 AC-19 (PIN 変更時の全 WS 切断・クライアント PIN 画面自動復帰と 401 抑止)", () => {
  it("有効な PIN 変更で全アクティブ WS を 1000 で切断し、ACTING_PRIMARY 昇格を起こさず旧トークン・セッション継続を完全失効させる", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock(1_700_000_000_000);
    let primaryDisconnectedCalls = 0;
    const removedSocketIds: string[] = [];

    const container = createAppContainer(makeEnv(dataDir), { clock });
    await container.coordinator.initialize();
    await container.coordinator.completeSetup({ pin: "1234" });

    // 電源管理とストリーミングの境界観測を差し込むため、実サービスに薄いスパイをラップする代わりに
    // container 経由で構築された実 SessionService / Coordinator を使う
    const origOnPrimaryDisconnected = container.power.onPrimaryDisconnected.bind(container.power);
    container.power.onPrimaryDisconnected = () => {
      primaryDisconnectedCalls += 1;
      origOnPrimaryDisconnected();
    };
    const origHandleSocketRemoved = container.streaming.handleSocketRemoved.bind(
      container.streaming,
    );
    container.streaming.handleSocketRemoved = (socketId: string) => {
      removedSocketIds.push(socketId);
      origHandleSocketRemoved(socketId);
    };

    try {
      const primarySocket = createFakeTransport("ws-primary");
      const secondarySocket = createFakeTransport("ws-secondary");

      const pAuth = await container.session.authenticatePrimaryPin(primarySocket.transport, "1234");
      expect(pAuth.ok).toBe(true);
      if (!pAuth.ok) {
        return;
      }
      const sAuth = await container.session.authenticateSecondaryPin(
        secondarySocket.transport,
        "1234",
      );
      expect(sAuth.ok).toBe(true);
      if (!sAuth.ok) {
        return;
      }

      // 空 PIN 送信ではセッションもトークンも維持される
      await container.coordinator.updateSettings({ pin: "" });
      expect(primarySocket.closed).toEqual([]);
      expect(secondarySocket.closed).toEqual([]);
      expect(container.session.getAllSessions()).toHaveLength(2);
      expect(container.auth.verifyToken(pAuth.session.token)).not.toBeNull();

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
      expect(removedSocketIds).toEqual(["ws-primary", "ws-secondary"]);
      expect(primaryDisconnectedCalls).toBe(1);

      // 旧トークンでの WS 再認証は INVALID_TOKEN / remainingAttempts: null で拒否される（ロックアウト対象外）
      const reconnectSocket = createFakeTransport("ws-reconnect");
      const reauthOutcome = await container.session.authenticateToken(
        reconnectSocket.transport,
        pAuth.session.token,
        false,
      );
      expect(reauthOutcome.ok).toBe(false);
      if (!reauthOutcome.ok) {
        expect(reauthOutcome.remainingAttempts).toBeNull();
      }
      expect(container.auth.getLockoutStatus().consecutiveFailures).toBe(0);
    } finally {
      await container.dispose();
    }
  });
});
