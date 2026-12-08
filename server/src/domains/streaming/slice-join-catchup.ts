// セッション参加時配送と CATCHUP 排水（集約内スライス。仕様 02 §2.2 / 03 §2.4）。
// 送出ゲートはセレクタ照会と epoch タグ付きスナップショット accessor のみ。遷移は facade の
// commitTransition へ SESSION_ACTIVATED / CATCHUP_DRAINED を投入する。
import {
  CATCHUP_FLOW_CONSTANTS,
  calculateCatchupBacklogTrimCount,
  evaluateCatchupFlowGate,
  isCurrentStreamEpoch,
  resolveCatchupFlowAnchorPtsUs,
  shouldSuppressMediaSend,
  transitionStreamingState,
} from "@tesroid/shared";
import type { StructuredLogger } from "../../infra/index.js";
import type { SessionConnectionId, SessionServicePort } from "../session/ports.js";
import type { SettingsRepository } from "../settings/ports.js";
import type { CatchupPacer } from "./catchup-pacer.js";
import type { BufferedMediaEntry, StreamingLifecyclePort } from "./ports.js";
import type { MediaRingBuffer } from "./ring-buffer.js";
import type { ControllerCore } from "./streaming-kernel.js";

export interface JoinCatchupDeps {
  readonly core: ControllerCore;
  readonly settings: SettingsRepository;
  readonly session: SessionServicePort;
  readonly ringBuffer: MediaRingBuffer;
  readonly catchupPacer: CatchupPacer;
  readonly lifecycle: StreamingLifecyclePort;
  readonly logger: StructuredLogger;
}

export class JoinCatchup {
  constructor(private readonly deps: JoinCatchupDeps) {}

  // Spec: docs/specs/03-streaming-transport.md#2.4
  handleSessionActivated(
    sessionId: SessionConnectionId,
    streamEpoch: number,
    lastAckPtsUs: bigint | null,
  ): void {
    if (this.deps.core.isDisposed()) {
      return;
    }
    this.deps.core.hysteresisFor(sessionId);
    const sessionRecord = this.deps.session.getSession(sessionId);
    if (sessionRecord === null || sessionRecord.role === "SECONDARY_STANDBY") {
      return;
    }

    if (sessionRecord.role === "SECONDARY_STREAMING") {
      const videoConfig = this.deps.ringBuffer.getVideoConfig();
      if (videoConfig !== null && videoConfig.streamEpoch === streamEpoch) {
        sessionRecord.transport.sendBinary(videoConfig.frameBytes);
      }
      // 仕様 02 §2.2: プライマリがライブ端より 300 ms 以上後方を視聴中の参加では、
      // プライマリ確認済み PTS 付近（キーフレーム境界）から追っかけ配送を開始する。
      const anchorPtsUs = this.deps.session.getPrimaryConfirmedPtsUs(streamEpoch);
      const latestMediaPtsUs = this.deps.ringBuffer.getStats().latestMediaPtsUs;
      if (anchorPtsUs !== null && latestMediaPtsUs !== null) {
        const lagMs = Number(latestMediaPtsUs - anchorPtsUs) / 1_000;
        if (lagMs >= CATCHUP_FLOW_CONSTANTS.secondaryJoinCatchupMinLagMs) {
          const joinEntries = this.deps.ringBuffer
            .sliceFromKeyframe(anchorPtsUs, CATCHUP_FLOW_CONSTANTS.keyframeLookbackMaxMs)
            .filter((entry) => entry.streamEpoch === streamEpoch && entry.mediaType === "video");
          // バックログ配送でも WS 水位を迂回しない（High 超過で停止、Low 回復+キーフレームでライブ経路が復帰）。
          const hysteresis = this.deps.core.hysteresisFor(sessionRecord.id);
          for (const entry of joinEntries) {
            const decision = hysteresis.evaluatePacket(
              "video",
              entry.isKeyframe,
              sessionRecord.transport.getBufferedAmount(),
            );
            if (!decision.send) {
              break;
            }
            sessionRecord.transport.sendBinary(entry.frameBytes);
          }
        }
      }
      return;
    }

    this.sendCurrentConfigsToPrimary(sessionRecord.transport, streamEpoch);
    // 一時切断からの再参加では切断前の古い滞留スナップショットを破棄して 0 から評価する（仕様 03 §2.4）。
    this.deps.core.clearClientBufferSnapshot();

    // 継続引き継ぎ（lastAckPtsUs 保持）ではアイドル条件に関わらず resume catchup を発火する（仕様 03 §2.4 / AC-21）。
    const catchupEntries =
      lastAckPtsUs !== null
        ? this.deps.ringBuffer
            .sliceFromKeyframe(lastAckPtsUs, CATCHUP_FLOW_CONSTANTS.keyframeLookbackMaxMs)
            .filter((entry) => entry.streamEpoch === streamEpoch)
        : [];

    if (catchupEntries.length > 0 && catchupEntries[0] !== undefined) {
      const targetBufferMs = this.deps.settings.getCurrent().stream.targetBufferMs;
      // resumePtsUs は head 間引き後の先頭キーフレーム PTS（再開アンカー）とする。
      const trimCount = calculateCatchupBacklogTrimCount(catchupEntries, targetBufferMs);
      const resumeHead = catchupEntries[trimCount] ?? catchupEntries[0];
      this.deps.core.commit({
        type: "SESSION_ACTIVATED",
        streamEpoch,
        resumeCatchup: {
          targetBufferMs,
          resumePtsUs: Number(resumeHead.ptsUs),
        },
      });
      this.startCatchupDrain(catchupEntries, targetBufferMs);
      return;
    }

    const preview = transitionStreamingState(this.deps.core.state(), {
      type: "SESSION_ACTIVATED",
      streamEpoch,
    });
    if (preview.effects.some((effect) => effect.type === "REQUEST_POWER_RESUME")) {
      this.deps.core.dispatchAsyncLifecycle(() =>
        this.deps.lifecycle.requestExitBufferHold("LIVE_FALLBACK"),
      );
      return;
    }
    this.deps.core.commit({ type: "SESSION_ACTIVATED", streamEpoch });
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4（AC-25 LIVE 輻輳タイムシフト移行）
  startMigrationCatchup(streamEpoch: number, targetBufferMs: number, resumePtsUs: number): void {
    if (this.deps.core.isDisposed()) {
      return;
    }
    const primary = this.deps.session.getPrimaryAuthority();
    if (primary === null) {
      return;
    }
    // クライアントは RESET_PLAYBACK_PIPELINE でデコーダを未構成へ戻すため、再配送前に CONFIG 再送が必須。
    // 古い滞留スナップショットは join 経路と同様に破棄して 0 から評価する。
    this.deps.core.clearClientBufferSnapshot();
    this.sendCurrentConfigsToPrimary(primary.transport, streamEpoch);
    const entries = this.deps.ringBuffer
      .sliceFromKeyframe(BigInt(resumePtsUs), CATCHUP_FLOW_CONSTANTS.keyframeLookbackMaxMs)
      .filter((entry) => entry.streamEpoch === streamEpoch);
    this.startCatchupDrain(entries, targetBufferMs);
    // 後続 LIVE 復帰へ古い droppingGop が残留しないよう当該ソケットのドロップ状態をリセットする。
    this.deps.core.hysteresisFor(primary.id).reset();
  }

  private startCatchupDrain(entries: readonly BufferedMediaEntry[], targetBufferMs: number): void {
    if (this.deps.core.isDisposed()) {
      return;
    }
    this.deps.logger.info("catchup_lifecycle", {
      phase: "start",
      backlogEntries: entries.length,
      targetBufferMs,
    });
    this.deps.catchupPacer.start(
      entries,
      targetBufferMs,
      (entry) => {
        if (this.deps.core.isDisposed()) {
          return false;
        }
        const state = this.deps.core.state();
        if (!isCurrentStreamEpoch(entry.streamEpoch, state.streamEpoch)) {
          return true;
        }
        if (shouldSuppressMediaSend(state)) {
          return false;
        }
        const primary = this.deps.session.getPrimaryAuthority();
        if (primary === null) {
          return false;
        }

        const profile = this.deps.catchupPacer.getFlowProfile();
        if (primary.transport.getBufferedAmount() > profile.socketGuardBytes) {
          this.deps.catchupPacer.recordSocketStall();
          return false;
        }

        const confirmedPtsUs = this.deps.session.getPrimaryConfirmedPtsUs(state.streamEpoch);
        const anchorPtsUs = resolveCatchupFlowAnchorPtsUs(
          confirmedPtsUs,
          this.deps.catchupPacer.getFlowAnchorPtsUs(),
        );
        const clientBuffers = this.deps.core.clientBufferSnapshot(state.streamEpoch);
        const clientBufferedMs =
          clientBuffers === null
            ? null
            : Math.max(clientBuffers.videoBufferedMs, clientBuffers.audioBufferedMs);
        if (
          !evaluateCatchupFlowGate({
            entryPtsUs: entry.ptsUs,
            anchorPtsUs,
            clientBufferedMs,
            effectiveWindowMs: profile.effectiveWindowMs,
          })
        ) {
          return false;
        }

        primary.transport.sendBinary(entry.frameBytes);
        return true;
      },
      () => {
        this.deps.logger.info("catchup_lifecycle", { phase: "drained" });
        this.deps.core.commit({ type: "CATCHUP_DRAINED" });
      },
    );
  }

  private sendCurrentConfigsToPrimary(
    transport: { sendBinary(data: Uint8Array): void },
    streamEpoch: number,
  ): void {
    const videoConfig = this.deps.ringBuffer.getVideoConfig();
    if (videoConfig !== null && videoConfig.streamEpoch === streamEpoch) {
      transport.sendBinary(videoConfig.frameBytes);
    }
    const audioConfig = this.deps.ringBuffer.getAudioConfig();
    if (audioConfig !== null && audioConfig.streamEpoch === streamEpoch) {
      transport.sendBinary(audioConfig.frameBytes);
    }
  }
}
