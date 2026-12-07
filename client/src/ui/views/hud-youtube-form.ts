import { buildYouTubeSearchUrl } from "../../state/index.js";
import { el } from "../dom.js";
import { ICONS, svgSpan } from "../icons.js";
import type { HudBarKernel } from "./hud-bar-kernel.js";

export function buildYouTubeSearchForm(
  k: HudBarKernel,
  doc: Document,
  disabled: boolean,
): HTMLElement {
  const form = el(doc, "div", {
    className: "youtube-search-form",
    attrs: { "data-testid": "hud-youtube-search" },
  });
  const input = el(doc, "input", {
    className: "youtube-search-input",
    attrs: {
      type: "search",
      placeholder: "YouTube 検索 / URL",
      "data-testid": "hud-youtube-input",
    },
  });
  input.value = k.youtubeQueryDraft();
  input.disabled = disabled;
  input.addEventListener("input", () => {
    k.setYoutubeQueryDraft(input.value);
  });

  const submitBtn = el(
    doc,
    "button",
    {
      className: "hud-btn hud-icon-btn",
      attrs: {
        type: "button",
        "aria-label": "YouTube 検索",
        "data-action": "youtube-search-submit",
      },
    },
    [svgSpan(doc, ICONS.search)],
  );
  if (disabled) {
    submitBtn.disabled = true;
  }
  submitBtn.addEventListener("click", () => {
    const targetUrl = buildYouTubeSearchUrl(k.youtubeQueryDraft());
    if (targetUrl !== null) {
      k.store.navigateToUrl(targetUrl);
    }
  });

  form.appendChild(input);
  form.appendChild(submitBtn);
  return form;
}
