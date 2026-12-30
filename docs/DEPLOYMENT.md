# Tesroid デプロイメント & 運用ガイド（高度な設定・保守）

本書は、Tesroid システムを **ローカルビルド構成・NAS 環境（TrueNAS SCALE 等）・日常運用／保守** でデプロイ・管理するための詳細ガイドです。

> [!TIP]
> **初めて導入される方へ（かんたんセットアップ）**:
> 公開済みイメージ（`docker-compose.yml`）を使ってビルド不要で導入・起動する手順は **[かんたん導入ガイド (docs/QUICKSTART.md)](QUICKSTART.md)** をご覧ください。

> [!NOTE]
> リバースプロキシ（Caddy / Nginx / VPS）等のネットワーク公開手順は [docs/NETWORK.md](NETWORK.md) をご参照ください。

---

## 1. 動作要件とプロファイル選択

CPU アーキテクチャ・OS・GPU 別の対応表は **[README.md の動作要件](../README.md#動作要件)** を参照してください。

Tesroid は単一の [`docker-compose.yml`](../docker-compose.yml) に 3 つのプロファイル（`vaapi` / `nvidia` / `cpu`）を備え、全環境で `ENCODER_MODE=auto` を既定とします：
- **`vaapi`**（Linux Intel / AMD）: `/dev/dri` をマウントして VAAPI（`iHD` / `i965` / `radeonsi`）を自動選択
- **`nvidia`**（Linux + NVIDIA Container Toolkit / Windows Docker Desktop WSL2）: `h264_nvenc` を優先試行し、失敗時は `libx264` へ自動降格（NVIDIA 環境の事前準備と疎通確認は [README.md](../README.md#nvidia-gpu-を使用する場合の事前準備) を参照）
- **`cpu`**（Windows 非 NVIDIA / GPU なし VPS）: デバイス指定なしで `libx264` ソフトウェアエンコードを使用

---

## 2. ローカルビルドによるデプロイ（開発者・カスタマイズ向け）

ビルド不要の最短導入（公開済みイメージの起動〜HTTPS 公開）は **[docs/QUICKSTART.md](QUICKSTART.md)** に一本化しています。ここではソースコードからイメージをローカルビルドする手順を説明します。

1. **リポジトリのクローン**:
   ```bash
   git clone https://github.com/RanasGenoa/Tesroid.git
   cd Tesroid
   ```
2. **環境変数の準備 (`.env`)**:
   ```bash
   cp .env.example .env
   ```
   `.env` 内の `COMPOSE_PROFILES` を環境に合わせて設定してください（`vaapi` / `nvidia` / `cpu`）。主要な変数：
   - `COMPOSE_PROFILES`: `cpu`（既定）/ `vaapi` / `nvidia`
   - `TESROID_PORT`: ホスト公開ポート（既定 `9001`） / `PORT`: コンテナ内待受ポート（既定 `8080`）
   - `DATA_DIR`: 永続データディレクトリ（既定 `/data`）
   - `DISPLAY` / `LOCALE` / `TZ`: 仮想画面・ロケール・タイムゾーン（既定 `:99` / `ja-JP` / `Asia/Tokyo`）
   - `ENCODER_MODE`: `auto`（既定）/ `nvenc` / `vaapi` / `software`
   - `VAAPI_DEVICE` / `LIBVA_DRIVER_NAME`: 空欄または `auto` で自動判定
   - `TUNNEL_TOKEN`: Cloudflare Tunnel トークン（非推奨・検証/互換用。詳細は [docs/NETWORK.md](NETWORK.md)）
   - `TESROID_LOG_DIR`: 構造化イベントログの日次 JSONL 保存先ディレクトリ（例: `/data/logs`、未指定・空欄時は無効、14 日保持）
   - `TRUST_PROXY`: 認証 IP レート制限用の実クライアント IP 解決モード（`false` [既定] / `loopback` / `true`。詳細は [docs/NETWORK.md](NETWORK.md)）
   - `ALLOW_FILE_URL`: マウントしたローカルメディア等の `file://` URL 許可（`true` / `false`、既定 `false`）
   - `BUFFER_HOLD_EXPIRE_MINUTES`: Buffer-Hold 有効期限（分・既定 `10`）
   - `TRANSPORT_MODE`: トランスポート方式（`ws` [既定・100% セルフホスト] / `webrtc` / `both`）
   - `WEBRTC_SIGNALING_URL` / `WEBRTC_RELAY_TOKEN` / `WEBRTC_ICE_SERVERS` / `WEBRTC_TURN_API_URL` / `WEBRTC_TURN_API_TOKEN` / `WEBRTC_TURN_TTL_SECONDS`: ポート開放不要の BYO 外部リレー + WebRTC / 時限 TURN 設定（詳細は [docs/CLOUDFLARE_WEBRTC_GUIDE.md](CLOUDFLARE_WEBRTC_GUIDE.md)）
3. **ローカルイメージのビルドと起動**:
   ```bash
   # Chrome 同梱イメージをローカルビルド（パブリックレジストリへの再配布は禁止）
   docker build --platform linux/amd64 --build-arg INSTALL_CHROME=true -t ghcr.io/ranasgenoa/tesroid:latest .

   # 設定した COMPOSE_PROFILES で起動
   docker compose up -d
   ```
4. **動作確認**:
   ```bash
   curl -s http://127.0.0.1:9001/api/health
   docker compose logs -f
   ```
   起動後、リバースプロキシ経由（またはローカル検証プロキシ `npm run proxy`）でアクセスし、初期 PIN コード（半角数字 4〜8 桁）を登録してください。

### ARM64 で CPU 版をローカルビルドする場合

ARM64 ホストでは上記の手順 3 の代わりに、リポジトリ直下で以下を実行します。公開イメージと自動インストーラーは amd64 向けです。GPU 支援や個別のボードでの性能は対象外です。

```bash
docker build --platform linux/arm64 -t tesroid:local-arm64 .
docker run -d --name tesroid-arm64 --platform linux/arm64 --shm-size=1g \
  -p 127.0.0.1:9001:8080 -v tesroid-arm64-data:/data \
  -e ENCODER_MODE=software tesroid:local-arm64
```

初回起動時に ARM64 版の Google Chrome を取得します。ログは `docker logs -f tesroid-arm64`、動作確認は `http://127.0.0.1:9001/api/health` で行います。この例はローカル限定で、Compose の `.env` は読み込みません。

---

## 3. NAS 環境（UGREEN / QNAP / TrueNAS SCALE 等）でのデプロイ

### 3-1. GUI Docker 管理（Docker アプリ対応の x86_64 NAS / Portainer 等・ビルド不要）

x86_64 CPU を搭載し、Docker アプリ（Docker Compose）に対応した NAS（UGREEN / QNAP / Synology 等）の GUI から Compose YAML を貼り付けて運用する手順です。公開済みイメージ（`ghcr.io/ranasgenoa/tesroid:latest`）を使うため、NAS 上でのビルドは不要です。

> [!IMPORTANT]
> **統合版 `docker-compose.yml` をそのまま貼る場合の注意点**:
> リポジトリの [`docker-compose.yml`](../docker-compose.yml) は全サービスが `profiles:` で制御されているため、環境変数（または `.env`）に **`COMPOSE_PROFILES=vaapi`** を設定せずに起動すると `no service selected` エラーになります。

NAS の Docker GUI が `profiles:` に対応していない場合や、最小構成でシンプルに貼り付けたい場合は、以下の単一サービス YAML をそのまま使用できます（Intel / AMD GPU 搭載 NAS 向け）：

```yaml
services:
  tesroid:
    image: ghcr.io/ranasgenoa/tesroid:latest
    platform: linux/amd64
    container_name: tesroid
    init: true
    shm_size: "1g"
    restart: unless-stopped
    ports:
      - "9001:8080"
    devices:
      - "/dev/dri:/dev/dri"
    volumes:
      - tesroid-data:/data
    environment:
      PORT: "8080"
      DATA_DIR: "/data"
      DISPLAY: ":99"
      LOCALE: "ja-JP"
      TZ: "Asia/Tokyo"
      ENCODER_MODE: "auto"
      # TUNNEL_TOKEN: "" # 非推奨・検証用（Cloudflare CDN 規約制限あり。docs/NETWORK.md 参照）
      # TESROID_LOG_DIR: "" # 例: "/data/logs"（UTC 日次 JSONL・14 日保持）
      # TRUST_PROXY: "false" # Caddy/Nginx 配下では loopback または true（docs/NETWORK.md 参照）
      # --- ポート開放ゼロ・Cloudflare Workers + WebRTC + TURN（方式 3 / 4。テスラ車載利用時は TURN + デバイス認証 ON が必須）--- # docs/CLOUDFLARE_WEBRTC_GUIDE.md 参照
      # TRANSPORT_MODE: "webrtc"
      # WEBRTC_SIGNALING_URL: "wss://<your-worker>.<your-subdomain>.workers.dev/_relay/connect"
      # WEBRTC_RELAY_TOKEN: "<生成した 64 文字トークン>"
      # WEBRTC_ICE_SERVERS: '[{"urls":"stun:stun.l.google.com:19302"}]'
      # WEBRTC_TURN_API_URL: "https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers"
      # WEBRTC_TURN_API_TOKEN: "<TURN API Token>"
      # WEBRTC_TURN_TTL_SECONDS: "3600"
      ALLOW_FILE_URL: "false"
      TINI_KILL_PROCESS_GROUP: "1"

volumes:
  tesroid-data:
```

> [!TIP]
> - Intel / AMD GPU 内蔵の x86_64 NAS では、`/dev/dri` を渡すだけで `ENCODER_MODE=auto` により VAAPI が自動選択されます。
> - **NAS でポート開放なし・自宅 IP 非公開（Cloudflare Workers + WebRTC + TURN）を使う場合**: 手元の PC で TURN Key を作成し、`deploy/relay-worker/setup.mjs` で Worker をデプロイして生成した 7 変数を上記へ転記します（テスラ車載ブラウザは固定 Wi-Fi を含め P2P 不可のため **TURN 設定とデバイス認証 ON が必須**）。GUI の Key/Value 欄へ `WEBRTC_ICE_SERVERS` を貼るときは外側のクォートを付けず JSON そのまま（`[{"urls":"..."}]`）入力してください（YAML 直書き時はシングルクォートで囲む）。なお、PC / スマホ等の P2P 成立率を改善したい場合は `network_mode: host`（`ports:` は外す）も有効です。詳しくは **[docs/CLOUDFLARE_WEBRTC_GUIDE.md](CLOUDFLARE_WEBRTC_GUIDE.md)** を参照してください。
> - 自前のリバースプロキシ（Caddy / Nginx）と同じ NAS 上で動かして TeslaMate 等の既存コンテナとネットワーク分離したい場合は、[docs/NETWORK.md のセキュリティ分離構成](NETWORK.md#セキュリティ分離構成の例ddns--専用-caddy--専用-docker-ネットワーク) も参照してください。

### 3-2. TrueNAS SCALE Custom App（ローカルビルド）でのデプロイ

TrueNAS SCALE の Custom App としてホスト上でビルドして運用する場合の手順です。

#### 1. イメージのローカルビルド
SSH 等で NAS ホスト上でイメージをビルドします（Google Chrome の再配布規約により、ホスト上で直接ビルドします）：
```bash
git clone https://github.com/RanasGenoa/Tesroid.git /opt/tesroid
cd /opt/tesroid
docker build -t tesroid-tesroid:latest .
```

#### 2. TrueNAS SCALE WebUI での Custom App 登録例
1. TrueNAS WebUI ➔ **Apps** ➔ **Discover Apps** ➔ **Custom App** を選択。
2. **Application Name**: `tesroid`
3. **Image Repository**: `tesroid-tesroid` / **Tag**: `latest`
4. **Port Forwarding**: Host Port `9001` ➔ Container Port `8080` (TCP)
5. **Storage (Host Path Volume)**: ホスト上の任意のデータセットパス（例: `/mnt/<POOL>/tesroid-data`）➔ Container Path `/data`
6. **GPU Passthrough**: `/dev/dri` デバイスパススルーを有効化。

### 3-3. ローカルメディア再生（`ALLOW_FILE_URL=true`）の安全な設定例

NAS やホストに保存したローカル動画（`.mp4` 等）や自作の連続再生用 HTML プレイヤーを Tesroid のお気に入り・アドレスバーから `file://` スキームで開くためのオプトイン機能です（既定はセキュリティ保護のため `false`）。

1. **環境変数と読み取り専用マウントを設定**:
   `.env` に `ALLOW_FILE_URL=true` を設定し、`docker-compose.yml`（または `docker-compose.override.yml`）の `volumes:` に **再生用フォルダだけを読み取り専用（`:ro`）で追加** します：
   ```yaml
   volumes:
     - tesroid-data:/data
     - /mnt/media/videos:/media/videos:ro
   ```
2. **Tesroid の設定画面（ブラウザタブ）から URL を登録**:
   `ALLOW_FILE_URL=true` で起動すると、直接 URL 移動欄およびお気に入り登録欄でコンテナ内パス（`file` スキームで `/media/videos/player.html` 等）を受け付けるようになります。

> [!CAUTION]
> - **最小権限マウントを徹底してください**: ルート（`/`）や他のサービスの設定ディレクトリ・個人フォルダなど不要な範囲をマウントしないでください。マウント対象は再生専用フォルダのみ・`:ro`（読み取り専用）に限定することを強く推奨します。
> - **自作 HTML で JavaScript（`fetch` 等）を使う場合**: ブラウザの仕様上、`file://` スキームでは CORS 制限により一部スクリプトが動作しない場合があります。高度な HTML プレイヤーを動かす場合は、LAN 内に軽量な Nginx コンテナ等を立てて HTTP で配信し、Tesroid からそのローカル URL を開く構成をおすすめします。

---

## 4. リモートホスト・NAS 上での更新 & 再デプロイ手順

コードの更新や機能拡張を本番環境へ反映させる手順です。

### ビルド不要イメージ (GHCR) 環境の更新

```bash
docker compose pull
docker compose up -d --remove-orphans
```

### ローカルビルド環境の更新
```bash
# 1. リモートホスト上のソースコードを最新化
cd /opt/tesroid
git pull origin main

# 2. コンテナイメージの再ビルド & バックグラウンド再起動
docker build --build-arg INSTALL_CHROME=true -t ghcr.io/ranasgenoa/tesroid:latest .
docker compose up -d --remove-orphans

# 3. 動作ログの確認
docker compose logs -f --tail 30
```

### 旧 Compose ファイル構成からの移行（既存 V2 ユーザー向け）

以前の `docker-compose.prebuilt.yml` / `docker-compose.nvidia.yml` / `docker-compose.windows.yml`（または単一 `tesroid` サービス時代の `docker-compose.yml`）から最新の統合 `docker-compose.yml` へ更新する場合は、以下の点にご注意ください：

1. **既存 `.env` への `COMPOSE_PROFILES` 追記（必須）**:
   統合後の `docker-compose.yml` は全サービス（`tesroid-cpu` / `tesroid-vaapi` / `tesroid-nvidia`）がプロファイル制御されているため、`.env` に `COMPOSE_PROFILES` が無い状態で `docker compose up -d` を実行すると `no service selected` になります。既存の `.env` に環境に応じた行を追記してください（`-f docker-compose.*.yml` 指定は不要になります）：
   - Linux（Intel / AMD）: `COMPOSE_PROFILES=vaapi`
   - Linux / Windows Docker Desktop（NVIDIA GPU）: `COMPOSE_PROFILES=nvidia`
   - Windows（非 NVIDIA）/ GPU なし VPS: `COMPOSE_PROFILES=cpu`（旧 `docker-compose.windows.yml` の `/dev/dxg`・`LIBVA_DRIVER_NAME=d3d12` 構成は標準構成から除外され、`cpu` プロファイルへ統合されました）
2. **旧コンテナのクリーンな置き換え**:
   更新時は `docker compose up -d --remove-orphans`（または事前に `docker compose down`）を実行してください。旧サービス名 `tesroid` のコンテナ（`<project>-tesroid-1` 等）が残ったまま新プロファイルを起動すると、ポート `9001` や `container_name: tesroid` が競合します。後から `COMPOSE_PROFILES` を切り替える場合も同様に `--remove-orphans` を付けて実行してください。
3. **永続データの保持**:
   名前付きボリューム `tesroid-data`（`/data`）の定義は従来と同一のため、PIN・設定・Chrome ログイン状態はそのまま引き継がれます（**`docker compose down -v` はデータを削除するため実行しないでください**）。
4. **TrueNAS SCALE Custom App 運用者**:
   `Dockerfile` から直接ビルドして Custom App として起動している環境は `docker-compose.yml` を使用しないため、従来の更新手順のまま変更不要です。

### TrueNAS SCALE (Custom App) 環境の更新
```bash
# 1. NAS 上の作業ディレクトリで最新ソースを取得
cd /opt/tesroid
git pull origin main

# 2. ローカルイメージを再ビルド
docker build -t tesroid-tesroid:latest .

# 3. TrueNAS CLI / WebUI で App を再起動（docker compose は直実行せず midclt を使用）
midclt call app.stop tesroid
midclt call app.start tesroid

# 4. ヘルスチェック確認
curl -s http://127.0.0.1:9001/api/health
```

### V0.8.0（V0.X 系）からのアップグレード手順
V2 では永続データ構造が変更されています（旧 `/data/config.json` → 新 `/data/settings.json`、旧 `/data/browser-profile` → 新 `/data/chrome-profile`）。

1. 既存ボリューム（`/data`）をマウントしたまま V2 コンテナへ更新・起動すると、Tesroid が V0.X データの残留を自動検知して軽量待機モード（Chrome / エンコーダ未起動）で立ち上がります。
2. ブラウザでアクセスすると **「旧バージョン (V0.X) の保存データを検出しました」** 画面が表示されます。
3. セキュリティ保護のため、旧 V0.X で設定していた PIN を入力して **「データを初期化して再起動」** をタップします（`config.json` が未設定または破損している場合は同意トグルで承認）。
4. Tesroid 管理データ（`config.json`, `browser-profile`, `settings.json`, `chrome-profile`, `lockout.json`, `device-auth.json`, `telemetry`）のみが安全に削除され（ユーザーが独自に置いた他ファイルは保持）、コンテナが自動再起動して初回オンボードガイドへ自動遷移します。
5. オンボードガイドから新しい PIN・プリセットを設定し、必要に応じて YouTube 等へ再ログインしてください。

### 初期セットアップの再検証（永続化データの初期化）
通常稼働中であれば、ブラウザ上の **設定モーダル ➔「一般・配信」タブ最下部 ➔「保存データを完全リセット」** から、現在の PIN を入力して安全に全データを削除・コンテナ再起動し、オンボードガイドからやり直すことができます。

CLI から手動で初期化したい場合は、コンテナ停止中に永続データディレクトリ（ホストパス `/mnt/<POOL>/tesroid-data` 等）内の設定ファイル・プロファイルを退避または消去してください：

```bash
# コンテナまたは App を停止した状態で実行
# （マウントポイントを維持するため内部のファイルのみ削除）
find /mnt/<POOL>/tesroid-data -mindepth 1 -maxdepth 1 -exec rm -rf {} +

# 再起動後、/api/status の isSetupCompleted が false になっていることを確認
curl -s http://127.0.0.1:9001/api/status
```

---

## 5. ネットワーク公開 & テスラ車載ブラウザ連携

テスラ車載ブラウザは **公的 CA による有効な HTTPS (SSL/TLS)** が必須要件です。HTTP や自己署名証明書では動作しません。

4 つのネットワーク方式（＋ VPS 応用）別の詳細設定手順については、環境に合わせて以下をご確認ください（一覧比較は [オンラインヘルプ Wiki](https://ranasgenoa.github.io/Tesroid/latest/network/)）：
- **方式 3 / 4（ポート開放不要・自宅 IP 非公開・VPS 不要・クイックスタート推奨）**: **[Cloudflare Workers + WebRTC 完全導入ガイド](CLOUDFLARE_WEBRTC_GUIDE.md)**（概要・規約整理は [docs/NETWORK.md](NETWORK.md#方式-3--4オプトイン--byo-外向き外部リレー--webrtc-datachannel--turn)）
- **方式 1 / 2（100% セルフホスト・自宅ポート開放）**: [自宅サーバー + リバースプロキシ（Caddy / Nginx）](NETWORK.md#方式-1--2-自宅サーバー--リバースプロキシ-caddy--nginx)
- **応用（CGNAT 対策・定額 TCP 443 確実接続）**: [クラウド VM / VPS（VPS 中継 / 直接ホスト）](NETWORK.md#応用-クラウド-vm--vps)

> [!WARNING]
> Cloudflare Tunnel（Public Hostname）および Quick Tunnels（`*.trycloudflare.com`）は Cloudflare CDN 利用規約上の動画配信制限対象となるため非推奨です（詳細は [docs/NETWORK.md](NETWORK.md#非推奨規約上の注意-cloudflare-tunnel--quick-tunnels)）。

---

## 6. 日常運用・保守・トラブルシューティング

### 1. セキュリティロックアウトの解除 (10回連続PIN失敗時)
ブルートフォース攻撃から保護するため、PIN を連続 10 回誤入力するとサーバープロセスが緊急停止（`exit 1`）し、永続ボリューム内に `lockout.json` が作成されます。解除するには `lockout.json` を削除してコンテナを再起動してください：

```bash
# Docker Compose でホストパス (./data:/data) をマウントしている場合
docker compose stop
rm -f ./data/lockout.json
docker compose start

# 名前付き Docker Volume (tesroid-data) を使用している場合
# （ボリューム名は compose プロジェクト名依存のため `docker volume ls` で確認）
docker run --rm -v <プロジェクト名>_tesroid-data:/data alpine rm -f /data/lockout.json
docker compose restart
```

### 1-2. デバイス認証の運用前提・管理用スマホ紛失時の緊急復旧
デバイス認証（既定 OFF）を有効化して運用する際は、次の前提にご注意ください。
- **固定ドメインの HTTPS URL（`*.workers.dev` や独自ドメイン等）が必須**です（再起動のたびに URL が変わる一時トンネル等では Cookie が引き継がれません）。
- 端末識別は **Cookie** ベースのため、別ブラウザ・シークレットモード・Cookie 削除・機種変更では未承認扱いとなります。
- 管理用スマホで登録した `/pair/admin/` は**標準ブラウザのブックマークへ必ず保存**してください（「ホーム画面に追加」によるアプリ化は OS 仕様で Cookie 領域が分離され未登録扱いになるため非対応です）。

管理用スマホを紛失したり Cookie が消失した場合は、永続ボリューム内の `device-auth.json` のみを削除してコンテナを再起動することで、`settings.json` や Chrome ログイン状態を保持したままデバイス認証のみを安全に解除できます：

```bash
# ホストパス (./data:/data) マウントの場合
docker compose stop
rm -f ./data/device-auth.json
docker compose start

# 名前付き Docker Volume (tesroid-data) の場合
docker run --rm -v <プロジェクト名>_tesroid-data:/data alpine rm -f /data/device-auth.json
docker compose restart
```

### 2. ブラウザプロファイルの永続化と初期化
コンテナ内の `/data/chrome-profile` が永続化されているため、ログイン状態や Cookie は再起動後も保持されます。設定とあわせて完全初期化したい場合は設定モーダル「一般・配信」タブの「保存データを完全リセット」を利用するか、プロファイルのみ初期化したい場合はコンテナ停止中に `/data/chrome-profile` を削除してください。

### 3. 品質統計タブ・VAAPI / エンコーダバックエンドの動作診断
通常運用中の状態確認は、ブラウザから **HUD 右端の歯車アイコン ➔「品質統計」タブ** を開くのが最も手軽です。接続状況（`WebSocket直結` / `WebRTC直結 (P2P)` / `WebRTC直結 (TURN)` / `WebRTCリレー (P2P)` / `WebRTCリレー (TURN)`）・稼働中エンコーダ（種別・ドライバ/プリセット・解像度）・サーバー CPU 使用率をリアルタイムで確認できます（WebRTC の P2P / TURN 切り分けや `?ice=relay` 検証は [docs/CLOUDFLARE_WEBRTC_GUIDE.md](CLOUDFLARE_WEBRTC_GUIDE.md#step-6-接続確認品質統計タブicerelay-テストトラブルシューティング) を参照）。

CLI から現在アクティブなエンコーダバックエンド（`vaapi` / `nvenc` か `software` (`libx264`) か）と自動フォールバック履歴を確認する場合は `/api/health` を使用します：
```bash
curl -s http://127.0.0.1:9001/api/health
# encoder.backend / encoder.mode / encoder.x264Preset / encoder.vaapiDriver
# encoder.lastFallbackReason / encoder.lastFallbackAt でフォールバック履歴を確認
```
コンテナ内部で DRM VAAPI デバイスが正しく認識されているか確認するコマンド（`DISPLAY=:99` の Xvfb を誤ってプローブしないよう `--display drm --device` を明示指定します。マルチ GPU で `renderD129` 等を使う場合は対象デバイスへ置き換えてください）：
```bash
docker exec tesroid vainfo --display drm --device /dev/dri/renderD128
# 出力に VAProfileH264Main / VAEntrypointEncSlice 等が表示されていれば VAAPI エンコード対応
```

**NVIDIA NVENC の動作診断**（`COMPOSE_PROFILES=nvidia` 運用時）:
```bash
docker exec tesroid nvidia-smi
docker exec tesroid ffmpeg -hide_banner -loglevel error \
  -f lavfi -i color=black:s=256x144:r=1 -frames:v 1 \
  -c:v h264_nvenc -preset p1 -tune ull -zerolatency 1 \
  -pix_fmt yuv420p -f null -
```
エラーが出た場合の主な確認ポイント：
- コンテナ起動時にデバイス割り当てエラーが出る: Linux では `sudo nvidia-ctk runtime configure --runtime=docker && sudo systemctl restart docker` を実施し、Windows では Docker Desktop の WSL2 バックエンド有効化を確認してください。
- `Driver does not support the required nvenc API version`: ホスト側の NVIDIA ドライバを最新版へ更新してください。
- `Cannot load libnvidia-encode.so.1`: `.env` で `COMPOSE_PROFILES=nvidia`（`NVIDIA_DRIVER_CAPABILITIES=video,compute,utility`）が有効になっているか確認してください。
- `No capable devices found`: GT 1030 等の NVENC 非搭載 GPU です（`ENCODER_MODE=auto` で `libx264` へ自動フォールバックするか、`COMPOSE_PROFILES=cpu` を使用してください）。
- **設定画面では `NVENC` と表示されるのに映像が黒画面になる場合**（Windows Docker Desktop + eGPU 環境等で報告例あり）:
  1. `docker compose logs --tail 100` および `/api/health` で FFmpeg のエラー出力やフォールバック履歴を確認します。
  2. 旧構成（`docker-compose.windows.yml` 等）から移行した場合は、旧コンテナや `LIBVA_DRIVER_NAME=d3d12` 等の設定が `.env` に残っていないか確認し、`docker compose up -d --remove-orphans` でクリーンに再作成してください。
  3. すぐに視聴を再開したい場合は、`.env` を `COMPOSE_PROFILES=cpu`（または `ENCODER_MODE=software`）へ切り替えて `docker compose up -d --remove-orphans` を実行すると `libx264` で回避できます。解決しない場合は GPU モデル名・ドライバ版・上記診断コマンドの出力を添えて GitHub Issue へご報告いただけると調査に大変助かります。

> [!NOTE]
> Windows Docker Desktop 環境では `COMPOSE_PROFILES=cpu`（NVIDIA GPU 搭載時は `nvidia`）が選択され、非 NVIDIA 環境では `/api/health` 上で `encoder.backend: "software"` となり `libx264` で正常動作します。

パフォーマンスプリセットと CPU フォールバックの継承挙動（実機検証に基づく仕様）：

- 設定画面で保存したプリセット（`high` / `balanced` / `low_power` / `cpu_balanced` / `cpu_low_power` / `custom`）は `/data/settings.json` に永続化され、コンテナ再起動後は保存値がそのまま起動時設定として継承されます（CPUプリセットの libx264 `-preset` 内部既定値も含みます。`/api/health` の `encoder.x264Preset` で確認できます）。
- GPU 非対応環境で最初から、または稼働中の段階降格により `software` バックエンドで動作する場合、エンコーダは安全側の既定値（保存済みの `x264Preset`［既定 `veryfast`］+ 保存済みの解像度上限）で稼働し、**保存済みのパフォーマンスプリセットが CPU プリセットへ自動的に書き換えられることはありません**。CPU 専用環境で明示的な負荷低減を望む場合は、設定画面で `標準 CPU` / `省電力 CPU` を選択してください（CPU 稼働中は詳細設定の VAAPI 依存項目はグレーアウトされ、設定画面の状態パネルに使用中のエンコーダ情報が併記されます）。

### 4. コンテナログのリアルタイム確認・構造化ログ永続化
```bash
docker compose logs -f --tail 50
# またはコンテナ名を指定して確認
docker logs -f --tail 50 <コンテナ名>
```

コンテナ再作成後も認証・状態遷移ログを保持したい場合は、`.env` に `TESROID_LOG_DIR=/data/logs` のように保存先を指定してください。指定時のみ `<TESROID_LOG_DIR>/tesroid-YYYY-MM-DD.jsonl`（UTC 日付）へ 1 行 JSON 形式で追記され、14 日を超えたファイルは自動削除されます（生 PIN・トークン・Cookie・セッション ID・IP アドレスは出力されず、書き込み失敗時も配信を継続する fail-open 設計です）。