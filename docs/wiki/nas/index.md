---
title: NAS 別ガイド（TrueNAS / UGREEN / QNAP / Synology）
description: TrueNAS SCALE、UGREEN NASync、QNAP Container Station、Synology Container Manager / Portainer で Tesroid を動かすときの重要ポイントと最小 Compose 例です。
---

# NAS 別ガイド（TrueNAS / UGREEN / QNAP / Synology）

`x86_64`（Intel N100 / Celeron J4125 等）を搭載した NAS は 24 時間稼働と VAAPI ハードウェアエンコードの両立に最適です。

## 全 NAS 共通の 4 つの重要ポイント

1. **Cloudflare Worker のデプロイと TURN Key 作成は手元の PC で行う**: NAS の Docker GUI では `npx wrangler` を動かしにくいため、[方式 3（WebRTC + Cloudflare Workers + TURN）](/network/cloudflare-webrtc) を使う場合は手元の PC（Windows / macOS / Linux）で Worker をデプロイし、さらに Cloudflare ダッシュボードで TURN Key を作成して、控えた 7 つの環境変数を NAS へ貼り付けます（テスラ車載ブラウザでは TURN 必須・デバイス認証 ON 必須）。
2. **`shm_size: "1g"` を必ず設定する**: Docker の既定（64 MB）のままだと Chrome のタブが頻繁にクラッシュします（メモリ 8 GB 以上の NAS では `"2g"` へ増やしても問題ありません）。
3. **`WEBRTC_ICE_SERVERS` のクォートに注意**:
   - **GUI の Key / Value フォーム**: 外側の `'...'` を付けず `[{"urls":"stun:stun.l.google.com:19302"}]` をそのまま入力。
   - **Compose YAML に直書き**: YAML 構文エラー防止のためシングルクォートで囲む（`'[{"urls":"stun:stun.l.google.com:19302"}]'`）。
4. **Intel iGPU（VAAPI）のパススルー**: `/dev/dri:/dev/dri` をデバイス追加します（ドライバ `iHD` / `i965` は自動判定）。GPU なし NAS やエラー時は `devices:` を外すと自動で `libx264` にフォールバックします。

## 最小 Docker Compose YAML（方式 3: Cloudflare Workers + WebRTC + TURN 例）

Portainer / UGREEN Docker / QNAP Container Station / TrueNAS SCALE（Install via YAML）/ Synology Container Manager の Compose 画面にそのまま貼り付けられます。

```yaml
services:
  tesroid:
    image: ghcr.io/ranasgenoa/tesroid:latest
    platform: linux/amd64
    container_name: tesroid
    init: true
    restart: unless-stopped
    shm_size: "1g"
    ports:
      - "9001:8080"
    devices:
      - /dev/dri:/dev/dri
    environment:
      ENCODER_MODE: "auto"
      TRANSPORT_MODE: "webrtc"
      WEBRTC_SIGNALING_URL: "wss://<worker>.<subdomain>.workers.dev/_relay/connect"
      WEBRTC_RELAY_TOKEN: "<生成した 64 文字のトークン>"
      WEBRTC_ICE_SERVERS: '[{"urls":"stun:stun.l.google.com:19302"}]'
      WEBRTC_TURN_API_URL: "https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers"
      WEBRTC_TURN_API_TOKEN: "<TURN API Token>"
      WEBRTC_TURN_TTL_SECONDS: "3600"
    volumes:
      - tesroid-data:/data

volumes:
  tesroid-data:
```

## 機種別の補足

| NAS / 環境 | 推奨の構築手順・注意点 |
| :--- | :--- |
| **TrueNAS SCALE** | Apps ➔ Discover Apps ➔ **「Install via YAML」** で上記 YAML を登録。ホストディレクトリに永続化する場合は Dataset を作成して `/data` へマウント（初回 Chrome 取得後に権限エラーが出る場合は Dataset の所有者を確認）。 |
| **UGREEN NASync**（DXP2800 等） | Docker アプリ ➔ プロジェクト ➔ 作成 から上記 YAML を貼り付け。Intel N100 環境で VAAPI（`iHD`）720p@30fps 実機確認済み。 |
| **QNAP**（Container Station） | アプリケーション ➔ 作成 から上記 YAML を貼り付け。Celeron J4125 環境で VAAPI（`iHD`）実機確認済み。 |
| **Synology**（Container Manager） | プロジェクト ➔ 作成 から上記 YAML を登録。モデルによっては `/dev/dri` がない（AMD Ryzen 搭載機等）ため、その場合は `devices:` を削除して CPU（`libx264`）運用とします。 |

## PC / スマホ等の P2P 成立率を改善したい場合（`network_mode: host`）

テスラ車載ブラウザでは TURN リレーが必須ですが、PC やスマホ等からのアクセス時に NAS の仮想スイッチや Docker ブリッジで NAT が二重になり P2P 接続率が低い場合、`ports:` 行を削除して `network_mode: host` と `PORT: "9001"` を指定すると改善するケースがあります。
