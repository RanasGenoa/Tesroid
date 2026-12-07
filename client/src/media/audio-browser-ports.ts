// ブラウザ組み込み API への Port アダプタ既定実装（WebCodecs AudioDecoder / Web Audio）。
// ファサードは既定 Port 未注入時のフォールバックとしてのみ参照し、テストは Port fake で注入する。
import type {
  AudioBufferLike,
  AudioBufferSourceNodeLike,
  AudioContextFactory,
  AudioDecoderFactory,
  AudioGainNodeLike,
} from "./ports.js";

export function createBrowserAudioDecoderFactory(): AudioDecoderFactory {
  return {
    async isConfigSupported(config) {
      if (typeof AudioDecoder === "undefined") {
        return false;
      }
      try {
        const support = await AudioDecoder.isConfigSupported(config);
        return support.supported === true;
      } catch {
        return false;
      }
    },
    create(callbacks) {
      const decoder = new AudioDecoder({
        output: (data) => {
          callbacks.onOutput(data);
        },
        error: (err) => {
          callbacks.onError(err instanceof Error ? err : new Error(String(err)));
        },
      });
      return {
        get state() {
          return decoder.state;
        },
        get decodeQueueSize() {
          return decoder.decodeQueueSize;
        },
        configure(config) {
          decoder.configure(config);
        },
        decode(payload, timestampUs) {
          // Spec 04 §3: EncodedAudioChunk が内部コピーするため冗長な Uint8Array 複製を行わない。
          const chunk = new EncodedAudioChunk({
            type: "key",
            timestamp: timestampUs,
            data: payload,
          });
          decoder.decode(chunk);
        },
        close() {
          if (decoder.state !== "closed") {
            decoder.close();
          }
        },
      };
    },
  };
}

export const defaultBrowserAudioContextFactory: AudioContextFactory = (options) => {
  const ctx = new AudioContext({
    latencyHint: options.latencyHint,
    sampleRate: options.sampleRate,
  });
  const gainMap = new WeakMap<AudioGainNodeLike, GainNode>();
  const bufferMap = new WeakMap<AudioBufferLike, AudioBuffer>();

  return {
    get state() {
      return ctx.state;
    },
    get currentTime() {
      return ctx.currentTime;
    },
    get sampleRate() {
      return ctx.sampleRate;
    },
    destination: ctx.destination,
    // 状態変化通知を透過接続する（仕様 08 AC-10）。
    // ブラウザ側シグネチャは (this, ev) を含むため、Port へは 0 引数通知へ包んで接続する。
    get onstatechange(): (() => void) | null {
      const handler = ctx.onstatechange;
      return handler === null ? null : () => handler.call(ctx, new Event("statechange"));
    },
    set onstatechange(handler: (() => void) | null) {
      ctx.onstatechange = handler === null ? null : () => handler();
    },
    resume: () => ctx.resume(),
    close: () => ctx.close(),
    createGain: () => {
      const node = ctx.createGain();
      const wrapper: AudioGainNodeLike = {
        gain: node.gain,
        connect: (destination) => {
          if (destination === ctx.destination) {
            node.connect(ctx.destination);
          }
        },
        disconnect: () => node.disconnect(),
      };
      gainMap.set(wrapper, node);
      return wrapper;
    },
    createBuffer: (channels, length, sampleRate) => {
      const buf = ctx.createBuffer(channels, length, sampleRate);
      bufferMap.set(buf, buf);
      return buf;
    },
    createBufferSource: () => {
      const src = ctx.createBufferSource();
      let currentBuffer: AudioBufferLike | null = null;
      let onEndedCallback: (() => void) | null = null;
      const wrapper: AudioBufferSourceNodeLike = {
        get buffer() {
          return currentBuffer;
        },
        set buffer(value) {
          currentBuffer = value;
          src.buffer = value !== null ? (bufferMap.get(value) ?? null) : null;
        },
        playbackRate: src.playbackRate,
        connect: (destination) => {
          const realGain = gainMap.get(destination);
          if (realGain !== undefined) {
            src.connect(realGain);
          }
        },
        disconnect: () => src.disconnect(),
        start: (when) => src.start(when),
        stop: (when) => src.stop(when),
        get onended(): (() => void) | null {
          return onEndedCallback;
        },
        set onended(cb: (() => void) | null) {
          onEndedCallback = cb;
          src.onended = cb ? () => cb() : null;
        },
      };
      return wrapper;
    },
  };
};
