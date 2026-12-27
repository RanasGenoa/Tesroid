import {
  AUDIO_BITRATE_OPTIONS,
  DISPLAY_SCALE_UI_OPTIONS,
  TARGET_BUFFER_MS_OPTIONS,
} from "@tesroid/shared";
import type { AppState } from "../../../state/index.js";
import { el, touchButton } from "../../dom.js";
import { ICONS, svgSpan } from "../../icons.js";
import { pickerControl } from "../../touch-picker.js";
import type { GeneralTabContext } from "./context.js";
import {
  createDeviceSecurityState,
  type DeviceSecurityState,
  renderDeviceSecuritySection,
  resetDeviceSecurityState,
} from "./device-security-section.js";
import type { GeneralDraft } from "./draft.js";
import { renderPerformanceSection } from "./performance-section.js";

function displayScaleLabel(scale: number): string {
  return scale === 100 ? "100% (既定)" : `${scale}%`;
}

const TARGET_BUFFER_GUIDANCE: Readonly<Record<number, string>> = {
  0: "オフ 0.1秒（超低遅延優先）",
  2000: "軽量 2秒（Intel/MCU2 向け・約 280KB）",
  5000: "標準 5秒（市街地向け・約 700KB）",
  10000: "推奨 10秒（既定・トンネル/郊外・Ryzen 推奨）",
  20000: "拡張 20秒（山間部/長大トンネル・約 13MB）",
  30000: "最大 30秒（弱電波・極限耐障害・約 19MB）",
};

function targetBufferLabel(ms: number): string {
  return TARGET_BUFFER_GUIDANCE[ms] ?? `${ms.toLocaleString("en-US")} ms`;
}

function audioBitrateLabel(bps: number): string {
  const kbps = Math.round(bps / 1_000);
  return bps === 128_000 ? `${kbps} kbps (既定)` : `${kbps} kbps`;
}

export interface GeneralTabState {
  error: string | null;
  statusMessage: string | null;
  deviceSecurity: DeviceSecurityState;
}

export function createGeneralTabState(): GeneralTabState {
  return {
    error: null,
    statusMessage: null,
    deviceSecurity: createDeviceSecurityState(),
  };
}

export function resetGeneralTabState(
  tab: GeneralTabState,
  onAbortPendingOnboarding?: () => void,
): void {
  tab.error = null;
  tab.statusMessage = null;
  resetDeviceSecurityState(tab.deviceSecurity, onAbortPendingOnboarding);
}

// Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-16)
export function renderGeneralTab(
  doc: Document,
  state: AppState,
  draft: GeneralDraft | null,
  ctx: GeneralTabContext,
  tab: GeneralTabState,
  onChangePin: (draft: GeneralDraft) => Promise<void>,
  onOpenFactoryReset: () => void,
): HTMLElement {
  const root = el(doc, "div", {
    className: "settings-stack",
    attrs: { "data-testid": "settings-tab-general" },
  });

  if (draft === null) {
    root.appendChild(el(doc, "p", { text: "設定を読み込み中..." }));
    return root;
  }

  const err = tab.error ?? state.errorBanner;
  if (err !== null) {
    root.appendChild(
      el(doc, "div", {
        className: "error-banner",
        text: err,
        attrs: { "data-testid": "settings-general-error" },
      }),
    );
  }
  if (tab.statusMessage !== null) {
    root.appendChild(
      el(doc, "div", {
        className: "success-banner",
        text: tab.statusMessage,
        attrs: { "data-testid": "settings-general-status" },
      }),
    );
  }

  // 1. 表示・バッファ・音声（最頻出セクションを最上部へ配置し、選択と同時に即時保存）
  const scaleControl = pickerControl(
    doc,
    "settings-display-scale",
    displayScaleLabel(draft.displayScale),
    () => {
      void ctx
        .openOptionPicker(
          doc,
          "settings-display-scale",
          "ブラウザ表示拡大率",
          DISPLAY_SCALE_UI_OPTIONS.map((scale) => ({
            label: displayScaleLabel(scale),
            value: scale,
          })),
          draft.displayScale,
        )
        .then((value) => {
          if (value === null) {
            return;
          }
          draft.displayScale = value;
          void ctx.savePatch({ stream: { displayScale: value } });
        });
    },
    { disabled: ctx.isReadOnly },
  );

  const audioControl = pickerControl(
    doc,
    "settings-audio-bitrate",
    audioBitrateLabel(draft.audioBitrate),
    () => {
      void ctx
        .openOptionPicker(
          doc,
          "settings-audio-bitrate",
          "音声ビットレート",
          AUDIO_BITRATE_OPTIONS.map((bps) => ({
            label: audioBitrateLabel(bps),
            value: bps,
          })),
          draft.audioBitrate,
        )
        .then((value) => {
          if (value === null) {
            return;
          }
          draft.audioBitrate = value;
          void ctx.savePatch({ stream: { audioBitrate: value } });
        });
    },
    { disabled: ctx.isReadOnly },
  );

  const bufferControl = pickerControl(
    doc,
    "settings-target-buffer",
    targetBufferLabel(draft.targetBufferMs),
    () => {
      void ctx
        .openOptionPicker(
          doc,
          "settings-target-buffer",
          "先行バッファ深度",
          TARGET_BUFFER_MS_OPTIONS.map((ms) => ({
            label: targetBufferLabel(ms),
            value: ms,
          })),
          draft.targetBufferMs,
        )
        .then((value) => {
          if (value === null) {
            return;
          }
          draft.targetBufferMs = value;
          void ctx.savePatch({ stream: { targetBufferMs: value } });
        });
    },
    { disabled: ctx.isReadOnly },
  );

  root.appendChild(
    el(doc, "div", { className: "settings-section settings-section--compact" }, [
      el(doc, "div", { className: "settings-section__head" }, [
        el(doc, "div", { className: "settings-section__title" }, [
          svgSpan(doc, ICONS.monitor),
          el(doc, "span", { text: "表示・バッファ・音声" }),
        ]),
        el(doc, "span", { className: "settings-auto-badge", text: "変更は即時反映" }),
      ]),
      el(doc, "div", { className: "settings-grid-2" }, [
        el(doc, "div", { className: "form-field form-field--compact" }, [
          el(doc, "label", { text: "ブラウザ表示拡大率" }),
          scaleControl,
        ]),
        el(doc, "div", { className: "form-field form-field--compact" }, [
          el(doc, "label", { text: "音声ビットレート" }),
          audioControl,
        ]),
      ]),
      el(doc, "div", { className: "form-field form-field--compact" }, [
        el(doc, "label", { text: "先行バッファ深度" }),
        bufferControl,
      ]),
    ]),
  );

  // 2. サーバー映像パフォーマンス & クライアント負荷プロファイル
  root.appendChild(renderPerformanceSection(doc, state, draft, ctx));

  // 3. 端末承認ゲート（既定 OFF・オンデマンド QR 招待）
  root.appendChild(renderDeviceSecuritySection(doc, ctx, tab.deviceSecurity));

  // 4. セキュリティ (PIN 変更) — 変更頻度が低いため最下部へ配置し、誤送信防止のため専用ボタンで確定
  const pinInput = el(doc, "input", {
    className: "form-input form-input--compact",
    attrs: {
      type: "password",
      inputmode: "numeric",
      placeholder: "新しい PIN (4〜8 桁半角数字)",
      "data-testid": "settings-pin-input",
    },
  });
  pinInput.value = draft.pin;
  pinInput.disabled = ctx.isReadOnly;
  pinInput.addEventListener("input", () => {
    draft.pin = pinInput.value;
  });

  root.appendChild(
    el(doc, "div", { className: "settings-section settings-section--compact" }, [
      el(doc, "div", { className: "settings-section__title" }, [
        svgSpan(doc, ICONS.lock),
        el(doc, "span", { text: "セキュリティ (PIN 変更)" }),
      ]),
      el(doc, "div", { className: "settings-inline-row" }, [
        pinInput,
        touchButton(
          doc,
          "PIN を変更",
          () => {
            void onChangePin(draft);
          },
          {
            className: "btn btn--secondary btn--sm",
            disabled: ctx.isReadOnly,
            attrs: { "data-action": "settings-pin-save" },
          },
        ),
      ]),
    ]),
  );

  // 4. データ初期化（完全リセット）— いつでもオンボードガイドからやり直せる導線
  root.appendChild(
    el(doc, "div", { className: "settings-section settings-section--compact" }, [
      el(doc, "div", { className: "settings-section__title" }, [
        svgSpan(doc, ICONS.alert),
        el(doc, "span", { text: "データ初期化（完全リセット）" }),
      ]),
      el(doc, "p", {
        className: "form-hint",
        text: "保存済みの設定・PIN・ブラウザのログイン情報をすべて削除してコンテナを再起動し、初回オンボードガイドからやり直します。",
      }),
      el(doc, "div", { className: "row-actions" }, [
        touchButton(doc, "保存データを完全リセット", onOpenFactoryReset, {
          className: "btn btn--danger btn--sm",
          disabled: ctx.isReadOnly,
          attrs: { "data-action": "settings-factory-reset" },
        }),
      ]),
    ]),
  );

  return root;
}
