---
title: "方式 2: WebRTC + 自宅ポート開放"
description: 自宅ポート開放（Caddy/Nginx）で HTTPS 公開しつつ、映像・音声のトランスポートに WebRTC DataChannel を使用する完全セルフホスト構成です。
---

# 方式 2: WebRTC + 自宅ポート開放（完全セルフホスト）

[方式 1（WebSocket + 自宅ポート開放）](/network/selfhost-ws) と同じ自宅リバースプロキシ（Caddy / Nginx）構成を使いながら、映像・音声・タッチ操作のトランスポートを **WebRTC DataChannel**（UDP/SCTP）へ切り替える構成です。

## 方式 1（WebSocket）との違い

- **メリット**: 携帯回線などパケットロスが起きやすい環境で、TCP ベースの WebSocket よりヘッドオブラインブロッキングの影響を受けにくいケースがあります。また `TRANSPORT_MODE=both` にしておけば、URL 末尾に `?transport=webrtc` を付けて WebSocket と WebRTC をいつでも比較できます。
- **注意点**: HTTPS 入口は自宅リバースプロキシ（ポート 443）を使いますが、WebRTC のメディア経路は STUN（および必要時 TURN）経由の UDP 通信になります。車載回線との相性で P2P が通らない場合は、[方式 4（TURN リレー追加）](/network/turn-relay) または [方式 1（WebSocket）](/network/selfhost-ws) を利用してください。

## 設定手順

1. まず [方式 1: WebSocket + 自宅ポート開放](/network/selfhost-ws) と同様に、Caddy または Nginx で自宅ドメインから Tesroid へ HTTPS 到達できるようにします。
2. Tesroid の `.env` に以下を設定してコンテナを再作成します。

```dotenv
# WebRTC 専用にする場合は webrtc、WebSocket と併用して試す場合は both
TRANSPORT_MODE=webrtc
WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
# ホスト上のプロキシ + network_mode: host は loopback、ブリッジ構成では ports を 127.0.0.1 限定にして true
TRUST_PROXY=loopback
```

3. ブラウザで公開 URL を開いて接続します（`TRANSPORT_MODE=both` の場合は、URL 末尾に `?transport=webrtc` を付けて WebRTC 接続を指定します）。
4. 映像表示後、設定 ➔ **「品質統計」** タブで **`WebRTC直結 (P2P)`** と表示されれば成功です。

::: tip プレコネ回線で繋がらない場合
自宅 Wi-Fi では `WebRTC直結 (P2P)` で繋がるのに車載プレコネ回線で繋がらない場合は、① `TRANSPORT_MODE=ws`（方式 1）に戻すか、② [方式 4（TURN リレー追加）](/network/turn-relay) を追加してください。
:::
