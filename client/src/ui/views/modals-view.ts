import { AUTH_SECURITY_CONSTANTS, isValidPin, type OnlineHelpInfoResponse } from "@tesroid/shared";
import { type AppState, type AppStore, isPrimaryAuthorityRole } from "../../state/index.js";
import { el, getDoc, touchButton } from "../dom.js";
import { buildOnboardingGuideElement } from "../guide-content.js";
import { ICONS, svgSpan } from "../icons.js";

const MODAL_KEYPAD_KEYS: readonly {
  readonly value: string;
  readonly label: string;
  readonly cls: string;
}[] = [
  { value: "1", label: "1", cls: "keypad-btn" },
  { value: "2", label: "2", cls: "keypad-btn" },
  { value: "3", label: "3", cls: "keypad-btn" },
  { value: "4", label: "4", cls: "keypad-btn" },
  { value: "5", label: "5", cls: "keypad-btn" },
  { value: "6", label: "6", cls: "keypad-btn" },
  { value: "7", label: "7", cls: "keypad-btn" },
  { value: "8", label: "8", cls: "keypad-btn" },
  { value: "9", label: "9", cls: "keypad-btn" },
  { value: "クリア", label: "C", cls: "keypad-btn keypad-btn--clear" },
  { value: "0", label: "0", cls: "keypad-btn" },
  { value: "⌫", label: "⌫", cls: "keypad-btn keypad-btn--backspace" },
];

function closeIconButton(doc: Document, onClick: () => void, action = "close-modal"): HTMLElement {
  const btn = el(
    doc,
    "button",
    {
      className: "btn modal-close-btn",
      attrs: { type: "button", "aria-label": "閉じる", "data-action": action },
    },
    [svgSpan(doc, ICONS.close)],
  );
  btn.addEventListener("click", onClick);
  return btn;
}

function powerActionButton(
  doc: Document,
  iconSvg: string,
  label: string,
  className: string,
  action: string,
  disabled: boolean,
  onClick: () => void,
): HTMLButtonElement {
  const btn = el(
    doc,
    "button",
    {
      className: `btn power-action-btn ${className}`,
      attrs: { type: "button", "data-action": action },
    },
    [svgSpan(doc, iconSvg), el(doc, "span", { text: label })],
  );
  if (disabled) {
    btn.disabled = true;
  }
  btn.addEventListener("click", onClick);
  return btn;
}

export class AppModalsView {
  private readonly store: AppStore;
  private container: HTMLElement | null = null;
  private reauthPinBuffer = "";
  private reauthError: string | null = null;
  private factoryResetSubmitting = false;
  private onlineHelpInfo: OnlineHelpInfoResponse | null = null;
  private onlineHelpLoading = false;
  private lastModalKind = "none";
  private lastRenderKey: string | null = null;

  // Spec: docs/specs/07-ui-hud-settings.md#2.2
  constructor(store: AppStore) {
    this.store = store;
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.2
  mount(container: HTMLElement): void {
    this.container = container;
    this.lastRenderKey = null;
    this.render(this.store.getState());
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.2
  unmount(): void {
    if (this.container !== null) {
      this.container.replaceChildren();
    }
    this.lastRenderKey = null;
    this.container = null;
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.2
  render(state: AppState): void {
    if (this.container === null) {
      return;
    }

    const modalKind = state.activeModal.kind;
    if (modalKind === "none" || modalKind === "settings") {
      if (this.lastModalKind !== modalKind) {
        this.reauthPinBuffer = "";
        this.reauthError = null;
        this.factoryResetSubmitting = false;
      }
      this.lastModalKind = modalKind;
      this.lastRenderKey = null;
      if (modalKind === "none" && this.container.children.length > 0) {
        this.container.replaceChildren();
      }
      return;
    }

    if (
      this.lastModalKind !== modalKind &&
      (modalKind === "pin_reauth" || modalKind === "factory_reset_confirm")
    ) {
      // Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-08) — PIN 画面から入口経由で開く場合は入力中 PIN をプリフィルする。
      const modal = state.activeModal;
      this.reauthPinBuffer = modal.kind === "pin_reauth" ? (modal.initialPin ?? "") : "";
      this.reauthError = null;
      this.factoryResetSubmitting = false;
    }
    const sameModal = this.lastModalKind === modalKind;
    this.lastModalKind = modalKind;

    // 1 秒周期の HUD テレメトリ更新でモーダルを再構築せず、スクロール位置と入力状態を維持する。
    const renderKey = this.computeRenderKey(state);
    if (sameModal && renderKey === this.lastRenderKey) {
      return;
    }
    this.lastRenderKey = renderKey;

    const prevScrollTop = sameModal
      ? ((this.container.querySelector(".modal-card") as HTMLElement | null)?.scrollTop ?? 0)
      : 0;

    const doc = getDoc(this.container);
    const backdrop = el(doc, "div", {
      className: "modal-backdrop",
      attrs: { "data-testid": `modal-backdrop-${modalKind}` },
    });
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) {
        this.store.closeModal();
      }
    });

    const cardClass =
      modalKind === "onboarding_guide"
        ? "modal-card onboarding-card"
        : modalKind === "power_control" || modalKind === "restart_confirm"
          ? "modal-card power-modal-card"
          : "modal-card";

    const card = el(doc, "section", {
      className: cardClass,
      attrs: { "data-testid": `modal-${modalKind}` },
    });

    switch (state.activeModal.kind) {
      case "onboarding_guide":
        this.ensureOnlineHelpLoaded();
        card.appendChild(
          el(doc, "div", { className: "screen-topbar" }, [
            el(doc, "span", { className: "screen-topbar__title" }, [
              svgSpan(doc, ICONS.help),
              el(doc, "span", { text: "使い方・オンボーディングガイド" }),
            ]),
            closeIconButton(doc, () => this.store.closeModal()),
          ]),
        );
        card.appendChild(
          buildOnboardingGuideElement(doc, {
            appVersion: state.systemStatus?.appVersion ?? null,
            onlineHelp: this.onlineHelpInfo,
          }),
        );
        break;

      case "power_control": {
        const isPrimary = isPrimaryAuthorityRole(state.role);
        card.appendChild(
          el(doc, "div", { className: "screen-topbar" }, [
            el(doc, "span", { className: "screen-topbar__title" }, [
              svgSpan(doc, ICONS.power),
              el(doc, "span", { text: "省電力 & リソース制御" }),
            ]),
            closeIconButton(doc, () => this.store.closeModal()),
          ]),
        );
        card.appendChild(
          el(doc, "p", {
            className: "form-hint",
            text: "操作を選択してください（後席待機中および通常セカンダリでは停止・再起動は無効です）。",
          }),
        );
        card.appendChild(
          el(doc, "div", { className: "power-actions-stack" }, [
            powerActionButton(
              doc,
              ICONS.stop,
              "ワンタップ停止（スリープ移行）",
              "btn--danger",
              "power-sleep",
              !isPrimary,
              () => {
                void this.store.sleepSystem();
              },
            ),
            powerActionButton(
              doc,
              ICONS.refresh,
              "ブラウザ＆配信再起動",
              "btn--secondary",
              "power-restart-open",
              !isPrimary,
              () => {
                this.store.openModal({ kind: "restart_confirm" });
              },
            ),
            powerActionButton(
              doc,
              ICONS.close,
              "セッション切断",
              "btn--secondary",
              "power-disconnect",
              false,
              () => {
                this.store.disconnectExplicit();
              },
            ),
          ]),
        );
        break;
      }

      case "restart_confirm":
        card.appendChild(
          el(doc, "div", { className: "screen-topbar" }, [
            el(doc, "span", { className: "screen-topbar__title" }, [
              svgSpan(doc, ICONS.alert),
              el(doc, "span", { text: "ブラウザ＆配信再起動の確認" }),
            ]),
          ]),
        );
        card.appendChild(
          el(doc, "p", {
            className: "form-hint",
            text: "仮想ブラウザと映像・音声エンコーダを再起動します。よろしいですか？",
          }),
        );
        card.appendChild(
          el(doc, "div", { className: "row-actions" }, [
            touchButton(doc, "キャンセル", () => this.store.closeModal(), {
              className: "btn btn--secondary",
              attrs: { "data-action": "restart-cancel" },
            }),
            touchButton(
              doc,
              "再起動を実行",
              () => {
                void this.store.restartBrowser();
              },
              {
                className: "btn btn--danger",
                attrs: { "data-action": "restart-execute" },
              },
            ),
          ]),
        );
        break;

      case "factory_reset_confirm":
        this.appendPinConfirmModal(doc, card, state, {
          title: "保存データ完全リセットの確認",
          icon: ICONS.alert,
          hint: "すべての設定・PIN・ブラウザのログイン情報を完全に削除し、コンテナを再起動してオンボードガイドからやり直します。実行するには現在の PIN を入力してください。",
          testIdPrefix: "factory-reset",
          keyAttr: "data-factory-reset-key",
          cancelAction: "factory-reset-cancel",
          submitAction: "factory-reset-execute",
          submitLabel: this.factoryResetSubmitting
            ? "リセットを実行中..."
            : "完全リセットして再起動",
          submitClass: "btn btn--danger",
          submitDisabled: this.factoryResetSubmitting,
          onSubmit: () => this.submitFactoryReset(),
        });
        break;

      case "pin_reauth":
        this.appendPinConfirmModal(doc, card, state, {
          title: "設定コンソール PIN 再認証",
          icon: ICONS.lock,
          hint: null,
          testIdPrefix: "reauth",
          keyAttr: "data-reauth-key",
          cancelAction: "reauth-cancel",
          submitAction: "reauth-submit",
          submitLabel: "認証",
          submitClass: "btn btn--primary",
          submitDisabled: false,
          onSubmit: () => this.submitReauth(),
        });
        break;
    }

    backdrop.appendChild(card);
    this.container.replaceChildren(backdrop);
    if (prevScrollTop > 0) {
      card.scrollTop = prevScrollTop;
    }
  }

  private appendPinConfirmModal(
    doc: Document,
    card: HTMLElement,
    state: AppState,
    opts: {
      readonly title: string;
      readonly icon: string;
      readonly hint: string | null;
      readonly testIdPrefix: string;
      readonly keyAttr: string;
      readonly cancelAction: string;
      readonly submitAction: string;
      readonly submitLabel: string;
      readonly submitClass: string;
      readonly submitDisabled: boolean;
      readonly onSubmit: () => Promise<void>;
    },
  ): void {
    const isWarning =
      state.remainingPinAttempts < AUTH_SECURITY_CONSTANTS.warningRemainingThreshold;
    card.appendChild(
      el(doc, "div", { className: "screen-topbar" }, [
        el(doc, "span", { className: "screen-topbar__title" }, [
          svgSpan(doc, opts.icon),
          el(doc, "span", { text: opts.title }),
        ]),
        closeIconButton(doc, () => this.store.closeModal()),
      ]),
    );
    if (opts.hint !== null) {
      card.appendChild(el(doc, "p", { className: "form-hint", text: opts.hint }));
    }
    card.appendChild(
      el(doc, "div", {
        className: isWarning ? "attempts-badge attempts-badge--warn" : "attempts-badge",
        text: `残り試行回数: ${state.remainingPinAttempts} 回`,
        attrs: { "data-testid": `${opts.testIdPrefix}-attempts` },
      }),
    );
    const err = this.reauthError ?? state.errorBanner;
    if (err !== null) {
      card.appendChild(
        el(doc, "div", {
          className: "error-banner",
          text: err,
          attrs: { "data-testid": `${opts.testIdPrefix}-error` },
        }),
      );
    }
    card.appendChild(
      el(doc, "div", {
        className:
          this.reauthPinBuffer.length > 0 ? "pin-display" : "pin-display pin-display--empty",
        text:
          this.reauthPinBuffer.length > 0 ? "●".repeat(this.reauthPinBuffer.length) : "PINを入力",
        attrs: { "data-testid": `${opts.testIdPrefix}-pin-display` },
      }),
    );
    const keypad = el(doc, "div", {
      className: "keypad-grid",
      attrs: { "data-testid": `${opts.testIdPrefix}-keypad` },
    });
    for (const item of MODAL_KEYPAD_KEYS) {
      keypad.appendChild(
        touchButton(
          doc,
          item.label,
          () => {
            this.handleReauthKey(item.value);
          },
          { className: item.cls, attrs: { [opts.keyAttr]: item.value } },
        ),
      );
    }
    card.appendChild(keypad);
    const submitBtn = touchButton(
      doc,
      opts.submitLabel,
      () => {
        void opts.onSubmit();
      },
      { className: opts.submitClass, attrs: { "data-action": opts.submitAction } },
    );
    submitBtn.disabled = opts.submitDisabled;
    card.appendChild(
      el(doc, "div", { className: "row-actions" }, [
        touchButton(doc, "キャンセル", () => this.store.closeModal(), {
          className: "btn btn--secondary",
          attrs: { "data-action": opts.cancelAction },
        }),
        submitBtn,
      ]),
    );
  }

  private computeRenderKey(state: AppState): string {
    const kind = state.activeModal.kind;
    if (kind === "power_control") {
      return `${kind}|${isPrimaryAuthorityRole(state.role) ? "1" : "0"}`;
    }
    if (kind === "pin_reauth" || kind === "factory_reset_confirm") {
      return `${kind}|${state.remainingPinAttempts}|${this.reauthPinBuffer}|${this.reauthError ?? ""}|${state.errorBanner ?? ""}|${this.factoryResetSubmitting ? "1" : "0"}`;
    }
    if (kind === "onboarding_guide") {
      return `${kind}|${state.systemStatus?.appVersion ?? ""}|${this.onlineHelpInfo?.url ?? ""}|${this.onlineHelpInfo?.qrSvg.length ?? 0}`;
    }
    return kind;
  }

  private ensureOnlineHelpLoaded(): void {
    if (this.onlineHelpInfo !== null || this.onlineHelpLoading) return;
    this.onlineHelpLoading = true;
    void this.store
      .getOnlineHelp()
      .then((res) => {
        if (res.ok) {
          this.onlineHelpInfo = res.data;
          if (this.store.getState().activeModal.kind === "onboarding_guide") {
            this.render(this.store.getState());
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        this.onlineHelpLoading = false;
      });
  }

  private handleReauthKey(key: string): void {
    if (this.factoryResetSubmitting) {
      return;
    }
    this.reauthError = null;
    if (key === "クリア") {
      this.reauthPinBuffer = "";
    } else if (key === "⌫") {
      this.reauthPinBuffer = this.reauthPinBuffer.slice(0, -1);
    } else if (this.reauthPinBuffer.length < 8) {
      this.reauthPinBuffer += key;
    }
    this.render(this.store.getState());
  }

  private async submitReauth(): Promise<void> {
    if (!isValidPin(this.reauthPinBuffer)) {
      this.reauthError = "PIN は 4〜8 桁の半角数字で入力してください";
      this.render(this.store.getState());
      return;
    }
    this.reauthError = null;
    const ok = await this.store.submitPinReauth(this.reauthPinBuffer);
    if (!ok) {
      this.reauthPinBuffer = "";
      this.render(this.store.getState());
    }
  }

  private async submitFactoryReset(): Promise<void> {
    if (this.factoryResetSubmitting) {
      return;
    }
    if (!isValidPin(this.reauthPinBuffer)) {
      this.reauthError = "PIN は 4〜8 桁の半角数字で入力してください";
      this.render(this.store.getState());
      return;
    }
    this.reauthError = null;
    this.factoryResetSubmitting = true;
    this.render(this.store.getState());
    try {
      const ok = await this.store.submitFactoryReset(this.reauthPinBuffer);
      if (!ok) {
        this.reauthPinBuffer = "";
      }
    } finally {
      this.factoryResetSubmitting = false;
      this.render(this.store.getState());
    }
  }
}
