// リサイズ デバウンスと寸法報告の所有スライス（docs/domain/streaming.md §7 裁定 4）。
// 寸法ポリシー側（デバウンス・maxSize 変更時の再アライン）は app に残留し、後段の
// clear + epoch advance + reconfigure + stream reset は裁定 1 と同一の saga 経路として本モジュールが実行する。
import {
  type AlignedDimensions,
  alignLayoutDimensions,
  clampAlignedDimensions,
  PROTOCOL_TIMING,
} from "@tesroid/shared";
import type { BrowserControlPort } from "../domains/browser/ports.js";
import type { EncoderControlPort } from "../domains/encoder/ports.js";
import type { SessionServicePort } from "../domains/session/ports.js";
import type { StreamingControlPort } from "../domains/streaming/ports.js";
import type { Clock, TimerHandle } from "../infra/index.js";

export interface ResizeControllerDeps {
  readonly clock: Clock;
  readonly browser: BrowserControlPort;
  readonly encoder: EncoderControlPort;
  readonly streaming: StreamingControlPort;
  readonly session: SessionServicePort;
}

export class ResizeController {
  private timer: TimerHandle | null = null;
  private pendingResize: AlignedDimensions | null = null;
  private resizeQueue: Promise<void> = Promise.resolve();
  // Spec: docs/specs/05-encoder-gpu.md#2.3 — maxSize 変更時に同一の共有関数で再アラインするため生の報告値を保持する。
  private lastRawViewport: {
    readonly width: number;
    readonly height: number;
    readonly dpr: number | undefined;
  } | null = null;

  constructor(private readonly deps: ResizeControllerDeps) {}

  /** WS RESIZE フレームから報告された生寸法を保持する（maxSize 再アラインの基準点）。 */
  recordRawViewport(width: number, height: number, dprX100: number): void {
    this.lastRawViewport = {
      width,
      height,
      dpr: dprX100 > 0 ? dprX100 / 100 : undefined,
    };
  }

  alignReported(
    width: number,
    height: number,
    dprX100: number,
    maxSize: number,
  ): AlignedDimensions {
    return alignLayoutDimensions({
      width,
      height,
      dpr: dprX100 > 0 ? dprX100 / 100 : undefined,
      maxSize,
    });
  }

  schedule(aligned: AlignedDimensions): void {
    this.pendingResize = aligned;
    if (this.timer !== null) {
      this.deps.clock.clearTimeout(this.timer);
    }
    this.timer = this.deps.clock.setTimeout(() => {
      this.timer = null;
      const next = this.pendingResize;
      this.pendingResize = null;
      if (next !== null) {
        void this.enqueue(next).catch(() => undefined);
      }
    }, PROTOCOL_TIMING.serverResizeDebounceMs);
  }

  // Spec 05 §2.3: maxSize 更新は次のクライアントリサイズを待たず、仮想ブラウザとエンコーダの両寸法へ即反映する。
  async realignToMaxSize(maxSize: number): Promise<void> {
    const aligned =
      this.lastRawViewport !== null
        ? alignLayoutDimensions({
            width: this.lastRawViewport.width,
            height: this.lastRawViewport.height,
            dpr: this.lastRawViewport.dpr,
            maxSize,
          })
        : clampAlignedDimensions(this.deps.browser.getCurrentViewport(), maxSize);
    await this.enqueue(aligned);
  }

  private enqueue(aligned: AlignedDimensions): Promise<void> {
    const run = this.resizeQueue.then(async () => {
      await this.deps.browser.resizeViewport(aligned);
      this.deps.streaming.clearBufferAndQueues();
      const newEpoch = this.deps.encoder.advanceEpochAndResetClock();
      this.deps.session.clearPrimaryFeedback();
      await this.deps.encoder.reconfigureDimensions(aligned);
      this.deps.streaming.handleStreamReset(newEpoch);
    });
    this.resizeQueue = run.catch(() => undefined);
    return run;
  }

  cancel(): void {
    if (this.timer !== null) {
      this.deps.clock.clearTimeout(this.timer);
      this.timer = null;
    }
    this.pendingResize = null;
  }
}
