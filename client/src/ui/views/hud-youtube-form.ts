import { buildYouTubeSearchUrl } from "../../state/index.js";
import { el, touchButton } from "../dom.js";
import { ICONS, svgSpan } from "../icons.js";
import { showToast } from "../toast-view.js";
import type { HudBarKernel } from "./hud-bar-kernel.js";

// Spec: docs/specs/07-ui-hud-settings.md#2.1
export function buildYouTubeSearchDrawer(
  k: HudBarKernel,
  doc: Document,
  disabled: boolean,
): HTMLElement {
  const drawer = el(doc, "div", {
    className: "hud-drawer hud-drawer--youtube",
    attrs: { "data-testid": "drawer-youtube-search" },
  });

  const input = el(doc, "input", {
    className: "virtual-keyboard-input youtube-drawer-input",
    attrs: {
      type: "search",
      placeholder: "YouTube 検索キーワード または URL を入力...",
      "data-testid": "hud-youtube-input",
    },
  });
  input.style.userSelect = "text";
  input.value = k.youtubeQueryDraft();
  input.disabled = disabled;
  input.addEventListener("input", () => {
    k.setYoutubeQueryDraft(input.value);
  });

  const submitBtn = el(
    doc,
    "button",
    {
      className: "btn btn--youtube",
      attrs: {
        type: "button",
        "data-action": "youtube-search-submit",
      },
    },
    [svgSpan(doc, ICONS.search), el(doc, "span", { text: "検索" })],
  );
  if (disabled) {
    submitBtn.disabled = true;
  }
  submitBtn.addEventListener("click", () => {
    const allowFileUrl = k.store.getState().systemStatus?.allowFileUrl === true;
    const targetUrl = buildYouTubeSearchUrl(k.youtubeQueryDraft(), { allowFileUrl });
    if (targetUrl === null) {
      showToast(doc, "検索キーワードまたは URL を入力してください", "info");
      return;
    }
    k.store.navigateToUrl(targetUrl);
    k.setYoutubeQueryDraft("");
    k.store.closeDrawer();
    showToast(doc, "YouTube 検索を実行しました", "success");
  });

  const clearBtn = touchButton(
    doc,
    "クリア",
    () => {
      k.setYoutubeQueryDraft("");
      input.value = "";
      input.focus();
    },
    {
      className: "btn",
      disabled,
      attrs: { "data-action": "youtube-search-clear" },
    },
  );

  const closeBtn = touchButton(
    doc,
    "閉じる",
    () => {
      k.store.closeDrawer();
    },
    {
      className: "btn",
      attrs: { "data-action": "drawer-close" },
    },
  );

  const row = el(doc, "div", { className: "keyboard-drawer-row" }, [
    input,
    submitBtn,
    clearBtn,
    closeBtn,
  ]);

  drawer.appendChild(row);
  return drawer;
}
