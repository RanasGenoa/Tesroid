#!/usr/bin/env node
/**
 * Tesroid BYO Cloudflare Relay Worker - Cross-platform Setup Script (macOS / Windows / Linux)
 *
 * Automates:
 * 1. Node.js version & wrangler.toml check
 * 2. Cloudflare login check (`npx --yes wrangler whoami` -> `wrangler login` if needed)
 * 3. Worker deployment (`npx --yes wrangler deploy`) & URL extraction
 * 4. 64-char hex `WEBRTC_RELAY_TOKEN` generation (or reusing an existing token)
 * 5. Secret registration (`npx --yes wrangler secret put WEBRTC_RELAY_TOKEN`)
 * 6. Cloudflare Realtime TURN Key input (required for Tesla in-car browsers)
 * 7. Printing ready-to-copy 7-variable `.env` / NAS GUI / Compose YAML snippets
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

export const DEFAULT_ICE_SERVERS_JSON = '[{"urls":"stun:stun.l.google.com:19302"}]';
export const DEFAULT_TURN_TTL_SECONDS = 3600;
export const MIN_RELAY_TOKEN_LENGTH = 16;
export const CLOUDFLARE_TURN_API_URL_PLACEHOLDER =
  "https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers";
export const TURN_API_TOKEN_PLACEHOLDER = "<TURN API Token>";
const ANSI_ESCAPE_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");
const DISALLOWED_CONTROL_OR_SPACE = new RegExp(`[\\s\\x00-\\x1f\\x7f]`);

export function stripAnsi(text) {
  return String(text ?? "").replace(ANSI_ESCAPE_PATTERN, "");
}

export function checkNodeVersion(versionString = process.versions.node) {
  const major = Number.parseInt(String(versionString).split(".")[0] ?? "0", 10);
  return {
    major: Number.isFinite(major) ? major : 0,
    ok: Number.isFinite(major) && major >= 18,
  };
}

export function generateRelayToken() {
  return crypto.randomBytes(32).toString("hex");
}

export function extractWorkerUrl(deployOutput) {
  const clean = stripAnsi(deployOutput);
  const workersDevMatch = /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.workers\.dev\b/i.exec(clean);
  if (workersDevMatch) {
    return workersDevMatch[0].replace(/\/+$/, "");
  }
  return null;
}

export function extractWorkerUrlFromWranglerOutput(ndjsonContent) {
  const raw = String(ndjsonContent ?? "");
  const direct = extractWorkerUrl(raw);
  if (direct) {
    return direct;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const record = JSON.parse(trimmed);
      if (Array.isArray(record?.targets)) {
        for (const target of record.targets) {
          if (typeof target !== "string") continue;
          try {
            const resolved = resolveWorkerUrlInput(target);
            if (resolved) return resolved;
          } catch {
            // Skip non-HTTP/WS target entries (e.g., cron triggers).
          }
        }
      }
    } catch {
      // Ignore malformed/non-JSON lines.
    }
  }
  return null;
}

export function resolveWorkerUrlInput(rawInput) {
  const clean = stripAnsi(rawInput);
  const extracted = extractWorkerUrl(clean);
  if (extracted) {
    return extracted;
  }
  const wssWorkersMatch = /wss?:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.workers\.dev\b/i.exec(clean);
  if (wssWorkersMatch) {
    const parsed = new URL(wssWorkersMatch[0]);
    const httpProtocol = parsed.protocol === "wss:" ? "https:" : "http:";
    return `${httpProtocol}//${parsed.host}`;
  }
  const trimmed = clean.trim().replace(/\/+$/, "");
  if (!trimmed) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Worker URL: ${rawInput}`);
  }
  if (
    parsed.protocol !== "https:" &&
    parsed.protocol !== "http:" &&
    parsed.protocol !== "wss:" &&
    parsed.protocol !== "ws:"
  ) {
    throw new Error(`Worker URL must start with https:// or wss:// (received: ${parsed.protocol})`);
  }
  const httpProtocol = parsed.protocol === "https:" || parsed.protocol === "wss:" ? "https:" : "http:";
  return `${httpProtocol}//${parsed.host}`;
}

export function buildSpawnStdio({ stdinText = null, silent = false } = {}) {
  return [
    stdinText !== null ? "pipe" : "inherit",
    silent ? "pipe" : "inherit",
    silent ? "pipe" : "inherit",
  ];
}

function quoteWinCmdArg(arg) {
  const value = String(arg);
  if (/[\r\n]/.test(value)) {
    throw new Error("Command arguments must not contain newlines.");
  }
  if (value.length === 0) {
    return '""';
  }
  if (!/[\s"&|<>^()%!]/.test(value)) {
    return value;
  }
  return `"${value.replace(/"/g, '""')}"`;
}

export function buildSpawnInvocation(
  command,
  args,
  platform = process.platform,
  comSpec = process.env.ComSpec || "cmd.exe",
) {
  if (platform === "win32") {
    const cmdLine = [command, ...args].map(quoteWinCmdArg).join(" ");
    return {
      file: comSpec,
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return {
    file: command,
    args: [...args],
    windowsVerbatimArguments: false,
  };
}

export function buildSignalingUrl(workerHttpUrl) {
  const trimmed = String(workerHttpUrl ?? "").trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Worker URL: ${workerHttpUrl}`);
  }
  if (
    parsed.protocol !== "https:" &&
    parsed.protocol !== "http:" &&
    parsed.protocol !== "wss:" &&
    parsed.protocol !== "ws:"
  ) {
    throw new Error(`Worker URL must start with https:// or wss:// (received: ${parsed.protocol})`);
  }
  const wsProtocol = parsed.protocol === "https:" || parsed.protocol === "wss:" ? "wss:" : "ws:";
  return `${wsProtocol}//${parsed.host}/_relay/connect`;
}

export function validateRelayToken(rawInput) {
  const trimmed = String(rawInput ?? "").trim();
  if (trimmed.length < MIN_RELAY_TOKEN_LENGTH || DISALLOWED_CONTROL_OR_SPACE.test(trimmed)) {
    throw new Error(
      `Invalid WEBRTC_RELAY_TOKEN (minimum ${MIN_RELAY_TOKEN_LENGTH} characters, no whitespace or control characters).`,
    );
  }
  return trimmed;
}

export function validateTurnApiToken(rawInput) {
  const trimmed = String(rawInput ?? "").trim();
  if (!trimmed || DISALLOWED_CONTROL_OR_SPACE.test(trimmed)) {
    throw new Error("TURN API Token must be non-empty without whitespace or control characters.");
  }
  return trimmed;
}

export function resolveTurnApiUrlInput(rawInput) {
  const trimmed = stripAnsi(rawInput).trim();
  if (!trimmed) {
    return null;
  }
  if (DISALLOWED_CONTROL_OR_SPACE.test(trimmed)) {
    throw new Error("TURN Key ID / URL must not contain whitespace or control characters.");
  }
  if (trimmed.includes("://")) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid TURN API URL: ${rawInput}`);
    }
    if (parsed.protocol !== "https:") {
      throw new Error(`TURN API URL must start with https:// (received: ${parsed.protocol})`);
    }
    return parsed.toString();
  }
  if (/[/\\?#]/.test(trimmed)) {
    throw new Error("Invalid TURN Key ID format.");
  }
  return `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(trimmed)}/credentials/generate-ice-servers`;
}

export function escapeEnvValue(rawValue) {
  const value = String(rawValue ?? "");
  if (/[\r\n]/.test(value)) {
    throw new Error("Environment values must not contain newlines.");
  }
  if (!value) {
    return "";
  }
  if (!value.includes("$") && !/^['"]/.test(value)) {
    return value;
  }
  if (!value.includes("'")) {
    return `'${value}'`;
  }
  return `"${value.replace(/\\/g, () => "\\\\").replace(/"/g, () => '\\"').replace(/\$/g, () => "\\$")}"`;
}

export function escapeComposeDoubleQuoted(rawValue) {
  return String(rawValue ?? "")
    .replace(/\\/g, () => "\\\\")
    .replace(/"/g, () => '\\"')
    .replace(/\r/g, () => "\\r")
    .replace(/\n/g, () => "\\n")
    .replace(/\$/g, () => "$$");
}

export function escapeComposeSingleQuoted(rawValue) {
  const value = String(rawValue ?? "");
  if (/[\r\n]/.test(value)) {
    throw new Error("Compose YAML single-quoted values must not contain newlines.");
  }
  return value.replace(/'/g, () => "''").replace(/\$/g, () => "$$");
}

export function formatEnvSnippet({
  signalingUrl,
  relayToken,
  iceServersJson = DEFAULT_ICE_SERVERS_JSON,
  turnApiUrl,
  turnApiToken,
  turnTtlSeconds = DEFAULT_TURN_TTL_SECONDS,
  includeTurn = false,
}) {
  const lines = [
    "TRANSPORT_MODE=webrtc",
    `WEBRTC_SIGNALING_URL=${escapeEnvValue(signalingUrl)}`,
    `WEBRTC_RELAY_TOKEN=${escapeEnvValue(relayToken)}`,
    `WEBRTC_ICE_SERVERS=${escapeEnvValue(iceServersJson)}`,
  ];
  if (includeTurn || turnApiUrl || turnApiToken) {
    lines.push(
      `WEBRTC_TURN_API_URL=${escapeEnvValue(turnApiUrl || CLOUDFLARE_TURN_API_URL_PLACEHOLDER)}`,
      `WEBRTC_TURN_API_TOKEN=${escapeEnvValue(turnApiToken || TURN_API_TOKEN_PLACEHOLDER)}`,
      `WEBRTC_TURN_TTL_SECONDS=${escapeEnvValue(turnTtlSeconds)}`,
    );
  }
  return lines.join("\n");
}

export function formatComposeYamlSnippet({
  signalingUrl,
  relayToken,
  iceServersJson = DEFAULT_ICE_SERVERS_JSON,
  turnApiUrl,
  turnApiToken,
  turnTtlSeconds = DEFAULT_TURN_TTL_SECONDS,
  includeTurn = false,
}) {
  const lines = [
    "environment:",
    '  TRANSPORT_MODE: "webrtc"',
    `  WEBRTC_SIGNALING_URL: "${escapeComposeDoubleQuoted(signalingUrl)}"`,
    `  WEBRTC_RELAY_TOKEN: "${escapeComposeDoubleQuoted(relayToken)}"`,
    `  WEBRTC_ICE_SERVERS: '${escapeComposeSingleQuoted(iceServersJson)}'`,
  ];
  if (includeTurn || turnApiUrl || turnApiToken) {
    lines.push(
      `  WEBRTC_TURN_API_URL: "${escapeComposeDoubleQuoted(turnApiUrl || CLOUDFLARE_TURN_API_URL_PLACEHOLDER)}"`,
      `  WEBRTC_TURN_API_TOKEN: "${escapeComposeDoubleQuoted(turnApiToken || TURN_API_TOKEN_PLACEHOLDER)}"`,
      `  WEBRTC_TURN_TTL_SECONDS: "${escapeComposeDoubleQuoted(turnTtlSeconds)}"`,
    );
  }
  return lines.join("\n");
}

function runCommand(command, args, { cwd, stdinText = null, silent = false, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const invocation = buildSpawnInvocation(command, args);
    const child = spawn(invocation.file, invocation.args, {
      cwd,
      env,
      shell: false,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: buildSpawnStdio({ stdinText, silent }),
    });

    let stdout = "";
    let stderr = "";

    if (child.stdout) {
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
    }
    if (child.stderr) {
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
    }

    if (stdinText !== null && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.write(stdinText);
      child.stdin.end();
    }

    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function main() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const wranglerConfig = path.join(scriptDir, "wrangler.toml");

  console.log("============================================================");
  console.log("  Tesroid Cloudflare Relay Worker 自動セットアップ");
  console.log("============================================================\n");

  const nodeCheck = checkNodeVersion();
  if (!nodeCheck.ok) {
    console.error(
      `エラー: Node.js 18 以上が必要です（現在: v${process.versions.node}）。\n` +
        "https://nodejs.org/ から Node.js 22 LTS 以上をインストールし、ターミナルを再起動して再実行してください。",
    );
    process.exit(1);
  }

  if (!fs.existsSync(wranglerConfig)) {
    console.error(`エラー: ${wranglerConfig} が見つかりません。deploy/relay-worker フォルダ内で実行してください。`);
    process.exit(1);
  }

  console.log("[1/5] Cloudflare ログイン状態を確認しています...");
  const whoami = await runCommand("npx", ["--yes", "wrangler", "whoami"], {
    cwd: scriptDir,
    silent: true,
  });

  if (whoami.code !== 0 || /not authenticated|not logged in/i.test(`${whoami.stdout}\n${whoami.stderr}`)) {
    console.log("未ログインのため、ブラウザで Cloudflare 認証を開きます（Allow をクリックしてください）...\n");
    const login = await runCommand("npx", ["--yes", "wrangler", "login"], { cwd: scriptDir });
    if (login.code !== 0) {
      console.error("\nエラー: Cloudflare ログインに失敗しました。時間をおいて再実行してください。");
      process.exit(login.code);
    }
  } else {
    console.log("ログイン済みを確認しました。\n");
  }

  console.log("[2/5] Cloudflare Worker をデプロイしています...");
  console.log("※ 初回のみ workers.dev サブドメイン名の入力を求められます（y/n ではなく任意の英数字名を入力）。\n");
  // Keep stdout/stderr inherited (TTY) so wrangler's first-time workers.dev subdomain prompt runs interactively.
  const wranglerTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tesroid-wrangler-"));
  const wranglerOutputFile = path.join(wranglerTmpDir, "output.json");
  let detectedWorkerUrl = null;
  let deployExitCode = 0;
  try {
    const deploy = await runCommand("npx", ["--yes", "wrangler", "deploy"], {
      cwd: scriptDir,
      env: { ...process.env, WRANGLER_OUTPUT_FILE_PATH: wranglerOutputFile },
    });
    if (deploy.code !== 0) {
      console.error("\nエラー: Worker のデプロイに失敗しました。上記のログを確認してください。");
      deployExitCode = deploy.code;
    } else if (fs.existsSync(wranglerOutputFile)) {
      detectedWorkerUrl = extractWorkerUrlFromWranglerOutput(
        fs.readFileSync(wranglerOutputFile, "utf8"),
      );
    }
  } finally {
    fs.rmSync(wranglerTmpDir, { recursive: true, force: true });
  }
  if (deployExitCode !== 0) {
    process.exit(deployExitCode);
  }

  let muteOutput = false;
  const isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rlOutput = new Writable({
    write(chunk, encoding, callback) {
      if (!muteOutput) {
        process.stdout.write(chunk, encoding);
      }
      callback();
    },
  });
  const rl = readline.createInterface({ input: process.stdin, output: rlOutput, terminal: isTty });
  const askSecret = async (prompt) => {
    process.stdout.write(prompt);
    muteOutput = isTty;
    try {
      return await rl.question("");
    } finally {
      muteOutput = false;
      if (isTty) {
        process.stdout.write("\n");
      }
    }
  };
  try {
    let workerUrl = detectedWorkerUrl;
    if (workerUrl) {
      console.log(`\n検出された Worker URL: ${workerUrl}`);
    }
    while (!workerUrl) {
      const entered = await rl.question(
        "\n上に表示された Worker の URL（https://...workers.dev）を貼り付けてください: ",
      );
      try {
        workerUrl = resolveWorkerUrlInput(entered);
      } catch (err) {
        console.error(`URL の形式が正しくありません: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!workerUrl) {
        console.error("https:// で始まる Worker URL を入力してください。");
      }
    }
    const signalingUrl = buildSignalingUrl(workerUrl);

    console.log("\n[3/5] 共有シークレット（WEBRTC_RELAY_TOKEN）を設定します...");
    const reuseAnswer = (
      await rl.question("新しい 64 文字トークンを自動生成しますか？ [Y/n]（既存トークンを再利用する場合は n）: ")
    ).trim();

    let relayToken;
    if (/^n(o)?$/i.test(reuseAnswer)) {
      const rawRelayToken = await askSecret("再利用する WEBRTC_RELAY_TOKEN を貼り付けてください: ");
      try {
        relayToken = validateRelayToken(rawRelayToken);
      } catch (err) {
        console.error(`エラー: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
        return;
      }
    } else {
      relayToken = generateRelayToken();
    }

    console.log("\n[4/5] Worker へ WEBRTC_RELAY_TOKEN シークレットを登録しています...");
    const secret = await runCommand("npx", ["--yes", "wrangler", "secret", "put", "WEBRTC_RELAY_TOKEN"], {
      cwd: scriptDir,
      stdinText: `${relayToken}\n`,
    });
    if (secret.code !== 0) {
      console.error("\nエラー: WEBRTC_RELAY_TOKEN の登録に失敗しました。");
      process.exitCode = secret.code;
      return;
    }

    console.log("\n[5/5] Cloudflare Realtime TURN を設定します（テスラ車載ブラウザ接続に必須）...");
    console.log("※ Cloudflare ダッシュボード → Realtime (Calls) → TURN Keys で作成した Key ID / API Token を入力できます。");
    console.log("※ まだ作成していない場合は空のまま Enter を押すと、後で差し替えるプレースホルダ付きで出力します。\n");
    let turnApiUrl = null;
    let turnApiToken = null;
    while (true) {
      const rawTurnKey = await rl.question(
        "TURN Key ID（または https://... の TURN API URL。後で設定する場合は空のまま Enter）: ",
      );
      if (!rawTurnKey.trim()) {
        break;
      }
      try {
        turnApiUrl = resolveTurnApiUrlInput(rawTurnKey);
        break;
      } catch (err) {
        console.error(
          `TURN Key ID / URL の形式が正しくありません: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (turnApiUrl) {
      while (!turnApiToken) {
        const enteredToken = await askSecret("TURN API Token を貼り付けてください: ");
        try {
          turnApiToken = validateTurnApiToken(enteredToken);
        } catch {
          console.error("空白や改行を含まない有効な TURN API Token を入力してください。");
        }
      }
    }

    const effectiveTurnUrl = turnApiUrl || CLOUDFLARE_TURN_API_URL_PLACEHOLDER;
    const effectiveTurnToken = turnApiToken || TURN_API_TOKEN_PLACEHOLDER;

    console.log("\n============================================================");
    console.log("  セットアップ完了！以下を Tesroid サーバー / NAS へ転記してください");
    console.log("============================================================\n");
    console.log("■ ブラウザ（テスラ / スマホ / PC）で開く URL:");
    console.log(`  ${workerUrl}\n`);
    console.log("■ Linux / Windows の .env へ貼り付ける 7 行:");
    console.log("------------------------------------------------------------");
    console.log(
      formatEnvSnippet({
        signalingUrl,
        relayToken,
        turnApiUrl,
        turnApiToken,
        includeTurn: true,
      }),
    );
    console.log("------------------------------------------------------------\n");
    console.log("■ NAS の Docker GUI（Key / Value フォーム）へ入力する値（クォートなし）:");
    console.log("  TRANSPORT_MODE          = webrtc");
    console.log(`  WEBRTC_SIGNALING_URL    = ${signalingUrl}`);
    console.log(`  WEBRTC_RELAY_TOKEN      = ${relayToken}`);
    console.log(`  WEBRTC_ICE_SERVERS      = ${DEFAULT_ICE_SERVERS_JSON}`);
    console.log(`  WEBRTC_TURN_API_URL     = ${effectiveTurnUrl}`);
    console.log(`  WEBRTC_TURN_API_TOKEN   = ${effectiveTurnToken}`);
    console.log(`  WEBRTC_TURN_TTL_SECONDS = ${DEFAULT_TURN_TTL_SECONDS}\n`);
    console.log("■ NAS の Compose YAML（environment: セクション）へ貼り付ける場合:");
    console.log("------------------------------------------------------------");
    console.log(
      formatComposeYamlSnippet({
        signalingUrl,
        relayToken,
        turnApiUrl,
        turnApiToken,
        includeTurn: true,
      }),
    );
    console.log("------------------------------------------------------------\n");
    if (!turnApiUrl) {
      console.log(
        "※ TURN Key を未入力でスキップしました。テスラ車載ブラウザ接続前に <TURN_KEY_ID> と <TURN API Token> を差し替えてください。",
      );
    }
    console.log("※ セキュリティのためトークンはファイルへ保存していません。必要な値を安全な場所へ控えてください。");
    console.log("※ 起動後は Worker URL を開いて初期 PIN 設定と「設定 → 一般・配信 → デバイス認証 ON（TURN 利用に必須）」を行ってください。");
  } finally {
    rl.close();
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((err) => {
    console.error("\n予期しないエラーが発生しました:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
