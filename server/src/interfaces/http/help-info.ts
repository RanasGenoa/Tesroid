import {
  buildOnlineHelpUrl,
  ONLINE_HELP_BASE_URL,
  type OnlineHelpInfoResponse,
  resolveOnlineHelpVersionSegment,
} from "@tesroid/shared";
import QRCode from "qrcode";
import { resolveServerAppVersion } from "../../infra/index.js";

export { resolveServerAppVersion };

const qrSvgCache = new Map<string, string>();

// Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-33)
export async function buildServerOnlineHelpInfo(
  appVersion: string | null = resolveServerAppVersion(),
  baseUrl: string = ONLINE_HELP_BASE_URL,
): Promise<OnlineHelpInfoResponse> {
  const docsVersion = resolveOnlineHelpVersionSegment(appVersion);
  const url = buildOnlineHelpUrl(appVersion, "", baseUrl);
  const latestUrl = buildOnlineHelpUrl(null, "", baseUrl);
  let qrSvg = qrSvgCache.get(url);
  if (qrSvg === undefined) {
    qrSvg = await QRCode.toString(url, { type: "svg", margin: 2, width: 180 });
    qrSvgCache.set(url, qrSvg);
  }
  return {
    appVersion,
    docsVersion,
    url,
    latestUrl,
    qrSvg,
  };
}
