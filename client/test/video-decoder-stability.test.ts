import { describe, expect, it } from "vitest";
import type {
  VideoDecoderAdapter,
  VideoDecoderFactory,
  VideoFrameLike,
} from "../src/media/ports.js";
import { VideoDecoderPipeline } from "../src/media/video-decoder-pipeline.js";

// Valid minimal AVCC config (Annex-B SPS + PPS)
const MINIMAL_ANNEXB_CONFIG = new Uint8Array([
  0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1e, 0x8d, 0x68, 0x05, 0x00, 0x5b, 0xa1, 0x00, 0x00,
  0x00, 0x01, 0x68, 0xce, 0x3c, 0x80,
]);

function makeFakeFrame(timestamp: number): VideoFrameLike {
  return {
    timestamp,
    displayWidth: 640,
    displayHeight: 360,
    codedWidth: 640,
    codedHeight: 360,
    close: () => {},
  };
}

describe("Spec 04 §3 VideoDecoderPipeline 安定性: pendingKeyFlags の上限防御", () => {
  it("onOutput が届かないフレームが 256 件を超えても最古エントリを掃除し、直近キーフレーム判定を維持する", async () => {
    const holder: { emitOutput: ((frame: VideoFrameLike) => void) | null } = { emitOutput: null };
    const factory: VideoDecoderFactory = {
      isConfigSupported: async () => true,
      create: (callbacks) => {
        holder.emitOutput = callbacks.onOutput;
        const adapter: VideoDecoderAdapter = {
          state: "configured",
          decodeQueueSize: 0,
          configure: () => {},
          decode: () => {},
          close: () => {},
        };
        return adapter;
      },
    };

    const observed: Array<{ ptsUs: number; isKeyframe: boolean }> = [];
    const pipeline = new VideoDecoderPipeline(
      {
        onFrame: (frame, _epoch, isKeyframe) => {
          observed.push({ ptsUs: frame.timestamp, isKeyframe });
          frame.close();
        },
        onDecoderError: () => {},
        onNeedsReset: () => {},
      },
      { decoderFactory: factory },
    );

    const configured = await pipeline.configure(MINIMAL_ANNEXB_CONFIG, 1);
    expect(configured).toBe(true);

    // 300 フレーム投入（onOutput 未発火）。先頭 0 はキーフレームだが 256 件上限で掃除される。
    const dummyPayload = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x41]);
    pipeline.decode(dummyPayload, 0, true, 1);
    for (let i = 1; i < 299; i += 1) {
      pipeline.decode(dummyPayload, i * 33_333, false, 1);
    }
    const recentKeyPts = 299 * 33_333;
    pipeline.decode(dummyPayload, recentKeyPts, true, 1);

    // 掃除済みの最古 PTS=0 は false 扱い、直近キーフレーム PTS は true を維持する。
    holder.emitOutput?.(makeFakeFrame(0));
    holder.emitOutput?.(makeFakeFrame(recentKeyPts));

    expect(observed).toEqual([
      { ptsUs: 0, isKeyframe: false },
      { ptsUs: recentKeyPts, isKeyframe: true },
    ]);

    pipeline.dispose();
  });
});
