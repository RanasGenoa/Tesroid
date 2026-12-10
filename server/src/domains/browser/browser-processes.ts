import * as fs from "node:fs/promises";
import path from "node:path";
import { clampDisplayScale, resolveEffectiveUserAgent, resolveHomeUrl } from "@tesroid/shared";
import type { ManagedProcess } from "../../infra/index.js";
import type { BrowserRuntimeKernel } from "./browser-kernel.js";
import {
  buildChromeLaunchArgs,
  buildChromeProcessEnv,
  buildNullSinkModuleArgs,
  buildPulseAudioLaunchArgs,
  buildXvfbLaunchArgs,
  CHROME_BINARY_CANDIDATES,
  deriveAcceptLanguages,
  sanitizeChromePreferences,
  VIRTUAL_SINK_NAME,
} from "./launch-args.js";

const PULSE_READY_TIMEOUT_MS = 3_000;
const PULSE_READY_POLL_MS = 100;
const XVFB_READY_TIMEOUT_MS = 3_000;
const XVFB_READY_POLL_MS = 50;
const CHROME_BINARY_PROBE_TIMEOUT_MS = 2_000;
const PROCESS_TERMINATE_GRACE_MS = 1_500;
const CHROME_LOG_MAX_BYTES = 2_000_000;

function resolveX11DisplayPaths(display: string): { lockFile: string; socketFile: string } | null {
  const match = display.trim().match(/^:(\d+)/);
  if (match === null) {
    return null;
  }
  const num = match[1];
  return {
    lockFile: `/tmp/.X${num}-lock`,
    socketFile: `/tmp/.X11-unix/X${num}`,
  };
}

async function cleanupStaleX11(display: string): Promise<{ socketFile: string } | null> {
  const paths = resolveX11DisplayPaths(display);
  if (paths === null) {
    return null;
  }
  try {
    await fs.mkdir("/tmp/.X11-unix", { recursive: true, mode: 0o1777 });
  } catch {
    // テスト環境等で /tmp/.X11-unix 作成が不要・権限外でも続行する。
  }
  for (const target of [paths.lockFile, paths.socketFile]) {
    try {
      await fs.rm(target, { force: true });
    } catch {
      // 存在しない・権限制約時はそのまま続行する。
    }
  }
  return { socketFile: paths.socketFile };
}

async function waitForXvfbReady(k: BrowserRuntimeKernel, socketFile: string): Promise<void> {
  const deadlineMs = k.deps.clock.monotonicMs() + XVFB_READY_TIMEOUT_MS;
  while (true) {
    const result = await k.deps.processRunner.exec("test", ["-S", socketFile], {
      timeoutMs: 1_000,
    });
    if (result.exitCode === 0) {
      return;
    }
    if (k.isStopping() || k.deps.clock.monotonicMs() >= deadlineMs) {
      throw new Error(
        `Xvfb socket ${socketFile} failed to become ready within ${XVFB_READY_TIMEOUT_MS}ms`,
      );
    }
    await k.waitClockMs(XVFB_READY_POLL_MS);
  }
}

function getPulseServerAddress(k: BrowserRuntimeKernel): string {
  return k.deps.config.pulseSocketPath.startsWith("unix:")
    ? k.deps.config.pulseSocketPath
    : `unix:${k.deps.config.pulseSocketPath}`;
}

async function waitForPulseAudioReady(k: BrowserRuntimeKernel): Promise<void> {
  const deadlineMs = k.deps.clock.monotonicMs() + PULSE_READY_TIMEOUT_MS;
  const pulseEnv = {
    ...process.env,
    PULSE_SERVER: getPulseServerAddress(k),
  };

  while (true) {
    const result = await k.deps.processRunner.exec("pactl", ["info"], {
      env: pulseEnv,
      timeoutMs: 1_000,
    });
    if (result.exitCode === 0) {
      return;
    }
    if (k.isStopping() || k.deps.clock.monotonicMs() >= deadlineMs) {
      throw new Error(`PulseAudio failed to become ready within ${PULSE_READY_TIMEOUT_MS}ms`);
    }
    await k.waitClockMs(PULSE_READY_POLL_MS);
  }
}

// 仕様 06 AC-08: 起動前自己修復 — stale ソケット除去と既存デーモンの停止で、コンテナ再起動残存状態を継承しない。
async function cleanupPulseAudio(k: BrowserRuntimeKernel): Promise<void> {
  const socketPath = k.deps.config.pulseSocketPath.replace(/^unix:/, "");
  try {
    await fs.rm(socketPath, { force: true });
  } catch {
    // ソケット不在の正常系はそのまま続行する。
  }
  try {
    await k.deps.processRunner.exec("pulseaudio", ["-k"], { timeoutMs: 1_000 });
  } catch {
    // デーモン不在（初回起動）は正常系。
  }
}

// fail-fast は自己修復の後に適用する（仕様 06 §2.1）: 掃除→再生成を 1 度試みた後も無応答の場合のみ失敗とする。
async function waitForPulseAudioReadyWithSelfHeal(k: BrowserRuntimeKernel): Promise<void> {
  try {
    await waitForPulseAudioReady(k);
  } catch {
    await cleanupPulseAudio(k);
    await k.terminateProcess(k.pulseProc());
    const pulseProc = k.deps.processRunner.spawn({
      command: "pulseaudio",
      args: buildPulseAudioLaunchArgs(),
    });
    k.setPulseProc(pulseProc);
    await waitForPulseAudioReady(k);
  }
}

// 仕様 06 AC-08: 起動後自己修復 — 仮想シンク欠落時に `.pa` と同一構成で再ロードし、既定・音量・ミュートを強制する。
async function ensureVirtualSink(k: BrowserRuntimeKernel): Promise<void> {
  const pulseEnv = {
    ...process.env,
    PULSE_SERVER: getPulseServerAddress(k),
  };
  const listed = await k.deps.processRunner.exec("pactl", ["list", "short", "sinks"], {
    env: pulseEnv,
    timeoutMs: 1_000,
  });
  if (listed.exitCode === 0 && listed.stdout.includes(VIRTUAL_SINK_NAME)) {
    return;
  }
  await k.deps.processRunner.exec("pactl", [...buildNullSinkModuleArgs()], {
    env: pulseEnv,
    timeoutMs: 2_000,
  });
  const enforcement: readonly (readonly string[])[] = [
    ["set-default-sink", VIRTUAL_SINK_NAME],
    ["set-sink-volume", VIRTUAL_SINK_NAME, "100%"],
    ["set-sink-mute", VIRTUAL_SINK_NAME, "0"],
  ];
  for (const args of enforcement) {
    await k.deps.processRunner.exec("pactl", [...args], { env: pulseEnv, timeoutMs: 1_000 });
  }
}

// 仕様 06 §2.1: 4 候補から実行可能な最初のものを選択し、同一インスタンスでは結果を保持する。
async function resolveChromeBinary(k: BrowserRuntimeKernel): Promise<string> {
  const cachedBinary = k.chromeBinary();
  if (cachedBinary !== null) {
    return cachedBinary;
  }
  for (const candidate of CHROME_BINARY_CANDIDATES) {
    let exitCode = 1;
    try {
      const probe = await k.deps.processRunner.exec(candidate, ["--version"], {
        timeoutMs: CHROME_BINARY_PROBE_TIMEOUT_MS,
      });
      exitCode = probe.exitCode ?? 1;
    } catch {
      exitCode = 1;
    }
    if (exitCode === 0) {
      k.setChromeBinary(candidate);
      return candidate;
    }
  }
  const fallback = CHROME_BINARY_CANDIDATES[0];
  k.setChromeBinary(fallback);
  return fallback;
}

async function prepareUserDataDir(k: BrowserRuntimeKernel): Promise<void> {
  const { userDataDir } = k.deps.config;
  await fs.mkdir(userDataDir, { recursive: true });

  // ワイルドカード全除去: クラッシュ残存 Singleton* はファイル名列挙に依存せずすべて退避させる。
  let entries: string[];
  try {
    entries = await fs.readdir(userDataDir);
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (entry.startsWith("Singleton")) {
      await fs.rm(path.join(userDataDir, entry), { recursive: true, force: true });
    }
  }

  // クラッシュ状態はトップレベルとプロファイル配下の両 Preferences について修復する。
  const acceptLanguages = deriveAcceptLanguages(k.deps.config.locale);
  for (const prefsPath of [
    path.join(userDataDir, "Preferences"),
    path.join(userDataDir, "Default", "Preferences"),
  ]) {
    let existingPrefs: string | null = null;
    try {
      existingPrefs = await fs.readFile(prefsPath, "utf8");
    } catch {
      existingPrefs = null;
    }
    const sanitized = sanitizeChromePreferences(existingPrefs, acceptLanguages);
    await fs.mkdir(path.dirname(prefsPath), { recursive: true });
    await fs.writeFile(prefsPath, sanitized.rawJson, "utf8");
  }
}

export async function launchChromeProcess(k: BrowserRuntimeKernel): Promise<void> {
  await prepareUserDataDir(k);

  // 仕様 06 §2.1: 孤児 Chrome（追跡ハンドル無し）のロック・GPU リークを自プロファイルスコープで掃討する。
  await k.deps.processRunner.exec(
    "pkill",
    ["-9", "-f", `--user-data-dir=${k.deps.config.userDataDir}`],
    { timeoutMs: 1_000 },
  );

  const currentSettings = k.deps.settings.getCurrent();
  const initialUrl = resolveHomeUrl(currentSettings.favorites);
  const initialUa = resolveEffectiveUserAgent(initialUrl, currentSettings);
  const timezone = currentSettings.timezone;
  k.setDisplayScaleValue(clampDisplayScale(currentSettings.stream.displayScale));

  const args = buildChromeLaunchArgs({
    ...k.deps.config,
    initialUrl,
    initialUserAgent: initialUa.isDefault ? undefined : initialUa.userAgent,
    timezone,
    viewport: k.viewport(),
  });
  const env = buildChromeProcessEnv(
    process.env,
    k.deps.config.locale,
    timezone,
    k.deps.config.display,
    k.deps.config.pulseSocketPath,
  );

  // データディレクトリ（userDataDir の親）配下 logs/chrome.log へ stdout/stderr を退避する（仕様 06 AC-22）。
  const logDir = path.join(path.dirname(k.deps.config.userDataDir), "logs");
  await fs.mkdir(logDir, { recursive: true });
  const proc = k.deps.processRunner.spawn({
    command: await resolveChromeBinary(k),
    args,
    env,
    logFilePath: path.join(logDir, "chrome.log"),
    logMaxBytes: CHROME_LOG_MAX_BYTES,
  });
  k.setChromeProc(proc);
  const launchedAtMs = k.deps.clock.nowMs();

  proc.onExit(() => {
    if (k.chromeProc() === proc) {
      k.setChromeProc(null);
    }
    if (!k.isStopping() && !k.isRestarting()) {
      k.scheduleCrashRestart(k.deps.clock.nowMs() - launchedAtMs);
    }
  });
}

export async function terminateProcess(
  k: BrowserRuntimeKernel,
  proc: ManagedProcess | null,
): Promise<void> {
  if (proc === null) {
    return;
  }
  try {
    await k.deps.processRunner.terminateWithEscalation(proc, PROCESS_TERMINATE_GRACE_MS);
  } catch {
    // Ignore termination failures during teardown.
  }
}

// 単一停止経路（docs/domain/browser.md §7 裁定 3）: chrome→openbox→xvfb→pulse の固定順序解放。
export async function terminateAllProcesses(k: BrowserRuntimeKernel): Promise<void> {
  await terminateProcess(k, k.chromeProc());
  k.setChromeProc(null);
  await terminateProcess(k, k.openboxProc());
  k.setOpenboxProc(null);
  await terminateProcess(k, k.xvfbProc());
  k.setXvfbProc(null);
  await terminateProcess(k, k.pulseProc());
  k.setPulseProc(null);
}

// Spec: docs/specs/06-browser-input-cdp.md#2.1
export async function startBrowser(k: BrowserRuntimeKernel): Promise<void> {
  if (k.isStarted()) {
    return;
  }

  k.setStopping(false);
  k.setRestarting(false);

  try {
    await cleanupPulseAudio(k);
    const pulseProc = k.deps.processRunner.spawn({
      command: "pulseaudio",
      args: buildPulseAudioLaunchArgs(),
    });
    k.setPulseProc(pulseProc);
    await waitForPulseAudioReadyWithSelfHeal(k);
    await ensureVirtualSink(k);

    const x11Paths = await cleanupStaleX11(k.deps.config.display);
    const xvfbProc = k.deps.processRunner.spawn({
      command: "Xvfb",
      args: buildXvfbLaunchArgs(k.deps.config.display),
    });
    k.setXvfbProc(xvfbProc);
    if (x11Paths !== null) {
      await waitForXvfbReady(k, x11Paths.socketFile);
    }

    const openboxProc = k.deps.processRunner.spawn({
      command: "openbox",
      args: [],
      env: {
        ...process.env,
        DISPLAY: k.deps.config.display,
      },
    });
    k.setOpenboxProc(openboxProc);

    await launchChromeProcess(k);
    k.setStarted(true);
    await k.connectCdpAndInitialize();
  } catch (error) {
    await k.stop();
    throw error;
  }
}
