import fs from "node:fs";
import {
  buildOnlineHelpUrl,
  ONLINE_HELP_BASE_URL,
  type OnlineHelpInfoResponse,
  resolveOnlineHelpVersionSegment,
} from "@tesroid/shared";
import QRCode from "qrcode";

let cachedAppVersion: string | null | undefined;
const qrSvgCache = new Map<string, string>();

export function resolveServerAppVersion(): string | null {
  if (cachedAppVersion !== undefined) {
    return cachedAppVersion;
  }
  try {
    const pkgUrl = new URL("../../../package.json", import.meta.url);
    const parsed = JSON.parse(fs.readFileSync(pkgUrl, "utf8")) as { version?: unknown };
    cachedAppVersion =
      typeof parsed.version === "string" && parsed.version.trim().length > 0
        ? parsed.version.trim()
        : null;
  } catch {
    cachedAppVersion = null;
  }
  return cachedAppVersion;
}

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
