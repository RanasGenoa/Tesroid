# クイックスタート（ここだけ見れば OK）

**ビルド不要・自宅ルーターのポート開放不要・自宅 IP 非公開・無料枠（クレカ不要）** で始められる **方式 3（WebRTC + Cloudflare Workers + STUN）** を使い、**Linux / NAS（Docker GUI）/ Windows** の 3 環境別に最短でテスラ車載ブラウザへ接続する手順です。

> [!TIP]
> **他のネットワーク方式を使いたい場合**（全 4 方式 ＋ VPS 応用）:
> - **方式 1**: WebSocket + 自宅ポート開放（完全セルフホスト）➔ [docs/wiki/network/selfhost-ws.md](wiki/network/selfhost-ws.md)
> - **方式 2**: WebRTC + 自宅ポート開放（完全セルフホスト）➔ [docs/wiki/network/selfhost-webrtc.md](wiki/network/selfhost-webrtc.md)
> - **方式 3**: WebRTC + Cloudflare Workers（本ページの標準構成）➔ 詳細: [docs/CLOUDFLARE_WEBRTC_GUIDE.md](CLOUDFLARE_WEBRTC_GUIDE.md)
> - **方式 4**: P2P 不可時の TURN リレー追加 ➔ [docs/wiki/network/turn-relay.md](wiki/network/turn-relay.md)
> - **比較・VPS 応用**: [docs/wiki/network/index.md](wiki/network/index.md) / [docs/NETWORK.md](NETWORK.md)

---

## 事前に用意するもの

1. **サーバー側（`x86_64` のみ）**: Linux / Docker 対応 NAS / Windows 10・11（Docker Desktop + WSL2）。メモリ 2 GB 以上推奨。
2. **手元の PC（初回 Worker デプロイ用）**: Windows / macOS / Linux のいずれかで **Node.js 22 LTS 以上**（最低 18+）が動く環境（`git` 不要）。
3. **Cloudflare 無料アカウント**: [dash.cloudflare.com](https://dash.cloudflare.com/)（Workers Free プランのみならクレカ登録不要）。

---

## Step 1: Cloudflare Worker をデプロイする（全環境共通・手元の PC）

1. **リポジトリの取得（`git` 不要でも OK）**:
   - GitHub 右上 **「Code」➔「Download ZIP」** で展開し、`deploy/relay-worker` フォルダを開きます（`git clone https://github.com/RanasGenoa/Tesroid.git` でも可）。
2. **共有シークレット（`WEBRTC_RELAY_TOKEN`）を生成してメモへ控える**:
   - **macOS / Linux**:
     ```bash
     openssl rand -hex 32
     ```
   - **Windows (PowerShell)**:
     ```powershell
     $bytes = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes); ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
     ```
3. **`deploy/relay-worker` でログイン・デプロイ・シークレット登録を順に実行**:
   ```bash
   cd deploy/relay-worker
   npx wrangler login
   npx wrangler deploy
   npx wrangler secret put WEBRTC_RELAY_TOKEN
   ```
   > [!IMPORTANT]
   > - 初回 `npx wrangler deploy` で `workers.dev` サブドメインを聞かれたら、`y/n` ではなく **推測されにくい任意の英数字名** を入力してください（無料・独自ドメイン不要）。
   > - `cf` CLI の案内が出ても `npx wrangler` のままで問題ありません。
   > - `npx wrangler secret put WEBRTC_RELAY_TOKEN` は初回 `deploy` 後に実行し、手順 2 の 64 文字トークンを貼り付けます。
4. **表示された URL から 2 つを控える**:
   - **ブラウザで開く URL**: `https://<worker>.<subdomain>.workers.dev`
   - **サーバー側 `WEBRTC_SIGNALING_URL`**: `wss://<worker>.<subdomain>.workers.dev/_relay/connect`

---

## Step 2: 実行環境を選んで Tesroid を起動する

お使いの環境（**A: Linux / B: NAS / C: Windows**）のセクションだけ実施してください。

### A. Linux（Ubuntu / Debian / ミニ PC）

1. Intel / AMD GPU を使う場合は `/dev/dri` とユーザー権限を確認します（NVIDIA GPU は NVIDIA Container Toolkit を事前導入）：
   ```bash
   ls -la /dev/dri
   sudo usermod -aG render,video,docker "$USER"
   # 権限反映のため一度ログアウト＆再ログイン
   ```
2. `docker-compose.yml` があるフォルダに `.env` を作成します（`COMPOSE_PROFILES` は Intel/AMD=`vaapi`、NVIDIA=`nvidia`、GPU なし=`cpu`）：
   ```bash
   cat <<'EOF' > .env
   COMPOSE_PROFILES=vaapi
   TESROID_PORT=9001
   ENCODER_MODE=auto
   TRANSPORT_MODE=webrtc
   WEBRTC_SIGNALING_URL=wss://<worker>.<subdomain>.workers.dev/_relay/connect
   WEBRTC_RELAY_TOKEN=<Step 1 の 64 文字トークン>
   WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
   EOF
   chmod 600 .env
   ```
3. 起動してヘルスチェックを確認します（初回のみ Chrome 自動取得に 1〜2 分かかります）：
   ```bash
   docker compose up -d
   curl -s http://127.0.0.1:9001/api/health
   ```

### B. NAS（TrueNAS SCALE / UGREEN / QNAP / Synology）

NAS の Docker GUI（Install via YAML / Compose / Container Station / Portainer）で新規プロジェクトを作成し、以下を貼り付けます（Intel iGPU 非搭載 NAS は `devices:` を削除）。機種別の詳細は [docs/wiki/nas/index.md](wiki/nas/index.md) を参照してください。

```yaml
services:
  tesroid:
    image: ghcr.io/ranasgenoa/tesroid:latest
    container_name: tesroid
    restart: unless-stopped
    shm_size: "2gb"
    ports:
      - "9001:8080"
    devices:
      - /dev/dri:/dev/dri
    environment:
      ENCODER_MODE: "auto"
      TRANSPORT_MODE: "webrtc"
      WEBRTC_SIGNALING_URL: "wss://<worker>.<subdomain>.workers.dev/_relay/connect"
      WEBRTC_RELAY_TOKEN: "<Step 1 の 64 文字トークン>"
      WEBRTC_ICE_SERVERS: '[{"urls":"stun:stun.l.google.com:19302"}]'
    volumes:
      - tesroid_data:/data

volumes:
  tesroid_data:
```

> [!TIP]
> GUI の Key / Value フォームに個別入力する場合、`WEBRTC_ICE_SERVERS` の Value 欄には外側の `'...'` を付けず `[{"urls":"stun:stun.l.google.com:19302"}]` と入力してください。

### C. Windows 10 / 11（Docker Desktop for Windows）

> [!NOTE]
> Windows PC はスリープや Windows Update で切断されやすいため、24 時間常時運用には Linux / NAS を推奨します。

1. PowerShell で Docker Desktop の WSL2 バックエンドが有効か確認します（NVIDIA GPU 利用時は最新ドライバ＋`docker run --rm --gpus all ubuntu:24.04 nvidia-smi` を確認し、`COMPOSE_PROFILES=nvidia` に変更）：
   ```powershell
   docker info --format "{{.OSType}} / {{.KernelVersion}}"
   ```
2. `docker-compose.yml` があるフォルダで BOM なし UTF-8 の `.env` を作成します：
   ```powershell
   $envText = @"
   COMPOSE_PROFILES=cpu
   TESROID_PORT=9001
   ENCODER_MODE=auto
   TRANSPORT_MODE=webrtc
   WEBRTC_SIGNALING_URL=wss://<worker>.<subdomain>.workers.dev/_relay/connect
   WEBRTC_RELAY_TOKEN=<Step 1 の 64 文字トークン>
   WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
   "@ -replace "`r`n", "`n"
   [System.IO.File]::WriteAllText((Join-Path (Get-Location) ".env"), ($envText.TrimEnd() + "`n"), (New-Object System.Text.UTF8Encoding($false)))
   ```
3. 起動してヘルスチェックを確認します：
   ```powershell
   docker compose up -d
   curl.exe -s http://127.0.0.1:9001/api/health
   ```

---

## Step 3: 初回 PIN 設定・デバイス認証 ON・テスラ接続

1. 手元の PC / スマホで `https://<worker>.<subdomain>.workers.dev` を開き、**半角数字 4〜8 桁の PIN** と基本設定を完了します。
2. 設定・管理コンソール ➔ **「一般・配信」** タブから **デバイス認証を ON** にし、管理用スマホの標準ブラウザで招待 QR を登録して `/pair/admin/` をブックマーク保存します（詳細: [docs/wiki/usage/device-auth.md](wiki/usage/device-auth.md)）。
3. テスラ車載ブラウザで同じ URL を開き、管理用スマホで承認して接続します。
4. 映像が映ったら、HUD 右端の歯車アイコン ➔ **「品質統計」** タブで **`WebRTCリレー (P2P)`** と表示されれば導入完了です。

> [!WARNING]
> **プレコネ回線で「接続中」から進まない場合**:
> 携帯回線と自宅回線の NAT 相性（Symmetric NAT 等）で P2P が通らない場合のみ、**[方式 4: TURN リレー追加（docs/wiki/network/turn-relay.md）](wiki/network/turn-relay.md)** に沿って Cloudflare Realtime TURN（月 1,000 GB 無料）または自前 `coturn` を追加してください。

---

## アップデート方法

```bash
docker compose pull
docker compose up -d --remove-orphans
```

---

## 次のステップ（オンラインヘルプ Wiki）

- **車載操作・HUD・お気に入り・Google ログイン**: [docs/wiki/usage/index.md](wiki/usage/index.md)
- **4 つのネットワーク方式の比較**: [docs/wiki/network/index.md](wiki/network/index.md)
- **環境変数リファレンス**: [docs/wiki/reference/env.md](wiki/reference/env.md)
- **品質統計・トラブルシューティング**: [docs/wiki/reference/troubleshooting.md](wiki/reference/troubleshooting.md)
