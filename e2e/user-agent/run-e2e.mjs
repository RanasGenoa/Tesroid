import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMPOSE_FILE = path.join(__dirname, "docker-compose.e2e.yml");
const PROJECT_NAME = "tesroid-ua-e2e";
const TESROID_PORT = Number(process.env.E2E_TESROID_PORT || 18080);
const ECHO_PORT = Number(process.env.E2E_ECHO_PORT || 18081);
const TESROID_URL = `http://127.0.0.1:${TESROID_PORT}`;
const ECHO_URL = `http://127.0.0.1:${ECHO_PORT}`;
const SCREENSHOT_DIR =
  process.env.E2E_SCREENSHOT_DIR || path.join(os.tmpdir(), "tesroid-ua-e2e-screenshots");

const PIN = "1234";
const ANDROID_UA_SUBSTR = "Android 14; Pixel 8";
const WINDOWS_UA_SUBSTR = "Windows NT 10.0; Win64; x64";

const CUSTOM_UA_1_NAME = "Test Tablet";
const CUSTOM_UA_1_STR =
  "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 TestTablet/1.0";
const CUSTOM_UA_2_NAME = "Test Tablet v2";
const CUSTOM_UA_2_STR =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 TestTablet/2.0";
const PERSIST_PRESET_NAME = "Persist Preset";
const PERSIST_PRESET_STR =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 PersistCheck/1.0";
const IPAD_SAFARI_NAME = "iPad Safari";
const IPAD_SAFARI_UA =
  "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

function resolveHostChromePath() {
  if (process.env.CHROME_EXECUTABLE_PATH) {
    return process.env.CHROME_EXECUTABLE_PATH;
  }
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("Host Chrome executable not found. Set CHROME_EXECUTABLE_PATH.");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function composeEnv(dataDir) {
  return {
    ...process.env,
    E2E_DATA_DIR: dataDir,
    E2E_TESROID_PORT: String(TESROID_PORT),
    E2E_ECHO_PORT: String(ECHO_PORT),
  };
}

function dockerCompose(args, dataDir, options = {}) {
  return execFileSync(
    "docker",
    ["compose", "-f", COMPOSE_FILE, "-p", PROJECT_NAME, ...args],
    {
      cwd: __dirname,
      env: composeEnv(dataDir),
      encoding: "utf8",
      stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    },
  );
}

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} for ${url}: ${body}`);
  }
  return res.json();
}

async function waitForHttp(url, checkFn, timeoutMs = 60_000, label = url) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const data = await fetchJson(url);
      if (checkFn(data)) {
        return data;
      }
    } catch (err) {
      lastErr = err;
    }
    await sleep(300);
  }
  throw new Error(`Timed out waiting for ${label}: ${lastErr?.message ?? "condition not met"}`);
}

async function resetEcho() {
  await fetchJson(`${ECHO_URL}/__e2e/reset`, { method: "POST" });
}

async function getEchoState() {
  return fetchJson(`${ECHO_URL}/__e2e/state`);
}

async function waitForEcho(predicate, description, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  let latest = null;
  while (Date.now() < deadline) {
    latest = await getEchoState();
    const match = predicate(latest);
    if (match) {
      return { state: latest, match };
    }
    await sleep(250);
  }
  throw new Error(
    `Timed out waiting for echo (${description}). Latest state: ${JSON.stringify(latest, null, 2)}`,
  );
}

function getChromeMainPid(dataDir) {
  const script = `
const fs = require("node:fs");
const pids = [];
for (const name of fs.readdirSync("/proc")) {
  if (!/^\\d+$/.test(name)) continue;
  try {
    const cmd = fs.readFileSync("/proc/" + name + "/cmdline", "utf8").replace(/\\0/g, " ");
    if (cmd.includes("--user-data-dir=") && !cmd.includes("--type=")) {
      pids.push({ pid: Number(name), cmd });
    }
  } catch {}
}
console.log(JSON.stringify(pids));
`;
  const out = dockerCompose(["exec", "-T", "tesroid", "node", "-e", script], dataDir).trim();
  const list = JSON.parse(out);
  return list.length > 0 ? list[0] : null;
}

async function waitForChromeAndCdp(dataDir, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const mainProc = getChromeMainPid(dataDir);
      if (mainProc !== null) {
        const targetsRaw = dockerCompose(
          ["exec", "-T", "tesroid", "curl", "-fsS", "http://127.0.0.1:9222/json/list"],
          dataDir,
        );
        const targets = JSON.parse(targetsRaw);
        if (Array.isArray(targets) && targets.some((t) => t.type === "page")) {
          return mainProc;
        }
      }
    } catch {
      // Wait for Chrome and CDP to become ready.
    }
    await sleep(400);
  }
  throw new Error("Timed out waiting for Chrome main PID and CDP page target");
}

function inspectChromeBoundsViaCdp(dataDir) {
  const script = `
(async () => {
  const targets = await (await fetch("http://127.0.0.1:9222/json/list")).json();
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page) throw new Error("No CDP page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let nextId = 1;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const handler = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id === id) {
        ws.removeEventListener("message", handler);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    };
    ws.addEventListener("message", handler);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const win = await send("Browser.getWindowForTarget");
  const boundsRes = await send("Browser.getWindowBounds", { windowId: win.windowId });
  const evalRes = await send("Runtime.evaluate", {
    expression: "({ innerWidth, innerHeight, outerWidth, outerHeight, dpr: devicePixelRatio })",
    returnByValue: true,
  });
  ws.close();
  console.log(JSON.stringify({ windowId: win.windowId, bounds: boundsRes.bounds, window: evalRes.result.value }));
})().catch((err) => { console.error(err); process.exit(1); });
`;
  const out = dockerCompose(["exec", "-T", "tesroid", "node", "-e", script], dataDir).trim();
  return JSON.parse(out);
}

async function openClientPage(browser, dialogs) {
  const context = await browser.newContext({
    viewport: { width: 773, height: 553 },
    hasTouch: true,
    isMobile: false,
  });
  const page = await context.newPage();
  page.on("dialog", async (dialog) => {
    dialogs.push({ type: dialog.type(), message: dialog.message() });
    await dialog.dismiss().catch(() => {});
  });
  await page.goto(TESROID_URL, { waitUntil: "domcontentloaded" });
  return { context, page };
}

async function tap(locator) {
  await locator.waitFor({ state: "visible", timeout: 20_000 });
  await locator.scrollIntoViewIfNeeded();
  await locator.tap();
}

async function completeSetup(page, pin) {
  await page.locator('[data-testid="setup-wizard"]').waitFor({ state: "visible", timeout: 20_000 });
  await tap(page.locator('[data-action="setup-next"]'));
  await page.locator('[data-testid="setup-pin-input"]').waitFor({ state: "visible" });
  await page.locator('[data-testid="setup-pin-input"]').fill(pin);
  // CPU-only E2E container uses software encoder; pick cpu_balanced if shown
  const cpuBalanced = page.locator('[data-testid="setup-server-preset-cpu_balanced"]');
  if (await cpuBalanced.count()) {
    await tap(cpuBalanced);
  }
  await tap(page.locator('[data-action="setup-submit"]'));
  await page.locator('[data-testid="route-pin"]').waitFor({ state: "visible", timeout: 20_000 });
}

async function loginWithPin(page, pin) {
  await page.locator('[data-testid="route-pin"]').waitFor({ state: "visible", timeout: 20_000 });
  for (const ch of pin) {
    await tap(page.locator(`[data-pin-key="${ch}"]`));
  }
  await tap(page.locator('[data-action="login-primary"]'));
  await page.locator('[data-testid="hud-settings-btn"]').waitFor({ state: "visible", timeout: 30_000 });
}

async function waitForActiveStreamOverlayGone(page, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const count = await page.locator(".viewport-overlay").count();
    if (count === 0) {
      return;
    }
    await sleep(300);
  }
  throw new Error("Timed out waiting for viewport overlay to clear");
}

async function openSettingsTab1(page) {
  const modal = page.locator('[data-testid="settings-modal"]');
  if ((await modal.count()) === 0) {
    await tap(page.locator('[data-testid="hud-settings-btn"]'));
    await modal.waitFor({ state: "visible", timeout: 15_000 });
  }
  const browserTab = page.locator('[data-testid="settings-tab-browser"]');
  if ((await browserTab.count()) === 0) {
    await tap(page.locator('[data-settings-tab="browser"]'));
    await browserTab.waitFor({ state: "visible", timeout: 10_000 });
  }
}

async function navigateViaSettings(page, url) {
  await openSettingsTab1(page);
  const input = page.locator('[data-testid="settings-direct-url-input"]');
  await input.fill(url);
  await tap(page.locator('[data-action="settings-navigate-url"]'));
}

function findFavoriteRowByTitle(page, titleText) {
  return page
    .locator('[data-testid="settings-favorites-list"] .favorite-row')
    .filter({ has: page.locator(".favorite-meta strong", { hasText: titleText }) })
    .first();
}

function findCustomPresetRowByName(page, nameText) {
  return page
    .locator('[data-testid="ua-preset-list"] .ua-preset-row')
    .filter({ has: page.locator(".ua-preset-meta strong", { hasText: nameText }) })
    .first();
}

async function getSessionToken(page) {
  return page.evaluate(() => {
    const raw = sessionStorage.getItem("tesroid.tabSession.v1");
    if (!raw) return null;
    try {
      return JSON.parse(raw).token ?? null;
    } catch {
      return null;
    }
  });
}

async function main() {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tesroid-ua-e2e-data-"));
  const results = [];
  const dialogs = [];
  const hostChromePath = resolveHostChromePath();
  let browser = null;
  let activeContext = null;

  const recordResult = (id, name, fn) => async () => {
    const started = Date.now();
    console.log(`\n=== Running ${id}: ${name} ===`);
    try {
      await fn();
      assert.equal(dialogs.length, 0, `Unexpected native dialogs observed: ${JSON.stringify(dialogs)}`);
      const ms = Date.now() - started;
      console.log(`PASS ${id} (${ms} ms)`);
      results.push({ id, name, status: "PASS", ms });
    } catch (err) {
      const ms = Date.now() - started;
      console.error(`FAIL ${id} (${ms} ms):`, err);
      results.push({ id, name, status: "FAIL", ms, error: err?.message ?? String(err) });
      throw err;
    }
  };

  try {
    if (process.env.E2E_SKIP_BUILD !== "1") {
      console.log("Building Docker image (INSTALL_CHROME=true)...");
      dockerCompose(["build", "tesroid"], dataDir, { stdio: "inherit" });
    }

    console.log("Starting E2E Docker Compose stack...");
    dockerCompose(["up", "-d"], dataDir, { stdio: "inherit" });

    await waitForHttp(`${ECHO_URL}/__e2e/health`, (d) => d.ok === true, 30_000, "echo health");
    const initStatus = await waitForHttp(
      `${TESROID_URL}/api/status`,
      (d) => d && typeof d.isSetupCompleted === "boolean",
      60_000,
      "tesroid /api/status",
    );
    assert.equal(initStatus.isSetupCompleted, false, "Fresh volume should require initial setup");

    browser = await chromium.launch({
      executablePath: hostChromePath,
      headless: true,
    });

    const opened = await openClientPage(browser, dialogs);
    activeContext = opened.context;
    let page = opened.page;

    // UC-01
    await recordResult("UC-01", "新規セットアップ直後の既定状態と TVer 既定 Windows UA", async () => {
      await completeSetup(page, PIN);
      await loginWithPin(page, PIN);
      await waitForChromeAndCdp(dataDir);
      await waitForActiveStreamOverlayGone(page);
      await openSettingsTab1(page);

      const globalUaText = (await page.locator('[data-testid="settings-global-ua"]').textContent())?.trim();
      assert.equal(globalUaText, "標準 (Linux / Chrome)");

      const tverBadgeText = (await page.locator('[data-testid="fav-ua-badge-tver"]').textContent())?.trim();
      assert.equal(tverBadgeText, "UA: Windows (Chrome)");
    })();

    // UC-02
    await recordResult("UC-02", "グローバル UA 切替とライブ反映（Chrome 再起動なし）", async () => {
      await resetEcho();
      await navigateViaSettings(page, "http://site-b.test/");
      await waitForEcho(
        (s) =>
          s.requests.some(
            (r) =>
              r.host === "site-b.test" &&
              !String(r.headers["user-agent"] || "").includes("Android") &&
              !String(r.headers["user-agent"] || "").includes("Windows NT"),
          ) && s.beacons.some((b) => b.host === "site-b.test"),
        "initial standard UA visit to site-b.test",
      );

      const mainBefore = getChromeMainPid(dataDir);
      assert.ok(mainBefore !== null, "Chrome main process PID must exist");

      await resetEcho();
      await tap(page.locator('[data-testid="settings-global-ua"]'));
      await tap(page.locator('[data-testid="picker-settings-global-ua"] [data-option-value="android"]'));

      const toast = page.locator('[data-testid="app-toast"]').filter({ hasText: "User-Agent を変更しました" });
      await toast.waitFor({ state: "visible", timeout: 10_000 });

      const { match } = await waitForEcho((s) => {
        const req = s.requests.find(
          (r) =>
            r.host === "site-b.test" &&
            String(r.headers["user-agent"] || "").includes(ANDROID_UA_SUBSTR),
        );
        const beacon = s.beacons.find(
          (b) => b.host === "site-b.test" && String(b.userAgent || "").includes(ANDROID_UA_SUBSTR),
        );
        return req && beacon ? { req, beacon } : null;
      }, "Android live UA reload on site-b.test");

      assert.equal(match.req.headers["sec-ch-ua-platform"], '"Android"');
      assert.equal(match.req.headers["sec-ch-ua-mobile"], "?1");
      assert.ok(match.beacon.userAgent.includes(ANDROID_UA_SUBSTR));
      assert.equal(match.beacon.platform, "Linux armv8l");
      assert.equal(match.beacon.userAgentData?.platform, "Android");
      assert.equal(match.beacon.userAgentData?.mobile, true);

      const mainAfter = getChromeMainPid(dataDir);
      assert.equal(mainAfter?.pid, mainBefore.pid, "Chrome main PID must not change on live UA switch");
    })();

    // UC-03
    await recordResult("UC-03", "サイト別 UA の優先適用・サブドメイン吸収・標準復帰", async () => {
      await resetEcho();
      await tap(page.locator('[data-testid="settings-global-ua"]'));
      await tap(page.locator('[data-testid="picker-settings-global-ua"] [data-option-value="default"]'));
      await waitForEcho(
        (s) =>
          s.requests.some(
            (r) =>
              r.host === "site-b.test" &&
              String(r.headers["user-agent"] || "").includes("X11; Linux x86_64"),
          ),
        "revert global UA to default on site-b.test",
      );

      // Add Site A with Windows UA
      await page.locator('[data-testid="settings-fav-add-title"]').fill("Site A");
      await page.locator('[data-testid="settings-fav-add-url"]').fill("http://site-a.test/");
      await tap(page.locator('[data-testid="settings-fav-add-ua-picker"]'));
      await tap(page.locator('[data-testid="picker-settings-fav-add-ua"] [data-option-value="windows"]'));
      await tap(page.locator('[data-action="settings-fav-add-manual"]'));

      const siteARow = findFavoriteRowByTitle(page, "Site A");
      await siteARow.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal((await siteARow.locator(".ua-badge").textContent())?.trim(), "UA: Windows (Chrome)");

      // Add Site B with Global Follow
      await page.locator('[data-testid="settings-fav-add-title"]').fill("Site B");
      await page.locator('[data-testid="settings-fav-add-url"]').fill("http://site-b.test/");
      await tap(page.locator('[data-testid="settings-fav-add-ua-picker"]'));
      await tap(page.locator('[data-testid="picker-settings-fav-add-ua"] [data-option-value=""]'));
      await tap(page.locator('[data-action="settings-fav-add-manual"]'));

      const siteBRow = findFavoriteRowByTitle(page, "Site B");
      await siteBRow.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await siteBRow.locator(".ua-badge").count(), 0);

      for (const host of ["site-a.test", "play.site-a.test", "www.site-a.test"]) {
        await resetEcho();
        await navigateViaSettings(page, `http://${host}/`);
        const { match } = await waitForEcho((s) => {
          const req = s.requests.find(
            (r) =>
              r.host === host && String(r.headers["user-agent"] || "").includes(WINDOWS_UA_SUBSTR),
          );
          const beacon = s.beacons.find(
            (b) => b.host === host && String(b.userAgent || "").includes(WINDOWS_UA_SUBSTR),
          );
          return req && beacon ? { req, beacon } : null;
        }, `Windows UA on ${host}`);
        assert.equal(match.req.headers["sec-ch-ua-platform"], '"Windows"');
        assert.equal(match.req.headers["sec-ch-ua-mobile"], "?0");
        assert.equal(match.beacon.platform, "Win32");
        assert.equal(match.beacon.userAgentData?.platform, "Windows");
      }

      // Navigate to site-b.test and verify zero Windows UA leak
      await resetEcho();
      await navigateViaSettings(page, "http://site-b.test/");
      const { match: siteBMatch } = await waitForEcho((s) => {
        const req = s.requests.find(
          (r) =>
            r.host === "site-b.test" &&
            String(r.headers["user-agent"] || "").includes("X11; Linux x86_64"),
        );
        const beacon = s.beacons.find(
          (b) =>
            b.host === "site-b.test" &&
            String(b.userAgent || "").includes("X11; Linux x86_64"),
        );
        return req && beacon ? { req, beacon } : null;
      }, "standard Linux UA recovery on site-b.test");
      assert.ok(!String(siteBMatch.req.headers["user-agent"]).includes("Windows NT"));
      assert.equal(siteBMatch.req.headers["sec-ch-ua-platform"], '"Linux"');
      assert.equal(siteBMatch.beacon.platform, "Linux x86_64");
    })();

    // UC-04
    await recordResult("UC-04", "カスタム UA プリセットの CRUD と削除時参照整合", async () => {
      await openSettingsTab1(page);
      await tap(page.locator('[data-action="ua-manager-toggle"]'));
      await page.locator('[data-testid="ua-preset-manager"]').waitFor({ state: "visible" });

      for (const builtinId of ["default", "windows", "android"]) {
        const row = page.locator(`[data-testid="ua-preset-row-${builtinId}"]`);
        await row.waitFor({ state: "visible" });
        assert.equal(await row.locator(".ua-builtin-badge").count(), 1);
        assert.equal(await row.locator('[data-action="ua-preset-edit"]').count(), 0);
        assert.equal(await row.locator('[data-action="ua-preset-delete"]').count(), 0);
      }

      // Add custom preset
      await page.locator('[data-testid="ua-preset-add-name"]').fill(CUSTOM_UA_1_NAME);
      await page.locator('[data-testid="ua-preset-add-value"]').fill(CUSTOM_UA_1_STR);
      await tap(page.locator('[data-action="ua-preset-add"]'));
      const customRow = findCustomPresetRowByName(page, CUSTOM_UA_1_NAME);
      await customRow.waitFor({ state: "visible", timeout: 10_000 });

      // Check global UA picker shows custom preset display name
      await tap(page.locator('[data-testid="settings-global-ua"]'));
      const globalOption = page
        .locator('[data-testid="picker-settings-global-ua"] .picker-option')
        .filter({ hasText: CUSTOM_UA_1_NAME });
      await globalOption.waitFor({ state: "visible" });
      await page.locator('[data-testid="picker-settings-global-ua"]').click({ position: { x: 8, y: 8 } });
      await page.locator('[data-testid="picker-settings-global-ua"]').waitFor({ state: "detached" });

      // Edit Site A to use custom preset
      const siteARow = findFavoriteRowByTitle(page, "Site A");
      await tap(siteARow.locator('[data-action="fav-edit"]'));
      await tap(page.locator('[data-testid="fav-edit-ua-picker"]'));
      const favEditOption = page
        .locator('[data-testid="picker-fav-edit-ua"] .picker-option')
        .filter({ hasText: CUSTOM_UA_1_NAME });
      await favEditOption.waitFor({ state: "visible" });
      await tap(favEditOption);
      await tap(page.locator('[data-action="fav-edit-save"]'));
      assert.equal(
        (await findFavoriteRowByTitle(page, "Site A").locator(".ua-badge").textContent())?.trim(),
        `UA: ${CUSTOM_UA_1_NAME}`,
      );

      // Navigate to site-a.test and assert exact custom UA
      await resetEcho();
      await navigateViaSettings(page, "http://site-a.test/");
      const { match: custom1Match } = await waitForEcho((s) => {
        const req = s.requests.find(
          (r) => r.host === "site-a.test" && r.headers["user-agent"] === CUSTOM_UA_1_STR,
        );
        const beacon = s.beacons.find(
          (b) => b.host === "site-a.test" && b.userAgent === CUSTOM_UA_1_STR,
        );
        return req && beacon ? { req, beacon } : null;
      }, "custom preset Test Tablet on site-a.test");
      assert.equal(custom1Match.beacon.platform, "iPad");

      // Inline edit custom preset while site-a.test is open -> live update
      await resetEcho();
      await tap(findCustomPresetRowByName(page, CUSTOM_UA_1_NAME).locator('[data-action="ua-preset-edit"]'));
      await page.locator('[data-testid="ua-preset-edit-name"]').fill(CUSTOM_UA_2_NAME);
      await page.locator('[data-testid="ua-preset-edit-value"]').fill(CUSTOM_UA_2_STR);
      await tap(page.locator('[data-action="ua-preset-edit-save"]'));
      await findCustomPresetRowByName(page, CUSTOM_UA_2_NAME).waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(
        (await findFavoriteRowByTitle(page, "Site A").locator(".ua-badge").textContent())?.trim(),
        `UA: ${CUSTOM_UA_2_NAME}`,
      );

      const { match: custom2Match } = await waitForEcho((s) => {
        const req = s.requests.find(
          (r) => r.host === "site-a.test" && r.headers["user-agent"] === CUSTOM_UA_2_STR,
        );
        const beacon = s.beacons.find(
          (b) => b.host === "site-a.test" && b.userAgent === CUSTOM_UA_2_STR,
        );
        return req && beacon ? { req, beacon } : null;
      }, "edited custom preset live reload on site-a.test");
      assert.equal(custom2Match.req.headers["sec-ch-ua-platform"], '"macOS"');
      assert.equal(custom2Match.beacon.platform, "MacIntel");

      // Also assign Global UA to Test Tablet v2 so deletion tests BOTH global and favorite fallback
      await tap(page.locator('[data-testid="settings-global-ua"]'));
      await tap(
        page
          .locator('[data-testid="picker-settings-global-ua"] .picker-option')
          .filter({ hasText: CUSTOM_UA_2_NAME }),
      );
      await page
        .locator('[data-testid="app-toast"]')
        .filter({ hasText: "User-Agent を変更しました" })
        .waitFor({ state: "visible", timeout: 10_000 });

      // Delete custom preset -> no confirm dialog, global -> default, Site A -> global follow, site-a.test reloads to Linux UA
      await resetEcho();
      await tap(findCustomPresetRowByName(page, CUSTOM_UA_2_NAME).locator('[data-action="ua-preset-delete"]'));
      await page
        .locator('[data-testid="app-toast"]')
        .filter({ hasText: "UA プリセットを削除しました" })
        .waitFor({ state: "visible", timeout: 10_000 });

      assert.equal(
        (await page.locator('[data-testid="settings-global-ua"]').textContent())?.trim(),
        "標準 (Linux / Chrome)",
      );
      assert.equal(await findFavoriteRowByTitle(page, "Site A").locator(".ua-badge").count(), 0);
      assert.equal(dialogs.length, 0, "Delete must not trigger window.confirm()");

      await waitForEcho(
        (s) =>
          s.requests.some(
            (r) =>
              r.host === "site-a.test" &&
              String(r.headers["user-agent"] || "").includes("X11; Linux x86_64"),
          ),
        "fallback to standard Linux UA after deleting custom preset",
      );
    })();

    // UC-05
    await recordResult("UC-05", "ページ内リンクによるクロスドメイン遷移の自動同期と無限リロード抑止", async () => {
      await openSettingsTab1(page);
      // Set Site A back to Windows UA
      const siteARow = findFavoriteRowByTitle(page, "Site A");
      await tap(siteARow.locator('[data-action="fav-edit"]'));
      await tap(page.locator('[data-testid="fav-edit-ua-picker"]'));
      await tap(page.locator('[data-testid="picker-fav-edit-ua"] [data-option-value="windows"]'));
      await tap(page.locator('[data-action="fav-edit-save"]'));
      assert.equal(
        (await findFavoriteRowByTitle(page, "Site A").locator(".ua-badge").textContent())?.trim(),
        "UA: Windows (Chrome)",
      );

      // Navigate to site-b.test (standard UA)
      await resetEcho();
      await navigateViaSettings(page, "http://site-b.test/");
      await waitForEcho(
        (s) =>
          s.requests.some(
            (r) =>
              r.host === "site-b.test" &&
              String(r.headers["user-agent"] || "").includes("X11; Linux x86_64"),
          ) && s.beacons.some((b) => b.host === "site-b.test"),
        "site-b.test loaded before link tap",
      );

      // Close settings modal and ensure video frames reflect site-b.test
      await tap(page.locator('[data-action="close-settings"]'));
      await page.locator('[data-testid="settings-modal"]').waitFor({ state: "detached" });
      await waitForActiveStreamOverlayGone(page);
      await sleep(1_500);

      await resetEcho();
      const canvas = page.locator("canvas");
      const box = await canvas.boundingBox();
      assert.ok(box && box.width > 100 && box.height > 100, "Canvas bounding box must be visible");

      // Tap center of canvas -> hits <a id="cross-domain-link" href="http://site-a.test/target">
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);

      const { match } = await waitForEcho((s) => {
        const targetReqs = s.requests.filter((r) => r.host === "site-a.test" && r.path === "/target");
        const winReq = targetReqs.find((r) =>
          String(r.headers["user-agent"] || "").includes(WINDOWS_UA_SUBSTR),
        );
        const winBeacon = s.beacons.find(
          (b) =>
            b.host === "site-a.test" &&
            b.path === "/target" &&
            String(b.userAgent || "").includes(WINDOWS_UA_SUBSTR),
        );
        return winReq && winBeacon ? { targetReqs, winReq, winBeacon } : null;
      }, "cross-domain link click + single Windows UA reload on site-a.test/target");

      assert.equal(match.winReq.headers["sec-ch-ua-platform"], '"Windows"');
      assert.equal(match.winBeacon.platform, "Win32");

      // Wait 5 seconds and confirm no extra reload loop occurred
      await sleep(5_000);
      const afterWait = await getEchoState();
      const targetRequests = afterWait.requests.filter(
        (r) => r.host === "site-a.test" && r.path === "/target",
      );
      assert.equal(
        targetRequests.length,
        2,
        `Expected exactly 2 requests (initial link + 1 UA reload), got ${targetRequests.length}: ${JSON.stringify(targetRequests)}`,
      );
    })();

    // UC-06
    await recordResult("UC-06", "コンテナ再起動後の永続化と起動時ホーム URL UA 適用", async () => {
      await openSettingsTab1(page);
      // Ensure preset manager is expanded and add Persist Preset
      if ((await page.locator('[data-testid="ua-preset-manager"]').count()) === 0) {
        await tap(page.locator('[data-action="ua-manager-toggle"]'));
      }
      await page.locator('[data-testid="ua-preset-add-name"]').fill(PERSIST_PRESET_NAME);
      await page.locator('[data-testid="ua-preset-add-value"]').fill(PERSIST_PRESET_STR);
      await tap(page.locator('[data-action="ua-preset-add"]'));
      await findCustomPresetRowByName(page, PERSIST_PRESET_NAME).waitFor({ state: "visible" });

      // Set Site A (Windows UA) as Home
      await tap(findFavoriteRowByTitle(page, "Site A").locator('[data-action="fav-home"]'));
      await sleep(500);

      const savedBeforeRestart = JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8"));
      assert.equal(savedBeforeRestart.favorites[0].title, "Site A");
      assert.equal(savedBeforeRestart.favorites[0].isHome, true);
      assert.equal(savedBeforeRestart.favorites[0].userAgentPresetId, "windows");
      assert.equal(savedBeforeRestart.userAgent.customPresets.length, 1);
      assert.equal(savedBeforeRestart.userAgent.customPresets[0].name, PERSIST_PRESET_NAME);

      await activeContext.close();
      activeContext = null;

      await resetEcho();
      dockerCompose(["restart", "tesroid"], dataDir, { stdio: "inherit" });
      await waitForHttp(
        `${TESROID_URL}/api/status`,
        (d) => d && d.isSetupCompleted === true,
        60_000,
        "tesroid status after restart",
      );

      const reopened = await openClientPage(browser, dialogs);
      activeContext = reopened.context;
      page = reopened.page;
      await loginWithPin(page, PIN);
      const mainProc = await waitForChromeAndCdp(dataDir);
      assert.ok(
        !mainProc.cmd.includes("--user-agent="),
        "Chrome launch args must omit --user-agent= so default Linux UA recovery stays intact",
      );

      const { match: echoAfterRestart } = await waitForEcho((s) => {
        const winReq = s.requests.find(
          (r) =>
            r.host === "site-a.test" &&
            String(r.headers["user-agent"] || "").includes(WINDOWS_UA_SUBSTR),
        );
        const winBeacon = s.beacons.find(
          (b) =>
            b.host === "site-a.test" && String(b.userAgent || "").includes(WINDOWS_UA_SUBSTR),
        );
        return winReq && winBeacon ? { winReq, winBeacon } : null;
      }, "initial home URL Windows UA applied via CDP after container restart");
      assert.equal(echoAfterRestart.winReq.headers["sec-ch-ua-platform"], '"Windows"');
      assert.equal(echoAfterRestart.winBeacon.platform, "Win32");

      await openSettingsTab1(page);
      const siteARow = findFavoriteRowByTitle(page, "Site A");
      assert.equal(await siteARow.locator(".home-badge").count(), 1);
      assert.equal((await siteARow.locator(".ua-badge").textContent())?.trim(), "UA: Windows (Chrome)");
      await tap(page.locator('[data-action="ua-manager-toggle"]'));
      await findCustomPresetRowByName(page, PERSIST_PRESET_NAME).waitFor({ state: "visible" });
    })();

    // UC-07
    await recordResult("UC-07", "v2.0.1（userAgent 未定義 settings.json）からの無破壊アップデート", async () => {
      const prevSettings = JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8"));
      const { pinHash, timezone, stream } = prevSettings;
      assert.ok(typeof pinHash === "string" && pinHash.length > 0);

      await activeContext.close();
      activeContext = null;

      dockerCompose(["stop", "tesroid"], dataDir, { stdio: "inherit" });

      const v201Settings = {
        isSetupCompleted: true,
        pinHash,
        timezone: timezone || "Asia/Tokyo",
        stream,
        favorites: [
          {
            id: "legacy-fav-1",
            title: "My Legacy Home",
            url: "http://site-b.test/",
            isHome: true,
          },
          {
            id: "legacy-fav-2",
            title: "My Custom Site",
            url: "http://site-a.test/",
            isHome: false,
          },
        ],
      };
      fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify(v201Settings, null, 2));

      await resetEcho();
      dockerCompose(["start", "tesroid"], dataDir, { stdio: "inherit" });
      const status = await waitForHttp(
        `${TESROID_URL}/api/status`,
        (d) => d && d.isSetupCompleted === true && d.legacyDataDetected === false,
        60_000,
        "tesroid status after v2.0.1 upgrade",
      );
      assert.equal(status.isSetupCompleted, true);
      assert.equal(status.legacyDataDetected, false);

      const containerId = dockerCompose(["ps", "-q", "tesroid"], dataDir).trim();
      const restartCount = execFileSync(
        "docker",
        ["inspect", "--format", "{{.RestartCount}}", containerId],
        { encoding: "utf8" },
      ).trim();
      assert.equal(restartCount, "0", "Container must not crash-loop on v2.0.1 settings.json");

      const reopened = await openClientPage(browser, dialogs);
      activeContext = reopened.context;
      page = reopened.page;
      await loginWithPin(page, PIN);
      await waitForChromeAndCdp(dataDir);
      await openSettingsTab1(page);

      await findFavoriteRowByTitle(page, "My Legacy Home").waitFor({ state: "visible" });
      await findFavoriteRowByTitle(page, "My Custom Site").waitFor({ state: "visible" });
      assert.equal(await page.locator('[data-testid="settings-favorites-list"] .favorite-row').count(), 2);
      assert.equal(
        (await page.locator('[data-testid="settings-global-ua"]').textContent())?.trim(),
        "標準 (Linux / Chrome)",
      );

      await tap(page.locator('[data-action="ua-manager-toggle"]'));
      assert.equal(await page.locator('[data-testid="ua-preset-list"] .ua-preset-row').count(), 3);

      const token = await getSessionToken(page);
      assert.ok(token, "Session token must exist in sessionStorage");
      const apiSettings = await fetchJson(`${TESROID_URL}/api/settings`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.deepEqual(apiSettings.userAgent, { globalPresetId: "default", customPresets: [] });
      assert.equal(apiSettings.favorites.length, 2);
      assert.equal(apiSettings.favorites[0].title, "My Legacy Home");
      assert.equal(apiSettings.favorites[1].title, "My Custom Site");
    })();

    // UC-08
    await recordResult("UC-08", "小窓 (773×553) タッチ専用 UI と不変条件の確認", async () => {
      await openSettingsTab1(page);

      // Collapse UA manager first for screenshot 1
      if ((await page.locator('[data-testid="ua-preset-manager"]').count()) > 0) {
        await tap(page.locator('[data-action="ua-manager-toggle"]'));
      }
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "uc08-tab1-collapsed.png") });

      const checkTab1Overflow = async (label) => {
        const metrics = await page.evaluate(() => {
          const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
          const body = document.querySelector('[data-testid="settings-body"]');
          const modal = document.querySelector('[data-testid="settings-modal"]');
          if (!body || !modal) {
            return { missing: true };
          }
          const modalRect = modal.getBoundingClientRect();
          const bodyOverflowX = body.scrollWidth > body.clientWidth + 1;
          const clipped = [];
          const controls = body.querySelectorAll("button, input");
          for (const el of controls) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) continue;
            if (r.left < modalRect.left - 1 || r.right > modalRect.right + 1 || r.width <= 0 || r.height <= 0) {
              clipped.push({
                tag: el.tagName,
                testid: el.getAttribute("data-testid") || el.getAttribute("data-action") || el.textContent?.trim(),
                left: r.left,
                right: r.right,
                modalLeft: modalRect.left,
                modalRight: modalRect.right,
                width: r.width,
                height: r.height,
              });
            }
          }
          return {
            missing: false,
            docOverflow,
            docScrollW: document.documentElement.scrollWidth,
            innerW: window.innerWidth,
            bodyOverflowX,
            bodyScrollW: body.scrollWidth,
            bodyClientW: body.clientWidth,
            clipped,
          };
        });
        assert.equal(metrics.missing, false, `${label}: settings modal missing`);
        assert.equal(
          metrics.docOverflow,
          false,
          `${label}: document horizontal overflow (${metrics.docScrollW} > ${metrics.innerW})`,
        );
        assert.equal(
          metrics.bodyOverflowX,
          false,
          `${label}: settings-body horizontal overflow (${metrics.bodyScrollW} > ${metrics.bodyClientW})`,
        );
        assert.deepEqual(metrics.clipped, [], `${label}: clipped controls found`);
      };

      await checkTab1Overflow("Tab1 collapsed");

      // Expand UA manager -> screenshot 2 + overflow check
      await tap(page.locator('[data-action="ua-manager-toggle"]'));
      await page.locator('[data-testid="ua-preset-manager"]').waitFor({ state: "visible" });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "uc08-tab1-ua-manager-expanded.png") });
      await checkTab1Overflow("Tab1 UA manager expanded");

      // Open Global UA picker -> screenshot 3
      await tap(page.locator('[data-testid="settings-global-ua"]'));
      await page.locator('[data-testid="picker-settings-global-ua"]').waitFor({ state: "visible" });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "uc08-tab1-global-ua-picker.png") });
      await page.locator('[data-testid="picker-settings-global-ua"]').click({ position: { x: 8, y: 8 } });
      await page.locator('[data-testid="picker-settings-global-ua"]').waitFor({ state: "detached" });

      // Open favorite edit form -> screenshot 4 + overflow check
      const favRow = findFavoriteRowByTitle(page, "My Custom Site");
      await tap(favRow.locator('[data-action="fav-edit"]'));
      await page.locator('[data-testid="fav-edit-ua-picker"]').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "uc08-tab1-fav-edit.png") });
      await checkTab1Overflow("Tab1 favorite edit");
      await tap(page.locator('[data-action="fav-edit-cancel"]'));

      // Check DOM & localStorage invariants across all 3 tabs
      for (const tabId of ["browser", "general", "metrics"]) {
        await tap(page.locator(`[data-settings-tab="${tabId}"]`));
        await page.locator(`[data-testid="settings-tab-${tabId}"]`).waitFor({ state: "visible" });
        if (tabId === "metrics") {
          await page
            .locator('[data-testid="settings-tab-metrics"] .metric-card')
            .nth(1)
            .waitFor({ state: "visible", timeout: 10_000 });
        }
        const inv = await page.evaluate(() => ({
          selectCount: document.querySelectorAll("select").length,
          videoCount: document.querySelectorAll("video").length,
          localStorageLen: window.localStorage.length,
        }));
        assert.equal(inv.selectCount, 0, `Tab ${tabId} must have zero <select>`);
        assert.equal(inv.videoCount, 0, `Tab ${tabId} must have zero <video>`);
        assert.equal(inv.localStorageLen, 0, `Tab ${tabId} must keep localStorage empty`);
      }

      // Close settings and verify physical window resize (Spec 06 AC-21: no Emulation.setDeviceMetricsOverride)
      await tap(page.locator('[data-action="close-settings"]'));
      await page.locator('[data-testid="settings-modal"]').waitFor({ state: "detached" });

      const metricsOverrideRefs = dockerCompose(
        [
          "exec",
          "-T",
          "tesroid",
          "sh",
          "-c",
          "grep -rn setDeviceMetricsOverride /app/server/dist || true",
        ],
        dataDir,
      ).trim();
      assert.equal(metricsOverrideRefs, "", "Compiled server dist must never reference setDeviceMetricsOverride");

      const beforeBounds = inspectChromeBoundsViaCdp(dataDir);
      assert.equal(beforeBounds.bounds.left, 0);
      assert.equal(beforeBounds.bounds.top, 0);

      await page.setViewportSize({ width: 1200, height: 800 });
      const deadline = Date.now() + 10_000;
      let afterBounds = beforeBounds;
      while (Date.now() < deadline) {
        afterBounds = inspectChromeBoundsViaCdp(dataDir);
        if (afterBounds.bounds.width > beforeBounds.bounds.width) {
          break;
        }
        await sleep(300);
      }
      assert.ok(
        afterBounds.bounds.width > beforeBounds.bounds.width,
        `Expected physical Chrome window width to increase on resize (${beforeBounds.bounds.width} -> ${afterBounds.bounds.width})`,
      );
      assert.equal(afterBounds.bounds.left, 0);
      assert.equal(afterBounds.bounds.top, 0);
      assert.equal(afterBounds.window.outerWidth, afterBounds.bounds.width);
      assert.equal(afterBounds.window.outerHeight, afterBounds.bounds.height);

      await page.setViewportSize({ width: 773, height: 553 });
      const shrinkDeadline = Date.now() + 10_000;
      let shrunkBounds = afterBounds;
      while (Date.now() < shrinkDeadline) {
        shrunkBounds = inspectChromeBoundsViaCdp(dataDir);
        if (shrunkBounds.bounds.width < afterBounds.bounds.width) {
          break;
        }
        await sleep(300);
      }
      assert.ok(shrunkBounds.bounds.width < afterBounds.bounds.width);
    })();

    // UC-09
    await recordResult(
      "UC-09",
      "非 default UA 起動状態からの default（Linux 標準 UA）完全復帰（修正 #1 検証）",
      async () => {
        await openSettingsTab1(page);
        const siteARow = findFavoriteRowByTitle(page, "My Custom Site");
        await tap(siteARow.locator('[data-action="fav-edit"]'));
        await tap(page.locator('[data-testid="fav-edit-ua-picker"]'));
        await tap(page.locator('[data-testid="picker-fav-edit-ua"] [data-option-value="windows"]'));
        await tap(page.locator('[data-action="fav-edit-save"]'));
        assert.equal(
          (await findFavoriteRowByTitle(page, "My Custom Site").locator(".ua-badge").textContent())?.trim(),
          "UA: Windows (Chrome)",
        );

        await tap(findFavoriteRowByTitle(page, "My Custom Site").locator('[data-action="fav-home"]'));
        await sleep(500);

        const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8"));
        assert.equal(saved.favorites[0].title, "My Custom Site");
        assert.equal(saved.favorites[0].isHome, true);
        assert.equal(saved.favorites[0].userAgentPresetId, "windows");

        await activeContext.close();
        activeContext = null;

        await resetEcho();
        dockerCompose(["restart", "tesroid"], dataDir, { stdio: "inherit" });
        await waitForHttp(
          `${TESROID_URL}/api/status`,
          (d) => d && d.isSetupCompleted === true,
          60_000,
          "tesroid status after UC-09 restart",
        );

        const reopened = await openClientPage(browser, dialogs);
        activeContext = reopened.context;
        page = reopened.page;
        await loginWithPin(page, PIN);
        const mainProc = await waitForChromeAndCdp(dataDir);
        assert.ok(
          !mainProc.cmd.includes("--user-agent="),
          "Chrome main process must not include --user-agent=",
        );

        const { match: initialWin } = await waitForEcho((s) => {
          const req = s.requests.find(
            (r) =>
              r.host === "site-a.test" &&
              String(r.headers["user-agent"] || "").includes(WINDOWS_UA_SUBSTR),
          );
          const beacon = s.beacons.find(
            (b) =>
              b.host === "site-a.test" && String(b.userAgent || "").includes(WINDOWS_UA_SUBSTR),
          );
          return req && beacon ? { req, beacon } : null;
        }, "UC-09 initial home URL Windows UA via CDP override");
        assert.equal(initialWin.req.headers["sec-ch-ua-platform"], '"Windows"');
        assert.equal(initialWin.beacon.platform, "Win32");

        // Transition to site-b.test (global default Linux UA) without restarting Chrome
        await resetEcho();
        await navigateViaSettings(page, "http://site-b.test/");
        const { match: linuxRecovery } = await waitForEcho((s) => {
          const req = s.requests.find(
            (r) =>
              r.host === "site-b.test" &&
              String(r.headers["user-agent"] || "").includes("X11; Linux x86_64"),
          );
          const beacon = s.beacons.find(
            (b) =>
              b.host === "site-b.test" &&
              String(b.userAgent || "").includes("X11; Linux x86_64"),
          );
          return req && beacon ? { req, beacon } : null;
        }, "UC-09 complete Linux UA recovery on site-b.test");

        assert.ok(!String(linuxRecovery.req.headers["user-agent"]).includes("Windows NT"));
        assert.equal(linuxRecovery.req.headers["sec-ch-ua-platform"], '"Linux"');
        assert.equal(linuxRecovery.beacon.platform, "Linux x86_64");
        assert.equal(
          getChromeMainPid(dataDir)?.pid,
          mainProc.pid,
          "Chrome main PID must not change when reverting to default Linux UA",
        );
      },
    )();

    // UC-10
    await recordResult(
      "UC-10",
      "クロスドメイン・リダイレクト連鎖での直列化と二重リロード抑止（修正 #2 検証）",
      async () => {
        await resetEcho();
        await navigateViaSettings(page, "http://site-b.test/redirect-chain");

        const { match: finalMatch } = await waitForEcho((s) => {
          const req = s.requests.find(
            (r) =>
              r.host === "site-a.test" &&
              r.path === "/final" &&
              String(r.headers["user-agent"] || "").includes(WINDOWS_UA_SUBSTR),
          );
          const beacon = s.beacons.find(
            (b) =>
              b.host === "site-a.test" &&
              b.path === "/final" &&
              String(b.userAgent || "").includes(WINDOWS_UA_SUBSTR),
          );
          return req && beacon ? { req, beacon } : null;
        }, "UC-10 final Windows UA render after cross-domain redirect chain");

        assert.equal(finalMatch.req.headers["sec-ch-ua-platform"], '"Windows"');
        assert.equal(finalMatch.beacon.platform, "Win32");

        await sleep(5_000);
        const afterWait = await getEchoState();
        assert.ok(
          afterWait.requests.some((r) => r.host === "site-b.test" && r.path === "/redirect-chain"),
          "Redirect chain entry request must be recorded",
        );
        assert.ok(
          afterWait.requests.some((r) => r.host === "site-a.test" && r.path === "/hop"),
          "Intermediate redirect hop must be recorded",
        );
        const finalReqs = afterWait.requests.filter(
          (r) => r.host === "site-a.test" && r.path === "/final",
        );
        assert.ok(
          finalReqs.length >= 1 && finalReqs.length <= 2,
          `Expected 1..2 requests to site-a.test/final (no double reload/loop), got ${finalReqs.length}: ${JSON.stringify(finalReqs)}`,
        );
        const lastFinal = finalReqs[finalReqs.length - 1];
        assert.ok(String(lastFinal.headers["user-agent"] || "").includes(WINDOWS_UA_SUBSTR));
        assert.equal(lastFinal.headers["sec-ch-ua-platform"], '"Windows"');
      },
    )();

    // UC-11
    await recordResult(
      "UC-11",
      "最長ホスト一致（登録順非依存）＋非 Chromium カスタム UA の Client Hints 検証（修正 #3・#4 検証）",
      async () => {
        // Part A: longest host match regardless of registration order
        await openSettingsTab1(page);
        await page.locator('[data-testid="settings-fav-add-title"]').fill("Play Site A");
        await page.locator('[data-testid="settings-fav-add-url"]').fill("http://play.site-a.test/");
        await tap(page.locator('[data-testid="settings-fav-add-ua-picker"]'));
        await tap(
          page.locator('[data-testid="picker-settings-fav-add-ua"] [data-option-value="android"]'),
        );
        await tap(page.locator('[data-action="settings-fav-add-manual"]'));

        const playRow = findFavoriteRowByTitle(page, "Play Site A");
        await playRow.waitFor({ state: "visible", timeout: 10_000 });
        assert.equal(
          (await playRow.locator(".ua-badge").textContent())?.trim(),
          "UA: Android (モバイル Chrome)",
        );

        await sleep(300);
        const savedAfterAdd = JSON.parse(
          fs.readFileSync(path.join(dataDir, "settings.json"), "utf8"),
        );
        const parentIdx = savedAfterAdd.favorites.findIndex((f) => f.url === "http://site-a.test/");
        const subIdx = savedAfterAdd.favorites.findIndex(
          (f) => f.url === "http://play.site-a.test/",
        );
        assert.ok(
          parentIdx >= 0 && subIdx > parentIdx,
          `Expected parent site-a.test (${parentIdx}) before subdomain play.site-a.test (${subIdx})`,
        );

        await resetEcho();
        await navigateViaSettings(page, "http://play.site-a.test/");
        const { match: playMatch } = await waitForEcho((s) => {
          const req = s.requests.find(
            (r) =>
              r.host === "play.site-a.test" &&
              String(r.headers["user-agent"] || "").includes(ANDROID_UA_SUBSTR),
          );
          const beacon = s.beacons.find(
            (b) =>
              b.host === "play.site-a.test" &&
              String(b.userAgent || "").includes(ANDROID_UA_SUBSTR),
          );
          return req && beacon ? { req, beacon } : null;
        }, "UC-11 Part A Android UA on play.site-a.test");
        assert.equal(playMatch.req.headers["sec-ch-ua-platform"], '"Android"');
        assert.equal(playMatch.req.headers["sec-ch-ua-mobile"], "?1");
        assert.equal(playMatch.beacon.platform, "Linux armv8l");
        assert.equal(playMatch.beacon.userAgentData?.platform, "Android");
        assert.equal(playMatch.beacon.userAgentData?.mobile, true);

        await resetEcho();
        await navigateViaSettings(page, "http://site-a.test/");
        const { match: parentMatch } = await waitForEcho((s) => {
          const req = s.requests.find(
            (r) =>
              r.host === "site-a.test" &&
              String(r.headers["user-agent"] || "").includes(WINDOWS_UA_SUBSTR),
          );
          const beacon = s.beacons.find(
            (b) =>
              b.host === "site-a.test" && String(b.userAgent || "").includes(WINDOWS_UA_SUBSTR),
          );
          return req && beacon ? { req, beacon } : null;
        }, "UC-11 Part A Windows UA on parent site-a.test");
        assert.equal(parentMatch.req.headers["sec-ch-ua-platform"], '"Windows"');
        assert.equal(parentMatch.beacon.platform, "Win32");

        // Part B: non-Chromium custom UA (iPad Safari) omits fake Google Chrome 131 brands
        await openSettingsTab1(page);
        if ((await page.locator('[data-testid="ua-preset-manager"]').count()) === 0) {
          await tap(page.locator('[data-action="ua-manager-toggle"]'));
        }
        await page.locator('[data-testid="ua-preset-add-name"]').fill(IPAD_SAFARI_NAME);
        await page.locator('[data-testid="ua-preset-add-value"]').fill(IPAD_SAFARI_UA);
        await tap(page.locator('[data-action="ua-preset-add"]'));
        await findCustomPresetRowByName(page, IPAD_SAFARI_NAME).waitFor({
          state: "visible",
          timeout: 10_000,
        });

        const legacyHomeRow = findFavoriteRowByTitle(page, "My Legacy Home");
        await tap(legacyHomeRow.locator('[data-action="fav-edit"]'));
        await tap(page.locator('[data-testid="fav-edit-ua-picker"]'));
        await tap(
          page
            .locator('[data-testid="picker-fav-edit-ua"] .picker-option')
            .filter({ hasText: IPAD_SAFARI_NAME }),
        );
        await tap(page.locator('[data-action="fav-edit-save"]'));
        assert.equal(
          (await findFavoriteRowByTitle(page, "My Legacy Home").locator(".ua-badge").textContent())?.trim(),
          `UA: ${IPAD_SAFARI_NAME}`,
        );

        await resetEcho();
        await navigateViaSettings(page, "http://site-b.test/");
        const { match: safariMatch } = await waitForEcho((s) => {
          const req = s.requests.find(
            (r) => r.host === "site-b.test" && r.headers["user-agent"] === IPAD_SAFARI_UA,
          );
          const beacon = s.beacons.find(
            (b) => b.host === "site-b.test" && b.userAgent === IPAD_SAFARI_UA,
          );
          return req && beacon ? { req, beacon } : null;
        }, "UC-11 Part B iPad Safari custom UA on site-b.test");
        assert.equal(safariMatch.beacon.platform, "iPad");

        const brands = safariMatch.beacon.userAgentData?.brands ?? [];
        const hasFakeChrome131Brand = brands.some(
          (b) => b.brand === "Google Chrome" && b.version === "131",
        );
        assert.equal(
          hasFakeChrome131Brand,
          false,
          `Non-Chromium UA must not inject fake Google Chrome 131 brand: ${JSON.stringify(brands)}`,
        );
        assert.ok(
          !String(safariMatch.req.headers["sec-ch-ua"] || "").includes('"Google Chrome";v="131"'),
          `Non-Chromium UA must not send fake Google Chrome 131 sec-ch-ua: ${safariMatch.req.headers["sec-ch-ua"]}`,
        );
      },
    )();

    // UC-12
    await recordResult(
      "UC-12",
      "PUT /api/settings の不正 favorites[].userAgentPresetId 拒否と削除時整合（修正 #5 検証）",
      async () => {
        await openSettingsTab1(page);
        await tap(page.locator('[data-testid="settings-global-ua"]'));
        await tap(
          page
            .locator('[data-testid="picker-settings-global-ua"] .picker-option')
            .filter({ hasText: IPAD_SAFARI_NAME }),
        );
        await page
          .locator('[data-testid="app-toast"]')
          .filter({ hasText: "User-Agent を変更しました" })
          .waitFor({ state: "visible", timeout: 10_000 });

        const token = await getSessionToken(page);
        assert.ok(token, "Session token must exist for UC-12 API checks");

        const before = await fetchJson(`${TESROID_URL}/api/settings`, {
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(before.userAgent.customPresets.length, 1);
        assert.equal(before.userAgent.globalPresetId, before.userAgent.customPresets[0].id);

        const invalidFavorites = before.favorites.map((fav, idx) =>
          idx === 0 ? { ...fav, userAgentPresetId: "nonexistent-ua-id" } : fav,
        );
        const badRes = await fetch(`${TESROID_URL}/api/settings`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ favorites: invalidFavorites }),
        });
        assert.equal(
          badRes.status,
          400,
          "PUT /api/settings must reject nonexistent favorites[].userAgentPresetId with HTTP 400",
        );

        const afterBad = await fetchJson(`${TESROID_URL}/api/settings`, {
          headers: { authorization: `Bearer ${token}` },
        });
        assert.deepEqual(
          afterBad.favorites,
          before.favorites,
          "Existing favorites must remain intact after HTTP 400 rejection",
        );

        const delRes = await fetch(`${TESROID_URL}/api/settings`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ userAgent: { customPresets: [] } }),
        });
        assert.equal(
          delRes.status,
          200,
          "Deleting referenced custom preset via PUT /api/settings must succeed with HTTP 200",
        );
        const delBody = await delRes.json();
        assert.equal(delBody.userAgent.globalPresetId, "default");
        assert.equal(delBody.userAgent.customPresets.length, 0);
        const repairedFav = delBody.favorites.find((f) => f.url === "http://site-b.test/");
        assert.ok(repairedFav, "site-b.test favorite must still exist");
        assert.equal(repairedFav.userAgentPresetId ?? null, null);

        const afterDelete = await fetchJson(`${TESROID_URL}/api/settings`, {
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(afterDelete.userAgent.globalPresetId, "default");
        assert.equal(afterDelete.userAgent.customPresets.length, 0);
        const persistedFav = afterDelete.favorites.find((f) => f.url === "http://site-b.test/");
        assert.equal(persistedFav?.userAgentPresetId ?? null, null);
      },
    )();

    console.log("\n=== E2E Summary ===");
    for (const r of results) {
      console.log(`- ${r.id} (${r.name}): ${r.status} [${r.ms} ms]`);
    }
  } finally {
    if (activeContext) {
      await activeContext.close().catch(() => {});
    }
    if (browser) {
      await browser.close().catch(() => {});
    }
    try {
      dockerCompose(["down", "-v", "--remove-orphans"], dataDir, { stdio: "inherit" });
    } catch (err) {
      console.error("Failed to tear down docker compose stack:", err);
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
