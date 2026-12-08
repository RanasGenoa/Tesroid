// PRIMARY フィードバック受領と BUFFER_HOLD 占有率評価（集約内スライス。仕様 03 §2.4/§2.6）。
// lastClientBuffers は本スライスが唯一所有し、epoch タグ付き単一 accessor 経由でのみ読まれる（裁定 7）。
import {
  assertNever,
  BUFFER_HOLD_CONSTANTS,
  calculateBufferHoldOccupancy,
  calculateLiveLagMigrationThresholdMs,
  isCurrentStreamEpoch,
  LIVE_LAG_MIGRATION_CONSTANTS,
  PROTOCOL_TIMING,
  selectQueueKind,
  shouldResumeFromBufferHold,
} from "@tesroid/shared";
import type { Clock } from "../../infra/index.js";
import type { SessionConnectionId, SessionServicePort } from "../session/ports.js";
import type { SettingsRepository } from "../settings/ports.js";
import type { CatchupPacer } from "./catchup-pacer.js";
import type { StreamingLifecyclePort } from "./ports.js";
import type { MediaRingBuffer } from "./ring-buffer.js";
import type { ClientBufferSnapshot, ControllerCore } from "./streaming-kernel.js";
import { toPrimaryPlaybackMode } from "./streaming-kernel.js";

export interface FeedbackTrackerDeps {
  readonly core: ControllerCore;
  readonly clock: Clock;
  readonly settings: SettingsRepository;
  readonly session: SessionServicePort;
  readonly ringBuffer: MediaRingBuffer;
  readonly catchupPacer: CatchupPacer;
  readonly lifecycle: StreamingLifecyclePort;
}

export class FeedbackTracker {
  private lastClientBuffers: ClientBufferSnapshot | null = null;
  private lagExceededSinceMs: number | null = null;

  constructor(private readonly deps: FeedbackTrackerDeps) {}

  snapshot(streamEpoch: number): ClientBufferSnapshot | null {
    return this.lastClientBuffers !== null && this.lastClientBuffers.streamEpoch === streamEpoch
      ? this.lastClientBuffers
      : null;
  }

  clearSnapshot(): void {
    this.lastClientBuffers = null;
    this.lagExceededSinceMs = null;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.6
  handlePrimaryFeedback(
    sessionId: SessionConnectionId,
    streamEpoch: number,
    renderedPtsUs: number,
    videoBufferedMs: number,
    audioBufferedMs: number,
  ): void {
    if (this.deps.core.isDisposed()) {
      return;
    }
    const primary = this.deps.session.getPrimaryAuthority();
    if (primary === null || primary.id !== sessionId) {
      return;
    }
    if (!isCurrentStreamEpoch(streamEpoch, this.deps.core.state().streamEpoch)) {
      return;
    }
    if (!Number.isFinite(renderedPtsUs)) {
      return;
    }

    const nowMs = this.deps.clock.nowMs();
    const targetBufferMs = this.deps.settings.getCurrent().stream.targetBufferMs;
    this.lastClientBuffers = {
      streamEpoch,
      videoBufferedMs: Math.max(0, Number.isFinite(videoBufferedMs) ? videoBufferedMs : 0),
      audioBufferedMs: Math.max(0, Number.isFinite(audioBufferedMs) ? audioBufferedMs : 0),
    };

    if (selectQueueKind(this.deps.core.state()) === "CATCHUP") {
      this.deps.catchupPacer.recordProgress({ renderedPtsUs, nowMs });
    }

    const confirmedPtsUs = BigInt(Math.round(renderedPtsUs));
    this.evaluateBufferHoldOccupancy(confirmedPtsUs);

    if (isCurrentStreamEpoch(streamEpoch, this.deps.core.state().streamEpoch)) {
      this.deps.session.recordPrimaryFeedback(
        sessionId,
        streamEpoch,
        renderedPtsUs,
        targetBufferMs,
        toPrimaryPlaybackMode(this.deps.core.state()) ?? "LIVE",
      );
    }
    this.evaluateLiveLagMigration(confirmedPtsUs);
  }

  evaluateOccupancy(): void {
    this.evaluateBufferHoldOccupancy();
    this.evaluateLiveLagMigration();
  }

  // Spec: docs/specs/08-observability.md#2.1 — 同一占有率式（calculateBufferHoldOccupancy）の読み取り専用評価。
  currentOccupancyRatio(): number {
    return (
      this.computeOccupancy(
        this.deps.session.getPrimaryConfirmedPtsUs(this.deps.core.state().streamEpoch),
      ) ?? 0
    );
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  private evaluateBufferHoldOccupancy(confirmedPtsUsOverride?: bigint): void {
    const primaryConfirmedPtsUs =
      confirmedPtsUsOverride ??
      this.deps.session.getPrimaryConfirmedPtsUs(this.deps.core.state().streamEpoch);
    const occupancy = this.computeOccupancy(primaryConfirmedPtsUs);
    if (occupancy === null) {
      return;
    }

    const state = this.deps.core.state();
    switch (state.kind) {
      case "STANDBY":
      case "INTERACTIVE":
        return;
      case "LIVE":
      case "CATCHUP":
        if (occupancy >= BUFFER_HOLD_CONSTANTS.triggerOccupancyRatio) {
          this.deps.core.dispatchAsyncLifecycle(() => this.deps.lifecycle.requestBufferHold());
        }
        return;
      case "BUFFER_HOLD":
        if (
          this.deps.session.getPrimaryAuthority() !== null &&
          shouldResumeFromBufferHold({
            latestGeneratedPtsUs: this.deps.ringBuffer.getStats().latestMediaPtsUs,
            primaryConfirmedPtsUs,
            clientBufferedMs: this.currentClientBufferedMs(state.streamEpoch),
            catchupQueueDrained: this.deps.catchupPacer.isDrained(),
          })
        ) {
          this.deps.core.dispatchAsyncLifecycle(() =>
            this.deps.lifecycle.requestExitBufferHold("DRAINED"),
          );
        }
        return;
      default:
        assertNever(state);
    }
  }

  private currentClientBufferedMs(streamEpoch: number): number | null {
    const snap = this.snapshot(streamEpoch);
    if (snap === null) {
      return null;
    }
    return Math.max(snap.videoBufferedMs, snap.audioBufferedMs);
  }

  private maxServerHoldSeconds(): number {
    return Math.min(
      this.deps.ringBuffer.getMaxSeconds(),
      BUFFER_HOLD_CONSTANTS.maxServerBufferSeconds,
    );
  }

  private computeOccupancy(primaryConfirmedPtsUs: bigint | null): number | null {
    if (primaryConfirmedPtsUs === null) {
      return null;
    }
    const state = this.deps.core.state();
    const latestGeneratedPtsUs = this.deps.ringBuffer.getStats().latestMediaPtsUs;
    const unconsumedBytes = this.deps.ringBuffer.getUnconsumedBytesAfter(primaryConfirmedPtsUs);
    return calculateBufferHoldOccupancy({
      latestGeneratedPtsUs,
      primaryConfirmedPtsUs,
      clientBufferedMs: this.currentClientBufferedMs(state.streamEpoch),
      unconsumedBytes,
      maxServerBufferSeconds: this.maxServerHoldSeconds(),
      maxBytes: this.deps.ringBuffer.getMaxBytes(),
    });
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  // エンドツーエンド実滞留（確認済み PTS 基準の未消費遅延）の閾値持続超過でタイムシフト移行する。
  // 検知ゲート（閾値・デバウンス・鮮度・低遅延 3 条件）は本評価が唯一所有し、遷移関数は no-op フォールバックのみ。
  private evaluateLiveLagMigration(confirmedPtsUsOverride?: bigint): void {
    const state = this.deps.core.state();
    if (state.kind !== "LIVE") {
      this.lagExceededSinceMs = null;
      return;
    }
    if (this.deps.session.getPrimaryAuthority() === null) {
      this.lagExceededSinceMs = null;
      return;
    }
    const targetBufferMs = this.deps.settings.getCurrent().stream.targetBufferMs;
    const thresholdMs = calculateLiveLagMigrationThresholdMs(
      targetBufferMs,
      this.maxServerHoldSeconds(),
    );
    if (thresholdMs === null) {
      this.lagExceededSinceMs = null;
      return;
    }
    const confirmedPtsUs =
      confirmedPtsUsOverride ?? this.deps.session.getPrimaryConfirmedPtsUs(state.streamEpoch);
    const latestGeneratedPtsUs = this.deps.ringBuffer.getStats().latestMediaPtsUs;
    if (confirmedPtsUs === null || latestGeneratedPtsUs === null) {
      this.lagExceededSinceMs = null;
      return;
    }
    // 双方向滞留ではフィードバック鮮度ゲートが安全側に倒れるため、 ingest 経路評価と併設する。
    const feedbackAgeMs = this.deps.session.getPrimarySyncMetadata().primaryFeedbackAgeMs;
    if (feedbackAgeMs === null || feedbackAgeMs > PROTOCOL_TIMING.primaryFeedbackMaxAgeMs) {
      this.lagExceededSinceMs = null;
      return;
    }
    const unconsumedLagMs =
      latestGeneratedPtsUs > confirmedPtsUs
        ? Number(latestGeneratedPtsUs - confirmedPtsUs) / 1_000
        : 0;
    const nowMs = this.deps.clock.nowMs();
    if (unconsumedLagMs > thresholdMs) {
      this.lagExceededSinceMs ??= nowMs;
      if (nowMs - this.lagExceededSinceMs >= LIVE_LAG_MIGRATION_CONSTANTS.sustainMs) {
        this.lagExceededSinceMs = null;
        this.deps.core.commit({
          type: "STREAM_LAG_DETECTED",
          targetBufferMs,
          resumePtsUs: Number(confirmedPtsUs),
        });
      }
    } else {
      this.lagExceededSinceMs = null;
    }
  }
}
