import { describe, expect, it } from "vitest";
import { LegacyResetView, PinAndStatusViews } from "../src/ui/index.js";
import { createHarness } from "./helpers/ui-harness.js";

describe("仕様 07 AC-17 (V0.X 残留データ初期化画面と再起動復帰フロー)", () => {
  it("shows legacy migration screen with touch PIN keypad, submits reset-legacy, polls until server recovers, and transitions to SETUP", async () => {
    const h = createHarness();
    try {
      h.rest.statusResult = {
        ok: true,
        status: 200,
        data: {
          isSetupCompleted: false,
          hasActiveSession: false,
          powerState: "STOPPED",
          consecutiveFailures: 0,
          isLocked: false,
          remainingAttempts: 10,
          locale: "ja-JP",
          legacyDataDetected: true,
          legacyPinRequired: true,
        },
      };

      await h.store.bootstrap();
      expect(h.store.getState().route).toBe("LEGACY_MIGRATION");
      expect(h.statusRoot.querySelector('[data-testid="legacy-migration-screen"]')).not.toBeNull();
      expect(h.statusRoot.querySelector('[data-testid="legacy-keypad"]')).not.toBeNull();

      for (const digit of ["2", "4", "6", "8"]) {
        const keyBtn = h.statusRoot.querySelector(`[data-legacy-key="${digit}"]`);
        expect(keyBtn).not.toBeNull();
        keyBtn?.click();
      }

      // サーバーがリセット後にクリーン状態で復帰するシナリオを準備
      h.rest.statusResult = {
        ok: true,
        status: 200,
        data: {
          isSetupCompleted: false,
          hasActiveSession: false,
          powerState: "STOPPED",
          consecutiveFailures: 0,
          isLocked: false,
          remainingAttempts: 10,
          locale: "ja-JP",
          legacyDataDetected: false,
          legacyPinRequired: false,
        },
      };

      const submitBtn = h.statusRoot.querySelector('[data-action="legacy-reset-submit"]');
      expect(submitBtn).not.toBeNull();
      submitBtn?.click();
      await Promise.resolve();
      await Promise.resolve();

      expect(h.rest.calls).toContain("POST /api/system/reset-legacy");
      expect(h.rest.resetPins).toEqual(["2468"]);
      expect(h.store.getState().route).toBe("RESTARTING");
      expect(h.statusRoot.querySelector('[data-testid="restarting-screen"]')).not.toBeNull();

      h.clock.advanceBy(1_500);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(h.store.getState().route).toBe("SETUP");
    } finally {
      h.dispose();
    }
  });

  it("clears PinAndStatusViews screen-shell on LEGACY_MIGRATION and RESTARTING so LegacyResetView is never occluded", async () => {
    const h = createHarness();
    const legacyHost = h.doc.createElement("div");
    const pinHost = h.doc.createElement("div");
    const legacyView = new LegacyResetView(h.store);
    const pinView = new PinAndStatusViews(h.store);
    legacyView.mount(legacyHost as unknown as HTMLElement);
    pinView.mount(pinHost as unknown as HTMLElement);
    const unsub = h.store.subscribe((next) => {
      legacyView.render(next);
      pinView.render(next);
    });
    try {
      h.rest.statusResult = {
        ok: true,
        status: 200,
        data: {
          isSetupCompleted: false,
          hasActiveSession: false,
          powerState: "STOPPED",
          consecutiveFailures: 0,
          isLocked: false,
          remainingAttempts: 10,
          locale: "ja-JP",
          legacyDataDetected: true,
          legacyPinRequired: false,
        },
      };

      await h.store.bootstrap();
      expect(h.store.getState().route).toBe("LEGACY_MIGRATION");
      expect(pinHost.className).toBe("");
      expect(pinHost.children).toHaveLength(0);
      expect(legacyHost.className).toBe("screen-shell");
      expect(legacyHost.querySelector(".screen-card")).not.toBeNull();

      await h.store.submitLegacyReset();
      expect(h.store.getState().route).toBe("RESTARTING");
      expect(pinHost.className).toBe("");
      expect(pinHost.children).toHaveLength(0);
      expect(legacyHost.className).toBe("screen-shell");
      expect(legacyHost.querySelector(".spinner")).not.toBeNull();
    } finally {
      unsub();
      legacyView.unmount();
      pinView.unmount();
      h.dispose();
    }
  });
});

describe("仕様 07 AC-18 (設定モーダル「一般・配信」タブからの保存データ完全リセット)", () => {
  it("opens touch PIN confirm modal from general tab, submits factory-reset, clears session, and transitions to SETUP after recovery", async () => {
    const h = createHarness({
      initialSession: { token: "tok-1", role: "PRIMARY" },
    });
    try {
      await h.store.bootstrap();
      h.authenticateWs("PRIMARY", h.rest.settingsData, "tok-1");
      h.store.openModal({ kind: "settings", activeTab: "general" });
      await Promise.resolve();

      const resetBtn = h.settingsModalRoot.querySelector('[data-action="settings-factory-reset"]');
      expect(resetBtn).not.toBeNull();
      resetBtn?.click();

      expect(h.store.getState().activeModal).toEqual({ kind: "factory_reset_confirm" });
      expect(
        h.appModalRoot.querySelector('[data-testid="modal-factory_reset_confirm"]'),
      ).not.toBeNull();

      for (const digit of ["4", "3", "2", "1"]) {
        const keyBtn = h.appModalRoot.querySelector(`[data-factory-reset-key="${digit}"]`);
        expect(keyBtn).not.toBeNull();
        keyBtn?.click();
      }

      h.rest.statusResult = {
        ok: true,
        status: 200,
        data: {
          isSetupCompleted: false,
          hasActiveSession: false,
          powerState: "STOPPED",
          consecutiveFailures: 0,
          isLocked: false,
          remainingAttempts: 10,
          locale: "ja-JP",
          legacyDataDetected: false,
          legacyPinRequired: false,
        },
      };

      const executeBtn = h.appModalRoot.querySelector('[data-action="factory-reset-execute"]');
      expect(executeBtn).not.toBeNull();
      executeBtn?.click();
      await Promise.resolve();
      await Promise.resolve();

      expect(h.rest.calls).toContain("POST /api/system/factory-reset");
      expect(h.rest.resetPins).toEqual(["4321"]);
      expect(h.sessionStorage.load()).toBeNull();
      expect(h.store.getState().isAuthenticated).toBe(false);
      expect(h.store.getState().route).toBe("RESTARTING");

      h.clock.advanceBy(1_500);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(h.store.getState().route).toBe("SETUP");
    } finally {
      h.dispose();
    }
  });

  it("blocks duplicate factory-reset submissions on rapid double-tap and keeps RESTARTING errorBanner clean", async () => {
    const h = createHarness({
      initialSession: { token: "tok-1", role: "PRIMARY" },
    });
    try {
      await h.store.bootstrap();
      h.authenticateWs("PRIMARY", h.rest.settingsData, "tok-1");
      h.store.openModal({ kind: "settings", activeTab: "general" });
      await Promise.resolve();

      h.settingsModalRoot.querySelector('[data-action="settings-factory-reset"]')?.click();
      for (const digit of ["4", "3", "2", "1"]) {
        h.appModalRoot.querySelector(`[data-factory-reset-key="${digit}"]`)?.click();
      }

      const deferred: { resolve: (() => void) | null } = { resolve: null };
      const origFactoryReset = h.rest.factoryReset.bind(h.rest);
      h.rest.factoryReset = (pin: string) =>
        new Promise((resolve) => {
          deferred.resolve = () => {
            void origFactoryReset(pin).then(resolve);
          };
        });

      const executeBtn = h.appModalRoot.querySelector('[data-action="factory-reset-execute"]');
      executeBtn?.click();
      // 送信中はボタン無効化され、直後の連打やストア直接呼び出しも 2 回目を送らない
      const disabledBtn = h.appModalRoot.querySelector('[data-action="factory-reset-execute"]');
      expect(disabledBtn?.disabled).toBe(true);
      disabledBtn?.click();
      await h.store.submitFactoryReset("4321");

      deferred.resolve?.();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(h.rest.calls.filter((c) => c === "POST /api/system/factory-reset")).toHaveLength(1);
      expect(h.store.getState().route).toBe("RESTARTING");
      expect(h.store.getState().errorBanner).toBeNull();
    } finally {
      h.dispose();
    }
  });
});
