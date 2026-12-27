import path from "node:path";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance, onRequestHookHandler } from "fastify";

// Spec: docs/specs/01-auth-security.md#5-ac-07（静的フロントエンド配信は Bearer 認証不要の公開境界）
export function registerStaticFrontend(
  app: FastifyInstance,
  rootDir: string,
  pageGateHook?: onRequestHookHandler,
): void {
  app.register(async (staticApp) => {
    if (pageGateHook !== undefined) {
      staticApp.addHook("onRequest", pageGateHook);
    }
    staticApp.register(fastifyStatic, {
      root: rootDir,
      prefix: "/",
      index: ["index.html"],
      // プラグイン既定の Cache-Control を無効化し、setHeaders を単一の書き込み元にしておく。
      cacheControl: false,
      setHeaders: (res, filePath) => {
        // Vite のハッシュ付き assets は内容アドレス指定のため不変キャッシュ、index.html は no-cache 指定で毎回再検証し、新バンドルハッシュを反映する。
        if (filePath.startsWith(path.join(rootDir, "assets"))) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else {
          res.setHeader("Cache-Control", "no-cache");
        }
      },
    });
  });
}
