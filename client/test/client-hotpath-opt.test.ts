import { describe, expect, it } from "vitest";
import { TouchInputProcessor } from "../src/input/touch-processor.js";
import { createInitialAppState, reduceAppState } from "../src/state/app-state.js";

describe("仕様 06 AC-02 タッチ座標変換の矩形キャッシュ（Layout Thrashing 回避）", () => {
  it("TouchInputProcessor は pointermove 連続発火で getBoundingClientRect を再呼び出しせず、invalidateRect 後に再取得する", () => {
    let rectCalls = 0;
    const listeners = new Map<string, Set<(event: Event) => void>>();
    const fakeCanvas = {
      getBoundingClientRect: () => {
        rectCalls += 1;
        return { left: 0, top: 0, width: 1000, height: 500 };
      },
      addEventListener: (type: string, fn: (event: Event) => void) => {
        let set = listeners.get(type);
        if (set === undefined) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: (event: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
      setPointerCapture: () => {},
      hasPointerCapture: () => false,
      releasePointerCapture: () => {},
    } as unknown as HTMLCanvasElement;

    const processor = new TouchInputProcessor({
      onTouchFrame: () => {},
      onUserInteraction: () => {},
    });
    processor.attach(fakeCanvas);

    const dispatch = (type: string, clientX: number, clientY: number) => {
      const event = {
        pointerId: 1,
        clientX,
        clientY,
        button: 0,
        pressure: 0.5,
      } as unknown as Event;
      for (const fn of listeners.get(type) ?? []) {
        fn(event);
      }
    };

    dispatch("pointerdown", 100, 100);
    dispatch("pointermove", 120, 110);
    dispatch("pointermove", 140, 120);
    dispatch("pointermove", 160, 130);
    dispatch("pointerup", 160, 130);
    expect(rectCalls).toBe(1);

    processor.invalidateRect();
    dispatch("pointerdown", 200, 200);
    expect(rectCalls).toBe(2);

    processor.detach();
  });
});

describe("仕様 07 AC-02 HUD テレメトリ更新の同値ショートサーキット", () => {
  it("reduceAppState の UPDATE_HUD_TELEMETRY は同値パッチで同一 AppState 参照を返す", () => {
    const base = createInitialAppState();
    const updated = reduceAppState(base, {
      type: "UPDATE_HUD_TELEMETRY",
      patch: { rttMs: 25, renderedFps: 30, signalLevel: "good" },
    });
    expect(updated).not.toBe(base);

    const same = reduceAppState(updated, {
      type: "UPDATE_HUD_TELEMETRY",
      patch: { rttMs: 25, renderedFps: 30, signalLevel: "good" },
    });
    expect(same).toBe(updated);
  });
});
