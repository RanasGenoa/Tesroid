import {
  AUDIO_FLAG,
  CATCHUP_FLOW_CONSTANTS,
  CHANNEL_ID,
  decodeMediaFrame,
  decodeServerControlFrame,
  LIVE_HYSTERESIS_BOUNDS,
  nextStreamEpoch,
  type ServerControlMessage,
  STREAM_EPOCH_INITIAL,
  VIDEO_FLAG,
} from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import {
  AuthService,
  CryptoTokenGenerator,
  LockoutManager,
  SessionTokenStore,
} from "../../src/domains/auth/index.js";
import type { PasswordHasher } from "../../src/domains/auth/ports.js";
import { SessionRegistry, SessionService } from "../../src/domains/session/index.js";
import { SettingsService } from "../../src/domains/settings/index.js";
import {
  CatchupPacer,
  MediaRingBuffer,
  SocketLiveHysteresis,
  StreamingController,
} from "../../src/domains/streaming/index.js";
import type { BufferedMediaEntry } from "../../src/domains/streaming/ports.js";
import { NoopStructuredLogger } from "../../src/infra/logger.js";
import {
  FakeAtomicJsonStore,
  FakeClock,
  FakeProcessExit,
  FakeSessionTransport,
} from "../helpers/fakes.js";

const fastHasher: PasswordHasher = {
  hash: async (pin) => `plain:${pin}`,
  verify: async (pin, hash) => hash === `plain:${pin}`,
};

function decodeControls(transport: FakeSessionTransport): ServerControlMessage[] {
  const results: ServerControlMessage[] = [];
  for (const frame of transport.sentFrames) {
    if (frame[0] === CHANNEL_ID.CONTROL_RESPONSE) {
      results.push(decodeServerControlFrame(frame));
    }
  }
  return results;
}

function decodeMediaFrames(transport: FakeSessionTransport) {
  return transport.sentFrames
    .filter((f) => f[0] === CHANNEL_ID.VIDEO || f[0] === CHANNEL_ID.AUDIO)
    .map((f) => decodeMediaFrame(f));
}

async function createStreamingHarness(options?: {
  videoBitrate?: number;
  targetBufferMs?: number;
  maxSeconds?: number;
  maxBytes?: number;
  asyncResetGate?: () => Promise<void>;
}) {
  const clock = new FakeClock(1_700_000_000_000);
  const store = new FakeAtomicJsonStore();
  const settings = new SettingsService({ store, filePath: "/data/settings.json" });
  await settings.load();
  await settings.completeSetup({
    pinHash: "plain:1234",
    timezone: "Asia/Tokyo",
  });
  if (options?.videoBitrate !== undefined || options?.targetBufferMs !== undefined) {
    await settings.updateSettings(
      {
        stream: {
          videoBitrate: options.videoBitrate,
          targetBufferMs: options.targetBufferMs,
        },
      },
      { backend: "vaapi" },
    );
  }

  const tokenStore = new SessionTokenStore({ clock, tokenGenerator: new CryptoTokenGenerator() });
  const lockout = new LockoutManager({
    clock,
    store,
    filePath: "/data/lockout.json",
    processExit: new FakeProcessExit(),
  });
  const auth = new AuthService({
    clock,
    settings,
    passwordHasher: fastHasher,
    tokenStore,
    lockout,
    shutdownHandler: { onLockoutTriggered: async () => {} },
  });

  let currentEpoch = STREAM_EPOCH_INITIAL;
  let sessionServiceRef: SessionService | undefined;
  const registry = new SessionRegistry({
    clock,
    onGraceExpired: () => {
      sessionServiceRef?.handleReloadGraceExpired();
    },
  });
  const session = new SessionService({
    clock,
    auth,
    settings,
    registry,
    callbacks: { getStreamEpoch: () => currentEpoch },
  });
  sessionServiceRef = session;

  const ringBuffer = new MediaRingBuffer({
    maxSeconds: options?.maxSeconds ?? CATCHUP_FLOW_CONSTANTS.ringBufferMaxSeconds,
    maxBytes: options?.maxBytes ?? CATCHUP_FLOW_CONSTANTS.ringBufferMaxBytes,
  });
  const catchupPacer = new CatchupPacer({ clock });

  const lifecycleEvents: string[] = [];
  let inFlightInteractiveReset: Promise<void> | null = null;
  let interactiveResetCalls = 0;
  let controllerRef: StreamingController | undefined;

  const controller = new StreamingController({
    clock,
    settings,
    session,
    ringBuffer,
    catchupPacer,
    logger: new NoopStructuredLogger(),
    lifecycle: {
      requestBufferHold: async () => {
        lifecycleEvents.push("HOLD");
        controllerRef?.onPowerHoldEntered(clock.nowMs());
      },
      requestExitBufferHold: async (reason, atMs) => {
        lifecycleEvents.push(`EXIT_HOLD:${reason}`);
        currentEpoch = nextStreamEpoch(currentEpoch);
        controllerRef?.clearBufferAndQueues();
        controllerRef?.onPowerHoldExited(currentEpoch, reason, atMs);
      },
      requestInteractiveEpochReset: async (atMs) => {
        if (inFlightInteractiveReset !== null) {
          return inFlightInteractiveReset;
        }
        interactiveResetCalls += 1;
        const run = (async () => {
          if (options?.asyncResetGate !== undefined) {
            await options.asyncResetGate();
          }
          currentEpoch = nextStreamEpoch(currentEpoch);
          controllerRef?.clearBufferAndQueues();
          controllerRef?.completeInteractiveEpochReset(atMs, currentEpoch);
        })().finally(() => {
          inFlightInteractiveReset = null;
        });
        inFlightInteractiveReset = run;
        return run;
      },
    },
  });
  controllerRef = controller;

  const connectPrimary = async (id = "p-1") => {
    const transport = new FakeSessionTransport(id);
    const outcome = await session.authenticatePrimaryPin(transport, "1234");
    if (!outcome.ok) {
      throw new Error(`Expected primary auth success, got ${outcome.reason}`);
    }
    controller.handleSessionActivated(id, currentEpoch, null);
    return { transport, outcome };
  };

  const connectSecondary = async (id = "s-1", options?: { autoGrowBuffered?: boolean }) => {
    const transport = new FakeSessionTransport(id);
    if (options?.autoGrowBuffered === true) {
      transport.autoGrowBuffered = true;
    }
    const outcome = await session.authenticateSecondaryPin(transport, "1234");
    if (!outcome.ok) {
      throw new Error(`Expected secondary auth success, got ${outcome.reason}`);
    }
    controller.handleSessionActivated(id, currentEpoch, null);
    return { transport, outcome };
  };

  return {
    clock,
    settings,
    session,
    ringBuffer,
    catchupPacer,
    controller,
    lifecycleEvents,
    getInteractiveResetCalls: () => interactiveResetCalls,
    getEpoch: () => currentEpoch,
    setEpoch: (epoch: number) => {
      currentEpoch = epoch;
    },
    connectPrimary,
    connectSecondary,
  };
}

describe("server/domains/streaming (Spec 03)", () => {
  describe("Spec 03 AC-01 streamEpoch 排他", () => {
    it("AC-01: drops stale streamEpoch packets at server send queue before dispatching to sockets", async () => {
      const harness = await createStreamingHarness();
      const { transport: primary } = await harness.connectPrimary();

      harness.controller.handleStreamReset(2);
      harness.setEpoch(2);
      primary.sentFrames.length = 0;

      harness.controller.ingestEncodedPacket({
        mediaType: "video",
        flags: VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC,
        streamEpoch: 1,
        ptsUs: 100_000n,
        payload: new Uint8Array([0x01, 0x02]),
      });
      harness.controller.ingestEncodedPacket({
        mediaType: "audio",
        flags: AUDIO_FLAG.KEYFRAME,
        streamEpoch: 1,
        ptsUs: 120_000n,
        payload: new Uint8Array([0x03]),
      });
      expect(decodeMediaFrames(primary)).toHaveLength(0);
      expect(harness.ringBuffer.getStats().entryCount).toBe(0);

      harness.controller.ingestEncodedPacket({
        mediaType: "video",
        flags: VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC,
        streamEpoch: 2,
        ptsUs: 200_000n,
        payload: new Uint8Array([0x04, 0x05]),
      });
      const delivered = decodeMediaFrames(primary);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.streamEpoch).toBe(2);
      expect(delivered[0]?.ptsUs).toBe(200_000n);
      harness.controller.dispose();
    });
  });
  describe("Spec 03 AC-02 ビットレート連動 LIVE ヒステリシスとセカンダリ分離", () => {
    it("AC-02: enforces bitrate-linked LIVE hysteresis per socket independently, keeps single IDR bursts intact, isolates secondary congestion, and resumes only on <= lowWater + IDR keyframe", async () => {
      const hysteresis = new SocketLiveHysteresis(2_000_000);
      expect(hysteresis.evaluatePacket("video", true, 750_000)).toEqual({
        send: true,
        congestionTriggered: false,
      });
      expect(hysteresis.isDroppingGop()).toBe(false);

      expect(hysteresis.evaluatePacket("video", false, 750_001)).toEqual({
        send: false,
        congestionTriggered: true,
      });
      expect(hysteresis.evaluatePacket("video", true, 200_000)).toEqual({
        send: false,
        congestionTriggered: false,
      });
      expect(hysteresis.evaluatePacket("video", false, 150_000)).toEqual({
        send: false,
        congestionTriggered: false,
      });
      expect(hysteresis.evaluatePacket("video", true, 150_000)).toEqual({
        send: true,
        congestionTriggered: false,
      });
      expect(hysteresis.evaluatePacket("audio", true, 2 * 1024 * 1024)).toEqual({
        send: true,
        congestionTriggered: false,
      });
      expect(hysteresis.evaluatePacket("audio", true, 2 * 1024 * 1024 + 1)).toEqual({
        send: false,
        congestionTriggered: false,
      });

      const harness = await createStreamingHarness({ videoBitrate: 2_000_000 });
      const { transport: primary } = await harness.connectPrimary();
      const { transport: secondary } = await harness.connectSecondary();
      primary.sentFrames.length = 0;
      secondary.sentFrames.length = 0;

      secondary.setBufferedAmount(900_000);
      primary.setBufferedAmount(0);

      harness.controller.ingestEncodedPacket({
        mediaType: "video",
        flags: VIDEO_FLAG.AVCC,
        streamEpoch: 1,
        ptsUs: 500_000n,
        payload: new Uint8Array([1, 2]),
      });
      harness.controller.ingestEncodedPacket({
        mediaType: "audio",
        flags: AUDIO_FLAG.KEYFRAME,
        streamEpoch: 1,
        ptsUs: 520_000n,
        payload: new Uint8Array([3, 4]),
      });

      expect(decodeMediaFrames(primary)).toHaveLength(2);
      expect(decodeMediaFrames(secondary)).toHaveLength(0);
      expect(harness.controller.getState().kind).toBe("LIVE");

      await harness.settings.updateSettings(
        { stream: { videoBitrate: 500_000 } },
        { backend: "vaapi" },
      );
      primary.sentFrames.length = 0;
      primary.setBufferedAmount(600_000);
      harness.controller.ingestEncodedPacket({
        mediaType: "video",
        flags: VIDEO_FLAG.AVCC,
        streamEpoch: 1,
        ptsUs: 600_000n,
        payload: new Uint8Array([5]),
      });
      expect(decodeMediaFrames(primary)).toHaveLength(0);
      expect(harness.controller.getState().kind).toBe("LIVE");
      harness.controller.dispose();
    });
  });
  describe("Spec 03 AC-16 リングバッファ保持と GOP 単位退避", () => {
    it("Spec 03 AC-16: retains 60s / 48 MiB in ring buffer with separate CONFIG slots and evicts oldest complete GOP + preceding audio while protecting active GOP", () => {
      const rb = new MediaRingBuffer({ maxSeconds: 60, maxBytes: 1_000 });

      const vConfig = {
        mediaType: "video" as const,
        flags: VIDEO_FLAG.CONFIG,
        streamEpoch: 1,
        ptsUs: 0n,
        isKeyframe: false,
        frameBytes: new Uint8Array(600),
      };
      const aConfig = {
        mediaType: "audio" as const,
        flags: AUDIO_FLAG.CONFIG,
        streamEpoch: 1,
        ptsUs: 0n,
        isKeyframe: false,
        frameBytes: new Uint8Array(600),
      };
      rb.push(vConfig, true);
      rb.push(aConfig, true);
      expect(rb.getVideoConfig()).toBe(vConfig);
      expect(rb.getAudioConfig()).toBe(aConfig);
      expect(rb.getStats().totalBytes).toBe(0);

      rb.push(
        {
          mediaType: "audio",
          flags: AUDIO_FLAG.KEYFRAME,
          streamEpoch: 1,
          ptsUs: 50_000n,
          isKeyframe: true,
          frameBytes: new Uint8Array(200),
        },
        false,
      );
      rb.push(
        {
          mediaType: "video",
          flags: VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 100_000n,
          isKeyframe: true,
          frameBytes: new Uint8Array(300),
        },
        false,
      );
      rb.push(
        {
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 200_000n,
          isKeyframe: false,
          frameBytes: new Uint8Array(200),
        },
        false,
      );
      rb.push(
        {
          mediaType: "video",
          flags: VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 1_000_000n,
          isKeyframe: true,
          frameBytes: new Uint8Array(400),
        },
        false,
      );

      expect(rb.getStats().totalBytes).toBe(400);
      expect(rb.getStats().oldestMediaPtsUs).toBe(1_000_000n);

      rb.push(
        {
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 1_100_000n,
          isKeyframe: false,
          frameBytes: new Uint8Array(700),
        },
        false,
      );
      expect(rb.getStats().entryCount).toBe(2);
      expect(rb.getStats().oldestMediaPtsUs).toBe(1_000_000n);

      expect(rb.sliceFromKeyframe(500_000n, 5_000)).toHaveLength(2);
      expect(rb.sliceFromKeyframe(0n, 500)).toHaveLength(0);
    });
  });
  describe("Spec 03 AC-03 通信断からの無欠落復旧と 10 秒上限 BUFFER_HOLD", () => {
    it("AC-03: updates CatchupPacer EWMA drain rate and recovers 9-second tunnel disconnect cleanly without BUFFER_HOLD", async () => {
      const clock = new FakeClock();
      const pacer = new CatchupPacer({ clock });

      pacer.recordProgress({ renderedPtsUs: 0, nowMs: 1_000 });
      pacer.recordProgress({ renderedPtsUs: 400_000, nowMs: 2_000 });
      expect(pacer.getDrainRate()).toBeCloseTo(0.7 * 1.0 + 0.3 * 0.4, 5);
      expect(pacer.getFlowProfile().congested).toBe(true);

      pacer.flush();
      expect(pacer.getFlowProfile().congested).toBe(false);
      pacer.recordSocketStall();
      pacer.recordSocketStall();
      pacer.recordSocketStall();
      expect(pacer.getFlowProfile().congested).toBe(true);

      const harness = await createStreamingHarness({
        targetBufferMs: 10_000,
      });
      const { transport: primary1, outcome: auth1 } = await harness.connectPrimary("p-1");
      harness.controller.ingestEncodedPacket({
        mediaType: "video",
        flags: VIDEO_FLAG.CONFIG,
        streamEpoch: 1,
        ptsUs: 0n,
        payload: new Uint8Array([0xaa]),
      });
      harness.controller.ingestEncodedPacket({
        mediaType: "video",
        flags: VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC,
        streamEpoch: 1,
        ptsUs: 1_000_000n,
        payload: new Uint8Array([1]),
      });
      harness.controller.handlePrimaryFeedback("p-1", 1, 1_000_000, 100, 100);

      harness.session.handleDisconnect("p-1", 1006);
      harness.controller.handleSocketRemoved("p-1");
      // サーバー残量 9 秒（上限 10 秒未満）の通信断: BUFFER_HOLD に入らず無欠落で保持する。
      for (let sec = 2; sec <= 10; sec += 1) {
        harness.clock.advanceByMs(1_000);
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: (sec % 2 === 0 ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: BigInt(sec) * 1_000_000n,
          payload: new Uint8Array([sec]),
        });
      }
      expect(harness.controller.getState().kind).toBe("LIVE");

      const primary2 = new FakeSessionTransport("p-2");
      const reconn = await harness.session.authenticateToken(primary2, auth1.session.token, true);
      expect(reconn.ok).toBe(true);
      harness.controller.handleSessionActivated("p-2", 1, 1_000_000n);
      expect(harness.controller.getState().kind).toBe("CATCHUP");

      harness.controller.handlePrimaryFeedback("p-2", 1, 8_000_000, 500, 500);
      harness.clock.advanceByMs(200);
      // targetBufferMs > 0 では初期バックログ送出完了後も CATCHUP を維持する（armed-idle、Spec 03 AC-23）。
      expect(harness.controller.getState().kind).toBe("CATCHUP");
      const recoveredPts = decodeMediaFrames(primary2).map((f) => f.ptsUs);
      expect(recoveredPts).toContain(2_000_000n);
      expect(recoveredPts).toContain(10_000_000n);
      expect(primary1.sentFrames.length).toBeGreaterThan(0);
      harness.controller.dispose();
    });

    it("AC-03/AC-10: ローカル 30 秒保持中はサーバー側最大 10 秒（合計 40 秒）で BUFFER_HOLD し、ローカル残量も含め <=250ms まで再生し切ってから解除する", async () => {
      const harness = await createStreamingHarness({ targetBufferMs: 30_000 });
      try {
        const { outcome: auth1 } = await harness.connectPrimary("p-1");
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.CONFIG,
          streamEpoch: 1,
          ptsUs: 0n,
          payload: new Uint8Array([0xaa]),
        });
        // ローカル 30 秒保持（確認済み 1s・最新生成 31s）を再現。
        for (let sec = 1; sec <= 31; sec += 1) {
          harness.controller.ingestEncodedPacket({
            mediaType: "video",
            flags: (sec % 5 === 1 ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC,
            streamEpoch: 1,
            ptsUs: BigInt(sec) * 1_000_000n,
            payload: new Uint8Array([sec]),
          });
        }
        harness.controller.handlePrimaryFeedback("p-1", 1, 1_000_000, 30_000, 30_000);
        expect(harness.controller.getState().kind).toBe("LIVE");

        // 切断後も直前のローカル保持 30 秒を維持し、9 秒分の新規生成（合計 39 秒）では HOLD しない。
        harness.session.handleDisconnect("p-1", 1006);
        harness.controller.handleSocketRemoved("p-1");
        for (let sec = 32; sec <= 40; sec += 1) {
          harness.controller.ingestEncodedPacket({
            mediaType: "video",
            flags: (sec % 5 === 1 ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC,
            streamEpoch: 1,
            ptsUs: BigInt(sec) * 1_000_000n,
            payload: new Uint8Array([sec]),
          });
        }
        expect(harness.controller.getState().kind).toBe("LIVE");

        // 10 秒目の新規生成（PTS 41s、合計 40 秒・サーバー残量 10 秒）で BUFFER_HOLD 発動。
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 41_000_000n,
          payload: new Uint8Array([41]),
        });
        expect(harness.controller.getState().kind).toBe("BUFFER_HOLD");

        // 再参加して既生成 40 秒分を排水。
        const primary2 = new FakeSessionTransport("p-2");
        const reconn = await harness.session.authenticateToken(primary2, auth1.session.token, true);
        expect(reconn.ok).toBe(true);
        harness.controller.handleSessionActivated("p-2", 1, 1_000_000n);
        expect(harness.controller.getState().kind).toBe("BUFFER_HOLD");

        // 送出完了後もクライアントにローカル残量 2 秒が残っている間は早期解除しない（映像飛び防止）。
        harness.controller.handlePrimaryFeedback("p-2", 1, 39_000_000, 2_000, 2_000);
        for (let i = 0; i < 20; i += 1) {
          harness.clock.advanceByMs(50);
        }
        expect(harness.catchupPacer.isDrained()).toBe(true);
        expect(harness.controller.getState().kind).toBe("BUFFER_HOLD");

        // 残り 500 ms でもまだ解除しない。
        harness.controller.handlePrimaryFeedback("p-2", 1, 40_500_000, 500, 500);
        expect(harness.controller.getState().kind).toBe("BUFFER_HOLD");

        // 全体残量 200 ms・ローカル残量 200 ms（<= 250 ms）まで再生し切った時点で解除→LIVE。
        harness.controller.handlePrimaryFeedback("p-2", 1, 40_800_000, 200, 200);
        expect(harness.lifecycleEvents).toContain("EXIT_HOLD:DRAINED");
        expect(harness.controller.getState().kind).toBe("LIVE");
        expect(harness.controller.getState().streamEpoch).toBe(2);
      } finally {
        harness.controller.dispose();
      }
    });
  });
  describe("仕様 02 AC-07 セカンダリ参加バックログ", () => {
    it("仕様 02 AC-07: プライマリがライブ端より 300 ms 以上後方を視聴中にセカンダリが参加した場合、プライマリ確認済み PTS 付近のキーフレームから追っかけ配送を開始する", async () => {
      const harness = await createStreamingHarness({ maxSeconds: 60, maxBytes: 48 * 1024 * 1024 });
      await harness.connectPrimary("p-1");

      // 2s 間隔でキーフレーム、ライブ端 5s まで映像を蓄積し、プライマリは 2.0s 地点を再生確認済みとする。
      for (let sec = 1; sec <= 5; sec += 1) {
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: (sec % 2 === 0 ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: BigInt(sec) * 1_000_000n,
          payload: new Uint8Array([sec]),
        });
      }
      harness.controller.handlePrimaryFeedback("p-1", 1, 2_000_000, 100, 100);
      expect(harness.session.getPrimaryConfirmedPtsUs(1)).toBe(2_000_000n);

      const { transport: secondary } = await harness.connectSecondary("s-1");
      const joinedPts = decodeMediaFrames(secondary).map((frame) => frame.ptsUs);

      // 確認済み PTS 付近（2s のキーフレーム境界）から 5s までの GOP が届き、それより前は送らない。
      expect(joinedPts).toContain(2_000_000n);
      expect(joinedPts).toContain(5_000_000n);
      expect(joinedPts).not.toContain(1_000_000n);

      harness.controller.dispose();
    });

    it("仕様 02 AC-07: プライマリがライブ端付近（lag ≤ 300 ms）の参加では追っかけ配送せずライブエッジ配信のみとする", async () => {
      const harness = await createStreamingHarness({ maxSeconds: 60, maxBytes: 48 * 1024 * 1024 });
      await harness.connectPrimary("p-1");

      for (let sec = 1; sec <= 5; sec += 1) {
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: (sec % 2 === 0 ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: BigInt(sec) * 1_000_000n,
          payload: new Uint8Array([sec]),
        });
      }
      harness.controller.handlePrimaryFeedback("p-1", 1, 4_800_000, 100, 100);

      const { transport: secondary } = await harness.connectSecondary("s-1");
      expect(decodeMediaFrames(secondary).map((frame) => frame.ptsUs)).toEqual([]);

      // 以降のライブ配信は従来通りセカンダリへ届く。
      secondary.sentFrames.length = 0;
      harness.controller.ingestEncodedPacket({
        mediaType: "video",
        flags: VIDEO_FLAG.AVCC,
        streamEpoch: 1,
        ptsUs: 5_100_000n,
        payload: new Uint8Array([6]),
      });
      expect(decodeMediaFrames(secondary).map((frame) => frame.ptsUs)).toContain(5_100_000n);

      harness.controller.dispose();
    });

    it("仕様 02 AC-07: 参加バックログの送出は WS ヒステリシス（High 水位）を迂回できず、超過停止後はライブ経路のヒステリシスで復帰する", async () => {
      const harness = await createStreamingHarness({
        maxSeconds: 60,
        maxBytes: 48 * 1024 * 1024,
        videoBitrate: 2_000_000,
      });
      await harness.connectPrimary("p-1");

      // 100 ms 間隔・40 KB 級フレーム 40 本（約 1.6 MB, PTS 1〜4s）を蓄積。確認済み PTS 2.2s で lag 1.8s
      // （BUFFER_HOLD 回避）ながら追っかけ対象バックログ ≈840 KB > highWaterBytes を成立させる。
      const payload = new Uint8Array(40_000).fill(7);
      for (let deci = 10; deci <= 40; deci += 1) {
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: (deci % 10 === 0 ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: BigInt(deci) * 100_000n,
          payload,
        });
      }
      harness.controller.handlePrimaryFeedback("p-1", 1, 2_200_000, 100, 100);

      // bufferedAmount が送出で成長するセカンダリ（同期ループで排水されない最悪条件）。
      const { transport: secondary } = await harness.connectSecondary("s-1", {
        autoGrowBuffered: true,
      });

      // highWaterBytes = 2 Mbps × 3 s / 8 = 750 KB。バックログ全量ではなく 1 フレーム超過上限で停止する。
      const highWaterBytes = Math.round((2_000_000 / 8) * LIVE_HYSTERESIS_BOUNDS.windowSeconds);
      const sentBytes = secondary.sentFrames.reduce((sum, frame) => sum + frame.byteLength, 0);
      expect(secondary.sentFrames.length).toBeGreaterThan(1);
      expect(sentBytes).toBeGreaterThan(highWaterBytes);
      expect(sentBytes).toBeLessThanOrEqual(highWaterBytes + 45_000);

      // 排水後（Low 水位以下 + キーフレーム）はライブ経路のヒステリシスが復帰し配信が続く。
      secondary.setBufferedAmount(0);
      harness.controller.ingestEncodedPacket({
        mediaType: "video",
        flags: VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC,
        streamEpoch: 1,
        ptsUs: 4_100_000n,
        payload: new Uint8Array([41]),
      });
      expect(decodeMediaFrames(secondary).map((frame) => frame.ptsUs)).toContain(4_100_000n);

      harness.controller.dispose();
    });
  });
  describe("Spec 03 AC-09 確認済み PTS 基準占有率と epoch リセット", () => {
    it("AC-09: treats unreceived confirmed PTS as 0% occupancy and keeps occupancy from rising during LIVE GOP skip while audio playback advances", async () => {
      const harness = await createStreamingHarness({ maxSeconds: 60, maxBytes: 48 * 1024 * 1024 });
      const { transport: primary } = await harness.connectPrimary("p-1");

      for (let sec = 1; sec <= 55; sec += 1) {
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: (sec % 2 === 0 ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: BigInt(sec) * 1_000_000n,
          payload: new Uint8Array([sec]),
        });
      }
      expect(harness.controller.getState().kind).toBe("LIVE");
      expect(harness.session.getPrimaryConfirmedPtsUs(1)).toBeNull();
      harness.controller.clearBufferAndQueues();

      primary.setBufferedAmount(2_000_000);
      for (let sec = 1; sec <= 58; sec += 1) {
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: BigInt(sec) * 1_000_000n,
          payload: new Uint8Array([sec]),
        });
        harness.controller.ingestEncodedPacket({
          mediaType: "audio",
          flags: AUDIO_FLAG.KEYFRAME,
          streamEpoch: 1,
          ptsUs: BigInt(sec) * 1_000_000n,
          payload: new Uint8Array([sec]),
        });
        harness.controller.handlePrimaryFeedback("p-1", 1, sec * 1_000_000, 50, 50);
      }
      expect(harness.controller.getState().kind).toBe("LIVE");
      expect(harness.lifecycleEvents).toEqual([]);
      harness.controller.dispose();
    });
  });
  describe("Spec 03 AC-06 単一遷移関数排他とリソース解放", () => {
    it("AC-06: drives all transitions exclusively through transitionStreamingState, clears confirmed PTS across STREAM_RESET/CATCHUP interaction, and cleans up resources on dispose", async () => {
      let releaseResetGate!: () => void;
      const harness = await createStreamingHarness({
        asyncResetGate: () =>
          new Promise<void>((resolve) => {
            releaseResetGate = resolve;
          }),
      });
      const { transport: primary } = await harness.connectPrimary("p-1");

      await harness.controller.handleUserInteraction(harness.clock.nowMs());
      expect(harness.controller.getState().kind).toBe("INTERACTIVE");
      harness.clock.advanceByMs(3_999);
      expect(harness.controller.getState().kind).toBe("INTERACTIVE");
      harness.clock.advanceByMs(1);
      expect(harness.controller.getState().kind).toBe("LIVE");

      harness.controller.onPowerSleep();
      expect(harness.controller.getState().kind).toBe("STANDBY");
      await harness.controller.handleUserInteraction(harness.clock.nowMs());
      expect(harness.controller.getState().kind).toBe("STANDBY");
      primary.sentFrames.length = 0;
      harness.controller.ingestEncodedPacket({
        mediaType: "video",
        flags: VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC,
        streamEpoch: 1,
        ptsUs: 10_000n,
        payload: new Uint8Array([9]),
      });
      expect(decodeMediaFrames(primary)).toHaveLength(0);

      harness.setEpoch(2);
      harness.controller.onPowerActive(2);
      harness.controller.broadcastPowerState("ACTIVE", 2);
      expect(harness.controller.getState()).toEqual({ kind: "LIVE", streamEpoch: 2 });
      harness.controller.ingestEncodedPacket({
        mediaType: "video",
        flags: VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC,
        streamEpoch: 2,
        ptsUs: 50_000_000n,
        payload: new Uint8Array([8]),
      });
      harness.controller.handlePrimaryFeedback("p-1", 2, 40_000_000, 50, 50);
      expect(harness.session.getPrimaryConfirmedPtsUs(2)).toBe(40_000_000n);
      expect(harness.ringBuffer.getStats().entryCount).toBe(1);

      harness.controller.handleStreamReset(3);
      harness.setEpoch(3);
      expect(harness.ringBuffer.getStats().entryCount).toBe(0);
      expect(harness.controller.getState()).toEqual({ kind: "LIVE", streamEpoch: 3 });
      expect(harness.session.getPrimaryConfirmedPtsUs(3)).toBeNull();
      expect(harness.session.getPrimarySyncMetadata().primaryRenderedPts).toBeNull();

      harness.controller.handlePrimaryFeedback("p-1", 2, 41_000_000, 50, 50);
      expect(harness.session.getPrimaryConfirmedPtsUs(3)).toBeNull();
      harness.controller.ingestEncodedPacket({
        mediaType: "video",
        flags: VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC,
        streamEpoch: 3,
        ptsUs: 0n,
        payload: new Uint8Array([7]),
      });
      expect(harness.controller.getState().kind).toBe("LIVE");
      harness.controller.handlePrimaryFeedback("p-1", 3, 50_000, 50, 50);
      expect(harness.session.getPrimaryConfirmedPtsUs(3)).toBe(50_000n);

      // Concurrent DOWN -> UP interactions in CATCHUP share a single in-flight encoder reset.
      harness.controller.dispatchEvent({
        type: "SESSION_ACTIVATED",
        streamEpoch: 3,
        resumeCatchup: { targetBufferMs: 10_000, resumePtsUs: 0 },
      });
      expect(harness.controller.getState().kind).toBe("CATCHUP");
      const firstTap = harness.controller.handleUserInteraction(harness.clock.nowMs());
      const secondTap = harness.controller.handleUserInteraction(harness.clock.nowMs() + 20);
      releaseResetGate();
      await Promise.all([firstTap, secondTap]);
      expect(harness.getInteractiveResetCalls()).toBe(1);
      expect(harness.controller.getState().kind).toBe("INTERACTIVE");
      expect(harness.controller.getState().streamEpoch).toBe(4);
      expect(harness.session.getPrimaryConfirmedPtsUs(4)).toBeNull();
      expect(harness.catchupPacer.isDrained()).toBe(true);

      // INTERACTIVE expires back to LIVE, then BUFFER_HOLD -> USER_INTERACTION emits BUFFER_HOLD(false) and resumes INTERACTIVE on new epoch.
      harness.clock.advanceByMs(4_000);
      expect(harness.controller.getState().kind).toBe("LIVE");
      harness.controller.onPowerHoldEntered(harness.clock.nowMs());
      expect(harness.controller.getState().kind).toBe("BUFFER_HOLD");
      primary.sentFrames.length = 0;
      await harness.controller.handleUserInteraction(harness.clock.nowMs());
      expect(harness.lifecycleEvents).toContain("EXIT_HOLD:INTERACTION");
      expect(harness.controller.getState().kind).toBe("INTERACTIVE");
      expect(harness.controller.getState().streamEpoch).toBe(5);
      expect(decodeControls(primary).some((c) => c.type === "BUFFER_HOLD" && !c.active)).toBe(true);

      // dispose() clears ring buffer and guards against post-dispose timer re-arming.
      harness.controller.ingestEncodedPacket({
        mediaType: "video",
        flags: VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC,
        streamEpoch: 5,
        ptsUs: 100_000n,
        payload: new Uint8Array([1]),
      });
      expect(harness.ringBuffer.getStats().entryCount).toBe(1);
      harness.controller.dispose();
      expect(harness.ringBuffer.getStats().entryCount).toBe(0);
      await harness.controller.handleUserInteraction(harness.clock.nowMs());
      harness.clock.advanceByMs(10_000);
      expect(harness.controller.getState().kind).toBe("INTERACTIVE");
    });
  });

  const feedBacklog = (
    harness: Awaited<ReturnType<typeof createStreamingHarness>>,
    epoch: number,
    fromSec: number,
    toSec: number,
  ) => {
    for (let sec = fromSec; sec <= toSec; sec += 1) {
      harness.controller.ingestEncodedPacket({
        mediaType: "video",
        flags: (sec % 5 === 1 ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC,
        streamEpoch: epoch,
        ptsUs: BigInt(sec) * 1_000_000n,
        payload: new Uint8Array([sec % 256]),
      });
    }
  };

  const videoPts = (transport: FakeSessionTransport): bigint[] =>
    decodeMediaFrames(transport)
      .filter((f) => f.channel === CHANNEL_ID.VIDEO && f.ptsUs > 0n)
      .map((f) => f.ptsUs);

  describe("Spec 03 AC-19 30 秒超バックログの head 間引きと再開アンカー基準の CATCHUP 排水", () => {
    it("AC-19: ローカル 30 秒保持後に 9 秒断（計 39 秒）で再参加すると間引き後先頭キーフレーム(11s)から窓(21s)まで即送出し、古い確認済み PTS でも永久停止しない", async () => {
      const harness = await createStreamingHarness({ targetBufferMs: 10_000 });
      try {
        const { outcome: auth1 } = await harness.connectPrimary("p-1");
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.CONFIG,
          streamEpoch: 1,
          ptsUs: 0n,
          payload: new Uint8Array([0xaa]),
        });
        // ローカル 30 秒保持（確認済み 1s・最新 31s）の状態で切断し、サーバー残量 9 秒（計 39 秒）を蓄積。
        feedBacklog(harness, 1, 1, 31);
        harness.controller.handlePrimaryFeedback("p-1", 1, 1_000_000, 30_000, 30_000);

        harness.session.handleDisconnect("p-1", 1006);
        harness.controller.handleSocketRemoved("p-1");
        feedBacklog(harness, 1, 32, 40);

        const primary2 = new FakeSessionTransport("p-2");
        const reconn = await harness.session.authenticateToken(primary2, auth1.session.token, true);
        expect(reconn.ok).toBe(true);
        harness.controller.handleSessionActivated("p-2", 1, 1_000_000n);
        expect(harness.controller.getState().kind).toBe("CATCHUP");

        for (let i = 0; i < 10; i += 1) {
          harness.clock.advanceByMs(50);
        }
        const sent = videoPts(primary2);
        // 39 秒 backlog（1s..40s）→ max(2×10s, 30s)=30s 超過で 11s キーフレームへ head 間引き。
        expect(sent).toContain(11_000_000n);
        expect(sent.filter((p) => p >= 2_000_000n && p < 11_000_000n)).toHaveLength(0);
        expect(sent.filter((p) => p > 21_000_000n)).toHaveLength(0);

        // 再生進捗で基準点は確認済み PTS へ合流し、残余が継続供給される。
        harness.controller.handlePrimaryFeedback("p-2", 1, 15_000_000, 500, 500);
        for (let i = 0; i < 10; i += 1) {
          harness.clock.advanceByMs(50);
        }
        const afterProgress = videoPts(primary2);
        expect(afterProgress).toContain(25_000_000n);
        expect(afterProgress.filter((p) => p > 25_000_000n)).toHaveLength(0);
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });

    it("AC-19: 切断前に clientBufferedMs=12,000 を報告済みでも再参加時に滞留スナップショットが破棄され排水が始まる", async () => {
      const harness = await createStreamingHarness({ targetBufferMs: 10_000 });
      try {
        const { outcome: auth1 } = await harness.connectPrimary("p-1");
        feedBacklog(harness, 1, 1, 13);
        harness.controller.handlePrimaryFeedback("p-1", 1, 1_000_000, 12_000, 12_000);

        harness.session.handleDisconnect("p-1", 1006);
        harness.controller.handleSocketRemoved("p-1");
        feedBacklog(harness, 1, 14, 21);

        const primary2 = new FakeSessionTransport("p-2");
        const reconn = await harness.session.authenticateToken(primary2, auth1.session.token, true);
        expect(reconn.ok).toBe(true);
        harness.controller.handleSessionActivated("p-2", 1, 1_000_000n);
        for (let i = 0; i < 10; i += 1) {
          harness.clock.advanceByMs(50);
        }
        expect(videoPts(primary2)).toContain(1_000_000n);
        expect(videoPts(primary2)).toContain(11_000_000n);
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });
  });

  describe("Spec 03 AC-21 操作直後の瞬断でも resume catchup は発火する", () => {
    it("AC-21: 操作直後（アイドル条件未充足）の継続引き継ぎ参加でも resume catchup は発火する", async () => {
      const harness = await createStreamingHarness({ targetBufferMs: 10_000 });
      try {
        const { outcome: auth1 } = await harness.connectPrimary("p-1");
        feedBacklog(harness, 1, 1, 2);
        harness.controller.handlePrimaryFeedback("p-1", 1, 1_000_000, 300, 300);

        // 操作直後の瞬断を再現する（最終操作から idleToBufferSeconds=5 秒未満で再参加する）。
        await harness.controller.handleUserInteraction(harness.clock.nowMs());
        const resetEpoch = harness.getEpoch();
        feedBacklog(harness, resetEpoch, 1, 2);
        harness.controller.handlePrimaryFeedback("p-1", resetEpoch, 1_000_000, 300, 300);

        harness.session.handleDisconnect("p-1", 1006);
        harness.controller.handleSocketRemoved("p-1");
        feedBacklog(harness, resetEpoch, 3, 20);

        const primary2 = new FakeSessionTransport("p-2");
        const reconn = await harness.session.authenticateToken(primary2, auth1.session.token, true);
        expect(reconn.ok).toBe(true);
        harness.controller.handleSessionActivated("p-2", resetEpoch, 1_000_000n);
        expect(harness.controller.getState().kind).toBe("CATCHUP");
        for (let i = 0; i < 10; i += 1) {
          harness.clock.advanceByMs(50);
        }
        expect(videoPts(primary2)).toContain(1_000_000n);
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });
  });

  describe("Spec 03 AC-22 1.0x 平衡下での CATCHUP 時間シフト継続と無損失供給", () => {
    it("AC-22: 17 秒 backlog（ローカル 9 秒＋サーバー残量 8 秒）で生成・再生とも 1.0x を 60 秒継続すると、head 間引きも LIVE 自動遷移も起きず、供給は永久停止せず送出は PTS 順に連続する", async () => {
      const harness = await createStreamingHarness({ targetBufferMs: 10_000 });
      try {
        const { outcome: auth1 } = await harness.connectPrimary("p-1");
        feedBacklog(harness, 1, 1, 10);
        harness.controller.handlePrimaryFeedback("p-1", 1, 1_000_000, 9_000, 9_000);

        harness.session.handleDisconnect("p-1", 1006);
        harness.controller.handleSocketRemoved("p-1");
        // ローカル 9 秒＋サーバー新規 8 秒 = 17 秒（targetBufferMs < B かつ S=8s < 10s）。
        feedBacklog(harness, 1, 11, 18);

        const primary2 = new FakeSessionTransport("p-2");
        const reconn = await harness.session.authenticateToken(primary2, auth1.session.token, true);
        expect(reconn.ok).toBe(true);
        harness.controller.handleSessionActivated("p-2", 1, 1_000_000n);
        expect(harness.controller.getState().kind).toBe("CATCHUP");
        for (let i = 0; i < 10; i += 1) {
          harness.clock.advanceByMs(50);
        }

        let prevSent = videoPts(primary2).length;
        expect(prevSent).toBeGreaterThan(0);
        // 初回バースト受信後のクライアント保持量（9s）をフィードバックし、1.0x 平衡に入る。
        harness.controller.handlePrimaryFeedback("p-2", 1, 1_000_000, 9_000, 9_000);
        for (let sec = 19; sec <= 78; sec += 1) {
          feedBacklog(harness, 1, sec, sec); // 生成 1.0x
          const confirmedUs = (sec - 17) * 1_000_000; // 再生 1.0x（確認 PTS は 1 秒から 1.0x で進行）
          harness.controller.handlePrimaryFeedback("p-2", 1, confirmedUs, 9_000, 9_000);
          harness.clock.advanceByMs(1_000);
          const sent = videoPts(primary2);
          expect(sent.length).toBeGreaterThan(prevSent); // 供給が継続する（永久停止しない）
          prevSent = sent.length;
        }

        // head 間引きなし: 再開アンカー以降のフレームが間隙なく送出されている。
        const sent = new Set(videoPts(primary2));
        for (let sec = 1; sec <= 68; sec += 1) {
          expect(sent.has(BigInt(sec) * 1_000_000n)).toBe(true);
        }

        // 1.0x 保存則: 残余が排水されないため CATCHUP が維持され、LIVE 自動遷移・epoch 変更は起きない。
        const state = harness.controller.getState();
        expect(state.kind).toBe("CATCHUP");
        expect(state.streamEpoch).toBe(1);
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });
  });

  const mediaEntry = (ptsUs: bigint, isKeyframe = false): BufferedMediaEntry => ({
    mediaType: "video",
    flags: isKeyframe ? VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC : VIDEO_FLAG.AVCC,
    streamEpoch: 1,
    ptsUs,
    isKeyframe,
    frameBytes: new Uint8Array([0x65]),
  });

  describe("Spec 03 AC-23 初期バックログ ≤ targetBufferMs の無欠落継続", () => {
    it("AC-23: targetBufferMs > 0 では pacer が初期送出完了後も armed-idle を保ち、CATCHUP_DRAINED は不発で後続 enqueue がポンプを再開する", () => {
      const clock = new FakeClock(1_000_000);
      const emittedPts: bigint[] = [];
      let drainedCalls = 0;
      const pacer = new CatchupPacer({ clock });
      pacer.start(
        [mediaEntry(1_000_000n, true), mediaEntry(2_000_000n)],
        10_000,
        (entry) => {
          emittedPts.push(entry.ptsUs);
          return true;
        },
        () => {
          drainedCalls += 1;
        },
      );
      expect(emittedPts).toEqual([1_000_000n, 2_000_000n]);
      expect(pacer.isDrained()).toBe(true);
      expect(drainedCalls).toBe(0);
      pacer.enqueue(mediaEntry(3_000_000n));
      clock.advanceByMs(2);
      expect(emittedPts).toContain(3_000_000n);
      expect(drainedCalls).toBe(0);
    });

    it("AC-23: 8 秒バックログの再参加後、初期送出完了後も CATCHUP を維持して 1.0x を 60 秒継続供給し head 間引き 0 件", async () => {
      const harness = await createStreamingHarness({ targetBufferMs: 10_000 });
      try {
        const { outcome: auth1 } = await harness.connectPrimary("p-1");
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.CONFIG,
          streamEpoch: 1,
          ptsUs: 0n,
          payload: new Uint8Array([0xaa]),
        });
        feedBacklog(harness, 1, 1, 2);
        harness.controller.handlePrimaryFeedback("p-1", 1, 1_000_000, 300, 300);

        harness.session.handleDisconnect("p-1", 1006);
        harness.controller.handleSocketRemoved("p-1");
        // B = 8 秒 ≤ targetBufferMs: 時間シフト領域の非間引きバックログ。
        feedBacklog(harness, 1, 3, 8);

        const primary2 = new FakeSessionTransport("p-2");
        const reconn = await harness.session.authenticateToken(primary2, auth1.session.token, true);
        expect(reconn.ok).toBe(true);
        harness.controller.handleSessionActivated("p-2", 1, 1_000_000n);
        expect(harness.controller.getState().kind).toBe("CATCHUP");
        for (let i = 0; i < 10; i += 1) {
          harness.clock.advanceByMs(50);
        }
        const initial = videoPts(primary2);
        for (let sec = 1; sec <= 8; sec += 1) {
          expect(initial).toContain(BigInt(sec) * 1_000_000n);
        }
        expect(harness.controller.getState().kind).toBe("CATCHUP");
        expect(
          decodeControls(primary2).some(
            (c) => c.type === "STREAM_STATE" && c.state.kind === "LIVE",
          ),
        ).toBe(false);

        // 1.0x の生成・再生で 60 秒継続: CATCHUP_DRAINED 不発・head 間引き 0 件・永久供給。
        let prevSent = initial.length;
        for (let sec = 9; sec <= 68; sec += 1) {
          feedBacklog(harness, 1, sec, sec);
          harness.controller.handlePrimaryFeedback("p-2", 1, (sec - 7) * 1_000_000, 8_000, 300);
          harness.clock.advanceByMs(1_000);
          const sent = videoPts(primary2);
          expect(sent.length).toBeGreaterThan(prevSent);
          prevSent = sent.length;
        }
        const sentSet = new Set(videoPts(primary2));
        for (let sec = 1; sec <= 68; sec += 1) {
          expect(sentSet.has(BigInt(sec) * 1_000_000n)).toBe(true);
        }
        const state = harness.controller.getState();
        expect(state.kind).toBe("CATCHUP");
        expect(state.streamEpoch).toBe(1);
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });
  });

  describe("Spec 03 AC-24 CATCHUP_DRAINED は targetBufferMs === 0 でのみ発火する", () => {
    it("AC-24: targetBufferMs === 0 では pacer が送出完了時に onDrained を発火して非武装化する", () => {
      const clock = new FakeClock(1_000_000);
      const emittedPts: bigint[] = [];
      let drainedCalls = 0;
      const pacer = new CatchupPacer({ clock });
      pacer.start(
        [mediaEntry(1_000_000n, true)],
        0,
        (entry) => {
          emittedPts.push(entry.ptsUs);
          return true;
        },
        () => {
          drainedCalls += 1;
        },
      );
      expect(emittedPts).toEqual([1_000_000n]);
      expect(drainedCalls).toBe(1);
      pacer.enqueue(mediaEntry(2_000_000n));
      expect(pacer.getQueueSize()).toBe(0);
      expect(emittedPts).toHaveLength(1);
    });

    it("AC-24: targetBufferMs = 0 では送出完了後に CATCHUP_DRAINED → LIVE となり STREAM_STATE LIVE がブロードキャストされる", async () => {
      const harness = await createStreamingHarness({ targetBufferMs: 0 });
      try {
        const { outcome: auth1 } = await harness.connectPrimary("p-1");
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.CONFIG,
          streamEpoch: 1,
          ptsUs: 0n,
          payload: new Uint8Array([0xaa]),
        });
        feedBacklog(harness, 1, 1, 3);
        harness.controller.handlePrimaryFeedback("p-1", 1, 1_000_000, 300, 300);

        harness.session.handleDisconnect("p-1", 1006);
        harness.controller.handleSocketRemoved("p-1");

        const primary2 = new FakeSessionTransport("p-2");
        const reconn = await harness.session.authenticateToken(primary2, auth1.session.token, true);
        expect(reconn.ok).toBe(true);
        harness.controller.handleSessionActivated("p-2", 1, 1_000_000n);
        expect(harness.controller.getState().kind).toBe("CATCHUP");

        // target=0 の実効ウィンドウ下限 400 ms: 確認済み PTS を 400 ms 刻で前進させ 1s..3s を排水する。
        for (const confirmedUs of [1_600_000, 2_000_000, 2_600_000]) {
          harness.controller.handlePrimaryFeedback("p-2", 1, confirmedUs, 0, 0);
          harness.clock.advanceByMs(2);
        }
        expect(videoPts(primary2)).toContain(2_000_000n);
        expect(videoPts(primary2)).toContain(3_000_000n);
        expect(harness.controller.getState().kind).toBe("LIVE");
        expect(
          decodeControls(primary2).some(
            (c) => c.type === "STREAM_STATE" && c.state.kind === "LIVE",
          ),
        ).toBe(true);
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });
  });

  describe("Spec 03 AC-25 LIVE 輻輳からの CATCHUP タイムシフト移行", () => {
    it("AC-25: 高水位超過で epoch を進めずに CATCHUP へ遷移し、ブロードキャスト後の CONFIG 再送と再シーディング送出で移行区間無欠落を再配送する", async () => {
      const harness = await createStreamingHarness();
      try {
        const { transport: primary } = await harness.connectPrimary();
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.CONFIG,
          streamEpoch: 1,
          ptsUs: 0n,
          payload: new Uint8Array([0xaa]),
        });
        feedBacklog(harness, 1, 1, 3);
        harness.controller.handlePrimaryFeedback("p-1", 1, 1_000_000, 300, 300);
        primary.sentFrames.length = 0;

        // 高水位（1 Mbps で 512 KiB）超過: 映像デルタが輻輳を引き起こして移行する。
        primary.setBufferedAmount(600_000);
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 4_000_000n,
          payload: new Uint8Array([4]),
        });
        expect(harness.controller.getState().kind).toBe("CATCHUP");
        expect(harness.controller.getState().streamEpoch).toBe(1);

        // ソケットガード（128 KiB）以下の回復: 再シーディングされた移行区間が無欠落で再配送される。
        primary.setBufferedAmount(0);
        harness.clock.advanceByMs(2);

        const sequence = primary.sentFrames.map((frame) => {
          if (frame[0] === CHANNEL_ID.CONTROL_RESPONSE) {
            const msg = decodeServerControlFrame(frame);
            return msg.type === "STREAM_STATE" && msg.state.kind === "CATCHUP"
              ? "STREAM_CATCHUP"
              : "OTHER_CONTROL";
          }
          const media = decodeMediaFrame(frame);
          return (media.flags & VIDEO_FLAG.CONFIG) !== 0 ? "CONFIG" : `MEDIA:${media.ptsUs}`;
        });
        const broadcastIdx = sequence.indexOf("STREAM_CATCHUP");
        expect(broadcastIdx).toBeGreaterThanOrEqual(0);
        const configIdx = sequence.indexOf("CONFIG", broadcastIdx + 1);
        expect(configIdx).toBeGreaterThan(broadcastIdx);
        const mediaIdx = sequence.findIndex(
          (entry, i) => i > configIdx && entry.startsWith("MEDIA:"),
        );
        expect(mediaIdx).toBeGreaterThan(configIdx);

        const migrated = videoPts(primary).filter((pts) => pts >= 1_000_000n);
        for (const expected of [1_000_000n, 2_000_000n, 3_000_000n, 4_000_000n]) {
          expect(migrated).toContain(expected);
        }

        // 移行後の新規生成フレームは pacer 経由で継続供給され、CATCHUP を維持する。
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 5_000_000n,
          payload: new Uint8Array([5]),
        });
        harness.clock.advanceByMs(2);
        expect(videoPts(primary)).toContain(5_000_000n);
        expect(harness.controller.getState().kind).toBe("CATCHUP");
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });
  });

  describe("Spec 03 AC-26 低遅延 3 のヒステリシス GOP スキップ維持", () => {
    it("AC-26: targetBufferMs === 0 では高水位超過でも LIVE 自己遷移を維持し映像 GOP スキップが継続する", async () => {
      const harness = await createStreamingHarness({ targetBufferMs: 0 });
      try {
        const { transport: primary } = await harness.connectPrimary();
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.CONFIG,
          streamEpoch: 1,
          ptsUs: 0n,
          payload: new Uint8Array([0xaa]),
        });
        harness.controller.handlePrimaryFeedback("p-1", 1, 1_000_000, 300, 300);
        primary.sentFrames.length = 0;

        primary.setBufferedAmount(600_000);
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 2_000_000n,
          payload: new Uint8Array([2]),
        });
        expect(harness.controller.getState().kind).toBe("LIVE");
        expect(decodeMediaFrames(primary)).toHaveLength(0);
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });

    it("AC-26: INTERACTIVE 中でも再開アンカー既知の高水位超過で状態自己遷移を維持する", async () => {
      const harness = await createStreamingHarness();
      try {
        const { transport: primary } = await harness.connectPrimary();
        await harness.controller.handleUserInteraction(harness.clock.nowMs());
        const epoch = harness.getEpoch();
        expect(harness.controller.getState().kind).toBe("INTERACTIVE");
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.CONFIG,
          streamEpoch: epoch,
          ptsUs: 0n,
          payload: new Uint8Array([0xaa]),
        });
        harness.controller.handlePrimaryFeedback("p-1", epoch, 1_000_000, 300, 300);
        primary.sentFrames.length = 0;

        primary.setBufferedAmount(600_000);
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: epoch,
          ptsUs: 2_000_000n,
          payload: new Uint8Array([2]),
        });
        expect(harness.controller.getState().kind).toBe("INTERACTIVE");
        expect(decodeMediaFrames(primary)).toHaveLength(0);
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });

    it("AC-26: セカンダリ輻輳は遷移を commit せず、プライマリの配送と状態は無影響である", async () => {
      const harness = await createStreamingHarness();
      try {
        const { transport: primary } = await harness.connectPrimary();
        const { transport: secondary } = await harness.connectSecondary();
        primary.setBufferedAmount(0);
        secondary.setBufferedAmount(600_000);
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 2_000_000n,
          payload: new Uint8Array([2]),
        });
        expect(harness.controller.getState().kind).toBe("LIVE");
        expect(videoPts(primary)).toContain(2_000_000n);
        expect(decodeMediaFrames(secondary)).toHaveLength(0);
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });
  });

  describe("Spec 03 AC-27 (server streaming 振る舞い) エンドツーエンド実滞留超過による CATCHUP タイムシフト移行", () => {
    it("AC-27: ws.bufferedAmount が 0 のままでも未消費遅延が閾値を持続超過すると epoch を進めずに CATCHUP へ遷移し、移行区間を無欠落で再配送する", async () => {
      const harness = await createStreamingHarness();
      try {
        const { transport: primary } = await harness.connectPrimary();
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.CONFIG,
          streamEpoch: 1,
          ptsUs: 0n,
          payload: new Uint8Array([0xaa]),
        });
        feedBacklog(harness, 1, 1, 3);
        // 確認済み PTS = 1 秒。ws.bufferedAmount は通して 0 のまま（トンネル滞留の再現）。
        harness.controller.handlePrimaryFeedback("p-1", 1, 1_000_000, 300, 300);
        primary.sentFrames.length = 0;

        // 最新生成 PTS 4 秒 → 未消費遅延 3 秒 > 閾値 2 秒（初超過: 持続窓内のため非遷移）。
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 4_000_000n,
          payload: new Uint8Array([4]),
        });
        expect(harness.controller.getState().kind).toBe("LIVE");

        // 持続 500 ms 以上 → STREAM_LAG_DETECTED で移行。epoch は進めない。
        harness.clock.advanceByMs(600);
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 4_100_000n,
          payload: new Uint8Array([5]),
        });
        expect(harness.controller.getState().kind).toBe("CATCHUP");
        expect(harness.controller.getState().streamEpoch).toBe(1);

        // ブロードキャスト → CONFIG 再送 → 再シーディング送出の順序と無欠落再配送（確認済み PTS 以降）。
        harness.clock.advanceByMs(2);
        const sequence = primary.sentFrames.map((frame) => {
          if (frame[0] === CHANNEL_ID.CONTROL_RESPONSE) {
            const msg = decodeServerControlFrame(frame);
            return msg.type === "STREAM_STATE" && msg.state.kind === "CATCHUP"
              ? "STREAM_CATCHUP"
              : "OTHER_CONTROL";
          }
          const media = decodeMediaFrame(frame);
          return (media.flags & VIDEO_FLAG.CONFIG) !== 0 ? "CONFIG" : `MEDIA:${media.ptsUs}`;
        });
        const broadcastIdx = sequence.indexOf("STREAM_CATCHUP");
        expect(broadcastIdx).toBeGreaterThanOrEqual(0);
        const configIdx = sequence.indexOf("CONFIG", broadcastIdx + 1);
        expect(configIdx).toBeGreaterThan(broadcastIdx);
        const migrated = videoPts(primary).filter((pts) => pts >= 1_000_000n);
        for (const expected of [1_000_000n, 2_000_000n, 3_000_000n, 4_000_000n, 4_100_000n]) {
          expect(migrated).toContain(expected);
        }
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });
  });

  describe("Spec 03 AC-28 (server streaming 振る舞い) 低遅延 3 条件におけるエンドツーエンド実滞留非遷移", () => {
    it("AC-28: targetBufferMs === 0 では遅延が閾値相当を持続超過しても LIVE 自己遷移を維持する", async () => {
      const harness = await createStreamingHarness({ targetBufferMs: 0 });
      try {
        await harness.connectPrimary();
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.CONFIG,
          streamEpoch: 1,
          ptsUs: 0n,
          payload: new Uint8Array([0xaa]),
        });
        harness.controller.handlePrimaryFeedback("p-1", 1, 1_000_000, 300, 300);
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 4_000_000n,
          payload: new Uint8Array([4]),
        });
        harness.clock.advanceByMs(600);
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 8_000_000n,
          payload: new Uint8Array([8]),
        });
        expect(harness.controller.getState().kind).toBe("LIVE");
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });

    it("AC-28: INTERACTIVE 中でも遅延が持続超過しても状態自己遷移を維持する", async () => {
      const harness = await createStreamingHarness();
      try {
        await harness.connectPrimary();
        await harness.controller.handleUserInteraction(harness.clock.nowMs());
        const epoch = harness.getEpoch();
        expect(harness.controller.getState().kind).toBe("INTERACTIVE");
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.CONFIG,
          streamEpoch: epoch,
          ptsUs: 0n,
          payload: new Uint8Array([0xaa]),
        });
        harness.controller.handlePrimaryFeedback("p-1", epoch, 1_000_000, 300, 300);
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: epoch,
          ptsUs: 4_000_000n,
          payload: new Uint8Array([4]),
        });
        harness.clock.advanceByMs(600);
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: epoch,
          ptsUs: 8_000_000n,
          payload: new Uint8Array([8]),
        });
        expect(harness.controller.getState().kind).toBe("INTERACTIVE");
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });

    it("AC-28: SECONDARY_STREAMING 構成でセカンダリから遅延フィードバックを投入しても非遷移であり、健全なプライマリの配送は無影響である", async () => {
      const harness = await createStreamingHarness();
      try {
        const { transport: primary } = await harness.connectPrimary("p-1");
        await harness.connectSecondary("s-1");
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.CONFIG,
          streamEpoch: 1,
          ptsUs: 0n,
          payload: new Uint8Array([0xaa]),
        });
        // 健全なプライマリ: 確認済み PTS 3.9 秒・リング最新とほぼ同期（未消費遅延は閾値未満）。
        harness.controller.handlePrimaryFeedback("p-1", 1, 3_900_000, 300, 300);
        primary.sentFrames.length = 0;
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 4_100_000n,
          payload: new Uint8Array([4]),
        });
        // セカンダリからの遅延フィードバック投入: handlePrimaryFeedback の role ゲート
        // （プライマリ ID 不一致）で即時 return するため、プライマリの確認済み PTS を汚染せず
        // evaluateLiveLagMigration も発火させない。
        harness.controller.handlePrimaryFeedback("s-1", 1, 1_000_000, 300, 300);
        harness.clock.advanceByMs(600);
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 4_200_000n,
          payload: new Uint8Array([8]),
        });
        // role ゲートが効いていなければセカンダリ確認済み 1 秒で遅延 3.1 秒が閾値を持続超過し CATCHUP へ遷移する。
        expect(harness.controller.getState().kind).toBe("LIVE");
        expect(videoPts(primary)).toContain(4_200_000n);
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });
  });

  describe("Spec 03 AC-29 単発スパイクおよびフィードバック鮮度切れ時の非移行", () => {
    it("AC-29: 閾値超過が 500 ms 未満で復帰する単発スパイクでは移行せず LIVE を維持する", async () => {
      const harness = await createStreamingHarness();
      try {
        await harness.connectPrimary();
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.CONFIG,
          streamEpoch: 1,
          ptsUs: 0n,
          payload: new Uint8Array([0xaa]),
        });
        harness.controller.handlePrimaryFeedback("p-1", 1, 1_000_000, 300, 300);
        // 4 秒スパイク到着（初超過: 持続カウンタ武装）。
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 4_000_000n,
          payload: new Uint8Array([4]),
        });
        // 200 ms 未満で確認済み PTS が追随し遅延が閾値以下へ復帰 → カウンタリセット。
        harness.clock.advanceByMs(200);
        harness.controller.handlePrimaryFeedback("p-1", 1, 3_900_000, 300, 300);
        harness.clock.advanceByMs(600);
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 4_100_000n,
          payload: new Uint8Array([5]),
        });
        expect(harness.controller.getState().kind).toBe("LIVE");
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });

    it("AC-29: フィードバック鮮度 5,000 ms 超では遅延が持続超過していても移行しない", async () => {
      const harness = await createStreamingHarness();
      try {
        await harness.connectPrimary();
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.CONFIG,
          streamEpoch: 1,
          ptsUs: 0n,
          payload: new Uint8Array([0xaa]),
        });
        harness.controller.handlePrimaryFeedback("p-1", 1, 1_000_000, 300, 300);
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 4_000_000n,
          payload: new Uint8Array([4]),
        });
        // 長期間フィードバック不在（鮮度 5,100 ms）→ 安全側ゲートで非発火。
        harness.clock.advanceByMs(5_100);
        harness.controller.ingestEncodedPacket({
          mediaType: "video",
          flags: VIDEO_FLAG.AVCC,
          streamEpoch: 1,
          ptsUs: 4_100_000n,
          payload: new Uint8Array([5]),
        });
        expect(harness.controller.getState().kind).toBe("LIVE");
        harness.controller.dispose();
      } finally {
        harness.controller.dispose();
      }
    });
  });
});
