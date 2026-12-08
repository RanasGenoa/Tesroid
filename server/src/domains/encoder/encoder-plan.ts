import {
  type AlignedDimensions,
  alignEncodeDimensions,
  clampAlignedDimensions,
  resolveClientProfile,
  type StreamSettings,
  snapFpsToAllowed,
} from "@tesroid/shared";
import type { EncodePlan } from "./encoder-kernel.js";

// Spec: docs/specs/05-encoder-gpu.md#2.4
// 寸法・FPS スナップ計画は純粋関数とし、フォールバック梯子由来の上書き値は引数で受ける（スライス間状態参照を作らない）。
export function computeEncodePlan(
  layout: AlignedDimensions,
  stream: StreamSettings,
  vaapiOverrides: { readonly lowPower: boolean; readonly gpuColorConvert: boolean },
): EncodePlan {
  const profile = resolveClientProfile(stream.clientProfile);
  const snappedFps = snapFpsToAllowed(stream.fps, profile.allowedFps);
  const capture = clampAlignedDimensions(layout, stream.maxSize);
  const encode = alignEncodeDimensions(capture, profile.scale);
  const effectiveSettings: StreamSettings = {
    ...stream,
    fps: snappedFps,
    vaapi: {
      ...stream.vaapi,
      lowPower: vaapiOverrides.lowPower,
      gpuColorConvert: vaapiOverrides.gpuColorConvert,
    },
  };
  return { capture, encode, effectiveSettings };
}
