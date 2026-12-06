import {
  assertNever,
  type ClientBufferingContext,
  type StreamingState,
  selectClientBufferingMode,
} from "@tesroid/shared";
import { audioBacklogPolicyFromBufferingMode } from "./audio-player-state.js";
import type { CatchupVideoQueue, LiveVideoQueue, QueuedVideoFrame } from "./frame-queues.js";
import { sendFeedbackIfDue } from "./playback-feedback.js";
import type { PlaybackRuntimeKernel } from "./playback-kernel.js";
import type { VideoFrameLike } from "./ports.js";
import { derivePreDecodePolicy } from "./pre-decode-queue.js";
import { type LiveEdgeReanchorPolicy, SYNC_CLOCK_CONSTANTS } from "./sync-clock.js";

// 実車の音ズれ・映像停止を切り分けるため、閾値超の事象のみ throttled で送る（仕様 08 §2.2）。
const OBSERVER_AV_DRIFT_TELEMETRY_MS = 150;
const OBSERVER_LONG_WAIT_TELEMETRY_MS = 500;

export type SyncPolicy = "NONE" | "DIRECT_LOW_LATENCY" | "MASTER_CLOCK";

// Spec: docs/specs/04-client-playback-avsync.md#2.3
export function selectSyncPolicy(state: StreamingState): SyncPolicy {
  switch (state.kind) {
    case "STANDBY":
      return "NONE";
    case "INTERACTIVE":
      return "DIRECT_LOW_LATENCY";
    case "LIVE":
    case "CATCHUP":
    case "BUFFER_HOLD":
      return "MASTER_CLOCK";
    default:
      return assertNever(state);
  }
}

// Spec: docs/specs/04-client-playback-avsync.md#2.3 (AC-34 / AC-39)
// ライブエッジ再アンカーは LIVE 用の二次安全網。クライアントバッファ方針 LOW_LATENCY の LIVE 以外
// （CATCHUP / BUFFER_HOLD のタイムシフト中・LOSSLESS の LIVE・INTERACTIVE・STANDBY）では大ドリフトが
// 期待オフセットまたは無欠落保持の前提であり、発火はサーバー配送と競合する（音声側 AudioBacklogPolicy と対称）。
export function selectLiveEdgeReanchorPolicy(
  state: StreamingState,
  ctx: ClientBufferingContext,
): LiveEdgeReanchorPolicy {
  return state.kind === "LIVE" && selectClientBufferingMode(state, ctx) === "LOW_LATENCY"
    ? "ALLOW"
    : "SUPPRESS";
}

function clientBufferingContext(k: PlaybackRuntimeKernel): ClientBufferingContext {
  return {
    hasPrimaryAuthority: k.hasPrimaryAuthority(),
    targetBufferMs: k.targetBufferMs(),
  };
}

export function safeCloseVideoFrame(frame: VideoFrameLike): void {
  try {
    frame.close();
  } catch {
    // Ignore close errors on already-closed browser frames.
  }
}

export function runSyncStep(k: PlaybackRuntimeKernel): void {
  k.cancelRenderTimer();
  const activeQueue = k.activeQueue();
  const syncPolicy = selectSyncPolicy(k.currentStreamingState());
  if (k.isDisposed() || activeQueue === null || syncPolicy === "NONE") {
    return;
  }

  const nowMs = k.clock().nowMs();
  const audioPtsUs = k.audioEnabled() ? k.audioPlayer().getPlaybackPtsUs() : null;
  if (audioPtsUs !== null) {
    k.syncClock().updateLocalAudioClock(audioPtsUs, nowMs);
  }

  if (activeQueue.peek() === null) {
    k.syncClock().notifyVideoQueueEmpty(nowMs, audioPtsUs !== null);
  }
  const jitter = k.syncClock().getJitterState();
  k.audioPlayer().setAdaptiveDelayMs(jitter.adaptiveDelayMs);
  k.audioPlayer().setHoldForVideoBuffering(jitter.isBuffering);
  // backlog 方針はクライアントバッファ方針の純粋射影のみを供給する（scheduler 側に条件分岐を作らない）。
  k.audioPlayer().setBacklogPolicy(
    audioBacklogPolicyFromBufferingMode(
      selectClientBufferingMode(k.currentStreamingState(), clientBufferingContext(k)),
    ),
  );

  if (activeQueue.peek() !== null) {
    switch (syncPolicy) {
      case "DIRECT_LOW_LATENCY":
        stepDirectLowLatency(k, activeQueue, nowMs);
        break;
      case "MASTER_CLOCK":
        stepMasterClockSync(
          k,
          activeQueue,
          nowMs,
          selectLiveEdgeReanchorPolicy(k.currentStreamingState(), clientBufferingContext(k)),
        );
        break;
      default:
        assertNever(syncPolicy);
    }
  }

  // 描画スロットの消費で空きが生じた分だけ pre-decode 滞留を投入する。新 packet を待たず
  // BUFFER_HOLD 中も排水が継続するため、スロット枯渇による再生停止を防ぐ（Plan 003 P3）。
  k.preDecodeQueue().planFeeds(derivePreDecodePolicy(k));

  sendFeedbackIfDue(k, nowMs, audioPtsUs);
}

function stepDirectLowLatency(
  k: PlaybackRuntimeKernel,
  activeQueue: LiveVideoQueue | CatchupVideoQueue,
  nowMs: number,
): void {
  while (activeQueue.getMetrics().count > 1) {
    const older = activeQueue.shift();
    if (older === null) {
      break;
    }
    safeCloseVideoFrame(older.frame);
    k.noteDroppedFrames(1, "direct_latest");
  }

  const latest = activeQueue.peek();
  if (latest === null) {
    return;
  }
  if (latest.streamEpoch !== k.epochGate().getActiveEpoch()) {
    activeQueue.shift();
    safeCloseVideoFrame(latest.frame);
    return;
  }

  const lastRenderedAtMs = k.lastRenderedAtMsValue();
  if (lastRenderedAtMs !== null) {
    const remaining = SYNC_CLOCK_CONSTANTS.minRenderIntervalMs - (nowMs - lastRenderedAtMs);
    if (remaining > 0) {
      k.scheduleRenderTimer(remaining);
      return;
    }
  }

  const item = activeQueue.shift();
  if (item === null) {
    return;
  }
  renderQueuedFrame(k, item, nowMs);
  const master = k.syncClock().getMasterClockSnapshot(nowMs);
  if (master.valid && master.audioPlaybackPtsUs !== null) {
    k.setAvDriftMs(k.syncClock().computeSignedAvDriftMs(item.ptsUs, master.audioPlaybackPtsUs));
  }
}

function stepMasterClockSync(
  k: PlaybackRuntimeKernel,
  activeQueue: LiveVideoQueue | CatchupVideoQueue,
  nowMs: number,
  reanchorPolicy: LiveEdgeReanchorPolicy,
): void {
  while (true) {
    const head = activeQueue.peek();
    if (head === null) {
      break;
    }
    if (head.streamEpoch !== k.epochGate().getActiveEpoch()) {
      activeQueue.shift();
      safeCloseVideoFrame(head.frame);
      continue;
    }

    const evaluation = k.syncClock().evaluateVideoFrame(head.ptsUs, nowMs, reanchorPolicy);
    k.setAvDriftMs(evaluation.signedDriftMs);
    if (Math.abs(evaluation.signedDriftMs) >= OBSERVER_AV_DRIFT_TELEMETRY_MS) {
      const diag = k.syncClock().getDiagnostics(nowMs);
      // 停滞・適応遅延の付帯診断は AC-31 の回復ラッチ判別とキャリブレーションの観測源（仕様 08 AC-09）。
      const jitterState = k.syncClock().getJitterState();
      k.deps.observer?.recordThrottledSync("av_drift", {
        signedDriftMs: Math.round(evaluation.signedDriftMs),
        action: evaluation.action,
        streamingKind: k.currentStreamingState().kind,
        slotCount: activeQueue.getMetrics().count,
        preDecodeCount: k.preDecodeQueue().backlogSize(),
        decodeQueueSize: k.videoDecoder().getDecodeQueueSize(),
        sinceLastRenderMs: diag.sinceLastRenderMs,
        plannedLeadMs: diag.plannedLeadMs,
        drops: k.snapshotDropBreakdown(),
        adaptiveDelayMs: jitterState.adaptiveDelayMs,
        stallCushionMs: jitterState.stallCushionMs,
        videoBuffering: jitterState.isBuffering,
        masterSource: diag.masterSource,
        audioContextState: k.audioPlayer().getAudioContextState(),
      });
    }

    if (evaluation.action === "DROP_LATE") {
      activeQueue.shift();
      safeCloseVideoFrame(head.frame);
      k.noteDroppedFrames(1, "drop_late");
      continue;
    }

    if (evaluation.action === "WAIT") {
      if (evaluation.waitMs >= OBSERVER_LONG_WAIT_TELEMETRY_MS) {
        k.deps.observer?.recordThrottledSync("video_long_wait", {
          waitMs: Math.round(evaluation.waitMs),
          headPtsUs: head.ptsUs,
        });
      }
      k.scheduleRenderTimer(Math.max(1, Math.ceil(evaluation.waitMs)));
      break;
    }

    if (evaluation.action === "REANCHOR_LIVE") {
      // 二次安全網: 音声再生位置をライブ端へ再アンカーし、直後の評価を新アンカー基準の
      // strict 1x 計画連鎖でやり直す（映像・音声の同時再アンカー。仕様 04 §2.3 AC-28）。
      // 音声バックログが無く no-op の場合は従来どおり即評価（AC-04 の無限 WAIT 回避）へ落とす。
      if (k.audioEnabled() && k.audioPlayer().reanchorToLiveTarget(head.ptsUs)) {
        k.syncClock().clearLocalAudioClock();
        continue;
      }
    }

    const item = activeQueue.shift();
    if (item !== null) {
      renderQueuedFrame(k, item, nowMs);
    }
    if (activeQueue.peek() !== null) {
      k.scheduleRenderTimer(SYNC_CLOCK_CONSTANTS.minRenderIntervalMs);
    }
    break;
  }
}

function renderQueuedFrame(k: PlaybackRuntimeKernel, item: QueuedVideoFrame, nowMs: number): void {
  const renderTimeMs = k.renderer().renderFrame(item.frame);
  k.recordFrameRender(nowMs, item.ptsUs, renderTimeMs);
}
