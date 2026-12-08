// 音声再生パイプラインの純粋ヘルパ（PCM 抽出・デクリックフェード・安全クローズ）。
// 状態を持たず、入力値のみの決定論的変換とする。

import { AUDIO_PLAYER_CONSTANTS } from "./audio-player-constants.js";
import type { AudioDataLike, AudioDecoderAdapter } from "./ports.js";

export function safeCloseAudioData(data: AudioDataLike): void {
  try {
    data.close();
  } catch {
    // Ignore close errors on already-closed AudioData.
  }
}

export function safeCloseAudioDecoder(decoder: AudioDecoderAdapter | null): void {
  if (decoder === null) {
    return;
  }
  try {
    if (decoder.state !== "closed") {
      decoder.close();
    }
  } catch {
    // Ignore close errors during reset/dispose.
  }
}

export function extractStereoPcm(
  data: AudioDataLike,
): { readonly left: Float32Array<ArrayBuffer>; readonly right: Float32Array<ArrayBuffer> } | null {
  const frames = data.numberOfFrames;
  const channels = data.numberOfChannels;
  if (frames <= 0 || channels <= 0) {
    return null;
  }

  const left = new Float32Array(frames);
  const right = new Float32Array(frames);

  if (data.format === "f32") {
    const interleaved = new Float32Array(frames * channels);
    data.copyTo(interleaved, { planeIndex: 0, format: "f32" });
    if (channels === 1) {
      left.set(interleaved);
      right.set(interleaved);
      return { left, right };
    }
    for (let i = 0; i < frames; i += 1) {
      left[i] = interleaved[i * channels] ?? 0;
      right[i] = interleaved[i * channels + 1] ?? 0;
    }
    return { left, right };
  }

  // Planar f32 (default Opus decode output on WebCodecs) and compatible planar conversions.
  data.copyTo(left, { planeIndex: 0, format: "f32-planar" });
  if (channels >= 2) {
    data.copyTo(right, { planeIndex: 1, format: "f32-planar" });
  } else {
    right.set(left);
  }
  return { left, right };
}

export function applyDeclickFadeIn(
  left: Float32Array<ArrayBuffer>,
  right: Float32Array<ArrayBuffer>,
  sampleRate: number,
): void {
  const fadeSamples = Math.min(
    left.length,
    Math.max(1, Math.round((sampleRate * AUDIO_PLAYER_CONSTANTS.declickFadeMs) / 1_000)),
  );
  for (let i = 0; i < fadeSamples; i += 1) {
    const scale = i / fadeSamples;
    left[i] = (left[i] ?? 0) * scale;
    right[i] = (right[i] ?? 0) * scale;
  }
}
