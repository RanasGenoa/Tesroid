import { alignLayoutDimensions, TOUCH_ACTION, TOUCH_GUARD, type TouchFrame } from "@tesroid/shared";
import {
  type CanvasRectLike,
  clamp,
  encodePressure,
  isPositiveFinite,
  MAX_UINT16,
  mapCanvasPointToStream,
  type TouchPointerInput,
  type TouchStepResult,
} from "./touch-mapping.js";

interface TrackedPointer {
  readonly pointerId: number;
  readonly startLocalX: number;
  readonly startLocalY: number;
  x: number;
  y: number;
  slopPassed: boolean;
}

interface TapSnapshot {
  readonly localX: number;
  readonly localY: number;
  readonly atMs: number;
}

export class TouchInputEngine {
  private streamWidth = 0;
  private streamHeight = 0;
  private readonly activePointers = new Map<number, TrackedPointer>();
  private lastTapUp: TapSnapshot | null = null;

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  // opts 指定時は共有 alignLayoutDimensions で有効レイアウト寸法を算出し、その空間へ正規化する（サーバーと同じ関数で構成的一致）。
  updateStreamDimensions(
    width: number,
    height: number,
    opts?: { readonly dpr?: number; readonly maxSize?: number },
  ): void {
    if (!isPositiveFinite(width) || !isPositiveFinite(height)) {
      this.streamWidth = 0;
      this.streamHeight = 0;
      return;
    }
    const effective =
      opts === undefined
        ? { width, height }
        : alignLayoutDimensions({ width, height, dpr: opts.dpr, maxSize: opts.maxSize });
    this.streamWidth = clamp(Math.round(effective.width), 1, MAX_UINT16);
    this.streamHeight = clamp(Math.round(effective.height), 1, MAX_UINT16);
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  handlePointer(input: TouchPointerInput, canvasRect: CanvasRectLike): TouchStepResult {
    if (!isPositiveFinite(this.streamWidth) || !isPositiveFinite(this.streamHeight)) {
      return { frames: [], userInteractionAtMs: null, acceptedDown: false };
    }

    switch (input.type) {
      case "down":
        return this.handleDown(input, canvasRect);
      case "move":
        return this.handleMove(input, canvasRect);
      case "up":
        return this.handleUp(input, canvasRect);
      case "cancel":
        return this.handleCancel(input);
    }
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  cancelAll(): readonly TouchFrame[] {
    if (this.activePointers.size === 0) {
      this.lastTapUp = null;
      return [];
    }
    const frames: TouchFrame[] = [];
    for (const pointer of this.activePointers.values()) {
      frames.push(
        this.buildFrame(TOUCH_ACTION.CANCEL, pointer.pointerId, pointer.x, pointer.y, 0, 0),
      );
    }
    this.activePointers.clear();
    this.lastTapUp = null;
    return frames;
  }

  private handleDown(input: TouchPointerInput, canvasRect: CanvasRectLike): TouchStepResult {
    if (input.button !== undefined && input.button !== 0) {
      return { frames: [], userInteractionAtMs: null, acceptedDown: false };
    }

    const mapped = mapCanvasPointToStream(
      input.clientX,
      input.clientY,
      canvasRect,
      this.streamWidth,
      this.streamHeight,
      true,
    );
    if (mapped === null) {
      return { frames: [], userInteractionAtMs: null, acceptedDown: false };
    }

    const localX = input.clientX - canvasRect.left;
    const localY = input.clientY - canvasRect.top;

    if (this.activePointers.size === 0 && this.lastTapUp !== null) {
      const elapsed = input.atMs - this.lastTapUp.atMs;
      const dist = Math.hypot(localX - this.lastTapUp.localX, localY - this.lastTapUp.localY);
      if (
        elapsed >= 0 &&
        elapsed < TOUCH_GUARD.clientDebounceMs &&
        dist <= TOUCH_GUARD.clientDebounceRadiusPx
      ) {
        return { frames: [], userInteractionAtMs: null, acceptedDown: false };
      }
    }

    const isAdditionalPointer = this.activePointers.size > 0;
    if (isAdditionalPointer) {
      for (const existing of this.activePointers.values()) {
        existing.slopPassed = true;
      }
    }
    this.lastTapUp = null;

    this.activePointers.set(input.pointerId, {
      pointerId: input.pointerId,
      startLocalX: localX,
      startLocalY: localY,
      x: mapped.x,
      y: mapped.y,
      slopPassed: isAdditionalPointer,
    });

    const action = isAdditionalPointer ? TOUCH_ACTION.POINTER_DOWN : TOUCH_ACTION.DOWN;
    const frame = this.buildFrame(
      action,
      input.pointerId,
      mapped.x,
      mapped.y,
      encodePressure(input.pressure),
      1,
    );
    return { frames: [frame], userInteractionAtMs: input.atMs, acceptedDown: true };
  }

  private handleMove(input: TouchPointerInput, canvasRect: CanvasRectLike): TouchStepResult {
    const pointer = this.activePointers.get(input.pointerId);
    if (pointer === undefined) {
      return { frames: [], userInteractionAtMs: null, acceptedDown: false };
    }

    const mapped = mapCanvasPointToStream(
      input.clientX,
      input.clientY,
      canvasRect,
      this.streamWidth,
      this.streamHeight,
      false,
    );
    if (mapped === null) {
      return { frames: [], userInteractionAtMs: null, acceptedDown: false };
    }

    const localX = input.clientX - canvasRect.left;
    const localY = input.clientY - canvasRect.top;

    if (!pointer.slopPassed && this.activePointers.size === 1) {
      const dist = Math.hypot(localX - pointer.startLocalX, localY - pointer.startLocalY);
      if (dist <= TOUCH_GUARD.clientSlopPx) {
        return { frames: [], userInteractionAtMs: null, acceptedDown: false };
      }
      pointer.slopPassed = true;
    }

    pointer.x = mapped.x;
    pointer.y = mapped.y;

    const frame = this.buildFrame(
      TOUCH_ACTION.MOVE,
      input.pointerId,
      mapped.x,
      mapped.y,
      encodePressure(input.pressure),
      1,
    );
    return { frames: [frame], userInteractionAtMs: input.atMs, acceptedDown: false };
  }

  private handleUp(input: TouchPointerInput, canvasRect: CanvasRectLike): TouchStepResult {
    const pointer = this.activePointers.get(input.pointerId);
    if (pointer === undefined) {
      return { frames: [], userInteractionAtMs: null, acceptedDown: false };
    }

    const mapped = mapCanvasPointToStream(
      input.clientX,
      input.clientY,
      canvasRect,
      this.streamWidth,
      this.streamHeight,
      false,
    );
    const x = mapped?.x ?? pointer.x;
    const y = mapped?.y ?? pointer.y;

    const isLast = this.activePointers.size === 1;
    const wasSingleTap = isLast && !pointer.slopPassed;
    this.activePointers.delete(input.pointerId);

    if (wasSingleTap) {
      this.lastTapUp = {
        localX: input.clientX - canvasRect.left,
        localY: input.clientY - canvasRect.top,
        atMs: input.atMs,
      };
    } else if (isLast) {
      this.lastTapUp = null;
    }

    const action = isLast ? TOUCH_ACTION.UP : TOUCH_ACTION.POINTER_UP;
    const frame = this.buildFrame(action, input.pointerId, x, y, 0, 0);
    return { frames: [frame], userInteractionAtMs: input.atMs, acceptedDown: false };
  }

  private handleCancel(input: TouchPointerInput): TouchStepResult {
    const pointer = this.activePointers.get(input.pointerId);
    if (pointer === undefined) {
      return { frames: [], userInteractionAtMs: null, acceptedDown: false };
    }
    this.activePointers.delete(input.pointerId);
    if (this.activePointers.size === 0) {
      this.lastTapUp = null;
    }
    const frame = this.buildFrame(TOUCH_ACTION.CANCEL, input.pointerId, pointer.x, pointer.y, 0, 0);
    return { frames: [frame], userInteractionAtMs: null, acceptedDown: false };
  }

  private buildFrame(
    action: TouchFrame["action"],
    pointerId: number,
    x: number,
    y: number,
    pressure: number,
    buttons: number,
  ): TouchFrame {
    return {
      action,
      pointerId: BigInt(Math.trunc(pointerId)),
      x,
      y,
      screenWidth: this.streamWidth,
      screenHeight: this.streamHeight,
      pressure,
      actionButton: 0,
      buttons,
    };
  }
}
