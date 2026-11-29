import { type ClientClock, createBrowserClock } from "../transport/ports.js";
import type { Canvas2DContextLike, CanvasElementLike, VideoFrameLike } from "./ports.js";

export class Canvas2DRenderer {
  private readonly clock: ClientClock;
  private canvas: CanvasElementLike | null = null;
  private ctx: Canvas2DContextLike | null = null;

  constructor(clock: ClientClock = createBrowserClock()) {
    this.clock = clock;
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  attach(canvas: CanvasElementLike): void {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  renderFrame(frame: VideoFrameLike): number {
    const startedAtMs = this.clock.nowMs();
    try {
      if (this.canvas !== null && this.ctx !== null) {
        const width = frame.displayWidth > 0 ? frame.displayWidth : frame.codedWidth;
        const height = frame.displayHeight > 0 ? frame.displayHeight : frame.codedHeight;
        if (width > 0 && height > 0) {
          if (this.canvas.width !== width || this.canvas.height !== height) {
            this.canvas.width = width;
            this.canvas.height = height;
          }
          this.ctx.drawImage(frame, 0, 0, width, height);
        }
      }
    } finally {
      try {
        frame.close();
      } catch {
        // Ignore close errors on already-closed browser frames.
      }
    }
    return Math.max(0, this.clock.nowMs() - startedAtMs);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  clear(): void {
    if (this.canvas === null || this.ctx === null) {
      return;
    }
    this.ctx.fillStyle = "#000000";
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.1
  dispose(): void {
    this.canvas = null;
    this.ctx = null;
  }
}
