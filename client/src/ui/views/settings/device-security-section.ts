import { el, touchButton } from "../../dom.js";
import { ICONS, svgSpan } from "../../icons.js";
import type { GeneralTabContext } from "./context.js";
import {
  type DeviceSecurityState,
  renderDeviceAuthPhasePanel,
  stopInvitePoll,
} from "./device-security-wizard.js";

export type { DeviceSecurityState } from "./device-security-wizard.js";

export function createDeviceSecurityState(): DeviceSecurityState {
  return {
    status: null,
    loaded: false,
    loading: false,
    phase: { kind: "IDLE" },
    pollTimer: null,
    error: null,
  };
}

export function resetDeviceSecurityState(sec: DeviceSecurityState): void {
  stopInvitePoll(sec);
  sec.status = null;
  sec.loaded = false;
  sec.loading = false;
  sec.phase = { kind: "IDLE" };
  sec.error = null;
}

// Spec: docs/specs/07-ui-hud-settings.md#2.4 / AC-24・AC-26 (既定 OFF・3 ステップ初回ウィザード・オンデマンド QR 招待)
export function renderDeviceSecuritySection(
  doc: Document,
  ctx: GeneralTabContext,
  sec: DeviceSecurityState,
): HTMLElement {
  if (!sec.loaded && !sec.loading) {
    sec.loading = true;
    void ctx.store.getDeviceGateStatus().then((res) => {
      sec.loading = false;
      sec.loaded = true;
      if (res.ok) {
        sec.status = res.data;
        sec.error = null;
      } else {
        sec.error = res.error;
      }
      ctx.rerender();
    });
  }

  const gateEnabled = sec.status?.enabled === true;
  const adminCount = sec.status?.adminCount ?? 0;
  const carCount = sec.status?.carCount ?? 0;
  const needsOnboarding = adminCount === 0 || carCount === 0;

  const children: HTMLElement[] = [
    el(doc, "div", { className: "settings-section__head" }, [
      el(doc, "div", { className: "settings-section__title" }, [
        svgSpan(doc, ICONS.lock),
        el(doc, "span", { text: "デバイス認証（オプション）" }),
      ]),
      el(doc, "span", {
        className: "settings-auto-badge",
        text: gateEnabled ? "ON（有効）" : "OFF（既定）",
        attrs: { "data-testid": "device-gate-badge" },
      }),
    ]),
    el(doc, "p", {
      className: "form-hint",
      text: `管理用スマホ: ${adminCount} 台 / 承認済み車載端末: ${carCount} 台。固定ドメインの HTTPS 環境向け（管理 URL: /pair/admin/）。`,
    }),
    el(doc, "p", {
      className: "form-hint",
      text: "初回手順: ① 注意事項確認 → ② スマホ QR 登録 → ③ この車両を PIN で登録して同時 ON（途中離脱しても OFF のまま）。",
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

  const mainLabel = gateEnabled
    ? "デバイス認証を OFF"
    : needsOnboarding
      ? "デバイス認証をセットアップして ON"
      : "デバイス認証を ON";

  children.push(
    el(doc, "div", { className: "row-actions" }, [
      touchButton(
        doc,
        mainLabel,
        () => {
          stopInvitePoll(sec, ctx);
          sec.error = null;
          if (gateEnabled) {
            void ctx.store.setDeviceGateEnabled(false).then((res) => {
              if (res.ok) {
                sec.status = res.data;
              } else {
                sec.error = res.error;
              }
              ctx.rerender();
            });
            return;
          }
          sec.phase = needsOnboarding ? { kind: "ONBOARD_NOTICE" } : { kind: "REENABLE_CONFIRM" };
          ctx.rerender();
        },
        {
          className: gateEnabled ? "btn btn--secondary btn--sm" : "btn btn--primary btn--sm",
          disabled: ctx.isReadOnly,
          attrs: { "data-action": "device-gate-toggle" },
        },
      ),
      touchButton(
        doc,
        "管理用スマホを追加招待",
        () => {
          stopInvitePoll(sec, ctx);
          sec.error = null;
          void ctx.store.createAdminInvite().then((res) => {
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
    ]),
  );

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
