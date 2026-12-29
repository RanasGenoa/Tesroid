import {
  DEFAULT_TIMEZONE,
  type EncoderBackend,
  isPresetCompatibleWithBackend,
  isValidPin,
  type OnlineHelpInfoResponse,
  SETUP_CLIENT_PROFILE_CHOICES,
  SETUP_CPU_SERVER_PRESETS,
  SETUP_GPU_SERVER_PRESETS,
  SETUP_TIMEZONE_OPTIONS,
  type SetupClientProfileChoice,
  type SetupServerPreset,
} from "@tesroid/shared";
import type { AppRoute, AppState, AppStore } from "../../state/index.js";
import { el, getDoc, touchButton } from "../dom.js";
import { buildOnboardingGuideElement } from "../guide-content.js";
import { ICONS, svgSpan } from "../icons.js";
import { pickerControl, TouchPickerHost } from "../touch-picker.js";

const SERVER_PRESET_LABELS: Readonly<Record<SetupServerPreset, string>> = {
  high: "高画質 GPU (max 1920)",
  balanced: "標準 GPU (max 1280・既定)",
  low_power: "省電力 GPU (max 960)",
  cpu_balanced: "標準 CPU (max 1280・既定)",
  cpu_low_power: "省電力 CPU (max 960)",
};

const CLIENT_PROFILE_LABELS: Readonly<Record<SetupClientProfileChoice, string>> = {
  standard: "標準 (MCU3・既定)",
  lightweight: "軽量 (MCU2・65% / 30fps上限)",
};

function defaultServerPresetForBackend(backend: EncoderBackend): SetupServerPreset {
  return backend === "software" ? "cpu_balanced" : "balanced";
}

export class SetupWizardView {
  private readonly store: AppStore;
  private container: HTMLElement | null = null;
  private step: 1 | 2 = 1;
  private lastRoute: AppRoute | null = null;
  private pinDraft = "";
  private timezoneDraft: string = DEFAULT_TIMEZONE;
  private serverPresetDraft: SetupServerPreset = "balanced";
  private clientProfileDraft: SetupClientProfileChoice = "standard";
  private localError: string | null = null;
  private submitting = false;
  private onlineHelpInfo: OnlineHelpInfoResponse | null = null;
  private onlineHelpLoading = false;
  private readonly pickerHost = new TouchPickerHost();

  // Spec: docs/specs/01-auth-security.md#2.3
  constructor(store: AppStore) {
    this.store = store;
  }

  // Spec: docs/specs/01-auth-security.md#2.3
  mount(container: HTMLElement): void {
    this.container = container;
    this.render(this.store.getState());
  }

  // Spec: docs/specs/01-auth-security.md#2.3
  unmount(): void {
    this.pickerHost.dismiss();
    if (this.container !== null) {
      this.container.replaceChildren();
    }
    this.container = null;
  }

  // Spec: docs/specs/01-auth-security.md#2.3
  render(state: AppState): void {
    if (this.container === null) {
      return;
    }

    if (state.route !== "SETUP") {
      if (this.lastRoute === "SETUP") {
        this.step = 1;
        this.pinDraft = "";
        this.localError = null;
        this.submitting = false;
      }
      this.pickerHost.dismiss();
      this.lastRoute = state.route;
      this.container.replaceChildren();
      this.container.className = "";
      return;
    }

    if (this.lastRoute !== "SETUP") {
      this.step = 1;
      this.localError = null;
    }
    this.lastRoute = state.route;

    const doc = getDoc(this.container);
    this.container.className = "screen-shell";

    if (this.step === 1) {
      this.ensureOnlineHelpLoaded();
      const card = el(doc, "section", {
        className: "screen-card onboarding-card",
        attrs: { "data-testid": "setup-wizard" },
      });
      card.appendChild(
        el(doc, "div", { className: "screen-topbar" }, [
          el(doc, "span", { className: "screen-topbar__title" }, [
            svgSpan(doc, ICONS.help),
            el(doc, "span", { text: "初期セットアップ (1 / 2)" }),
          ]),
        ]),
      );
      card.appendChild(
        buildOnboardingGuideElement(doc, {
          appVersion: state.systemStatus?.appVersion ?? null,
          onlineHelp: this.onlineHelpInfo,
        }),
      );
      card.appendChild(
        el(doc, "div", { className: "row-actions" }, [
          touchButton(
            doc,
            "次へ（初期設定） ➔",
            () => {
              this.step = 2;
              this.localError = null;
              this.render(this.store.getState());
            },
            { className: "btn btn--primary", attrs: { "data-action": "setup-next" } },
          ),
        ]),
      );
      this.container.replaceChildren(card);
      return;
    }

    const backend: EncoderBackend = state.health?.encoder.backend ?? "vaapi";
    const availableServerPresets: readonly SetupServerPreset[] =
      backend === "software" ? SETUP_CPU_SERVER_PRESETS : SETUP_GPU_SERVER_PRESETS;
    if (!isPresetCompatibleWithBackend(this.serverPresetDraft, backend)) {
      this.serverPresetDraft = defaultServerPresetForBackend(backend);
    }

    const card = el(doc, "section", {
      className: "screen-card",
      attrs: { "data-testid": "setup-wizard" },
    });

    card.appendChild(
      el(doc, "div", { className: "screen-topbar" }, [
        el(doc, "span", { className: "screen-topbar__title" }, [
          svgSpan(doc, ICONS.lock),
          el(doc, "span", { text: "初期セットアップ (2 / 2)" }),
        ]),
        touchButton(
          doc,
          "ガイドへ戻る",
          () => {
            this.step = 1;
            this.render(this.store.getState());
          },
          { className: "btn btn--secondary btn--sm", attrs: { "data-action": "setup-back" } },
        ),
      ]),
    );

    const errorMessage = this.localError ?? state.errorBanner;
    if (errorMessage !== null) {
      card.appendChild(
        el(doc, "div", {
          className: "error-banner",
          text: errorMessage,
          attrs: { "data-testid": "setup-error" },
        }),
      );
    }

    const pinField = el(doc, "div", { className: "form-field" }, [
      el(doc, "label", { text: "認証 PIN コード（必須・半角数字 4〜8 桁）" }),
    ]);
    const pinInput = el(doc, "input", {
      className: "form-input",
      attrs: {
        type: "password",
        inputmode: "numeric",
        placeholder: "4〜8 桁の半角数字",
        "data-testid": "setup-pin-input",
      },
    });
    pinInput.value = this.pinDraft;
    pinInput.addEventListener("input", () => {
      this.pinDraft = pinInput.value;
    });
    pinField.appendChild(pinInput);
    card.appendChild(pinField);

    const tzField = el(doc, "div", { className: "form-field" }, [
      el(doc, "label", { text: "タイムゾーン" }),
    ]);
    const tzControl = pickerControl(doc, "setup-timezone-select", this.timezoneDraft, () => {
      void this.pickerHost
        .open(doc, {
          title: "タイムゾーン",
          testid: "setup-timezone-select",
          options: SETUP_TIMEZONE_OPTIONS.map((tz) => ({ label: tz, value: tz })),
          selectedValue: this.timezoneDraft,
        })
        .then((value) => {
          if (value === null) {
            return;
          }
          this.timezoneDraft = value;
          this.render(this.store.getState());
        });
    });
    tzField.appendChild(tzControl);
    card.appendChild(tzField);

    const backendHint = state.health !== null ? `（検出エンコーダ: ${backend.toUpperCase()}）` : "";
    const serverPresetField = el(doc, "div", { className: "form-field" }, [
      el(doc, "label", { text: `サーバー負荷プリセット${backendHint}` }),
    ]);
    const serverPresetRow = el(doc, "div", { className: "setup-quality-grid" });
    for (const preset of availableServerPresets) {
      const btn = touchButton(
        doc,
        SERVER_PRESET_LABELS[preset],
        () => {
          this.serverPresetDraft = preset;
          this.render(this.store.getState());
        },
        {
          className: this.serverPresetDraft === preset ? "btn btn--primary" : "btn btn--secondary",
          attrs: { "data-testid": `setup-server-preset-${preset}` },
        },
      );
      serverPresetRow.appendChild(btn);
    }
    serverPresetField.appendChild(serverPresetRow);
    card.appendChild(serverPresetField);

    const clientProfileField = el(doc, "div", { className: "form-field" }, [
      el(doc, "label", { text: "クライアント負荷プロファイル" }),
      el(doc, "p", {
        className: "form-hint",
        text: "この選択は設定画面内の各項目の初期値を設定するショートカットであり、セットアップ後も設定画面からいつでも個別に変更可能です。",
      }),
    ]);
    const clientProfileRow = el(doc, "div", { className: "setup-quality-grid" });
    for (const profile of SETUP_CLIENT_PROFILE_CHOICES) {
      const btn = touchButton(
        doc,
        CLIENT_PROFILE_LABELS[profile],
        () => {
          this.clientProfileDraft = profile;
          this.render(this.store.getState());
        },
        {
          className:
            this.clientProfileDraft === profile ? "btn btn--primary" : "btn btn--secondary",
          attrs: { "data-testid": `setup-client-profile-${profile}` },
        },
      );
      clientProfileRow.appendChild(btn);
    }
    clientProfileField.appendChild(clientProfileRow);
    card.appendChild(clientProfileField);

    card.appendChild(
      el(doc, "div", { className: "row-actions" }, [
        touchButton(
          doc,
          this.submitting ? "保存中..." : "セットアップを完了",
          () => {
            void this.handleSubmit();
          },
          {
            className: "btn btn--primary",
            disabled: this.submitting,
            attrs: { "data-action": "setup-submit" },
          },
        ),
      ]),
    );

    this.container.replaceChildren(card);
  }

  private ensureOnlineHelpLoaded(): void {
    if (this.onlineHelpInfo !== null || this.onlineHelpLoading) {
      return;
    }
    this.onlineHelpLoading = true;
    void this.store.getOnlineHelp().then((res) => {
      this.onlineHelpLoading = false;
      if (res.ok) {
        this.onlineHelpInfo = res.data;
        if (this.container !== null && this.step === 1 && this.store.getState().route === "SETUP") {
          this.render(this.store.getState());
        }
      }
    });
  }

  private async handleSubmit(): Promise<void> {
    if (!isValidPin(this.pinDraft)) {
      this.localError = "PIN は 4〜8 桁の半角数字で入力してください";
      this.render(this.store.getState());
      return;
    }
    this.localError = null;
    this.submitting = true;
    this.render(this.store.getState());
    const backend: EncoderBackend = this.store.getState().health?.encoder.backend ?? "vaapi";
    const serverPreset = isPresetCompatibleWithBackend(this.serverPresetDraft, backend)
      ? this.serverPresetDraft
      : defaultServerPresetForBackend(backend);
    const ok = await this.store.submitSetup({
      pin: this.pinDraft,
      timezone: this.timezoneDraft,
      serverPreset,
      clientProfile: this.clientProfileDraft,
    });
    this.submitting = false;
    if (!ok) {
      this.render(this.store.getState());
    }
  }
}
