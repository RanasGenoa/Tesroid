---
layout: home
title: Tesroid オンラインヘルプ
description: テスラ車載ブラウザ向けセルフホスト型クラウド Chrome「Tesroid」の公式オンラインヘルプ・導入ガイド
hero:
  name: Tesroid
  text: オンラインヘルプ & 導入ガイド
  tagline: テスラ車載ブラウザだけで自宅 Chrome を視聴・タッチ操作できるセルフホスト型リモートブラウザ。
  actions:
    - theme: brand
      text: クイックスタート（最短導入）
      link: /quickstart
    - theme: alt
      text: 4 つのネットワーク方式
      link: /network/
    - theme: alt
      text: 使い方・操作マニュアル
      link: /usage/
features:
  - title: 迷わない 1 本道クイックスタート
    details: Linux / NAS（Docker GUI）/ Windows の 3 環境別に、ポート開放不要で確実に車載接続できる「方式 3（WebRTC + Cloudflare Workers + TURN）」の手順をまとめています。
    link: /quickstart
    linkText: クイックスタートを見る
  - title: 4 つのネットワーク方式を体系化
    details: 自宅ポート開放（WebSocket / WebRTC）、ポート開放ゼロ（Cloudflare Workers + TURN）、自前 coturn / TURN リレー設定詳細、さらに VPS 中継まで用途別に選べます。
    link: /network/
    linkText: ネットワーク方式を比較する
  - title: 車載操作・デバイス認証マニュアル
    details: 上部常設 HUD、YouTube 専用検索、お気に入り・サイト別 UA、パスキー抑止ログイン、管理スマホ承認（PIN 省略ログイン）を網羅しています。
    link: /usage/
    linkText: 使い方を見る
  - title: AI エージェント対応（llms.txt）
    details: ChatGPT / Gemini / Claude などの AI に導入相談・トラブルシュートを任せやすいよう、構造化インデックス（llms.txt）と全文版（llms-full.txt）を公開しています。
    link: https://ranasgenoa.github.io/Tesroid/llms.txt
    target: _blank
    linkText: llms.txt を開く
---

## 目的別ナビゲーション

| やりたいこと | 読むべきページ |
| :--- | :--- |
| 最短で自宅サーバー／NAS／Windows に導入してテスラから繋ぎたい | [クイックスタート（推奨ルート）](/quickstart) |
| ポート開放あり／なし・VPS・TURN の違いを比較してから決めたい | [4 つのネットワーク方式の選び方](/network/) |
| TrueNAS SCALE / UGREEN / QNAP / Synology の Docker GUI で動かしたい | [NAS 別ガイド](/nas/) |
| 車載ブラウザでの操作・お気に入り・Google ログイン・デバイス認証を知りたい | [車載ブラウザ操作・HUD・お気に入り](/usage/) / [デバイス認証ガイド](/usage/device-auth) |
| 環境変数一覧や品質統計タブ・エラー対処法を調べたい | [環境変数リファレンス](/reference/env) / [トラブルシューティング](/reference/troubleshooting) |
| AI エージェントに導入・トラブル相談用の全文資料を渡したい | [llms.txt](https://ranasgenoa.github.io/Tesroid/llms.txt) / [llms-full.txt](https://ranasgenoa.github.io/Tesroid/llms-full.txt) |
