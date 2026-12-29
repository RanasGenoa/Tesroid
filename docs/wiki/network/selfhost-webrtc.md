---
title: "方式 2: WebRTC + 自宅ポート開放"
description: 自宅ポート開放（Caddy/Nginx）で HTTPS 公開しつつ、映像・音声のトランスポートに WebRTC DataChannel を使用する完全セルフホスト構成です。
---

# 方式 2: WebRTC + 自宅ポート開放（完全セルフホスト）

[方式 1（WebSocket + 自宅ポート開放）](/network/selfhost-ws) と同じ自宅リバースプロキシ（Caddy / Nginx）構成を使いながら、映像・音声・タッチ操作のトランスポートを **WebRTC DataChannel**（UDP/SCTP）へ切り替える構成です。

## 方式 1（WebSocket）との違い

- **メリット**: 携帯回線などパケットロスが起きやすい環境で、TCP ベースの WebSocket よりヘッドオブラインブロッキングの影響を受けにくいケースがあります。また `TRANSPORT_MODE=both` にしておけば、URL 末尾に `?transport=webrtc` を付けて WebSocket と WebRTC をいつでも比較できます。
- **注意点**: HTTPS 入口は自宅リバースプロキシ（ポート 443）を使いますが、WebRTC のメディア経路は STUN / TURN 経由の UDP 通信になります。テスラ車載ブラウザでは固定回線 Wi-Fi を含め P2P 直結が通らないケースがあるため、車載利用時は **[方式 4（TURN リレー）](/network/turn-relay)** の併用が必須です。TURN なしの完全セルフホストをご希望の場合は **[方式 1（WebSocket）](/network/selfhost-ws)** を利用してください。

## 設定手順

1. まず [方式 1: WebSocket + 自宅ポート開放](/network/selfhost-ws) と同様に、Caddy または Nginx で自宅ドメインから Tesroid へ HTTPS 到達できるようにします。
2. Tesroid の `.env` に以下を設定してコンテナを再作成します。

```dotenv
# WebRTC 専用にする場合は webrtc、WebSocket と併用して試す場合は both
TRANSPORT_MODE=webrtc
WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
# テスラ車載利用時は TURN 設定＋デバイス認証 ON が必須（自前 coturn を使う場合は WEBRTC_ICE_SERVERS へ記載）
WEBRTC_TURN_API_URL=https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers
WEBRTC_TURN_API_TOKEN=<TURN API Token>
WEBRTC_TURN_TTL_SECONDS=3600
# ホスト上のプロキシ + network_mode: host は loopback、ブリッジ構成では ports を 127.0.0.1 限定にして true
TRUST_PROXY=loopback
```

3. ブラウザで公開 URL を開き、初期 PIN 設定と **デバイス認証 ON（TURN 利用に必須）** を完了します（`TRANSPORT_MODE=both` の場合は、URL 末尾に `?transport=webrtc` を付けて WebRTC 接続を指定します）。
4. 映像表示後、設定 ➔ **「品質統計」** タブで接続状況を確認します（テスラ車載ブラウザでは TURN 併用時 **`WebRTC直結 (TURN)`**、PC 等 P2P 可能な環境では **`WebRTC直結 (P2P)`** と表示されます）。

::: tip テスラ車載ブラウザで繋がらない場合
テスラ車載ブラウザは固定回線 Wi-Fi を含め P2P が通らない場合があるため、① **[方式 4（TURN リレー）](/network/turn-relay)** を設定する、または ② TURN 不要な **`TRANSPORT_MODE=ws`（[方式 1](/network/selfhost-ws)）** を利用してください。
:::
