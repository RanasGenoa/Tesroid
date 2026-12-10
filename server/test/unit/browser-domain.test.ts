import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  DEFAULT_LOCALE,
  STREAM_EPOCH_INITIAL,
  TOUCH_ACTION,
  type TouchFrame,
} from "@tesroid/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BrowserInputRouter,
  BrowserService,
  buildChromeLaunchArgs,
  buildChromeProcessEnv,
  buildCombinedPageInitScript,
  buildDisplayScaleScript,
  buildNullSinkModuleArgs,
  buildPulseAudioLaunchArgs,
  buildVirtualFullscreenScript,
  buildXvfbLaunchArgs,
  CHROME_BINARY_CANDIDATES,
  PROHIBITED_CHROME_FLAGS,
  sanitizeChromePreferences,
  VIRTUAL_SINK_NAME,
} from "../../src/domains/browser/index.js";
import { PowerService, PowerTimers } from "../../src/domains/power/index.js";
import type {
  PowerEncoderPort,
  PowerSessionPort,
  PowerStreamingPort,
} from "../../src/domains/power/ports.js";
import { SettingsService } from "../../src/domains/settings/settings-service.js";
import { NoopStructuredLogger } from "../../src/infra/logger.js";
import { NodeProcessTreeController, parseProcessListOutput } from "../../src/infra/process.js";
import {
  FakeAtomicJsonStore,
  FakeCdpClient,
  FakeClock,
  FakeProcessRunner,
} from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-p4-browser-"));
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

function makeTouchFrame(overrides: Partial<TouchFrame> = {}): TouchFrame {
  return {
    action: TOUCH_ACTION.DOWN,
    pointerId: 1n,
    x: 200,
    y: 200,
    screenWidth: 1280,
    screenHeight: 720,
    pressure: 1000,
    actionButton: 0,
    buttons: 1,
    ...overrides,
  };
}

interface SyntheticDomHarness {
  readonly context: vm.Context;
  readonly windowObj: {
    innerWidth: number;
    innerHeight: number;
    screen: { width: number; height: number; availWidth: number; availHeight: number };
  };
  readonly windowEvents: string[];
  readonly windowEventDetails: {
    readonly type: string;
    readonly bubbles: boolean;
    readonly composed: boolean;
  }[];
  readonly docObj: {
    readyState: string;
    cookie: string;
    fullscreenElement: unknown;
    fullscreenEnabled: boolean;
    documentElement: {
      style: { zoom: string };
      classList: Set<string> & { contains(c: string): boolean };
    };
    head: { children: unknown[]; appendChild(el: unknown): void };
    dispatchEvent(evt: unknown): boolean;
    exitFullscreen?: () => Promise<void>;
  };
  readonly playerElement: {
    isConnected: boolean;
    classList: Set<string>;
    dispatchedEvents: string[];
    dispatchEvent(evt: unknown): boolean;
    requestFullscreen?: () => Promise<void>;
  };
  readonly videoElement: {
    muted: boolean;
    volume: number;
    removedAttributes: string[];
    removeAttribute(attr: string): void;
  };
  readonly ytPlayer: {
    unMuteCalls: number;
    lastVolume: number | null;
    toggleFullscreenCalls: number;
    toggleFullscreen?(): void;
    fauxFullscreenCalls: boolean[];
    unMute(): void;
    setVolume(v: number): void;
    isMuted(): boolean;
    getVolume(): number;
  };
  readonly ytpButton: {
    removedAttributes: string[];
    stylePropertyCalls: string[][];
    removeAttribute(attr: string): void;
  };
  readonly passthroughCalls: unknown[];
  readonly dispatchedEvents: string[];
  triggerDocumentEvent(eventName: string, evt?: unknown): void;
  advanceIntervals(ms: number): void;
}

function createSyntheticDomHarness(options?: {
  hostname?: string;
  includeVideo?: boolean;
  ytSelfRefires?: boolean;
  readyState?: string;
}): SyntheticDomHarness {
  const clock = new FakeClock();
  const docListeners = new Map<string, { fn: (evt: unknown) => void; once: boolean }[]>();
  const dispatchedEvents: string[] = [];
  const passthroughCalls: unknown[] = [];

  class FakeClassList extends Set<string> {
    contains(token: string): boolean {
      return this.has(token);
    }
    remove(token: string): void {
      this.delete(token);
    }
  }
  class FakeElement {}
  class FakeDocument {}
  class FakeEvent {
    readonly type: string;
    readonly bubbles: boolean;
    readonly composed: boolean;
    constructor(type: string, init?: { bubbles?: boolean; composed?: boolean }) {
      this.type = type;
      this.bubbles = Boolean(init?.bubbles);
      this.composed = Boolean(init?.composed);
    }
  }

  const headChildren: unknown[] = [];
  const docElementClassList = new FakeClassList();
  const playerElementEvents: string[] = [];
  const playerElement = Object.assign(new FakeElement(), {
    isConnected: true,
    classList: new FakeClassList(),
    dispatchedEvents: playerElementEvents,
    dispatchEvent(evt: unknown): boolean {
      const type = (evt as { type?: string }).type ?? "";
      playerElementEvents.push(type);
      if ((evt as { bubbles?: boolean }).bubbles) {
        docObj.dispatchEvent(evt);
      }
      return true;
    },
  });
  const videoElement = Object.assign(new FakeElement(), {
    muted: true,
    volume: 0.25,
    removedAttributes: [] as string[],
    removeAttribute(attr: string): void {
      this.removedAttributes.push(attr);
    },
  });
  const emitLocal = (eventName: string, evt?: unknown): void => {
    const entries = [...(docListeners.get(eventName) ?? [])];
    const remaining = entries.filter((entry) => !entry.once);
    if (remaining.length > 0) {
      docListeners.set(eventName, remaining);
    } else {
      docListeners.delete(eventName);
    }
    for (const entry of entries) {
      entry.fn(evt ?? new FakeEvent(eventName));
    }
  };
  const ytPlayer = {
    unMuteCalls: 0,
    // 実機の YouTube は toggleFullscreen を最初から定義済み。フックが上書き接続するかを検証対象に含める。
    toggleFullscreenCalls: 0,
    toggleFullscreen(): void {
      this.toggleFullscreenCalls += 1;
    },
    fauxFullscreenCalls: [] as boolean[],
    setFauxFullscreen(on: boolean): void {
      this.fauxFullscreenCalls.push(on);
    },
    lastVolume: null as number | null,
    internalVolume: 25,
    internalMuted: true,
    unMute(): void {
      this.unMuteCalls += 1;
      this.internalMuted = false;
      if (options?.ytSelfRefires) {
        emitLocal("volumechange");
      }
    },
    setVolume(v: number): void {
      this.lastVolume = v;
      this.internalVolume = v;
      if (options?.ytSelfRefires) {
        videoElement.volume = v / 100;
        emitLocal("volumechange");
      }
    },
    isMuted(): boolean {
      return this.internalMuted;
    },
    getVolume(): number {
      return this.internalVolume;
    },
  };

  const ytpButton = Object.assign(new FakeElement(), {
    removedAttributes: [] as string[],
    stylePropertyCalls: [] as string[][],
    style: {
      setProperty(name: string, value: string, priority: string): void {
        ytpButton.stylePropertyCalls.push([name, value, priority]);
      },
    },
    removeAttribute(attr: string): void {
      this.removedAttributes.push(attr);
    },
    closest(selector: string): unknown {
      return selector === ".ytp-fullscreen-button" ? this : null;
    },
  });

  const includeVideo = options?.includeVideo ?? true;

  const cookies: string[] = [];
  const docObj = Object.assign(new FakeDocument(), {
    readyState: options?.readyState ?? "complete",
    cookie: "",
    fullscreenElement: null as unknown,
    fullscreenEnabled: false,
    documentElement: {
      style: { zoom: "" },
      classList: docElementClassList,
    },
    head: {
      children: headChildren,
      appendChild(el: unknown): void {
        headChildren.push(el);
      },
    },
    getElementById(id: string): unknown {
      return headChildren.find((item) => (item as { id?: string }).id === id) ?? null;
    },
    createElement(tag: string): unknown {
      return { tagName: tag.toUpperCase(), id: "", textContent: "" };
    },
    querySelector(selector: string): unknown {
      if (!includeVideo) {
        return null;
      }
      if (selector === ".html5-video-player") {
        return playerElement;
      }
      if (selector === "video") {
        return videoElement;
      }
      if (selector === "#movie_player") {
        return ytPlayer;
      }
      if (selector === ".ytp-fullscreen-button") {
        return ytpButton;
      }
      return null;
    },
    querySelectorAll(selector: string): unknown[] {
      if (!includeVideo || !selector.includes("video")) {
        return [];
      }
      return [videoElement];
    },
    addEventListener(
      type: string,
      listener: (evt: unknown) => void,
      listenerOptions?: boolean | { once?: boolean },
    ): void {
      const once =
        typeof listenerOptions === "object" && listenerOptions !== null
          ? Boolean(listenerOptions.once)
          : false;
      const list = docListeners.get(type) ?? [];
      list.push({ fn: listener, once });
      docListeners.set(type, list);
    },
    dispatchEvent(evt: unknown): boolean {
      const type = (evt as { type?: string }).type ?? "";
      dispatchedEvents.push(type);
      if ((evt as { bubbles?: boolean }).bubbles) {
        windowObj.dispatchEvent(evt);
      }
      return true;
    },
  });

  Object.defineProperty(docObj, "cookie", {
    get(): string {
      return cookies.join("; ");
    },
    set(value: string) {
      const pair = value.split(";")[0]?.trim() ?? "";
      if (pair.length > 0) {
        cookies.push(pair);
      }
    },
    configurable: true,
  });

  const windowEvents: string[] = [];
  const windowEventDetails: {
    readonly type: string;
    readonly bubbles: boolean;
    readonly composed: boolean;
  }[] = [];
  const windowObj = {
    innerWidth: 1184,
    innerHeight: 848,
    screen: {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1080,
    },
    dispatchEvent(evt: unknown): boolean {
      const eventObj = evt as { type?: string; bubbles?: boolean; composed?: boolean };
      const type = eventObj.type ?? "";
      windowEvents.push(type);
      windowEventDetails.push({
        type,
        bubbles: Boolean(eventObj.bubbles),
        composed: Boolean(eventObj.composed),
      });
      return true;
    },
  };

  const PublicKeyCredentialMock = {
    isUserVerifyingPlatformAuthenticatorAvailable: async () => true,
    isConditionalMediationAvailable: async () => true,
  };

  const navigatorMock = {
    credentials: {
      get: async (opts: unknown) => {
        passthroughCalls.push(["get", opts]);
        return { id: "password-cred" };
      },
      create: async (opts: unknown) => {
        passthroughCalls.push(["create", opts]);
        return { id: "created-cred" };
      },
    },
  };

  const sandbox: Record<string, unknown> = {
    window: windowObj,
    document: docObj,
    screen: windowObj.screen,
    location: { hostname: options?.hostname ?? "www.youtube.com" },
    navigator: navigatorMock,
    PublicKeyCredential: PublicKeyCredentialMock,
    Element: FakeElement,
    Document: FakeDocument,
    Event: FakeEvent,
    setInterval: (cb: () => void, ms: number) => clock.setInterval(cb, ms),
    clearInterval: (h: ReturnType<FakeClock["setInterval"]>) => clock.clearInterval(h),
  };
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);

  return {
    context,
    windowObj,
    docObj,
    playerElement,
    videoElement,
    ytPlayer,
    ytpButton,
    passthroughCalls,
    dispatchedEvents,
    windowEvents,
    windowEventDetails,
    triggerDocumentEvent: (eventName: string, evt?: unknown) => {
      emitLocal(eventName, evt);
    },
    advanceIntervals: (ms: number) => {
      clock.advanceByMs(ms);
    },
  };
}

describe("server/domains/browser (Spec 06)", () => {
  describe("Spec 06 AC-01 起動引数・環境の中核契約", () => {
    it("AC-01: builds Chrome/Xvfb/PulseAudio args and env without prohibited GPU flags, resolves home URL, cleans locks, and auto-restarts on crash", async () => {
      const userDataDir = await makeTempDir();
      await fs.writeFile(path.join(userDataDir, "SingletonLock"), "stale", "utf8");
      await fs.writeFile(path.join(userDataDir, "SingletonSocket"), "stale", "utf8");
      await fs.writeFile(path.join(userDataDir, "SingletonCookie"), "stale", "utf8");

      const args = buildChromeLaunchArgs({
        display: ":99",
        locale: "",
        timezone: "Asia/Tokyo",
        userDataDir,
        pulseSocketPath: "/tmp/pulse-socket",
        cdpPort: 9222,
        initialUrl: "https://tver.jp",
        viewport: { width: 1280, height: 720 },
      });

      for (const prohibited of PROHIBITED_CHROME_FLAGS) {
        expect(args).not.toContain(prohibited);
      }
      expect(args).toContain("--app=https://tver.jp");
      expect(args).toContain(`--lang=${DEFAULT_LOCALE}`);
      // 仕様 06 §2.1: Accept-Language 順序リストを起動引数で明示する。
      expect(args).toContain("--accept-lang=ja-JP,ja,en-US,en");
      expect(args).toContain("--password-store=basic");
      // 車載表示・タッチ能力・耐障害フラグは常に含める（仕様 06 AC-11）。
      for (const required of [
        "--touch-events=enabled",
        "--force-dark-mode",
        "--hide-crash-restore-bubble",
        "--autoplay-policy=no-user-gesture-required",
      ]) {
        expect(args).toContain(required);
      }
      // コンテナ内 PulseAudio ソケットへ Chrome 音声サービスが到達するための無効化（AudioServiceSandbox）。
      expect(args.some((arg) => arg.includes("AudioServiceSandbox"))).toBe(true);
      expect(args.some((arg) => arg.includes("Dav1dVideoDecoder"))).toBe(true);
      expect(() =>
        buildChromeLaunchArgs({
          display: ":99",
          locale: "ja-JP",
          timezone: "Asia/Tokyo",
          userDataDir,
          pulseSocketPath: "/tmp/pulse-socket",
          cdpPort: 9222,
          initialUrl: "file:///etc/passwd",
          viewport: { width: 1280, height: 720 },
        }),
      ).toThrow();

      expect(buildXvfbLaunchArgs(":99")).toEqual([
        ":99",
        "-screen",
        "0",
        "1920x1080x24",
        "-ac",
        "+extension",
        "GLX",
        "+extension",
        "RANDR",
        "+extension",
        "RENDER",
        "-noreset",
        "-nolisten",
        "tcp",
      ]);
      expect(buildPulseAudioLaunchArgs()).toEqual([
        "--daemonize=no",
        "--exit-idle-time=-1",
        "--disallow-exit",
        "--disable-shm",
        "-n",
        "-F",
        "/etc/pulse/tesroid.pa",
      ]);

      const chromeEnv = buildChromeProcessEnv(
        {
          PATH: "/usr/bin",
          GALLIUM_DRIVER: "d3d12",
          TUNNEL_TOKEN: "secret-token",
          LIBVA_DRIVER_NAME: "host-leftover",
        },
        "",
        "",
        ":99",
        "/tmp/pulse-socket",
      );
      expect(chromeEnv.GALLIUM_DRIVER).toBeUndefined();
      expect(chromeEnv.TUNNEL_TOKEN).toBeUndefined();
      // Chrome はソフトウェア描画固定で libva を用いず、ホスト側変数を伝播しない（仕様 06 §2.1）。
      expect(chromeEnv.LIBVA_DRIVER_NAME).toBeUndefined();
      expect(chromeEnv.PULSE_SERVER).toBe("unix:/tmp/pulse-socket");
      // 既定シンクへの暗黙依存を排除し、仮想シンクへ明示バインドする（仕様 06 AC-10）。
      expect(chromeEnv.PULSE_SINK).toBe(VIRTUAL_SINK_NAME);
      expect(chromeEnv.LANG).toBe("ja_JP.UTF-8");
      expect(chromeEnv.TZ).toBe("Asia/Tokyo");

      const clock = new FakeClock();
      const jsonStore = new FakeAtomicJsonStore();
      const settings = new SettingsService({
        store: jsonStore,
        filePath: path.join(userDataDir, "settings.json"),
      });
      await settings.load();

      const processRunner = new FakeProcessRunner();
      const processTree = new NodeProcessTreeController({ processRunner });
      const cdp = new FakeCdpClient();
      const inputRouter = new BrowserInputRouter({ clock, cdp });
      const service = new BrowserService({
        clock,
        settings,
        processRunner,
        processTree,
        cdp,
        inputRouter,
        config: {
          display: ":99",
          locale: "ja-JP",
          userDataDir,
          pulseSocketPath: "/tmp/pulse-socket",
          cdpPort: 9222,
          viewport: { width: 1280, height: 720 },
        },
      });

      await service.start();
      // 実行時検出: 既定 Fake では全候補が実行可能 → 先頭候補を選ぶ（仕様 06 §2.1）。
      expect(processRunner.spawnCalls.map((call) => call.command)).toEqual([
        "pulseaudio",
        "Xvfb",
        "openbox",
        CHROME_BINARY_CANDIDATES[0],
      ]);
      // 起動前自己修復（stale ソケット掃除と既存デーモン停止）が最先行で、その後に応答確認・シンク点検が続く。
      expect(processRunner.execCalls[0]).toMatchObject({ command: "pulseaudio", args: ["-k"] });
      expect(cdp.connectedPort).toBe(9222);

      await expect(fs.access(path.join(userDataDir, "SingletonLock"))).rejects.toThrow();
      await expect(fs.access(path.join(userDataDir, "SingletonSocket"))).rejects.toThrow();
      await expect(fs.access(path.join(userDataDir, "SingletonCookie"))).rejects.toThrow();

      const chromeProc = processRunner.spawnedProcesses[3];
      // 1 秒超生存後のクラッシュ（通常バックオフ経路）を再現する。
      clock.advanceByMs(5_000);
      chromeProc?.emitExit(1);
      clock.advanceByMs(1_999);
      expect(processRunner.spawnCalls).toHaveLength(4);

      clock.advanceByMs(1);
      await vi.waitFor(() => {
        expect(processRunner.spawnCalls).toHaveLength(5);
      });
      expect(processRunner.spawnCalls[4]?.command).toBe(CHROME_BINARY_CANDIDATES[0]);

      await service.stop();
    });
  });

  async function createCrashRestartHarness() {
    const userDataDir = await makeTempDir();
    const clock = new FakeClock();
    const settings = new SettingsService({
      store: new FakeAtomicJsonStore(),
      filePath: path.join(userDataDir, "settings.json"),
    });
    await settings.load();
    const processRunner = new FakeProcessRunner();
    const cdp = new FakeCdpClient();
    const dropped: { readonly kind: string; readonly reason: string }[] = [];
    const service = new BrowserService({
      clock,
      settings,
      processRunner,
      processTree: new NodeProcessTreeController({ processRunner }),
      cdp,
      inputRouter: new BrowserInputRouter({ clock, cdp }),
      onDroppedInput: (kind, reason) => {
        dropped.push({ kind, reason });
      },
      config: {
        display: ":99",
        locale: "ja-JP",
        userDataDir,
        pulseSocketPath: "/tmp/pulse-socket",
        cdpPort: 9222,
        viewport: { width: 1280, height: 720 },
      },
    });
    return { service, settings, processRunner, cdp, clock, dropped, userDataDir };
  }

  describe("Spec 06 AC-17 即死時即時再起動と通常クラッシュ時バックオフ", () => {
    it("起動 1 秒以内の終了は待機 0 ms で再試行し、1 秒超生存後の終了は 2,000 ms 後に再試行する", async () => {
      const h = await createCrashRestartHarness();
      await h.service.start();
      expect(h.processRunner.spawnCalls).toHaveLength(4);

      // 即死（生存 0 ms）: 待機 0 ms で即時再試行される。
      h.processRunner.spawnedProcesses[3]?.emitExit(1);
      h.clock.advanceByMs(1);
      await vi.waitFor(() => {
        expect(h.processRunner.spawnCalls).toHaveLength(5);
      });

      // 5 秒生存後のクラッシュ: 2,000 ms バックオフ後に再試行される。
      h.clock.advanceByMs(5_000);
      h.processRunner.spawnedProcesses[4]?.emitExit(1);
      h.clock.advanceByMs(1_999);
      expect(h.processRunner.spawnCalls).toHaveLength(5);
      h.clock.advanceByMs(1);
      await vi.waitFor(() => {
        expect(h.processRunner.spawnCalls).toHaveLength(6);
      });
      expect(h.processRunner.spawnCalls[5]?.command).toBe(CHROME_BINARY_CANDIDATES[0]);

      await h.service.stop();
    });
  });

  describe("Spec 06 AC-18 起動前残留 Chrome 掃討のスコープ限定", () => {
    it("spawn 前に本プロファイルスコープ限定の pkill -9 が実行され、他パターンへの掃討は発生しない", async () => {
      const h = await createCrashRestartHarness();
      await h.service.start();
      const pkills = h.processRunner.execCalls.filter((call) => call.command === "pkill");
      expect(pkills.length).toBeGreaterThanOrEqual(1);
      for (const pkill of pkills) {
        expect(pkill.args).toEqual(["-9", "-f", `--user-data-dir=${h.userDataDir}`]);
      }
      await h.service.stop();
    });
  });

  describe("Spec 06 AC-19 ナビゲーション失敗時の再起動予定と失敗応答", () => {
    it("navigate 失敗で入力破棄テレメトリと 2,000 ms バックオフ再起動予定が発生し、要求は失敗する", async () => {
      const h = await createCrashRestartHarness();
      await h.service.start();
      h.cdp.shouldFailNavigate = true;

      await expect(h.service.navigate("https://example.com")).rejects.toThrow();
      expect(h.dropped).toContainEqual({ kind: "navigate", reason: "cdp_navigate_failed" });

      const spawnedBefore = h.processRunner.spawnCalls.length;
      h.clock.advanceByMs(1_999);
      expect(h.processRunner.spawnCalls).toHaveLength(spawnedBefore);
      h.clock.advanceByMs(1);
      await vi.waitFor(() => {
        expect(h.processRunner.spawnCalls.length).toBeGreaterThan(spawnedBefore);
      });

      await h.service.stop();
    });
  });

  describe("仕様 06 AC-21 リサイズによる物理ウィンドウ寸法追従", () => {
    it("resizeViewport は原点 (0,0)・同一寸法で setWindowBounds のみを適用する", async () => {
      const h = await createCrashRestartHarness();
      await h.service.start();

      await h.service.resizeViewport({ width: 948, height: 880 });

      expect(h.cdp.windowBounds.at(-1)).toEqual({ left: 0, top: 0, width: 948, height: 880 });

      await h.service.stop();
    });
  });

  describe("仕様 06 AC-22 ブラウザ stdout/stderr の境界付きログ捕捉", () => {
    it("Chrome の stderr 出力は logs/chrome.log に追記され、上限を超えると切り詰められる", async () => {
      const h = await createCrashRestartHarness();
      await h.service.start();
      const chromeProc = h.processRunner.spawnedProcesses[3];
      expect(chromeProc).toBeDefined();
      const encoder = new TextEncoder();

      chromeProc?.emitStderr(encoder.encode("[error] GPU stall due to ReadTimeout\n"));
      const logPath = path.join(h.userDataDir, "..", "logs", "chrome.log");
      await vi.waitFor(async () => {
        const text = await fs.readFile(logPath, "utf8");
        expect(text).toContain("GPU stall due to ReadTimeout");
      });

      chromeProc?.emitStderr(encoder.encode("x".repeat(3_000_000)));
      await vi.waitFor(async () => {
        const stat = await fs.stat(logPath);
        expect(stat.size).toBeLessThanOrEqual(2_100_000);
      });

      await h.service.stop();
    });
  });

  describe("Spec 06 AC-09 ソフトウェア描画固定と VAAPI デコードフラグ・環境変数の非含有", () => {
    it("起動引数に --disable-gpu が常に含まれ、VAAPI デコード関連フラグと LIBVA_DRIVER_NAME を含まない", () => {
      const args = buildChromeLaunchArgs({
        display: ":99",
        locale: "ja-JP",
        timezone: "Asia/Tokyo",
        userDataDir: "/data/chrome-profile",
        pulseSocketPath: "/tmp/pulse-socket",
        cdpPort: 9222,
        initialUrl: "https://www.youtube.com",
        viewport: { width: 1280, height: 720 },
      });

      expect(args).toContain("--disable-gpu");
      for (const prohibited of [
        "--ignore-gpu-blocklist",
        "--disable-gpu-sandbox",
        "AcceleratedVideoDecodeLinuxGL",
        "VaapiIgnoreDriverChecks",
      ]) {
        expect(args.some((arg) => arg.includes(prohibited))).toBe(false);
      }
      expect(args.some((arg) => arg.startsWith("--render-node-override"))).toBe(false);
      expect(args.some((arg) => arg.startsWith("--enable-features="))).toBe(false);

      const chromeEnv = buildChromeProcessEnv(
        { PATH: "/usr/bin", LIBVA_DRIVER_NAME: "iHD" },
        "ja-JP",
        "Asia/Tokyo",
        ":99",
        "/tmp/pulse-socket",
      );
      expect(chromeEnv.LIBVA_DRIVER_NAME).toBeUndefined();
    });
  });
  describe("Spec 06 AC-12 ブラウザバイナリ実行時検出", () => {
    it("仕様 06 AC-12: selects the first executable browser binary from the four candidates at runtime", async () => {
      const userDataDir = await makeTempDir();
      const clock = new FakeClock();
      const settings = new SettingsService({
        store: new FakeAtomicJsonStore(),
        filePath: path.join(userDataDir, "settings.json"),
      });
      await settings.load();

      const processRunner = new FakeProcessRunner();
      // 先頭候補のみ実行不可（127）→ 第2候補を採用する実行時検出。
      processRunner.execHandler = async (command: string) => {
        if (command === CHROME_BINARY_CANDIDATES[0]) {
          return { exitCode: 127, stdout: "", stderr: "not found", timedOut: false };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      };
      const service = new BrowserService({
        clock,
        settings,
        processRunner,
        processTree: new NodeProcessTreeController({ processRunner }),
        cdp: new FakeCdpClient(),
        inputRouter: new BrowserInputRouter({ clock, cdp: new FakeCdpClient() }),
        config: {
          display: ":99",
          locale: "ja-JP",
          userDataDir,
          pulseSocketPath: "/tmp/pulse-socket",
          cdpPort: 9222,
          viewport: { width: 1280, height: 720 },
        },
      });

      await service.start();
      expect(processRunner.spawnCalls[3]?.command).toBe(CHROME_BINARY_CANDIDATES[1]);
      const probed = processRunner.execCalls
        .filter((call) => call.args[0] === "--version")
        .map((call) => call.command);
      expect(probed).toEqual([CHROME_BINARY_CANDIDATES[0], CHROME_BINARY_CANDIDATES[1]]);

      await service.stop();
    });
  });
  describe("Spec 06 AC-08 PulseAudio 起動前・起動後自己修復", () => {
    it("仕様 06 AC-08: cleans stale socket and daemon before start, and reloads the missing virtual sink with default/volume/mute enforcement after start", async () => {
      const userDataDir = await makeTempDir();
      const socketPath = path.join(userDataDir, "pulse-socket");
      await fs.writeFile(socketPath, "stale", "utf8");
      const clock = new FakeClock();
      const settings = new SettingsService({
        store: new FakeAtomicJsonStore(),
        filePath: path.join(userDataDir, "settings.json"),
      });
      await settings.load();

      // 既定 Fake: pactl info は成功するが list short sinks の出力は空（シンク欠落再現）。
      const processRunner = new FakeProcessRunner();
      const service = new BrowserService({
        clock,
        settings,
        processRunner,
        processTree: new NodeProcessTreeController({ processRunner }),
        cdp: new FakeCdpClient(),
        inputRouter: new BrowserInputRouter({ clock, cdp: new FakeCdpClient() }),
        config: {
          display: ":99",
          locale: "ja-JP",
          userDataDir,
          pulseSocketPath: socketPath,
          cdpPort: 9222,
          viewport: { width: 1280, height: 720 },
        },
      });

      await service.start();
      // 起動前自己修復: 既存デーモン停止が最先行し、stale ソケットは除去済み。
      expect(processRunner.execCalls[0]).toMatchObject({ command: "pulseaudio", args: ["-k"] });
      await expect(fs.access(socketPath)).rejects.toThrow();

      const pactlArgs = processRunner.execCalls
        .filter((call) => call.command === "pactl")
        .map((call) => call.args.join(" "));
      expect(pactlArgs).toContain("list short sinks");
      // 再ロードは `.pa` 焼き込み行と同一構成（buildNullSinkModuleArgs）で行う。
      expect(pactlArgs).toContain(buildNullSinkModuleArgs().join(" "));
      expect(pactlArgs).toContain(`set-default-sink ${VIRTUAL_SINK_NAME}`);
      expect(pactlArgs).toContain(`set-sink-volume ${VIRTUAL_SINK_NAME} 100%`);
      expect(pactlArgs).toContain(`set-sink-mute ${VIRTUAL_SINK_NAME} 0`);

      await service.stop();
    });

    it("仕様 06 AC-08: skips the sink reload when the virtual sink already exists", async () => {
      const userDataDir = await makeTempDir();
      const clock = new FakeClock();
      const settings = new SettingsService({
        store: new FakeAtomicJsonStore(),
        filePath: path.join(userDataDir, "settings.json"),
      });
      await settings.load();

      const processRunner = new FakeProcessRunner();
      processRunner.execHandler = async (_command: string, args: readonly string[]) => {
        if (args[0] === "list") {
          return {
            exitCode: 0,
            stdout: `0\t${VIRTUAL_SINK_NAME}\tmodule-null-sink\n`,
            stderr: "",
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      };
      const service = new BrowserService({
        clock,
        settings,
        processRunner,
        processTree: new NodeProcessTreeController({ processRunner }),
        cdp: new FakeCdpClient(),
        inputRouter: new BrowserInputRouter({ clock, cdp: new FakeCdpClient() }),
        config: {
          display: ":99",
          locale: "ja-JP",
          userDataDir,
          pulseSocketPath: "/tmp/pulse-socket",
          cdpPort: 9222,
          viewport: { width: 1280, height: 720 },
        },
      });

      await service.start();
      const pactlArgs = processRunner.execCalls
        .filter((call) => call.command === "pactl")
        .map((call) => call.args.join(" "));
      expect(pactlArgs).toContain("list short sinks");
      expect(pactlArgs).not.toContain(buildNullSinkModuleArgs().join(" "));

      await service.stop();
    });

    it("仕様 06 AC-08: fails to start only after one self-heal regeneration when PulseAudio never responds", async () => {
      const userDataDir = await makeTempDir();
      const clock = new FakeClock();
      const settings = new SettingsService({
        store: new FakeAtomicJsonStore(),
        filePath: path.join(userDataDir, "settings.json"),
      });
      await settings.load();

      const processRunner = new FakeProcessRunner();
      // pactl info は常に無応答（終了コード 1）。
      processRunner.execHandler = async (command: string) => {
        if (command === "pactl") {
          return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      };
      const service = new BrowserService({
        clock,
        settings,
        processRunner,
        processTree: new NodeProcessTreeController({ processRunner }),
        cdp: new FakeCdpClient(),
        inputRouter: new BrowserInputRouter({ clock, cdp: new FakeCdpClient() }),
        config: {
          display: ":99",
          locale: "ja-JP",
          userDataDir,
          pulseSocketPath: "/tmp/pulse-socket",
          cdpPort: 9222,
          viewport: { width: 1280, height: 720 },
        },
      });

      const startPromise = service.start();
      // 駆動ループ中に rejection が一時未処理にならないよう、先にハンドラを添えてから後で検証する。
      startPromise.catch(() => undefined);
      // 起動待ち上限（3,000 ms）× 2 回 + 掃除をフォールバック実時間進めで駆動する。
      for (let i = 0; i < 400; i += 1) {
        clock.advanceByMs(50);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      await expect(startPromise).rejects.toThrow(/PulseAudio/);

      const pulseSpawns = processRunner.spawnCalls.filter((call) => call.command === "pulseaudio");
      expect(pulseSpawns).toHaveLength(2);
      const daemonKills = processRunner.execCalls.filter(
        (call) => call.command === "pulseaudio" && call.args[0] === "-k",
      );
      expect(daemonKills).toHaveLength(2);
    });
  });
  describe("Spec 06 AC-14 CDP 遷移イベントによるページ即時同期", () => {
    it("仕様 06 AC-14: syncs URL and title immediately on navigation events without waiting for the 3s poll, and refetches the title 400ms after an in-document navigation", async () => {
      const userDataDir = await makeTempDir();
      const clock = new FakeClock();
      const settings = new SettingsService({
        store: new FakeAtomicJsonStore(),
        filePath: path.join(userDataDir, "settings.json"),
      });
      await settings.load();

      const processRunner = new FakeProcessRunner();
      const cdp = new FakeCdpClient();
      const collected: { url: string | null; title: string | null }[] = [];
      const service = new BrowserService({
        clock,
        settings,
        processRunner,
        processTree: new NodeProcessTreeController({ processRunner }),
        cdp,
        inputRouter: new BrowserInputRouter({ clock, cdp }),
        onPageInfoChanged: (info) => {
          collected.push(info);
        },
        config: {
          display: ":99",
          locale: "ja-JP",
          userDataDir,
          pulseSocketPath: "/tmp/pulse-socket",
          cdpPort: 9222,
          viewport: { width: 1280, height: 720 },
        },
      });

      await service.start();

      // frameNavigated: 3 秒監視タイマーを進めずとも即時に同期される。
      cdp.pageInfo = { url: "https://tver.jp/live/abc123", title: "TVer 見逃し配信" };
      cdp.emitPageEvent("frameNavigated");
      await vi.waitFor(() => {
        expect(collected.at(-1)).toEqual({
          url: "https://tver.jp/live/abc123",
          title: "TVer 見逃し配信",
        });
      });

      // navigatedWithinDocument: URL は即時、タイトルは 400 ms 後の再取得で更新される。
      cdp.pageInfo = { url: "https://www.youtube.com/watch?v=xyz", title: "before" };
      cdp.emitPageEvent("navigatedWithinDocument");
      await vi.waitFor(() => {
        expect(collected.at(-1)?.url).toBe("https://www.youtube.com/watch?v=xyz");
      });
      cdp.pageInfo = { url: "https://www.youtube.com/watch?v=xyz", title: "after" };
      clock.advanceByMs(400);
      await vi.waitFor(() => {
        expect(collected.at(-1)?.title).toBe("after");
      });

      await service.stop();
    });
  });
  describe("Spec 06 AC-07 フルスクリーン保護と SPA 解除", () => {
    it("仕様 06 AC-07: keeps the YouTube fullscreen button interactive, routes its tap into virtual fullscreen, and releases on SPA navigation", () => {
      const harness = createSyntheticDomHarness();
      vm.runInContext(buildVirtualFullscreenScript(), harness.context);

      // 初期保守: disabled / aria-disabled 除去と pointer-events 強制。
      expect(harness.ytpButton.removedAttributes).toEqual(
        expect.arrayContaining(["disabled", "aria-disabled"]),
      );
      expect(harness.ytpButton.stylePropertyCalls).toContainEqual([
        "pointer-events",
        "auto",
        "important",
      ]);
      // フルスクリーンボタンは薄く隠れても常時 opacity 1 へ復元される。
      expect(
        (harness.ytpButton as unknown as { style?: { opacity?: string } }).style?.opacity,
      ).toBe("1");
      // プレイヤー内部 toggleFullscreen は仮想フルスクリーンへ接続される（実機同様 定義済みでも上書き接続）。
      const ytPlayerWithToggle = harness.ytPlayer as { toggleFullscreen?: unknown };
      expect(typeof ytPlayerWithToggle.toggleFullscreen).toBe("function");
      harness.ytPlayer.toggleFullscreen?.();
      expect(harness.ytPlayer.toggleFullscreenCalls).toBe(0);
      expect(harness.playerElement.classList.has("tesroid-vfs-target")).toBe(true);
      // 解除（トグル）で抜ける。
      harness.ytPlayer.toggleFullscreen?.();
      expect(harness.playerElement.classList.has("tesroid-vfs-target")).toBe(false);

      // 2 秒周期で再度 disabled 化されても復元する。
      harness.ytpButton.removedAttributes = [];
      harness.advanceIntervals(2_000);
      expect(harness.ytpButton.removedAttributes).toEqual(
        expect.arrayContaining(["disabled", "aria-disabled"]),
      );

      // フルスクリーンボタンタップは capture 位相で遮断され、仮想フルスクリーンへ入る。
      let prevented = false;
      let stopped = 0;
      harness.triggerDocumentEvent("click", {
        target: harness.ytpButton,
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {
          stopped += 1;
        },
        stopImmediatePropagation: () => {
          stopped += 1;
        },
      });
      expect(prevented).toBe(true);
      expect(stopped).toBeGreaterThanOrEqual(2);
      expect(harness.playerElement.classList.has("tesroid-vfs-target")).toBe(true);

      // 動画領域以外の装飾（コメント欄・ガイド・cinematics・プレイヤー背景）の非表示化を含む。
      const styleEl = harness.docObj.head.children[0] as { textContent: string };
      for (const selector of [
        ".tesroid-vfs-active #comments",
        ".tesroid-vfs-active #guide-wrapper",
        ".tesroid-vfs-active #cinematics",
        ".tesroid-vfs-active .player-container-background",
      ]) {
        expect(styleEl.textContent).toContain(selector);
      }

      // SPA 遷移（yt-navigate-start）で仮想フルスクリーンを自動解除する。
      harness.triggerDocumentEvent("yt-navigate-start");
      expect(harness.playerElement.classList.has("tesroid-vfs-target")).toBe(false);
    });
  });
  describe("Spec 06 AC-20 レイアウト再フロー通知とイベント伝播", () => {
    it("仮想フルスクリーンの進入/解除とズーム再適用で window resize と W3C 準拠でバブリングする fullscreenchange が発火し webkitFullscreenElement も同期する", () => {
      const harness = createSyntheticDomHarness();
      vm.runInContext(buildVirtualFullscreenScript(), harness.context);
      vm.runInContext(buildDisplayScaleScript(150), harness.context);

      const resizeCount = (): number => harness.windowEvents.filter((t) => t === "resize").length;
      const fsChangeEvents = () =>
        harness.windowEventDetails.filter((e) => e.type === "fullscreenchange");
      const docWithWebkit = harness.docObj as {
        exitFullscreen?(): Promise<void>;
        webkitFullscreenElement?: unknown;
        webkitFullscreenEnabled?: boolean;
      };
      // ズームの初期適用でも resize は発火する。
      expect(resizeCount()).toBeGreaterThanOrEqual(1);
      expect(docWithWebkit.webkitFullscreenEnabled).toBe(true);

      const target = harness.playerElement as { requestFullscreen?(): Promise<void> };
      void target.requestFullscreen?.();
      expect(resizeCount()).toBeGreaterThanOrEqual(2);
      // 接続済みターゲット要素から発火し、element -> document -> window へバブリングすること。
      expect(harness.playerElement.dispatchedEvents).toEqual(["fullscreenchange"]);
      expect(harness.dispatchedEvents).toContain("fullscreenchange");
      expect(fsChangeEvents()).toEqual([
        { type: "fullscreenchange", bubbles: true, composed: true },
      ]);
      expect(docWithWebkit.webkitFullscreenElement).toBe(harness.playerElement);
      expect(harness.ytPlayer.fauxFullscreenCalls).toEqual([true]);

      void docWithWebkit.exitFullscreen?.();
      expect(resizeCount()).toBeGreaterThanOrEqual(3);
      expect(harness.playerElement.dispatchedEvents).toEqual([
        "fullscreenchange",
        "fullscreenchange",
      ]);
      expect(fsChangeEvents()).toHaveLength(2);
      expect(fsChangeEvents().at(-1)).toEqual({
        type: "fullscreenchange",
        bubbles: true,
        composed: true,
      });
      expect(docWithWebkit.webkitFullscreenElement).toBeNull();
      expect(harness.ytPlayer.fauxFullscreenCalls).toEqual([true, false]);

      // ターゲット要素が DOM から切り離されている場合は document へフォールバック発火し window へバブリングする。
      harness.playerElement.isConnected = false;
      void target.requestFullscreen?.();
      expect(harness.playerElement.dispatchedEvents).toHaveLength(2);
      expect(fsChangeEvents()).toHaveLength(3);
      expect(fsChangeEvents().at(-1)).toEqual({
        type: "fullscreenchange",
        bubbles: true,
        composed: true,
      });
      void docWithWebkit.exitFullscreen?.();
      expect(fsChangeEvents()).toHaveLength(4);
      expect(fsChangeEvents().at(-1)).toEqual({
        type: "fullscreenchange",
        bubbles: true,
        composed: true,
      });
    });
  });
  describe("Spec 06 AC-02 タッチ注入と切断時安全破棄", () => {
    it("AC-02: injects CDP native touch with 8px slop, 80ms/15px debounce (promoting >8px drag), 2,500ms cancel, residual reset, and safely drops inputs when CDP disconnected", async () => {
      const clock = new FakeClock();
      const cdp = new FakeCdpClient();
      const dropped: { kind: string; reason: string }[] = [];
      const router = new BrowserInputRouter({
        clock,
        cdp,
        onDroppedInput: (kind, reason) => {
          dropped.push({ kind, reason });
        },
      });

      // Disconnected CDP safely drops without throwing.
      await router.dispatchTouch(makeTouchFrame({ action: TOUCH_ACTION.DOWN }));
      await router.dispatchText("hello");
      await router.dispatchKey("Enter");
      expect(cdp.touchEvents).toEqual([]);
      expect(cdp.insertedTexts).toEqual([]);
      expect(cdp.dispatchedKeys).toEqual([]);
      expect(dropped).toEqual([
        { kind: "touch", reason: "cdp_disconnected" },
        { kind: "text", reason: "cdp_disconnected" },
        { kind: "key", reason: "cdp_disconnected" },
      ]);

      await cdp.connect(9222);

      // Invalid/non-positive screen dims are safely ignored.
      await router.dispatchTouch(makeTouchFrame({ screenWidth: 0, screenHeight: 720 }));
      await router.dispatchTouch(makeTouchFrame({ screenWidth: 1280, screenHeight: -10 }));
      expect(cdp.touchEvents).toEqual([]);

      // Tap + 8px slop suppression + tap up + 80ms/15px chatter debounce suppression.
      await router.dispatchTouch(makeTouchFrame({ action: TOUCH_ACTION.DOWN, x: 100, y: 100 }));
      await router.dispatchTouch(makeTouchFrame({ action: TOUCH_ACTION.MOVE, x: 105, y: 103 }));
      await router.dispatchTouch(makeTouchFrame({ action: TOUCH_ACTION.UP, x: 105, y: 103 }));
      expect(cdp.touchEvents.map((e) => e.type)).toEqual(["touchStart", "touchEnd"]);

      clock.advanceByMs(40);
      await router.dispatchTouch(makeTouchFrame({ action: TOUCH_ACTION.DOWN, x: 110, y: 105 }));
      expect(cdp.touchEvents).toHaveLength(2);
      await router.dispatchTouch(makeTouchFrame({ action: TOUCH_ACTION.UP, x: 110, y: 105 }));
      expect(cdp.touchEvents).toHaveLength(2);

      // Debounced touch promoted immediately to touchStart + touchMove when dragged > 8px.
      clock.advanceByMs(30);
      await router.dispatchTouch(makeTouchFrame({ action: TOUCH_ACTION.DOWN, x: 108, y: 108 }));
      expect(cdp.touchEvents).toHaveLength(2);
      await router.dispatchTouch(makeTouchFrame({ action: TOUCH_ACTION.MOVE, x: 130, y: 108 }));
      expect(cdp.touchEvents.slice(2).map((e) => e.type)).toEqual(["touchStart", "touchMove"]);

      // Multi-touch POINTER_DOWN / POINTER_UP.
      await router.dispatchTouch(
        makeTouchFrame({ action: TOUCH_ACTION.POINTER_DOWN, pointerId: 2n, x: 300, y: 300 }),
      );
      expect(cdp.touchEvents.at(-1)?.type).toBe("touchStart");
      expect(cdp.touchEvents.at(-1)?.touchPoints).toHaveLength(2);
      await router.dispatchTouch(
        makeTouchFrame({ action: TOUCH_ACTION.POINTER_UP, pointerId: 2n, x: 300, y: 300 }),
      );
      expect(cdp.touchEvents.at(-1)?.type).toBe("touchEnd");
      expect(cdp.touchEvents.at(-1)?.touchPoints).toHaveLength(1);

      // Residual touch auto-reset on new DOWN.
      await router.dispatchTouch(
        makeTouchFrame({ action: TOUCH_ACTION.DOWN, pointerId: 3n, x: 400, y: 400 }),
      );
      expect(cdp.touchEvents.slice(-2).map((e) => e.type)).toEqual(["touchCancel", "touchStart"]);

      // 2,500ms stuck touch auto-cancel.
      clock.advanceByMs(2_500);
      await Promise.resolve();
      expect(cdp.touchEvents.at(-1)).toEqual({ type: "touchCancel", touchPoints: [] });

      // Text and special keys resume after CDP connection.
      await router.dispatchText("Tesroid");
      await router.dispatchKey("Enter");
      expect(cdp.insertedTexts).toEqual(["Tesroid"]);
      expect(cdp.dispatchedKeys).toEqual(["Enter"]);

      // BrowserService navigation rejection & CDP-disconnect tolerance.
      const dir = await makeTempDir();
      const settings = new SettingsService({
        store: new FakeAtomicJsonStore(),
        filePath: path.join(dir, "settings.json"),
      });
      await settings.load();
      const processRunner = new FakeProcessRunner();
      const service = new BrowserService({
        clock,
        settings,
        processRunner,
        processTree: new NodeProcessTreeController({ processRunner }),
        cdp,
        inputRouter: router,
        config: {
          display: ":99",
          locale: "ja-JP",
          userDataDir: dir,
          pulseSocketPath: "/tmp/pulse-socket",
          cdpPort: 9222,
          viewport: { width: 1280, height: 720 },
        },
      });

      await expect(service.navigate("javascript:alert(1)")).rejects.toThrow();
      await expect(service.navigate("chrome://settings")).rejects.toThrow();
      await cdp.disconnect();
      await service.navigate("https://example.com");
      await service.goBack();
      await service.goForward();
      await service.reload();
      await service.toggleFullscreen();
      expect(cdp.navigatedUrls).toEqual([]);

      await cdp.connect(9222);
      await service.navigate("https://example.com");
      await service.goBack();
      expect(cdp.navigatedUrls).toEqual(["https://example.com"]);
      expect(cdp.backCount).toBe(1);
    });
  });
  describe("Spec 06 AC-13 単一スクリプト注入による常時 H.264 強制", () => {
    it("Spec 06 AC-13: 注入スクリプトは GPU 能力にかかわらず常に vp9/av1 を拒否し h264 のみ受理する（冪等）", async () => {
      const harness = createSyntheticDomHarness();
      // ネイティブが全コーデックを受理する環境を模した最小スタブ。
      harness.context.MediaSource = {
        isTypeSupported: (type: string) => /avc1|vp9|av01|opus/.test(String(type)),
      };
      (harness.context.navigator as Record<string, unknown>).mediaCapabilities = {
        decodingInfo: async () => ({ supported: true, smooth: true, powerEfficient: true }),
      };

      const script = buildCombinedPageInitScript({ displayScale: 100 });
      vm.runInContext(script, harness.context);
      // 再注入でも二重ラップにならず挙動が同一（冪等）であることを確認する。
      vm.runInContext(script, harness.context);

      const mediaSource = harness.context.MediaSource as { isTypeSupported(t: string): boolean };
      expect(mediaSource.isTypeSupported('video/mp4;codecs="vp09.00.10.08"')).toBe(false);
      expect(mediaSource.isTypeSupported('video/webm;codecs="vp9"')).toBe(false);
      expect(mediaSource.isTypeSupported('video/mp4;codecs="av01.0.08M.08"')).toBe(false);
      expect(mediaSource.isTypeSupported('video/mp4;codecs="avc1.640028"')).toBe(true);

      const caps = (
        harness.context.navigator as {
          mediaCapabilities: {
            decodingInfo(config: unknown): Promise<{ supported: boolean }>;
          };
        }
      ).mediaCapabilities;
      expect(
        (await caps.decodingInfo({ video: { contentType: 'video/webm;codecs="vp9"' } })).supported,
      ).toBe(false);
      expect(
        (await caps.decodingInfo({ video: { contentType: 'video/mp4;codecs="avc1.640028"' } }))
          .supported,
      ).toBe(true);
    });
  });
  describe("Spec 06 AC-03 WebAuthn・パスワードバブル抑止", () => {
    it("AC-03: single init script suppresses WebAuthn (NotAllowedError on publicKey, passthrough otherwise, idempotent) and sanitizes Chrome Preferences", async () => {
      const harness = createSyntheticDomHarness();
      const script = buildCombinedPageInitScript({ displayScale: 100 });
      vm.runInContext(script, harness.context);
      // Re-inject to guarantee idempotency without infinite recursion.
      vm.runInContext(script, harness.context);

      const pkc = harness.context.PublicKeyCredential as {
        isUserVerifyingPlatformAuthenticatorAvailable(): Promise<boolean>;
        isConditionalMediationAvailable(): Promise<boolean>;
      };
      expect(await pkc.isUserVerifyingPlatformAuthenticatorAvailable()).toBe(false);
      expect(await pkc.isConditionalMediationAvailable()).toBe(false);

      const creds = (
        harness.context.navigator as {
          credentials: {
            get(opts: unknown): Promise<unknown>;
            create(opts: unknown): Promise<unknown>;
          };
        }
      ).credentials;

      await expect(
        creds.get({ publicKey: { challenge: new Uint8Array([1]) } }),
      ).rejects.toMatchObject({
        name: "NotAllowedError",
      });
      await expect(
        creds.create({ publicKey: { challenge: new Uint8Array([2]) } }),
      ).rejects.toMatchObject({
        name: "NotAllowedError",
      });

      const passthroughGet = await creds.get({ password: true });
      expect(passthroughGet).toEqual({ id: "password-cred" });
      expect(harness.passthroughCalls).toEqual([["get", { password: true }]]);

      const repaired = sanitizeChromePreferences(
        JSON.stringify({
          profile: {
            name: "Person 1",
            exit_type: "Crashed",
            exited_cleanly: false,
          },
          custom_key: "preserved",
        }),
        "ja-JP,ja,en-US,en",
      );
      const parsed = JSON.parse(repaired.rawJson) as Record<string, unknown>;
      expect(parsed.custom_key).toBe("preserved");
      // Accept-Language 順序リストは Preferences 側にも同一順序で明示する（仕様 06 §2.1）。
      expect(parsed.intl).toEqual({
        accept_languages: "ja-JP,ja,en-US,en",
        selected_languages: "ja-JP,ja,en-US,en",
      });
      expect(parsed.credentials_enable_service).toBe(false);
      expect(parsed.credentials_enable_autosignin).toBe(false);
      expect(parsed.autofill).toEqual({
        enabled: false,
        profile_enabled: false,
        credit_card_enabled: false,
      });
      expect(parsed.translate).toEqual({ enabled: false });
      expect(parsed.profile).toEqual({
        name: "Person 1",
        exit_type: "Normal",
        exited_cleanly: true,
        password_manager_enabled: false,
        password_manager_leak_detection: false,
      });
    });
  });
  describe("Spec 06 AC-04 ズーム既定・Web フルスクリーン・初期音量 1 回適用", () => {
    it("AC-04: clamps displayScale [50, 250]% (default 100%), enforces virtual Web fullscreen, sets max volume once at start without ongoing intervention, and pauses 3s URL monitoring during freeze", async () => {
      // 1) Virtual fullscreen, zoom clamping, screen dims, YouTube cookies, one-shot initial volume.
      const ytHarness = createSyntheticDomHarness({ hostname: "www.youtube.com" });
      vm.runInContext(buildCombinedPageInitScript({ displayScale: 400 }), ytHarness.context);
      expect(ytHarness.docObj.documentElement.style.zoom).toBe("2.5");
      expect(ytHarness.windowObj.screen.width).toBe(1184);
      expect(ytHarness.windowObj.screen.height).toBe(848);
      expect(ytHarness.docObj.cookie).toContain("wide=1");
      expect(ytHarness.docObj.cookie).toContain("PREF=f6=400");

      // Default fallback on invalid scale.
      vm.runInContext(buildDisplayScaleScript(Number.NaN), ytHarness.context);
      expect(ytHarness.docObj.documentElement.style.zoom).toBe("1");
      vm.runInContext(buildDisplayScaleScript(150), ytHarness.context);
      expect(ytHarness.docObj.documentElement.style.zoom).toBe("1.5");

      // Enter virtual fullscreen -> zoom locked to 100% ("1"), exit restores 150%.
      await ytHarness.playerElement.requestFullscreen?.();
      expect(ytHarness.docObj.fullscreenElement).toBe(ytHarness.playerElement);
      expect(ytHarness.docObj.documentElement.style.zoom).toBe("1");
      expect(ytHarness.dispatchedEvents).toContain("fullscreenchange");

      await ytHarness.docObj.exitFullscreen?.();
      expect(ytHarness.docObj.fullscreenElement).toBeNull();
      expect(ytHarness.docObj.documentElement.style.zoom).toBe("1.5");

      // セッション開始時に 1 回だけ音量最大化を適用し、以降は監視・再介入しない。
      expect(ytHarness.videoElement.muted).toBe(false);
      expect(ytHarness.videoElement.volume).toBe(1);
      expect(ytHarness.videoElement.removedAttributes).toEqual(["muted"]);
      expect(ytHarness.ytPlayer.unMuteCalls).toBe(1);
      expect(ytHarness.ytPlayer.lastVolume).toBe(100);

      ytHarness.videoElement.muted = true;
      ytHarness.videoElement.volume = 0.1;
      ytHarness.triggerDocumentEvent("volumechange");
      ytHarness.triggerDocumentEvent("play");
      ytHarness.advanceIntervals(6_000);
      // 同一ドキュメントへ初期化スクリプトが再評価されても音量には再介入しない。
      vm.runInContext(buildCombinedPageInitScript({ displayScale: 150 }), ytHarness.context);
      expect(ytHarness.videoElement.muted).toBe(true);
      expect(ytHarness.videoElement.volume).toBe(0.1);
      expect(ytHarness.videoElement.removedAttributes).toEqual(["muted"]);
      expect(ytHarness.ytPlayer.unMuteCalls).toBe(1);

      // document_start (readyState === "loading") 注入時は DOMContentLoaded で 1 回だけ適用し、以降は再介入しない。
      const loadingHarness = createSyntheticDomHarness({
        hostname: "www.youtube.com",
        readyState: "loading",
      });
      vm.runInContext(buildCombinedPageInitScript({ displayScale: 100 }), loadingHarness.context);
      expect(loadingHarness.videoElement.muted).toBe(true);
      expect(loadingHarness.videoElement.volume).toBe(0.25);
      expect(loadingHarness.videoElement.removedAttributes).toEqual([]);
      expect(loadingHarness.ytPlayer.unMuteCalls).toBe(0);
      expect(loadingHarness.ytPlayer.lastVolume).toBeNull();

      loadingHarness.triggerDocumentEvent("DOMContentLoaded");
      expect(loadingHarness.videoElement.muted).toBe(false);
      expect(loadingHarness.videoElement.volume).toBe(1);
      expect(loadingHarness.videoElement.removedAttributes).toEqual(["muted"]);
      expect(loadingHarness.ytPlayer.unMuteCalls).toBe(1);
      expect(loadingHarness.ytPlayer.lastVolume).toBe(100);

      loadingHarness.videoElement.muted = true;
      loadingHarness.videoElement.volume = 0.2;
      loadingHarness.triggerDocumentEvent("DOMContentLoaded");
      loadingHarness.triggerDocumentEvent("volumechange");
      loadingHarness.triggerDocumentEvent("play");
      loadingHarness.advanceIntervals(6_000);
      expect(loadingHarness.videoElement.muted).toBe(true);
      expect(loadingHarness.videoElement.volume).toBe(0.2);
      expect(loadingHarness.videoElement.removedAttributes).toEqual(["muted"]);
      expect(loadingHarness.ytPlayer.unMuteCalls).toBe(1);

      // イベントストーム回帰: unMute/setVolume が volumechange を再発火しても一切再突入しない。
      const stormHarness = createSyntheticDomHarness({
        hostname: "www.youtube.com",
        includeVideo: true,
        ytSelfRefires: true,
      });
      vm.runInContext(buildCombinedPageInitScript({ displayScale: 100 }), stormHarness.context);
      stormHarness.videoElement.muted = true;
      stormHarness.triggerDocumentEvent("volumechange");
      expect(stormHarness.ytPlayer.unMuteCalls).toBe(1);
      expect(stormHarness.ytPlayer.lastVolume).toBe(100);
      expect(stormHarness.videoElement.muted).toBe(true);

      // No-op when page has no video element.
      const emptyHarness = createSyntheticDomHarness({
        hostname: "example.com",
        includeVideo: false,
      });
      vm.runInContext(buildCombinedPageInitScript({ displayScale: 100 }), emptyHarness.context);
      const toggleFn = emptyHarness.context.__tesroidToggleFullscreen as () => boolean;
      expect(toggleFn()).toBe(false);

      // 2) URL monitoring (3s interval, filters non-HTTP/HTTPS, stops when paused).
      const dir = await makeTempDir();
      const clock = new FakeClock();
      const settings = new SettingsService({
        store: new FakeAtomicJsonStore(),
        filePath: path.join(dir, "settings.json"),
      });
      await settings.load();
      const processRunner = new FakeProcessRunner();
      const cdp = new FakeCdpClient();
      const pageUpdates: { url: string | null; title: string | null }[] = [];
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
          userDataDir: dir,
          pulseSocketPath: "/tmp/pulse-socket",
          cdpPort: 9222,
          viewport: { width: 1280, height: 720 },
        },
        onPageInfoChanged: (info) => {
          pageUpdates.push(info);
        },
      });

      await service.start();
      expect(service.getCurrentPageInfo()).toEqual({
        url: "https://www.youtube.com",
        title: "YouTube",
      });

      cdp.pageInfo = { url: "chrome://newtab", title: "Unsafe" };
      clock.advanceByMs(3_000);
      await Promise.resolve();
      expect(service.getCurrentPageInfo().url).toBe("https://www.youtube.com");

      const callsBeforePause = cdp.getPageInfoCalls;
      service.setMonitoringPaused(true);
      clock.advanceByMs(9_000);
      await Promise.resolve();
      expect(cdp.getPageInfoCalls).toBe(callsBeforePause);

      await service.setDisplayScale(10);
      expect(cdp.initScripts.at(-1)).toContain("__tesroidDisplayScale = 50");
      await service.stop();
    });
  });
  describe("Spec 06 AC-05 プロセスツリー凍結/復帰順序", () => {
    it("AC-05: freezes process tree bottom-up (SIGSTOP), resumes top-down (SIGCONT), guards PPID cycles, and integrates with PowerService", async () => {
      // 1) Process listing parser (including 15-char Linux comm truncation) and cycle guard.
      const parsed = parseProcessListOutput(
        "  100     1 chrome\n  101   100 chrome_zygote_1\n  102   101 renderer_proc_1\n",
      );
      expect(parsed).toEqual([
        { pid: 100, ppid: 1, command: "chrome" },
        { pid: 101, ppid: 100, command: "chrome_zygote_1" },
        { pid: 102, ppid: 101, command: "renderer_proc_1" },
      ]);

      const runner = new FakeProcessRunner();
      runner.processList = [
        { pid: 100, ppid: 102, command: "chrome" },
        { pid: 101, ppid: 100, command: "zygote" },
        { pid: 102, ppid: 101, command: "renderer" },
        { pid: 103, ppid: 101, command: "gpu" },
      ];
      runner.deadPids.add(103);

      const tree = new NodeProcessTreeController({ processRunner: runner });
      expect(await tree.collectDescendants(100)).toEqual([101, 102, 103]);

      await tree.freezeTree(100);
      expect(runner.signalCalls.slice(0, 4)).toEqual([
        { pid: 103, signal: "SIGSTOP" },
        { pid: 102, signal: "SIGSTOP" },
        { pid: 101, signal: "SIGSTOP" },
        { pid: 100, signal: "SIGSTOP" },
      ]);

      runner.signalCalls.length = 0;
      await tree.resumeTree(100);
      expect(runner.signalCalls).toEqual([
        { pid: 100, signal: "SIGCONT" },
        { pid: 101, signal: "SIGCONT" },
        { pid: 102, signal: "SIGCONT" },
        { pid: 103, signal: "SIGCONT" },
      ]);

      // 2) Boundary integration: PowerService <-> BrowserService <-> NodeProcessTreeController.
      const dir = await makeTempDir();
      const clock = new FakeClock();
      const settings = new SettingsService({
        store: new FakeAtomicJsonStore(),
        filePath: path.join(dir, "settings.json"),
      });
      await settings.load();

      const intRunner = new FakeProcessRunner();
      const intTree = new NodeProcessTreeController({ processRunner: intRunner });
      const intCdp = new FakeCdpClient();
      const intRouter = new BrowserInputRouter({ clock, cdp: intCdp });
      const browser = new BrowserService({
        clock,
        settings,
        processRunner: intRunner,
        processTree: intTree,
        cdp: intCdp,
        inputRouter: intRouter,
        config: {
          display: ":99",
          locale: "ja-JP",
          userDataDir: dir,
          pulseSocketPath: "/tmp/pulse-socket",
          cdpPort: 9222,
          viewport: { width: 1280, height: 720 },
        },
      });

      let epoch = STREAM_EPOCH_INITIAL;
      const encoderPort: PowerEncoderPort = {
        ensureDualRunning: async () => {},
        stopAll: async () => {},
        advanceEpochAndResetClock: () => {
          epoch += 1;
          return epoch;
        },
        pauseWithTimelineComp: async () => {},
        clearTimelineComp: () => {},
        getCurrentEpoch: () => epoch,
      };
      const streamingPort: PowerStreamingPort = {
        clearBufferAndQueues: () => {},
        broadcastPowerState: () => {},
        onPowerActive: () => {},
        onPowerSleep: () => {},
        onPowerHoldEntered: () => {},
        onPowerHoldExited: () => {},
      };
      const sessionPort: PowerSessionPort = {
        hasActivePrimaryOrActing: () => true,
        demoteAllStreamingToStandby: () => {},
        promoteStandbyToStreaming: () => {},
        clearPrimaryFeedback: () => {},
        clearSessionContinuationToken: () => {},
      };

      let powerRef: PowerService | undefined;
      const timers = new PowerTimers({
        clock,
        onAutoSleepExpired: () => {
          void powerRef?.handleAutoSleepExpired();
        },
        onHoldExpired: () => {
          void powerRef?.handleHoldExpired();
        },
      });
      const power = new PowerService({
        clock,
        settings,
        browser,
        encoder: encoderPort,
        streaming: streamingPort,
        session: sessionPort,
        timers,
        holdExpireMinutes: 10,
        logger: new NoopStructuredLogger(),
      });
      powerRef = power;

      const active = await power.ensureActive();
      expect(active.state).toBe("ACTIVE");
      const chromePid = intRunner.spawnedProcesses[3]?.pid ?? 0;
      expect(chromePid).toBeGreaterThan(0);

      intRunner.processList = [
        { pid: chromePid, ppid: 1, command: "chrome" },
        { pid: chromePid + 1, ppid: chromePid, command: "chrome-zygote" },
        { pid: chromePid + 2, ppid: chromePid + 1, command: "chrome-renderer" },
      ];

      await power.enterBufferHold();
      expect(intRunner.signalCalls).toEqual([
        { pid: chromePid + 2, signal: "SIGSTOP" },
        { pid: chromePid + 1, signal: "SIGSTOP" },
        { pid: chromePid, signal: "SIGSTOP" },
      ]);

      const callsWhileFrozen = intCdp.getPageInfoCalls;
      clock.advanceByMs(6_000);
      await Promise.resolve();
      expect(intCdp.getPageInfoCalls).toBe(callsWhileFrozen);

      intRunner.signalCalls.length = 0;
      await power.exitBufferHold("DRAINED");
      expect(intRunner.signalCalls).toEqual([
        { pid: chromePid, signal: "SIGCONT" },
        { pid: chromePid + 1, signal: "SIGCONT" },
        { pid: chromePid + 2, signal: "SIGCONT" },
      ]);

      clock.advanceByMs(3_000);
      await Promise.resolve();
      expect(intCdp.getPageInfoCalls).toBeGreaterThan(callsWhileFrozen);

      await power.sleep();
      expect(power.getStatus().state).toBe("SLEEP_PAUSED");

      const restarted = await power.restartBrowser();
      expect(restarted.state).toBe("ACTIVE");
      expect(intRunner.terminatedProcesses.length).toBeGreaterThanOrEqual(1);

      await browser.stop();
      power.dispose();
    });
  });

  describe("Spec 06 AC-23 起動時およびナビゲーション時の User-Agent 適用", () => {
    it("Chrome 起動引数へ --user-agent= を付与せず、初期接続時の非 default UA 適用と標準復帰を CDP で行う", async () => {
      const h = await createCrashRestartHarness();
      await h.settings.updateSettings(
        { userAgent: { globalPresetId: "windows" } },
        { backend: "vaapi" },
      );
      await h.service.start();

      const chromeSpawn = h.processRunner.spawnCalls[3];
      expect(chromeSpawn?.args.some((arg) => arg.startsWith("--user-agent="))).toBe(false);
      expect(h.cdp.userAgentOverrides.at(-1)?.platform).toBe("Win32");
      expect(h.cdp.reloadCount).toBe(1);

      await h.settings.updateSettings(
        { userAgent: { globalPresetId: "default" } },
        { backend: "vaapi" },
      );
      await h.service.applyUserAgentSettings();
      expect(h.cdp.userAgentOverrides.at(-1)?.userAgent).toBe("");

      const tverFav = h.settings.getCurrent().favorites.find((f) => f.id === "tver");
      const ytFav = h.settings.getCurrent().favorites.find((f) => f.id === "youtube");
      expect(tverFav).toBeDefined();
      expect(ytFav).toBeDefined();

      await h.service.navigate(tverFav?.url ?? "");
      expect(h.cdp.userAgentOverrides.at(-1)?.userAgent.length).toBeGreaterThan(0);

      await h.service.navigate(ytFav?.url ?? "");
      expect(h.cdp.userAgentOverrides.at(-1)?.userAgent).toBe("");

      await h.service.stop();
    });
  });

  describe("Spec 06 AC-24 UA 設定ライブ反映とクロスドメイン遷移同期", () => {
    it("UA 設定変更のライブ適用でページを再読み込みし、連続 frameNavigated でも直列化して 1 回のみリロードする", async () => {
      const h = await createCrashRestartHarness();
      await h.service.start();

      const tverFav = h.settings.getCurrent().favorites.find((f) => f.id === "tver");
      expect(tverFav).toBeDefined();

      const reloadsBefore = h.cdp.reloadCount;
      await h.settings.updateSettings(
        {
          userAgent: {
            globalPresetId: "custom-a",
            customPresets: [{ id: "custom-a", name: "Custom A", userAgent: "AgentA/1.0" }],
          },
        },
        { backend: "vaapi" },
      );
      await h.service.applyUserAgentSettings();
      expect(h.cdp.userAgentOverrides.at(-1)?.userAgent).toBe("AgentA/1.0");
      expect(h.cdp.reloadCount).toBe(reloadsBefore + 1);

      // 連続発火する frameNavigated でも直列キューにより二重リロードが発生しないことを検証する。
      const reloadsBeforeCross = h.cdp.reloadCount;
      const overridesBeforeCross = h.cdp.userAgentOverrides.length;
      h.cdp.pageInfo = { url: tverFav?.url ?? "", title: "TVer" };
      h.cdp.emitPageEvent("frameNavigated");
      h.cdp.emitPageEvent("frameNavigated");
      await vi.waitFor(() => {
        expect(h.cdp.reloadCount).toBe(reloadsBeforeCross + 1);
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(h.cdp.reloadCount).toBe(reloadsBeforeCross + 1);
      expect(h.cdp.userAgentOverrides.length).toBe(overridesBeforeCross + 1);
      expect(h.cdp.userAgentOverrides.at(-1)?.userAgent).not.toBe("AgentA/1.0");

      await h.service.stop();
    });
  });
});
