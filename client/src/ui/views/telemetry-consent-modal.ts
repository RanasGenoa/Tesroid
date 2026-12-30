import type { TelemetryReportPayload } from "@tesroid/shared";
import type { AppStore } from "../../state/index.js";
import { el, touchButton } from "../dom.js";
import { ICONS, svgSpan } from "../icons.js";

// Spec: docs/specs/07-ui-hud-settings.md (AC-36)
export class TelemetryConsentModalController {
  private submitting = false;
  private error: string | null = null;
  private preview: TelemetryReportPayload | null = null;
  private previewLoading = false;

  constructor(
    private readonly store: AppStore,
    private readonly requestRender: () => void,
  ) {}

  reset(): void {
    this.submitting = false;
    this.error = null;
    this.preview = null;
    this.previewLoading = false;
  }

  renderKey(): string {
    return `${this.submitting ? "1" : "0"}|${this.error ?? ""}|${this.preview !== null ? "1" : "0"}|${this.previewLoading ? "1" : "0"}`;
  }

  render(doc: Document, card: HTMLElement): void {
    card.appendChild(
      el(doc, "div", { className: "screen-topbar" }, [
        el(doc, "span", { className: "screen-topbar__title" }, [
          svgSpan(doc, ICONS.activity),
          el(doc, "span", { text: "匿名テレメトリ収集のご協力のお願い" }),
        ]),
      ]),
    );

    card.appendChild(
      el(doc, "p", {
        className: "telemetry-consent-lead",
        text: "Tesroid v3 の品質改善・障害調査（映像 FPS・WebRTC/WS 通信の安定性・エンコーダ障害の把握）のため、匿名テレメトリ自動送信へのご協力をお願いしています。既定は OFF で、許可いただくまで外部通信は一切行いません。",
      }),
    );

    const collectedList = el(doc, "ul", { className: "telemetry-consent-list" }, [
      el(doc, "li", {
        text: "環境情報: Tesroid バージョン・Node.js メジャー版・OS / CPU 種別・Docker 有無・配信方式（WS / WebRTC / リレー / TURN 有無）・エンコーダ種別",
      }),
      el(doc, "li", {
        text: "配信品質メトリクス（配信中 5 分ごと・最大 60 件/回）: FPS・RTT・ビットレート・ドロップ数・デコーダエラー数・音ズレ（A/V ドリフト）",
      }),
      el(doc, "li", {
        text: "エラー概要（重複排除あり）: エラー種別・正規化コード・プロジェクト内相対位置のみ",
      }),
    ]);

    card.appendChild(
      el(doc, "div", { className: "telemetry-consent-box" }, [
        el(doc, "strong", {
          className: "telemetry-consent-box__title",
          text: "収集する情報（ホワイトリスト項目のみ）",
        }),
        collectedList,
      ]),
    );

    const caveatList = el(doc, "ul", { className: "telemetry-consent-list" }, [
      el(doc, "li", {
        text: "閲覧中の URL・ページタイトル・映像/音声・Cookie・認証 PIN・トークン・IP アドレス・公開ドメイン・TURN 資格情報は一切収集しません。",
      }),
      el(doc, "li", {
        text: "送信にはランダム生成の匿名 ID（Ed25519 署名）のみを使用し、個人や端末を特定しません。送信失敗時は配信に影響せず破棄されます（日次上限 400 件）。",
      }),
      el(doc, "li", {
        text: "設定はいつでも「設定 → 品質統計」から ON / OFF 切替や匿名 ID リセットができます（環境変数 DO_NOT_TRACK=1 でも強制停止可能）。",
      }),
    ]);

    card.appendChild(
      el(doc, "div", { className: "telemetry-consent-box telemetry-consent-box--warn" }, [
        el(doc, "strong", {
          className: "telemetry-consent-box__title",
          text: "収集しない情報と注意点",
        }),
        caveatList,
      ]),
    );

    const previewBtn = touchButton(
      doc,
      this.preview !== null
        ? "送信内容プレビューを閉じる"
        : this.previewLoading
          ? "プレビュー読込中..."
          : "送信内容プレビューを確認（送信しません）",
      () => {
        void this.togglePreview();
      },
      {
        className: "btn btn--secondary btn--sm",
        attrs: { "data-action": "telemetry-consent-preview" },
      },
    );
    previewBtn.disabled = this.previewLoading || this.submitting;
    card.appendChild(el(doc, "div", { className: "row-actions" }, [previewBtn]));

    if (this.preview !== null) {
      card.appendChild(
        el(doc, "pre", {
          className: "settings-code-preview",
          text: JSON.stringify(this.preview, null, 2),
          attrs: { "data-testid": "telemetry-consent-preview" },
        }),
      );
    }

    if (this.error !== null) {
      card.appendChild(
        el(doc, "div", {
          className: "error-banner",
          text: this.error,
          attrs: { "data-testid": "telemetry-consent-error" },
        }),
      );
    }

    const declineBtn = touchButton(
      doc,
      this.submitting ? "保存中..." : "協力しない（OFF のまま）",
      () => {
        void this.submit(false);
      },
      {
        className: "btn btn--secondary telemetry-consent-action-btn",
        attrs: { "data-action": "telemetry-consent-decline" },
      },
    );
    declineBtn.disabled = this.submitting;

    const acceptBtn = touchButton(
      doc,
      this.submitting ? "保存中..." : "協力する（ON にする）",
      () => {
        void this.submit(true);
      },
      {
        className: "btn btn--primary telemetry-consent-action-btn",
        attrs: { "data-action": "telemetry-consent-accept" },
      },
    );
    acceptBtn.disabled = this.submitting;

    card.appendChild(
      el(doc, "div", { className: "telemetry-consent-actions" }, [declineBtn, acceptBtn]),
    );
  }

  private async submit(enabled: boolean): Promise<void> {
    if (this.submitting) {
      return;
    }
    this.submitting = true;
    this.error = null;
    this.requestRender();
    try {
      const updated = await this.store.setTelemetryReportingEnabled(enabled);
      if (updated === null) {
        this.error = "設定の保存に失敗しました。もう一度お試しください。";
        return;
      }
      if (this.store.getState().activeModal.kind === "telemetry_consent") {
        this.store.closeModal();
      }
    } finally {
      this.submitting = false;
      if (this.store.getState().activeModal.kind === "telemetry_consent") {
        this.requestRender();
      }
    }
  }

  private async togglePreview(): Promise<void> {
    if (this.preview !== null) {
      this.preview = null;
      this.requestRender();
      return;
    }
    if (this.previewLoading) {
      return;
    }
    this.previewLoading = true;
    this.error = null;
    this.requestRender();
    try {
      const preview = await this.store.getTelemetryReportingPreview();
      if (preview !== null) {
        this.preview = preview;
        this.error = null;
      } else {
        this.error = "プレビューの取得に失敗しました。もう一度お試しください。";
      }
    } finally {
      this.previewLoading = false;
      if (this.store.getState().activeModal.kind === "telemetry_consent") {
        this.requestRender();
      }
    }
  }
}
