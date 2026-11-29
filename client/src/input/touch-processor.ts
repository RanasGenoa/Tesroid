import type { TouchFrame } from "@tesroid/shared";
import { type ClientClock, createBrowserClock } from "../transport/ports.js";
import { TouchInputEngine } from "./touch-input-engine.js";
import type { TouchPointerInput } from "./touch-mapping.js";

export { TouchInputEngine } from "./touch-input-engine.js";
export type {
  CanvasRectLike,
  MappedStreamPoint,
  TouchPointerInput,
  TouchStepResult,
} from "./touch-mapping.js";
export { mapCanvasPointToStream } from "./touch-mapping.js";

export interface TouchProcessorCallbacks {
  readonly onTouchFrame: (frame: TouchFrame) => void;
  readonly onUserInteraction: (atMs: number) => void;
}

export interface TouchProcessorOptions {
  readonly clock?: Pick<ClientClock, "nowMs">;
}

interface AttachedDomState {
  readonly canvas: HTMLCanvasElement;
  readonly blurTarget: EventTarget | null;
  readonly onPointerDown: (event: Event) => void;
  readonly onPointerMove: (event: Event) => void;
  readonly onPointerUp: (event: Event) => void;
  readonly onPointerCancel: (event: Event) => void;
  readonly onLostPointerCapture: () => void;
  readonly onWindowBlur: () => void;
}

export class TouchInputProcessor {
  private readonly callbacks: TouchProcessorCallbacks;
  private readonly clock: Pick<ClientClock, "nowMs">;
  private readonly engine = new TouchInputEngine();
  private attached: AttachedDomState | null = null;

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  constructor(callbacks: TouchProcessorCallbacks, options?: TouchProcessorOptions) {
    this.callbacks = callbacks;
    this.clock = options?.clock ?? createBrowserClock();
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  attach(canvas: HTMLCanvasElement): void {
    this.detach();

    const handlePointer = (type: TouchPointerInput["type"], event: Event): void => {
      const pointerEvent = event as PointerEvent;
      const rect = canvas.getBoundingClientRect();
      const result = this.engine.handlePointer(
        {
          type,
          pointerId: pointerEvent.pointerId,
          clientX: pointerEvent.clientX,
          clientY: pointerEvent.clientY,
          button: pointerEvent.button,
          pressure: pointerEvent.pressure,
          atMs: this.clock.nowMs(),
        },
        {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        },
      );

      if (result.acceptedDown) {
        try {
          canvas.setPointerCapture?.(pointerEvent.pointerId);
        } catch {
          // Synthetic pointer events without active DOM capture state can throw safely here.
        }
      } else if (type === "up" || type === "cancel") {
        try {
          if (canvas.hasPointerCapture?.(pointerEvent.pointerId)) {
            canvas.releasePointerCapture?.(pointerEvent.pointerId);
          }
        } catch {
          // Ignore release failures when capture was already lost.
        }
      }

      if (result.userInteractionAtMs !== null) {
        this.callbacks.onUserInteraction(result.userInteractionAtMs);
      }
      for (const frame of result.frames) {
        this.callbacks.onTouchFrame(frame);
      }
    };

    const onPointerDown = (event: Event) => {
      handlePointer("down", event);
    };
    const onPointerMove = (event: Event) => {
      handlePointer("move", event);
    };
    const onPointerUp = (event: Event) => {
      handlePointer("up", event);
    };
    const onPointerCancel = (event: Event) => {
      handlePointer("cancel", event);
    };
    const onLostPointerCapture = () => {
      this.cancelAllTouches();
    };
    const onWindowBlur = () => {
      this.cancelAllTouches();
    };

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerCancel);
    canvas.addEventListener("lostpointercapture", onLostPointerCapture);

    const view = canvas.ownerDocument?.defaultView ?? globalThis;
    const blurTarget = typeof view.addEventListener === "function" ? view : null;
    blurTarget?.addEventListener("blur", onWindowBlur);

    this.attached = {
      canvas,
      blurTarget,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onLostPointerCapture,
      onWindowBlur,
    };
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  detach(): void {
    this.cancelAllTouches();
    if (this.attached === null) {
      return;
    }
    const {
      canvas,
      blurTarget,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onLostPointerCapture,
      onWindowBlur,
    } = this.attached;
    canvas.removeEventListener("pointerdown", onPointerDown);
    canvas.removeEventListener("pointermove", onPointerMove);
    canvas.removeEventListener("pointerup", onPointerUp);
    canvas.removeEventListener("pointercancel", onPointerCancel);
    canvas.removeEventListener("lostpointercapture", onLostPointerCapture);
    blurTarget?.removeEventListener("blur", onWindowBlur);
    this.attached = null;
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  updateStreamDimensions(
    width: number,
    height: number,
    opts?: { readonly dpr?: number; readonly maxSize?: number },
  ): void {
    this.engine.updateStreamDimensions(width, height, opts);
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  cancelAllTouches(): void {
    for (const frame of this.engine.cancelAll()) {
      this.callbacks.onTouchFrame(frame);
    }
  }
}
