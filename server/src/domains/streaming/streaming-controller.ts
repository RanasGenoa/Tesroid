// StreamingController — ストリーミング配信集約のルート facade（docs/domain/streaming.md §1/§4）。
// StreamingState の唯一保持と単一遷移関数 effects の実行シェル、interactionTimer、
// dispose / clearBufferAndQueues の固定順序 fan-out のみを持つ。
// ingest / feedback / join-catchup / control-frames / hysteresis は域内スライスへ置き、
// ControllerCore の狭い中介契約経由でのみ結線する（計画 002 Phase 5C、§7 裁定 5〜7）。
import {
  assertNever,
  createInitialStreamingState,
  isInputAllowed,
  type PowerState,
  type StreamingEvent,
  type StreamingHealthStatus,
  type StreamingState,
  transitionStreamingState,
} from "@tesroid/shared";
import type { Clock, StructuredLogger, TimerHandle } from "../../infra/index.js";
import type { EncodedMediaPacket } from "../encoder/ports.js";
import type { HoldExitReason } from "../power/ports.js";
import type { SessionConnectionId, SessionServicePort } from "../session/ports.js";
import type { SettingsRepository } from "../settings/ports.js";
import type { CatchupPacer } from "./catchup-pacer.js";
import { HysteresisRegistry } from "./hysteresis-registry.js";
import type { StreamingControlPort, StreamingLifecyclePort } from "./ports.js";
import type { MediaRingBuffer } from "./ring-buffer.js";
import { ControlFrames } from "./slice-control-frames.js";
import { FeedbackTracker } from "./slice-feedback.js";
import { IngestRouter } from "./slice-ingest.js";
import { JoinCatchup } from "./slice-join-catchup.js";
import type { ControllerCore } from "./streaming-kernel.js";

export interface StreamingControllerDeps {
  readonly clock: Clock;
  readonly settings: SettingsRepository;
  readonly session: SessionServicePort;
  readonly ringBuffer: MediaRingBuffer;
  readonly catchupPacer: CatchupPacer;
  readonly lifecycle: StreamingLifecyclePort;
  readonly logger: StructuredLogger;
}

export class StreamingController implements StreamingControlPort {
  private readonly deps: StreamingControllerDeps;

  private state: StreamingState = createInitialStreamingState();
  private interactionTimer: TimerHandle | null = null;
  private disposed = false;

  private readonly registry: HysteresisRegistry;
  private readonly feedback: FeedbackTracker;
  private readonly control: ControlFrames;
  private readonly ingest: IngestRouter;
  private readonly join: JoinCatchup;

  // 集約ルートが実装する唯一の中介契約。スライスはこれ経由でのみ共有状態へ触れる。
  private readonly core: ControllerCore = {
    isDisposed: () => this.disposed,
    state: () => this.state,
    commit: (event) => this.commitTransition(event),
    dispatchAsyncLifecycle: (task) => this.dispatchAsyncLifecycle(task),
    clientBufferSnapshot: (streamEpoch) => this.feedback.snapshot(streamEpoch),
    clearClientBufferSnapshot: () => this.feedback.clearSnapshot(),
    evaluateOccupancy: () => this.feedback.evaluateOccupancy(),
    hysteresisFor: (sessionId) => this.registry.getOrCreate(sessionId),
  };

  // Spec: docs/specs/03-streaming-transport.md#2.2
  constructor(deps: StreamingControllerDeps) {
    this.deps = deps;
    this.registry = new HysteresisRegistry(deps.settings);
    this.feedback = new FeedbackTracker({
      core: this.core,
      clock: deps.clock,
      settings: deps.settings,
      session: deps.session,
      ringBuffer: deps.ringBuffer,
      catchupPacer: deps.catchupPacer,
      lifecycle: deps.lifecycle,
    });
    this.control = new ControlFrames({
      core: this.core,
      clock: deps.clock,
      session: deps.session,
      ringBuffer: deps.ringBuffer,
    });
    this.ingest = new IngestRouter({
      core: this.core,
      session: deps.session,
      settings: deps.settings,
      ringBuffer: deps.ringBuffer,
      catchupPacer: deps.catchupPacer,
    });
    this.join = new JoinCatchup({
      core: this.core,
      settings: deps.settings,
      session: deps.session,
      ringBuffer: deps.ringBuffer,
      catchupPacer: deps.catchupPacer,
      lifecycle: deps.lifecycle,
      logger: deps.logger,
    });
  }

  // Spec: docs/specs/03-streaming-transport.md#2.2
  getState(): StreamingState {
    return this.state;
  }

  // Spec: docs/specs/08-observability.md#2.1
  getHealthSnapshot(): StreamingHealthStatus {
    const stats = this.deps.ringBuffer.getStats();
    return {
      stateKind: this.state.kind,
      streamEpoch: this.state.streamEpoch,
      ringBytes: stats.totalBytes,
      ringMaxBytes: this.deps.ringBuffer.getMaxBytes(),
      ringEntryCount: stats.entryCount,
      unconsumedOccupancyRatio: this.feedback.currentOccupancyRatio(),
      catchupQueueSize: this.deps.catchupPacer.getQueueSize(),
    };
  }

  // Spec: docs/specs/03-streaming-transport.md#2.2
  dispatchEvent(event: StreamingEvent): void {
    this.commitTransition(event);
  }

  // Spec: docs/specs/03-streaming-transport.md#2.1
  ingestEncodedPacket(packet: EncodedMediaPacket): void {
    this.ingest.ingest(packet);
  }

  // Spec: docs/specs/03-streaming-transport.md#2.6
  handlePrimaryFeedback(
    sessionId: SessionConnectionId,
    streamEpoch: number,
    renderedPtsUs: number,
    videoBufferedMs: number,
    audioBufferedMs: number,
  ): void {
    this.feedback.handlePrimaryFeedback(
      sessionId,
      streamEpoch,
      renderedPtsUs,
      videoBufferedMs,
      audioBufferedMs,
    );
  }

  // Spec: docs/specs/03-streaming-transport.md#2.2
  async handleUserInteraction(atMs: number): Promise<void> {
    if (this.disposed || !isInputAllowed(this.state)) {
      return;
    }
    const preview = transitionStreamingState(this.state, {
      type: "USER_INTERACTION",
      atMs,
      newStreamEpoch: this.state.streamEpoch,
    });
    if (preview.effects.some((effect) => effect.type === "REQUEST_POWER_RESUME")) {
      await this.deps.lifecycle.requestExitBufferHold("INTERACTION", atMs);
      return;
    }
    if (preview.effects.some((effect) => effect.type === "ADVANCE_EPOCH_AND_RESET")) {
      await this.deps.lifecycle.requestInteractiveEpochReset(atMs);
      return;
    }
    this.commitTransition({
      type: "USER_INTERACTION",
      atMs,
      newStreamEpoch: this.state.streamEpoch,
    });
  }

  // Spec: docs/specs/03-streaming-transport.md#2.2
  completeInteractiveEpochReset(atMs: number, newStreamEpoch: number): void {
    this.commitTransition({
      type: "USER_INTERACTION",
      atMs,
      newStreamEpoch,
    });
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  handleSessionActivated(
    sessionId: SessionConnectionId,
    streamEpoch: number,
    lastAckPtsUs: bigint | null,
  ): void {
    this.join.handleSessionActivated(sessionId, streamEpoch, lastAckPtsUs);
  }

  // Spec: docs/specs/03-streaming-transport.md#2.5
  handleStreamReset(newStreamEpoch: number): void {
    this.clearBufferAndQueues();
    this.commitTransition({ type: "STREAM_RESET", newStreamEpoch });
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.4
  handleSocketRemoved(sessionId: SessionConnectionId): void {
    this.registry.remove(sessionId);
  }

  // Spec: docs/specs/03-streaming-transport.md#2.6
  buildPongPayload(clientTimestampMs: number): Uint8Array {
    return this.control.buildPongPayload(clientTimestampMs);
  }

  // Spec: docs/specs/08-observability.md#2.1
  broadcastServerStats(stats: {
    readonly encodeFps: number;
    readonly sendBitrateKbps: number;
    readonly audioPps: number;
    readonly powerState: PowerState;
  }): void {
    this.control.broadcastServerStats(stats);
  }

  // Spec: docs/specs/10-power-lifecycle.md#2.3
  clearBufferAndQueues(): void {
    this.deps.ringBuffer.clear();
    this.deps.catchupPacer.flush();
    this.registry.resetAll();
    this.feedback.clearSnapshot();
    this.deps.session.clearPrimaryFeedback();
  }

  // Spec: docs/specs/10-power-lifecycle.md#2.2
  broadcastPowerState(state: PowerState, streamEpoch: number): void {
    this.control.broadcastPowerState(state, streamEpoch);
  }

  // Spec: docs/specs/10-power-lifecycle.md#2.3
  onPowerActive(streamEpoch: number): void {
    if (this.deps.session.hasActivePrimaryOrActing()) {
      this.commitTransition({ type: "SESSION_ACTIVATED", streamEpoch });
    }
  }

  // Spec: docs/specs/10-power-lifecycle.md#2.3
  onPowerSleep(): void {
    this.commitTransition({ type: "POWER_SLEEP" });
  }

  // Spec: docs/specs/10-power-lifecycle.md#2.3
  onPowerHoldEntered(atMs: number): void {
    this.commitTransition({ type: "HOLD_THRESHOLD_REACHED", atMs });
  }

  // Spec: docs/specs/10-power-lifecycle.md#2.3
  onPowerHoldExited(newStreamEpoch: number, reason: HoldExitReason, atMs?: number): void {
    if (reason === "INTERACTION") {
      this.commitTransition({
        type: "USER_INTERACTION",
        atMs: atMs ?? this.deps.clock.nowMs(),
        newStreamEpoch,
      });
      return;
    }
    this.commitTransition({ type: "HOLD_DRAINED", newStreamEpoch });
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  dispose(): void {
    this.disposed = true;
    this.cancelInteractionTimer();
    this.deps.catchupPacer.flush();
    this.deps.ringBuffer.clear();
    this.registry.dispose();
    this.feedback.clearSnapshot();
  }

  private commitTransition(event: StreamingEvent): void {
    if (this.disposed) {
      return;
    }
    const prevKind = this.state.kind;
    const prevEpoch = this.state.streamEpoch;
    const { nextState, effects } = transitionStreamingState(this.state, event);
    this.state = nextState;

    if (nextState.kind !== prevKind || nextState.streamEpoch !== prevEpoch) {
      this.deps.logger.info("streaming_transition", {
        trigger: event.type,
        from: prevKind,
        to: nextState.kind,
        streamEpoch: nextState.streamEpoch,
      });
    }

    if (nextState.streamEpoch !== prevEpoch) {
      this.feedback.clearSnapshot();
      this.deps.session.clearPrimaryFeedback();
    }

    for (const effect of effects) {
      switch (effect.type) {
        case "FLUSH_CATCHUP_QUEUE":
          this.deps.catchupPacer.flush();
          break;
        case "ADVANCE_EPOCH_AND_RESET":
          this.clearBufferAndQueues();
          break;
        case "ARM_INTERACTION_TIMER":
          this.armInteractionTimer(effect.delayMs);
          break;
        case "CANCEL_INTERACTION_TIMER":
          this.cancelInteractionTimer();
          break;
        case "REQUEST_POWER_HOLD":
        case "REQUEST_POWER_RESUME":
        case "ENTER_LIVE_HYSTERESIS":
        case "RESET_PLAYBACK_PIPELINE":
          break;
        case "BROADCAST_STATE":
          this.control.broadcastStreamingState(prevKind, nextState);
          break;
        case "START_CATCHUP_PACER":
          // 移行シェル: BROADCAST_STATE の先行ブロードキャスト後に CONFIG 再送 → pacer 再シーディング →
          // ヒステリシス リセットの順序で実行する（Spec 03 §2.4 / AC-25、docs/domain/streaming.md 不変条件 13）。
          if (nextState.kind === "CATCHUP") {
            this.join.startMigrationCatchup(
              nextState.streamEpoch,
              nextState.targetBufferMs,
              nextState.resumePtsUs,
            );
          }
          break;
        default:
          assertNever(effect);
      }
    }
  }

  private dispatchAsyncLifecycle(task: () => Promise<void>): void {
    if (this.disposed) {
      return;
    }
    void task().catch(() => undefined);
  }

  private armInteractionTimer(delayMs: number): void {
    if (this.disposed) {
      return;
    }
    this.cancelInteractionTimer();
    this.interactionTimer = this.deps.clock.setTimeout(() => {
      this.interactionTimer = null;
      this.commitTransition({ type: "INTERACTION_TIMEOUT" });
    }, delayMs);
  }

  private cancelInteractionTimer(): void {
    if (this.interactionTimer !== null) {
      this.deps.clock.clearTimeout(this.interactionTimer);
      this.interactionTimer = null;
    }
  }
}
