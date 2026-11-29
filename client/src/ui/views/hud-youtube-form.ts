import { buildYouTubeSearchUrl } from "../../state/index.js";
import { el, touchButton } from "../dom.js";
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

  const submitBtn = touchButton(
    doc,
    "検索",
    () => {
      const targetUrl = buildYouTubeSearchUrl(k.youtubeQueryDraft());
      if (targetUrl !== null) {
        k.store.navigateToUrl(targetUrl);
      }
    },
    {
      className: "hud-btn",
      disabled,
      attrs: { "data-action": "youtube-search-submit" },
    },
  );

  form.appendChild(input);
  form.appendChild(submitBtn);
  return form;
}
