import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveEffectiveUserAgent } from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  BrowserInputRouter,
  BrowserService,
  buildChromeLaunchArgs,
} from "../../src/domains/browser/index.js";
import { SettingsService } from "../../src/domains/settings/settings-service.js";
import { parseServerEnv } from "../../src/infra/env.js";
import { NodeProcessTreeController } from "../../src/infra/process.js";
import {
  FakeAtomicJsonStore,
  FakeCdpClient,
  FakeClock,
  FakeProcessRunner,
} from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-allow-file-url-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

async function createBrowserTestFixture(allowFileUrl: boolean) {
  const dir = await makeTempDir();
  const clock = new FakeClock();
  const store = new FakeAtomicJsonStore();
  const settings = new SettingsService({
    store,
    filePath: path.join(dir, "settings.json"),
    allowFileUrl,
  });
  await settings.load();
  const processRunner = new FakeProcessRunner();
  const cdp = new FakeCdpClient();
  const pageUpdates: Array<{ url: string | null; title: string | null }> = [];
  const service = new BrowserService({
    clock,
    settings,
    processRunner,
    processTree: new NodeProcessTreeController({ processRunner }),
    cdp,
    inputRouter: new BrowserInputRouter({ clock, cdp }),
    config: {
      display: ":99",
      locale: "ja-JP",
      userDataDir: path.join(dir, "chrome-profile"),
      pulseSocketPath: "/tmp/pulse-socket",
      cdpPort: 9222,
      viewport: { width: 1280, height: 720 },
      allowFileUrl,
    },
    onPageInfoChanged: (info) => {
      pageUpdates.push(info);
    },
  });
  return { service, settings, processRunner, cdp, pageUpdates, dir };
}

describe("仕様 09 AC-06: ALLOW_FILE_URL 環境変数の厳密パースと既定 false", () => {
  it("parses ALLOW_FILE_URL strictly, defaulting to false for unset/empty/false/0/invalid values and accepting true/1 case-insensitively", () => {
    expect(parseServerEnv({}).allowFileUrl).toBe(false);
    expect(parseServerEnv({ ALLOW_FILE_URL: "" }).allowFileUrl).toBe(false);
    expect(parseServerEnv({ ALLOW_FILE_URL: "   " }).allowFileUrl).toBe(false);
    expect(parseServerEnv({ ALLOW_FILE_URL: "false" }).allowFileUrl).toBe(false);
    expect(parseServerEnv({ ALLOW_FILE_URL: "FALSE" }).allowFileUrl).toBe(false);
    expect(parseServerEnv({ ALLOW_FILE_URL: "0" }).allowFileUrl).toBe(false);
    expect(parseServerEnv({ ALLOW_FILE_URL: "yes" }).allowFileUrl).toBe(false);
    expect(parseServerEnv({ ALLOW_FILE_URL: "on" }).allowFileUrl).toBe(false);
    expect(parseServerEnv({ ALLOW_FILE_URL: "invalid" }).allowFileUrl).toBe(false);

    expect(parseServerEnv({ ALLOW_FILE_URL: "true" }).allowFileUrl).toBe(true);
    expect(parseServerEnv({ ALLOW_FILE_URL: "TRUE" }).allowFileUrl).toBe(true);
    expect(parseServerEnv({ ALLOW_FILE_URL: "  True  " }).allowFileUrl).toBe(true);
    expect(parseServerEnv({ ALLOW_FILE_URL: "1" }).allowFileUrl).toBe(true);
    expect(parseServerEnv({ ALLOW_FILE_URL: " 1 " }).allowFileUrl).toBe(true);
  });
});

describe("仕様 06 AC-25: ALLOW_FILE_URL=false 既定時の file:// 拒否", () => {
  it("rejects file:// URLs in Chrome launch args, BrowserService.navigate(), and page monitoring sync when allowFileUrl is false", async () => {
    expect(() =>
      buildChromeLaunchArgs({
        display: ":99",
        locale: "ja-JP",
        timezone: "Asia/Tokyo",
        userDataDir: "/tmp/chrome-profile",
        pulseSocketPath: "/tmp/pulse-socket",
        cdpPort: 9222,
        initialUrl: "file:///media/player.html",
        viewport: { width: 1280, height: 720 },
      }),
    ).toThrow();

    const fixture = await createBrowserTestFixture(false);
    try {
      await fixture.service.start();

      await expect(fixture.service.navigate("file:///media/player.html")).rejects.toThrow();
      expect(fixture.cdp.navigatedUrls).toEqual([]);

      fixture.cdp.pageInfo = { url: "https://example.com/watch", title: "Example" };
      fixture.cdp.emitPageEvent("frameNavigated");
      await Promise.resolve();
      await Promise.resolve();
      expect(fixture.service.getCurrentPageInfo().url).toBe("https://example.com/watch");

      fixture.cdp.pageInfo = { url: "file:///media/player.html", title: "Local Player" };
      fixture.cdp.emitPageEvent("frameNavigated");
      await Promise.resolve();
      await Promise.resolve();
      expect(fixture.service.getCurrentPageInfo().url).toBe("https://example.com/watch");
    } finally {
      await fixture.service.stop();
    }
  });
});

describe("仕様 06 AC-26: ALLOW_FILE_URL=true 時の有効 file:// 許可と危険スキーム拒否", () => {
  it("permits valid local file:// URLs across launch args, home resolution, navigate, page monitor, and UA fallback while rejecting unsafe schemes", async () => {
    const fileUrl = "file:///media/player.html";
    const launchArgs = buildChromeLaunchArgs({
      display: ":99",
      locale: "ja-JP",
      timezone: "Asia/Tokyo",
      userDataDir: "/tmp/chrome-profile",
      pulseSocketPath: "/tmp/pulse-socket",
      cdpPort: 9222,
      initialUrl: fileUrl,
      viewport: { width: 1280, height: 720 },
      allowFileUrl: true,
    });
    expect(launchArgs).toContain(`--app=${fileUrl}`);

    for (const unsafeUrl of [
      "javascript:alert(1)",
      "chrome://settings",
      "data:text/html,hi",
      "about:blank",
      "file://",
      "file:player.html",
      "file://evil.example/share/video.mp4",
    ]) {
      expect(() =>
        buildChromeLaunchArgs({
          display: ":99",
          locale: "ja-JP",
          timezone: "Asia/Tokyo",
          userDataDir: "/tmp/chrome-profile",
          pulseSocketPath: "/tmp/pulse-socket",
          cdpPort: 9222,
          initialUrl: unsafeUrl,
          viewport: { width: 1280, height: 720 },
          allowFileUrl: true,
        }),
      ).toThrow();
    }

    const fixture = await createBrowserTestFixture(true);
    try {
      const current = fixture.settings.getCurrent();
      await fixture.settings.save({
        ...current,
        userAgent: { globalPresetId: "windows", customPresets: [] },
        favorites: [{ id: "nas", title: "NAS", url: fileUrl, isHome: true }],
      });

      const resolvedUa = resolveEffectiveUserAgent(fileUrl, fixture.settings.getCurrent());
      expect(resolvedUa.presetId).toBe("windows");

      await fixture.service.start();
      const chromeSpawn = fixture.processRunner.spawnCalls.find(
        (call) => call.command === "google-chrome-stable",
      );
      expect(chromeSpawn?.args).toContain(`--app=${fileUrl}`);

      await fixture.service.navigate(fileUrl);
      expect(fixture.cdp.navigatedUrls).toContain(fileUrl);

      for (const unsafeUrl of [
        "javascript:alert(1)",
        "chrome://settings",
        "data:text/html,hi",
        "about:blank",
        "file://",
        "file://evil.example/share/video.mp4",
      ]) {
        await expect(fixture.service.navigate(unsafeUrl)).rejects.toThrow();
      }

      fixture.cdp.pageInfo = { url: fileUrl, title: "Local Player" };
      fixture.cdp.emitPageEvent("frameNavigated");
      await Promise.resolve();
      await Promise.resolve();
      expect(fixture.service.getCurrentPageInfo()).toEqual({
        url: fileUrl,
        title: "Local Player",
      });
    } finally {
      await fixture.service.stop();
    }
  });
});
