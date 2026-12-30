import { el } from "./dom.js";

// Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-24, AC-33)
export function buildSafeQrElement(
  doc: Document,
  svgMarkup: string,
  testid = "admin-invite-qr-svg",
): HTMLElement {
  const wrap = el(doc, "div", {
    className: "qr-svg-wrap",
    attrs: { "data-testid": testid },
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
