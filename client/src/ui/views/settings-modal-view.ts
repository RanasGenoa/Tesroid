import { type EncoderBackend, isValidPin, type SettingsUpdateInput } from "@tesroid/shared";
import {
  type AppState,
  type AppStore,
  isSecondaryReadOnlyRole,
  type SettingsTabId,
} from "../../state/index.js";
import { el, getDoc } from "../dom.js";
import { ICONS, svgSpan } from "../icons.js";
import { showToast } from "../toast-view.js";
import { type PickerValue, TouchPickerHost, type TouchPickerOption } from "../touch-picker.js";
import {
  type BrowserTabState,
  createBrowserTabState,
  renderBrowserTab,
  resetBrowserTabState,
} from "./settings/browser-tab.js";
import {
  defaultPollingClock,
  type SettingsPollingClock,
  type SettingsPollingTimerHandle,
} from "./settings/clock.js";
import type { SettingsTabContext } from "./settings/context.js";
import { createDraftFromState, type GeneralDraft } from "./settings/draft.js";
import {
  createGeneralTabState,
  type GeneralTabState,
  renderGeneralTab,
  resetGeneralTabState,
} from "./settings/general-tab.js";
import {
  createMetricsTabState,
  type MetricsTabState,
  renderMetricsTab,
  resetMetricsTabState,
} from "./settings/metrics-tab.js";

export type {
  SettingsPollingClock,
  SettingsPollingTimerHandle,
} from "./settings/clock.js";

export interface SettingsModalViewOptions {
  readonly clock?: SettingsPollingClock;
}

const HEALTH_POLL_INTERVAL_MS = 5_000;
const METRICS_POLL_INTERVAL_MS = 3_000;

export class SettingsModalView {
  private readonly store: AppStore;
  private readonly clock: SettingsPollingClock;
  private container: HTMLElement | null = null;
  private healthTimer: SettingsPollingTimerHandle | null = null;
  private metricsTimer: SettingsPollingTimerHandle | null = null;

  private wasOpen = false;
  private lastTab: SettingsTabId | null = null;
  private lastRenderKey: string | null = null;
  private forceRerender = false;
  private lastSyncedSettings: AppState["settings"] = null;
  private lastSyncedBackend: EncoderBackend | null = null;
  private generalDraft: GeneralDraft | null = null;
  private readonly browserTabState: BrowserTabState = createBrowserTabState();
  private readonly generalTabState: GeneralTabState = createGeneralTabState();
  private readonly metricsTabState: MetricsTabState = createMetricsTabState();
  private readonly pickerHost = new TouchPickerHost();

  // Spec: docs/specs/07-ui-hud-settings.md#2.4
  constructor(store: AppStore, options?: SettingsModalViewOptions) {
    this.store = store;
    this.clock = options?.clock ?? defaultPollingClock();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.4
  mount(container: HTMLElement): void {
    this.container = container;
    this.lastRenderKey = null;
    this.render(this.store.getState());
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.4
  unmount(): void {
    this.stopPolling();
    this.pickerHost.dismiss();
    if (this.container !== null) {
      this.container.replaceChildren();
    }
    this.lastRenderKey = null;
    this.container = null;
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.4
  render(state: AppState): void {
    if (this.container === null) {
      return;
    }

    if (state.activeModal.kind !== "settings") {
      if (this.wasOpen) {
        this.wasOpen = false;
        this.lastTab = null;
        this.lastRenderKey = null;
        this.stopPolling();
        this.resetTransientUiState();
      }
      if (this.container.children.length > 0) {
        this.container.replaceChildren();
      }
      return;
    }

    const activeTab = state.activeModal.activeTab;
    const justOpened = !this.wasOpen;
    const sameTab = this.lastTab === activeTab;
    this.wasOpen = true;

    const currentBackend = state.health?.encoder.backend ?? null;
    if (
      justOpened ||
      this.generalDraft === null ||
      this.lastSyncedSettings !== state.settings ||
      (currentBackend !== null && this.lastSyncedBackend !== currentBackend)
    ) {
      this.lastSyncedSettings = state.settings;
      this.lastSyncedBackend = currentBackend;
      if (justOpened || this.lastSyncedSettings === state.settings) {
        const preservedPin = this.generalDraft?.pin ?? "";
        this.generalDraft = createDraftFromState(state);
        if (this.generalDraft !== null && !justOpened) {
          this.generalDraft.pin = preservedPin;
        }
      }
    }

    this.ensureHealthPolling();
    if (activeTab === "metrics") {
      if (this.lastTab !== "metrics") {
        void this.store.fetchMetricsSummary();
      }
      this.ensureMetricsPolling();
    } else {
      this.stopMetricsPolling();
    }
    this.lastTab = activeTab;

    // 1 秒周期の HUD テレメトリ更新など無関係な state 変化では DOM を再構築せず、
    // 設定モーダル内のスクロール位置とフォーカス中入力欄を維持する。
    const renderKey = this.computeRenderKey(state, activeTab);
    if (!justOpened && !this.forceRerender && renderKey === this.lastRenderKey) {
      return;
    }
    this.forceRerender = false;
    this.lastRenderKey = renderKey;

    const prevScrollTop = sameTab
      ? ((this.container.querySelector('[data-testid="settings-body"]') as HTMLElement | null)
          ?.scrollTop ?? 0)
      : 0;

    const doc = getDoc(this.container);
    const backdrop = el(doc, "div", {
      className: "modal-backdrop modal-backdrop--settings",
      attrs: { "data-testid": "settings-modal-backdrop" },
    });
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) {
        this.store.closeModal();
      }
    });

    const card = el(doc, "section", {
      className: "modal-card settings-modal-card",
      attrs: { "data-testid": "settings-modal" },
    });

    const closeBtn = el(
      doc,
      "button",
      {
        className: "btn modal-close-btn",
        attrs: { type: "button", "aria-label": "閉じる", "data-action": "close-settings" },
      },
      [svgSpan(doc, ICONS.close)],
    );
    closeBtn.addEventListener("click", () => this.store.closeModal());

    const tabs: readonly {
      readonly id: SettingsTabId;
      readonly label: string;
      readonly icon: string;
    }[] = [
      { id: "browser", label: "ブラウザ", icon: ICONS.globe },
      { id: "general", label: "一般・配信", icon: ICONS.settings },
      { id: "metrics", label: "品質統計", icon: ICONS.activity },
    ];
    const tabBar = el(doc, "div", {
      className: "settings-header__tabs",
      attrs: { "data-testid": "settings-tabs" },
    });
    for (const tab of tabs) {
      const btn = el(
        doc,
        "button",
        {
          className: activeTab === tab.id ? "btn tab-btn tab-btn--active" : "btn tab-btn",
          attrs: { type: "button", "data-settings-tab": tab.id },
        },
        [svgSpan(doc, tab.icon), el(doc, "span", { text: tab.label })],
      );
      btn.addEventListener("click", () => {
        this.store.openModal({ kind: "settings", activeTab: tab.id });
      });
      tabBar.appendChild(btn);
    }

    const helpBtn = el(
      doc,
      "button",
      {
        className: "btn modal-close-btn",
        attrs: {
          type: "button",
          "aria-label": "オンラインヘルプ",
          "data-action": "open-online-help",
        },
      },
      [svgSpan(doc, ICONS.help)],
    );
    helpBtn.addEventListener("click", () => {
      this.store.openModal({ kind: "onboarding_guide" });
    });

    card.appendChild(
      el(doc, "header", { className: "settings-header" }, [
        el(doc, "span", { className: "settings-header__brand" }, [
          svgSpan(doc, ICONS.settings),
          el(doc, "span", { text: "設定" }),
        ]),
        tabBar,
        el(doc, "div", { className: "settings-header__actions" }, [helpBtn, closeBtn]),
      ]),
    );

    const isReadOnly = isSecondaryReadOnlyRole(state.role);
    const tabContext: SettingsTabContext = {
      store: this.store,
      clock: this.clock,
      isReadOnly,
      rerender: () => {
        this.forceRerender = true;
        this.render(this.store.getState());
      },
      openOptionPicker: <T extends PickerValue>(
        doc: Document,
        testid: string,
        title: string,
        options: readonly TouchPickerOption<T>[],
        selectedValue: T,
      ) => this.openOptionPicker(doc, testid, title, options, selectedValue),
      savePatch: (patch, message) => this.handleSaveGeneralPatch(patch, message),
    };

    const body = el(doc, "div", {
      className: "settings-body",
      attrs: { "data-testid": "settings-body" },
    });

    if (isReadOnly) {
      body.appendChild(
        el(doc, "div", {
          className: "warn-banner",
          text: "セカンダリ表示中は閲覧のみ可能です（設定変更・リセットはメイン端末のみ）",
          attrs: { "data-testid": "settings-secondary-readonly-notice" },
        }),
      );
    }

    switch (activeTab) {
      case "browser":
        body.appendChild(renderBrowserTab(doc, state, tabContext, this.browserTabState));
        break;
      case "general":
        body.appendChild(
          renderGeneralTab(
            doc,
            state,
            this.generalDraft,
            tabContext,
            this.generalTabState,
            (draft) => this.handleChangePin(draft),
            () => this.store.openModal({ kind: "factory_reset_confirm" }),
          ),
        );
        break;
      case "metrics":
        body.appendChild(renderMetricsTab(doc, state, tabContext, this.metricsTabState));
        break;
    }

    card.appendChild(body);
    backdrop.appendChild(card);
    this.container.replaceChildren(backdrop);
    if (prevScrollTop > 0) {
      body.scrollTop = prevScrollTop;
    }
  }

  private computeRenderKey(state: AppState, activeTab: SettingsTabId): string {
    const base = `${activeTab}|${state.role ?? ""}|${state.errorBanner ?? ""}`;
    if (activeTab === "browser") {
      const favs = state.settings?.favorites ?? null;
      const ua = state.settings?.userAgent ?? null;
      return `${base}|${JSON.stringify(favs)}|${JSON.stringify(ua)}`;
    }
    if (activeTab === "general") {
      const enc = state.health?.encoder;
      const healthSig =
        enc === undefined
          ? "null"
          : `${enc.backend}:${enc.captureResolution.width}x${enc.captureResolution.height}:${enc.encodeResolution.width}x${enc.encodeResolution.height}`;
      return `${base}|${JSON.stringify(state.settings?.stream ?? null)}|${healthSig}`;
    }
    const enc = state.health?.encoder;
    const encSig =
      enc === undefined
        ? "null"
        : `${enc.running ? "1" : "0"}:${enc.backend}:${enc.vaapiDriver ?? ""}:${enc.x264Preset ?? ""}:${enc.encodeResolution.width}x${enc.encodeResolution.height}`;
    return `${base}|${state.settings === null ? "0" : "1"}|${state.settings?.stream.telemetryEnabled ? "1" : "0"}|${state.transportKind}|${state.webrtcIcePath}|${encSig}|${JSON.stringify(state.metricsSummary)}`;
  }

  private async handleSaveGeneralPatch(
    patch: SettingsUpdateInput,
    successMessage = "設定を保存しました",
  ): Promise<boolean> {
    this.generalTabState.error = null;
    this.generalTabState.statusMessage = null;
    const ok = await this.store.saveSettings(patch);
    if (!ok) {
      this.generalTabState.error = this.store.getState().errorBanner ?? "設定の保存に失敗しました";
      this.toast(this.generalTabState.error, "error");
      this.forceRerender = true;
      this.render(this.store.getState());
      return false;
    }
    this.toast(successMessage, "success");
    return true;
  }

  private async handleChangePin(draft: GeneralDraft): Promise<void> {
    if (!isValidPin(draft.pin)) {
      this.generalTabState.error = "PIN は 4〜8 桁の半角数字で入力してください";
      this.toast(this.generalTabState.error, "error");
      this.forceRerender = true;
      this.render(this.store.getState());
      return;
    }
    const ok = await this.handleSaveGeneralPatch(
      { pin: draft.pin },
      "PIN を変更しました。新しい PIN で再ログインしてください",
    );
    if (ok) {
      draft.pin = "";
      this.forceRerender = true;
      this.render(this.store.getState());
    }
  }

  private toast(message: string, kind: Parameters<typeof showToast>[2]): void {
    if (this.container === null) {
      return;
    }
    showToast(getDoc(this.container), message, kind);
  }

  private ensureHealthPolling(): void {
    if (this.healthTimer !== null) {
      return;
    }
    void this.store.fetchHealth();
    const schedule = () => {
      this.healthTimer = this.clock.setTimeout(() => {
        this.healthTimer = null;
        if (this.store.getState().activeModal.kind !== "settings") {
          return;
        }
        void this.store.fetchHealth();
        schedule();
      }, HEALTH_POLL_INTERVAL_MS);
    };
    schedule();
  }

  private ensureMetricsPolling(): void {
    if (this.metricsTimer !== null) {
      return;
    }
    const schedule = () => {
      this.metricsTimer = this.clock.setTimeout(() => {
        this.metricsTimer = null;
        const modal = this.store.getState().activeModal;
        if (modal.kind !== "settings" || modal.activeTab !== "metrics") {
          return;
        }
        void this.store.fetchMetricsSummary();
        schedule();
      }, METRICS_POLL_INTERVAL_MS);
    };
    schedule();
  }

  private stopMetricsPolling(): void {
    if (this.metricsTimer !== null) {
      this.clock.clearTimeout(this.metricsTimer);
      this.metricsTimer = null;
    }
  }

  private stopPolling(): void {
    if (this.healthTimer !== null) {
      this.clock.clearTimeout(this.healthTimer);
      this.healthTimer = null;
    }
    this.stopMetricsPolling();
  }

  private resetTransientUiState(): void {
    this.generalDraft = null;
    resetBrowserTabState(this.browserTabState);
    resetGeneralTabState(this.generalTabState, () => {
      void this.store.setDeviceGateEnabled(false);
    });
    resetMetricsTabState(this.metricsTabState);
    this.pickerHost.dismiss();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-06) — 開いているピッカーは host 側で常に単一。
  private openOptionPicker<T extends PickerValue>(
    doc: Document,
    testid: string,
    title: string,
    options: readonly TouchPickerOption<T>[],
    selectedValue: T,
  ): Promise<T | null> {
    return this.pickerHost.open(doc, { title, testid, options, selectedValue });
  }
}
