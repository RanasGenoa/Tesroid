import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const clientSrcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

describe("Spec 04 §3 WebCodecs 投入時の不要コピー抑止", () => {
  it("Spec 04 §3: VideoDecoderPipeline と AudioDecoder は EncodedVideoChunk / EncodedAudioChunk へ payload を直接渡し、new Uint8Array(payload) による冗長コピーを行わない", () => {
    const videoSource = fs.readFileSync(
      path.join(clientSrcDir, "media/video-decoder-pipeline.ts"),
      "utf8",
    );
    const audioSource = fs.readFileSync(
      path.join(clientSrcDir, "media/audio-browser-ports.ts"),
      "utf8",
    );

    expect(videoSource).toContain("new EncodedVideoChunk(");
    expect(videoSource).toContain("data: payload");
    expect(videoSource).not.toContain("data: new Uint8Array(payload)");

    expect(audioSource).toContain("new EncodedAudioChunk(");
    expect(audioSource).toContain("data: payload");
    expect(audioSource).not.toContain("data: new Uint8Array(payload)");
  });
});
