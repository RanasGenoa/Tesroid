import { computeContainRect, TOUCH_GUARD, type TouchFrame } from "@tesroid/shared";

export interface CanvasRectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface TouchPointerInput {
  readonly type: "down" | "move" | "up" | "cancel";
  readonly pointerId: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly button?: number;
  readonly pressure?: number;
  readonly atMs: number;
}

export interface MappedStreamPoint {
  readonly x: number;
  readonly y: number;
  readonly inside: boolean;
}

export interface TouchStepResult {
  readonly frames: readonly TouchFrame[];
  readonly userInteractionAtMs: number | null;
  readonly acceptedDown: boolean;
}

export const MAX_UINT16 = 0xffff;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

export function encodePressure(pressure: number | undefined): number {
  if (pressure === undefined || !Number.isFinite(pressure) || pressure <= 0) {
    return MAX_UINT16;
  }
  if (pressure <= 1) {
    return clamp(Math.round(pressure * MAX_UINT16), 1, MAX_UINT16);
  }
  return clamp(Math.round(pressure), 1, MAX_UINT16);
}

// Spec: docs/specs/06-browser-input-cdp.md#2.2
export function mapCanvasPointToStream(
  clientX: number,
  clientY: number,
  canvasRect: CanvasRectLike,
  streamWidth: number,
  streamHeight: number,
  isTouchStart: boolean,
): MappedStreamPoint | null {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    !Number.isFinite(canvasRect.left) ||
    !Number.isFinite(canvasRect.top) ||
    !isPositiveFinite(canvasRect.width) ||
    !isPositiveFinite(canvasRect.height) ||
    !isPositiveFinite(streamWidth) ||
    !isPositiveFinite(streamHeight)
  ) {
    return null;
  }

  // Preserve in-car OS swipe-down gesture at the top edge of the screen.
  if (isTouchStart && clientY <= TOUCH_GUARD.topEdgeGuardPx) {
    return null;
  }

  const contain = computeContainRect(
    canvasRect.width,
    canvasRect.height,
    streamWidth,
    streamHeight,
  );
  if (contain.drawWidth <= 0 || contain.drawHeight <= 0) {
    return null;
  }

  const localX = clientX - canvasRect.left;
  const localY = clientY - canvasRect.top;

  const inside =
    localX >= contain.offsetX &&
    localX <= contain.offsetX + contain.drawWidth &&
    localY >= contain.offsetY &&
    localY <= contain.offsetY + contain.drawHeight;

  if (isTouchStart && !inside) {
    return null;
  }

  const x = Math.round(
    clamp(((localX - contain.offsetX) / contain.drawWidth) * streamWidth, 0, streamWidth),
  );
  const y = Math.round(
    clamp(((localY - contain.offsetY) / contain.drawHeight) * streamHeight, 0, streamHeight),
  );

  return { x, y, inside };
}
