// app 層の薄い saga（docs/domain/streaming.md §7 裁定 1: `resetDualEncoderPipeline` は app 残留）。
// encoder / streaming / session / power を跨ぐ実行順のみを正典順序で実行し、遷移条件は評価しない。
import type { PowerActionResult } from "@tesroid/shared";
import type { EncoderControlPort } from "../domains/encoder/ports.js";
import type { PowerControllerPort } from "../domains/power/ports.js";
import type { SessionServicePort } from "../domains/session/ports.js";
import type { StreamingControlPort } from "../domains/streaming/ports.js";

export interface AppSagaDeps {
  readonly encoder: EncoderControlPort;
  readonly streaming: StreamingControlPort;
  readonly session: SessionServicePort;
  readonly power: PowerControllerPort;
}

export class AppSagas {
  constructor(private readonly deps: AppSagaDeps) {}

  async resetDualEncoderPipeline(): Promise<number> {
    await this.deps.encoder.stopAll();
    this.deps.encoder.clearTimelineComp();
    this.deps.streaming.clearBufferAndQueues();
    const newEpoch = this.deps.encoder.advanceEpochAndResetClock();
    this.deps.session.clearPrimaryFeedback();
    await this.deps.encoder.ensureDualRunning();
    return newEpoch;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.5
  async resetStream(): Promise<PowerActionResult> {
    const state = this.deps.power.getStatus().state;
    if (state === "BUFFER_HOLD") {
      return this.deps.power.exitBufferHold("RESET");
    }
    if (state === "STOPPED" || state === "SLEEP_PAUSED") {
      return this.deps.power.ensureActive();
    }

    const newEpoch = await this.resetDualEncoderPipeline();
    this.deps.streaming.handleStreamReset(newEpoch);
    this.deps.encoder.reemitCachedAudioConfig();
    const nextState = this.deps.power.getStatus().state;
    // 裁定 1 の薄いハンドラ: PowerActionResult 組立と電源状態ブロードキャストはこの saga ハンドラのみ。
    this.deps.streaming.broadcastPowerState(nextState, newEpoch);
    return {
      ok: true,
      state: nextState,
      streamEpoch: newEpoch,
    };
  }
}
