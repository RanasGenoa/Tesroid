import {
  AUDIO_FLAG,
  CHANNEL_ID,
  calculateVideoFeedDepthLimit,
  decodeClientControlFrame,
  decodeMetricsFrame,
  decodeTelemetryFrame,
  encodeMediaFrame,
  INTERACTION_TIMEOUT_MS,
  type MediaFrame,
  PROTOCOL_TIMING,
  STREAM_BOUNDS,
  selectClientBufferingMode,
  type TelemetryCategory,
  VIDEO_FEED_DEPTH_CONSTANTS,
  VIDEO_FLAG,
  type WsCloseCode,
} from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import { attachGlobalAudioUnlock } from "../src/input/audio-unlock.js";
import {
  AUDIO_PLAYER_CONSTANTS,
  type AudioBufferLike,
  type AudioBufferSourceNodeLike,
  type AudioContextFactory,
  type AudioContextLike,
  type AudioDataLike,
  type AudioDecoderAdapter,
  type AudioDecoderConfigSpec,
  type AudioDecoderFactory,
  type AudioGainNodeLike,
  AudioPlayerPipeline,
  audioBacklogPolicyFromBufferingMode,
  type Canvas2DContextLike,
  Canvas2DRenderer,
  type CanvasElementLike,
  CatchupVideoQueue,
  LiveVideoQueue,
  MasterSyncClock,
  PlaybackController,
  playbackPtsUsFromState,
  StreamEpochGate,
  SYNC_CLOCK_CONSTANTS,
  selectLiveEdgeReanchorPolicy,
  selectSyncPolicy,
  type VideoDecoderAdapter,
  type VideoDecoderConfigProbe,
  type VideoDecoderFactory,
  VideoDecoderPipeline,
  type VideoFrameLike,
} from "../src/media/index.js";
import { ClientMetricsCollector, ClientTelemetryReporter } from "../src/observability/index.js";
import { AppStore, BrowserTabSessionStorage } from "../src/state/index.js";
import type {
  ClientClock,
  ClientTimerHandle,
  WsClientHandlers,
  WsConnectionStatus,
  WsTransportPort,
} from "../src/transport/ports.js";
import {
  FakeMemoryStorage,
  FakeRestClient,
  FakeWsTransport as HarnessWsTransport,
} from "./helpers/ui-harness.js";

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
  connected = true;

  connect(_url: string, _handlers: WsClientHandlers): void {}

  sendBinary(data: Uint8Array): boolean {
    if (!this.connected) {
      return false;
    }
    this.sentFrames.push(new Uint8Array(data));
    return true;
  }

  disconnect(_code?: WsCloseCode, _reason?: string): void {
    this.connected = false;
  }

  getStatus(): WsConnectionStatus {
    return this.connected ? "CONNECTED" : "DISCONNECTED";
  }
}

class TrackedVideoFrame implements VideoFrameLike {
  closed = false;
  closeCount = 0;

  constructor(
    readonly timestamp: number,
    readonly codedWidth = 1280,
    readonly codedHeight = 720,
    readonly duration: number | null = 33_333,
    private readonly customBytes?: number,
  ) {}

  get displayWidth(): number {
    return this.codedWidth;
  }

  get displayHeight(): number {
    return this.codedHeight;
  }

  allocationSize(): number {
    return this.customBytes ?? this.codedWidth * this.codedHeight * 2;
  }

  close(): void {
    this.closed = true;
    this.closeCount += 1;
  }
}

class TrackedAudioData implements AudioDataLike {
  closed = false;
  closeCount = 0;

  constructor(
    readonly timestamp: number,
    readonly format: AudioSampleFormat | null = "f32-planar",
    readonly numberOfFrames = 960,
    readonly numberOfChannels = 2,
    readonly sampleRate = 48_000,
    private readonly sampleValue = 0.25,
  ) {}

  copyTo(destination: AllowSharedBufferSource, options: AudioDataCopyToOptions): void {
    const target =
      destination instanceof Float32Array
        ? destination
        : new Float32Array(
            ArrayBuffer.isView(destination) ? destination.buffer : destination,
            ArrayBuffer.isView(destination) ? destination.byteOffset : 0,
            destination.byteLength / 4,
          );
    const fillVal = options.planeIndex === 1 ? -this.sampleValue : this.sampleValue;
    target.fill(fillVal);
  }

  close(): void {
    this.closed = true;
    this.closeCount += 1;
  }
}

class FakeCanvasElement implements CanvasElementLike {
  width = 0;
  height = 0;
  requestedContextId: string | null = null;
  requestedContextOptions: CanvasRenderingContext2DSettings | undefined;
  readonly drawnTimestamps: number[] = [];
  throwOnDraw = false;

  private readonly ctx: Canvas2DContextLike = {
    fillStyle: "#000000",
    drawImage: (image) => {
      if (this.throwOnDraw) {
        throw new Error("draw failed");
      }
      this.drawnTimestamps.push(image.timestamp);
    },
    fillRect: () => {},
    clearRect: () => {},
  };

  getContext(
    contextId: "2d",
    options?: CanvasRenderingContext2DSettings,
  ): Canvas2DContextLike | null {
    this.requestedContextId = contextId;
    this.requestedContextOptions = options;
    return this.ctx;
  }
}

interface FakeVideoDecoderInstance extends VideoDecoderAdapter {
  emitOutput(frame: VideoFrameLike): void;
  emitError(error: Error): void;
  readonly decodedTimestamps: number[];
  configuredWith: VideoDecoderConfigProbe | null;
}

class FakeVideoDecoderFactory implements VideoDecoderFactory {
  readonly probedConfigs: VideoDecoderConfigProbe[] = [];
  readonly instances: FakeVideoDecoderInstance[] = [];
  readonly createdFrames: TrackedVideoFrame[] = [];
  autoOutput = true;
  simulatedQueueSize = 0;
  supportHandler: (config: VideoDecoderConfigProbe) => Promise<boolean> = async () => true;
  onConfiguredHook?: (config: VideoDecoderConfigProbe) => void;

  getLatestInstance(): FakeVideoDecoderInstance | undefined {
    return this.instances[this.instances.length - 1];
  }

  async isConfigSupported(config: VideoDecoderConfigProbe): Promise<boolean> {
    this.probedConfigs.push(config);
    return this.supportHandler(config);
  }

  create(callbacks: {
    readonly onOutput: (frame: VideoFrameLike) => void;
    readonly onError: (error: Error) => void;
  }): VideoDecoderAdapter {
    let state: "unconfigured" | "configured" | "closed" = "unconfigured";
    const decodedTimestamps: number[] = [];
    const factory = this;
    const instance: FakeVideoDecoderInstance = {
      get state() {
        return state;
      },
      get decodeQueueSize() {
        return factory.simulatedQueueSize;
      },
      decodedTimestamps,
      configuredWith: null,
      configure: (cfg) => {
        state = "configured";
        instance.configuredWith = cfg;
        factory.onConfiguredHook?.(cfg);
      },
      decode: (_payload, timestampUs) => {
        decodedTimestamps.push(timestampUs);
        if (factory.autoOutput) {
          const frame = new TrackedVideoFrame(timestampUs);
          factory.createdFrames.push(frame);
          callbacks.onOutput(frame);
        }
      },
      close: () => {
        state = "closed";
      },
      emitOutput: (frame) => {
        callbacks.onOutput(frame);
      },
      emitError: (error) => {
        callbacks.onError(error);
      },
    };
    this.instances.push(instance);
    return instance;
  }
}

interface FakeAudioDecoderInstance extends AudioDecoderAdapter {
  emitOutput(data: AudioDataLike): void;
  configuredWith: AudioDecoderConfigSpec | null;
}

class FakeAudioDecoderFactory implements AudioDecoderFactory {
  readonly instances: FakeAudioDecoderInstance[] = [];
  readonly createdAudioData: TrackedAudioData[] = [];
  configureCount = 0;
  defaultFormat: AudioSampleFormat = "f32-planar";
  supportHandler: (config: AudioDecoderConfigSpec) => Promise<boolean> = async () => true;

  getLatestInstance(): FakeAudioDecoderInstance | undefined {
    return this.instances[this.instances.length - 1];
  }

  async isConfigSupported(config: AudioDecoderConfigSpec): Promise<boolean> {
    return this.supportHandler(config);
  }

  create(callbacks: {
    readonly onOutput: (data: AudioDataLike) => void;
    readonly onError: (error: Error) => void;
  }): AudioDecoderAdapter {
    let state: "unconfigured" | "configured" | "closed" = "unconfigured";
    const instance: FakeAudioDecoderInstance = {
      get state() {
        return state;
      },
      get decodeQueueSize() {
        return 0;
      },
      configuredWith: null,
      configure: (cfg) => {
        state = "configured";
        instance.configuredWith = cfg;
        this.configureCount += 1;
      },
      decode: (_payload, timestampUs) => {
        const audioData = new TrackedAudioData(timestampUs, this.defaultFormat);
        this.createdAudioData.push(audioData);
        callbacks.onOutput(audioData);
      },
      close: () => {
        state = "closed";
      },
      emitOutput: (data) => {
        callbacks.onOutput(data);
      },
    };
    this.instances.push(instance);
    return instance;
  }
}

class FakeAudioContextHarness {
  readonly createdOptions: Array<{
    readonly latencyHint: "interactive";
    readonly sampleRate: number;
  }> = [];
  readonly gainNodes: AudioGainNodeLike[] = [];
  readonly scheduledSources: Array<{
    readonly source: AudioBufferSourceNodeLike;
    readonly startWhenSec: number;
    isStopped: () => boolean;
  }> = [];
  currentTimeSec = 0;
  state: AudioContextState = "suspended";

  readonly factory: AudioContextFactory = (options) => {
    this.createdOptions.push(options);
    const destination = {};
    const gainNode: AudioGainNodeLike = {
      gain: { value: 1 },
      connect: () => {},
      disconnect: () => {},
    };
    this.gainNodes.push(gainNode);

    const harness = this;
    const ctx: AudioContextLike = {
      get state() {
        return harness.state;
      },
      get currentTime() {
        return harness.currentTimeSec;
      },
      sampleRate: options.sampleRate,
      destination,
      resume: async () => {
        harness.state = "running";
        // 実ブラウザと同様に状態変化通知を発火する（仕様 08 AC-10）。
        ctx.onstatechange?.();
      },
      close: async () => {
        harness.state = "closed";
      },
      createGain: () => gainNode,
      createBuffer: (channels, length, sampleRate) => {
        const planes = Array.from({ length: channels }, () => new Float32Array(length));
        const buffer: AudioBufferLike = {
          duration: length / sampleRate,
          length,
          sampleRate,
          numberOfChannels: channels,
          copyToChannel: (src, ch) => {
            planes[ch]?.set(src);
          },
        };
        return buffer;
      },
      createBufferSource: () => {
        let stopped = false;
        const source: AudioBufferSourceNodeLike = {
          buffer: null,
          playbackRate: { value: 1 },
          connect: () => {},
          disconnect: () => {},
          start: (when = 0) => {
            harness.scheduledSources.push({
              source,
              startWhenSec: when,
              isStopped: () => stopped,
            });
          },
          stop: () => {
            stopped = true;
          },
          onended: null,
        };
        return source;
      },
    };
    return ctx;
  };
}

function makeAvcAnnexBConfig(profile = 0x42, level = 0x1f): Uint8Array<ArrayBuffer> {
  return new Uint8Array([
    0x00,
    0x00,
    0x00,
    0x01,
    0x67,
    profile,
    0xc0,
    level,
    0xda,
    0x01,
    0x40,
    0x16,
    0xec,
    0x04,
    0x40,
    0x00,
    0x00,
    0x03,
    0x00,
    0x40,
    0x00,
    0x00,
    0x0f,
    0x03,
    0xc6,
    0x0c,
    0x65,
    0x80,
    0x00,
    0x00,
    0x00,
    0x01,
    0x68,
    0xce,
    0x38,
    0x80,
  ]);
}

const SAMPLE_ANNEXB_SPS_PPS = makeAvcAnnexBConfig(0x42, 0x1f);

const SAMPLE_OPUS_HEAD = new Uint8Array([
  0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 0x01, 0x02, 0x38, 0x01, 0x80, 0xbb, 0x00, 0x00,
  0x00, 0x00, 0x00,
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

function makeAudioFrame(
  streamEpoch: number,
  ptsUs: number,
  flags = 0,
  payload = new Uint8Array([0xfc, 0xff, 0xfe]),
): MediaFrame {
  return {
    channel: CHANNEL_ID.AUDIO,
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

describe("client/media (Spec 04)", () => {
  describe("Spec 04 AC-01 ゼロコピー描画と 100% 解放", () => {
    it("AC-01: renders video solely onto <canvas> (alpha: false, desynchronized: true), accepts AVCC frames without Annex-B fallback, and calls close() on 100% of rendered/dropped/reset VideoFrames and AudioData", async () => {
      const clock = new FakeClock(1_000);
      const canvas = new FakeCanvasElement();
      const renderer = new Canvas2DRenderer(clock);
      renderer.attach(canvas);

      expect(canvas.requestedContextId).toBe("2d");
      expect(canvas.requestedContextOptions).toEqual({ alpha: false, desynchronized: true });

      const renderedFrame = new TrackedVideoFrame(33_000, 960, 540);
      renderer.renderFrame(renderedFrame);
      expect(canvas.width).toBe(960);
      expect(canvas.height).toBe(540);
      expect(canvas.drawnTimestamps).toEqual([33_000]);
      expect(renderedFrame.closed).toBe(true);

      canvas.throwOnDraw = true;
      const errorFrame = new TrackedVideoFrame(66_000);
      expect(() => renderer.renderFrame(errorFrame)).toThrow("draw failed");
      expect(errorFrame.closed).toBe(true);
      canvas.throwOnDraw = false;

      const gate = new StreamEpochGate();
      expect(gate.evaluateVideoFrame(makeVideoFrame(1, 0, VIDEO_FLAG.KEYFRAME)).accept).toBe(false);
      expect(gate.isWaitingForKeyframe()).toBe(true);
      expect(
        gate.evaluateVideoFrame(makeVideoFrame(1, 0, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC)).accept,
      ).toBe(true);
      expect(gate.isWaitingForKeyframe()).toBe(false);

      const transport = new FakeWsTransport();
      const videoFactory = new FakeVideoDecoderFactory();
      const audioFactory = new FakeAudioDecoderFactory();
      const audioHarness = new FakeAudioContextHarness();

      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: audioFactory,
        audioContextFactory: audioHarness.factory,
      });
      controller.attachCanvas(new FakeCanvasElement());
      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      await controller.unlockAudioOnGesture();

      controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
      await flushMicrotasks();

      for (let i = 0; i < 20; i += 1) {
        const flags = i === 0 ? VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC : VIDEO_FLAG.AVCC;
        controller.handleMediaFrame(makeVideoFrame(1, i * 33_333, flags));
        clock.advanceBy(10);
      }
      audioFactory.defaultFormat = "f32-planar";
      for (let i = 0; i < 5; i += 1) {
        controller.handleMediaFrame(makeAudioFrame(1, i * 20_000));
      }
      audioFactory.defaultFormat = "f32";
      for (let i = 5; i < 10; i += 1) {
        controller.handleMediaFrame(makeAudioFrame(1, i * 20_000));
      }

      controller.resetForNewEpoch(2);
      controller.dispose();

      expect(videoFactory.createdFrames.length).toBe(20);
      expect(videoFactory.createdFrames.every((f) => f.closed)).toBe(true);
      expect(audioFactory.createdAudioData.length).toBe(10);
      expect(audioFactory.createdAudioData.every((a) => a.closed)).toBe(true);
    });
  });
  describe("Spec 04 AC-02 streamEpoch 境界保護とキーフレームゲート", () => {
    it("AC-02: drops stale streamEpoch packets before and after decode, resets keyframe gate on delta drop while preserving epoch, orders error recovery reconfigure before reset, cancels recovery on STANDBY, and resolves concurrent configure() in favor of latest call", async () => {
      const clock = new FakeClock(20_000);
      const transport = new FakeWsTransport();
      const videoFactory = new FakeVideoDecoderFactory();
      const audioFactory = new FakeAudioDecoderFactory();
      const audioHarness = new FakeAudioContextHarness();
      const eventLog: string[] = [];

      videoFactory.supportHandler = async (cfg) => cfg.hardwareAcceleration !== "prefer-hardware";
      videoFactory.onConfiguredHook = () => {
        eventLog.push("reconfigured");
      };

      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {
          eventLog.push("reset_requested");
        },
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: audioFactory,
        audioContextFactory: audioHarness.factory,
      });
      const canvas = new FakeCanvasElement();
      controller.attachCanvas(canvas);
      // 飽和破棄のサブケースは live_bound 受理ゲート（AC-21/AC-32）を検証する → 低遅延モード範囲。
      controller.setTargetBufferMs(0);
      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      await controller.unlockAudioOnGesture();

      controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
      await flushMicrotasks();

      expect(videoFactory.probedConfigs.slice(0, 3)).toEqual([
        expect.objectContaining({
          hardwareAcceleration: "prefer-hardware",
          optimizeForLatency: true,
        }),
        expect.objectContaining({
          hardwareAcceleration: "prefer-hardware",
        }),
        expect.objectContaining({
          optimizeForLatency: true,
        }),
      ]);

      // Delta before keyframe in epoch 1 must be discarded.
      controller.handleMediaFrame(makeVideoFrame(1, 33_333, VIDEO_FLAG.AVCC));
      expect(canvas.drawnTimestamps).toEqual([]);
      expect(controller.getStatsSnapshot().waitingForKeyframe).toBe(true);

      // Keyframe unlocks delta decoding; decode queue saturation drops the delta at the pre-decode
      // GOP-safe gate and re-arms for the next keyframe without touching the epoch keyframe gate.
      controller.handleMediaFrame(makeVideoFrame(1, 66_666, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC));
      expect(canvas.drawnTimestamps).toEqual([66_666]);
      expect(controller.getStatsSnapshot().waitingForKeyframe).toBe(false);

      // 飽和境界は coverage 式 limitFrames に追随する（Spec 04 AC-21/AC-32、既定 30 fps で 91 枚）。
      videoFactory.simulatedQueueSize = calculateVideoFeedDepthLimit(STREAM_BOUNDS.fps.default);
      controller.handleMediaFrame(makeVideoFrame(1, 100_000, VIDEO_FLAG.AVCC));
      videoFactory.simulatedQueueSize = 0;
      const overflowSnap = controller.getStatsSnapshot();
      expect(overflowSnap.waitingForKeyframe).toBe(false);
      expect(overflowSnap.droppedFramesDelta).toBe(1);

      // Subsequent delta in epoch 1 is blocked until next keyframe, and epoch 0 stale frames stay rejected.
      controller.handleMediaFrame(makeVideoFrame(1, 133_333, VIDEO_FLAG.AVCC));
      controller.handleMediaFrame(
        makeVideoFrame(0, 133_333, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC),
      );
      expect(canvas.drawnTimestamps).toEqual([66_666]);
      controller.handleMediaFrame(
        makeVideoFrame(1, 166_666, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC),
      );
      clock.advanceBy(100);
      expect(canvas.drawnTimestamps).toEqual([66_666, 166_666]);

      // Advance to streamEpoch = 2 via resetForNewEpoch (flows through STREAM_RESET -> streamingState.streamEpoch stays synced).
      const epoch1Decoder = videoFactory.getLatestInstance();
      controller.resetForNewEpoch(2);
      expect(controller.getStreamingState().streamEpoch).toBe(2);
      expect(controller.getStatsSnapshot().waitingForKeyframe).toBe(true);

      controller.handleMediaFrame(
        makeVideoFrame(1, 200_000, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC),
      );
      controller.handleMediaFrame(makeAudioFrame(1, 200_000));
      expect(epoch1Decoder?.state).toBe("closed");

      const stragglerFrame = new TrackedVideoFrame(200_000);
      epoch1Decoder?.emitOutput(stragglerFrame);
      expect(stragglerFrame.closed).toBe(true);
      expect(canvas.drawnTimestamps).not.toContain(200_000);

      // Configure epoch 2 and verify error recovery runs reconfigure BEFORE onNeedsReset after 150 ms.
      eventLog.length = 0;
      controller.handleMediaFrame(makeVideoFrame(2, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      await flushMicrotasks();
      expect(eventLog).toEqual(["reconfigured"]);
      eventLog.length = 0;

      controller.handleMediaFrame(makeVideoFrame(2, 33_333, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC));
      const epoch2Decoder = videoFactory.getLatestInstance();
      epoch2Decoder?.emitError(new Error("hardware decode fault"));
      expect(epoch2Decoder?.state).toBe("closed");
      expect(controller.getStatsSnapshot().decoderErrorsDelta).toBe(1);

      clock.advanceBy(VIDEO_FEED_DEPTH_CONSTANTS.errorRecoveryDelayMs - 1);
      expect(eventLog).toEqual([]);

      clock.advanceBy(1);
      await flushMicrotasks();
      expect(eventLog).toEqual(["reconfigured", "reset_requested"]);

      // Entering STANDBY within 150ms of decoder error must cancel recovery timer and stop scheduled audio.
      eventLog.length = 0;
      controller.handleMediaFrame(makeAudioFrame(2, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
      await flushMicrotasks();
      for (let i = 0; i < 9; i += 1) {
        controller.handleMediaFrame(makeAudioFrame(2, i * 20_000));
      }
      expect(audioHarness.scheduledSources.length).toBe(9);
      videoFactory.getLatestInstance()?.emitError(new Error("second fault"));
      controller.dispatchStreamingEvent({ type: "POWER_SLEEP" });
      expect(audioHarness.scheduledSources.every((s) => s.isStopped())).toBe(true);
      clock.advanceBy(VIDEO_FEED_DEPTH_CONSTANTS.errorRecoveryDelayMs + 50);
      await flushMicrotasks();
      expect(eventLog).toEqual([]);

      // Concurrent configure(A) then configure(B) must let newer B win when A resolves later.
      const concurrentFactory = new FakeVideoDecoderFactory();
      let resolveProbeA: ((supported: boolean) => void) | undefined;
      let resolveProbeB: ((supported: boolean) => void) | undefined;
      let probeCall = 0;
      concurrentFactory.supportHandler = () => {
        probeCall += 1;
        if (probeCall === 1) {
          return new Promise<boolean>((resolve) => {
            resolveProbeA = resolve;
          });
        }
        return new Promise<boolean>((resolve) => {
          resolveProbeB = resolve;
        });
      };
      const concurrentPipeline = new VideoDecoderPipeline(
        {
          onFrame: (frame) => frame.close(),
          onDecoderError: () => {},
          onNeedsReset: () => {},
        },
        { clock, decoderFactory: concurrentFactory },
      );
      const configA = makeAvcAnnexBConfig(0x42, 0x1e); // avc1.42c01e
      const configB = makeAvcAnnexBConfig(0x64, 0x28); // avc1.64c028
      const promiseA = concurrentPipeline.configure(configA, 1);
      const promiseB = concurrentPipeline.configure(configB, 1);
      resolveProbeB?.(true);
      resolveProbeA?.(true);
      expect(await promiseB).toBe(true);
      expect(await promiseA).toBe(false);
      expect(concurrentFactory.getLatestInstance()?.configuredWith?.codec).toBe("avc1.64c028");

      controller.dispose();
      concurrentPipeline.dispose();
    });
  });
  describe("Spec 04 AC-03 LIVE/CATCHUP キュー分離", () => {
    it("AC-03: separates LIVE and CATCHUP queues, enforces stall buffering vs static screen guard with 450 ms auto-release, and keeps primary mute feedback active", async () => {
      const liveQueue = new LiveVideoQueue(4);
      const liveFrames: TrackedVideoFrame[] = [];
      for (let i = 0; i < 7; i += 1) {
        const f = new TrackedVideoFrame(i * 33_333);
        liveFrames.push(f);
        liveQueue.push({
          streamEpoch: 1,
          ptsUs: f.timestamp,
          isKeyframe: false,
          frame: f,
          receivedAtMs: i * 33,
        });
      }
      expect(liveQueue.getMetrics().count).toBe(4);
      expect(liveQueue.consumeEvictions()).toEqual({ count: 3, maxPtsUs: 2 * 33_333 });
      expect(liveFrames.slice(0, 3).every((f) => f.closed)).toBe(true);
      liveQueue.clearAndCloseAll();
      expect(liveFrames.every((f) => f.closed)).toBe(true);

      // 復号後 CATCHUP スロットはフレーム数上限のみの浅い管理（byte/duration は pre-decode 層、Plan 003 D4）。
      const catchupQueue = new CatchupVideoQueue(3);
      const smallFrames: TrackedVideoFrame[] = [];
      for (let i = 0; i < 6; i += 1) {
        const f = new TrackedVideoFrame(i * 33_333, 1920, 1080, 33_333, 1024);
        smallFrames.push(f);
        catchupQueue.push({
          streamEpoch: 1,
          ptsUs: i * 33_333,
          isKeyframe: i === 0,
          frame: f,
          receivedAtMs: i * 33,
        });
      }
      expect(catchupQueue.getMetrics().count).toBe(3);
      expect(smallFrames.slice(0, 3).every((f) => f.closed)).toBe(true);
      expect(catchupQueue.peek()?.ptsUs).toBe(3 * 33_333);
      catchupQueue.clearAndCloseAll();
      expect(smallFrames.every((f) => f.closed)).toBe(true);

      // LIVE stays LIVE on non-migrating SOCKET_CONGESTED (targetBufferMs === 0); CATCHUP flushes on USER_INTERACTION.
      const clock = new FakeClock(30_000);
      const transport = new FakeWsTransport();
      const videoFactory = new FakeVideoDecoderFactory();
      const audioFactory = new FakeAudioDecoderFactory();
      const audioHarness = new FakeAudioContextHarness();
      let resetCalls = 0;

      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {
          resetCalls += 1;
        },
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: audioFactory,
        audioContextFactory: audioHarness.factory,
      });
      controller.attachCanvas(new FakeCanvasElement());

      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      expect(selectSyncPolicy(controller.getStreamingState())).toBe("MASTER_CLOCK");
      controller.dispatchStreamingEvent({
        type: "SOCKET_CONGESTED",
        targetBufferMs: 0,
        resumePtsUs: null,
      });
      expect(controller.getStreamingState().kind).toBe("LIVE");

      controller.dispatchStreamingEvent({
        type: "SESSION_ACTIVATED",
        streamEpoch: 2,
        resumeCatchup: { targetBufferMs: 10_000, resumePtsUs: 0 },
      });
      expect(controller.getStreamingState().kind).toBe("CATCHUP");
      videoFactory.autoOutput = false;
      controller.handleMediaFrame(makeVideoFrame(2, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      await flushMicrotasks();
      controller.handleMediaFrame(makeVideoFrame(2, 0, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC));
      controller.handleMediaFrame(makeVideoFrame(2, 33_333, VIDEO_FLAG.AVCC));
      const catchupFrame1 = new TrackedVideoFrame(0);
      const catchupFrame2 = new TrackedVideoFrame(33_333);
      videoFactory.getLatestInstance()?.emitOutput(catchupFrame1);
      videoFactory.getLatestInstance()?.emitOutput(catchupFrame2);
      controller.dispatchStreamingEvent({
        type: "USER_INTERACTION",
        atMs: clock.nowMs(),
        newStreamEpoch: 3,
      });
      expect(controller.getStreamingState().kind).toBe("INTERACTIVE");
      expect(catchupFrame1.closed).toBe(true);
      expect(catchupFrame2.closed).toBe(true);

      // Primary mute (setAudioEnabled(false) while isPrimaryAuthority=true) keeps PLAYBACK_FEEDBACK & reset alive;
      // Secondary (setPrimaryAuthority(false)) suppresses both.
      videoFactory.autoOutput = true;
      controller.handleMediaFrame(makeVideoFrame(3, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      await flushMicrotasks();
      controller.setAudioEnabled(false);
      controller.handleMediaFrame(
        makeVideoFrame(3, 500_000, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC),
      );
      clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
      const sentWhileMuted = transport.sentFrames.length;
      expect(sentWhileMuted).toBeGreaterThan(0);
      const feedbackMsg = decodeClientControlFrame(
        transport.sentFrames[sentWhileMuted - 1] ?? new Uint8Array(0),
      );
      expect(feedbackMsg).toEqual(
        expect.objectContaining({
          type: "PLAYBACK_FEEDBACK",
          streamEpoch: 3,
          renderedPtsUs: 500_000,
        }),
      );

      controller.setPrimaryAuthority(false);
      clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
      expect(transport.sentFrames.length).toBe(sentWhileMuted);
      videoFactory.getLatestInstance()?.emitError(new Error("secondary fault"));
      clock.advanceBy(VIDEO_FEED_DEPTH_CONSTANTS.errorRecoveryDelayMs);
      await flushMicrotasks();
      expect(resetCalls).toBe(0);

      // Network stall buffering while audio IS running (RTT spike >= 90ms + arrival gap >= 120ms) vs static screen guard.
      const stallClock = new MasterSyncClock();
      stallClock.recordRttSample(30);
      stallClock.recordRttSample(30);
      stallClock.recordRttSample(30);
      stallClock.recordVideoArrival(0, true);
      stallClock.recordVideoArrival(33, true);
      // Static screen while audio is running (no RTT jump): gap >= 120ms must NOT trigger stall cushion or buffering.
      stallClock.recordVideoArrival(333, true);
      stallClock.notifyVideoQueueEmpty(340, true);
      expect(stallClock.getJitterState()).toEqual({
        adaptiveDelayMs: 0,
        stallCushionMs: 0,
        isBuffering: false,
      });

      // Post-recovery decay test: even when adaptiveDelayMs > 0 from earlier jitter, healthy RTT on static screen does NOT trigger buffering.
      const decayClock = new MasterSyncClock();
      decayClock.recordVideoArrival(0, true);
      decayClock.recordVideoArrival(10, true);
      decayClock.recordVideoArrival(20, true);
      decayClock.recordVideoArrival(30, true);
      decayClock.recordVideoArrival(250, true); // video arrival jitter gives adaptiveDelayMs > 0
      decayClock.recordRttSample(25);
      decayClock.recordRttSample(25);
      decayClock.recordRttSample(25);
      expect(decayClock.getJitterState().adaptiveDelayMs).toBeGreaterThan(0);
      decayClock.recordVideoArrival(500, true);
      decayClock.notifyVideoQueueEmpty(510, true);
      expect(decayClock.getJitterState().isBuffering).toBe(false);

      // True network stall with RTT increase (>= +90 ms jump) while audio IS running activates buffering and 450ms auto-release!
      stallClock.recordRttSample(160);
      stallClock.recordVideoArrival(500, true);
      stallClock.notifyVideoQueueEmpty(510, true);
      expect(stallClock.getJitterState().stallCushionMs).toBeGreaterThanOrEqual(180);
      expect(stallClock.getJitterState().isBuffering).toBe(true);

      // Verify AudioPlayerPipeline 450 ms auto-release timer unholds and resumes scheduling automatically.
      const holdAudioHarness = new FakeAudioContextHarness();
      const holdPlayer = new AudioPlayerPipeline({
        clock,
        decoderFactory: new FakeAudioDecoderFactory(),
        audioContextFactory: holdAudioHarness.factory,
      });
      await holdPlayer.unlock();
      await holdPlayer.configure(SAMPLE_OPUS_HEAD, 1);
      holdPlayer.setHoldForVideoBuffering(true);
      for (let i = 0; i < 9; i += 1) {
        holdPlayer.decode(new Uint8Array([0xfc]), i * 20_000, 1);
      }
      expect(holdAudioHarness.scheduledSources.length).toBe(0);
      clock.advanceBy(449);
      expect(holdAudioHarness.scheduledSources.length).toBe(0);
      clock.advanceBy(1);
      expect(holdAudioHarness.scheduledSources.length).toBe(9);

      controller.dispose();
      holdPlayer.dispose();
    });
  });
  describe("Spec 04 AC-07 音声アンダーラン保護と Opus 設定再送の冪等", () => {
    it("AC-07: keeps audio 1.0x gain 0.88, handles idempotent Opus reconfig and descriptionless fallback, absorbs repeated <40 ms jitter without underrun or anchor drift, and counts >40 ms underrun", async () => {
      const clock = new FakeClock(30_000);
      const standaloneAudioHarness = new FakeAudioContextHarness();
      const standaloneAudioFactory = new FakeAudioDecoderFactory();
      const player = new AudioPlayerPipeline({
        clock,
        decoderFactory: standaloneAudioFactory,
        audioContextFactory: standaloneAudioHarness.factory,
      });
      await player.unlock();
      expect(standaloneAudioHarness.createdOptions[0]).toEqual({
        latencyHint: "interactive",
        sampleRate: AUDIO_PLAYER_CONSTANTS.sampleRate,
      });
      expect(standaloneAudioHarness.gainNodes[0]?.gain.value).toBeCloseTo(
        AUDIO_PLAYER_CONSTANTS.defaultGain,
        5,
      );

      expect(await player.configure(SAMPLE_OPUS_HEAD, 1)).toBe(true);
      for (let i = 0; i < 9; i += 1) {
        player.decode(new Uint8Array([0xfc]), i * 20_000, 1);
      }
      expect(standaloneAudioHarness.scheduledSources.length).toBe(9);
      expect(
        standaloneAudioHarness.scheduledSources.every(
          (entry) => entry.source.playbackRate.value === 1.0,
        ),
      ).toBe(true);

      const countBeforeReconfig = standaloneAudioFactory.configureCount;
      expect(await player.configure(SAMPLE_OPUS_HEAD, 1)).toBe(true);
      expect(standaloneAudioFactory.configureCount).toBe(countBeforeReconfig);

      // OpusHead description rejected by WebCodecs probe -> falls back to descriptionless Opus config and decodes cleanly.
      const fallbackAudioHarness = new FakeAudioContextHarness();
      const fallbackAudioFactory = new FakeAudioDecoderFactory();
      fallbackAudioFactory.supportHandler = async (cfg) => cfg.description === undefined;
      const fallbackPlayer = new AudioPlayerPipeline({
        clock,
        decoderFactory: fallbackAudioFactory,
        audioContextFactory: fallbackAudioHarness.factory,
      });
      await fallbackPlayer.unlock();
      expect(await fallbackPlayer.configure(SAMPLE_OPUS_HEAD, 1)).toBe(true);
      expect(fallbackAudioFactory.getLatestInstance()?.configuredWith?.description).toBeUndefined();
      for (let i = 0; i < 9; i += 1) {
        fallbackPlayer.decode(new Uint8Array([0xfc]), i * 20_000, 1);
      }
      expect(fallbackAudioHarness.scheduledSources.length).toBe(9);
      fallbackPlayer.dispose();

      // 3 repeated 30 ms (< 40 ms) jitter gaps: underrunCount stays 0, gain stays 0.88, and anchor stays synchronized!
      // Initial scheduled end = 0.025 + 0.180 = 0.205s.
      standaloneAudioHarness.currentTimeSec = 0.235; // 30ms gap
      player.decode(new Uint8Array([0xfc]), 9 * 20_000, 1); // pts 180ms..200ms scheduled at 0.235..0.255
      standaloneAudioHarness.currentTimeSec = 0.285; // 30ms gap
      player.decode(new Uint8Array([0xfc]), 10 * 20_000, 1); // pts 200ms..220ms scheduled at 0.285..0.305
      standaloneAudioHarness.currentTimeSec = 0.335; // 30ms gap
      player.decode(new Uint8Array([0xfc]), 11 * 20_000, 1); // pts 220ms..240ms scheduled at 0.335..0.355
      expect(player.getUnderrunCount()).toBe(0);
      expect(standaloneAudioHarness.gainNodes[0]?.gain.value).toBeCloseTo(
        AUDIO_PLAYER_CONSTANTS.defaultGain,
        5,
      );
      // At currentTimeSec = 0.345s (10ms into chunk 11 which spans 220ms..240ms), playbackPtsUs must be 230_000 us (no 90ms error!).
      standaloneAudioHarness.currentTimeSec = 0.345;
      expect(player.getPlaybackPtsUs()).toBeCloseTo(230_000, -1);

      // > 40ms gap triggers underrun cleanly.
      standaloneAudioHarness.currentTimeSec = 0.41;
      player.decode(new Uint8Array([0xfc]), 12 * 20_000, 1);
      expect(player.getUnderrunCount()).toBe(1);

      player.dispose();
    });
  });
  describe("Spec 04 AC-04 統一マスタークロック同期と 4 秒以内収束", () => {
    it("AC-04: converges |avDriftMs| <= 60 ms within 4 seconds via video-only master-clock sync after DIRECT_LIVE->LIVE, 2s burst, +1,500 ms video ahead, and -1,500 ms video lag without hunting for 8+ seconds and preserves mode on early new-epoch frames", async () => {
      const runConvergenceScenario = async (
        scenario: "DIRECT_TO_LIVE" | "BURST_2S" | "AHEAD_1500MS" | "LAG_1500MS",
      ) => {
        const clock = new FakeClock(100_000);
        const transport = new FakeWsTransport();
        const videoFactory = new FakeVideoDecoderFactory();
        const audioFactory = new FakeAudioDecoderFactory();
        const audioHarness = new FakeAudioContextHarness();
        let resetCalls = 0;

        const controller = new PlaybackController({
          transport,
          onRequestStreamReset: () => {
            resetCalls += 1;
          },
          clock,
          videoDecoderFactory: videoFactory,
          audioDecoderFactory: audioFactory,
          audioContextFactory: audioHarness.factory,
        });
        controller.attachCanvas(new FakeCanvasElement());
        controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
        await controller.unlockAudioOnGesture();
        controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
        controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
        await flushMicrotasks();

        let audioProducedMs = 0;
        const pumpAudioTo = (targetAudioMs: number) => {
          while (audioProducedMs < targetAudioMs) {
            controller.handleMediaFrame(makeAudioFrame(1, audioProducedMs * 1_000));
            audioProducedMs += 20;
          }
        };

        pumpAudioTo(200);
        audioHarness.currentTimeSec = AUDIO_PLAYER_CONSTANTS.scheduleLookaheadMs / 1_000;

        let mediaClockMs = 0;
        const advanceAudioAndClock = (dtMs: number) => {
          const steps = Math.max(1, Math.ceil(dtMs / 10));
          const stepMs = dtMs / steps;
          for (let i = 0; i < steps; i += 1) {
            mediaClockMs += stepMs;
            clock.advanceBy(stepMs);
            audioHarness.currentTimeSec += stepMs / 1_000;
            pumpAudioTo(mediaClockMs + 200);
          }
        };

        const step30fpsWithAudio = (durationMs: number, videoOffsetMs = 0) => {
          const steps = Math.round(durationMs / 33);
          for (let s = 0; s < steps; s += 1) {
            advanceAudioAndClock(33);
            controller.handleMediaFrame(
              makeVideoFrame(
                1,
                Math.round((mediaClockMs + videoOffsetMs) * 1_000),
                s === 0 ? VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC : VIDEO_FLAG.AVCC,
              ),
            );
          }
        };

        controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC));
        let totalDrops = 0;

        if (scenario === "DIRECT_TO_LIVE") {
          // Natural INTERACTIVE -> LIVE convergence: video runs +350ms ahead in INTERACTIVE, then 4,000ms timeout enters LIVE.
          controller.dispatchStreamingEvent({
            type: "USER_INTERACTION",
            atMs: clock.nowMs(),
            newStreamEpoch: 1,
          });
          step30fpsWithAudio(500, 350);
          advanceAudioAndClock(INTERACTION_TIMEOUT_MS);
          expect(controller.getStreamingState().kind).toBe("LIVE");
          // Resuming normal 1x video frames converges within 4s via WAIT/render pacing.
          step30fpsWithAudio(1_000, 0);
        } else if (scenario === "BURST_2S") {
          step30fpsWithAudio(500);
          advanceAudioAndClock(2_000);
          for (let i = 0; i < 30; i += 1) {
            controller.handleMediaFrame(
              makeVideoFrame(
                1,
                Math.round((mediaClockMs - 2_000 + i * 33) * 1_000),
                VIDEO_FLAG.AVCC,
              ),
            );
          }
          controller.handleMediaFrame(
            makeVideoFrame(
              1,
              Math.round(mediaClockMs * 1_000),
              VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC,
            ),
          );
          step30fpsWithAudio(1_000);
        } else if (scenario === "AHEAD_1500MS") {
          // Video +1,500 ms ahead -> waits for audio 1.0x catch-up without dropping frames, then converges <= 60ms within 4s.
          step30fpsWithAudio(500);
          controller.handleMediaFrame(
            makeVideoFrame(1, Math.round((mediaClockMs + 1_500) * 1_000), VIDEO_FLAG.AVCC),
          );
          expect(controller.getStatsSnapshot().avDriftMs).toBeGreaterThan(1_400);
          advanceAudioAndClock(2_000);
          step30fpsWithAudio(1_000);
        } else {
          // Video -1,500 ms behind -> drops late frames and converges <= 60ms within 4s.
          step30fpsWithAudio(500);
          for (let i = 0; i < 45; i += 1) {
            controller.handleMediaFrame(
              makeVideoFrame(
                1,
                Math.round((mediaClockMs - 1_500 + i * 33) * 1_000),
                VIDEO_FLAG.AVCC,
              ),
            );
          }
          controller.handleMediaFrame(
            makeVideoFrame(
              1,
              Math.round(mediaClockMs * 1_000),
              VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC,
            ),
          );
          step30fpsWithAudio(1_000);
        }

        const afterConverge = controller.getStatsSnapshot();
        totalDrops += afterConverge.droppedFramesDelta;
        expect(Math.abs(afterConverge.avDriftMs)).toBeLessThanOrEqual(60);
        if (scenario === "BURST_2S" || scenario === "LAG_1500MS") {
          expect(totalDrops).toBeGreaterThan(0);
        } else if (scenario === "AHEAD_1500MS") {
          expect(totalDrops).toBe(0);
        }

        for (let sec = 0; sec < 9; sec += 1) {
          step30fpsWithAudio(1_000);
          const snap = controller.getStatsSnapshot();
          totalDrops += snap.droppedFramesDelta;
          expect(Math.abs(snap.avDriftMs)).toBeLessThanOrEqual(60);
        }
        expect(resetCalls).toBe(0);
        controller.dispose();
      };

      await runConvergenceScenario("DIRECT_TO_LIVE");
      await runConvergenceScenario("BURST_2S");
      await runConvergenceScenario("AHEAD_1500MS");
      await runConvergenceScenario("LAG_1500MS");

      // Early new-epoch media frame during INTERACTIVE must NOT rewind INTERACTIVE back to LIVE.
      const earlyClock = new FakeClock(60_000);
      const earlyController = new PlaybackController({
        transport: new FakeWsTransport(),
        onRequestStreamReset: () => {},
        clock: earlyClock,
        videoDecoderFactory: new FakeVideoDecoderFactory(),
        audioDecoderFactory: new FakeAudioDecoderFactory(),
        audioContextFactory: new FakeAudioContextHarness().factory,
      });
      earlyController.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      earlyController.dispatchStreamingEvent({
        type: "USER_INTERACTION",
        atMs: earlyClock.nowMs(),
        newStreamEpoch: 1,
      });
      expect(earlyController.getStreamingState().kind).toBe("INTERACTIVE");
      earlyController.handleMediaFrame(
        makeVideoFrame(2, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS),
      );
      expect(earlyController.getStreamingState().kind).toBe("INTERACTIVE");
      expect(earlyController.getStreamingState().streamEpoch).toBe(2);
      earlyController.dispose();

      // Secondary sync follows fresh (< 5s) PrimarySyncMetadata and rejects stale (>= 5s).
      const secClock = new FakeClock(50_000);
      const secSync = new MasterSyncClock();
      secSync.updateSecondaryPrimaryRef(
        {
          primaryRenderedPts: 2_000_000,
          primaryFeedbackAgeMs: 100,
          primaryTargetBufferMs: 10_000,
          primaryMode: "LIVE",
        },
        secClock.nowMs(),
      );
      expect(secSync.getMasterClockSnapshot(secClock.nowMs()).source).toBe("PRIMARY_REF");
      expect(secSync.getMasterClockSnapshot(secClock.nowMs()).audioPlaybackPtsUs).toBe(2_100_000);

      secClock.advanceBy(PROTOCOL_TIMING.primaryFeedbackMaxAgeMs);
      expect(secSync.getMasterClockSnapshot(secClock.nowMs()).valid).toBe(false);
    });
  });
  describe("Spec 04 AC-05 真のドリフト観測", () => {
    it("AC-05: reports true signed avDriftMs even beyond 5,000 ms without relative fallback or zero-reset concealment", async () => {
      const syncClock = new MasterSyncClock();
      expect(syncClock.computeSignedAvDriftMs(11_500_000, 5_000_000)).toBe(6_500);
      expect(syncClock.computeSignedAvDriftMs(2_000_000, 9_250_000)).toBe(-7_250);

      syncClock.updateLocalAudioClock(5_000_000, 1_000);
      const aheadEval = syncClock.evaluateVideoFrame(11_500_000, 1_000);
      // 仕様 04 §2.3 二次安全網（AC-28）: LOCAL_AUDIO 基準の +1,500 ms 超は REANCHOR_LIVE で
      // 即時評価される（真の signedDrift 隠蔽なしという本 AC の目的は不変）。
      expect(aheadEval.action).toBe("REANCHOR_LIVE");
      expect(aheadEval.signedDriftMs).toBe(6_500);

      const behindEval = syncClock.evaluateVideoFrame(1_000_000, 1_000);
      expect(behindEval.action).toBe("DROP_LATE");
      expect(behindEval.signedDriftMs).toBe(-4_000);

      const clock = new FakeClock(10_000);
      const audioHarness = new FakeAudioContextHarness();
      const primaryAudio = new FakeAudioContextHarness();

      const primaryCtrl = new PlaybackController({
        transport: new FakeWsTransport(),
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: new FakeVideoDecoderFactory(),
        audioDecoderFactory: new FakeAudioDecoderFactory(),
        audioContextFactory: primaryAudio.factory,
      });
      primaryCtrl.attachCanvas(new FakeCanvasElement());
      primaryCtrl.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      await primaryCtrl.unlockAudioOnGesture();
      primaryCtrl.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      primaryCtrl.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
      await flushMicrotasks();

      for (let i = 0; i < 9; i += 1) {
        primaryCtrl.handleMediaFrame(makeAudioFrame(1, i * 20_000));
      }
      primaryAudio.currentTimeSec = AUDIO_PLAYER_CONSTANTS.scheduleLookaheadMs / 1_000;

      primaryCtrl.handleMediaFrame(
        makeVideoFrame(1, 6_500_000, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC),
      );
      expect(primaryCtrl.getStatsSnapshot().avDriftMs).toBe(6_500);
      primaryCtrl.dispose();

      const secController = new PlaybackController({
        transport: new FakeWsTransport(),
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: new FakeVideoDecoderFactory(),
        audioDecoderFactory: new FakeAudioDecoderFactory(),
        audioContextFactory: audioHarness.factory,
        initialPrimaryAuthority: false,
      });
      secController.attachCanvas(new FakeCanvasElement());
      secController.setAudioEnabled(false);
      secController.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      secController.handleMediaFrame(
        makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS),
      );
      await flushMicrotasks();
      secController.updatePrimarySyncRef({
        primaryRenderedPts: 7_250_000,
        primaryFeedbackAgeMs: 0,
        primaryTargetBufferMs: 10_000,
        primaryMode: "LIVE",
      });
      secController.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC));
      expect(secController.getStatsSnapshot().avDriftMs).toBe(-7_250);
      secController.dispose();
    });
  });

  describe("Spec 04 AC-34 CATCHUP/BUFFER_HOLD 中のライブエッジ再アンカー抑止", () => {
    it("AC-34: SUPPRESS 方針では +1,500ms 超ドリフトでも REANCHOR_LIVE・即描画フォールバックを発火せず WAIT を返す", () => {
      const syncClock = new MasterSyncClock();
      syncClock.updateLocalAudioClock(5_000_000, 1_000);

      // 映像が音声マスタークロックより +3,000ms 先行: SUPPRESS では strict 1x 評価で待機する
      const suppressed = syncClock.evaluateVideoFrame(8_000_000, 1_000, "SUPPRESS");
      expect(suppressed.action).toBe("WAIT");
      expect(suppressed.signedDriftMs).toBe(3_000);
      expect(suppressed.waitMs).toBeGreaterThan(0);

      // ALLOW（LIVE）では既存の二次安全網がそのまま発火する（第 3 引数省略は後方互換）
      const allowed = syncClock.evaluateVideoFrame(8_000_000, 1_000);
      expect(allowed.action).toBe("REANCHOR_LIVE");
      expect(allowed.signedDriftMs).toBe(3_000);
    });

    it("AC-34: SUPPRESS でも後方 DROP_LATE と音声クロック無効時の AC-19 外挿再アンカーは維持される", () => {
      const syncClock = new MasterSyncClock();
      syncClock.updateLocalAudioClock(5_000_000, 1_000);
      const behind = syncClock.evaluateVideoFrame(2_000_000, 1_000, "SUPPRESS");
      expect(behind.action).toBe("DROP_LATE");
      expect(behind.signedDriftMs).toBe(-3_000);

      // 音声マスタークロック無効時の AC-19 外挿再アンカーは抑止対象外（無限 WAIT 防止）
      const fallbackClock = new MasterSyncClock();
      fallbackClock.recordFrameRendered(0, 1_000);
      const extrapolated = fallbackClock.evaluateVideoFrame(5_000_000, 1_200, "SUPPRESS");
      expect(extrapolated.action).toBe("RENDER_NOW");
    });

    it("AC-34: strict 境界 +1,500ms は不変 — ちょうど 1,500 では発火せず 1,501 で ALLOW が発火する", () => {
      const syncClock = new MasterSyncClock();
      syncClock.updateLocalAudioClock(0, 1_000);
      expect(syncClock.evaluateVideoFrame(1_500_000, 1_000).action).not.toBe("REANCHOR_LIVE");
      expect(syncClock.evaluateVideoFrame(1_501_000, 1_000).action).toBe("REANCHOR_LIVE");
    });

    it("AC-34: selectLiveEdgeReanchorPolicy はクライアントバッファ方針から網羅射影し AudioBacklogPolicy と対称になる", () => {
      expect(
        selectLiveEdgeReanchorPolicy(
          { kind: "LIVE", streamEpoch: 1 },
          {
            hasPrimaryAuthority: true,
            targetBufferMs: 0,
          },
        ),
      ).toBe("ALLOW");
      expect(
        selectLiveEdgeReanchorPolicy(
          { kind: "STANDBY", streamEpoch: 1, reason: "REAR_STANDBY" },
          {
            hasPrimaryAuthority: true,
            targetBufferMs: 10_000,
          },
        ),
      ).toBe("SUPPRESS");
      expect(
        selectLiveEdgeReanchorPolicy(
          {
            kind: "INTERACTIVE",
            streamEpoch: 1,
            lastInteractionAtMs: 0,
          },
          { hasPrimaryAuthority: true, targetBufferMs: 10_000 },
        ),
      ).toBe("SUPPRESS");
      expect(
        selectLiveEdgeReanchorPolicy(
          {
            kind: "CATCHUP",
            streamEpoch: 1,
            targetBufferMs: 10_000,
            resumePtsUs: 0,
          },
          { hasPrimaryAuthority: true, targetBufferMs: 10_000 },
        ),
      ).toBe("SUPPRESS");
      expect(
        selectLiveEdgeReanchorPolicy(
          { kind: "BUFFER_HOLD", streamEpoch: 1, holdSinceMs: 0 },
          { hasPrimaryAuthority: true, targetBufferMs: 10_000 },
        ),
      ).toBe("SUPPRESS");
    });

    it("AC-34: CATCHUP 中に映像が音声マスタークロックより閾値超先行しても描画せず破棄もせずドリフトのみ計上する", async () => {
      const clock = new FakeClock(10_000);
      const audioHarness = new FakeAudioContextHarness();
      const videoFactory = new FakeVideoDecoderFactory();
      videoFactory.autoOutput = false;
      const controller = new PlaybackController({
        transport: new FakeWsTransport(),
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: new FakeAudioDecoderFactory(),
        audioContextFactory: audioHarness.factory,
      });
      controller.attachCanvas(new FakeCanvasElement());
      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      await controller.unlockAudioOnGesture();
      controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
      await flushMicrotasks();
      for (let i = 0; i < 9; i += 1) {
        controller.handleMediaFrame(makeAudioFrame(1, i * 20_000));
      }
      audioHarness.currentTimeSec = AUDIO_PLAYER_CONSTANTS.scheduleLookaheadMs / 1_000;

      // resumeCatchup 付きタイムシフト移行 → CATCHUP 遷移とパイプライン再初期化
      controller.dispatchStreamingEvent({
        type: "SESSION_ACTIVATED",
        streamEpoch: 2,
        resumeCatchup: { targetBufferMs: 10_000, resumePtsUs: 0 },
      });
      expect(controller.getStreamingState().kind).toBe("CATCHUP");

      // epoch 2 の音声を再構成してマスタークロックを有効化し、映像を先行させる
      controller.handleMediaFrame(makeAudioFrame(2, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
      await flushMicrotasks();
      for (let i = 0; i < 9; i += 1) {
        controller.handleMediaFrame(makeAudioFrame(2, i * 20_000));
      }
      audioHarness.currentTimeSec = AUDIO_PLAYER_CONSTANTS.scheduleLookaheadMs / 1_000;
      controller.handleMediaFrame(makeVideoFrame(2, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      await flushMicrotasks();
      controller.handleMediaFrame(makeVideoFrame(2, 0, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC));

      // デコード済み出力（映像 pts が音声マスターより数秒先行）がスロットへ入る
      const catchupFrame = new TrackedVideoFrame(6_000_000);
      videoFactory.getLatestInstance()?.emitOutput(catchupFrame);
      await flushMicrotasks();
      clock.advanceBy(10);

      const snapshot = controller.getStatsSnapshot();
      expect(snapshot.avDriftMs).toBeGreaterThan(1_500);
      expect(snapshot.droppedFramesDelta).toBe(0);
      expect(catchupFrame.closed).toBe(false);
      controller.dispose();
    });
  });

  describe("Spec 04 AC-38 LOSSLESS 圧縮蓄積耐性と低遅延境界の分離", () => {
    it("Spec 04 AC-38: targetBufferMs > 0 のプライマリ LIVE では 8 秒級バーストでもデコード前破棄 0・圧縮蓄積が localVideoBufferedMs に完全計上される", async () => {
      const clock = new FakeClock(0);
      const controller = new PlaybackController({
        transport: new FakeWsTransport(),
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: new FakeVideoDecoderFactory(),
        audioDecoderFactory: new FakeAudioDecoderFactory(),
        audioContextFactory: new FakeAudioContextHarness().factory,
      });
      controller.attachCanvas(new FakeCanvasElement());
      // 既定 targetBufferMs = 10,000 ms・プライマリ権威 → LOSSLESS。
      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      await flushMicrotasks();

      // 240 枚（33.3 ms 刻みで約 8 秒分）バースト。live_bound 上限（30fps で 91 枚）を大超過する。
      for (let i = 0; i < 240; i += 1) {
        const key = i % 30 === 0;
        controller.handleMediaFrame(
          makeVideoFrame(1, i * 33_333, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
        );
      }
      await flushMicrotasks();

      const snapshot = controller.getStatsSnapshot();
      expect(snapshot.droppedFramesDelta).toBe(0);
      expect(controller.getDropBreakdown().pre_decode).toBe(0);
      // 圧縮蓄積（pre-decode 深度 + 描画スロット）が localVideoBufferedMs に完全計上される（AC-40 単一正典）。
      expect(snapshot.localVideoBufferedMs).toBeGreaterThanOrEqual(4_000);
      controller.dispose();
    });

    it("Spec 04 AC-38: INTERACTIVE でも従来の低遅延挙動がそのまま維持される（バーストは従来どおり破棄・無欠落保持なし）", async () => {
      const clock = new FakeClock(0);
      const controller = new PlaybackController({
        transport: new FakeWsTransport(),
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: new FakeVideoDecoderFactory(),
        audioDecoderFactory: new FakeAudioDecoderFactory(),
        audioContextFactory: new FakeAudioContextHarness().factory,
      });
      controller.attachCanvas(new FakeCanvasElement());
      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      controller.dispatchStreamingEvent({
        type: "USER_INTERACTION",
        atMs: clock.nowMs(),
        newStreamEpoch: 1,
      });
      controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      await flushMicrotasks();
      for (let i = 0; i < 150; i += 1) {
        const key = i % 30 === 0;
        controller.handleMediaFrame(
          makeVideoFrame(1, i * 33_333, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
        );
      }
      await flushMicrotasks();
      // LOW_LATENCY（INTERACTIVE）では従来のライブエッジ直結描画経路が維持され、バーストは
      // 従来どおり破棄計上される（LOSSLESS のような無欠落保持が発生しない）。
      expect(controller.getStatsSnapshot().droppedFramesDelta).toBeGreaterThan(0);
      controller.dispose();
    });

    it("Spec 04 AC-38: セカンダリ権威では従来の live_bound 上限と GOP 安全バックプレッシャがそのまま維持される", async () => {
      const clock = new FakeClock(0);
      const controller = new PlaybackController({
        transport: new FakeWsTransport(),
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: new FakeVideoDecoderFactory(),
        audioDecoderFactory: new FakeAudioDecoderFactory(),
        audioContextFactory: new FakeAudioContextHarness().factory,
      });
      controller.attachCanvas(new FakeCanvasElement());
      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      controller.setPrimaryAuthority(false);
      controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      await flushMicrotasks();
      for (let i = 0; i < 150; i += 1) {
        const key = i % 30 === 0;
        controller.handleMediaFrame(
          makeVideoFrame(1, i * 33_333, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
        );
      }
      await flushMicrotasks();
      // セカンダリ（hasPrimaryAuthority=false）は LOW_LATENCY: live_bound 上限が従来どおり維持される。
      expect(controller.getDropBreakdown().pre_decode).toBeGreaterThan(0);
      controller.dispose();
    });
  });

  describe("Spec 04 AC-39 LOSSLESS のライブエッジ再アンカー・音声剪定抑止", () => {
    it("Spec 04 AC-39: LOSSLESS の 3 射影は再アンカー SUPPRESS・音声 ACCUMULATE・pre-decode accumulate であり、低遅延 3 条件は従来どおり", () => {
      const losslessCtx = { hasPrimaryAuthority: true, targetBufferMs: 10_000 } as const;
      const lowLatencyCtx = { hasPrimaryAuthority: true, targetBufferMs: 0 } as const;
      expect(selectClientBufferingMode({ kind: "LIVE", streamEpoch: 1 }, losslessCtx)).toBe(
        "LOSSLESS",
      );
      expect(audioBacklogPolicyFromBufferingMode("LOSSLESS")).toBe("ACCUMULATE");
      expect(audioBacklogPolicyFromBufferingMode("LOW_LATENCY")).toBe("LIVE_BOUND");
      expect(selectLiveEdgeReanchorPolicy({ kind: "LIVE", streamEpoch: 1 }, losslessCtx)).toBe(
        "SUPPRESS",
      );
      // 低遅延 3 条件（targetBufferMs === 0）は従来どおり ALLOW + LIVE_BOUND。
      expect(selectClientBufferingMode({ kind: "LIVE", streamEpoch: 1 }, lowLatencyCtx)).toBe(
        "LOW_LATENCY",
      );
      expect(selectLiveEdgeReanchorPolicy({ kind: "LIVE", streamEpoch: 1 }, lowLatencyCtx)).toBe(
        "ALLOW",
      );
    });

    it("Spec 04 AC-39: LOSSLESS の LIVE で音声マスタークロックより閾値超先行するバーストでも live_edge_reanchor 剪定が発生しない", async () => {
      const clock = new FakeClock(20_000);
      const transport = new FakeWsTransport();
      const videoFactory = new FakeVideoDecoderFactory();
      const audioHarness = new FakeAudioContextHarness();
      const telemetry = new ClientTelemetryReporter({ transport, clock });
      telemetry.setEnabled(true);
      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: new FakeAudioDecoderFactory(),
        audioContextFactory: audioHarness.factory,
        observer: {
          onFrameRendered: () => {},
          onDroppedFrames: () => {},
          onDecoderError: () => {},
          emitTelemetry: (
            category: TelemetryCategory,
            event: string,
            data?: Record<string, unknown>,
          ) => telemetry.record(category, event, data),
          recordThrottledSync: (event: string, data?: Record<string, unknown>) =>
            telemetry.recordThrottledSync(event, data),
        },
      });
      controller.attachCanvas(new FakeCanvasElement());
      // 既定 targetBufferMs = 10,000 ms → LOSSLESS（再アンカー SUPPRESS・音声 ACCUMULATE）。
      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      await controller.unlockAudioOnGesture();
      controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
      await flushMicrotasks();
      // 音声 5 秒分を先読み保持させ、映像バーストの先行深度とカバー範囲を揃える。
      for (let i = 1; i <= 250; i += 1) {
        controller.handleMediaFrame(makeAudioFrame(1, i * 20_000));
      }
      audioHarness.currentTimeSec = AUDIO_PLAYER_CONSTANTS.scheduleLookaheadMs / 1_000;
      // 映像キーフレーム + デルタを音声マスタークロックより約 5 秒先行させる。
      controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC));
      const burstFrame = new TrackedVideoFrame(5_000_000);
      videoFactory.getLatestInstance()?.emitOutput(burstFrame);
      await flushMicrotasks();
      clock.advanceBy(20);

      const snapshot = controller.getStatsSnapshot();
      expect(snapshot.avDriftMs).toBeGreaterThan(1_500);
      expect(snapshot.droppedFramesDelta).toBe(0);

      clock.advanceBy(1_200);
      const events = transport.sentFrames
        .filter((frame) => frame[0] === 0x15)
        .flatMap((frame) => decodeTelemetryFrame(frame ?? new Uint8Array(0)).events);
      const reanchorDrops = events.filter(
        (event) =>
          event.event === "stale_drop" &&
          (event.data?.reason === "live_edge_reanchor" ||
            event.data?.reason === "underrun_recovery_prune"),
      );
      expect(reanchorDrops).toHaveLength(0);
      expect(burstFrame.closed).toBe(false);
      controller.dispose();
    });

    it("Spec 04 AC-39: LOSSLESS の LIVE では underrun 復帰時に underrun_recovery_prune が発火しない（ACCUMULATE で無欠落保持）", async () => {
      const clock = new FakeClock(20_000);
      const transport = new FakeWsTransport();
      const videoFactory = new FakeVideoDecoderFactory();
      const audioFactory = new FakeAudioDecoderFactory();
      const audioHarness = new FakeAudioContextHarness();
      const telemetry = new ClientTelemetryReporter({ transport, clock });
      telemetry.setEnabled(true);
      let resetRequests = 0;
      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {
          resetRequests += 1;
        },
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: audioFactory,
        audioContextFactory: audioHarness.factory,
        observer: {
          onFrameRendered: () => {},
          onDroppedFrames: () => {},
          onDecoderError: () => {},
          emitTelemetry: (
            category: TelemetryCategory,
            event: string,
            data?: Record<string, unknown>,
          ) => telemetry.record(category, event, data),
          recordThrottledSync: (event: string, data?: Record<string, unknown>) =>
            telemetry.recordThrottledSync(event, data),
        },
      });
      controller.attachCanvas(new FakeCanvasElement());
      // 既定 targetBufferMs = 10,000 ms → LOSSLESS（音声 ACCUMULATE: underrun 復帰剪定なし）。
      const GOP = 5;
      let mediaMs = 0;
      let videoIndex = 0;
      const feedVideo = () => {
        const key = videoIndex % GOP === 0;
        controller.handleMediaFrame(
          makeVideoFrame(1, mediaMs * 1_000, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
        );
        videoIndex += 1;
      };
      const feedAudio = () => {
        controller.handleMediaFrame(makeAudioFrame(1, mediaMs * 1_000));
      };
      const step = (withAudio: boolean) => {
        mediaMs += 20;
        if (withAudio) {
          feedAudio();
        }
        feedVideo();
        clock.advanceBy(20);
        audioHarness.currentTimeSec = mediaMs / 1_000;
      };

      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      await controller.unlockAudioOnGesture();
      audioFactory.defaultFormat = "f32";
      controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
      await flushMicrotasks();
      // 通常供給で LIVE 遷移してから試験する（AC-27 と同一の定常手順）。
      for (let i = 0; i < 30; i += 1) {
        step(true);
      }
      // 供給輻輳 1.5 s: 音声スケジュール枯渇による underrun を誘発する。
      const gapStartMediaMs = mediaMs;
      for (let i = 0; i < 75; i += 1) {
        step(false);
      }
      // 解消後、過去 PTS のバックログが一括到着する（復帰窓）。
      for (let ptsMs = gapStartMediaMs + 20; ptsMs <= mediaMs; ptsMs += 20) {
        controller.handleMediaFrame(makeAudioFrame(1, ptsMs * 1_000));
      }
      await flushMicrotasks();
      // 復帰後の定常窓。
      for (let i = 0; i < 120; i += 1) {
        step(true);
      }
      clock.advanceBy(1_000);

      const events = transport.sentFrames
        .filter((frame) => frame[0] === 0x15)
        .flatMap((frame) => decodeTelemetryFrame(frame ?? new Uint8Array(0)).events);
      const pruneEvents = events.filter(
        (event) => event.event === "stale_drop" && event.data?.reason === "underrun_recovery_prune",
      );
      const reanchorEvents = events.filter(
        (event) => event.event === "stale_drop" && event.data?.reason === "live_edge_reanchor",
      );
      // 空振り防止: underrun → resume が実際に発火した上での剪定 0 件であることを固定する。
      expect(events.some((event) => event.event === "underrun")).toBe(true);
      expect(events.some((event) => event.event === "resume")).toBe(true);
      expect(pruneEvents).toHaveLength(0);
      expect(reanchorEvents).toHaveLength(0);
      expect(resetRequests).toBe(0);
      expect(audioHarness.state).toBe("running");
      controller.dispose();
    });
  });

  describe("Spec 04 AC-40 映像ローカルバッファ統計の単一正典一致", () => {
    it("Spec 04 AC-40: getStatsSnapshot().localVideoBufferedMs と PLAYBACK_FEEDBACK.videoBufferedMs が単一正典で一致する", async () => {
      const clock = new FakeClock(0);
      const transport = new FakeWsTransport();
      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: new FakeVideoDecoderFactory(),
        audioDecoderFactory: new FakeAudioDecoderFactory(),
        audioContextFactory: new FakeAudioContextHarness().factory,
      });
      controller.attachCanvas(new FakeCanvasElement());
      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      await flushMicrotasks();
      // 40 枚投入: 描画スロット（16 枚）へ供給され残りは pre-decode 圧縮層に滞留する。
      for (let i = 0; i < 40; i += 1) {
        const key = i % 10 === 0;
        controller.handleMediaFrame(
          makeVideoFrame(1, i * 33_333, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
        );
      }
      await flushMicrotasks();

      // 1ms 刻みで進行させ、投入後に届く最初の PLAYBACK_FEEDBACK の送信直後で snapshot を比較する。
      // そのステップ以降に残留タイマーが存在しないため、feedback と同一のキュー深度で読める。
      const framesBeforeLoop = transport.sentFrames.length;
      let sawFeedback = false;
      for (let step = 0; step < 400 && !sawFeedback; step += 1) {
        clock.advanceBy(1);
        sawFeedback = transport.sentFrames.length > framesBeforeLoop;
      }
      expect(sawFeedback).toBe(true);
      const feedbackMsg = decodeClientControlFrame(
        transport.sentFrames[transport.sentFrames.length - 1] ?? new Uint8Array(0),
      );
      expect(feedbackMsg.type).toBe("PLAYBACK_FEEDBACK");
      const snapshot = controller.getStatsSnapshot();
      expect(
        Math.abs(
          snapshot.localVideoBufferedMs -
            (feedbackMsg as { videoBufferedMs: number }).videoBufferedMs,
        ),
      ).toBeLessThanOrEqual(1);
      // 40 枚投入では描画スロット分より圧縮深度が含まれ正値となる（双方 0 になる場合の偽陽性を防止）。
      expect(snapshot.localVideoBufferedMs).toBeGreaterThan(0);
      controller.dispose();
    });
  });
});

describe("クライアント観測結線 (Spec 08)", () => {
  const startStreaming = async (
    controller: PlaybackController,
    videoFactory: FakeVideoDecoderFactory,
    audioFactory: FakeAudioDecoderFactory,
    audioHarness: FakeAudioContextHarness,
    clock: FakeClock,
  ) => {
    controller.attachCanvas(new FakeCanvasElement());
    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
    await controller.unlockAudioOnGesture();
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
    await flushMicrotasks();
    for (let i = 0; i < 5; i += 1) {
      const flags = i === 0 ? VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC : VIDEO_FLAG.AVCC;
      controller.handleMediaFrame(makeVideoFrame(1, i * 33_333, flags));
      clock.advanceBy(10);
    }
    audioFactory.defaultFormat = "f32";
    for (let i = 0; i < 10; i += 1) {
      controller.handleMediaFrame(makeAudioFrame(1, i * 20_000));
    }
  };
  describe("Spec 08 AC-01 メトリクス集計と WS 送信", () => {
    it("AC-01: 描画・同期廃棄・デコードエラーが ClientMetricsCollector の 10s ウィンドウサンプルへ集計され WS メトリクスフレームで送信される", async () => {
      const clock = new FakeClock(20_000);
      const transport = new FakeWsTransport();
      const videoFactory = new FakeVideoDecoderFactory();
      const audioFactory = new FakeAudioDecoderFactory();
      const audioHarness = new FakeAudioContextHarness();

      const metrics = new ClientMetricsCollector({ transport, clock });
      metrics.start();

      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: audioFactory,
        audioContextFactory: audioHarness.factory,
        observer: {
          onFrameRendered: (durationMs: number) => metrics.recordFrameRendered(durationMs),
          onDroppedFrames: (count: number) => metrics.recordDroppedFrames(count),
          onDecoderError: () => metrics.recordDecoderError(),
          emitTelemetry: () => {},
          recordThrottledSync: () => {},
        },
      });
      await startStreaming(controller, videoFactory, audioFactory, audioHarness, clock);

      const decoder = videoFactory.getLatestInstance();
      decoder?.emitError(new Error("decode fault"));
      expect(decoder?.state).toBe("closed");

      // 音声フレームでマスタークロックの音声アンカーを更新した上で、大ズレ境界（−150 ms）以上遅れた
      // 映像フレームを投入し、外挿有効窓内の同期安全網での破棄を計上させる。
      controller.handleMediaFrame(makeAudioFrame(1, 400_000));
      await flushMicrotasks();
      audioHarness.currentTimeSec = 0.3;
      controller.handleMediaFrame(makeVideoFrame(1, 10_000, VIDEO_FLAG.AVCC));

      clock.advanceBy(10_000);

      const metricsFrames = transport.sentFrames.filter((f) => f[0] === 0x14);
      expect(metricsFrames.length).toBeGreaterThanOrEqual(1);
      const lastMetrics = metricsFrames.at(-1);
      if (lastMetrics === undefined) {
        throw new Error("metrics frame not sent");
      }
      const sample = decodeMetricsFrame(lastMetrics);
      // 結線検証が目的: 描画・廃棄・デコードエラーの 3 系統が窓サンプルへ到達することを確認する。
      expect(sample.totalRenderedFrames).toBeGreaterThanOrEqual(1);
      expect(sample.fps).toBeGreaterThan(0);
      expect(sample.droppedFrames).toBeGreaterThanOrEqual(1);
      expect(sample.decoderErrors).toBeGreaterThanOrEqual(1);
      controller.dispose();
      metrics.stop();
    });
  });
  describe("Spec 08 AC-02 テレメトリ audio/av_sync イベント送信", () => {
    it("AC-02: 音声 underrun/resume がテレメトリ audio イベントとして WS テレメトリバッチへ送信される", async () => {
      const clock = new FakeClock(20_000);
      const transport = new FakeWsTransport();
      const videoFactory = new FakeVideoDecoderFactory();
      const audioFactory = new FakeAudioDecoderFactory();
      const audioHarness = new FakeAudioContextHarness();

      const telemetry = new ClientTelemetryReporter({ transport, clock });
      telemetry.setEnabled(true);

      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: audioFactory,
        audioContextFactory: audioHarness.factory,
        observer: {
          onFrameRendered: () => {},
          onDroppedFrames: () => {},
          onDecoderError: () => {},
          emitTelemetry: (
            category: TelemetryCategory,
            event: string,
            data?: Record<string, unknown>,
          ) => telemetry.record(category, event, data),
          recordThrottledSync: (event: string, data?: Record<string, unknown>) =>
            telemetry.recordThrottledSync(event, data),
        },
      });
      await startStreaming(controller, videoFactory, audioFactory, audioHarness, clock);

      // 音声到着を止め、再生クロックを進めた後の次 packet 到着で underrun を検出させる。
      audioHarness.currentTimeSec = 0.5;
      clock.advanceBy(600);
      controller.handleMediaFrame(makeAudioFrame(1, 200_000));

      clock.advanceBy(1_000);

      const telemetryFrames = transport.sentFrames.filter((f) => f[0] === 0x15);
      expect(telemetryFrames.length).toBeGreaterThanOrEqual(1);
      const lastTelemetry = telemetryFrames.at(-1);
      if (lastTelemetry === undefined) {
        throw new Error("telemetry frame not sent");
      }
      const batch = decodeTelemetryFrame(lastTelemetry);
      const underruns = batch.events.filter(
        (e) => e.category === "audio" && (e.event as string) === "underrun",
      );
      expect(underruns.length).toBeGreaterThanOrEqual(1);
      controller.dispose();
      telemetry.dispose();
    });

    it("AC-02: 先頭フレームの長時間 WAIT と大音ズレが av_sync イベント（long_wait / av_drift）として送信される", async () => {
      const clock = new FakeClock(20_000);
      const transport = new FakeWsTransport();
      const videoFactory = new FakeVideoDecoderFactory();
      const audioFactory = new FakeAudioDecoderFactory();
      const audioHarness = new FakeAudioContextHarness();

      const telemetry = new ClientTelemetryReporter({ transport, clock });
      telemetry.setEnabled(true);

      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: audioFactory,
        audioContextFactory: audioHarness.factory,
        observer: {
          onFrameRendered: () => {},
          onDroppedFrames: () => {},
          onDecoderError: () => {},
          emitTelemetry: (
            category: TelemetryCategory,
            event: string,
            data?: Record<string, unknown>,
          ) => telemetry.record(category, event, data),
          recordThrottledSync: (event: string, data?: Record<string, unknown>) =>
            telemetry.recordThrottledSync(event, data),
        },
      });
      await startStreaming(controller, videoFactory, audioFactory, audioHarness, clock);

      // INTERACTION_TIMEOUT で LIVE へ遷移させ、音声クロック 200ms に対し再アンカー閾値内の 1s 先フレームを投入 → WAIT 継続 + 大 drift。
      audioHarness.currentTimeSec = 0.2;
      clock.advanceBy(INTERACTION_TIMEOUT_MS + 5);
      controller.handleMediaFrame(makeVideoFrame(1, 1_200_000, VIDEO_FLAG.AVCC));

      clock.advanceBy(1_000);

      const telemetryFrames = transport.sentFrames.filter((f) => f[0] === 0x15);
      expect(telemetryFrames.length).toBeGreaterThanOrEqual(1);
      const lastTelemetry = telemetryFrames.at(-1);
      if (lastTelemetry === undefined) {
        throw new Error("telemetry frame not sent");
      }
      const batch = decodeTelemetryFrame(lastTelemetry);
      const events = batch.events.map((e) => e.event as string);
      expect(events).toContain("av_drift");
      expect(events).toContain("video_long_wait");
      controller.dispose();
      telemetry.dispose();
    });
  });
});

describe("Spec 04 再アンカーと音声供給（詳細）", () => {
  describe("Spec 04 AC-08 完了イベント起点の音声自己持続供給", () => {
    it("Spec 04 AC-08: デコード出力が止まっても source 完了イベントで次の窓をスケジュールし音声が途切れない", async () => {
      const clock = new FakeClock(20_000);
      const transport = new FakeWsTransport();
      const videoFactory = new FakeVideoDecoderFactory();
      const audioFactory = new FakeAudioDecoderFactory();
      const audioHarness = new FakeAudioContextHarness();

      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: audioFactory,
        audioContextFactory: audioHarness.factory,
      });
      controller.attachCanvas(new FakeCanvasElement());
      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      await controller.unlockAudioOnGesture();
      controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
      await flushMicrotasks();

      // 先読み上限 (500ms) を超える PCM を投入し、窓の残りを持つ状態でデコード出力を止める。
      audioFactory.defaultFormat = "f32";
      for (let i = 0; i < 40; i += 1) {
        controller.handleMediaFrame(makeAudioFrame(1, i * 20_000));
      }

      const scheduledBefore = audioHarness.scheduledSources.length;
      expect(scheduledBefore).toBeGreaterThan(0);
      expect(scheduledBefore).toBeLessThan(40);

      // 再生が進行した状態で source 完了イベントのみを発火させる（新規デコード出力は投入しない）。
      audioHarness.currentTimeSec = 0.3;
      const lastSource = audioHarness.scheduledSources[audioHarness.scheduledSources.length - 1];
      lastSource?.source.onended?.();

      expect(audioHarness.scheduledSources.length).toBeGreaterThan(scheduledBefore);
      controller.dispose();
    });
  });
  describe("Spec 04 AC-06 strict 1x ペーシング", () => {
    it("仕様 04 AC-06 & AC-10: strict 1x ペーシングは実 PTS 差分を守り、45〜150 ms ドリフトは ±0.75 ms/frame 以下、150 ms 超は ±2.0 ms/frame に厳格クランプ、45 ms 以内は無補正で、後方 −150 ms 未満のみ安全網 DROP となる", () => {
      const C = SYNC_CLOCK_CONSTANTS;

      // バッチ到着: 予定間隔は実 PTS 差分(+微小補正)で進み、バーストも名目間隔への水増しも起きない。
      const batch = new MasterSyncClock();
      batch.updateLocalAudioClock(0, 0);
      const e1 = batch.evaluateVideoFrame(100_000, 0);
      expect(e1.action).toBe("WAIT");
      expect(e1.waitMs).toBeCloseTo(100 + 0.5, 6); // drift 100 ms → 比例補正 0.5 ms/frame
      const e2 = batch.evaluateVideoFrame(133_000, 0);
      expect(e2.action).toBe("WAIT");
      const spacingMs = e2.waitMs - e1.waitMs;
      expect(spacingMs).toBeGreaterThanOrEqual(33);
      expect(spacingMs).toBeLessThanOrEqual(33 + C.pllMaxShiftMsPerFrame);

      // デッドゾーン: 45 ms 以内は補正ゼロ（ハンチング防止）。
      const dead = new MasterSyncClock();
      dead.updateLocalAudioClock(0, 0);
      const deadEval = dead.evaluateVideoFrame(30_000, 0);
      expect(deadEval.action).toBe("WAIT");
      expect(deadEval.waitMs).toBeCloseTo(30, 6);

      // 後方 45〜150 ms は破棄されず、速度補正のみで追いつく。
      const behind = new MasterSyncClock();
      behind.updateLocalAudioClock(1_000_000, 0);
      const behindEval = behind.evaluateVideoFrame(900_000, 0);
      expect(behindEval.action).not.toBe("DROP_LATE");
      expect(behindEval.signedDriftMs).toBeCloseTo(-100, 6);

      // 150 ms 超の大ズレ追従は ±2.0 ms/frame への厳格クランプ（比例ゲインの素直な延伸ではない）。
      const large = new MasterSyncClock();
      large.updateLocalAudioClock(0, 0);
      const largeEval = large.evaluateVideoFrame(800_000, 0);
      expect(largeEval.action).toBe("WAIT");
      expect(largeEval.waitMs).toBeCloseTo(802, 6); // 800 + 2.0（±4.0 のゲイン値は 2.0 にクランプ）

      // 安全網: 後方が大ズレ境界（−150 ms）未満のフレームのみ例外なく破棄計上される。
      const safety = new MasterSyncClock();
      safety.updateLocalAudioClock(1_000_000, 0);
      const dropped = safety.evaluateVideoFrame(849_000, 0);
      expect(dropped.action).toBe("DROP_LATE");
    });
  });
  describe("Spec 04 AC-10 PLL マイクロ同期", () => {
    it("仕様 04 AC-10: 待機中の同一フレーム再評価は予定時刻を保持し、PLL シフトが再評価ごとに累積しない", () => {
      const clock = new MasterSyncClock();
      clock.updateLocalAudioClock(0, 0);
      const e1 = clock.evaluateVideoFrame(500_000, 0);
      expect(e1.action).toBe("WAIT");
      // drift 500 ms → ±2.0 ms/frame クランプで 1 回の補正のみ。
      expect(e1.waitMs).toBeCloseTo(502, 6);

      // 60Hz 相当の間隔で同一 PTS を再評価しても残り待機は経過分だけ減少する（予定は保持、累積加算なし）。
      const e2 = clock.evaluateVideoFrame(500_000, 16);
      expect(e2.action).toBe("WAIT");
      expect(e2.waitMs).toBeCloseTo(486, 6);
      const e3 = clock.evaluateVideoFrame(500_000, 33);
      expect(e3.action).toBe("WAIT");
      expect(e3.waitMs).toBeCloseTo(469, 6);
      expect(e3.waitMs).toBeLessThan(e2.waitMs);
    });
  });
  describe("Spec 04 AC-13 live-jump flush（復号後描画スロット層）", () => {
    it("仕様 04 AC-13: live-jump flush はスロット内最新キーフレームへ直接ジャンプし、キーフレームが無い蓄積は全破棄する", () => {
      const pushFrame = (q: CatchupVideoQueue, ptsUs: number, isKeyframe: boolean) => {
        q.push({
          streamEpoch: 1,
          ptsUs,
          isKeyframe,
          frame: new TrackedVideoFrame(ptsUs, 640, 360, 33_333),
          receivedAtMs: ptsUs / 1_000,
        });
      };

      // live-jump flush: 最新キーフレームより前の GOP を破棄し、以降を保持する。
      const jump = new CatchupVideoQueue();
      for (let gop = 0; gop < 2; gop += 1) {
        pushFrame(jump, gop * 300_000, true);
        for (let i = 1; i < 4; i += 1) {
          pushFrame(jump, gop * 300_000 + i * 33_333, false);
        }
      }
      const result = jump.liveJumpToLatestKeyframe();
      expect(result.dropped).toBe(4); // GOP1 の key+delta×3 を破棄
      expect(result.jumpTargetPtsUs).toBe(300_000);
      expect(jump.peek()?.ptsUs).toBe(300_000);
      expect(jump.getMetrics().count).toBe(4);
      // キーフレームが無い蓄積は全破棄（LIVE エッジの最新フレームから再開）。
      const noKey = new CatchupVideoQueue();
      for (let i = 0; i < 3; i += 1) {
        pushFrame(noKey, i * 33_333, false);
      }
      expect(noKey.liveJumpToLatestKeyframe()).toEqual({ dropped: 3, jumpTargetPtsUs: null });
      expect(noKey.getMetrics().count).toBe(0);
    });
  });
  describe("Spec 04 AC-20 CATCHUP 実効蓄積深度の目標先行深度到達（feedback 観測）", () => {
    it("仕様 04 AC-20: 描画スロットが満杯でも圧縮層が targetBufferMs まで蓄積し、PLAYBACK_FEEDBACK の実効深度が目標へ到達する", async () => {
      const clock = new FakeClock(0);
      const transport = new FakeWsTransport();
      const videoFactory = new FakeVideoDecoderFactory();
      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: new FakeAudioDecoderFactory(),
        audioContextFactory: new FakeAudioContextHarness().factory,
      });
      controller.attachCanvas(new FakeCanvasElement());
      controller.setTargetBufferMs(3_000);

      controller.dispatchStreamingEvent({
        type: "SESSION_ACTIVATED",
        streamEpoch: 1,
        resumeCatchup: { targetBufferMs: 3_000, resumePtsUs: 0 },
      });
      expect(controller.getStreamingState().kind).toBe("CATCHUP");
      controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      await flushMicrotasks();

      // GOP=10・33.3ms で 4 s 分送出。スロット（16 枚）+ デコーダを埋めた残りは圧縮層へ蓄積する。
      const GOP = 10;
      for (let i = 1; i < 120; i += 1) {
        const key = i % GOP === 0;
        controller.handleMediaFrame(
          makeVideoFrame(1, i * 33_333, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
        );
      }
      await flushMicrotasks();

      clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
      const sent = transport.sentFrames.length;
      expect(sent).toBeGreaterThan(0);
      const feedbackMsg = decodeClientControlFrame(
        transport.sentFrames[sent - 1] ?? new Uint8Array(0),
      );
      expect(feedbackMsg.type).toBe("PLAYBACK_FEEDBACK");
      // 目標到達（≥3 s）かつ構造的上限（スロット+GOP 破棄粒度分の余裕 <4 s）で有界。
      expect((feedbackMsg as { videoBufferedMs: number }).videoBufferedMs).toBeGreaterThanOrEqual(
        3_000,
      );
      expect((feedbackMsg as { videoBufferedMs: number }).videoBufferedMs).toBeLessThan(4_000);
      controller.dispose();
    });
  });
  describe("Spec 04 AC-13 live-jump flush の圧縮蓄積層への適用（LIVE 復帰・同一 epoch）", () => {
    it("仕様 04 AC-13: CATCHUP からの LIVE 復帰で FLUSH_CATCHUP_QUEUE が圧縮層へ及び、最新キーフレーム前の滞留破棄が droppedFrames に計上される", async () => {
      const clock = new FakeClock(0);
      const transport = new FakeWsTransport();
      const videoFactory = new FakeVideoDecoderFactory();
      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: new FakeAudioDecoderFactory(),
        audioContextFactory: new FakeAudioContextHarness().factory,
      });
      controller.attachCanvas(new FakeCanvasElement());
      controller.setTargetBufferMs(3_000);

      controller.dispatchStreamingEvent({
        type: "SESSION_ACTIVATED",
        streamEpoch: 1,
        resumeCatchup: { targetBufferMs: 3_000, resumePtsUs: 0 },
      });
      controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      await flushMicrotasks();
      const GOP = 10;
      for (let i = 1; i < 120; i += 1) {
        const key = i % GOP === 0;
        controller.handleMediaFrame(
          makeVideoFrame(1, i * 33_333, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
        );
      }
      await flushMicrotasks();

      // 同一 epoch のまま LIVE 復帰（epoch リセット無しの FLUSH 経路）。
      const before = controller.getStatsSnapshot();
      expect(before.droppedFramesDelta).toBeGreaterThanOrEqual(0);
      const decodedBeforeFlush = [...videoFactory.createdFrames];
      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      expect(controller.getStreamingState().kind).toBe("LIVE");
      // 圧縮層 live-jump: 最新キーフレームより前の滞留（≥8 GOP = 80 枚）が破棄として計上される。
      const afterFlush = controller.getStatsSnapshot();
      expect(afterFlush.droppedFramesDelta).toBeGreaterThanOrEqual(80);
      // 非リーク不変条件: 描画スロット内のデコード済み VideoFrame は FLUSH 直後に全て close され、
      // catchupQueue に未解放で滞留しない。
      expect(decodedBeforeFlush.length).toBeGreaterThan(0);
      expect(decodedBeforeFlush.every((f) => f.closed)).toBe(true);

      clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
      const sent = transport.sentFrames.length;
      const feedbackMsg = decodeClientControlFrame(
        transport.sentFrames[sent - 1] ?? new Uint8Array(0),
      );
      expect(feedbackMsg.type).toBe("PLAYBACK_FEEDBACK");
      // 描画スロットの旧 GOP は LIVE へ継承されず、再生は圧縮層の最新キーフレームから再開する。
      // 実効深度は保持 GOP（≤GOP 分）のみで、LIVE 中に VOD 型の大量滞留は発生しない（AC-21）。
      expect((feedbackMsg as { videoBufferedMs: number }).videoBufferedMs).toBeLessThan(1_000);
      controller.dispose();
    });
  });
  describe("仕様 04 AC-22 live-jump flush への音声同時追従", () => {
    it("仕様 04 AC-22: CATCHUP からの LIVE 復帰でスケジュール済み source が全停止され、ジャンプ目標より古い PCM が全破棄されて audioBufferedMs は再バッファ閾値 80 ms を超えない（旧音声バックログを LIVE へ継承しない）", async () => {
      const clock = new FakeClock(0);
      const transport = new FakeWsTransport();
      const videoFactory = new FakeVideoDecoderFactory();
      const audioFactory = new FakeAudioDecoderFactory();
      const audioHarness = new FakeAudioContextHarness();
      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: audioFactory,
        audioContextFactory: audioHarness.factory,
      });
      controller.attachCanvas(new FakeCanvasElement());
      controller.setTargetBufferMs(3_000);

      controller.dispatchStreamingEvent({
        type: "SESSION_ACTIVATED",
        streamEpoch: 1,
        resumeCatchup: { targetBufferMs: 3_000, resumePtsUs: 0 },
      });
      await controller.unlockAudioOnGesture();
      audioFactory.defaultFormat = "f32";
      controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
      await flushMicrotasks();

      // 映像は GOP=10 で pts 4 s まで、音声は 3 s まで供給し、バックログ全体が
      // 最新キーフレームより古い状態（AC-22 Given）を作る。
      const GOP = 10;
      for (let i = 1; i < 120; i += 1) {
        const key = i % GOP === 0;
        controller.handleMediaFrame(
          makeVideoFrame(1, i * 33_333, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
        );
      }
      for (let j = 1; j <= 150; j += 1) {
        controller.handleMediaFrame(makeAudioFrame(1, j * 20_000));
      }
      await flushMicrotasks();

      clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
      let sent = transport.sentFrames.length;
      let feedback = decodeClientControlFrame(
        transport.sentFrames[sent - 1] ?? new Uint8Array(0),
      ) as unknown as { type: string; audioBufferedMs: number };
      expect(feedback.type).toBe("PLAYBACK_FEEDBACK");
      // Given 成立: 復帰前に音声スケジュールが開始し、≥1 s の音声バックログが存在する。
      expect(audioHarness.scheduledSources.length).toBeGreaterThan(0);
      expect(feedback.audioBufferedMs).toBeGreaterThanOrEqual(1_000);

      // 同一 epoch のまま LIVE 復帰（live-jump flush）。
      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      expect(controller.getStreamingState().kind).toBe("LIVE");

      // Then: 旧位置から再生中のスケジュール済み source は全停止される。
      expect(audioHarness.scheduledSources.every((entry) => entry.isStopped())).toBe(true);

      clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
      sent = transport.sentFrames.length;
      feedback = decodeClientControlFrame(
        transport.sentFrames[sent - 1] ?? new Uint8Array(0),
      ) as unknown as { type: string; audioBufferedMs: number };
      expect(feedback.type).toBe("PLAYBACK_FEEDBACK");
      // Then: ジャンプ目標より古い PCM は全破棄され、旧音声バックログは LIVE へ継承されない。
      expect(feedback.audioBufferedMs).toBeLessThanOrEqual(80);
      controller.dispose();
    });
  });
  describe("Spec 04 AC-14 音声先走り保持と stale 一括破棄", () => {
    it("仕様 04 AC-14: 音声は映像進行より 8 s 超先行して再生スケジュールされず、stale 破棄は再生地点より 1.5 s 超遅れた断片を起点に再生地点+60 ms まで一括で起きる（≤1.5 s では絶対に破棄しない）", async () => {
      const clock = new FakeClock(0);
      const harness = new FakeAudioContextHarness();
      const factory = new FakeAudioDecoderFactory();
      const telemetry: Array<{ category: string; event: string; data: unknown }> = [];
      const player = new AudioPlayerPipeline({
        clock,
        decoderFactory: factory,
        audioContextFactory: harness.factory,
        observer: {
          emitTelemetry: (category: string, event: string, data: unknown) => {
            telemetry.push({ category, event, data });
          },
        },
      });
      await player.unlock();
      await player.configure(SAMPLE_OPUS_HEAD, 1);

      // 映像進行を 1 s に固定し、実時間へ沿って 0〜12 s の音声供給を 12 s 進める。
      player.setVideoProgressPtsUs(1_000_000);
      for (let i = 0; i < 600; i += 1) {
        player.decode(new Uint8Array([0xfc]), i * 20_000, 1);
        harness.currentTimeSec = (i + 1) * 0.02;
      }
      // ゲート: 映像進行 +8 s = 9 s 超の音声はスケジュールされない。9 s 相当(450 chunk)超の再生予約は存在しない。
      expect(harness.scheduledSources.length).toBeLessThanOrEqual(460);
      // 退避キューへ保持され、音声だけが無制限先走りしない（滞留は約 3 s 強）。
      expect(player.getBufferedMs()).toBeGreaterThanOrEqual(2_500);
      expect(player.getUnderrunCount()).toBe(0);

      // 退避キューへ保持された分は、ゲートを解除し実時間を進めることで空になるまで再生される。
      const heldBefore = harness.scheduledSources.length;
      expect(heldBefore).toBeLessThanOrEqual(460);
      player.setVideoProgressPtsUs(30_000_000);
      for (let t = 601; t <= 750; t += 1) {
        player.decode(new Uint8Array([0xfc]), t * 20_000, 1);
        harness.currentTimeSec = t * 0.02; // ≈15 s まで実時間進行
      }
      expect(harness.scheduledSources.length).toBeGreaterThan(heldBefore);

      // stale: 再生地点より 1.5 s 超遅れて到着した断片を起点に、再生地点+60 ms まで一括で破棄される。
      const playbackPtsUs = player.getPlaybackPtsUs();
      if (playbackPtsUs === null) {
        throw new Error("再生中の音声再生地点が取得できない");
      }
      player.decode(new Uint8Array([0xfc]), playbackPtsUs - 2_000_000, 1); // 終端が再生地点 −2 s → stale 発動
      const staleEvents = telemetry.filter((entry) => entry.event === "stale_drop");
      expect(staleEvents.length).toBeGreaterThanOrEqual(1);
      // 再生地点+60 ms までの先行区間があれば一括で再同期される（ここでは断片のみが stale → count ≥ 1）。
      const firstDrop = staleEvents[0]?.data as { count: number };
      expect(firstDrop.count).toBeGreaterThanOrEqual(1);

      // ≤1.5 s の遅れは絶対に破棄されない（stale_drop イベントは増えない）。
      const staleCountBefore = telemetry.filter((entry) => entry.event === "stale_drop").length;
      player.decode(new Uint8Array([0xfc]), playbackPtsUs - 1_420_000, 1); // 終端が再生地点 −1.4 s → 保持
      expect(telemetry.filter((entry) => entry.event === "stale_drop").length).toBe(
        staleCountBefore,
      );

      player.dispose();
    });
  });
  describe("Spec 04 §2.3 音声アンカー外挿の窓制限", () => {
    it("仕様 04 §2.3: 音声アンカー線形外挿は 1.5 s 窓に限定され、10 s 以上古いアンカーは破棄される", () => {
      const syncClock = new MasterSyncClock();
      syncClock.updateLocalAudioClock(1_000_000, 0);

      expect(syncClock.getMasterClockSnapshot(1_400).valid).toBe(true);
      // 窓超えは idle 扱い（外挿値を返さない）。
      const idle = syncClock.getMasterClockSnapshot(1_600);
      expect(idle.valid).toBe(false);
      expect(idle.audioPlaybackPtsUs).toBeNull();
      // 10 s 以上古い時点でアンカー自体が破棄され、以後も復活しない。
      expect(syncClock.getMasterClockSnapshot(10_500).valid).toBe(false);
      syncClock.updateLocalAudioClock(2_000_000, 10_600);
      expect(syncClock.getMasterClockSnapshot(11_000).audioPlaybackPtsUs).toBe(2_400_000);
    });
  });
  describe("Spec 04 AC-04 ライブエッジ再アンカー安全網", () => {
    it("AC-04: 音声クロックより 1.5s 以上先行した先頭フレームは無限 WAIT でなく再アンカーで即時評価される", () => {
      const syncClock = new MasterSyncClock();
      syncClock.updateLocalAudioClock(0, 10_000);

      const farAhead = syncClock.evaluateVideoFrame(1_600_000, 10_000);
      // 仕様 04 §2.3 二次安全網（AC-28）: 音声実再生クロック基準の +1,500 ms 超は
      // 映像即描画と音声同時再アンカーの判別アクションへ統合された。
      expect(farAhead.action).toBe("REANCHOR_LIVE");
      expect(farAhead.signedDriftMs).toBeGreaterThanOrEqual(1_500);

      // 閾値未満では従来どおり WAIT（過補正ガード）。
      const moderate = syncClock.evaluateVideoFrame(200_000, 10_000);
      expect(moderate.action).toBe("WAIT");
    });

    it("AC-04: LIVE で音声クロックより 2s 先のフレームは再アンカーにより 4s 以内に描画が再開し音が止まらない", async () => {
      const clock = new FakeClock(20_000);
      const transport = new FakeWsTransport();
      const videoFactory = new FakeVideoDecoderFactory();
      const audioFactory = new FakeAudioDecoderFactory();
      const audioHarness = new FakeAudioContextHarness();

      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: audioFactory,
        audioContextFactory: audioHarness.factory,
      });
      const canvas = new FakeCanvasElement();
      controller.attachCanvas(canvas);
      // 再アンカー安全網（ALLOW）は低遅延モード（LOW_LATENCY）専用 → targetBufferMs = 0 に限定する。
      controller.setTargetBufferMs(0);
      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
      await controller.unlockAudioOnGesture();
      controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
      controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
      await flushMicrotasks();

      audioFactory.defaultFormat = "f32";
      for (let i = 0; i < 10; i += 1) {
        controller.handleMediaFrame(makeAudioFrame(1, i * 20_000));
      }
      audioHarness.currentTimeSec = 0.2;
      clock.advanceBy(INTERACTION_TIMEOUT_MS + 5);

      // 音声クロック 200ms に対し 2.2s 先のフレーム → 再アンカーで即描画、音声は running のまま。
      controller.handleMediaFrame(
        makeVideoFrame(1, 2_400_000, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC),
      );
      expect(canvas.drawnTimestamps).toContain(2_400_000);
      expect(audioHarness.state).toBe("running");
      controller.dispose();
    });
  });
  describe("Spec 04 AC-09 UI 全域ポインタ解禁", () => {
    it("Spec 04 AC-09: 初回操作が非 canvas の UI タップでも音声再生が開始する", async () => {
      const clock = new FakeClock(20_000);
      const transport = new FakeWsTransport();
      const videoFactory = new FakeVideoDecoderFactory();
      const audioFactory = new FakeAudioDecoderFactory();
      const audioHarness = new FakeAudioContextHarness();

      const controller = new PlaybackController({
        transport,
        onRequestStreamReset: () => {},
        clock,
        videoDecoderFactory: videoFactory,
        audioDecoderFactory: audioFactory,
        audioContextFactory: audioHarness.factory,
      });
      controller.attachCanvas(new FakeCanvasElement());
      controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });

      // 解禁は canvas 操作ではなく UI 全域の単一 pointerdown 経路でのみ保証する。
      const listeners: Array<() => void> = [];
      const uiSurface = {
        addEventListener: (_type: "pointerdown", listener: () => void) => {
          listeners.push(listener);
        },
      };
      attachGlobalAudioUnlock(uiSurface, () => {
        void controller.unlockAudioOnGesture();
      });
      expect(listeners).toHaveLength(1);

      controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
      await flushMicrotasks();
      audioFactory.defaultFormat = "f32";
      for (let i = 0; i < 5; i += 1) {
        controller.handleMediaFrame(makeAudioFrame(1, i * 20_000));
      }
      await flushMicrotasks();
      expect(audioHarness.state).toBe("suspended");

      // PIN キーパッド相当の信頼できるポインタ操作で解禁される。
      listeners[0]?.();
      await flushMicrotasks();
      expect(audioHarness.state).toBe("running");

      // 2 回目の操作でも冪等（追加のコンテキスト生成やエラーなし）。
      listeners[0]?.();
      await flushMicrotasks();
      expect(audioHarness.state).toBe("running");
      expect(audioHarness.createdOptions).toHaveLength(1);
      controller.dispose();
    });
  });
});

describe("仕様 04 AC-15 音声再生スケジュール枯渇時のアイドル判定", () => {
  it("スケジュール終端 PTS の再生完了時刻から 1,500 ms 超では枯渇済み PTS を有効マスターとして返さない", () => {
    const state = {
      kind: "SCHEDULED" as const,
      anchor: {
        ctxTimeSec: 10.5,
        ptsUs: 2_000_000,
        lastScheduledEndPtsUs: 2_400_000,
      },
      nextScheduleCtxTimeSec: 12.9,
      needsDeclickFade: false,
    };

    // 終端 PTS の再生完了は ctxTimeSec + 0.4 s。完了から 1,400 ms は天井保持で有効。
    expect(playbackPtsUsFromState(state, 10.5 + 0.4 + 1.4)).toBe(2_400_000);
    // 完了から 1,600 ms 経過 then idle（未再生）。
    expect(playbackPtsUsFromState(state, 10.5 + 0.4 + 1.6)).toBeNull();
  });
});

describe("仕様 04 AC-16 短時間トランスポート中断からの自動復帰", () => {
  it("中断後も epoch 変更も配信リセット要求もなしに映像・音声再生が自動継続し、復帰後 4 秒以内に |音ズレ| <= 60 ms へ収束する", async () => {
    const clock = new FakeClock(100_000);
    const transport = new FakeWsTransport();
    const audioHarness = new FakeAudioContextHarness();
    let resetCalls = 0;
    const controller = new PlaybackController({
      transport,
      onRequestStreamReset: () => {
        resetCalls += 1;
      },
      clock,
      videoDecoderFactory: new FakeVideoDecoderFactory(),
      audioDecoderFactory: new FakeAudioDecoderFactory(),
      audioContextFactory: audioHarness.factory,
    });
    controller.attachCanvas(new FakeCanvasElement());
    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
    await controller.unlockAudioOnGesture();
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
    await flushMicrotasks();

    let audioProducedMs = 0;
    const pumpAudioTo = (targetAudioMs: number) => {
      while (audioProducedMs < targetAudioMs) {
        controller.handleMediaFrame(makeAudioFrame(1, audioProducedMs * 1_000));
        audioProducedMs += 20;
      }
    };
    pumpAudioTo(200);
    audioHarness.currentTimeSec = AUDIO_PLAYER_CONSTANTS.scheduleLookaheadMs / 1_000;

    let mediaClockMs = 0;
    const advance = (dtMs: number, withAudio: boolean) => {
      const steps = Math.max(1, Math.ceil(dtMs / 10));
      const stepMs = dtMs / steps;
      for (let i = 0; i < steps; i += 1) {
        mediaClockMs += stepMs;
        clock.advanceBy(stepMs);
        audioHarness.currentTimeSec += stepMs / 1_000;
        if (withAudio) {
          pumpAudioTo(mediaClockMs + 200);
        }
      }
    };
    const step30fps = (durationMs: number) => {
      const steps = Math.round(durationMs / 33);
      for (let s = 0; s < steps; s += 1) {
        advance(33, true);
        controller.handleMediaFrame(
          makeVideoFrame(1, Math.round(mediaClockMs * 1_000), VIDEO_FLAG.AVCC),
        );
      }
    };

    // 安定 LIVE を 2 秒間 1x で再生。
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC));
    step30fps(2_000);

    // トランスポート中断 3 秒: メディア到着なし、PCM は枯渇する。
    advance(3_000, false);

    // 復帰: サーバー側は中断中も生成継続していた想定で、ライブエッジ位置から LIVE 配信を再開する。
    const liveEdgeMs = 5_000;
    audioProducedMs = liveEdgeMs;
    mediaClockMs = liveEdgeMs;
    while (audioProducedMs < liveEdgeMs + 200) {
      controller.handleMediaFrame(makeAudioFrame(1, audioProducedMs * 1_000));
      audioProducedMs += 20;
    }
    controller.handleMediaFrame(
      makeVideoFrame(1, liveEdgeMs * 1_000, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC),
    );

    // 復帰後の 1x 継続: 毎秒窓で描画が継続し長時間 WAIT に陥らない。
    for (let sec = 0; sec < 4; sec += 1) {
      step30fps(1_000);
      expect(controller.getStatsSnapshot().renderedFps).toBeGreaterThan(0);
    }
    expect(Math.abs(controller.getStatsSnapshot().avDriftMs)).toBeLessThanOrEqual(60);
    expect(resetCalls).toBe(0);
    controller.dispose();
  });
});

describe("仕様 04 AC-18 トランスポート再接続時の再生パイプライン再初期化", () => {
  it("同一 epoch 再接続で kind・epoch 不変のまま旧キューが破棄され、新キーフレームから描画が再開する", async () => {
    const clock = new FakeClock(100_000);
    const transport = new FakeWsTransport();
    const audioHarness = new FakeAudioContextHarness();
    let resetCalls = 0;
    const controller = new PlaybackController({
      transport,
      onRequestStreamReset: () => {
        resetCalls += 1;
      },
      clock,
      videoDecoderFactory: new FakeVideoDecoderFactory(),
      audioDecoderFactory: new FakeAudioDecoderFactory(),
      audioContextFactory: audioHarness.factory,
    });
    controller.attachCanvas(new FakeCanvasElement());
    // 再接続後の収束は低遅延モードの安全網（再アンカー ALLOW）経由で検証する。
    // LOSSLESS のジャンプなし収束は実機 E2E（E1/E2 シナリオ）で検証する。
    controller.setTargetBufferMs(0);
    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
    void controller.unlockAudioOnGesture();
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
    await flushMicrotasks();

    let audioProducedMs = 0;
    const pumpAudioTo = (targetAudioMs: number) => {
      while (audioProducedMs < targetAudioMs) {
        controller.handleMediaFrame(makeAudioFrame(1, audioProducedMs * 1_000));
        audioProducedMs += 20;
      }
    };
    pumpAudioTo(200);
    audioHarness.currentTimeSec = AUDIO_PLAYER_CONSTANTS.scheduleLookaheadMs / 1_000;

    let mediaClockMs = 0;
    const advance = (dtMs: number, withAudio: boolean) => {
      const steps = Math.max(1, Math.ceil(dtMs / 10));
      const stepMs = dtMs / steps;
      for (let i = 0; i < steps; i += 1) {
        mediaClockMs += stepMs;
        clock.advanceBy(stepMs);
        audioHarness.currentTimeSec += stepMs / 1_000;
        if (withAudio) {
          pumpAudioTo(mediaClockMs + 200);
        }
      }
    };

    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC));
    for (let t = 33; t < 2_000; t += 33) {
      advance(33, true);
      controller.handleMediaFrame(
        makeVideoFrame(1, Math.round(mediaClockMs * 1_000), VIDEO_FLAG.AVCC),
      );
    }

    // 切断直前に届いていた将来フレームが LIVE キューに残留する状態を作る（キュー深さ上限で 1 秒分は保持されない）。
    for (let t = 2_033; t < 3_000; t += 33) {
      controller.handleMediaFrame(makeVideoFrame(1, t * 1_000, VIDEO_FLAG.AVCC));
    }
    await flushMicrotasks();
    expect(controller.getStatsSnapshot().localVideoBufferedMs).toBeGreaterThan(300);

    // 再接続: kind・epoch 不変でパイプラインのみ再初期化される。
    controller.dispatchStreamingEvent({ type: "TRANSPORT_RECONNECTED" });
    expect(controller.getStreamingState()).toEqual({ kind: "LIVE", streamEpoch: 1 });
    expect(controller.getStatsSnapshot().localVideoBufferedMs).toBe(0);

    // 配信再開: 再認証 join でサーバーは config を再送し、repeat-headers によりライブエッジ直近キーフレーム（GOP 2 秒 → 4,000 ms）から catch-up 配送する。
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
    await flushMicrotasks();
    audioProducedMs = 4_000;
    while (audioProducedMs < 5_000) {
      controller.handleMediaFrame(makeAudioFrame(1, audioProducedMs * 1_000));
      audioProducedMs += 20;
    }
    controller.handleMediaFrame(
      makeVideoFrame(1, 4_000_000, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC),
    );
    for (let t = 4_033; t < 5_000; t += 33) {
      controller.handleMediaFrame(makeVideoFrame(1, t * 1_000, VIDEO_FLAG.AVCC));
    }
    await flushMicrotasks();

    // 再生クロックがライブエッジへ追いつくと描画が再開する（ギャップ物理遅延を挟み 4 秒以内に再開）。
    mediaClockMs = 4_000;
    let resumed = false;
    for (let sec = 0; sec < 4; sec += 1) {
      for (let s = 0; s < 30; s += 1) {
        advance(33, true);
        if (mediaClockMs > 5_000) {
          // 配送は音声と同一のコンテンツ時系列に従う（サーバーは音声・映像を同一ソースから生成する）。
          // GOP（2 秒）格子のキーフレーム: 受理ゲートは飽和後キーフレームから受理を再開する（仕様 04 §2.1）。
          const contentMs = audioProducedMs;
          const gopAligned = contentMs % 2_000 < 33;
          controller.handleMediaFrame(
            makeVideoFrame(
              1,
              contentMs * 1_000,
              gopAligned ? VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC : VIDEO_FLAG.AVCC,
            ),
          );
        }
      }
      if (controller.getStatsSnapshot().renderedFps > 0) {
        resumed = true;
      }
    }
    // 保留中の描画タイマーを発火させ、描画時点のドリフトでサンプリングする
    // （供給時評価は WAIT 前提のオフセットをそのまま記録するため収束の観測点にならない）。
    clock.advanceBy(60);
    expect(resumed).toBe(true);
    expect(controller.getStatsSnapshot().renderedFps).toBeGreaterThan(0);
    expect(Math.abs(controller.getStatsSnapshot().avDriftMs)).toBeLessThanOrEqual(60);
    expect(resetCalls).toBe(0);
    controller.dispose();
  });
});

describe("仕様 04 AC-19 映像フォールバック外挿の境界付き再アンカー", () => {
  it("音声マスター無効時の外挿が 1,500 ms 窓で境界化され、超過フレームは再アンカー後即時描画される", () => {
    const syncClock = new MasterSyncClock();
    syncClock.recordFrameRendered(1_000_000, 1_000);

    // 窓内（期待 PTS より 100 ms 後方）は従来どおり WAIT で遅延描画される。
    const withinWindow = syncClock.evaluateVideoFrame(1_300_000, 1_100);
    expect(withinWindow.action).toBe("WAIT");

    // 外挿期待 PTS (1,000,000 + 2,000,000) より 2,000 ms 後方 → 再アンカーして即時描画。
    const jump = syncClock.evaluateVideoFrame(5_000_000, 3_000);
    expect(jump.action).not.toBe("WAIT");

    // 再アンカー後の 1x 継続フレームは新基準で即時に連続描画される。
    syncClock.recordFrameRendered(5_000_000, 3_000);
    const followUp = syncClock.evaluateVideoFrame(5_033_000, 3_033);
    expect(followUp.action).not.toBe("WAIT");
  });
});

describe("仕様 08 AC-07 破棄理由別内訳の計上一致", () => {
  it("AC-07: drop_late / live_jump の理由別カウンタ合計が droppedFrames 総計と完全一致する", async () => {
    const clock = new FakeClock(20_000);
    const transport = new FakeWsTransport();
    const videoFactory = new FakeVideoDecoderFactory();
    const audioFactory = new FakeAudioDecoderFactory();
    const audioHarness = new FakeAudioContextHarness();
    let observerDropTotal = 0;
    const controller = new PlaybackController({
      transport,
      onRequestStreamReset: () => {},
      clock,
      videoDecoderFactory: videoFactory,
      audioDecoderFactory: audioFactory,
      audioContextFactory: audioHarness.factory,
      observer: {
        onFrameRendered: () => {},
        onDroppedFrames: (count) => {
          observerDropTotal += count;
        },
        onDecoderError: () => {},
        emitTelemetry: () => {},
        recordThrottledSync: () => {},
      },
    });
    controller.attachCanvas(new FakeCanvasElement());
    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
    await controller.unlockAudioOnGesture();
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
    await flushMicrotasks();
    for (let i = 0; i < 5; i += 1) {
      const flags = i === 0 ? VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC : VIDEO_FLAG.AVCC;
      controller.handleMediaFrame(makeVideoFrame(1, i * 33_333, flags));
      clock.advanceBy(10);
    }
    audioFactory.defaultFormat = "f32";
    for (let i = 0; i < 50; i += 1) {
      controller.handleMediaFrame(makeAudioFrame(1, i * 20_000));
    }

    // 音声位置を 300 ms 先行させ、次フレーム評価で後方 DROP（-150 ms 超）を発火させる。
    audioHarness.currentTimeSec = 0.5;
    clock.advanceBy(50);
    controller.handleMediaFrame(makeVideoFrame(1, 200_000, VIDEO_FLAG.AVCC));
    await flushMicrotasks();

    // live-jump flush（CATCHUP 経由の LIVE 復帰）で live_jump 内訳を発生させる。
    controller.dispatchStreamingEvent({
      type: "SESSION_ACTIVATED",
      streamEpoch: 1,
      resumeCatchup: { targetBufferMs: 3_000, resumePtsUs: 0 },
    });
    // 移行パイプライン再初期化（RESET_PLAYBACK_PIPELINE）でデコーダは未構成になるため、
    // CONFIG 再送が必要（追加要件 1: サーバーは pacer 再シーディング前に CONFIG を再送する）。
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    await flushMicrotasks();
    for (let i = 6; i < 66; i += 1) {
      const key = i % 10 === 0;
      controller.handleMediaFrame(
        makeVideoFrame(1, i * 33_333, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
      );
    }
    await flushMicrotasks();
    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });

    const breakdown = controller.getDropBreakdown();
    expect(breakdown.drop_late).toBeGreaterThanOrEqual(1);
    expect(breakdown.live_jump).toBeGreaterThanOrEqual(1);
    const sum = Object.values(breakdown).reduce((acc, n) => acc + n, 0);
    expect(sum).toBe(observerDropTotal);
    controller.dispose();
  });
});

describe("仕様 08 AC-08 av_drift イベントの付帯診断フィールド", () => {
  it("AC-08: av_drift イベント data に action / streamingKind / slotCount / preDecodeCount / decodeQueueSize / sinceLastRenderMs / plannedLeadMs / drops が含まれる", async () => {
    const clock = new FakeClock(20_000);
    const transport = new FakeWsTransport();
    const videoFactory = new FakeVideoDecoderFactory();
    const audioFactory = new FakeAudioDecoderFactory();
    const audioHarness = new FakeAudioContextHarness();
    const telemetry = new ClientTelemetryReporter({ transport, clock });
    telemetry.setEnabled(true);
    const controller = new PlaybackController({
      transport,
      onRequestStreamReset: () => {},
      clock,
      videoDecoderFactory: videoFactory,
      audioDecoderFactory: audioFactory,
      audioContextFactory: audioHarness.factory,
      observer: {
        onFrameRendered: () => {},
        onDroppedFrames: () => {},
        onDecoderError: () => {},
        emitTelemetry: (
          category: TelemetryCategory,
          event: string,
          data?: Record<string, unknown>,
        ) => telemetry.record(category, event, data),
        recordThrottledSync: (event: string, data?: Record<string, unknown>) =>
          telemetry.recordThrottledSync(event, data),
      },
    });
    controller.attachCanvas(new FakeCanvasElement());
    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
    await controller.unlockAudioOnGesture();
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
    await flushMicrotasks();
    for (let i = 0; i < 5; i += 1) {
      const flags = i === 0 ? VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC : VIDEO_FLAG.AVCC;
      controller.handleMediaFrame(makeVideoFrame(1, i * 33_333, flags));
      clock.advanceBy(10);
    }
    audioFactory.defaultFormat = "f32";
    for (let i = 0; i < 50; i += 1) {
      controller.handleMediaFrame(makeAudioFrame(1, i * 20_000));
    }
    audioHarness.currentTimeSec = 0.5;
    clock.advanceBy(50);
    controller.handleMediaFrame(makeVideoFrame(1, 200_000, VIDEO_FLAG.AVCC));
    clock.advanceBy(1_000);

    const telemetryFrames = transport.sentFrames.filter((f) => f[0] === 0x15);
    expect(telemetryFrames.length).toBeGreaterThanOrEqual(1);
    const batch = decodeTelemetryFrame(
      telemetryFrames[telemetryFrames.length - 1] ?? new Uint8Array(0),
    );
    const events = batch.events;
    const avDrift = events.find((e) => e.event === "av_drift");
    expect(avDrift).toBeDefined();
    const data = avDrift?.data as Record<string, unknown>;
    expect(data.action).toBe("DROP_LATE");
    for (const key of [
      "streamingKind",
      "slotCount",
      "preDecodeCount",
      "decodeQueueSize",
      "sinceLastRenderMs",
      "plannedLeadMs",
      "drops",
    ]) {
      expect(data).toHaveProperty(key);
    }
    controller.dispose();
  });
});

describe("仕様 04 AC-24 描画スロット eviction による計画無効化", () => {
  it("仕様 04 AC-24: 予定フレームが非描画経路で除去されたら計画状態が無効化され、次評価はマスタクロック導出で再導出される", async () => {
    const clock = new MasterSyncClock();
    clock.updateLocalAudioClock(0, 0);
    const first = clock.evaluateVideoFrame(100_000, 0);
    expect(first.action).toBe("WAIT");
    expect(clock.getDiagnostics(0).plannedLeadMs).not.toBeNull();

    clock.invalidateRenderPlanUpTo(100_000);
    expect(clock.getDiagnostics(0).plannedLeadMs).toBeNull();

    // 再導出: マスタクロック基準（drift 43 ms はデッドゾーン内 → 補正なし）で予定が決まる。
    const next = clock.evaluateVideoFrame(133_000, 90);
    expect(next.action).toBe("WAIT");
    expect(next.waitMs).toBeCloseTo(43, 6);
    expect(clock.getDiagnostics(90).plannedLeadMs).not.toBeNull();

    // キュー側の除去情報は PTS 上限を伴う（eviction は先頭から起きるため maxPtsUs で十分表現できる）。
    const slot = new CatchupVideoQueue(2);
    const pushFrame = (q: CatchupVideoQueue, ptsUs: number) => {
      q.push({
        streamEpoch: 1,
        ptsUs,
        isKeyframe: false,
        frame: new TrackedVideoFrame(ptsUs, 640, 360, 33_333),
        receivedAtMs: ptsUs / 1_000,
      });
    };
    pushFrame(slot, 200_000);
    pushFrame(slot, 233_000);
    pushFrame(slot, 266_000);
    const evictions = slot.consumeEvictions();
    expect(evictions.count).toBe(1);
    expect(evictions.maxPtsUs).toBe(200_000);

    const clock2 = new MasterSyncClock();
    clock2.updateLocalAudioClock(0, 0);
    expect(clock2.evaluateVideoFrame(233_000, 0).action).toBe("WAIT");
    clock2.invalidateRenderPlanUpTo((evictions.maxPtsUs as number) ?? 0);
    // 除去されたのは予定より古いフレームのみ → 予定（233 ms 対象）は保持される。
    expect(clock2.getDiagnostics(0).plannedLeadMs).not.toBeNull();
  });
});

describe("仕様 04 AC-25 DROP_LATE 時の計画リセット対称性", () => {
  it("仕様 04 AC-25: 音声アンカー前方移動で予定フレームが DROP_LATE になると計画は無効化され、次フレームは旧連鎖を継承せず即描画窓になる", async () => {
    const clock = new MasterSyncClock();
    clock.updateLocalAudioClock(0, 0);
    const planned = clock.evaluateVideoFrame(100_000, 0);
    expect(planned.action).toBe("WAIT");

    // 音声レジューム相当: アンカーが前方へ飛ぶ（実機 P6-diag で観測された underrun→resume 状態）。
    clock.updateLocalAudioClock(400_000, 50);
    const dropped = clock.evaluateVideoFrame(100_000, 60);
    expect(dropped.action).toBe("DROP_LATE");
    expect(clock.getDiagnostics(60).plannedLeadMs).toBeNull();

    // 旧計画（100 ms 台）へ PTS 差分 310 ms を継承なら WAIT ~350 ms。無効化済みなら即描画窓。
    const next = clock.evaluateVideoFrame(410_000, 60);
    expect(next.action).toBe("RENDER_NOW");
  });
});

describe("仕様 04 AC-27 LIVE 中の複数回 underrun 後の音声クロック収束", () => {
  it("仕様 04 AC-27: LIVE で供給輻輳由来の underrun を 3 回繰り返しても avDrift は無界に蓄積せず（|signedDriftMs| ≥ 3,000 ms の av_drift が発生しない）、復帰剪定または再アンカーが 1 回以上発火しパイプラインが生存したまま収束する", async () => {
    const clock = new FakeClock(20_000);
    const transport = new FakeWsTransport();
    const videoFactory = new FakeVideoDecoderFactory();
    const audioFactory = new FakeAudioDecoderFactory();
    const audioHarness = new FakeAudioContextHarness();
    const telemetry = new ClientTelemetryReporter({ transport, clock });
    telemetry.setEnabled(true);
    let resetRequests = 0;
    const controller = new PlaybackController({
      transport,
      onRequestStreamReset: () => {
        resetRequests += 1;
      },
      clock,
      videoDecoderFactory: videoFactory,
      audioDecoderFactory: audioFactory,
      audioContextFactory: audioHarness.factory,
      observer: {
        onFrameRendered: () => {},
        onDroppedFrames: () => {},
        onDecoderError: () => {},
        emitTelemetry: (
          category: TelemetryCategory,
          event: string,
          data?: Record<string, unknown>,
        ) => telemetry.record(category, event, data),
        recordThrottledSync: (event: string, data?: Record<string, unknown>) =>
          telemetry.recordThrottledSync(event, data),
      },
    });
    const canvas = new FakeCanvasElement();
    controller.attachCanvas(canvas);
    // 低遅延モード（LOW_LATENCY: targetBufferMs === 0）に限定する。targetBufferMs > 0 の
    // プライマリ LIVE は LOSSLESS（再アンカー・音声剪定抑止）であり AC-39 の範囲になるため。
    controller.setTargetBufferMs(0);
    const GOP = 5;
    let mediaMs = 0;
    let videoIndex = 0;

    const feedVideo = () => {
      const key = videoIndex % GOP === 0;
      controller.handleMediaFrame(
        makeVideoFrame(1, mediaMs * 1_000, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
      );
      videoIndex += 1;
    };
    const feedAudio = () => {
      controller.handleMediaFrame(makeAudioFrame(1, mediaMs * 1_000));
    };
    // 単一メディアクロック: 映像 PTS・音声 PTS・AudioContext.currentTime を同一時刻から導出する。
    const step = (withAudio: boolean) => {
      mediaMs += 20;
      if (withAudio) {
        feedAudio();
      }
      feedVideo();
      clock.advanceBy(20);
      audioHarness.currentTimeSec = mediaMs / 1_000;
    };

    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
    await controller.unlockAudioOnGesture();
    audioFactory.defaultFormat = "f32";
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
    await flushMicrotasks();
    // 通常供給で LIVE 遷移してから試験する（AC-04 と同一の定常手順）。
    for (let i = 0; i < 30; i += 1) {
      step(true);
    }
    clock.advanceBy(INTERACTION_TIMEOUT_MS + 5);

    for (let episode = 0; episode < 3; episode += 1) {
      for (let i = 0; i < 30; i += 1) {
        step(true); // 正常供給 600 ms
      }
      // 供給輻輳 1.5 s: 音声パケットが滞留し、解消後に過去 PTS の backlog（音切れ時間分）が
      // 一括到着する（#168 で観測された underrun ギャップ × 複数回の機構）。
      const gapStartMediaMs = mediaMs;
      for (let i = 0; i < 75; i += 1) {
        step(false);
      }
      for (let ptsMs = gapStartMediaMs + 20; ptsMs <= mediaMs; ptsMs += 20) {
        controller.handleMediaFrame(makeAudioFrame(1, ptsMs * 1_000));
      }
      await flushMicrotasks();
    }
    // 最終窓: 供給再開後の安定を確認するための十分な定常時間を与える。
    for (let i = 0; i < 120; i += 1) {
      step(true);
    }
    clock.advanceBy(2_500);

    const events = transport.sentFrames
      .filter((frame) => frame[0] === 0x15)
      .flatMap((frame) => decodeTelemetryFrame(frame ?? new Uint8Array(0)).events);
    console.log(
      "EV",
      JSON.stringify(
        events.map((e) => [
          e.event,
          e.data?.reason ?? e.data?.signedDriftMs ?? e.data?.waitMs ?? "",
        ]),
      ),
    );
    console.log(
      "DRAWN",
      canvas.drawnTimestamps.length,
      canvas.drawnTimestamps[canvas.drawnTimestamps.length - 1],
      "MEDIA",
      mediaMs,
    );
    const reanchorDrops = events.filter(
      (event) =>
        event.event === "stale_drop" &&
        (event.data?.reason === "underrun_recovery_prune" ||
          event.data?.reason === "live_edge_reanchor"),
    );
    // 機構が実際に発火した証拠（空振り検証の防止）。
    expect(reanchorDrops.length).toBeGreaterThanOrEqual(1);
    // 修正なしは音切れ分の蓄積が無界（3 episode で 4,500 ms 台）→ 2 回目 episode 窓で必ず超える。
    const unboundedDrift = events.filter(
      (event) =>
        event.event === "av_drift" && Math.abs(Number(event.data?.signedDriftMs ?? 0)) >= 3_000,
    );
    expect(unboundedDrift).toHaveLength(0);
    // パイプラインは生存している（配信リセット要求なし・音声再生コンテキストは running）。
    expect(resetRequests).toBe(0);
    expect(audioHarness.state).toBe("running");
    controller.dispose();
  });
});

describe("仕様 04 AC-28 ライブエッジ再アンカーの音声同時再アンカー", () => {
  it("仕様 04 AC-28: signedDrift がちょうど 1,500 ms では発動せず（strict 境界）、超えると LOCAL_AUDIO 基準のみ REANCHOR_LIVE を返し、音声非稼働の PRIMARY_REF 基準では従来どおりの即時評価経路のまま", () => {
    const syncClock = new MasterSyncClock();
    syncClock.updateLocalAudioClock(0, 10_000);

    const atBoundary = syncClock.evaluateVideoFrame(1_500_000, 10_000);
    expect(atBoundary.signedDriftMs).toBe(1_500);
    expect(atBoundary.action).not.toBe("REANCHOR_LIVE");

    const beyond = syncClock.evaluateVideoFrame(1_600_000, 10_000);
    expect(beyond.action).toBe("REANCHOR_LIVE");
    expect(beyond.signedDriftMs).toBeGreaterThan(1_500);

    // セカンダリ（PRIMARY_REF 基準）は音声ローカル再生が稼働しないため再アンカー対象外。
    const secondary = new MasterSyncClock();
    secondary.updateSecondaryPrimaryRef(
      {
        primaryRenderedPts: 0,
        primaryFeedbackAgeMs: 0,
        primaryTargetBufferMs: 0,
        primaryMode: "LIVE",
      },
      10_000,
    );
    const farAhead = secondary.evaluateVideoFrame(1_650_000, 10_050);
    expect(farAhead.signedDriftMs).toBeGreaterThan(1_500);
    expect(farAhead.action).not.toBe("REANCHOR_LIVE");
  });
});

describe("仕様 04 AC-13 CATCHUP_DRAINED 経路の live-jump flush（targetBufferMs === 0 専用経路）", () => {
  it("仕様 04 AC-13: CATCHUP_DRAINED による LIVE 復帰でも FLUSH_CATCHUP_QUEUE が単一経路で発火し、最新キーフレーム前の滞留破棄が droppedFrames に計上される", async () => {
    const clock = new FakeClock(0);
    const transport = new FakeWsTransport();
    const videoFactory = new FakeVideoDecoderFactory();
    const controller = new PlaybackController({
      transport,
      onRequestStreamReset: () => {},
      clock,
      videoDecoderFactory: videoFactory,
      audioDecoderFactory: new FakeAudioDecoderFactory(),
      audioContextFactory: new FakeAudioContextHarness().factory,
    });
    controller.attachCanvas(new FakeCanvasElement());
    controller.setTargetBufferMs(3_000);

    controller.dispatchStreamingEvent({
      type: "SESSION_ACTIVATED",
      streamEpoch: 1,
      resumeCatchup: { targetBufferMs: 3_000, resumePtsUs: 0 },
    });
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    await flushMicrotasks();
    const GOP = 10;
    for (let i = 1; i < 120; i += 1) {
      const key = i % GOP === 0;
      controller.handleMediaFrame(
        makeVideoFrame(1, i * 33_333, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
      );
    }
    await flushMicrotasks();

    const decodedBeforeFlush = [...videoFactory.createdFrames];
    controller.dispatchStreamingEvent({ type: "CATCHUP_DRAINED" });
    expect(controller.getStreamingState().kind).toBe("LIVE");
    const afterFlush = controller.getStatsSnapshot();
    expect(afterFlush.droppedFramesDelta).toBeGreaterThanOrEqual(80);
    expect(decodedBeforeFlush.length).toBeGreaterThan(0);
    expect(decodedBeforeFlush.every((f) => f.closed)).toBe(true);

    clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
    const sent = transport.sentFrames.length;
    const feedbackMsg = decodeClientControlFrame(
      transport.sentFrames[sent - 1] ?? new Uint8Array(0),
    );
    expect((feedbackMsg as { videoBufferedMs: number }).videoBufferedMs).toBeLessThan(1_000);
    controller.dispose();
  });
});

describe("仕様 04 AC-22 CATCHUP_DRAINED 経路の音声同時追従（targetBufferMs === 0 専用経路）", () => {
  it("仕様 04 AC-22: CATCHUP_DRAINED による LIVE 復帰でスケジュール済み source が全停止され、ジャンプ目標より古い PCM が全破棄されて旧音声バックログは LIVE へ継承されない", async () => {
    const clock = new FakeClock(0);
    const transport = new FakeWsTransport();
    const audioFactory = new FakeAudioDecoderFactory();
    const audioHarness = new FakeAudioContextHarness();
    const controller = new PlaybackController({
      transport,
      onRequestStreamReset: () => {},
      clock,
      videoDecoderFactory: new FakeVideoDecoderFactory(),
      audioDecoderFactory: audioFactory,
      audioContextFactory: audioHarness.factory,
    });
    controller.attachCanvas(new FakeCanvasElement());
    controller.setTargetBufferMs(3_000);

    controller.dispatchStreamingEvent({
      type: "SESSION_ACTIVATED",
      streamEpoch: 1,
      resumeCatchup: { targetBufferMs: 3_000, resumePtsUs: 0 },
    });
    await controller.unlockAudioOnGesture();
    audioFactory.defaultFormat = "f32";
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
    await flushMicrotasks();

    const GOP = 10;
    for (let i = 1; i < 120; i += 1) {
      const key = i % GOP === 0;
      controller.handleMediaFrame(
        makeVideoFrame(1, i * 33_333, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
      );
    }
    for (let j = 1; j <= 150; j += 1) {
      controller.handleMediaFrame(makeAudioFrame(1, j * 20_000));
    }
    await flushMicrotasks();

    clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
    let sent = transport.sentFrames.length;
    let feedback = decodeClientControlFrame(
      transport.sentFrames[sent - 1] ?? new Uint8Array(0),
    ) as unknown as { type: string; audioBufferedMs: number };
    expect(audioHarness.scheduledSources.length).toBeGreaterThan(0);
    expect(feedback.audioBufferedMs).toBeGreaterThanOrEqual(1_000);

    controller.dispatchStreamingEvent({ type: "CATCHUP_DRAINED" });
    expect(controller.getStreamingState().kind).toBe("LIVE");
    expect(audioHarness.scheduledSources.every((entry) => entry.isStopped())).toBe(true);

    clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
    sent = transport.sentFrames.length;
    feedback = decodeClientControlFrame(
      transport.sentFrames[sent - 1] ?? new Uint8Array(0),
    ) as unknown as { type: string; audioBufferedMs: number };
    expect(feedback.audioBufferedMs).toBeLessThanOrEqual(80);
    controller.dispose();
  });
});

describe("仕様 04 AC-22 キーフレーム境界を欠く圧縮蓄積での音声同時追従（スロット段フォールバック・targetBufferMs === 0 専用経路）", () => {
  it("仕様 04 AC-22: 圧縮層が空で描画スロットにキーフレームがある LIVE 復帰でも、ジャンプ目標がスロット層から伝達され旧音声バックログが破棄される（実機の常時 2 秒音ズレの再現境界）", async () => {
    const clock = new FakeClock(0);
    const transport = new FakeWsTransport();
    const audioFactory = new FakeAudioDecoderFactory();
    const audioHarness = new FakeAudioContextHarness();
    const controller = new PlaybackController({
      transport,
      onRequestStreamReset: () => {},
      clock,
      videoDecoderFactory: new FakeVideoDecoderFactory(),
      audioDecoderFactory: audioFactory,
      audioContextFactory: audioHarness.factory,
    });
    controller.attachCanvas(new FakeCanvasElement());
    controller.setTargetBufferMs(3_000);

    controller.dispatchStreamingEvent({
      type: "SESSION_ACTIVATED",
      streamEpoch: 1,
      resumeCatchup: { targetBufferMs: 3_000, resumePtsUs: 0 },
    });
    await controller.unlockAudioOnGesture();
    audioFactory.defaultFormat = "f32";
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
    await flushMicrotasks();

    // 蓄積をスロット容量（16 枚）以内に留め、全パケットが planFeeds でデコーダ/スロットへ
    // 排出済み＝圧縮層が空の状態を作る。GOP=5 なので最新キーフレームは pts 500,000us。
    const GOP = 5;
    for (let i = 1; i <= 16; i += 1) {
      const key = i % GOP === 0;
      controller.handleMediaFrame(
        makeVideoFrame(1, i * 33_333, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
      );
    }
    // 音声は全チャンクが最新キーフレームより古い（実測の bufferedMs 2.0〜2.2s 飽和と同形）。
    for (let j = 1; j <= 20; j += 1) {
      controller.handleMediaFrame(makeAudioFrame(1, j * 20_000));
    }
    await flushMicrotasks();

    clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
    let sent = transport.sentFrames.length;
    let feedback = decodeClientControlFrame(
      transport.sentFrames[sent - 1] ?? new Uint8Array(0),
    ) as unknown as { type: string; audioBufferedMs: number };
    expect(audioHarness.scheduledSources.length).toBeGreaterThan(0);
    expect(feedback.audioBufferedMs).toBeGreaterThanOrEqual(100);

    controller.dispatchStreamingEvent({ type: "CATCHUP_DRAINED" });
    expect(controller.getStreamingState().kind).toBe("LIVE");
    expect(audioHarness.scheduledSources.every((entry) => entry.isStopped())).toBe(true);

    clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
    sent = transport.sentFrames.length;
    feedback = decodeClientControlFrame(
      transport.sentFrames[sent - 1] ?? new Uint8Array(0),
    ) as unknown as { type: string; audioBufferedMs: number };
    expect(feedback.audioBufferedMs).toBeLessThanOrEqual(80);
    controller.dispose();
  });
});

describe("仕様 04 AC-22 BUFFER_HOLD から HOLD_DRAINED 経路の音声同時追従", () => {
  it("仕様 04 AC-22: BUFFER_HOLD 中の音声バックログは HOLD_DRAINED 復帰で全破棄され、旧音声再生位置は LIVE へ継承されない", async () => {
    const clock = new FakeClock(0);
    const transport = new FakeWsTransport();
    const audioFactory = new FakeAudioDecoderFactory();
    const audioHarness = new FakeAudioContextHarness();
    const controller = new PlaybackController({
      transport,
      onRequestStreamReset: () => {},
      clock,
      videoDecoderFactory: new FakeVideoDecoderFactory(),
      audioDecoderFactory: audioFactory,
      audioContextFactory: audioHarness.factory,
    });
    controller.attachCanvas(new FakeCanvasElement());

    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
    await controller.unlockAudioOnGesture();
    audioFactory.defaultFormat = "f32";
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
    await flushMicrotasks();

    controller.dispatchStreamingEvent({ type: "HOLD_THRESHOLD_REACHED", atMs: 0 });
    expect(controller.getStreamingState().kind).toBe("BUFFER_HOLD");

    const GOP = 5;
    for (let i = 1; i <= 16; i += 1) {
      const key = i % GOP === 0;
      controller.handleMediaFrame(
        makeVideoFrame(1, i * 33_333, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
      );
    }
    for (let j = 1; j <= 20; j += 1) {
      controller.handleMediaFrame(makeAudioFrame(1, j * 20_000));
    }
    await flushMicrotasks();

    clock.advanceBy(PROTOCOL_TIMING.feedbackIntervalMs);
    const sent = transport.sentFrames.length;
    const feedback = decodeClientControlFrame(
      transport.sentFrames[sent - 1] ?? new Uint8Array(0),
    ) as unknown as { type: string; audioBufferedMs: number };
    expect(feedback.audioBufferedMs).toBeGreaterThanOrEqual(100);

    controller.dispatchStreamingEvent({ type: "HOLD_DRAINED", newStreamEpoch: 2 });
    expect(controller.getStreamingState().kind).toBe("LIVE");
    expect(audioHarness.scheduledSources.every((entry) => entry.isStopped())).toBe(true);

    // Then: 旧位置で再生中のスケジュール済み source は全停止される。
    // 復帰後の |avDriftMs| 収束（4 秒以内）は同一 epoch の CATCHUP_DRAINED 経路テストと
    // 車載相当長時間リグレッション（lab）で担保するため、ここでは WebAudio Port 上の
    // 外部観測（全 source 停止・LIVE 復帰）までを検証する。
    controller.dispose();
  });
});

describe("仕様 04 AC-29 LIVE 前方ドリフト WAIT 中の描画スロット eviction 抑止", () => {
  /**
   * デッドゾーン再現: 音声マスタークロックを映像コンテンツより 800 ms 後方に置き、LIVE 中に
   * 回復バーストで 24 連続フレームを投入する。修正前は投入予算が in-flight のみを見るため、
   * 描画スロット満杯後も WAIT 中の先頭フレームが push 超過 eviction で破棄され（slot_evict）、
   * 計画無効化を伴う低 FPS 循環に入る。修正後はスロット満杯（デコーダ未排出出力を含む）で
   * 投入が停止し、先頭は予定時刻に 1x ペースで描画される。
   */
  const runDeadZoneEpisode = async (targetFps: number) => {
    const clock = new FakeClock(20_000);
    const transport = new FakeWsTransport();
    const videoFactory = new FakeVideoDecoderFactory();
    const audioFactory = new FakeAudioDecoderFactory();
    const audioHarness = new FakeAudioContextHarness();
    let resetRequests = 0;
    const controller = new PlaybackController({
      transport,
      onRequestStreamReset: () => {
        resetRequests += 1;
      },
      clock,
      videoDecoderFactory: videoFactory,
      audioDecoderFactory: audioFactory,
      audioContextFactory: audioHarness.factory,
    });
    const canvas = new FakeCanvasElement();
    controller.attachCanvas(canvas);
    controller.setTargetFps(targetFps);
    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
    await controller.unlockAudioOnGesture();
    audioFactory.defaultFormat = "f32";
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
    await flushMicrotasks();

    // 音声のみのウォームアップ: マスタークロックを映像コンテンツより 800 ms 後方の SCHEDULED
    // へ遷移させる（前方ドリフト基準）。映像は投入せず描画スロットは空のまま保つ。
    let mediaMs = 800;
    for (let i = 0; i < 30; i += 1) {
      mediaMs += 20;
      controller.handleMediaFrame(makeAudioFrame(1, (mediaMs - 800) * 1_000));
      clock.advanceBy(20);
      audioHarness.currentTimeSec = mediaMs / 1_000;
    }

    // 回復バースト: 映像 24 連続フレーム（先頭はキーフレーム、フレームあたり 20 ms ≈ 1x 時計）。
    // 先頭の前方ドリフトは保持幅 + デッドゾーン超〜再アンカー閾値（1,500 ms）以下のデッドゾーン帯。
    // 総投入は描画スロット（16）+ デコード前予算内に収まり、破棄は発生しない見込み。
    const firstBurstPtsUs = (mediaMs + 33) * 1_000;
    for (let i = 0; i < 24; i += 1) {
      mediaMs += 33;
      const key = i === 0;
      controller.handleMediaFrame(
        makeVideoFrame(1, mediaMs * 1_000, (key ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC),
      );
      clock.advanceBy(20);
      audioHarness.currentTimeSec = mediaMs / 1_000;
    }
    expect(controller.getDropBreakdown().slot_evict).toBe(0);
    // 前方ドリフト滞留はデコード前圧縮層に保持される（AC-21 予算内で破棄なし）。
    expect(controller.getDropBreakdown().pre_decode).toBe(0);

    // 先頭フレームは予定時刻に描画され、後続は 1x ペースで圧縮層から排出される。
    // 描画窓中も音声供給を継続しマスタークロックを有効値へ保つ。音声コンテンツは
    // ウォームアップ時系列（映像より 800 ms 後方の 1x 進行）へ連続させ、ジャンプによる
    // 先頭フレームのオーバーシュートを起こさない。
    let renderMs = mediaMs;
    for (let i = 0; i < 75; i += 1) {
      renderMs += 20;
      controller.handleMediaFrame(makeAudioFrame(1, 620_000 + i * 20_000));
      clock.advanceBy(20);
      audioHarness.currentTimeSec = renderMs / 1_000;
    }
    expect(canvas.drawnTimestamps).toContain(firstBurstPtsUs);
    expect(audioHarness.state).toBe("running");
    expect(resetRequests).toBe(0);
    controller.dispose();
  };

  it("仕様 04 AC-29 (30 fps): デッドゾーン帯で先頭フレームがスロット eviction されず予定時刻に描画される", async () => {
    await runDeadZoneEpisode(30);
  });

  it("仕様 04 AC-29 (60 fps): デッドゾーン帯で先頭フレームがスロット eviction されず予定時刻に描画される", async () => {
    await runDeadZoneEpisode(60);
  });
});

describe("仕様 04 AC-30 映像停滞下の underrun 復帰剪定", () => {
  it("仕様 04 AC-30: videoProgress が stale でクッション超バックログが滞留する LIVE 境界で、underrun 復帰はライブ端復帰基準点より古い過去バックログを破棄し旧位置 0 件剪定復帰とならない", async () => {
    const clock = new FakeClock(20_000);
    const audioFactory = new FakeAudioDecoderFactory();
    const audioHarness = new FakeAudioContextHarness();
    const pruneEvents: Array<Record<string, unknown>> = [];
    const pipeline = new AudioPlayerPipeline({
      clock,
      decoderFactory: audioFactory,
      audioContextFactory: audioHarness.factory,
      observer: {
        emitTelemetry: (
          category: TelemetryCategory,
          event: string,
          data?: Record<string, unknown>,
        ) => {
          if (category === "audio" && event === "stale_drop") {
            pruneEvents.push(data ?? {});
          }
        },
      },
    });
    audioFactory.defaultFormat = "f32";
    await pipeline.unlock();
    expect(await pipeline.configure(SAMPLE_OPUS_HEAD, 1)).toBe(true);

    // 初期再生: 音声 180 ms（9 × 20 ms）で SCHEDULED 遷移（初期クッション 160 ms）。
    for (let i = 0; i < 9; i += 1) {
      pipeline.decode(new Uint8Array([0xfc]), i * 20_000, 1);
    }
    // 映像停滞: videoProgress を最終描画 PTS 100 ms で凍結し、以後更新しない。
    pipeline.setVideoProgressPtsUs(100_000);
    // 適応遅延 240 ms ラッチ（再バッファ窓 = 80 + 240 = 320 ms）。
    pipeline.setAdaptiveDelayMs(240);

    // 供給輻輳 300 ms 後、PTS 120..440 ms の旧バックログ（いずれも stale な
    // videoProgress より新しい）が一括到着する。
    audioHarness.currentTimeSec = 0.5;
    for (let i = 0; i < 17; i += 1) {
      pipeline.decode(new Uint8Array([0xfc]), 120_000 + i * 20_000, 1);
    }

    const pruneCount = pruneEvents.reduce((sum, d) => sum + Number(d.count ?? 0), 0);
    // 修正前は stale 基準（videoProgress=100 ms）で先頭チャンクが即 break し 0 件剪定だった。
    expect(pruneCount).toBeGreaterThanOrEqual(1);
    // ライブ端近傍で再生が再開する（マスタークロック供給の継続）。
    expect(pipeline.getPlaybackPtsUs()).not.toBeNull();
    expect(audioHarness.state).toBe("running");
    pipeline.dispose();
  });
});

describe("仕様 08 AC-09 av_drift イベントのジッタ・停滞付帯診断", () => {
  it("AC-09: av_drift イベント data に評価時点の adaptiveDelayMs / stallCushionMs / videoBuffering が含まれる", async () => {
    const clock = new FakeClock(20_000);
    const transport = new FakeWsTransport();
    const videoFactory = new FakeVideoDecoderFactory();
    const audioFactory = new FakeAudioDecoderFactory();
    const audioHarness = new FakeAudioContextHarness();
    const telemetry = new ClientTelemetryReporter({ transport, clock });
    telemetry.setEnabled(true);
    const controller = new PlaybackController({
      transport,
      onRequestStreamReset: () => {},
      clock,
      videoDecoderFactory: videoFactory,
      audioDecoderFactory: audioFactory,
      audioContextFactory: audioHarness.factory,
      observer: {
        onFrameRendered: () => {},
        onDroppedFrames: () => {},
        onDecoderError: () => {},
        emitTelemetry: (
          category: TelemetryCategory,
          event: string,
          data?: Record<string, unknown>,
        ) => telemetry.record(category, event, data),
        recordThrottledSync: (event: string, data?: Record<string, unknown>) =>
          telemetry.recordThrottledSync(event, data),
      },
    });
    controller.attachCanvas(new FakeCanvasElement());
    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
    await controller.unlockAudioOnGesture();
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
    await flushMicrotasks();
    for (let i = 0; i < 5; i += 1) {
      const flags = i === 0 ? VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC : VIDEO_FLAG.AVCC;
      controller.handleMediaFrame(makeVideoFrame(1, i * 33_333, flags));
      clock.advanceBy(10);
    }
    audioFactory.defaultFormat = "f32";
    for (let i = 0; i < 50; i += 1) {
      controller.handleMediaFrame(makeAudioFrame(1, i * 20_000));
    }
    audioHarness.currentTimeSec = 0.5;
    clock.advanceBy(50);
    // 音声クロックより 150 ms 超後方のフレームで DROP_LATE を経由し av_drift を発火させる。
    controller.handleMediaFrame(makeVideoFrame(1, 200_000, VIDEO_FLAG.AVCC));
    clock.advanceBy(1_000);

    const telemetryFrames = transport.sentFrames.filter((f) => f[0] === 0x15);
    expect(telemetryFrames.length).toBeGreaterThanOrEqual(1);
    const batch = decodeTelemetryFrame(
      telemetryFrames[telemetryFrames.length - 1] ?? new Uint8Array(0),
    );
    const avDrift = batch.events.find((e) => e.event === "av_drift");
    expect(avDrift).toBeDefined();
    const data = avDrift?.data as Record<string, unknown>;
    expect(data).toHaveProperty("adaptiveDelayMs");
    expect(data).toHaveProperty("stallCushionMs");
    expect(data).toHaveProperty("videoBuffering");
    expect(typeof data.adaptiveDelayMs).toBe("number");
    expect(typeof data.stallCushionMs).toBe("number");
    expect(typeof data.videoBuffering).toBe("boolean");
    controller.dispose();
  });
});

describe("仕様 03 AC-25 クライアント側タイムシフト移行のパイプライン再初期化", () => {
  it("Spec 03 AC-25: LIVE 中に同一 epoch の移行写像（SESSION_ACTIVATED resumeCatchup）を受信すると RESET_PLAYBACK_PIPELINE でパイプラインを再初期化し、アンカー PTS から連続描画する", async () => {
    const clock = new FakeClock(20_000);
    const transport = new FakeWsTransport();
    const videoFactory = new FakeVideoDecoderFactory();
    const audioFactory = new FakeAudioDecoderFactory();
    const audioHarness = new FakeAudioContextHarness();
    const controller = new PlaybackController({
      transport,
      onRequestStreamReset: () => {},
      clock,
      videoDecoderFactory: videoFactory,
      audioDecoderFactory: audioFactory,
      audioContextFactory: audioHarness.factory,
    });
    const canvas = new FakeCanvasElement();
    controller.attachCanvas(canvas);
    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
    videoFactory.autoOutput = false;
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    await flushMicrotasks();
    const oldDecoder = videoFactory.getLatestInstance();
    expect(oldDecoder).not.toBeNull();
    expect(controller.getStreamingState().kind).toBe("LIVE");

    // 移行中 STREAM_STATE CATCHUP 受信時のワイヤ写像（slice-ws-frames → SESSION_ACTIVATED resumeCatchup）。
    controller.dispatchStreamingEvent({
      type: "SESSION_ACTIVATED",
      streamEpoch: 1,
      resumeCatchup: { targetBufferMs: 10_000, resumePtsUs: 33_000 },
    });
    const state = controller.getStreamingState();
    expect(state.kind).toBe("CATCHUP");
    expect(state.streamEpoch).toBe(1);

    // パイプライン再初期化後、CONFIG 再送でデコーダが再構成されアンカー PTS からジャンプなしに連続描画する。
    videoFactory.autoOutput = true;
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    await flushMicrotasks();
    expect(videoFactory.getLatestInstance()).not.toBe(oldDecoder);
    controller.handleMediaFrame(makeVideoFrame(1, 33_000, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC));
    controller.handleMediaFrame(makeVideoFrame(1, 66_000, VIDEO_FLAG.AVCC));
    clock.advanceBy(40);
    expect(canvas.drawnTimestamps).toEqual([33_000, 66_000]);
    controller.dispose();
  });
});

describe("仕様 04 AC-32 LIVE 揺らぎ復旧時の受理ゲート閉鎖発振抑制", () => {
  // バースト深度揺らぎの決定論的シミュレーション（Plan 005 §4.5）: 音声ウォームアップでマスター
  // クロックを映像コンテンツ比 800 ms 後方に置き、映像バーストを固定の小さい実時間ステップで注入する。
  // 注入実時間は (a) 先頭フレームのドリフト（≈800 ms + フレーム間隔 → 注入中の描画なし・
  // 圧縮層への純蓄積）、(b) マスタークロック外挿窓（1,500 ms）の双方に収まり、先頭は注入中ずっと
  // WAIT デッドゾーン帯に保持される。音声は注入中に供給しない（デッドゾーンのエピソードヘルパーと同一構造）で、
  // 描画フェーズで 620 ms から 1x 再開する（先頭フレームをオーバーシュートしない）。映像 PTS は
  // µs スケール（エピソードヘルパーと同一規約）。
  const runJitterBurstEpisode = async (options: {
    targetFps: number;
    burstFrames: number;
    injectStepMs: number;
    renderIterations: number;
  }): Promise<{
    controller: PlaybackController;
    canvas: FakeCanvasElement;
    burstPtsUs: number[];
    resetRequests: number;
    audioHarness: FakeAudioContextHarness;
  }> => {
    const { targetFps, burstFrames, injectStepMs, renderIterations } = options;
    const frameStepMs = Math.round(1_000 / targetFps);
    const gopFrames = targetFps * 2;
    const clock = new FakeClock(20_000);
    const transport = new FakeWsTransport();
    const videoFactory = new FakeVideoDecoderFactory();
    const audioFactory = new FakeAudioDecoderFactory();
    const audioHarness = new FakeAudioContextHarness();
    let resetRequests = 0;
    const controller = new PlaybackController({
      transport,
      onRequestStreamReset: () => {
        resetRequests += 1;
      },
      clock,
      videoDecoderFactory: videoFactory,
      audioDecoderFactory: audioFactory,
      audioContextFactory: audioHarness.factory,
    });
    const canvas = new FakeCanvasElement();
    controller.attachCanvas(canvas);
    controller.setTargetFps(targetFps);
    // AC-32 群は live_bound の coverage 不変条件・受理ゲートを検証する → 低遅延モード範囲。
    controller.setTargetBufferMs(0);
    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
    await controller.unlockAudioOnGesture();
    audioFactory.defaultFormat = "f32";
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
    await flushMicrotasks();

    // 音声のみウォームアップ: マスタークロックを映像コンテンツ比 800 ms 後方に置く（前方ドリフト基準）。
    let mediaMs = 800;
    for (let i = 0; i < 30; i += 1) {
      mediaMs += 20;
      controller.handleMediaFrame(makeAudioFrame(1, (mediaMs - 800) * 1_000));
      clock.advanceBy(20);
      audioHarness.currentTimeSec = mediaMs / 1_000;
    }

    // 復旧バースト: 先頭キーフレーム・GOP 2 秒の連続フレーム burstFrames 枚を注入する。
    const burstPtsUs: number[] = [];
    for (let i = 0; i < burstFrames; i += 1) {
      mediaMs += frameStepMs;
      burstPtsUs.push(mediaMs * 1_000);
      const keyframeFlag = i % gopFrames === 0;
      const flags = (keyframeFlag ? VIDEO_FLAG.KEYFRAME : 0) | VIDEO_FLAG.AVCC;
      controller.handleMediaFrame(makeVideoFrame(1, mediaMs * 1_000, flags));
      clock.advanceBy(injectStepMs);
      audioHarness.currentTimeSec = mediaMs / 1_000;
    }

    // 描画フェーズ: 映像は 1x で圧縮層から排出され、音声は 620 ms から 1x で再開する。
    let renderMs = mediaMs;
    for (let i = 0; i < renderIterations; i += 1) {
      renderMs += injectStepMs;
      controller.handleMediaFrame(makeAudioFrame(1, 620_000 + i * injectStepMs * 1_000));
      clock.advanceBy(injectStepMs);
      audioHarness.currentTimeSec = renderMs / 1_000;
    }

    return { controller, canvas, burstPtsUs, resetRequests, audioHarness };
  };

  it("Spec 04 AC-32: 30fps の 2.5 秒バースト（75 枚）は coverage 拡大後 limitFrames で pre_decode / slot_evict 破棄ゼロ・全フレーム描画", async () => {
    // 注入実時間 750 ms は先頭フレームのドリフト ≈833 ms（注入中の描画なし → 純蓄積）および
    // 外挿窓 1,500 ms の両方に収まる。バックログ最大 59 枚 + inFlight 1 < limitFrames(91) → ゲート閉鎖なし。
    const { controller, canvas, burstPtsUs, resetRequests, audioHarness } =
      await runJitterBurstEpisode({
        targetFps: 30,
        burstFrames: 75,
        injectStepMs: 10,
        renderIterations: 800,
      });
    const breakdown = controller.getDropBreakdown();
    expect(breakdown.pre_decode).toBe(0);
    expect(breakdown.slot_evict).toBe(0);
    expect(breakdown.live_jump).toBe(0);
    expect(canvas.drawnTimestamps).toEqual(burstPtsUs);
    expect(resetRequests).toBe(0);
    expect(controller.getStreamingState().kind).toBe("LIVE");
    expect(audioHarness.state).toBe("running");
    controller.dispose();
  });

  it("Spec 04 AC-32: 60fps の 2.55 秒バースト（150 枚）は coverage 拡大後 limitFrames で pre_decode 破棄ゼロ・全フレーム描画", async () => {
    // 注入実時間 750 ms は先頭フレームのドリフト ≈817 ms および外挿窓 1,500 ms の両方に収まる。
    // バックログ最大 134 枚 + inFlight 1 < limitFrames(196) → ゲート閉鎖なし。
    const { controller, canvas, burstPtsUs, resetRequests, audioHarness } =
      await runJitterBurstEpisode({
        targetFps: 60,
        burstFrames: 150,
        injectStepMs: 5,
        renderIterations: 1300,
      });
    const breakdown = controller.getDropBreakdown();
    expect(breakdown.pre_decode).toBe(0);
    expect(breakdown.slot_evict).toBe(0);
    expect(breakdown.live_jump).toBe(0);
    expect(canvas.drawnTimestamps).toEqual(burstPtsUs);
    expect(resetRequests).toBe(0);
    expect(controller.getStreamingState().kind).toBe("LIVE");
    expect(audioHarness.state).toBe("running");
    controller.dispose();
  });

  it("Spec 04 AC-32: 30fps の 3.5 秒バースト（105 枚）は coverage 不変条件の境界ちょうどで pre_decode 破棄ゼロ", async () => {
    // 保持幅 105 枚 = 境界ちょうど: 最終フレーム（105 枚目）到着時の受理深度は バックログ 88 +
    // inFlight 1 = 89 < limitFrames(91) で受理され、ゲート閉鎖・evict とも発生しない。
    // 注入実時間 735 ms は先頭ドリフト ≈833 ms および外挿窓に収まる。
    const { controller, canvas, burstPtsUs, resetRequests, audioHarness } =
      await runJitterBurstEpisode({
        targetFps: 30,
        burstFrames: 105,
        injectStepMs: 7,
        renderIterations: 1000,
      });
    const breakdown = controller.getDropBreakdown();
    expect(breakdown.pre_decode).toBe(0);
    expect(breakdown.slot_evict).toBe(0);
    expect(breakdown.live_jump).toBe(0);
    expect(canvas.drawnTimestamps).toEqual(burstPtsUs);
    expect(resetRequests).toBe(0);
    expect(controller.getStreamingState().kind).toBe("LIVE");
    expect(audioHarness.state).toBe("running");
    controller.dispose();
  });

  it("Spec 04 AC-32: 30fps の 4.0 秒バースト（120 枚）は coverage 超過で単発のバウンド付き GOP 破棄のみ・描画フェーズでの新規破棄なし", async () => {
    // 注入実時間 720 ms は先頭ドリフト ≈833 ms および外挿窓に収まる。受理深度は 107 枚目の到着で
    // バックログ 90 + inFlight 1 = limitFrames(91) に達し、先頭 GOP 分の evict_then_enqueue が
    // 1 バッチのみ発火、以後は再飽和しない。
    const { controller, canvas, burstPtsUs, resetRequests, audioHarness } =
      await runJitterBurstEpisode({
        targetFps: 30,
        burstFrames: 120,
        injectStepMs: 6,
        renderIterations: 1600,
      });
    const breakdown = controller.getDropBreakdown();
    // 破棄は受理ゲートの先頭 GOP 分 1 バッチのみ（キーフレーム安全・1 GOP 60 枚未満）。
    expect(breakdown.pre_decode).toBeGreaterThan(0);
    expect(breakdown.pre_decode).toBeLessThan(60);
    expect(breakdown.slot_evict).toBe(0);
    expect(breakdown.live_jump).toBe(0);
    expect(resetRequests).toBe(0);
    // 保持されたフレーム（120 − 破棄数）は PTS 順に全描画され、発振は再発しない。
    const retained = 120 - breakdown.pre_decode;
    expect(canvas.drawnTimestamps).toHaveLength(retained);
    expect(canvas.drawnTimestamps.at(-1)).toBe(burstPtsUs.at(-1));
    expect(controller.getStreamingState().kind).toBe("LIVE");
    expect(audioHarness.state).toBe("running");
    controller.dispose();
  });
});

describe("仕様 04 AC-35 プライマリ権威の PRIMARY_REF 非参照と昇格時クリア", () => {
  it("AC-35: プライマリは自己の PONG エコー PRIMARY_REF を取り込まず、ローカル音声クロック idle 時に AC-19 フォールバックで即描画する", async () => {
    const clock = new FakeClock(10_000);
    const videoFactory = new FakeVideoDecoderFactory();
    videoFactory.autoOutput = false;
    const controller = new PlaybackController({
      transport: new FakeWsTransport(),
      onRequestStreamReset: () => {},
      clock,
      videoDecoderFactory: videoFactory,
      audioDecoderFactory: new FakeAudioDecoderFactory(),
      audioContextFactory: new FakeAudioContextHarness().factory,
    });
    const canvas = new FakeCanvasElement();
    controller.attachCanvas(canvas);
    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
    await controller.unlockAudioOnGesture();
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    await flushMicrotasks();
    // タイムシフト移行（音声フレームは一切投げない → LOCAL_AUDIO は有効化されない）
    controller.dispatchStreamingEvent({
      type: "SESSION_ACTIVATED",
      streamEpoch: 2,
      resumeCatchup: { targetBufferMs: 10_000, resumePtsUs: 0 },
    });
    expect(controller.getStreamingState().kind).toBe("CATCHUP");
    controller.handleMediaFrame(makeVideoFrame(2, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    await flushMicrotasks();
    // 自己エコー: サーバーはプライマリ自身の凍結 lastRenderedPts を PONG で返してくる
    controller.updatePrimarySyncRef({
      primaryRenderedPts: 0,
      primaryFeedbackAgeMs: 0,
      primaryTargetBufferMs: 10_000,
      primaryMode: "CATCHUP",
    });
    controller.handleMediaFrame(makeVideoFrame(2, 0, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC));
    await flushMicrotasks();
    const frame = new TrackedVideoFrame(15_500_000);
    videoFactory.getLatestInstance()?.emitOutput(frame);
    await flushMicrotasks();
    clock.advanceBy(10);
    // 修正後: PRIMARY_REF 非取り込み → source NONE → AC-19 フォールバック（anchor 未確立 → RENDER_NOW）
    expect(canvas.drawnTimestamps).toEqual([15_500_000]);
    expect(frame.closed).toBe(true);
    expect(controller.getStatsSnapshot().avDriftMs).toBe(0);
    controller.dispose();
  });

  it("AC-35: セカンダリからプライマリへの昇格で保持中 PRIMARY_REF を即時破棄し、その後の自己エコーも取り込まない", async () => {
    const clock = new FakeClock(10_000);
    const videoFactory = new FakeVideoDecoderFactory();
    videoFactory.autoOutput = false;
    const controller = new PlaybackController({
      transport: new FakeWsTransport(),
      onRequestStreamReset: () => {},
      clock,
      videoDecoderFactory: videoFactory,
      audioDecoderFactory: new FakeAudioDecoderFactory(),
      audioContextFactory: new FakeAudioContextHarness().factory,
      initialPrimaryAuthority: false,
    });
    const canvas = new FakeCanvasElement();
    controller.attachCanvas(canvas);
    controller.setAudioEnabled(false);
    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    await flushMicrotasks();
    // セカンダリ期間: PRIMARY_REF 追従は有効（frame 0 − 基準 7.25s → DROP_LATE・非回帰）
    controller.updatePrimarySyncRef({
      primaryRenderedPts: 7_250_000,
      primaryFeedbackAgeMs: 0,
      primaryTargetBufferMs: 10_000,
      primaryMode: "LIVE",
    });
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC));
    await flushMicrotasks();
    videoFactory.getLatestInstance()?.emitOutput(new TrackedVideoFrame(0));
    await flushMicrotasks();
    clock.advanceBy(10);
    expect(controller.getStatsSnapshot().avDriftMs).toBe(-7_250);

    // 昇格: 残留参照が消え、次フレームは AC-19 フォールバック（drift 0・即描画）で評価される
    controller.setPrimaryAuthority(true);
    videoFactory.getLatestInstance()?.emitOutput(new TrackedVideoFrame(33_333));
    await flushMicrotasks();
    clock.advanceBy(10);
    expect(controller.getStatsSnapshot().avDriftMs).toBe(0);
    expect(canvas.drawnTimestamps).toEqual([33_333]);

    // プライマリ期間中の自己エコーも取り込まない（修正前なら ref=0 が再取り込まれ汚染する）
    controller.updatePrimarySyncRef({
      primaryRenderedPts: 0,
      primaryFeedbackAgeMs: 0,
      primaryTargetBufferMs: 10_000,
      primaryMode: "LIVE",
    });
    videoFactory.getLatestInstance()?.emitOutput(new TrackedVideoFrame(66_666));
    await flushMicrotasks();
    clock.advanceBy(10);
    expect(controller.getStatsSnapshot().avDriftMs).toBe(0);
    controller.dispose();
  });
});

describe("仕様 04 AC-36 videoLeadHoldMs 保留解除時の音声自己再開", () => {
  it("AC-36: setVideoProgressPtsUs の前方更新は新規音声パケット到着を待たず退避キューを再スケジュールする", async () => {
    const clock = new FakeClock(10_000);
    const harness = new FakeAudioContextHarness();
    const player = new AudioPlayerPipeline({
      clock,
      audioContextFactory: harness.factory,
      decoderFactory: new FakeAudioDecoderFactory(),
    });
    await player.unlock();
    await player.configure(SAMPLE_OPUS_HEAD, 1);
    player.setVideoProgressPtsUs(0);
    const opusChunk = new Uint8Array([0xfc, 0xff, 0xfe]);
    // 10 秒分（20ms × 500）。videoProgress+8s を超える分は videoLeadHoldMs で保留される
    for (let i = 0; i < 500; i += 1) {
      player.decode(opusChunk, i * 20_000, 1);
    }
    expect(player.getPlaybackPtsUs()).not.toBeNull();
    const scheduledBefore = harness.scheduledSources.length;
    expect(scheduledBefore).toBeGreaterThan(0);
    // ctx を天井 +1.5s 超へ進め → AC-15 idle（クロック供給停止が前提条件）
    harness.currentTimeSec += 5;
    expect(player.getPlaybackPtsUs()).toBeNull();
    // 映像進行の前方更新 → 即時 drain（修正後）/ 無風（修正前）
    player.setVideoProgressPtsUs(15_500_000);
    expect(harness.scheduledSources.length).toBeGreaterThan(scheduledBefore);
    expect(player.getPlaybackPtsUs()).not.toBeNull();
    player.dispose();
  });
});

describe("仕様 04 AC-37 AudioContext 非稼働時の即時アイドル化", () => {
  it("AC-37: state !== running で getPlaybackPtsUs は即 null を返し、running 復帰で供給を再開する", async () => {
    const clock = new FakeClock(10_000);
    const harness = new FakeAudioContextHarness();
    const player = new AudioPlayerPipeline({
      clock,
      audioContextFactory: harness.factory,
      decoderFactory: new FakeAudioDecoderFactory(),
    });
    await player.unlock();
    expect(harness.state).toBe("running");
    await player.configure(SAMPLE_OPUS_HEAD, 1);
    player.setVideoProgressPtsUs(0);
    const opusChunk = new Uint8Array([0xfc, 0xff, 0xfe]);
    for (let i = 0; i < 50; i += 1) {
      player.decode(opusChunk, i * 20_000, 1);
    }
    expect(player.getPlaybackPtsUs()).not.toBeNull();
    harness.state = "suspended";
    // 修正後: 凍結 currentTime の PTS を返さず即 idle（修正前: 凍結 PTS 供給が残り永久 WAIT の温床）
    expect(player.getPlaybackPtsUs()).toBeNull();
    harness.state = "running";
    expect(player.getPlaybackPtsUs()).not.toBeNull();
    player.dispose();
  });
});

describe("仕様 08 AC-10 av_drift のクロック種別・音声状態付帯診断と context_state 遷移記録", () => {
  it("AC-10: av_drift の data に masterSource と audioContextState が含まれる", async () => {
    const clock = new FakeClock(10_000);
    const audioHarness = new FakeAudioContextHarness();
    const syncEvents: Array<{ event: string; data: Record<string, unknown> | undefined }> = [];
    const controller = new PlaybackController({
      transport: new FakeWsTransport(),
      onRequestStreamReset: () => {},
      clock,
      videoDecoderFactory: new FakeVideoDecoderFactory(),
      audioDecoderFactory: new FakeAudioDecoderFactory(),
      audioContextFactory: audioHarness.factory,
      observer: {
        onFrameRendered: () => {},
        onDroppedFrames: () => {},
        onDecoderError: () => {},
        emitTelemetry: () => {},
        recordThrottledSync: (event, data) => syncEvents.push({ event, data }),
      },
    });
    controller.attachCanvas(new FakeCanvasElement());
    controller.dispatchStreamingEvent({ type: "SESSION_ACTIVATED", streamEpoch: 1 });
    await controller.unlockAudioOnGesture();
    controller.handleMediaFrame(makeVideoFrame(1, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS));
    controller.handleMediaFrame(makeAudioFrame(1, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD));
    await flushMicrotasks();
    for (let i = 0; i < 9; i += 1) {
      controller.handleMediaFrame(makeAudioFrame(1, i * 20_000));
    }
    audioHarness.currentTimeSec = AUDIO_PLAYER_CONSTANTS.scheduleLookaheadMs / 1_000;
    controller.handleMediaFrame(
      makeVideoFrame(1, 6_500_000, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC),
    );
    await flushMicrotasks();
    clock.advanceBy(10);
    const avDriftEvents = syncEvents.filter((e) => e.event === "av_drift");
    expect(avDriftEvents.length).toBeGreaterThan(0);
    const data = avDriftEvents[avDriftEvents.length - 1]?.data ?? {};
    expect(data.masterSource).toBe("LOCAL_AUDIO");
    expect(data.audioContextState).toBe("running");
    controller.dispose();
  });

  it("AC-10: AudioContext 状態変化で audio/context_state（from/to）を記録し、同値再通知は黙り dispose 後は発火しない", async () => {
    const clock = new FakeClock(10_000);
    const harness = new FakeAudioContextHarness();
    let lastCtx: AudioContextLike | undefined;
    const factory: AudioContextFactory = (options) => {
      const ctx = harness.factory(options);
      lastCtx = ctx;
      return ctx;
    };
    const telemetryEvents: Array<{
      category: string;
      event: string;
      data?: Record<string, unknown>;
    }> = [];
    const player = new AudioPlayerPipeline({
      clock,
      audioContextFactory: factory,
      decoderFactory: new FakeAudioDecoderFactory(),
      observer: {
        emitTelemetry: (category, event, data) => telemetryEvents.push({ category, event, data }),
      },
    });
    await player.unlock();
    const contextEvents = () => telemetryEvents.filter((e) => e.event === "context_state");
    // unlock の resume 遷移（suspended→running）も記録される（ブラウザの onstatechange 意味論）。
    expect(contextEvents()).toHaveLength(1);
    expect(contextEvents()[0]?.data).toEqual({ from: "suspended", to: "running" });
    harness.state = "suspended";
    lastCtx?.onstatechange?.();
    expect(contextEvents()).toHaveLength(2);
    expect(contextEvents()[1]?.data).toEqual({ from: "running", to: "suspended" });
    // 同値再通知 → 無発火
    lastCtx?.onstatechange?.();
    expect(contextEvents()).toHaveLength(2);
    harness.state = "running";
    lastCtx?.onstatechange?.();
    expect(contextEvents()).toHaveLength(3);
    expect(contextEvents()[2]?.data).toEqual({ from: "suspended", to: "running" });
    player.dispose();
    harness.state = "suspended";
    // dispose 済み → 購読解除により非発火
    lastCtx?.onstatechange?.();
    expect(contextEvents()).toHaveLength(3);
  });
});

describe("Spec 04 AC-41 AUTH_OK によるサーバー再起動跨ぎの streamEpoch リベースライン", () => {
  it("AC-41: 再起動前セッションで streamEpoch > K まで再生済みでも、未リロードタブで AUTH_OK(streamEpoch=K) を受けると基準を K へ再設定して映像・音声を再開し K-1 は破棄する", async () => {
    const clock = new FakeClock(30_000);
    const rest = new FakeRestClient();
    rest.statusResult = {
      ok: true,
      status: 200,
      data: {
        isSetupCompleted: true,
        hasActiveSession: false,
        powerState: "ACTIVE",
        consecutiveFailures: 0,
        isLocked: false,
        remainingAttempts: 10,
        locale: "ja-JP",
      },
    };
    const transport = new HarnessWsTransport();
    const videoFactory = new FakeVideoDecoderFactory();
    const audioFactory = new FakeAudioDecoderFactory();
    const audioHarness = new FakeAudioContextHarness();
    const sessionStorage = new BrowserTabSessionStorage(new FakeMemoryStorage());

    const playback = new PlaybackController({
      transport,
      onRequestStreamReset: () => {},
      clock,
      videoDecoderFactory: videoFactory,
      audioDecoderFactory: audioFactory,
      audioContextFactory: audioHarness.factory,
    });
    const canvas = new FakeCanvasElement();
    playback.attachCanvas(canvas);
    await playback.unlockAudioOnGesture();

    const store = new AppStore({
      rest,
      transport,
      playback,
      sessionStorage,
      clock,
      wsUrl: "wss://example.test/ws",
    });

    await store.bootstrap();
    await store.loginPrimaryPin("1234");
    transport.triggerOpen();
    transport.triggerControl({
      type: "AUTH_OK",
      role: "PRIMARY",
      token: "tok-before-restart",
      streamEpoch: 5,
      settings: rest.settingsData,
      powerState: "ACTIVE",
    });

    transport.handlers?.onBinaryMessage(
      encodeMediaFrame(makeVideoFrame(5, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS)),
    );
    transport.handlers?.onBinaryMessage(
      encodeMediaFrame(makeAudioFrame(5, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD)),
    );
    await flushMicrotasks();
    transport.handlers?.onBinaryMessage(
      encodeMediaFrame(makeVideoFrame(5, 100_000, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC)),
    );
    transport.handlers?.onBinaryMessage(encodeMediaFrame(makeAudioFrame(5, 100_000)));
    await flushMicrotasks();
    expect(canvas.drawnTimestamps).toEqual([100_000]);
    expect(audioFactory.createdAudioData).toHaveLength(1);

    // サーバー再起動を模擬: WS切断 -> 再接続で INVALID_TOKEN -> 未リロードのまま PIN 再認証 -> streamEpoch=2 の AUTH_OK
    transport.triggerClose(1006, "restart", false);
    transport.triggerOpen();
    transport.triggerControl({
      type: "AUTH_FAILED",
      reason: "INVALID_TOKEN",
      remainingAttempts: null,
    });
    expect(store.getState().route).toBe("PIN");

    await store.loginPrimaryPin("1234");
    transport.triggerOpen();
    transport.triggerControl({
      type: "AUTH_OK",
      role: "PRIMARY",
      token: "tok-after-restart",
      streamEpoch: 2,
      settings: rest.settingsData,
      powerState: "ACTIVE",
    });

    expect(playback.getStreamingState().streamEpoch).toBe(2);
    expect(playback.getStatsSnapshot().waitingForKeyframe).toBe(true);

    const prevVideoDecoders = videoFactory.instances.length;
    const prevAudioDecoders = audioFactory.instances.length;

    // 再起動後サーバーから届いた streamEpoch=2 の CONFIG と映像・音声を受理し描画・デコードする。
    transport.handlers?.onBinaryMessage(
      encodeMediaFrame(makeVideoFrame(2, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS)),
    );
    transport.handlers?.onBinaryMessage(
      encodeMediaFrame(makeAudioFrame(2, 0, AUDIO_FLAG.CONFIG, SAMPLE_OPUS_HEAD)),
    );
    await flushMicrotasks();
    expect(videoFactory.instances.length).toBeGreaterThan(prevVideoDecoders);
    expect(audioFactory.instances.length).toBeGreaterThan(prevAudioDecoders);

    transport.handlers?.onBinaryMessage(
      encodeMediaFrame(makeVideoFrame(2, 33_333, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC)),
    );
    transport.handlers?.onBinaryMessage(encodeMediaFrame(makeAudioFrame(2, 33_333)));
    await flushMicrotasks();
    expect(canvas.drawnTimestamps).toEqual([100_000, 33_333]);
    expect(audioFactory.createdAudioData).toHaveLength(2);

    // リベースライン後の同一セッション内では K-1 (=1) の遅延フレームを引き続き破棄する。
    transport.handlers?.onBinaryMessage(
      encodeMediaFrame(makeVideoFrame(1, 66_666, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC)),
    );
    transport.handlers?.onBinaryMessage(encodeMediaFrame(makeAudioFrame(1, 66_666)));
    clock.advanceBy(100);
    await flushMicrotasks();
    expect(canvas.drawnTimestamps).toEqual([100_000, 33_333]);
    expect(audioFactory.createdAudioData).toHaveLength(2);

    store.dispose();
    playback.dispose();
  });

  it("AC-41: AUTH_OK が STANDBY 遷移（SLEEP_PAUSED）で到達した場合も基準 epoch を再設定し、復帰後に新世代映像を描画できる", async () => {
    const clock = new FakeClock(40_000);
    const rest = new FakeRestClient();
    const transport = new HarnessWsTransport();
    const videoFactory = new FakeVideoDecoderFactory();
    const audioFactory = new FakeAudioDecoderFactory();
    const audioHarness = new FakeAudioContextHarness();
    const sessionStorage = new BrowserTabSessionStorage(new FakeMemoryStorage());

    const playback = new PlaybackController({
      transport,
      onRequestStreamReset: () => {},
      clock,
      videoDecoderFactory: videoFactory,
      audioDecoderFactory: audioFactory,
      audioContextFactory: audioHarness.factory,
    });
    const canvas = new FakeCanvasElement();
    playback.attachCanvas(canvas);
    await playback.unlockAudioOnGesture();

    const store = new AppStore({
      rest,
      transport,
      playback,
      sessionStorage,
      clock,
      wsUrl: "wss://example.test/ws",
    });

    await store.bootstrap();
    await store.loginPrimaryPin("1234");
    transport.triggerOpen();
    transport.triggerControl({
      type: "AUTH_OK",
      role: "PRIMARY",
      token: "tok-1",
      streamEpoch: 6,
      settings: rest.settingsData,
      powerState: "ACTIVE",
    });
    expect(playback.getStreamingState().streamEpoch).toBe(6);

    // 再起動後、SLEEP_PAUSED 状態で streamEpoch=1 の AUTH_OK を受信し、その後 streamEpoch=2 で復帰。
    await store.loginPrimaryPin("1234");
    transport.triggerOpen();
    transport.triggerControl({
      type: "AUTH_OK",
      role: "PRIMARY",
      token: "tok-2",
      streamEpoch: 1,
      settings: rest.settingsData,
      powerState: "SLEEP_PAUSED",
    });
    expect(playback.getStreamingState()).toMatchObject({ kind: "STANDBY", streamEpoch: 1 });

    transport.triggerControl({
      type: "BROWSER_STATUS",
      powerState: "ACTIVE",
      streamEpoch: 2,
    });
    expect(playback.getStreamingState()).toMatchObject({ kind: "LIVE", streamEpoch: 2 });

    transport.handlers?.onBinaryMessage(
      encodeMediaFrame(makeVideoFrame(2, 0, VIDEO_FLAG.CONFIG, SAMPLE_ANNEXB_SPS_PPS)),
    );
    await flushMicrotasks();
    transport.handlers?.onBinaryMessage(
      encodeMediaFrame(makeVideoFrame(2, 50_000, VIDEO_FLAG.KEYFRAME | VIDEO_FLAG.AVCC)),
    );
    await flushMicrotasks();
    expect(canvas.drawnTimestamps).toEqual([50_000]);

    store.dispose();
    playback.dispose();
  });
});
