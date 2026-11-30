// 音声再生分割回帰ガード: 先読み上限・epoch 切替時の hold クリア・Opus CONFIG の再生スケジュール解除の実測点。
// (1) maxScheduleLookaheadMs の先読み上限が chunk 毎に効くこと
// (2) epoch 切替で hold が完全クリアされ再発動できること
// (3) Opus CONFIG が AudioContext を生成し、epoch 前進で旧 epoch の再生スケジュールをクリアすること

import { STREAM_EPOCH_INITIAL } from "@tesroid/shared";
import { describe, expect, it } from "vitest";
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
} from "../src/media/index.js";
import type { ClientClock, ClientTimerHandle } from "../src/transport/ports.js";

const EPOCH_0 = STREAM_EPOCH_INITIAL;
const EPOCH_1 = STREAM_EPOCH_INITIAL + 1;

const SAMPLE_RATE = AUDIO_PLAYER_CONSTANTS.sampleRate;
const CHUNK_FRAMES = 960; // 20 ms @ 48 kHz
const CHUNK_US = 20_000;

class FakeClock implements ClientClock {
  private currentMs = 10_000;
  private readonly entries = new Set<{ cancelled: boolean; callback: () => void }>();

  nowMs(): number {
    return this.currentMs;
  }

  setTimeout(callback: () => void, _delayMs: number): ClientTimerHandle {
    // 自動発火はしない（テスト側で firePending() を明示するまで保留タイマーのまま）。
    // 本テストで生成されるタイマーは hold release timer のみ（scheduler が所有する唯一のタイマー）。
    const entry = { cancelled: false, callback };
    this.entries.add(entry);
    return entry as unknown as ClientTimerHandle;
  }

  clearTimeout(handle: ClientTimerHandle): void {
    const entry = handle as unknown as { cancelled: boolean; callback: () => void };
    entry.cancelled = true;
    this.entries.delete(entry);
  }

  firePending(): void {
    for (const entry of [...this.entries]) {
      if (!entry.cancelled) {
        entry.callback();
      }
    }
  }

  pendingTimerCount(): number {
    return [...this.entries].filter((entry) => !entry.cancelled).length;
  }
}

class FakeAudioData implements AudioDataLike {
  readonly format = "f32-planar" as const;
  readonly sampleRate = SAMPLE_RATE;
  readonly numberOfFrames = CHUNK_FRAMES;
  readonly numberOfChannels = 2;
  closed = false;

  constructor(readonly timestamp: number) {}

  copyTo(destination: AllowSharedBufferSource): void {
    if (destination instanceof Float32Array) {
      destination.fill(0);
    }
  }

  close(): void {
    this.closed = true;
  }
}

class FakeDecoderFactory implements AudioDecoderFactory {
  readonly emitted: FakeAudioData[] = [];

  async isConfigSupported(_config: AudioDecoderConfigSpec): Promise<boolean> {
    return true;
  }

  create(callbacks: {
    readonly onOutput: (data: AudioDataLike) => void;
    readonly onError: (error: Error) => void;
  }): AudioDecoderAdapter {
    let state: "unconfigured" | "configured" | "closed" = "unconfigured";
    return {
      get state() {
        return state;
      },
      get decodeQueueSize() {
        return 0;
      },
      configure: () => {
        state = "configured";
      },
      decode: (_payload, timestampUs) => {
        const data = new FakeAudioData(timestampUs);
        this.emitted.push(data);
        callbacks.onOutput(data);
      },
      close: () => {
        state = "closed";
      },
    };
  }
}

class FakeAudioContextHarness {
  readonly createdOptions: Array<{ sampleRate: number }> = [];
  readonly scheduledSources: Array<{
    readonly source: AudioBufferSourceNodeLike;
    isStopped: () => boolean;
  }> = [];
  state: AudioContextLike["state"] = "suspended";

  readonly factory: AudioContextFactory = (options) => {
    this.createdOptions.push({ sampleRate: options.sampleRate });
    const harness = this;
    const destination = {};
    const gainNode: AudioGainNodeLike = {
      gain: { value: 1 },
      connect: () => {},
      disconnect: () => {},
    };
    const ctx: AudioContextLike = {
      get state() {
        return harness.state;
      },
      get currentTime() {
        return 0;
      },
      sampleRate: options.sampleRate,
      destination,
      resume: async () => {
        harness.state = "running";
      },
      close: async () => {
        harness.state = "closed";
      },
      createGain: () => gainNode,
      createBuffer: (channels, length, sampleRate) => {
        const buffer: AudioBufferLike = {
          duration: length / sampleRate,
          length,
          sampleRate,
          numberOfChannels: channels,
          copyToChannel: () => {},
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
          start: () => {
            harness.scheduledSources.push({ source, isStopped: () => stopped });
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

describe("Phase 5A 音声再生分割回帰ガード (audio-player split)", () => {
  const buildPipeline = () => {
    const clock = new FakeClock();
    const audioHarness = new FakeAudioContextHarness();
    const decoderFactory = new FakeDecoderFactory();
    const player = new AudioPlayerPipeline({
      clock,
      decoderFactory,
      audioContextFactory: audioHarness.factory,
    });
    return { clock, audioHarness, decoderFactory, player };
  };

  it("Opus CONFIG は unlock 前でも AudioContext を生成し、先読み上限は chunk 毎に働く", async () => {
    const { audioHarness, player } = buildPipeline();

    await expect(player.configure(new Uint8Array([0x4f]), EPOCH_0)).resolves.toBe(true);
    // configure() 内で ensureAudioContext が呼ばれる（unlock 経由に限定しない）。
    expect(audioHarness.createdOptions.length).toBe(1);

    await player.unlock();
    for (let i = 0; i < 60; i += 1) {
      player.decode(new Uint8Array([0x01]), i * CHUNK_US, EPOCH_0);
    }

    expect(audioHarness.scheduledSources.length).toBeGreaterThan(0);
    // maxScheduleLookaheadMs=500 ms + scheduleLookaheadMs=25 ms を超える chunk は一括スケジュールしない。
    const capChunks =
      Math.ceil(
        (AUDIO_PLAYER_CONSTANTS.maxScheduleLookaheadMs +
          AUDIO_PLAYER_CONSTANTS.scheduleLookaheadMs) /
          20,
      ) + 1;
    expect(audioHarness.scheduledSources.length).toBeLessThanOrEqual(capChunks);
  });

  it("epoch 切替で hold は完全クリアされ、再発動でタイマーが再武装される", async () => {
    const { clock, player } = buildPipeline();
    await player.configure(new Uint8Array([0x4f]), EPOCH_0);
    await player.unlock();

    player.setHoldForVideoBuffering(true);
    expect(clock.pendingTimerCount()).toBe(1);

    player.resetForNewEpoch(EPOCH_1);
    expect(clock.pendingTimerCount()).toBe(0);

    // hold 残留なら armHold は無視され再武装されない（回帰ガード）。
    player.setHoldForVideoBuffering(true);
    expect(clock.pendingTimerCount()).toBe(1);
  });

  it("epoch 前進の Opus CONFIG は旧 epoch の再生スケジュールを停止し、新 epoch で再開できる", async () => {
    const { audioHarness, player } = buildPipeline();
    await player.configure(new Uint8Array([0x4f]), EPOCH_0);
    await player.unlock();
    for (let i = 0; i < 12; i += 1) {
      player.decode(new Uint8Array([0x01]), i * CHUNK_US, EPOCH_0);
    }
    const scheduledBefore = audioHarness.scheduledSources.length;
    expect(scheduledBefore).toBeGreaterThan(0);

    await expect(player.configure(new Uint8Array([0x4f]), EPOCH_1)).resolves.toBe(true);
    for (const entry of audioHarness.scheduledSources.slice(0, scheduledBefore)) {
      expect(entry.isStopped()).toBe(true);
    }

    // unlock を挟まずに新 epoch の chunk が再開スケジュールされる（configure 側の AudioContext 生存確認）。
    for (let i = 0; i < 12; i += 1) {
      player.decode(new Uint8Array([0x01]), i * CHUNK_US, EPOCH_1);
    }
    expect(audioHarness.scheduledSources.length).toBeGreaterThan(scheduledBefore);
  });
});
