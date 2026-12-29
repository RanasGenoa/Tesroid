---
title: 4 つのネットワーク方式の選び方
description: テスラ車載ブラウザ向け HTTPS 公開の 4 つのネットワーク方式（WebSocket直結・WebRTC直結・Cloudflare Workers + TURN リレー・TURN詳細）と VPS 構成の比較表です。
---

# 4 つのネットワーク方式の選び方

テスラ車載ブラウザ（Chromium）の `WebCodecs API` は **公的 CA 証明書による HTTPS（セキュアコンテキスト）** でのみ動作します（非暗号化 HTTP や自己署名証明書は不可）。

Tesroid v2.4 では、ご自身の回線環境やセキュリティ方針に合わせて **4 つのネットワーク方式（＋ VPS 応用）** から選べます。

## 比較表

| 方式 | 通信プロトコル | 自宅ポート開放 | 自宅 IP 非公開 | 月額費用目安 | 特徴・おすすめ対象 |
| :--- | :--- | :---: | :---: | :--- | :--- |
| **[方式 1: WebSocket + 自宅ポート開放](/network/selfhost-ws)** | HTTPS / WSS（TCP 443） | 必要 (80/443) | 不可 | 無料〜（独自ドメイン任意） | 外部サービスゼロ・設定が最も単純な 100% セルフホスト構成 |
| **[方式 2: WebRTC + 自宅ポート開放](/network/selfhost-webrtc)** | HTTPS + WebRTC（＋ TURN 必須） | 必要 (80/443) | 不可 | 無料〜（＋ TURN） | 自宅公開しつつ WebRTC で配信したい方向け（車載利用時は TURN 必須） |
| **[方式 3: WebRTC + Cloudflare Workers + TURN](/network/cloudflare-webrtc)** ★推奨 | Worker HTTPS + WebRTC + TURN | **不要** | **可** | **月 1,000 GB 無料**（クレカ登録必要） | ポート開放なし・自宅 IP 非公開で確実に車載接続。[クイックスタート](/quickstart) の標準方式 |
| **[方式 4: TURN リレー詳細（Cloudflare / 自前 coturn）](/network/turn-relay)** | 方式 3（または 2）＋ TURN | **不要** | **可** | **月 1,000 GB 無料 / 自前 coturn** | テスラ車載で必須となる TURN リレーの設定詳細・自前定額運用手順 |
| **[応用: VPS 中継 / 直接ホスト](/network/vps)** | HTTPS / WSS（TCP 443） | **不要** | **可** | 数百円〜/月 | 従量課金ゼロ・TCP 443 の定額構成で 100% 確実に繋ぎたい方向け |

## 迷ったときの選び方

::: warning テスラ車載ブラウザの実車検証結果
テスラ車載ブラウザは **固定回線 Wi-Fi・スマホテザリング・プレミアムコネクティビティのいずれでも車載 OS 側のネットワーク制約により P2P 直結が通らないケースがあり、WebRTC 利用時は TURN リレーが必須** です。
:::

1. **ポート開放なしで手早く導入したい（推奨）→ [方式 3（WebRTC + Cloudflare Workers + TURN）](/network/cloudflare-webrtc)**
   - 自宅ルーターの設定変更が不要で、自宅 IP も外部に出ません。
   - 最初から Cloudflare Realtime TURN（月 1,000 GB 無料・クレカ登録必要・デバイス認証 ON 必須）を組み込みます（PC / スマホ等の P2P が通る端末は自動で P2P を利用します）。
2. **クレカ登録や従量課金リスクをゼロにしたい → [方式 1](/network/selfhost-ws) / [自前 `coturn`](/network/turn-relay#選択肢-b-自前-coturn-を-vps-等に構築する場合定額運用) / [VPS 中継](/network/vps)**
   - ルーターの 80 / 443 開放が可能なら **[方式 1（WebSocket 直結）](/network/selfhost-ws)** が最もシンプルで完全無料・TURN 不要です。
   - ポート開放できない環境で定額運用したい場合は、安価な VPS 上に **自前 `coturn`** を立てるか **[VPS 中継（応用）](/network/vps)** を選択してください。

## 非推奨: Cloudflare Tunnel / Quick Tunnels について

::: danger Cloudflare Tunnel（Public Hostname）の常用非推奨
Cloudflare Tunnel（`cloudflared`）や Quick Tunnels（`*.trycloudflare.com`）は Cloudflare の CDN プロキシを経由して動画トラフィックを流す構造になるため、Cloudflare の CDN 利用規約（大容量動画配信制限）の対象となります（キャッシュ無効化でも回避できません）。日常運用には上記の方式 1〜4 または VPS 構成をご利用ください。
:::
