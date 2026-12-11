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
import type { PowerControllerPort } from "../domains/power/ports.js";
import type { SessionServicePort } from "../domains/session/ports.js";
import type { StreamingControlPort } from "../domains/streaming/ports.js";
import type { Clock, TimerHandle } from "../infra/index.js";

export interface ResizeControllerDeps {
  readonly clock: Clock;
  readonly browser: BrowserControlPort;
  readonly encoder: EncoderControlPort;
  readonly streaming: StreamingControlPort;
  readonly session: SessionServicePort;
  readonly power: PowerControllerPort;
}

export class ResizeController {
  private timer: TimerHandle | null = null;
  private pendingResize: AlignedDimensions | null = null;
  private resizeQueue: Promise<void> = Promise.resolve();
  // 直近適用済み寸法（仕様 03 §2.4・エッジケース 6: 同寸法 RESIZE 再送の no-op 判定の基準点）。
  private lastAppliedDimensions: AlignedDimensions | null = null;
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
  // 実際に寸法再構成を実行した場合 true、同寸法 no-op だった場合 false を返す（Spec 05 AC-13）。
  async realignToMaxSize(maxSize: number): Promise<boolean> {
    // 旧 maxSize で計算済みの保留デバウンスによる後追い上書きを防ぐ（仕様 10 AC-08）。
    this.cancel();
    const aligned =
      this.lastRawViewport !== null
        ? alignLayoutDimensions({
            width: this.lastRawViewport.width,
            height: this.lastRawViewport.height,
            dpr: this.lastRawViewport.dpr,
            maxSize,
          })
        : clampAlignedDimensions(this.deps.browser.getCurrentViewport(), maxSize);
    return this.enqueue(aligned);
  }

  private enqueue(aligned: AlignedDimensions): Promise<boolean> {
    const run = this.resizeQueue.then(async (): Promise<boolean> => {
      // ページリロード・再認証後の初期化で同一寸法の RESIZE が再送されても世代進行・リング消去を行わない（仕様 03 §2.4）。
      // 判定は直列キュー内で確定値に対して行う（進行中のリサイズとの競合で最新寸法を取りこぼさない）。
      if (
        this.lastAppliedDimensions !== null &&
        this.lastAppliedDimensions.width === aligned.width &&
        this.lastAppliedDimensions.height === aligned.height
      ) {
        return false;
      }
      await this.deps.browser.resizeViewport(aligned);
      // 非 ACTIVE（BUFFER_HOLD / SLEEP_PAUSED 等）中は epoch 進行や STREAM_RESET を行わず、
      // ブラウザ・エンコーダの保持寸法のみ更新して電源／ストリーミング状態の乖離を防ぐ（仕様 10 AC-08）。
      if (this.deps.power.getStatus().state === "ACTIVE") {
        const newEpoch = this.deps.encoder.advanceEpochAndResetClock();
        this.deps.session.clearPrimaryFeedback();
        this.deps.streaming.handleStreamReset(newEpoch);
      }
      await this.deps.encoder.reconfigureDimensions(aligned);
      this.lastAppliedDimensions = aligned;
      return true;
    });
    this.resizeQueue = run.then(
      () => undefined,
      () => undefined,
    );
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
