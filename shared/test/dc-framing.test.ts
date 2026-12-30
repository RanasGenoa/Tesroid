import { describe, expect, it } from "vitest";
import { WS_CLOSE_CODE } from "../src/protocol/constants.js";
import {
  DataChannelReassembler,
  DC_DEFAULT_MAX_CHUNK_PAYLOAD,
  DC_FRAME_FLAG_DATA,
  DC_FRAME_MAGIC,
  DC_HEADER_BYTES,
  DC_MAX_INFLIGHT_MESSAGES,
  DC_MAX_MESSAGE_BYTES,
  decodeTransportCloseFrame,
  encodeDataChannelFrames,
  encodeTransportCloseFrame,
} from "../src/transport/dc-framing.js";

describe("仕様 03 AC-32 DataChannel 16 KiB チャンク分割・再構成と過大・破損入力の安全拒否", () => {
  it("fragments and reassembles payloads larger than 16 KiB including out-of-order and duplicate chunks", () => {
    const payload = new Uint8Array(64 * 1024 + 321);
    for (let i = 0; i < payload.byteLength; i += 1) {
      payload[i] = (i * 31) & 0xff;
    }

    const chunks = encodeDataChannelFrames(payload, 42);
    expect(chunks.length).toBe(5);
    for (const chunk of chunks) {
      expect(chunk.byteLength).toBeLessThanOrEqual(DC_HEADER_BYTES + DC_DEFAULT_MAX_CHUNK_PAYLOAD);
    }

    const reassembler = new DataChannelReassembler();
    // Deliver out-of-order plus a duplicate chunk.
    expect(reassembler.push(chunks[3] as Uint8Array)).toEqual({ kind: "incomplete" });
    expect(reassembler.push(chunks[1] as Uint8Array)).toEqual({ kind: "incomplete" });
    expect(reassembler.push(chunks[1] as Uint8Array)).toEqual({ kind: "incomplete" });
    expect(reassembler.push(chunks[4] as Uint8Array)).toEqual({ kind: "incomplete" });
    expect(reassembler.push(chunks[0] as Uint8Array)).toEqual({ kind: "incomplete" });

    const done = reassembler.push(chunks[2] as Uint8Array);
    expect(done.kind).toBe("data");
    if (done.kind !== "data") return;
    expect(done.payload).toEqual(payload);
    expect(reassembler.getInflightCount()).toBe(0);
  });

  it("rejects empty, oversized, bad-magic, unknown-flag, out-of-range, and conflicting chunks", () => {
    expect(() => encodeDataChannelFrames(new Uint8Array(0), 1)).toThrow(RangeError);
    expect(() => encodeDataChannelFrames(new Uint8Array(DC_MAX_MESSAGE_BYTES + 1), 1)).toThrow(
      RangeError,
    );

    const reassembler = new DataChannelReassembler();
    expect(reassembler.push(new Uint8Array(3)).kind).toBe("invalid");

    const badMagic = new Uint8Array(DC_HEADER_BYTES + 4);
    badMagic[0] = 0xaa;
    expect(reassembler.push(badMagic).kind).toBe("invalid");

    const unknownFlag = new Uint8Array(DC_HEADER_BYTES + 4);
    unknownFlag[0] = DC_FRAME_MAGIC;
    unknownFlag[1] = 0x99;
    expect(reassembler.push(unknownFlag).kind).toBe("invalid");

    const badIndex = new Uint8Array(DC_HEADER_BYTES + 4);
    const badView = new DataView(badIndex.buffer);
    badView.setUint8(0, DC_FRAME_MAGIC);
    badView.setUint8(1, DC_FRAME_FLAG_DATA);
    badView.setUint16(2, 7, false);
    badView.setUint16(4, 2, false);
    badView.setUint16(6, 2, false);
    expect(reassembler.push(badIndex).kind).toBe("invalid");

    const partA = encodeDataChannelFrames(new Uint8Array(20_000), 99);
    expect(reassembler.push(partA[0] as Uint8Array)).toEqual({ kind: "incomplete" });

    const conflicting = encodeDataChannelFrames(new Uint8Array(40_000), 99);
    const conflictRes = reassembler.push(conflicting[0] as Uint8Array);
    expect(conflictRes).toEqual({ kind: "invalid", reason: "CONFLICTING_TOTAL_CHUNKS" });
  });

  it("evicts oldest incomplete entry when concurrent inflight messages exceed limit", () => {
    const reassembler = new DataChannelReassembler();
    for (let id = 1; id <= DC_MAX_INFLIGHT_MESSAGES + 1; id += 1) {
      const chunks = encodeDataChannelFrames(new Uint8Array(20_000), id);
      expect(reassembler.push(chunks[0] as Uint8Array)).toEqual({ kind: "incomplete" });
    }
    expect(reassembler.getInflightCount()).toBe(DC_MAX_INFLIGHT_MESSAGES);

    // Message 1 was evicted, so completing it now restarts a fresh incomplete entry.
    const msg1Chunks = encodeDataChannelFrames(new Uint8Array(20_000), 1);
    expect(reassembler.push(msg1Chunks[1] as Uint8Array)).toEqual({ kind: "incomplete" });
  });

  it("isolates buffered multi-chunk slices from caller buffer mutation and handles sparse totalChunks=65535 safely", () => {
    const payload = new Uint8Array(20_000);
    payload.fill(0x5a);
    const chunks = encodeDataChannelFrames(payload, 12);
    const backing = new Uint8Array(chunks[0]?.byteLength ?? 0);
    backing.set(chunks[0] as Uint8Array);

    const reassembler = new DataChannelReassembler();
    expect(reassembler.push(backing)).toEqual({ kind: "incomplete" });
    backing.fill(0x00, DC_HEADER_BYTES);
    const done = reassembler.push(chunks[1] as Uint8Array);
    expect(done.kind).toBe("data");
    if (done.kind !== "data") return;
    expect(done.payload[0]).toBe(0x5a);

    const sparse = new Uint8Array(DC_HEADER_BYTES + 1);
    const view = new DataView(sparse.buffer);
    view.setUint8(0, DC_FRAME_MAGIC);
    view.setUint8(1, DC_FRAME_FLAG_DATA);
    view.setUint16(2, 55, false);
    view.setUint16(4, 0, false);
    view.setUint16(6, 0xffff, false);
    sparse[DC_HEADER_BYTES] = 0x42;
    expect(reassembler.push(sparse)).toEqual({ kind: "incomplete" });
  });
});

describe("仕様 03 AC-33 DataChannel クローズコード封筒による 1000 / 1008 / 4009 / 4401 の厳密伝搬", () => {
  it("round-trips close codes and UTF-8 reasons identically through codec and reassembler", () => {
    const cases = [
      { code: WS_CLOSE_CODE.NORMAL, reason: "User disconnect" },
      { code: WS_CLOSE_CODE.POLICY_VIOLATION, reason: "ロックアウト" },
      { code: WS_CLOSE_CODE.SESSION_CONFLICT, reason: "Replaced by PRIMARY" },
      { code: WS_CLOSE_CODE.DEVICE_REVOKED, reason: "端末解除" },
    ] as const;

    const reassembler = new DataChannelReassembler();
    for (const tc of cases) {
      const encoded = encodeTransportCloseFrame(tc.code, tc.reason);
      expect(decodeTransportCloseFrame(encoded)).toEqual({ code: tc.code, reason: tc.reason });
      expect(reassembler.push(encoded)).toEqual({
        kind: "close",
        code: tc.code,
        reason: tc.reason,
      });
    }
    expect(decodeTransportCloseFrame(new Uint8Array(4))).toBeNull();
    const oversizedReason = "x".repeat(DC_DEFAULT_MAX_CHUNK_PAYLOAD);
    expect(() => encodeTransportCloseFrame(WS_CLOSE_CODE.NORMAL, oversizedReason)).toThrow(
      RangeError,
    );
    const oversizedFrame = new Uint8Array(DC_HEADER_BYTES + DC_DEFAULT_MAX_CHUNK_PAYLOAD + 1);
    oversizedFrame[0] = DC_FRAME_MAGIC;
    oversizedFrame[1] = 0x02;
    expect(decodeTransportCloseFrame(oversizedFrame)).toBeNull();
  });
});
