import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateLlmsFiles } from "./generate-llms.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const websiteDir = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(websiteDir, "..");
const distPagesDir = path.join(websiteDir, "dist-pages");
const vitepressDistDir = path.join(websiteDir, ".vitepress", "dist");

function resolveDocsVersion() {
  if (process.env.DOCS_VERSION && process.env.DOCS_VERSION.trim().length > 0) {
    return process.env.DOCS_VERSION.trim();
  }
  const refMatch = /^(?:release\/)?v(\d+)\.(\d+)/.exec(String(process.env.GITHUB_REF_NAME ?? ""));
  if (refMatch) {
    return `v${refMatch[1]}.${refMatch[2]}`;
  }
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const match = /^v?(\d+)\.(\d+)/.exec(String(rootPkg.version ?? ""));
  return match ? `v${match[1]}.${match[2]}` : "latest";
}

function buildVariant(segment) {
  const base = `/Tesroid/${segment}/`;
  console.log(`Building VitePress docs for ${segment} (base: ${base})...`);
  const vitepressBin = path.join(websiteDir, "node_modules", "vitepress", "bin", "vitepress.js");
  execFileSync(process.execPath, [vitepressBin, "build"], {
    cwd: websiteDir,
    stdio: "inherit",
    env: {
      ...process.env,
      VITEPRESS_BASE: base,
      DOCS_VERSION: segment,
    },
  });

  const targetDir = path.join(distPagesDir, segment);
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.cpSync(vitepressDistDir, targetDir, { recursive: true });

  const owner = "ranasgenoa";
  const repo = "Tesroid";
  generateLlmsFiles({
    outDir: targetDir,
    baseUrl: `https://${owner}.github.io/${repo}/${segment}`,
    docsVersion: segment,
  });
}

const wikiSourceDir = path.join(repoRoot, "docs", "wiki");
const stagedSrcDir = path.join(websiteDir, "src");

fs.rmSync(stagedSrcDir, { recursive: true, force: true });
fs.cpSync(wikiSourceDir, stagedSrcDir, { recursive: true });

fs.rmSync(distPagesDir, { recursive: true, force: true });
fs.mkdirSync(distPagesDir, { recursive: true });

const docsVersion = resolveDocsVersion();
buildVariant("latest");
if (docsVersion !== "latest") {
  buildVariant(docsVersion);
}

// Root llms.txt / llms-full.txt point to latest for zero-friction AI discovery
generateLlmsFiles({
  outDir: distPagesDir,
  baseUrl: `https://${"ranasgenoa"}.github.io/${"Tesroid"}/latest`,
  docsVersion: "latest",
});

// Root index.html redirects to ./latest/
fs.writeFileSync(
  path.join(distPagesDir, "index.html"),
  `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="refresh" content="0; url=./latest/" />
  <title>Tesroid オンラインヘルプ</title>
</head>
<body>
  <p><a href="./latest/">Tesroid オンラインヘルプ（最新版）へ移動します...</a></p>
</body>
</html>
`,
  "utf8",
);

// 404.html falls back unknown version paths (e.g. /Tesroid/v2.3/quickstart) to /Tesroid/latest/
fs.writeFileSync(
  path.join(distPagesDir, "404.html"),
  `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <title>Tesroid オンラインヘルプ - 最新版へ移動</title>
  <script>
    (function () {
      var m = /^\\/Tesroid\\/v\\d+\\.\\d+\\/(.*)$/.exec(location.pathname);
      var target = "/Tesroid/latest/" + (m ? m[1] : "");
      location.replace(target + location.search + location.hash);
    })();
  </script>
</head>
<body>
  <p>指定されたバージョンのページが見つかりませんでした。<a href="/Tesroid/latest/">最新版オンラインヘルプ</a>へ移動します。</p>
</body>
</html>
`,
  "utf8",
);

fs.writeFileSync(path.join(distPagesDir, ".nojekyll"), "", "utf8");
console.log(`Built GitHub Pages bundle in ${distPagesDir} (latest + ${docsVersion})`);
