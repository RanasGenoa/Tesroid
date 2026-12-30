import { defineConfig } from "vitepress";

const base = process.env.VITEPRESS_BASE ?? "/Tesroid/latest/";
const docsVersion = process.env.DOCS_VERSION ?? "latest";

export default defineConfig({
  srcDir: "src",
  base,
  lang: "ja-JP",
  title: "Tesroid オンラインヘルプ",
  description:
    "テスラ車載ブラウザ向けセルフホスト型クラウド Chrome（Tesroid）の公式オンラインヘルプ・導入ガイド",
  lastUpdated: true,
  cleanUrls: true,
  ignoreDeadLinks: [/llms(-full)?\.txt$/],
  themeConfig: {
    siteTitle: docsVersion === "latest" ? "Tesroid Wiki" : `Tesroid Wiki (${docsVersion})`,
    search: {
      provider: "local",
      options: {
        translations: {
          button: {
            buttonText: "ドキュメントを検索",
            buttonAriaLabel: "ドキュメントを検索",
          },
          modal: {
            noResultsText: "一致する項目が見つかりませんでした",
            resetButtonTitle: "検索条件をクリア",
            footer: {
              selectText: "選択",
              navigateText: "移動",
              closeText: "閉じる",
            },
          },
        },
      },
    },
    nav: [
      { text: "クイックスタート", link: "/quickstart" },
      { text: "使い方", link: "/usage/" },
      { text: "ネットワーク", link: "/network/" },
      { text: "NAS ガイド", link: "/nas/" },
      { text: "リファレンス", link: "/reference/env" },
      { text: "GitHub", link: "https://github.com/RanasGenoa/Tesroid" },
    ],
    sidebar: [
      {
        text: "はじめに",
        items: [
          { text: "オンラインヘルプ トップ", link: "/" },
          { text: "クイックスタート（推奨ルート）", link: "/quickstart" },
        ],
      },
      {
        text: "使い方・機能マニュアル",
        items: [
          { text: "車載ブラウザ操作・HUD・お気に入り", link: "/usage/" },
          { text: "デバイス認証・管理スマホ・PIN 省略", link: "/usage/device-auth" },
        ],
      },
      {
        text: "ネットワーク・外部公開（4 方式）",
        items: [
          { text: "4 つのネットワーク方式の選び方", link: "/network/" },
          { text: "方式 3: WebRTC + Cloudflare Workers + TURN（推奨）", link: "/network/cloudflare-webrtc" },
          { text: "方式 4: TURN リレー詳細（車載必須・自前 coturn）", link: "/network/turn-relay" },
          { text: "方式 1: WebSocket + 自宅ポート開放", link: "/network/selfhost-ws" },
          { text: "方式 2: WebRTC + 自宅ポート開放", link: "/network/selfhost-webrtc" },
          { text: "応用: VPS 中継 / VPS 直接ホスト", link: "/network/vps" },
        ],
      },
      {
        text: "NAS・リファレンス",
        items: [
          { text: "NAS 別ガイド（TrueNAS / UGREEN / QNAP 等）", link: "/nas/" },
          { text: "環境変数リファレンス", link: "/reference/env" },
          { text: "匿名テレメトリとプライバシー", link: "/reference/telemetry" },
          { text: "品質統計・トラブルシューティング", link: "/reference/troubleshooting" },
        ],
      },
    ],
    outline: {
      label: "目次",
      level: [2, 3],
    },
    docFooter: {
      prev: "前のページ",
      next: "次のページ",
    },
    lastUpdatedText: "最終更新",
    darkModeSwitchLabel: "テーマ切替",
    sidebarMenuLabel: "メニュー",
    returnToTopLabel: "トップへ戻る",
  },
});
