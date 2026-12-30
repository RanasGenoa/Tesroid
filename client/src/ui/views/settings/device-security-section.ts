import { el, touchButton } from "../../dom.js";
import { ICONS, svgSpan } from "../../icons.js";
import type { GeneralTabContext } from "./context.js";
import {
  type DeviceSecurityState,
  renderDeviceAuthPhasePanel,
  stopInvitePoll,
} from "./device-security-wizard.js";

export type { DeviceGateLoadState, DeviceSecurityState } from "./device-security-wizard.js";

export function createDeviceSecurityState(): DeviceSecurityState {
  return {
    loadState: { kind: "IDLE" },
    phase: { kind: "IDLE" },
    pollTimer: null,
    error: null,
    opSeq: 0,
  };
}

export function resetDeviceSecurityState(
  sec: DeviceSecurityState,
  onAbortPendingOnboarding?: () => void,
): void {
  const shouldAbort =
    sec.phase.kind === "ONBOARD_WAIT_QR" ||
    (sec.phase.kind === "ONBOARD_CAR_CONFIRM" && !sec.phase.submitting);
  sec.opSeq += 1;
  stopInvitePoll(sec);
  sec.loadState = { kind: "IDLE" };
  sec.phase = { kind: "IDLE" };
  sec.error = null;
  if (shouldAbort && onAbortPendingOnboarding !== undefined) {
    onAbortPendingOnboarding();
  }
}

// Spec: docs/specs/07-ui-hud-settings.md#2.4 / AC-24・AC-26・AC-27・AC-28
export function renderDeviceSecuritySection(
  doc: Document,
  ctx: GeneralTabContext,
  sec: DeviceSecurityState,
): HTMLElement {
  if (sec.loadState.kind === "IDLE") {
    sec.loadState = { kind: "LOADING" };
    const seq = sec.opSeq;
    void ctx.store.getDeviceGateStatus().then((res) => {
      if (seq !== sec.opSeq) return;
      if (res.ok) {
        sec.loadState = { kind: "READY", status: res.data };
        sec.error = null;
      } else {
        sec.loadState = { kind: "ERROR", message: res.error };
        sec.error = res.error;
      }
      ctx.rerender();
    });
  }

  const readyStatus = sec.loadState.kind === "READY" ? sec.loadState.status : null;
  const isReady = readyStatus !== null;
  const isError = sec.loadState.kind === "ERROR";
  const gateEnabled = readyStatus?.enabled === true;
  const adminCountText = readyStatus !== null ? String(readyStatus.adminCount) : "-";
  const carCountText = readyStatus !== null ? String(readyStatus.carCount) : "-";
  const badgeText = isReady
    ? gateEnabled
      ? "ON（有効）"
      : "OFF（既定）"
    : isError
      ? "取得失敗"
      : "確認中...";

  const children: HTMLElement[] = [
    el(doc, "div", { className: "settings-section__head" }, [
      el(doc, "div", { className: "settings-section__title" }, [
        svgSpan(doc, ICONS.lock),
        el(doc, "span", { text: "デバイス認証（オプション）" }),
      ]),
      el(doc, "span", {
        className: "settings-auto-badge",
        text: badgeText,
        attrs: { "data-testid": "device-gate-badge" },
      }),
    ]),
    el(doc, "p", {
      className: "form-hint",
      text: `管理用スマホ: ${adminCountText} 台 / 承認済み車載端末: ${carCountText} 台。固定ドメインの HTTPS URL（*.workers.dev や独自ドメイン等）向け（管理 URL: /pair/admin/）。`,
    }),
    el(doc, "p", {
      className: "form-hint",
      text: "初回手順: ① 注意事項確認 → ② スマホ QR 登録 → ③ この車両を登録して同時 ON（OFF にすると全登録端末・Cookie・PIN 省略設定は初期化されます）。",
    }),
  ];

  if (sec.error !== null) {
    children.push(
      el(doc, "div", {
        className: "error-banner",
        text: sec.error,
        attrs: { "data-testid": "device-gate-error" },
      }),
    );
  }

  const mainLabel = !isReady
    ? isError
      ? "状態を取得できません"
      : "状態を確認中..."
    : gateEnabled
      ? "デバイス認証を OFF"
      : "デバイス認証を有効にする";
  const actionButtons: HTMLElement[] = [
    touchButton(
      doc,
      mainLabel,
      () => {
        if (sec.loadState.kind !== "READY") return;
        sec.opSeq += 1;
        stopInvitePoll(sec, ctx);
        sec.error = null;
        sec.phase = gateEnabled
          ? { kind: "DISABLE_CONFIRM", submitting: false }
          : { kind: "ONBOARD_NOTICE", submitting: false };
        ctx.rerender();
      },
      {
        className: gateEnabled ? "btn btn--secondary btn--sm" : "btn btn--primary btn--sm",
        disabled: ctx.isReadOnly || !isReady,
        attrs: { "data-action": "device-gate-toggle" },
      },
    ),
  ];

  if (isError) {
    actionButtons.push(
      touchButton(
        doc,
        "再読み込み",
        () => {
          sec.opSeq += 1;
          sec.error = null;
          sec.loadState = { kind: "IDLE" };
          ctx.rerender();
        },
        {
          className: "btn btn--secondary btn--sm",
          disabled: ctx.isReadOnly,
          attrs: { "data-action": "device-gate-retry" },
        },
      ),
    );
  }

  if (gateEnabled) {
    actionButtons.push(
      touchButton(
        doc,
        "管理用スマホを追加招待",
        () => {
          const seq = ++sec.opSeq;
          stopInvitePoll(sec, ctx);
          sec.error = null;
          void ctx.store.createAdminInvite().then((res) => {
            if (seq !== sec.opSeq) return;
            if (res.ok) {
              sec.phase = { kind: "EXTRA_INVITE_QR", invite: res.data };
            } else {
              sec.error = res.error;
            }
            ctx.rerender();
          });
        },
        {
          className: "btn btn--secondary btn--sm",
          disabled: ctx.isReadOnly,
          attrs: { "data-action": "admin-invite-create" },
        },
      ),
    );
  }

  children.push(el(doc, "div", { className: "row-actions" }, actionButtons));

  const panel = renderDeviceAuthPhasePanel(doc, ctx, sec);
  if (panel !== null) {
    children.push(panel);
  }

  return el(
    doc,
    "div",
    {
      className: "settings-section settings-section--compact",
      attrs: { "data-testid": "settings-device-security" },
    },
    children,
  );
}
