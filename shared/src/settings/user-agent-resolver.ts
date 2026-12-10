import type { FavoriteItem } from "./schema.js";
import {
  BUILTIN_CHROME_FULL,
  BUILTIN_CHROME_MAJOR,
  type CdpUserAgentBrandVersion,
  type CdpUserAgentOverrideParams,
  DEFAULT_USER_AGENT_SETTINGS,
  findUserAgentPreset,
  type ResolvedUserAgent,
  type UserAgentPreset,
  type UserAgentSettings,
} from "./user-agent.js";

interface UrlLike {
  readonly protocol: string;
  readonly hostname: string;
}

type UrlCtor = new (input: string) => UrlLike;

function getUrlConstructor(): UrlCtor {
  const ctor: unknown = Object.getOwnPropertyDescriptor(globalThis, "URL")?.value;
  if (typeof ctor !== "function") {
    throw new Error("Global URL constructor is unavailable");
  }
  return ctor as UrlCtor;
}

const UrlConstructor = getUrlConstructor();

function parseHostname(url: string): string | null {
  try {
    const parsed = new UrlConstructor(url.trim());
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.hostname.length === 0
    ) {
      return null;
    }
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function stripCommonHostPrefix(hostname: string): string {
  if (hostname.startsWith("www.") && hostname.length > 4) {
    return hostname.slice(4);
  }
  if (hostname.startsWith("m.") && hostname.length > 2) {
    return hostname.slice(2);
  }
  return hostname;
}

// Spec: docs/specs/06-browser-input-cdp.md#2.6
function getFavoriteHostMatchScore(favoriteUrl: string, targetUrl: string): number {
  const favHost = parseHostname(favoriteUrl);
  const targetHost = parseHostname(targetUrl);
  if (favHost === null || targetHost === null) {
    return -1;
  }
  if (targetHost === favHost) {
    return 1_000_000 + favHost.length;
  }
  const favBase = stripCommonHostPrefix(favHost);
  const targetBase = stripCommonHostPrefix(targetHost);
  if (targetBase === favBase || targetHost === favBase) {
    return 500_000 + favBase.length;
  }
  if (targetHost.endsWith(`.${favBase}`)) {
    return favBase.length;
  }
  return -1;
}

// Spec: docs/specs/06-browser-input-cdp.md#2.6
export function doesFavoriteMatchUrl(favoriteUrl: string, targetUrl: string): boolean {
  return getFavoriteHostMatchScore(favoriteUrl, targetUrl) >= 0;
}

function normalizePlatformVersion(raw: string): string {
  const parts = raw
    .split(".")
    .map((part) => part.trim())
    .filter((part) => /^\d+$/.test(part));
  const major = parts[0] ?? "0";
  const minor = parts[1] ?? "0";
  const patch = parts[2] ?? "0";
  return `${major}.${minor}.${patch}`;
}

function makeChromeBrands(
  major: string,
  full: string,
): {
  readonly brands: readonly CdpUserAgentBrandVersion[];
  readonly fullVersionList: readonly CdpUserAgentBrandVersion[];
} {
  return {
    brands: [
      { brand: "Google Chrome", version: major },
      { brand: "Chromium", version: major },
      { brand: "Not_A Brand", version: "24" },
    ],
    fullVersionList: [
      { brand: "Google Chrome", version: full },
      { brand: "Chromium", version: full },
      { brand: "Not_A Brand", version: "24.0.0.0" },
    ],
  };
}

// Spec: docs/specs/06-browser-input-cdp.md#2.6
export function buildCdpUserAgentOverride(preset: UserAgentPreset): CdpUserAgentOverrideParams {
  if (preset.id === "default" || preset.userAgent.trim().length === 0) {
    return { userAgent: "" };
  }

  if (preset.id === "windows") {
    const { brands, fullVersionList } = makeChromeBrands(BUILTIN_CHROME_MAJOR, BUILTIN_CHROME_FULL);
    return {
      userAgent: preset.userAgent,
      platform: "Win32",
      userAgentMetadata: {
        brands,
        fullVersionList,
        fullVersion: BUILTIN_CHROME_FULL,
        platform: "Windows",
        platformVersion: "15.0.0",
        architecture: "x86",
        model: "",
        mobile: false,
        bitness: "64",
        wow64: false,
      },
    };
  }

  if (preset.id === "android") {
    const { brands, fullVersionList } = makeChromeBrands(BUILTIN_CHROME_MAJOR, BUILTIN_CHROME_FULL);
    return {
      userAgent: preset.userAgent,
      platform: "Linux armv8l",
      userAgentMetadata: {
        brands,
        fullVersionList,
        fullVersion: BUILTIN_CHROME_FULL,
        platform: "Android",
        platformVersion: "14.0.0",
        architecture: "",
        model: "Pixel 8",
        mobile: true,
        bitness: "",
        wow64: false,
      },
    };
  }

  const ua = preset.userAgent;
  const chromiumMatch = /(?:Chrome|Chromium|EdgA?)\/(\d+)(?:\.(\d+\.\d+\.\d+))?/.exec(ua);
  const isAndroid = /Android/i.test(ua);
  const isWindows = /Windows/i.test(ua);
  const isMac = /Macintosh|Mac OS X/i.test(ua);
  const isIphone = /iPhone/i.test(ua);
  const isIpad = /iPad/i.test(ua);
  const isMobile = /Mobile|iPhone/i.test(ua) && !isIpad;

  let platform = "Linux x86_64";
  let chPlatform = "Linux";
  let platformVersion = "6.0.0";
  let architecture = "x86";
  let bitness = "64";

  if (isAndroid) {
    platform = "Linux armv8l";
    chPlatform = "Android";
    const androidVer = /Android\s+(\d+(?:\.\d+)*)/i.exec(ua)?.[1];
    platformVersion = androidVer !== undefined ? normalizePlatformVersion(androidVer) : "14.0.0";
    architecture = "";
    bitness = "";
  } else if (isWindows) {
    platform = "Win32";
    chPlatform = "Windows";
    platformVersion = "15.0.0";
  } else if (isIphone || isIpad) {
    platform = isIpad ? "iPad" : "iPhone";
    chPlatform = "iOS";
    platformVersion = "17.0.0";
    architecture = "arm";
  } else if (isMac) {
    platform = "MacIntel";
    chPlatform = "macOS";
    platformVersion = "14.0.0";
  }

  // 非 Chromium 系カスタム UA（Safari / Firefox 等）では偽の Google Chrome Client Hints を付与しない。
  if (chromiumMatch === null) {
    return {
      userAgent: ua,
      platform,
    };
  }

  const major = chromiumMatch[1] ?? BUILTIN_CHROME_MAJOR;
  const full = chromiumMatch[2] !== undefined ? `${major}.${chromiumMatch[2]}` : `${major}.0.0.0`;
  const { brands, fullVersionList } = makeChromeBrands(major, full);

  return {
    userAgent: ua,
    platform,
    userAgentMetadata: {
      brands,
      fullVersionList,
      fullVersion: full,
      platform: chPlatform,
      platformVersion,
      architecture,
      model: "",
      mobile: isMobile,
      bitness,
      wow64: false,
    },
  };
}

// Spec: docs/specs/06-browser-input-cdp.md#2.6
export function resolveEffectiveUserAgent(
  url: string,
  settings: {
    readonly userAgent?: UserAgentSettings;
    readonly favorites: readonly FavoriteItem[];
  },
): ResolvedUserAgent {
  const uaSettings = settings.userAgent ?? DEFAULT_USER_AGENT_SETTINGS;

  let bestPreset: UserAgentPreset | null = null;
  let bestScore = -1;
  for (const fav of settings.favorites) {
    const presetId = fav.userAgentPresetId ?? null;
    if (presetId === null) {
      continue;
    }
    const score = getFavoriteHostMatchScore(fav.url, url);
    if (score <= bestScore) {
      continue;
    }
    const preset = findUserAgentPreset(uaSettings, presetId);
    if (preset !== null) {
      bestScore = score;
      bestPreset = preset;
    }
  }

  if (bestPreset !== null) {
    return {
      presetId: bestPreset.id,
      presetName: bestPreset.name,
      userAgent: bestPreset.userAgent,
      isDefault: bestPreset.id === "default" || bestPreset.userAgent.length === 0,
      source: "favorite",
      cdpOverride: buildCdpUserAgentOverride(bestPreset),
    };
  }

  const globalPreset = findUserAgentPreset(uaSettings, uaSettings.globalPresetId);
  if (globalPreset !== null && globalPreset.id !== "default") {
    return {
      presetId: globalPreset.id,
      presetName: globalPreset.name,
      userAgent: globalPreset.userAgent,
      isDefault: false,
      source: "global",
      cdpOverride: buildCdpUserAgentOverride(globalPreset),
    };
  }

  return {
    presetId: "default",
    presetName: "標準 (Linux / Chrome)",
    userAgent: "",
    isDefault: true,
    source: "default",
    cdpOverride: { userAgent: "" },
  };
}
