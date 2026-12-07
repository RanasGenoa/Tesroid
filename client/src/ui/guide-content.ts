import { el } from "./dom.js";
import { ICONS, svgSpan } from "./icons.js";

// Spec: docs/specs/01-auth-security.md#2.3 & docs/specs/07-ui-hud-settings.md#2.4
export function buildOnboardingGuideElement(doc: Document): HTMLElement {
  const root = el(doc, "div", {
    className: "onboarding-guide",
    attrs: { "data-testid": "onboarding-guide" },
  });

  root.appendChild(
    el(doc, "div", { className: "onboarding-hero" }, [
      el(doc, "h2", { text: "Tesroid へようこそ" }),
      el(doc, "p", {
        text: "テスラ車載ディスプレイのタッチ操作のみで安全・快適に使える専用クラウドブラウザです。WebCodecs 直接描画により低遅延かつ高画質な動画視聴を実現します。",
      }),
    ]),
  );

  // SSL / HTTPS callout (amber)
  root.appendChild(
    el(doc, "div", { className: "onboarding-callout onboarding-callout--ssl" }, [
      svgSpan(doc, ICONS.lock),
      el(doc, "div", {}, [
        el(doc, "strong", { text: "公的 CA 証明書による HTTPS / WSS 接続が必要です" }),
        el(doc, "span", {
          text: "車載ブラウザで WebCodecs を動作させるため、Cloudflare Tunnel やリバースプロキシ経由の有効な HTTPS 環境からアクセスしてください。",
        }),
      ]),
    ]),
  );

  // 4-card feature grid
  const featureSection = el(doc, "div", {}, [
    el(doc, "div", { className: "onboarding-section-title", text: "主な機能" }),
  ]);
  const featureGrid = el(doc, "div", { className: "onboarding-feature-grid" }, [
    featureCard(
      doc,
      ICONS.zap,
      "WebCodecs 直接描画",
      "H.264 / Opus を車載ブラウザ上で直接デコードし、低遅延・高画質で再生します。",
    ),
    featureCard(
      doc,
      ICONS.globe,
      "プロファイル & 設定永続化",
      "ログイン状態・お気に入り・画質設定はすべてサーバー側で安全に保持されます。",
    ),
    featureCard(
      doc,
      ICONS.power,
      "自動省電力スタンバイ",
      "未使用時や停止ボタンからブラウザとエンコーダを休止し、ホスト負荷を抑えます。",
    ),
    featureCard(
      doc,
      ICONS.lock,
      "PIN 認証 & ロックアウト保護",
      "4〜8 桁の PIN 認証に加え、連続 10 回失敗でサーバーを保護停止します。",
    ),
  ]);
  featureSection.appendChild(featureGrid);
  root.appendChild(featureSection);

  // Touch & virtual keyboard callout (green)
  root.appendChild(
    el(doc, "div", { className: "onboarding-callout onboarding-callout--kbd" }, [
      svgSpan(doc, ICONS.keyboard),
      el(doc, "div", {}, [
        el(doc, "strong", { text: "タッチ操作・車載ソフトウェアキーボード入力" }),
        el(doc, "span", {
          text: "画面上のタップ・スクロールに加え、上部 HUD のキーボードボタンから車載キーボードで文字入力・送信・Enter・Backspace・Tab を操作できます。",
        }),
      ]),
    ]),
  );

  // Upper HUD bar guide
  const hudSection = el(doc, "div", {}, [
    el(doc, "div", { className: "onboarding-section-title", text: "上部 HUD バーの見方と操作" }),
    el(doc, "div", { className: "onboarding-hud-list" }, [
      hudRow(
        doc,
        ICONS.power,
        "停止・電源",
        "省電力 & リソース制御モーダルを開きます（ワンタップ停止・再起動・切断）。",
      ),
      hudRow(
        doc,
        ICONS.signal,
        "通信・LIVE 同期",
        "4 段階の電波メーター・RTT と LIVE 状態を表示。LIVE ボタンで映像と音声を即時再同期します。",
      ),
      hudRow(
        doc,
        ICONS.zap,
        "FPS / ビットレート",
        "24 / 30 / 60 FPS と 0.25M〜2.0M の映像ビットレートを 1 タップで循環切替できます。",
      ),
      hudRow(
        doc,
        ICONS.star,
        "ナビ / お気に入り",
        "戻る・ホーム・お気に入りドロワーに加え、YouTube 表示時は専用検索バーが自動表示されます。",
      ),
      hudRow(
        doc,
        ICONS.settings,
        "設定・品質統計",
        "お気に入り管理、表示拡大率・先行バッファ深度、エンコーダ詳細や品質メトリクスを確認できます。",
      ),
    ]),
  ]);
  root.appendChild(hudSection);

  // Rear seat standby callout (blue)
  root.appendChild(
    el(doc, "div", { className: "onboarding-callout onboarding-callout--rear" }, [
      svgSpan(doc, ICONS.monitor),
      el(doc, "div", {}, [
        el(doc, "strong", { text: "後席モニター同時視聴 & 待ち受けモード" }),
        el(doc, "span", {
          text: "PIN 画面右上メニューの「後席モニターで接続」を使うと、前席（プライマリ）不在時は省電力状態を維持して待機し、前席の接続と同時に自動視聴を開始します。",
        }),
      ]),
    ]),
  );

  return root;
}

function featureCard(doc: Document, iconSvg: string, title: string, desc: string): HTMLElement {
  return el(doc, "div", { className: "onboarding-feature-card" }, [
    svgSpan(doc, iconSvg, "onboarding-feature-card__icon"),
    el(doc, "div", {}, [el(doc, "strong", { text: title }), el(doc, "p", { text: desc })]),
  ]);
}

function hudRow(doc: Document, iconSvg: string, label: string, description: string): HTMLElement {
  return el(doc, "div", { className: "onboarding-hud-row" }, [
    el(doc, "span", { className: "onboarding-hud-badge" }, [
      svgSpan(doc, iconSvg),
      el(doc, "span", { text: label }),
    ]),
    el(doc, "span", { text: description }),
  ]);
}
