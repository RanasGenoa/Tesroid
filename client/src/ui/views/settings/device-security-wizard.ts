import type { AdminInviteResponse, DeviceGateStatusResponse } from "@tesroid/shared";
import { el, touchButton } from "../../dom.js";
import type { GeneralTabContext } from "./context.js";

type InvitePollTimerHandle = ReturnType<GeneralTabContext["clock"]["setTimeout"]>;

export type DeviceGateLoadState =
  | { readonly kind: "IDLE" }
  | { readonly kind: "LOADING" }
  | { readonly kind: "READY"; readonly status: DeviceGateStatusResponse }
  | { readonly kind: "ERROR"; readonly message: string };

export type DeviceAuthUiPhase =
  | { readonly kind: "IDLE" }
  | { kind: "ONBOARD_NOTICE"; submitting: boolean }
  | { readonly kind: "ONBOARD_WAIT_QR"; readonly invite: AdminInviteResponse }
  | {
      kind: "ONBOARD_CAR_CONFIRM";
      pinless: boolean;
      submitting: boolean;
    }
  | { kind: "DISABLE_CONFIRM"; submitting: boolean }
  | { readonly kind: "EXTRA_INVITE_QR"; readonly invite: AdminInviteResponse };

export interface DeviceSecurityState {
  loadState: DeviceGateLoadState;
  phase: DeviceAuthUiPhase;
  pollTimer: InvitePollTimerHandle | null;
  error: string | null;
  opSeq: number;
}

export const DEVICE_AUTH_NOTICES: readonly string[] = [
  "固定ドメインの HTTPS URL が必須です（再起動等で URL が動的に変わる環境では Cookie が引き継がれず使用できません）。",
  "端末識別は Cookie で行います。別ブラウザへの切替・シークレットモード・Cookie 削除・機種変更をすると未承認扱いとなりログインできなくなります。",
  "管理用スマホで開いた /pair/admin/ を標準ブラウザのブックマークに必ず保存してください（「ホーム画面に追加」によるアプリ化は OS 仕様で Cookie 領域が分離されるため非対応です）。",
  "万一スマホ紛失や Cookie 消失で入れなくなった場合は、サーバー永続データ内の device-auth.json を削除して再起動すると、設定や Chrome ログインを保持したまま解除できます。",
];

export const INVITE_POLL_INTERVAL_MS = 2_000;

export function buildSafeQrElement(doc: Document, svgMarkup: string): HTMLElement {
  const wrap = el(doc, "div", {
    className: "qr-svg-wrap",
    attrs: { "data-testid": "admin-invite-qr-svg" },
  });
  const Parser = globalThis.DOMParser;
  if (typeof Parser === "function") {
    const parsed = new Parser().parseFromString(svgMarkup, "image/svg+xml");
    const svg = parsed.documentElement;
    if (svg && svg.nodeName.toLowerCase() === "svg") {
      for (const unsafe of [...svg.querySelectorAll("script, foreignObject")]) {
        unsafe.remove();
      }
      for (const node of [svg, ...svg.querySelectorAll("*")]) {
        for (const attr of [...node.attributes]) {
          if (attr.name.toLowerCase().startsWith("on")) {
            node.removeAttribute(attr.name);
          }
        }
      }
      wrap.appendChild(doc.importNode(svg, true));
      return wrap;
    }
  }
  wrap.textContent = "QR";
  return wrap;
}

export function stopInvitePoll(sec: DeviceSecurityState, ctx?: GeneralTabContext): void {
  if (sec.pollTimer !== null) {
    if (ctx !== undefined) {
      ctx.clock.clearTimeout(sec.pollTimer);
    } else {
      sec.pollTimer.cancel();
    }
    sec.pollTimer = null;
  }
}

export function startInvitePoll(
  sec: DeviceSecurityState,
  ctx: GeneralTabContext,
  inviteId: string,
): void {
  stopInvitePoll(sec, ctx);
  const seq = sec.opSeq;
  const scheduleNext = () => {
    sec.pollTimer = ctx.clock.setTimeout(() => {
      sec.pollTimer = null;
      if (
        seq !== sec.opSeq ||
        sec.phase.kind !== "ONBOARD_WAIT_QR" ||
        sec.phase.invite.inviteId !== inviteId
      ) {
        return;
      }
      void ctx.store.getAdminInviteStatus(inviteId).then((res) => {
        if (
          seq !== sec.opSeq ||
          sec.phase.kind !== "ONBOARD_WAIT_QR" ||
          sec.phase.invite.inviteId !== inviteId
        ) {
          return;
        }
        if (!res.ok) {
          scheduleNext();
          return;
        }
        if (res.data.state === "consumed") {
          sec.error = null;
          if (sec.loadState.kind === "READY") {
            sec.loadState = {
              kind: "READY",
              status: {
                ...sec.loadState.status,
                adminCount: Math.max(1, sec.loadState.status.adminCount),
              },
            };
          }
          sec.phase = {
            kind: "ONBOARD_CAR_CONFIRM",
            pinless: false,
            submitting: false,
          };
          ctx.rerender();
          return;
        }
        if (res.data.state === "expired" || res.data.state === "unknown") {
          sec.error = "招待 QR の有効期限が切れました。もう一度発行してください。";
          sec.phase = { kind: "ONBOARD_NOTICE", submitting: false };
          ctx.rerender();
          return;
        }
        scheduleNext();
      });
    }, INVITE_POLL_INTERVAL_MS);
  };
  scheduleNext();
}

function buildNoticeList(doc: Document): HTMLElement {
  return el(
    doc,
    "ul",
    { className: "device-auth-notices" },
    DEVICE_AUTH_NOTICES.map((text) => el(doc, "li", { text })),
  );
}

function cancelOnboardingAndReset(sec: DeviceSecurityState, ctx: GeneralTabContext): void {
  const seq = ++sec.opSeq;
  stopInvitePoll(sec, ctx);
  sec.error = null;
  sec.phase = { kind: "IDLE" };
  ctx.rerender();
  void ctx.store.setDeviceGateEnabled(false).then((res) => {
    if (seq !== sec.opSeq) return;
    if (res.ok) sec.loadState = { kind: "READY", status: res.data };
    else sec.error = res.error;
    ctx.rerender();
  });
}

// Spec: docs/specs/07-ui-hud-settings.md#2.4 / AC-26・AC-27・AC-28
export function renderDeviceAuthPhasePanel(
  doc: Document,
  ctx: GeneralTabContext,
  sec: DeviceSecurityState,
): HTMLElement | null {
  const phase = sec.phase;
  switch (phase.kind) {
    case "IDLE":
      return null;

    case "ONBOARD_NOTICE":
      return el(
        doc,
        "div",
        {
          className: "device-auth-panel",
          attrs: { "data-testid": "device-auth-notice-step" },
        },
        [
          el(doc, "p", {
            className: "device-auth-step-title",
            text: "Step 1 / 3: 有効化前の注意事項確認",
          }),
          buildNoticeList(doc),
          el(doc, "div", { className: "row-actions" }, [
            touchButton(
              doc,
              phase.submitting ? "準備中..." : "注意事項を確認して次へ",
              () => {
                if (phase.submitting) return;
                const seq = ++sec.opSeq;
                phase.submitting = true;
                sec.error = null;
                ctx.rerender();
                void (async () => {
                  const currentStatus =
                    sec.loadState.kind === "READY" ? sec.loadState.status : null;
                  const hasResidual =
                    (currentStatus?.adminCount ?? 0) > 0 || (currentStatus?.carCount ?? 0) > 0;
                  if (hasResidual) {
                    const resetRes = await ctx.store.setDeviceGateEnabled(false);
                    if (seq !== sec.opSeq || sec.phase.kind !== "ONBOARD_NOTICE") return;
                    if (!resetRes.ok) {
                      phase.submitting = false;
                      sec.error = resetRes.error;
                      ctx.rerender();
                      return;
                    }
                    sec.loadState = { kind: "READY", status: resetRes.data };
                  }
                  const res = await ctx.store.createAdminInvite();
                  if (seq !== sec.opSeq || sec.phase.kind !== "ONBOARD_NOTICE") return;
                  if (!res.ok) {
                    phase.submitting = false;
                    sec.error = res.error;
                    ctx.rerender();
                    return;
                  }
                  sec.phase = { kind: "ONBOARD_WAIT_QR", invite: res.data };
                  startInvitePoll(sec, ctx, res.data.inviteId);
                  ctx.rerender();
                })();
              },
              {
                className: "btn btn--primary btn--sm",
                disabled: phase.submitting,
                attrs: { "data-action": "device-onboarding-next" },
              },
            ),
            touchButton(
              doc,
              "キャンセル",
              () => {
                sec.opSeq += 1;
                stopInvitePoll(sec, ctx);
                sec.error = null;
                sec.phase = { kind: "IDLE" };
                ctx.rerender();
              },
              {
                className: "btn btn--secondary btn--sm",
                attrs: { "data-action": "device-onboarding-cancel" },
              },
            ),
          ]),
        ],
      );

    case "ONBOARD_WAIT_QR":
      return el(
        doc,
        "div",
        {
          className: "qr-modal-box",
          attrs: { "data-testid": "device-auth-qr-step" },
        },
        [
          el(doc, "p", {
            className: "device-auth-step-title",
            text: "Step 2 / 3: 管理用スマホを登録（QR を読み取り）",
          }),
          el(doc, "p", {
            className: "form-hint",
            text: "標準ブラウザ（シークレット不可）で読み取ってください。登録が完了すると自動で Step 3 へ進みます。",
          }),
          buildSafeQrElement(doc, phase.invite.qrSvg),
          el(doc, "div", {
            className: "qr-invite-url",
            text: phase.invite.inviteUrl,
            attrs: { "data-testid": "admin-invite-url" },
          }),
          el(doc, "p", {
            className: "form-hint",
            text: "スマホでの登録完了を自動確認中...（10 分間・1 回限り有効）",
          }),
          el(doc, "div", { className: "row-actions" }, [
            touchButton(doc, "キャンセル", () => cancelOnboardingAndReset(sec, ctx), {
              className: "btn btn--secondary btn--sm",
              attrs: { "data-action": "device-onboarding-cancel" },
            }),
          ]),
        ],
      );

    case "ONBOARD_CAR_CONFIRM": {
      const pinlessBtn = touchButton(
        doc,
        phase.pinless ? "次回から PIN 省略: ON" : "次回から PIN 省略: OFF（既定）",
        () => {
          phase.pinless = !phase.pinless;
          ctx.rerender();
        },
        {
          className: phase.pinless ? "btn btn--primary btn--sm" : "btn btn--secondary btn--sm",
          disabled: phase.submitting,
          attrs: { "data-action": "device-onboarding-pinless-toggle" },
        },
      );

      return el(
        doc,
        "div",
        {
          className: "device-auth-panel",
          attrs: { "data-testid": "device-auth-confirm-step" },
        },
        [
          el(doc, "p", {
            className: "device-auth-step-title",
            text: "Step 3 / 3: 管理用スマホの登録が完了しました",
          }),
          el(doc, "p", {
            className: "form-hint",
            text: "管理用スマホの登録を確認しました。このまま下のボタンをタップすると、この車載ブラウザを登録してデバイス認証を ON にします。",
          }),
          el(doc, "div", { className: "row-actions" }, [pinlessBtn]),
          el(doc, "p", {
            className: "form-hint",
            text: "PIN 省略を ON にすると、この承認済み車載ブラウザでは次回から PIN 入力なしで自動接続できます（PIN 変更時やスマホ管理画面で OFF に戻すと即失効します）。端末名（既定: 車載ブラウザ）や PIN 省略設定は、あとからスマホ管理画面（/pair/admin/）で変更できます。",
          }),
          el(doc, "div", { className: "row-actions" }, [
            touchButton(
              doc,
              phase.submitting ? "登録中..." : "この車両を登録してデバイス認証を ON にする",
              () => {
                if (phase.submitting) return;
                const seq = ++sec.opSeq;
                phase.submitting = true;
                sec.error = null;
                ctx.rerender();
                void ctx.store.completeDeviceOnboarding({ pinless: phase.pinless }).then((res) => {
                  if (seq !== sec.opSeq) return;
                  if (!res.ok) {
                    phase.submitting = false;
                    sec.error = res.error;
                    ctx.rerender();
                    return;
                  }
                  sec.loadState = { kind: "READY", status: res.data.gate };
                  sec.error = null;
                  sec.phase = { kind: "IDLE" };
                  ctx.rerender();
                });
              },
              {
                className: "btn btn--primary btn--sm",
                disabled: phase.submitting,
                attrs: { "data-action": "device-onboarding-complete" },
              },
            ),
            touchButton(doc, "キャンセル", () => cancelOnboardingAndReset(sec, ctx), {
              className: "btn btn--secondary btn--sm",
              disabled: phase.submitting,
              attrs: { "data-action": "device-onboarding-cancel" },
            }),
          ]),
        ],
      );
    }

    case "DISABLE_CONFIRM":
      return el(
        doc,
        "div",
        {
          className: "device-auth-panel",
          attrs: { "data-testid": "device-auth-disable-confirm" },
        },
        [
          el(doc, "p", {
            className: "device-auth-step-title",
            text: "デバイス認証を OFF にして初期化しますか？",
          }),
          el(
            doc,
            "ul",
            { className: "device-auth-notices" },
            [
              "登録済みの管理用スマホ・承認済み車載端末・保留中の申請・未使用の招待はすべて削除されます。",
              "既存の Cookie と PIN 省略ログイン設定はすべて無効化されます。",
              "再度 ON にする場合は、注意事項確認 → スマホ QR 登録 → この車両を登録して同時 ON を最初からやり直してください。",
            ].map((text) => el(doc, "li", { text })),
          ),
          el(doc, "div", { className: "row-actions" }, [
            touchButton(
              doc,
              phase.submitting ? "初期化中..." : "初期化して OFF にする",
              () => {
                if (phase.submitting) return;
                const seq = ++sec.opSeq;
                phase.submitting = true;
                sec.error = null;
                ctx.rerender();
                void ctx.store.setDeviceGateEnabled(false).then((res) => {
                  if (seq !== sec.opSeq) return;
                  if (res.ok) {
                    sec.loadState = { kind: "READY", status: res.data };
                    sec.phase = { kind: "IDLE" };
                  } else {
                    phase.submitting = false;
                    sec.error = res.error;
                  }
                  ctx.rerender();
                });
              },
              {
                className: "btn btn--danger btn--sm",
                disabled: phase.submitting,
                attrs: { "data-action": "device-gate-confirm-off" },
              },
            ),
            touchButton(
              doc,
              "キャンセル",
              () => {
                if (phase.submitting) return;
                sec.opSeq += 1;
                sec.error = null;
                sec.phase = { kind: "IDLE" };
                ctx.rerender();
              },
              {
                className: "btn btn--secondary btn--sm",
                disabled: phase.submitting,
                attrs: { "data-action": "device-gate-cancel" },
              },
            ),
          ]),
        ],
      );

    case "EXTRA_INVITE_QR":
      return el(
        doc,
        "div",
        {
          className: "qr-modal-box",
          attrs: { "data-testid": "admin-invite-qr-modal" },
        },
        [
          el(doc, "p", {
            className: "form-hint",
            text: "10 分間・1 回限り有効。標準ブラウザ（シークレット不可）で読み取り、登録後の /pair/admin/ をブックマークしてください。",
          }),
          buildSafeQrElement(doc, phase.invite.qrSvg),
          el(doc, "div", {
            className: "qr-invite-url",
            text: phase.invite.inviteUrl,
            attrs: { "data-testid": "admin-invite-url" },
          }),
          el(doc, "div", { className: "row-actions" }, [
            touchButton(
              doc,
              "閉じる",
              () => {
                sec.opSeq += 1;
                sec.phase = { kind: "IDLE" };
                ctx.rerender();
              },
              {
                className: "btn btn--secondary btn--sm",
                attrs: { "data-action": "admin-invite-close" },
              },
            ),
          ]),
        ],
      );
  }
}
