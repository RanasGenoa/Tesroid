// メディア投入と送出先キュー選択・LIVEGOP ドロップ分岐（集約内スライス。仕様 03 §2.1/§2.3）。
// 世代選別とセレクタ判定のみで状態遷移は SOCKET_CONGESTED の単一イベント投入に限る。
import {
  AUDIO_FLAG,
  CHANNEL_ID,
  encodeMediaFrame,
  FRAME_SIZE,
  isCurrentStreamEpoch,
  selectQueueKind,
  shouldPauseGeneration,
  VIDEO_FLAG,
  writeMediaFrameHeader,
} from "@tesroid/shared";
import type { EncodedMediaPacket } from "../encoder/ports.js";
import type { SessionServicePort } from "../session/ports.js";
import type { SettingsRepository } from "../settings/ports.js";
import type { CatchupPacer } from "./catchup-pacer.js";
import type { BufferedMediaEntry } from "./ports.js";
import type { MediaRingBuffer } from "./ring-buffer.js";
import type { ControllerCore } from "./streaming-kernel.js";

function isConfigPacket(packet: EncodedMediaPacket): boolean {
  return packet.mediaType === "video"
    ? (packet.flags & VIDEO_FLAG.CONFIG) !== 0
    : (packet.flags & AUDIO_FLAG.CONFIG) !== 0;
}

function isKeyframePacket(packet: EncodedMediaPacket): boolean {
  return packet.mediaType === "video"
    ? (packet.flags & VIDEO_FLAG.KEYFRAME) !== 0
    : (packet.flags & AUDIO_FLAG.KEYFRAME) !== 0;
}

export interface IngestRouterDeps {
  readonly core: ControllerCore;
  readonly session: SessionServicePort;
  readonly settings: SettingsRepository;
  readonly ringBuffer: MediaRingBuffer;
  readonly catchupPacer: CatchupPacer;
}

export class IngestRouter {
  constructor(private readonly deps: IngestRouterDeps) {}

  ingest(packet: EncodedMediaPacket): void {
    if (this.deps.core.isDisposed()) {
      return;
    }
    const state = this.deps.core.state();
    if (!isCurrentStreamEpoch(packet.streamEpoch, state.streamEpoch)) {
      return;
    }
    if (shouldPauseGeneration(state)) {
      return;
    }

    const isConfig = isConfigPacket(packet);
    const channel = packet.mediaType === "video" ? CHANNEL_ID.VIDEO : CHANNEL_ID.AUDIO;
    let frameBytes: Uint8Array;
    if (
      packet.frameBuffer !== undefined &&
      packet.frameBuffer.byteLength === FRAME_SIZE.MEDIA_HEADER_BYTES + packet.payload.byteLength
    ) {
      writeMediaFrameHeader(packet.frameBuffer, {
        channel,
        flags: packet.flags,
        streamEpoch: packet.streamEpoch,
        ptsUs: packet.ptsUs,
      });
      frameBytes = packet.frameBuffer;
    } else {
      frameBytes = encodeMediaFrame({
        channel,
        flags: packet.flags,
        streamEpoch: packet.streamEpoch,
        ptsUs: packet.ptsUs,
        payload: packet.payload,
      });
    }
    const entry: BufferedMediaEntry = {
      mediaType: packet.mediaType,
      flags: packet.flags,
      streamEpoch: packet.streamEpoch,
      ptsUs: packet.ptsUs,
      isKeyframe: isKeyframePacket(packet),
      frameBytes,
    };

    this.deps.ringBuffer.push(entry, isConfig);

    const primary = this.deps.session.getPrimaryAuthority();
    if (primary !== null) {
      const queueKind = selectQueueKind(state);
      if (queueKind === "CATCHUP") {
        if (isConfig) {
          primary.transport.sendBinary(frameBytes);
        } else {
          this.deps.catchupPacer.enqueue(entry);
        }
      } else if (queueKind === "LIVE") {
        if (isConfig) {
          primary.transport.sendBinary(frameBytes);
        } else {
          const hysteresis = this.deps.core.hysteresisFor(primary.id);
          const decision = hysteresis.evaluatePacket(
            entry.mediaType,
            entry.isKeyframe,
            primary.transport.getBufferedAmount(),
          );
          if (decision.congestionTriggered) {
            // 高水位超過の即時移行判定は settings とプライマリ確認済み PTS を投入側で解決し、遷移関数は純粋に保つ（Spec 03 §2.4）。
            const confirmedPtsUs = this.deps.session.getPrimaryConfirmedPtsUs(state.streamEpoch);
            this.deps.core.commit({
              type: "SOCKET_CONGESTED",
              targetBufferMs: this.deps.settings.getCurrent().stream.targetBufferMs,
              resumePtsUs: confirmedPtsUs === null ? null : Number(confirmedPtsUs),
            });
          }
          if (decision.send) {
            primary.transport.sendBinary(frameBytes);
          }
        }
      }
    }

    if (packet.mediaType === "video") {
      for (const secondary of this.deps.session.getStreamingSecondaries()) {
        if (isConfig) {
          secondary.transport.sendBinary(frameBytes);
          continue;
        }
        const hysteresis = this.deps.core.hysteresisFor(secondary.id);
        const decision = hysteresis.evaluatePacket(
          "video",
          entry.isKeyframe,
          secondary.transport.getBufferedAmount(),
        );
        if (decision.send) {
          secondary.transport.sendBinary(frameBytes);
        }
      }
    }

    if (!isConfig) {
      this.deps.core.evaluateOccupancy();
    }
  }
}
