import {
  type AlignedDimensions,
  clampVideoBitrate,
  type EncoderBackend,
  STREAM_BOUNDS,
  type StreamSettings,
} from "@tesroid/shared";

export interface VideoEncodeArgsInput {
  readonly backend: EncoderBackend;
  readonly display: string;
  readonly captureDimensions: AlignedDimensions;
  readonly encodeDimensions: AlignedDimensions;
  readonly settings: StreamSettings;
  readonly vaapiDevice: string | null;
}

export interface AudioEncodeArgsInput {
  readonly audioBitrateBps: number;
  readonly pulseSocketPath: string;
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

// Spec: docs/specs/05-encoder-gpu.md#2.1
export function buildVideoFfmpegArgs(input: VideoEncodeArgsInput): readonly string[] {
  const fps = clampInt(
    input.settings.fps,
    STREAM_BOUNDS.fps.min,
    STREAM_BOUNDS.fps.max,
    STREAM_BOUNDS.fps.default,
  );
  const gop = Math.max(1, Math.round(fps * 2.0));
  const bitrate = clampVideoBitrate(input.settings.videoBitrate);
  const maxrate = Math.round(bitrate * 1.3);
  const bufsize = Math.round(bitrate * 0.6);

  const capW = Math.max(2, Math.round(input.captureDimensions.width));
  const capH = Math.max(2, Math.round(input.captureDimensions.height));
  const encW = Math.max(2, Math.round(input.encodeDimensions.width));
  const encH = Math.max(2, Math.round(input.encodeDimensions.height));
  const needsScale = encW !== capW || encH !== capH;

  const args: string[] = ["-hide_banner", "-loglevel", "warning", "-thread_queue_size", "64"];

  if (input.backend === "vaapi") {
    const device = input.vaapiDevice?.trim() || "/dev/dri/renderD128";
    args.push("-vaapi_device", device);
  }

  args.push(
    "-f",
    "x11grab",
    "-draw_mouse",
    "0",
    "-framerate",
    String(fps),
    "-video_size",
    `${capW}x${capH}`,
    "-i",
    input.display,
  );

  if (input.backend === "vaapi") {
    const compressionLevel = clampInt(
      input.settings.vaapi.compressionLevel,
      STREAM_BOUNDS.vaapiCompressionLevel.min,
      STREAM_BOUNDS.vaapiCompressionLevel.max,
      STREAM_BOUNDS.vaapiCompressionLevel.default,
    );
    const vf = input.settings.vaapi.gpuColorConvert
      ? needsScale
        ? `hwupload,scale_vaapi=w=${encW}:h=${encH}:format=nv12`
        : "hwupload,scale_vaapi=format=nv12"
      : needsScale
        ? `scale=${encW}:${encH},format=nv12,hwupload`
        : "format=nv12,hwupload";
    args.push("-vf", vf, "-c:v", "h264_vaapi", "-compression_level", String(compressionLevel));
    if (input.settings.vaapi.lowPower) {
      args.push("-low_power", "1");
    }
  } else if (input.backend === "nvenc") {
    if (needsScale) {
      args.push("-vf", `scale=${encW}:${encH},format=yuv420p`);
    } else {
      args.push("-pix_fmt", "yuv420p");
    }
    // FFmpeg 6.1 の h264_nvenc は -repeat-headers 未定義であり、Annex-B 出力では各 IDR 前に SPS/PPS を自動出力する。
    args.push("-c:v", "h264_nvenc", "-preset", "p1", "-tune", "ull", "-zerolatency", "1");
  } else {
    if (needsScale) {
      args.push("-vf", `scale=${encW}:${encH}`);
    }
    args.push(
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-preset",
      input.settings.x264Preset,
      "-tune",
      "zerolatency",
      "-x264-params",
      "repeat-headers=1:annexb=1",
    );
  }

  args.push(
    "-bf",
    "0",
    "-g",
    String(gop),
    "-b:v",
    String(bitrate),
    "-maxrate",
    String(maxrate),
    "-bufsize",
    String(bufsize),
    // Annex-B チャンク境目で AU を遅延なく確定させるため、全バックエンドで AUD NAL を強制挿入する。
    "-bsf:v",
    "h264_metadata=aud=insert",
    // raw h264 muxer の avio バッファ滞留（既定 ~32KB）を排除し、フレーム単位の送出遅延を防止する。
    "-flush_packets",
    "1",
    "-f",
    "h264",
    "pipe:1",
  );

  return args;
}

// Spec: docs/specs/05-encoder-gpu.md#2.1
export function buildAudioFfmpegArgs(input: AudioEncodeArgsInput): readonly string[] {
  const bitrate = clampInt(
    input.audioBitrateBps,
    STREAM_BOUNDS.audioBitrate.min,
    STREAM_BOUNDS.audioBitrate.max,
    STREAM_BOUNDS.audioBitrate.default,
  );
  return [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-fflags",
    "nobuffer",
    // Pulse キャプチャ側のバッファ遅延を 40ms 断片×2 に上限固定し、A/V 同期の起点揺らぎを防ぐ。
    "-fragment_size",
    "1920",
    "-frame_size",
    "1920",
    "-f",
    "pulse",
    "-i",
    "default",
    "-ac",
    "2",
    "-ar",
    "48000",
    "-c:a",
    "libopus",
    "-b:a",
    String(bitrate),
    "-vbr",
    "on",
    "-application",
    "lowdelay",
    "-frame_duration",
    "20",
    "-flush_packets",
    "1",
    // Ogg muxer 既定 page_duration=1s は初包ラッチ時点の最大 1s 滞留を全 PTS に定数オフセットとして
    // 焼き込む（実測 content skew 支配因）。20ms ごとにページを確定し出口滞留を根絶する。
    "-page_duration",
    "20000",
    "-f",
    "ogg",
    "pipe:1",
  ];
}

// Spec: docs/specs/05-encoder-gpu.md#3
export function buildEncoderProcessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  vaapiDriver: string | null,
  pulseSocketPath: string,
): Readonly<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }

  delete env.TUNNEL_TOKEN;
  delete env.WEBRTC_RELAY_TOKEN;
  delete env.WEBRTC_TURN_API_TOKEN;
  delete env.WEBRTC_ICE_SERVERS;

  const trimmedSocket = pulseSocketPath.trim();
  if (trimmedSocket.length > 0) {
    env.PULSE_SERVER = trimmedSocket.startsWith("unix:") ? trimmedSocket : `unix:${trimmedSocket}`;
  }
  // libpulse クライアント（FFmpeg 音声サブプロセスのみ）の要求遅延を 20ms に固定し、キャプチャ経路の遅延揺らぎを抑制する。
  env.PULSE_LATENCY_MSEC = "20";

  const normalizedDriver = vaapiDriver?.trim() || null;
  if (normalizedDriver !== null) {
    env.LIBVA_DRIVER_NAME = normalizedDriver;
    if (normalizedDriver === "d3d12") {
      env.GALLIUM_DRIVER = "d3d12";
    } else if (env.GALLIUM_DRIVER?.trim().toLowerCase() === "d3d12") {
      delete env.GALLIUM_DRIVER;
    }
  } else {
    // Preserve host-specified LIBVA_DRIVER_NAME if set, without injecting an unrequested default.
    if (env.GALLIUM_DRIVER?.trim().toLowerCase() === "d3d12") {
      delete env.GALLIUM_DRIVER;
    }
  }

  return env;
}
