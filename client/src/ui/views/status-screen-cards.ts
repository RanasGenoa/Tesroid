import type { AppState, AppStore } from "../../state/index.js";
import { el, touchButton } from "../dom.js";
import { ICONS, svgSpan } from "../icons.js";
import { formatConnectionAttemptDetail } from "./connection-status-formatter.js";

export type StatusCardRoute =
  | "CONNECTING"
  | "CONNECTION_ERROR"
  | "LOCKED"
  | "SUPERSEDED_4000"
  | "CONFLICT_4009";

// Spec: docs/specs/02-session-multidisplay.md#2.2
export function renderStatusScreenCard(
  doc: Document,
  route: StatusCardRoute,
  state: AppState,
  store: AppStore,
): HTMLElement {
  switch (route) {
    case "CONNECTING": {
      const attempt = formatConnectionAttemptDetail(state.connectionPhase);
      return el(
        doc,
        "section",
        { className: "screen-card status-card", attrs: { "data-testid": "route-connecting" } },
        [
          el(doc, "div", { className: "spinner" }),
          el(doc, "h2", { text: "接続中..." }),
          el(doc, "span", {
            className: `connection-phase-badge connection-phase-badge--${attempt.tone}`,
            text: attempt.badge,
            attrs: { "data-testid": "connecting-transport-badge" },
          }),
          el(doc, "p", {
            className: "connection-phase-detail",
            text: attempt.detail,
            attrs: { "data-testid": "connecting-transport-detail" },
          }),
        ],
      );
    }

    case "CONNECTION_ERROR":
      return el(
        doc,
        "section",
        {
          className: "screen-card status-card",
          attrs: { "data-testid": "route-connection-error" },
        },
        [
          svgSpan(doc, ICONS.alertLarge),
          el(doc, "h2", { text: "接続エラー" }),
          el(doc, "p", {
            text: "サーバーに接続できません（ロックアウト停止中または起動中の可能性があります）。",
          }),
          ...(state.errorBanner !== null
            ? [el(doc, "div", { className: "error-banner", text: state.errorBanner })]
            : []),
          el(doc, "div", { className: "row-actions" }, [
            touchButton(
              doc,
              "再試行",
              () => {
                void store.bootstrap();
              },
              { className: "btn btn--primary", attrs: { "data-action": "retry-bootstrap" } },
            ),
          ]),
        ],
      );

    case "LOCKED":
      return el(
        doc,
        "section",
        { className: "screen-card lockout-card", attrs: { "data-testid": "route-locked" } },
        [
          svgSpan(doc, ICONS.alertLarge),
          el(doc, "h2", { className: "lockout-title", text: "セキュリティロックアウト" }),
          el(doc, "p", {
            text: "PIN 認証の連続失敗回数が上限（10 回）に達したため、ブルートフォース攻撃保護のためサーバーが停止しました。",
          }),
          el(doc, "div", { className: "lockout-steps" }, [
            el(doc, "div", {
              className: "lockout-steps__heading",
              text: "解除手順（管理者向け）",
            }),
            el(doc, "ol", {}, [
              el(doc, "li", {}, [
                "サーバー永続ボリューム内の ",
                el(doc, "code", { text: "lockout.json" }),
                " を削除してください。",
              ]),
              el(doc, "li", {}, [
                el(doc, "code", { text: "docker compose restart" }),
                " 等でコンテナを再起動してください。",
              ]),
            ]),
          ]),
          ...(state.errorBanner !== null
            ? [el(doc, "div", { className: "error-banner", text: state.errorBanner })]
            : []),
        ],
      );

    case "SUPERSEDED_4000":
      return el(
        doc,
        "section",
        {
          className: "screen-card status-card",
          attrs: { "data-testid": "route-superseded-4000" },
        },
        [
          svgSpan(doc, ICONS.monitor),
          el(doc, "h2", { text: "接続が引き継がれました" }),
          el(doc, "p", {
            text: "新しい接続（別タブまたは再接続）に引き継がれました。自動再接続は停止しています。",
          }),
          el(doc, "div", { className: "row-actions" }, [
            touchButton(
              doc,
              "再接続する",
              () => {
                store.reconnectFromSuperseded();
              },
              {
                className: "btn btn--primary",
                attrs: { "data-action": "reconnect-superseded" },
              },
            ),
            touchButton(
              doc,
              "PIN 画面へ戻る",
              () => {
                store.returnToPin();
              },
              { className: "btn btn--secondary", attrs: { "data-action": "return-to-pin" } },
            ),
          ]),
        ],
      );

    case "CONFLICT_4009":
      return el(
        doc,
        "section",
        {
          className: "screen-card status-card",
          attrs: { "data-testid": "route-conflict-4009" },
        },
        [
          svgSpan(doc, ICONS.alertLarge),
          el(doc, "h2", { text: "セッション競合エラー" }),
          el(doc, "p", {
            text:
              state.lastCloseReason ??
              "他の端末または新しいプライマリセッションが接続されたため、この接続は終了しました。",
          }),
          el(doc, "div", { className: "row-actions" }, [
            touchButton(
              doc,
              "PIN 画面へ戻る",
              () => {
                store.returnToPin();
              },
              { className: "btn btn--primary", attrs: { "data-action": "return-to-pin" } },
            ),
          ]),
        ],
      );
  }
}
