import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..", "..");
const wikiRoot = path.join(repoRoot, "docs", "wiki");

const SECTIONS = [
  {
    title: "はじめに",
    pages: [
      { file: "index.md", route: "/" },
      { file: "quickstart.md", route: "/quickstart" },
    ],
  },
  {
    title: "使い方・機能マニュアル",
    pages: [
      { file: "usage/index.md", route: "/usage/" },
      { file: "usage/device-auth.md", route: "/usage/device-auth" },
    ],
  },
  {
    title: "ネットワーク・外部公開（4 方式）",
    pages: [
      { file: "network/index.md", route: "/network/" },
      { file: "network/cloudflare-webrtc.md", route: "/network/cloudflare-webrtc" },
      { file: "network/turn-relay.md", route: "/network/turn-relay" },
      { file: "network/selfhost-ws.md", route: "/network/selfhost-ws" },
      { file: "network/selfhost-webrtc.md", route: "/network/selfhost-webrtc" },
      { file: "network/vps.md", route: "/network/vps" },
    ],
  },
  {
    title: "NAS・リファレンス",
    pages: [
      { file: "nas/index.md", route: "/nas/" },
      { file: "reference/env.md", route: "/reference/env" },
      { file: "reference/telemetry.md", route: "/reference/telemetry" },
      { file: "reference/troubleshooting.md", route: "/reference/troubleshooting" },
    ],
  },
];

function stripFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!match) {
    return { frontmatter: "", body: raw };
  }
  return { frontmatter: match[1], body: raw.slice(match[0].length) };
}

function extractFrontmatterField(frontmatter, key) {
  const regex = new RegExp(`^${key}:\\s*(.+)$`, "m");
  const match = regex.exec(frontmatter);
  if (!match) return "";
  return match[1].trim().replace(/^["']|["']$/g, "");
}

function extractTitle(frontmatter, body, fallback) {
  const fmTitle = extractFrontmatterField(frontmatter, "title");
  if (fmTitle) return fmTitle;
  const h1 = /^#\s+(.+)$/m.exec(body);
  return h1 ? h1[1].trim() : fallback;
}

function extractSummary(frontmatter, body) {
  const fmDesc = extractFrontmatterField(frontmatter, "description");
  if (fmDesc) return fmDesc;
  const lines = body.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#") || trimmed.startsWith(":::") || trimmed.startsWith(">") || trimmed.startsWith("|") || trimmed.startsWith("```")) {
      continue;
    }
    return trimmed.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  }
  return "";
}

function rewriteRootRelativeLinks(line, normalizedBase) {
  return line
    .split(/(`[^`]*`)/g)
    .map((segment) => {
      if (segment.startsWith("`") && segment.endsWith("`")) {
        return segment;
      }
      return segment.replace(/(\]\()(\/(?!\/)[^)\s]*)/g, `$1${normalizedBase}$2`);
    })
    .join("");
}

function normalizeForLlm(body, normalizedBase) {
  const lines = body.split(/\r?\n/);
  const output = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLength = 0;

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLength = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLength) {
        inFence = false;
        fenceChar = "";
        fenceLength = 0;
      }
      output.push(line);
      continue;
    }

    if (inFence) {
      output.push(line);
      continue;
    }

    if (/^\s*<\/?EnvTabs>\s*$/.test(line)) continue;
    if (/^\s*<template\s+#[a-z0-9_-]+>\s*$/i.test(line)) continue;
    if (/^\s*<\/template>\s*$/.test(line)) continue;
    if (/^\s*:::\s*code-group\s*$/.test(line)) continue;
    if (/^\s*:::\s*$/.test(line)) continue;

    const containerMatch = /^(\s*):::\s*(tip|info|warning|danger)\s*(.*)$/.exec(line);
    if (containerMatch) {
      const indent = containerMatch[1];
      const tag = containerMatch[3].trim() || containerMatch[2].toUpperCase();
      output.push(`${indent}> **[${tag}]**`);
      continue;
    }

    const strippedHeading = line.replace(/^(#{1,6}\s+.+?)\s+\{#[a-zA-Z0-9_-]+\}\s*$/, "$1");
    output.push(rewriteRootRelativeLinks(strippedHeading, normalizedBase));
  }

  return output.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function generateLlmsFiles({ outDir, baseUrl, docsVersion = "latest" }) {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const indexLines = [
    `# Tesroid オンラインヘルプ (${docsVersion})`,
    "",
    "> テスラ車載ブラウザ向けセルフホスト型クラウド Chrome「Tesroid」の公式オンラインヘルプ・導入ガイド（AI エージェント最適化インデックス）。",
    "",
    `- 全文バンドル（AI 一括読み込み用）: [llms-full.txt](${normalizedBase}/llms-full.txt)`,
    "- GitHub リポジトリ: [RanasGenoa/Tesroid](https://github.com/RanasGenoa/Tesroid)",
    "",
  ];

  const fullSections = [
    `# Tesroid オンラインヘルプ 全文 (${docsVersion})`,
    "",
    `Base URL: ${normalizedBase}/`,
    "Repository: https://github.com/RanasGenoa/Tesroid",
    "",
  ];

  for (const section of SECTIONS) {
    indexLines.push(`## ${section.title}`, "");
    for (const page of section.pages) {
      const fullPath = path.join(wikiRoot, page.file);
      if (!fs.existsSync(fullPath)) {
        throw new Error(`Wiki page not found for llms generation: ${fullPath}`);
      }
      const raw = fs.readFileSync(fullPath, "utf8");
      const { frontmatter, body } = stripFrontmatter(raw);
      const title = extractTitle(frontmatter, body, page.file);
      const summary = extractSummary(frontmatter, body);
      const pageUrl = `${normalizedBase}${page.route}`;

      indexLines.push(summary ? `- [${title}](${pageUrl}): ${summary}` : `- [${title}](${pageUrl})`);

      fullSections.push(
        "---",
        `<!-- source: docs/wiki/${page.file} | url: ${pageUrl} -->`,
        "",
        normalizeForLlm(body, normalizedBase),
        "",
      );
    }
    indexLines.push("");
  }

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "llms.txt"), `${indexLines.join("\n").trim()}\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "llms-full.txt"), `${fullSections.join("\n").trim()}\n`, "utf8");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const owner = "ranasgenoa";
  const repo = "Tesroid";
  const version = process.env.DOCS_VERSION || "latest";
  const outDir = path.resolve(scriptDir, "..", ".vitepress", "dist");
  generateLlmsFiles({
    outDir,
    baseUrl: `https://${owner}.github.io/${repo}/${version}`,
    docsVersion: version,
  });
  console.log(`Generated llms.txt and llms-full.txt in ${outDir}`);
}
