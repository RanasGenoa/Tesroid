import { AUTH_SECURITY_CONSTANTS, isValidPin } from "@tesroid/shared";
import type { AppState, AppStore } from "../../state/index.js";
import { el, getDoc, touchButton } from "../dom.js";
import { ICONS, svgSpan } from "../icons.js";

const KEYPAD_KEYS: readonly {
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

// Spec: docs/specs/07-ui-hud-settings.md#2.5 (AC-17)
export class LegacyResetView {
  private readonly store: AppStore;
  private container: HTMLElement | null = null;
  private pinBuffer = "";
  private confirmedWithoutPin = false;
  private localError: string | null = null;
  private submitting = false;

  constructor(store: AppStore) {
    this.store = store;
  }

  mount(container: HTMLElement): void {
    this.container = container;
    this.render(this.store.getState());
  }

  unmount(): void {
    if (this.container !== null) {
      this.container.replaceChildren();
    }
    this.container = null;
  }

  render(state: AppState): void {
    if (this.container === null) {
      return;
    }

    if (state.route !== "LEGACY_MIGRATION" && state.route !== "RESTARTING") {
      if (this.container.children.length > 0) {
        this.container.replaceChildren();
      }
      this.pinBuffer = "";
      this.confirmedWithoutPin = false;
      this.localError = null;
      this.submitting = false;
      return;
    }

    const doc = getDoc(this.container);
    if (state.route === "RESTARTING") {
      this.renderRestarting(doc, state);
      return;
    }

    this.renderLegacyMigration(doc, state);
  }

  private renderLegacyMigration(doc: Document, state: AppState): void {
    if (this.container === null) {
      return;
    }
    const pinRequired = state.systemStatus?.legacyPinRequired === true;
    const isWarning =
      state.remainingPinAttempts < AUTH_SECURITY_CONSTANTS.warningRemainingThreshold;

    const card = el(doc, "section", {
      className: "panel-card setup-card",
      attrs: { "data-testid": "legacy-migration-screen" },
    });

    card.appendChild(
      el(doc, "div", { className: "screen-topbar" }, [
        el(doc, "span", { className: "screen-topbar__title" }, [
          svgSpan(doc, ICONS.alert),
          el(doc, "span", { text: "旧バージョン (V0.X) の保存データを検出しました" }),
        ]),
      ]),
    );

    card.appendChild(
      el(doc, "p", {
        className: "form-hint",
        text: "Tesroid V2 では設定ファイルとブラウザプロファイルの構造が刷新されたため、V0.X の保存データはそのまま利用できません。保存データ（旧設定・ブラウザログイン情報・ログ等）を完全に削除してコンテナを再起動し、初回オンボードガイドから再設定してください。",
      }),
    );

    const err = this.localError ?? state.errorBanner;
    if (err !== null) {
      card.appendChild(
        el(doc, "div", {
          className: "error-banner",
          text: err,
          attrs: { "data-testid": "legacy-reset-error" },
        }),
      );
    }

    if (pinRequired) {
      card.appendChild(
        el(doc, "p", {
          className: "form-hint",
          text: "セキュリティ保護のため、旧バージョン (V0.X) で設定していた PIN コードを入力して初期化を承認してください。",
        }),
      );
      card.appendChild(
        el(doc, "div", {
          className: isWarning ? "attempts-badge attempts-badge--warn" : "attempts-badge",
          text: `残り試行回数: ${state.remainingPinAttempts} 回`,
          attrs: { "data-testid": "legacy-reset-attempts" },
        }),
      );
      card.appendChild(
        el(doc, "div", {
          className: this.pinBuffer.length > 0 ? "pin-display" : "pin-display pin-display--empty",
          text: this.pinBuffer.length > 0 ? "●".repeat(this.pinBuffer.length) : "旧 PIN を入力",
          attrs: { "data-testid": "legacy-pin-display" },
        }),
      );

      const keypad = el(doc, "div", {
        className: "keypad-grid",
        attrs: { "data-testid": "legacy-keypad" },
      });
      for (const item of KEYPAD_KEYS) {
        keypad.appendChild(
          touchButton(
            doc,
            item.label,
            () => {
              this.handleKey(item.value);
            },
            { className: item.cls, attrs: { "data-legacy-key": item.value } },
          ),
        );
      }
      card.appendChild(keypad);
    } else {
      const toggleBtn = touchButton(
        doc,
        this.confirmedWithoutPin
          ? "☑ 保存データを完全に削除して初期化することに同意します"
          : "☐ 保存データを完全に削除して初期化することに同意します",
        () => {
          this.confirmedWithoutPin = !this.confirmedWithoutPin;
          this.localError = null;
          this.render(this.store.getState());
        },
        {
          className: this.confirmedWithoutPin ? "btn btn--primary" : "btn btn--secondary",
          attrs: { "data-action": "legacy-confirm-toggle" },
        },
      );
      card.appendChild(toggleBtn);
    }

    const submitBtn = touchButton(
      doc,
      this.submitting ? "初期化を実行中..." : "データを初期化して再起動",
      () => {
        void this.submit(pinRequired);
      },
      {
        className: "btn btn--danger",
        attrs: { "data-action": "legacy-reset-submit" },
      },
    );
    submitBtn.disabled = this.submitting || (!pinRequired && !this.confirmedWithoutPin);
    card.appendChild(el(doc, "div", { className: "row-actions" }, [submitBtn]));

    this.container.replaceChildren(el(doc, "div", { className: "fullscreen-screen" }, [card]));
  }

  private renderRestarting(doc: Document, state: AppState): void {
    if (this.container === null) {
      return;
    }
    const card = el(doc, "section", {
      className: "panel-card setup-card",
      attrs: { "data-testid": "restarting-screen" },
    });

    card.appendChild(
      el(doc, "div", { className: "screen-topbar" }, [
        el(doc, "span", { className: "screen-topbar__title" }, [
          svgSpan(doc, ICONS.refresh),
          el(doc, "span", { text: "コンテナを再起動しています" }),
        ]),
      ]),
    );

    card.appendChild(
      el(doc, "p", {
        className: "form-hint",
        text: "保存データを完全に初期化しました。コンテナの復帰を待機しています。復帰後、自動的にオンボードガイドへ切り替わります。",
      }),
    );

    if (state.errorBanner !== null) {
      card.appendChild(
        el(doc, "div", {
          className: "error-banner",
          text: state.errorBanner,
          attrs: { "data-testid": "restarting-error" },
        }),
      );
      card.appendChild(
        el(doc, "div", { className: "row-actions" }, [
          touchButton(
            doc,
            "再確認",
            () => {
              void this.store.retryRestartCheck();
            },
            {
              className: "btn btn--primary",
              attrs: { "data-action": "restarting-retry" },
            },
          ),
        ]),
      );
    }

    this.container.replaceChildren(el(doc, "div", { className: "fullscreen-screen" }, [card]));
  }

  private handleKey(key: string): void {
    this.localError = null;
    if (key === "クリア") {
      this.pinBuffer = "";
    } else if (key === "⌫") {
      this.pinBuffer = this.pinBuffer.slice(0, -1);
    } else if (this.pinBuffer.length < 8) {
      this.pinBuffer += key;
    }
    this.render(this.store.getState());
  }

  private async submit(pinRequired: boolean): Promise<void> {
    if (this.submitting) {
      return;
    }
    if (pinRequired && !isValidPin(this.pinBuffer)) {
      this.localError = "旧 PIN は 4〜8 桁の半角数字で入力してください";
      this.render(this.store.getState());
      return;
    }
    if (!pinRequired && !this.confirmedWithoutPin) {
      this.localError = "初期化への同意をタップしてください";
      this.render(this.store.getState());
      return;
    }
    this.localError = null;
    this.submitting = true;
    this.render(this.store.getState());
    const ok = await this.store.submitLegacyReset(pinRequired ? this.pinBuffer : undefined);
    this.submitting = false;
    if (!ok) {
      this.pinBuffer = "";
      this.render(this.store.getState());
    }
  }
}
