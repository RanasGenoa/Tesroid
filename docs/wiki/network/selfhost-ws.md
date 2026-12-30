---
title: "方式 1: WebSocket + 自宅ポート開放"
description: 自宅ルーターのポート 80/443 を開放し、Caddy または Nginx のリバースプロキシ経由で WebSocket 直結する完全セルフホスト構成です。
---

# 方式 1: WebSocket + 自宅ポート開放（完全セルフホスト）

外部クラウドサービス（Cloudflare 等）を一切使わず、自宅ルーターのポート 80 / 443 を開放して **Caddy** または **Nginx** で HTTPS（WSS）化する、最もシンプルな 100% セルフホスト構成です。

## 前提条件と注意点

- 自宅回線で **グローバル IPv4（または IPv6）に対してポート 80 / 443 の開放** ができること（CGNAT 回線では不可 → [方式 3](/network/cloudflare-webrtc) または [VPS 中継](/network/vps) を選択）。
- 独自ドメイン、または無料 DDNS（DuckDNS 等）を取得し、自宅のグローバル IP へ DNS レコードを向けること。
- **Cloudflare DNS を併用する場合**: 必ずプロキシ設定を **OFF（灰色の雲: DNS only）** にしてください（オレンジの雲にすると Cloudflare CDN 経由の動画配信となり規約制限の対象になります）。
- 自宅グローバル IP が DNS に公開されるため、サブドメインは推測されにくい名称にし、**[デバイス認証 ON](/usage/device-auth)** を併用することを推奨します。

## Tesroid 側の `.env` 設定

```dotenv
TRANSPORT_MODE=ws
TESROID_PORT=9001
# ホスト上のリバースプロキシ + network_mode: host の場合: loopback
# デフォルトのブリッジ構成（ports: "127.0.0.1:9001:8080"）で接続元が Docker ブリッジ IP になる場合: true
TRUST_PROXY=loopback
```

::: warning `TRUST_PROXY` とポート公開の注意
Docker のデフォルトブリッジ構成では、ホスト上の Caddy / Nginx からの接続元 IP は `127.0.0.1` ではなく `<Docker ブリッジゲートウェイ IP>` になります。この場合 `TRUST_PROXY=loopback` は一致しないため、Compose の `ports:` を `"127.0.0.1:9001:8080"` に制限（またはファイアウォールで外部からの `9001` を遮断）した上で `TRUST_PROXY=true` を設定してください。
:::

## リバースプロキシ設定例

### Caddy（おすすめ・Let's Encrypt 自動更新）

`Caddyfile` に数行書くだけで HTTPS 証明書が自動取得・自動更新され、WebSocket も追加設定なしで透過します。

```text
<your-subdomain>.your-domain.com {
    reverse_proxy 127.0.0.1:9001 {
        flush_interval -1
    }
}
```

### Nginx（低遅延設定が必須）

Nginx はデフォルトでレスポンスをバッファリングするため、`proxy_buffering off;` と WebSocket アップグレードヘッダーが必須です。

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl http2;
    server_name <your-subdomain>.your-domain.com;

    ssl_certificate     /etc/letsencrypt/live/<your-subdomain>.your-domain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/<your-subdomain>.your-domain.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:9001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }
}
```

## 接続確認

1. ブラウザで `https://<your-subdomain>.your-domain.com` を開き、鍵マーク（公的 CA 証明書）と初期 PIN 設定画面が出ることを確認します。
2. 映像表示後、設定 ➔ **「品質統計」** タブで **`WebSocket直結`** と表示されれば完了です。
