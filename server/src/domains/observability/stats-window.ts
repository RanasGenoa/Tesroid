// サーバー統計窓（docs/domain/streaming.md §1 の委譲条項に従い observability が所有）。
// 生成スループット窓の集計と SERVER_STATS 配信のみを担当し、ドメイン状態へ一切触れない。

import { AUDIO_FLAG, METRICS_LIMITS, VIDEO_FLAG } from "@tesroid/shared";
import type { Clock, TimerHandle } from "../../infra/index.js";
import type { EncodedMediaPacket } from "../encoder/ports.js";
import type { PowerControllerPort } from "../power/ports.js";
import type { SessionServicePort } from "../session/ports.js";
import type { StreamingControlPort } from "../streaming/ports.js";

export interface StatsWindowDeps {
  readonly clock: Clock;
  readonly session: SessionServicePort;
  readonly power: PowerControllerPort;
  readonly streaming: StreamingControlPort;
}

export class StatsWindow {
  private lastStatsAtMonotonicMs: number;
  private videoFramesInWindow = 0;
  private videoBytesInWindow = 0;
  private audioPacketsInWindow = 0;
  private timer: TimerHandle | null = null;

  constructor(private readonly deps: StatsWindowDeps) {
    this.lastStatsAtMonotonicMs = deps.clock.monotonicMs();
  }

  // Spec: docs/specs/08-observability.md#2.1
  record(packet: EncodedMediaPacket): void {
    if (packet.mediaType === "video") {
      this.videoBytesInWindow += packet.payload.byteLength;
      if ((packet.flags & VIDEO_FLAG.CONFIG) === 0) {
        this.videoFramesInWindow += 1;
      }
      return;
    }
    if ((packet.flags & AUDIO_FLAG.CONFIG) === 0) {
      this.audioPacketsInWindow += 1;
    }
  }

  start(): void {
    if (this.timer !== null) {
      this.deps.clock.clearInterval(this.timer);
    }
    this.lastStatsAtMonotonicMs = this.deps.clock.monotonicMs();
    this.timer = this.deps.clock.setInterval(() => {
      const nowMonoMs = this.deps.clock.monotonicMs();
      const elapsedSec = Math.max(0.001, (nowMonoMs - this.lastStatsAtMonotonicMs) / 1_000);
      const encodeFps = Math.round((this.videoFramesInWindow / elapsedSec) * 10) / 10;
      const sendBitrateKbps = Math.round((this.videoBytesInWindow * 8) / (elapsedSec * 1_000));
      const audioPps = Math.round((this.audioPacketsInWindow / elapsedSec) * 10) / 10;

      this.videoFramesInWindow = 0;
      this.videoBytesInWindow = 0;
      this.audioPacketsInWindow = 0;
      this.lastStatsAtMonotonicMs = nowMonoMs;

      if (this.deps.session.getAllSessions().length === 0) {
        return;
      }

      this.deps.streaming.broadcastServerStats({
        encodeFps,
        sendBitrateKbps,
        audioPps,
        powerState: this.deps.power.getStatus().state,
      });
    }, METRICS_LIMITS.serverStatsIntervalMs);
  }

  stop(): void {
    if (this.timer !== null) {
      this.deps.clock.clearInterval(this.timer);
      this.timer = null;
    }
  }
}
