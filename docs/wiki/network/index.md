---
title: 4 つのネットワーク方式の選び方
description: テスラ車載ブラウザ向け HTTPS 公開の 4 つのネットワーク方式（WebSocket直結・WebRTC直結・Cloudflare Workersリレー・TURN追加）と VPS 構成の比較表です。
---

# 4 つのネットワーク方式の選び方

テスラ車載ブラウザ（Chromium）の `WebCodecs API` は **公的 CA 証明書による HTTPS（セキュアコンテキスト）** でのみ動作します（非暗号化 HTTP や自己署名証明書は不可）。

Tesroid v2.4 では、ご自身の回線環境やセキュリティ方針に合わせて **4 つのネットワーク方式（＋ VPS 応用）** から選べます。

## 比較表

| 方式 | 通信プロトコル | 自宅ポート開放 | 自宅 IP 非公開 | 月額費用目安 | 特徴・おすすめ対象 |
| :--- | :--- | :---: | :---: | :--- | :--- |
| **[方式 1: WebSocket + 自宅ポート開放](/network/selfhost-ws)** | HTTPS / WSS（TCP 443） | 必要 (80/443) | 不可 | 無料〜（独自ドメイン任意） | 外部サービスゼロ・設定が最も単純な 100% セルフホスト構成 |
| **[方式 2: WebRTC + 自宅ポート開放](/network/selfhost-webrtc)** | HTTPS + WebRTC DataChannel | 必要 (80/443) | 不可 | 無料〜 | 自宅公開しつつ、映像・音声を WebRTC（SCTP/UDP）で配信したい方向け |
| **[方式 3: WebRTC + Cloudflare Workers](/network/cloudflare-webrtc)** ★推奨 | Worker HTTPS + WebRTC P2P | **不要** | **可** | **無料**（Workers Free） | ポート開放なし・自宅 IP 非公開・クレカ不要。[クイックスタート](/quickstart) の標準方式 |
| **[方式 4: TURN リレー追加](/network/turn-relay)** | 方式 3（または 2）＋ TURN | **不要** | **可** | **無料〜**（月 1,000 GB 無料 / 自前 coturn） | 車載プレコネ回線等の Symmetric NAT で P2P が通らない場合に追加 |
| **[応用: VPS 中継 / 直接ホスト](/network/vps)** | HTTPS / WSS（TCP 443） | **不要** | **可** | 数百円〜/月 | NAT 相性ゼロ・従量課金なしで TCP 443 で 100% 確実に繋ぎたい方向け |

## 迷ったときの選び方（2 段階導入がおすすめ）

1. **まず [方式 3（WebRTC + Cloudflare Workers + STUN）](/network/cloudflare-webrtc) を無料・クレカなしで試す**
   - 自宅ルーターの設定変更が不要で、自宅 IP も外部に出ません。
   - 自宅回線が通常の光回線であれば、STUN のみで P2P 直結（`WebRTCリレー (P2P)`）できるケースが多くあります。
2. **車載プレコネ回線で P2P が通らない場合だけ [方式 4（TURN リレー追加）](/network/turn-relay) を足す**
   - Cloudflare Realtime TURN（月 1,000 GB 無料）または定額 VPS の `coturn` を追加することで、厳しい NAT 環境でも確実に中継できます。
3. **外部クラウドを一切使わず自宅内で完結させたい場合**
   - ルーターの 80 / 443 開放が可能なら **[方式 1（WebSocket 直結）](/network/selfhost-ws)** または **[方式 2（WebRTC 直結）](/network/selfhost-webrtc)**。
   - CGNAT 等で自宅ポート開放できない場合は **[VPS 中継（応用）](/network/vps)** を選択してください。

## 非推奨: Cloudflare Tunnel / Quick Tunnels について

::: danger Cloudflare Tunnel（Public Hostname）の常用非推奨
Cloudflare Tunnel（`cloudflared`）や Quick Tunnels（`*.trycloudflare.com`）は Cloudflare の CDN プロキシを経由して動画トラフィックを流す構造になるため、Cloudflare の CDN 利用規約（大容量動画配信制限）の対象となります（キャッシュ無効化でも回避できません）。日常運用には上記の方式 1〜4 または VPS 構成をご利用ください。
:::
