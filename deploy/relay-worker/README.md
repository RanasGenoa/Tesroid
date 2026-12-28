# Tesroid BYO External Relay Worker（任意アドオン・参考テンプレート）

Tesroid の **選択式 WebRTC トランスポート（Plan 010 Phase 3）** 向けに、**自宅ルーターのポート開放ゼロ・自宅グローバル IP 非公開・Cloudflare CDN 規約非抵触** を実現するための、利用者自身のアカウントへデプロイする薄い BYO（Bring Your Own）リレーテンプレートです。

> [!NOTE]
> - Tesroid プロジェクト公式の共有リレー／共有 TURN サーバーは提供していません（完全 BYO 原則）。
> - 本 Worker が中継するのは **フロントエンド HTML/JS・認証・ペアリング・WebRTC シグナリング（数 KB の軽量 HTTPS RPC）のみ** です。映像・音声ストリームは承認後の **P2P WebRTC DataChannel** で直接やり取りされ、本 Worker を一切通過しません。
> - Durable Object は **WebSocket Hibernation API** を採用しているため、通信していないアイドル時の稼働時間（GB-秒）消費を抑え、Cloudflare Workers Free プランでも余裕をもって 24 時間常時運用できます。

## 動作アーキテクチャ

```text
[ Tesla 車載ブラウザ ]
   ├──(1) HTTPS: 画面表示・デバイス認証・PIN・POST /api/webrtc/signal
   │        ▼
   │  [ あなたの Cloudflare Worker + Durable Object (本テンプレート) ]
   │        ▲  (外向き WSS: Authorization: Bearer <WEBRTC_RELAY_TOKEN>)
   │  [ 自宅 Tesroid (app.inject() へ透過注入・ポート開放不要) ]
   │
   └──(2) 認証通過後: P2P WebRTC DataChannel（映像・音声・タッチ直結 / 必要時 BYO-TURN）
```

## デプロイ手順（Cloudflare Workers + Durable Objects）

1. **共有シークレット（`WEBRTC_RELAY_TOKEN`）を生成**
   ```bash
   openssl rand -hex 32
   ```
2. **Cloudflare へログインし、Worker をデプロイしてからシークレットを登録**
   ```bash
   cd deploy/relay-worker
   npx wrangler login
   npx wrangler deploy
   npx wrangler secret put WEBRTC_RELAY_TOKEN
   ```
   `WEBRTC_RELAY_TOKEN` 未設定の初回デプロイ直後は `503`（fail-closed）で安全に拒否されます。デプロイ後に発行されたホスト名（例: `tesroid-relay-worker.<your-subdomain>.workers.dev`、または任意の Custom Domain）を控えます。
3. **自宅 Tesroid の `.env` に設定して再起動**
   ```dotenv
   TRANSPORT_MODE=webrtc
   WEBRTC_SIGNALING_URL=wss://<your-worker-host>/_relay/connect
   WEBRTC_RELAY_TOKEN=<手順 1 で生成した同じシークレット>

   # 任意: 厳格な Symmetric NAT / CGNAT 環境で P2P 直結できない場合のみ BYO-TURN を設定
   # WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
   ```
   - `WEBRTC_SIGNALING_URL` と `WEBRTC_RELAY_TOKEN` のどちらかが欠けている場合、自宅 Tesroid は fail-closed により外向き接続を開始しません。
   - `TRANSPORT_MODE=both` にすると、LAN / 直結時の WebSocket と外部リレー経由の WebRTC（`?transport=webrtc`）を併用できます。外部リレー経由のみで運用する場合は `TRANSPORT_MODE=webrtc` を推奨します。

## セキュリティ運用上の推奨事項

- **デバイス認証ゲートを有効化**: `enabled: true` にしておくと、未承認の端末が Worker URL へアクセスしても自宅 Tesroid が `401` で即時遮断し、Answer SDP（ICE candidate＝自宅 IP）を一切返却しません。
- **シークレットの取り扱い**: `WEBRTC_RELAY_TOKEN` を `wrangler.toml` や Git にコミットしないでください。
