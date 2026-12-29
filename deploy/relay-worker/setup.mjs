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
 * 6. Printing ready-to-copy `.env` / NAS GUI / Compose YAML snippets
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

export const DEFAULT_ICE_SERVERS_JSON = '[{"urls":"stun:stun.l.google.com:19302"}]';
const ANSI_ESCAPE_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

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

export function resolveWorkerUrlInput(rawInput) {
  const extracted = extractWorkerUrl(rawInput);
  if (extracted) {
    return extracted;
  }
  const trimmed = stripAnsi(rawInput).trim().replace(/\/+$/, "");
  if (!trimmed) {
    return null;
  }
  buildSignalingUrl(trimmed);
  return trimmed;
}

export function buildSpawnStdio({ stdinText = null, silent = false } = {}) {
  return [
    stdinText !== null ? "pipe" : "inherit",
    silent ? "pipe" : "inherit",
    silent ? "pipe" : "inherit",
  ];
}

export function buildSignalingUrl(workerHttpUrl) {
  const trimmed = String(workerHttpUrl ?? "").trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Worker URL: ${workerHttpUrl}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Worker URL must start with https:// (received: ${parsed.protocol})`);
  }
  const wsProtocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  return `${wsProtocol}//${parsed.host}/_relay/connect`;
}

export function formatEnvSnippet({ signalingUrl, relayToken, iceServersJson = DEFAULT_ICE_SERVERS_JSON }) {
  return [
    "TRANSPORT_MODE=webrtc",
    `WEBRTC_SIGNALING_URL=${signalingUrl}`,
    `WEBRTC_RELAY_TOKEN=${relayToken}`,
    `WEBRTC_ICE_SERVERS=${iceServersJson}`,
  ].join("\n");
}

export function formatComposeYamlSnippet({ signalingUrl, relayToken, iceServersJson = DEFAULT_ICE_SERVERS_JSON }) {
  return [
    "environment:",
    '  TRANSPORT_MODE: "webrtc"',
    `  WEBRTC_SIGNALING_URL: "${signalingUrl}"`,
    `  WEBRTC_RELAY_TOKEN: "${relayToken}"`,
    `  WEBRTC_ICE_SERVERS: '${iceServersJson}'`,
  ].join("\n");
}

function runCommand(command, args, { cwd, stdinText = null, silent = false } = {}) {
  return new Promise((resolve, reject) => {
    const useShell = process.platform === "win32";
    const child = spawn(command, args, {
      cwd,
      shell: useShell,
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

  console.log("[1/4] Cloudflare ログイン状態を確認しています...");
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

  console.log("[2/4] Cloudflare Worker をデプロイしています...");
  console.log("※ 初回のみ workers.dev サブドメイン名の入力を求められます（y/n ではなく任意の英数字名を入力）。\n");
  // Keep stdout/stderr inherited (TTY) so wrangler's first-time workers.dev subdomain prompt runs interactively.
  const deploy = await runCommand("npx", ["--yes", "wrangler", "deploy"], {
    cwd: scriptDir,
  });
  if (deploy.code !== 0) {
    console.error("\nエラー: Worker のデプロイに失敗しました。上記のログを確認してください。");
    process.exit(deploy.code);
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    let workerUrl = null;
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

    console.log("\n[3/4] 共有シークレット（WEBRTC_RELAY_TOKEN）を設定します...");
    const reuseAnswer = (
      await rl.question("新しい 64 文字トークンを自動生成しますか？ [Y/n]（既存トークンを再利用する場合は n）: ")
    ).trim();

    let relayToken;
    if (/^n(o)?$/i.test(reuseAnswer)) {
      relayToken = (await rl.question("再利用する WEBRTC_RELAY_TOKEN を貼り付けてください: ")).trim();
      if (!relayToken) {
        console.error("エラー: トークンが空のため中止しました。");
        process.exit(1);
      }
    } else {
      relayToken = generateRelayToken();
    }

    console.log("\n[4/4] Worker へ WEBRTC_RELAY_TOKEN シークレットを登録しています...");
    const secret = await runCommand("npx", ["--yes", "wrangler", "secret", "put", "WEBRTC_RELAY_TOKEN"], {
      cwd: scriptDir,
      stdinText: `${relayToken}\n`,
    });
    if (secret.code !== 0) {
      console.error("\nエラー: WEBRTC_RELAY_TOKEN の登録に失敗しました。");
      process.exit(secret.code);
    }

    console.log("\n============================================================");
    console.log("  セットアップ完了！以下を Tesroid サーバー / NAS へ転記してください");
    console.log("============================================================\n");
    console.log("■ ブラウザ（テスラ / スマホ / PC）で開く URL:");
    console.log(`  ${workerUrl}\n`);
    console.log("■ Linux / Windows の .env へ貼り付ける 4 行:");
    console.log("------------------------------------------------------------");
    console.log(formatEnvSnippet({ signalingUrl, relayToken }));
    console.log("------------------------------------------------------------\n");
    console.log("■ NAS の Docker GUI（Key / Value フォーム）へ入力する値（クォートなし）:");
    console.log("  TRANSPORT_MODE        = webrtc");
    console.log(`  WEBRTC_SIGNALING_URL  = ${signalingUrl}`);
    console.log(`  WEBRTC_RELAY_TOKEN    = ${relayToken}`);
    console.log(`  WEBRTC_ICE_SERVERS    = ${DEFAULT_ICE_SERVERS_JSON}\n`);
    console.log("■ NAS の Compose YAML（environment: セクション）へ貼り付ける場合:");
    console.log("------------------------------------------------------------");
    console.log(formatComposeYamlSnippet({ signalingUrl, relayToken }));
    console.log("------------------------------------------------------------\n");
    console.log("※ セキュリティのためトークンはファイルへ保存していません。必要な値を安全な場所へ控えてください。");
    console.log("※ 起動後は Worker URL を開いて初期 PIN 設定と「設定 → 一般・配信 → デバイス認証 ON」を行ってください。");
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
