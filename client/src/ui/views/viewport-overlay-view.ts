import type { HealthResponse } from "@tesroid/shared";
import {
  type AppState,
  type AppStore,
  connectionPhaseRenderKey,
  isPrimaryAuthorityRole,
} from "../../state/index.js";
import { el, getDoc, touchButton } from "../dom.js";
import { ICONS, svgSpan } from "../icons.js";
import { formatConnectionAttemptDetail } from "./connection-status-formatter.js";

export class ViewportOverlayView {
  private readonly store: AppStore;
  private container: HTMLElement | null = null;
  private lastRenderKey: string | null = null;

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  constructor(store: AppStore) {
    this.store = store;
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.1
  mount(container: HTMLElement): void {
    this.container = container;
    this.lastRenderKey = null;
    this.render(this.store.getState());
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  unmount(): void {
    if (this.container !== null) {
      this.container.replaceChildren();
    }
    this.lastRenderKey = null;
    this.container = null;
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  render(state: AppState): void {
    if (this.container === null) {
      return;
    }

    const renderKey = [
      state.route,
      state.role ?? "",
      state.powerState,
      state.wsStatus,
      state.localBufferSurvivalActive ? "1" : "0",
      state.audioUnlockNeeded ? "1" : "0",
      state.errorBanner ?? "",
      state.health?.powerState ?? "",
      state.health?.encoder.running ? "1" : "0",
      connectionPhaseRenderKey(state.connectionPhase),
    ].join("|");
    if (renderKey === this.lastRenderKey) {
      return;
    }
    this.lastRenderKey = renderKey;

    if (state.route !== "STREAMING") {
      this.container.replaceChildren();
      return;
    }

    const doc = getDoc(this.container);
    const isPrimary = isPrimaryAuthorityRole(state.role);

    if (state.role === "SECONDARY_STANDBY") {
      this.container.replaceChildren(
        el(
          doc,
          "div",
          {
            className: "viewport-overlay",
            attrs: { "data-testid": "overlay-rear-standby" },
          },
          [
            el(doc, "div", { className: "notice-card" }, [
              svgSpan(doc, ICONS.monitor),
              el(doc, "h2", { text: "後席待機中" }),
              el(doc, "p", { text: "前席（プライマリ）が接続すると自動で視聴を開始します。" }),
              touchButton(
                doc,
                "切断",
                () => {
                  this.store.disconnectExplicit();
                },
                { className: "btn btn--danger", attrs: { "data-action": "standby-disconnect" } },
              ),
            ]),
          ],
        ),
      );
      return;
    }

    if (state.powerState === "SLEEP_PAUSED") {
      const overlay = el(doc, "div", {
        className: "viewport-overlay",
        attrs: { "data-testid": "overlay-sleep-paused" },
      });
      if (isPrimary) {
        overlay.addEventListener("click", (event) => {
          const target = event.target as HTMLElement | null;
          if (target?.getAttribute("data-action") === "sleep-disconnect") {
            return;
          }
          void this.store.resumeSystem();
        });
      }
      const actions = el(doc, "div", { className: "row-actions" });
      if (isPrimary) {
        actions.appendChild(
          touchButton(
            doc,
            "復帰",
            () => {
              void this.store.resumeSystem();
            },
            { className: "btn btn--primary", attrs: { "data-action": "sleep-resume" } },
          ),
        );
      }
      actions.appendChild(
        touchButton(
          doc,
          "切断",
          () => {
            this.store.disconnectExplicit();
          },
          { className: "btn btn--danger", attrs: { "data-action": "sleep-disconnect" } },
        ),
      );

      // 仕様 07 AC-07B: スリープ中も Browser/配信の稼働状態バッジをヘルス API 実データで示す。
      overlay.appendChild(
        el(doc, "div", { className: "notice-card" }, [
          el(doc, "div", { className: "spinner", attrs: { "data-testid": "overlay-spinner" } }),
          el(doc, "h2", { text: "スリープ中" }),
          el(doc, "p", {
            text: isPrimary
              ? "画面または「復帰」をタップしてブラウザを再開します。"
              : "プライマリ端末による復帰を待っています。",
          }),
          this.buildStatusRow(doc, state.health),
          actions,
        ]),
      );
      this.container.replaceChildren(overlay);
      return;
    }

    if (state.powerState === "STARTING" || state.powerState === "STOPPED") {
      // Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-07) — スピナーと Browser/配信の稼働状態バッジをヘルス API 実データで示す。
      const statusRow = this.buildStatusRow(doc, state.health);
      this.container.replaceChildren(
        el(
          doc,
          "div",
          {
            className: "viewport-overlay",
            attrs: { "data-testid": "overlay-starting" },
          },
          [
            el(doc, "div", { className: "notice-card" }, [
              el(doc, "div", { className: "spinner", attrs: { "data-testid": "overlay-spinner" } }),
              el(doc, "h2", { text: "起動中..." }),
              el(doc, "p", { text: "仮想ブラウザとエンコーダを起動しています。" }),
              statusRow,
            ]),
          ],
        ),
      );
      return;
    }

    if (state.powerState === "RESTARTING") {
      this.container.replaceChildren(
        el(
          doc,
          "div",
          {
            className: "viewport-overlay",
            attrs: { "data-testid": "overlay-restarting" },
          },
          [
            el(doc, "div", { className: "notice-card" }, [
              el(doc, "div", { className: "spinner" }),
              el(doc, "h2", { text: "復帰 / 再起動中..." }),
              el(doc, "p", { text: "仮想ブラウザと配信を再起動しています。" }),
            ]),
          ],
        ),
      );
      return;
    }

    if (state.powerState === "ERROR") {
      this.container.replaceChildren(
        el(
          doc,
          "div",
          {
            className: "viewport-overlay",
            attrs: { "data-testid": "overlay-error" },
          },
          [
            el(doc, "div", { className: "notice-card" }, [
              svgSpan(doc, ICONS.alertLarge),
              el(doc, "h2", { text: "エラーが発生しました" }),
              el(doc, "p", {
                text: state.errorBanner ?? "ブラウザまたはエンコーダで異常が発生しました。",
              }),
              el(doc, "div", { className: "row-actions" }, [
                ...(isPrimary
                  ? [
                      touchButton(
                        doc,
                        "ブラウザを再起動",
                        () => {
                          void this.store.restartBrowser();
                        },
                        {
                          className: "btn btn--primary",
                          attrs: { "data-action": "error-restart" },
                        },
                      ),
                    ]
                  : []),
                touchButton(
                  doc,
                  "切断",
                  () => {
                    this.store.disconnectExplicit();
                  },
                  { className: "btn btn--danger", attrs: { "data-action": "error-disconnect" } },
                ),
              ]),
            ]),
          ],
        ),
      );
      return;
    }

    if (state.wsStatus !== "CONNECTED" && !state.localBufferSurvivalActive) {
      const attempt = formatConnectionAttemptDetail(state.connectionPhase);
      this.container.replaceChildren(
        el(
          doc,
          "div",
          {
            className: "viewport-overlay",
            attrs: { "data-testid": "overlay-disconnected" },
          },
          [
            el(doc, "div", { className: "notice-card" }, [
              el(doc, "div", { className: "spinner" }),
              el(doc, "h2", { text: "再接続中..." }),
              el(doc, "span", {
                className: `connection-phase-badge connection-phase-badge--${attempt.tone}`,
                text: attempt.badge,
                attrs: { "data-testid": "reconnecting-transport-badge" },
              }),
              el(doc, "p", {
                className: "connection-phase-detail",
                text: attempt.detail,
                attrs: { "data-testid": "reconnecting-transport-detail" },
              }),
              touchButton(
                doc,
                "切断",
                () => {
                  this.store.disconnectExplicit();
                },
                {
                  className: "btn btn--danger",
                  attrs: { "data-action": "disconnect-from-overlay" },
                },
              ),
            ]),
          ],
        ),
      );
      return;
    }

    if (state.audioUnlockNeeded && isPrimary) {
      const unlockBtn = el(
        doc,
        "button",
        {
          className: "btn btn--primary",
          attrs: { type: "button", "data-action": "unlock-audio" },
        },
        [svgSpan(doc, ICONS.volume2), el(doc, "span", { text: "タップして音声再生を有効化" })],
      );
      unlockBtn.addEventListener("click", () => {
        void this.store.unlockAudioOnGesture();
      });
      this.container.replaceChildren(
        el(doc, "div", { className: "audio-unlock-banner" }, [unlockBtn]),
      );
      return;
    }

    this.container.replaceChildren();
  }

  // 仕様 07 AC-07B: 稼働状態バッジはヘルス API 実データのみを反映する（起動中・スリープ中共通）。
  private buildStatusRow(
    doc: ReturnType<typeof getDoc>,
    health: HealthResponse | null,
  ): HTMLElement {
    const browserLabel =
      health === null
        ? "確認中"
        : health.powerState === "ACTIVE"
          ? "稼働中"
          : health.powerState === "STARTING"
            ? "準備中"
            : health.powerState === "SLEEP_PAUSED"
              ? "一時停止"
              : health.powerState === "RESTARTING"
                ? "再起動中"
                : "停止中";
    const browserOn = health !== null && health.powerState === "ACTIVE";
    const encoderRunning = health?.encoder.running === true;
    return el(doc, "div", { className: "overlay-status-row" }, [
      el(
        doc,
        "span",
        {
          className: browserOn ? "hud-badge status-badge--on" : "hud-badge status-badge--off",
          attrs: { "data-testid": "overlay-badge-browser" },
        },
        [
          el(doc, "span", { className: "status-dot" }),
          el(doc, "span", { text: `Browser: ${browserLabel}` }),
        ],
      ),
      el(
        doc,
        "span",
        {
          className: encoderRunning ? "hud-badge status-badge--on" : "hud-badge status-badge--off",
          attrs: { "data-testid": "overlay-badge-encoder" },
        },
        [
          el(doc, "span", { className: "status-dot" }),
          el(doc, "span", { text: `配信: ${encoderRunning ? "送信中" : "待機中"}` }),
        ],
      ),
    ]);
  }
}
