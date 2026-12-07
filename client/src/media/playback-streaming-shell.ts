import {
  assertNever,
  isValidStreamEpoch,
  type StreamingEffect,
  type StreamingEvent,
  selectQueueKind,
  transitionStreamingState,
} from "@tesroid/shared";
import { cancelFeedbackTimer, ensureFeedbackTimer } from "./playback-feedback.js";
import type { PlaybackRuntimeKernel } from "./playback-kernel.js";

// Spec: docs/specs/04-client-playback-avsync.md#2.3
export function dispatchStreamingEvent(k: PlaybackRuntimeKernel, event: StreamingEvent): void {
  if (k.isDisposed()) {
    return;
  }
  const prevQueueKind = selectQueueKind(k.currentStreamingState());
  const { nextState, effects } = transitionStreamingState(k.currentStreamingState(), event);
  k.setStreamingState(nextState);

  for (const effect of effects) {
    executeStreamingEffect(k, effect);
  }

  const nextQueueKind = selectQueueKind(nextState);
  switch (nextQueueKind) {
    case "NONE":
      k.resetPipelinesForEpoch(nextState.streamEpoch);
      cancelFeedbackTimer(k);
      break;
    case "LIVE":
      // LIVE 復帰の live-jump flush は FLUSH_CATCHUP_QUEUE 効果（単一経路）で完了済み。ここはフィードバック送信の武装のみ。
      ensureFeedbackTimer(k);
      break;
    case "CATCHUP":
      if (prevQueueKind !== "CATCHUP") {
        k.liveQueue().clearAndCloseAll();
      }
      ensureFeedbackTimer(k);
      break;
    default:
      assertNever(nextQueueKind);
  }

  if (nextState.streamEpoch > k.epochGate().getActiveEpoch()) {
    k.applyEpochReset(nextState.streamEpoch);
  }

  if (nextQueueKind !== "NONE") {
    k.runSyncStep();
  }
}

// Spec: docs/specs/04-client-playback-avsync.md#2.1
export function resetForNewEpoch(k: PlaybackRuntimeKernel, newStreamEpoch: number): void {
  if (
    k.isDisposed() ||
    !isValidStreamEpoch(newStreamEpoch) ||
    newStreamEpoch < k.epochGate().getActiveEpoch()
  ) {
    return;
  }

  if (k.currentStreamingState().kind === "STANDBY") {
    k.syncStreamingStateEpoch(newStreamEpoch);
    k.applyEpochReset(newStreamEpoch);
    return;
  }

  dispatchStreamingEvent(k, { type: "STREAM_RESET", newStreamEpoch });
}

// Spec: docs/specs/04-client-playback-avsync.md#2.1 (AC-41: サーバー再起動跨ぎ等の認証確立時リベースライン)
export function rebaselineEpoch(k: PlaybackRuntimeKernel, newStreamEpoch: number): void {
  if (k.isDisposed() || !isValidStreamEpoch(newStreamEpoch)) {
    return;
  }
  cancelInteractionTimer(k);
  k.setStreamingState({
    ...k.currentStreamingState(),
    streamEpoch: newStreamEpoch,
  });
  k.epochGate().rebaselineToEpoch(newStreamEpoch);
  k.resetPipelinesForEpoch(newStreamEpoch, { rebaseline: true });
}

function executeStreamingEffect(k: PlaybackRuntimeKernel, effect: StreamingEffect): void {
  switch (effect.type) {
    case "FLUSH_CATCHUP_QUEUE": {
      // 仕様 04 §2.1・AC-13: live-jump は圧縮蓄積層を最新キーフレームへジャンプし、
      // ジャンプ目標より後方のデコード済みフレームは描画スロットからあわせて破棄する（旧 GOP を LIVE へ継承しない）。
      const { dropped: droppedCompressed, jumpTargetPtsUs } = k.preDecodeQueue().liveJump();
      if (droppedCompressed > 0) {
        k.noteDroppedFrames(droppedCompressed, "live_jump");
      }
      let jumpTarget = jumpTargetPtsUs;
      if (jumpTarget === null && selectQueueKind(k.currentStreamingState()) === "LIVE") {
        // 仕様 04 §2.1 / AC-22（スロット層フォールバック）: 圧縮蓄積が空/キーフレーム無しで planFeeds が排出済みの場合、
        // 目標を描画スロット層の最新キーフレームから取り、その GOP 以降を LIVE キューへ継承する。
        const slot = k.catchupQueue().liveJumpToLatestKeyframe();
        if (slot.dropped > 0) {
          k.noteDroppedFrames(slot.dropped, "live_jump");
        }
        jumpTarget = slot.jumpTargetPtsUs;
        for (
          let carried = k.catchupQueue().shift();
          carried !== null;
          carried = k.catchupQueue().shift()
        ) {
          k.liveQueue().push(carried);
        }
      } else {
        const droppedSlots = k.catchupQueue().getMetrics().count;
        k.catchupQueue().clearAndCloseAll();
        if (droppedSlots > 0) {
          k.noteDroppedFrames(droppedSlots, "live_jump");
        }
      }
      // 仕様 04 §2.2・AC-22: 音声は映像と同一ジャンプ目標へ同時追従する（旧音声バックログを LIVE へ継承しない）。
      // 旧再生位置の音声アンカーは即無効化し、外挿残留による偽 WAIT/REANCHOR_LIVE を防ぐ（REANCHOR_LIVE と対称）。
      if (jumpTarget !== null) {
        k.audioPlayer().jumpToLive(jumpTarget);
        k.syncClock().clearLocalAudioClock();
      }
      break;
    }
    case "RESET_PLAYBACK_PIPELINE":
      // 仕様 04 AC-18: epoch は進めず、同一 epoch のままパイプラインのみ再初期化する。
      k.resetPipelinesForEpoch(k.currentStreamingState().streamEpoch);
      break;
    case "START_CATCHUP_PACER":
      // サーバー側限定効果: クライアント側のタイムシフト移行は RESET_PLAYBACK_PIPELINE と
      // キュー種別分岐で完了済みであり、クライアントでは実行処理を持たない（Spec 03 AC-25）。
      break;
    case "ADVANCE_EPOCH_AND_RESET":
      k.applyEpochReset(effect.streamEpoch);
      break;
    case "ARM_INTERACTION_TIMER":
      armInteractionTimer(k, effect.delayMs);
      break;
    case "CANCEL_INTERACTION_TIMER":
      cancelInteractionTimer(k);
      break;
    case "REQUEST_POWER_HOLD":
    case "REQUEST_POWER_RESUME":
    case "ENTER_LIVE_HYSTERESIS":
      break;
    case "BROADCAST_STATE":
      k.deps.onStateChange?.(k.currentStreamingState());
      break;
    default:
      assertNever(effect);
  }
}

// Spec: docs/specs/04-client-playback-avsync.md#2.3（最終タッチから 4,000 ms 経過で LIVE 復帰）。
export function armInteractionTimer(k: PlaybackRuntimeKernel, delayMs: number): void {
  cancelInteractionTimer(k);
  k.setInteractionTimerHandle(
    k.clock().setTimeout(() => {
      k.setInteractionTimerHandle(null);
      dispatchStreamingEvent(k, { type: "INTERACTION_TIMEOUT" });
    }, delayMs),
  );
}

export function cancelInteractionTimer(k: PlaybackRuntimeKernel): void {
  const handle = k.interactionTimerHandle();
  if (handle !== null) {
    k.clock().clearTimeout(handle);
    k.setInteractionTimerHandle(null);
  }
}
