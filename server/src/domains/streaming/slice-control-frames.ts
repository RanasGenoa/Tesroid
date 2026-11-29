// 制御フレーム生成と配信セッションへの fan-out（集約内スライス。STREAM_STATE / BUFFER_HOLD /
// PONG / SERVER_STATS / BROWSER_STATUS。仕様 03 §2.2 / 08 §2.1 / 10 §2.3）。
import {
  calculateServerRemainingBufferMs,
  encodeServerControlFrame,
  type PowerState,
  type StreamingState,
} from "@tesroid/shared";
import type { Clock } from "../../infra/index.js";
import type { SessionServicePort } from "../session/ports.js";
import type { MediaRingBuffer } from "./ring-buffer.js";
import type { ControllerCore } from "./streaming-kernel.js";
import { toPrimaryPlaybackMode } from "./streaming-kernel.js";

export interface ControlFramesDeps {
  readonly core: ControllerCore;
  readonly clock: Clock;
  readonly session: SessionServicePort;
  readonly ringBuffer: MediaRingBuffer;
}

export class ControlFrames {
  constructor(private readonly deps: ControlFramesDeps) {}

  // Spec: docs/specs/03-streaming-transport.md#2.6
  buildPongPayload(clientTimestampMs: number): Uint8Array {
    const state = this.deps.core.state();
    const sync = this.deps.session.getPrimarySyncMetadata();
    const latestMediaPtsUs = this.deps.ringBuffer.getStats().latestMediaPtsUs ?? 0n;
    const confirmedPtsUs = this.deps.session.getPrimaryConfirmedPtsUs(state.streamEpoch);
    const clientBuffers = this.deps.core.clientBufferSnapshot(state.streamEpoch);

    let serverLagMs = 0;
    if (confirmedPtsUs !== null && latestMediaPtsUs > confirmedPtsUs) {
      serverLagMs = Number(latestMediaPtsUs - confirmedPtsUs) / 1_000;
    }

    const serverRemainingBufferMs =
      confirmedPtsUs !== null && clientBuffers !== null
        ? calculateServerRemainingBufferMs(
            serverLagMs,
            clientBuffers.videoBufferedMs,
            clientBuffers.audioBufferedMs,
          )
        : Math.round(serverLagMs);

    return encodeServerControlFrame({
      type: "PONG",
      clientTimestampMs,
      serverTimestampMs: this.deps.clock.nowMs(),
      latestMediaPtsUs: Number(latestMediaPtsUs),
      mode: toPrimaryPlaybackMode(state),
      serverRemainingBufferMs,
      primaryRenderedPts: sync.primaryRenderedPts,
      primaryFeedbackAgeMs: sync.primaryFeedbackAgeMs,
      primaryTargetBufferMs: sync.primaryTargetBufferMs,
      primaryMode: sync.primaryMode,
    });
  }

  // Spec: docs/specs/08-observability.md#2.1
  broadcastServerStats(stats: {
    readonly encodeFps: number;
    readonly sendBitrateKbps: number;
    readonly audioPps: number;
    readonly powerState: PowerState;
  }): void {
    const frame = encodeServerControlFrame({
      type: "SERVER_STATS",
      stats: {
        timestamp: this.deps.clock.nowMs(),
        encodeFps: stats.encodeFps,
        sendBitrateKbps: stats.sendBitrateKbps,
        audioPps: stats.audioPps,
        powerState: stats.powerState,
      },
    });
    this.broadcastToStreamingSessions(frame);
  }

  // Spec: docs/specs/10-power-lifecycle.md#2.3
  broadcastPowerState(powerState: PowerState, streamEpoch: number): void {
    const frame = encodeServerControlFrame({
      type: "BROWSER_STATUS",
      powerState,
      streamEpoch,
    });
    for (const client of this.deps.session.getAllSessions()) {
      client.transport.sendBinary(frame);
    }
  }

  broadcastStreamingState(prevKind: StreamingState["kind"], nextState: StreamingState): void {
    this.broadcastToStreamingSessions(
      encodeServerControlFrame({
        type: "STREAM_STATE",
        state: nextState,
      }),
    );

    if (prevKind !== "BUFFER_HOLD" && nextState.kind === "BUFFER_HOLD") {
      this.broadcastToStreamingSessions(
        encodeServerControlFrame({
          type: "BUFFER_HOLD",
          active: true,
          streamEpoch: nextState.streamEpoch,
        }),
      );
    } else if (prevKind === "BUFFER_HOLD" && nextState.kind !== "BUFFER_HOLD") {
      this.broadcastToStreamingSessions(
        encodeServerControlFrame({
          type: "BUFFER_HOLD",
          active: false,
          streamEpoch: nextState.streamEpoch,
        }),
      );
    }
  }

  private broadcastToStreamingSessions(frame: Uint8Array): void {
    const primary = this.deps.session.getPrimaryAuthority();
    if (primary !== null) {
      primary.transport.sendBinary(frame);
    }
    for (const secondary of this.deps.session.getStreamingSecondaries()) {
      secondary.transport.sendBinary(frame);
    }
  }
}
