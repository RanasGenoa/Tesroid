import { type EncoderBackend, isValidPin, normalizeDisplayScaleForUi } from "@tesroid/shared";
import type { AppState, AppStore, SettingsTabId } from "../../state/index.js";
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
import type { GeneralTabContext, SettingsTabContext } from "./settings/context.js";
import { createDraftFromState, type GeneralDraft, parseAllowedFpsText } from "./settings/draft.js";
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
      if (state.activeModal.kind === "none" && this.container.children.length > 0) {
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
        this.generalDraft = createDraftFromState(state);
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

    // Skip DOM teardown on unrelated AppState ticks (e.g. 1s HUD RTT/FPS updates)
    // so scroll position and focused inputs inside the settings modal stay intact.
    const renderKey = this.computeRenderKey(state, activeTab);
    if (!justOpened && !this.forceRerender && renderKey === this.lastRenderKey) {
      return;
    }
    this.forceRerender = false;
    this.lastRenderKey = renderKey;

    const prevScrollTop = sameTab
      ? ((this.container.querySelector('[data-testid="settings-modal"]') as HTMLElement | null)
          ?.scrollTop ?? 0)
      : 0;

    const doc = getDoc(this.container);
    const backdrop = el(doc, "div", {
      className: "modal-backdrop",
      attrs: { "data-testid": "settings-modal-backdrop" },
    });
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) {
        this.store.closeModal();
      }
    });

    const card = el(doc, "section", {
      className: "modal-card",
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

    card.appendChild(
      el(doc, "div", { className: "screen-topbar" }, [
        el(doc, "span", { className: "screen-topbar__title" }, [
          svgSpan(doc, ICONS.settings),
          el(doc, "span", { text: "Tesroid v2 設定・管理コンソール" }),
        ]),
        closeBtn,
      ]),
    );

    const tabs: readonly {
      readonly id: SettingsTabId;
      readonly label: string;
      readonly icon: string;
    }[] = [
      { id: "browser", label: "Webブラウザ", icon: ICONS.globe },
      { id: "general", label: "一般 & PIN", icon: ICONS.settings },
      { id: "metrics", label: "品質統計", icon: ICONS.activity },
    ];
    const tabBar = el(doc, "div", {
      className: "tab-bar",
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
    card.appendChild(tabBar);

    const tabContext: SettingsTabContext = {
      store: this.store,
      clock: this.clock,
      rerender: () => {
        this.forceRerender = true;
        this.render(this.store.getState());
      },
    };
    const generalTabContext: GeneralTabContext = {
      ...tabContext,
      openOptionPicker: <T extends PickerValue>(
        doc: Document,
        testid: string,
        title: string,
        options: readonly TouchPickerOption<T>[],
        selectedValue: T,
      ) => this.openOptionPicker(doc, testid, title, options, selectedValue),
    };

    switch (activeTab) {
      case "browser":
        card.appendChild(renderBrowserTab(doc, state, tabContext, this.browserTabState));
        break;
      case "general":
        card.appendChild(
          renderGeneralTab(
            doc,
            state,
            this.generalDraft,
            generalTabContext,
            this.generalTabState,
            (draft) => this.handleSaveGeneralSettings(draft),
          ),
        );
        break;
      case "metrics":
        card.appendChild(renderMetricsTab(doc, state, tabContext, this.metricsTabState));
        break;
    }

    backdrop.appendChild(card);
    this.container.replaceChildren(backdrop);
    if (prevScrollTop > 0) {
      card.scrollTop = prevScrollTop;
    }
  }

  private computeRenderKey(state: AppState, activeTab: SettingsTabId): string {
    const base = `${activeTab}|${state.role ?? ""}|${state.errorBanner ?? ""}`;
    if (activeTab === "browser") {
      const favs = state.settings?.favorites ?? null;
      return `${base}|${JSON.stringify(favs)}`;
    }
    if (activeTab === "general") {
      const enc = state.health?.encoder;
      const healthSig =
        enc === undefined
          ? "null"
          : `${enc.backend}:${enc.captureResolution.width}x${enc.captureResolution.height}:${enc.encodeResolution.width}x${enc.encodeResolution.height}`;
      return `${base}|${JSON.stringify(state.settings?.stream ?? null)}|${healthSig}`;
    }
    return `${base}|${state.settings === null ? "0" : "1"}|${state.settings?.stream.telemetryEnabled ? "1" : "0"}|${JSON.stringify(state.metricsSummary)}`;
  }

  private async handleSaveGeneralSettings(draft: GeneralDraft): Promise<void> {
    if (draft.pin.length > 0 && !isValidPin(draft.pin)) {
      this.generalTabState.error = "PIN は 4〜8 桁の半角数字で入力してください";
      this.forceRerender = true;
      this.render(this.store.getState());
      return;
    }
    this.generalTabState.error = null;
    this.generalTabState.statusMessage = null;

    const safeDisplayScale = normalizeDisplayScaleForUi(draft.displayScale);
    const ok = await this.store.saveSettings({
      ...(draft.pin.length > 0 ? { pin: draft.pin } : {}),
      stream: {
        displayScale: safeDisplayScale,
        targetBufferMs: draft.targetBufferMs,
        audioBitrate: draft.audioBitrate,
        preset: draft.preset,
        maxSize: draft.maxSize,
        vaapi: {
          compressionLevel: draft.vaapiCompressionLevel,
          lowPower: draft.vaapiLowPower,
          gpuColorConvert: draft.vaapiGpuColorConvert,
        },
        clientProfile: {
          active: draft.clientProfileActive,
          custom: {
            scale: draft.customScale,
            allowedFps: parseAllowedFpsText(draft.customAllowedFpsText),
          },
        },
      },
    });

    if (!ok) {
      this.generalTabState.error = this.store.getState().errorBanner ?? "設定の保存に失敗しました";
      this.toast(this.generalTabState.error, "error");
      this.forceRerender = true;
      this.render(this.store.getState());
      return;
    }

    draft.pin = "";
    this.generalTabState.statusMessage = "設定を保存しました";
    this.toast("設定を保存しました", "success");
    this.forceRerender = true;
    this.render(this.store.getState());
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
    resetGeneralTabState(this.generalTabState);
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
