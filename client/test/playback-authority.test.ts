import {
  CHANNEL_ID,
  type MediaFrame,
  PROTOCOL_TIMING,
  VIDEO_FEED_DEPTH_CONSTANTS,
  VIDEO_FLAG,
} from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import {
  type Canvas2DContextLike,
  type CanvasElementLike,
  PlaybackController,
  type VideoDecoderAdapter,
  type VideoDecoderConfigProbe,
  type VideoDecoderFactory,
  type VideoFrameLike,
} from "../src/media/index.js";
import type {
  ClientClock,
  ClientTimerHandle,
  WsClientHandlers,
  WsConnectionStatus,
  WsTransportPort,
} from "../src/transport/ports.js";

class FakeClock implements ClientClock {
  private currentMs: number;
  private nextId = 1;
  private readonly timers = new Set<{
    readonly id: number;
    readonly fireAtMs: number;
    readonly callback: () => void;
    cancelled: boolean;
  }>();

  constructor(initialMs = 10_000) {
    this.currentMs = initialMs;
  }

  nowMs(): number {
    return this.currentMs;
  }

  setTimeout(callback: () => void, delayMs: number): ClientTimerHandle {
    const entry = {
      id: this.nextId++,
      fireAtMs: this.currentMs + Math.max(0, delayMs),
      callback,
      cancelled: false,
    };
    this.timers.add(entry);
    return {
      cancel: () => {
        entry.cancelled = true;
        this.timers.delete(entry);
      },
    };
  }

  clearTimeout(handle: ClientTimerHandle): void {
    handle.cancel();
  }

  advanceBy(ms: number): void {
    const targetMs = this.currentMs + ms;
    while (true) {
      let nextTimer: {
        readonly id: number;
        readonly fireAtMs: number;
        readonly callback: () => void;
        cancelled: boolean;
      } | null = null;
      for (const timer of this.timers) {
        if (!timer.cancelled && timer.fireAtMs <= targetMs) {
          if (
            nextTimer === null ||
            timer.fireAtMs < nextTimer.fireAtMs ||
            (timer.fireAtMs === nextTimer.fireAtMs && timer.id < nextTimer.id)
          ) {
            nextTimer = timer;
          }
        }
      }
      if (nextTimer === null) {
        break;
      }
      this.timers.delete(nextTimer);
      this.currentMs = Math.max(this.currentMs, nextTimer.fireAtMs);
      nextTimer.callback();
    }
    this.currentMs = targetMs;
  }
}

class FakeWsTransport implements WsTransportPort {
  readonly sentFrames: Uint8Array[] = [];

  connect(_url: string, _handlers: WsClientHandlers): void {}

  sendBinary(data: Uint8Array): boolean {
    this.sentFrames.push(new Uint8Array(data));
    return true;
  }

  disconnect(): void {}

  getStatus(): WsConnectionStatus {
    return "CONNECTED";
  }
}

class TrackedVideoFrame implements VideoFrameLike {
  closed = false;

  constructor(
    readonly timestamp: number,
    readonly codedWidth = 1280,
    readonly codedHeight = 720,
    readonly duration: number | null = 33_333,
  ) {}

  get displayWidth(): number {
    return this.codedWidth;
  }

  get displayHeight(): number {
    return this.codedHeight;
  }

  allocationSize(): number {
    return this.codedWidth * this.codedHeight * 2;
  }

  close(): void {
    this.closed = true;
  }
}

class FakeCanvasElement implements CanvasElementLike {
  width = 0;
  height = 0;

  getContext(_contextId: "2d"): Canvas2DContextLike | null {
    return {
      fillStyle: "",
      drawImage: () => {},
      fillRect: () => {},
      clearRect: () => {},
    };
  }
}

interface FakeVideoDecoderInstance extends VideoDecoderAdapter {
  emitError(error: Error): void;
  readonly decodedTimestamps: number[];
}

class FakeVideoDecoderFactory implements VideoDecoderFactory {
  readonly instances: FakeVideoDecoderInstance[] = [];

  getLatestInstance(): FakeVideoDecoderInstance | undefined {
    return this.instances[this.instances.length - 1];
  }

  async isConfigSupported(_config: VideoDecoderConfigProbe): Promise<boolean> {
    return true;
  }

  create(callbacks: {
    readonly onOutput: (frame: VideoFrameLike) => void;
    readonly onError: (error: Error) => void;
  }): VideoDecoderAdapter {
    const decodedTimestamps: number[] = [];
    const instance: FakeVideoDecoderInstance = {
      state: "configured" as const,
      decodeQueueSize: 0,
      decodedTimestamps,
      configure: () => {},
      decode: (_payload, timestampUs) => {
        decodedTimestamps.push(timestampUs);
        callbacks.onOutput(new TrackedVideoFrame(timestampUs));
      },
      close: () => {},
      emitError: (error) => {
        callbacks.onError(error);
      },
    };
    this.instances.push(instance);
    return instance;
  }
}

// SPS/PPS を含む妥当な Annex-B 設定（既存 playback-avsync テストと同形式）。
const SAMPLE_ANNEXB_SPS_PPS = new Uint8Array([
  0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xec, 0x04, 0x40, 0x00,
  0x00, 0x03, 0x00, 0x40, 0x00, 0x00, 0x0f, 0x03, 0xc6, 0x0c, 0x65, 0x80, 0x00, 0x00, 0x00, 0x01,
  0x68, 0xce, 0x38, 0x80,
]);

function makeVideoFrame(
  streamEpoch: number,
  ptsUs: number,
  flags: number,
  payload: Uint8Array = new Uint8Array([0, 0, 0, 2, 0x65, 0x88]),
): MediaFrame {
  return {
    channel: CHANNEL_ID.VIDEO,
    flags,
    streamEpoch,
    ptsUs: BigInt(ptsUs),
    payload,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

interface Rig {
  readonly controller: PlaybackController;
  readonly clock: FakeClock;
  readonly transport: FakeWsTransport;
  readonly videoFactory: FakeVideoDecoderFactory;
  resetCalls: number;
}

function makeRig(initialPrimaryAuthority: boolean): Rig {
  const clock = new FakeClock(1_000);
  const transport = new FakeWsTransport();
  const videoFactory = new FakeVideoDecoderFactory();
  let resetCalls = 0;
  const controller = new PlaybackController({
    transport,
    onRequestStreamReset: () => {
      resetCalls += 1;
    },
    clock,
    videoDecoderFactory: videoFactory,
    initialPrimaryAuthority,
  });
  controller.attachCanvas(new FakeCanvasElement());
  return {
    get resetCalls() {
      return resetCalls;
    },
    set resetCalls(value: number) {
      resetCalls = value;
    },
    controller,
    clock,
    transport,
    videoFactory,
  };
}

async function driveToRenderingLive(rig: Rig, streamEpoch: number): Promise<void> {
  rig.controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch });
  rig.controller.handleMediaFrame(
    makeVideoFrame(streamEpoch, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS),
  );
  await flushMicrotasks();
  rig.controller.handleMediaFrame(
    makeVideoFrame(streamEpoch, 0, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC),
  );
}

function decodedTotal(rig: Rig): number {
  return rig.videoFactory.instances.reduce((sum, inst) => sum + inst.decodedTimestamps.length, 0);
}

describe("仕様 04 AC-11 配信権威の排他送出", () => {
  it("AC-11: セカンダリ権威では feedback も配信リセット要求も送出されず、同一条件の PRIMARY 権威のみが送出する", async () => {
    const primary = makeRig(true);
    const secondary = makeRig(false);
    await driveToRenderingLive(primary, 1);
    await driveToRenderingLive(secondary, 1);
    expect(decodedTotal(primary)).toBeGreaterThan(0);
    expect(decodedTotal(secondary)).toBeGreaterThan(0);

    primary.clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
    secondary.clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
    expect(primary.transport.sentFrames.length).toBeGreaterThan(0);
    expect(secondary.transport.sentFrames.length).toBe(0);

    primary.videoFactory.getLatestInstance()?.emitError(new Error("primary fault"));
    secondary.videoFactory.getLatestInstance()?.emitError(new Error("secondary fault"));
    primary.clock.advanceBy(VIDEO_FEED_DEPTH_CONSTANTS.errorRecoveryDelayMs);
    secondary.clock.advanceBy(VIDEO_FEED_DEPTH_CONSTANTS.errorRecoveryDelayMs);
    await flushMicrotasks();
    expect(primary.resetCalls).toBeGreaterThan(0);
    expect(secondary.resetCalls).toBe(0);

    // 権威を付与すると同一条件で送出が有効化される（ゲートが排他的権威判定のみであることを確認）。
    secondary.controller.setPrimaryAuthority(true);
    secondary.clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
    expect(secondary.transport.sentFrames.length).toBeGreaterThan(0);
  });
});

describe("仕様 04 AC-12 処分後の静寂", () => {
  it("AC-12: dispose() 後は権威を戻しても送出・デコード投入・タイマー発火がいずれも 0 件であり、権威の復活は発生しない", async () => {
    const rig = makeRig(true);
    await driveToRenderingLive(rig, 1);
    rig.clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
    expect(rig.transport.sentFrames.length).toBeGreaterThan(0);

    // セカンダリ権威へ落としてから処分し、PRIMARY への復活を試みる。
    rig.controller.setPrimaryAuthority(false);
    rig.controller.dispose();
    rig.controller.setPrimaryAuthority(true);

    const sentBefore = rig.transport.sentFrames.length;
    const decodedBefore = decodedTotal(rig);
    const instancesBefore = rig.videoFactory.instances.length;
    rig.resetCalls = 0;

    rig.controller.handleMediaFrame(makeVideoFrame(2, 0, VIDEO_FLAG.CONFIG));
    rig.controller.handleMediaFrame(
      makeVideoFrame(2, 33_333, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC),
    );
    rig.videoFactory.getLatestInstance()?.emitError(new Error("post-dispose fault"));
    rig.clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs * 2 + 5_000);
    await flushMicrotasks();

    expect(rig.transport.sentFrames.length).toBe(sentBefore);
    expect(decodedTotal(rig)).toBe(decodedBefore);
    expect(rig.videoFactory.instances.length).toBe(instancesBefore);
    expect(rig.resetCalls).toBe(0);
  });
});
