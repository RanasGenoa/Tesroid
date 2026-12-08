import {
  CHANNEL_ID,
  encodeMediaFrame,
  FRAME_SIZE,
  VIDEO_FLAG,
  writeMediaFrameHeader,
} from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import { H264AvccParser } from "../../src/domains/encoder/h264-avcc-parser.js";
import { OggOpusParser } from "../../src/domains/encoder/ogg-opus-parser.js";
import { SessionRegistry } from "../../src/domains/session/session-registry.js";
import { SystemClock } from "../../src/infra/clock.js";

function makeOggPage(payload: Uint8Array): Uint8Array {
  const header = new Uint8Array(28 + payload.byteLength);
  header.set([0x4f, 0x67, 0x67, 0x53], 0); // OggS
  header[26] = 1; // 1 segment
  header[27] = payload.byteLength;
  header.set(payload, 28);
  return header;
}

describe("仕様 03 AC-30 14B ヘッダ先頭予約による単一確保・ゼロ再コピー等価性", () => {
  it("H264AvccParser は headerReserveBytes 指定時に単一 ArrayBuffer を確保し writeMediaFrameHeader 結果が encodeMediaFrame とビット一致する", () => {
    const parser = new H264AvccParser({ headerReserveBytes: FRAME_SIZE.MEDIA_HEADER_BYTES });
    const stream = new Uint8Array([
      0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1e, 0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c,
      0x80, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x00,
    ]);
    const units = [...parser.push(stream), ...parser.flush()];
    const au = units.find((u) => u.kind === "ACCESS_UNIT");
    expect(au).toBeDefined();
    expect(au?.frameBuffer).toBeDefined();
    expect(au?.data.buffer).toBe(au?.frameBuffer?.buffer);
    expect(au?.data.byteOffset).toBe(FRAME_SIZE.MEDIA_HEADER_BYTES);

    if (au?.frameBuffer === undefined) {
      throw new Error("expected frameBuffer");
    }
    const meta = {
      channel: CHANNEL_ID.VIDEO,
      flags: VIDEO_FLAG.AVCC | VIDEO_FLAG.KEYFRAME,
      streamEpoch: 7,
      ptsUs: 123_456n,
    } as const;
    writeMediaFrameHeader(au.frameBuffer, meta);
    const expected = encodeMediaFrame({ ...meta, payload: au.data });
    expect(au.frameBuffer).toEqual(expected);
  });

  it("OggOpusParser は headerReserveBytes 指定時に単一 ArrayBuffer を確保し writeMediaFrameHeader 結果が encodeMediaFrame とビット一致する", () => {
    const parser = new OggOpusParser({ headerReserveBytes: FRAME_SIZE.MEDIA_HEADER_BYTES });
    const opusPacket = new Uint8Array([0xfc, 0x01, 0x02, 0x03, 0x04]);
    const packets = parser.push(makeOggPage(opusPacket));
    expect(packets).toHaveLength(1);
    const pkt = packets[0];
    expect(pkt?.frameBuffer).toBeDefined();
    expect(pkt?.data.buffer).toBe(pkt?.frameBuffer?.buffer);
    expect(pkt?.data.byteOffset).toBe(FRAME_SIZE.MEDIA_HEADER_BYTES);

    if (pkt?.frameBuffer === undefined) {
      throw new Error("expected frameBuffer");
    }
    const meta = {
      channel: CHANNEL_ID.AUDIO,
      flags: 0x01,
      streamEpoch: 3,
      ptsUs: 40_000n,
    } as const;
    writeMediaFrameHeader(pkt.frameBuffer, meta);
    const expected = encodeMediaFrame({ ...meta, payload: pkt.data });
    expect(pkt.frameBuffer).toEqual(expected);
  });
});

describe("仕様 02 AC-01 セッションロール別キャッシュの一貫性", () => {
  it("SessionRegistry のロール別キャッシュは登録・昇格・降格・削除で同一配列参照を返しつつ整合を保つ", () => {
    const registry = new SessionRegistry({ clock: new SystemClock(), onGraceExpired: () => {} });
    const fakeTransport = {
      id: "c1",
      sendBinary: () => {},
      getBufferedAmount: () => 0,
      close: () => {},
    };

    registry.register({
      id: "c1",
      role: "PRIMARY",
      token: "t1",
      transport: fakeTransport,
      connectedAtMs: 0,
    });
    registry.register({
      id: "c2",
      role: "SECONDARY_STREAMING",
      token: "t2",
      transport: { ...fakeTransport, id: "c2" },
      connectedAtMs: 1,
    });

    const secRef1 = registry.getStreamingSecondaries();
    const secRef2 = registry.getStreamingSecondaries();
    expect(secRef1).toBe(secRef2);
    expect(secRef1.map((s) => s.id)).toEqual(["c2"]);
    expect(registry.getPrimaryAuthority()?.id).toBe("c1");

    registry.updateRole("c2", "ACTING_PRIMARY");
    registry.remove("c1");
    expect(registry.getPrimaryAuthority()?.id).toBe("c2");
    expect(registry.getStreamingSecondaries()).toEqual([]);
  });
});
