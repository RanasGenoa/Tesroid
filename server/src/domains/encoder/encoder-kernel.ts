import type { AlignedDimensions, StreamSettings } from "@tesroid/shared";
import type { Clock, ManagedProcess, ProcessRunner } from "../../infra/index.js";
import { ENCODER_WATCHDOG_CONSTANTS } from "./gpu-detector.js";
import type { EncodedMediaPacket } from "./ports.js";

// Phase 6B 裁定 4: スライス間は kernel の狭い context 契約経由のみで参照し、スライス間の直接 import を禁止する。
export interface LifecycleGates {
  intentionallyStopped(): boolean;
  pausedForHold(): boolean;
}

export interface VideoFacadeHooks {
  requestVideoRestart(): Promise<void>;
  currentPlan(): EncodePlan;
  commitDimensions(capture: AlignedDimensions, encode: AlignedDimensions): void;
}

export type PacketEmitter = (packet: EncodedMediaPacket) => void;

// Spec: docs/specs/05-encoder-gpu.md#2.1
// SIGTERM → sigtermGraceMs 超過で SIGKILL へエスカレーションする単一の停止経路。
export async function terminateEncoderProcess(
  processRunner: ProcessRunner,
  proc: ManagedProcess | null,
): Promise<void> {
  if (proc === null) {
    return;
  }
  try {
    await processRunner.terminateWithEscalation(proc, ENCODER_WATCHDOG_CONSTANTS.sigtermGraceMs);
  } catch {
    // Ignore teardown errors when process already exited.
  }
}

export interface EncodePlan {
  readonly capture: AlignedDimensions;
  readonly encode: AlignedDimensions;
  readonly effectiveSettings: StreamSettings;
}

export function waitClockMs(clock: Clock, delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    clock.setTimeout(resolve, delayMs);
  });
}
