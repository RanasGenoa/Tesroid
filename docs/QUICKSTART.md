# かんたん導入ガイド（Docker Compose 起動 〜 HTTPS 公開）

**ビルド不要**で Tesroid を Linux サーバー・NAS・Windows PC（Docker Desktop for Windows）に起動し、テスラ車載ブラウザから HTTPS で接続できる状態までセットアップする手順です。

> [!TIP]
> - **ポート開放なし・自宅 IP 非公開・VPS なし** で始めたい方（TrueNAS SCALE / UGREEN / QNAP / Synology 等の NAS ユーザー含む）は、**[ポート開放ゼロ・Cloudflare Workers + WebRTC 完全導入ガイド](CLOUDFLARE_WEBRTC_GUIDE.md)** をあわせてご覧ください。
> - **NAS の Docker GUI**（UGREEN / QNAP / Portainer 等）で Compose YAML を貼り付けて構築する場合は、[docs/DEPLOYMENT.md の NAS GUI 手順](DEPLOYMENT.md#3-nas-環境ugreen--qnap--truenas-scale-等でのデプロイ) を参照してください。

---

## 0. 事前に用意するもの & 公開方式の選び方

1. **サーバー PC / NAS（Linux・NAS・Windows PC、`x86_64` 専用）**
   - Linux (`Ubuntu / Debian / TrueNAS SCALE` 等)、Docker 対応 x86_64 NAS、または Windows 10 / 11（**Docker Desktop for Windows** / WSL2 バックエンド有効・別途 WSL2 ディストリビューション導入不要）。ARM 機（Raspberry Pi 等）は非対応。
   - メモリ 2 GB 以上推奨、Docker Engine 24.0+ / Docker Compose v2.0+ をあらかじめ導入してください（**`git` のインストールは不要** です）。
2. **HTTPS 公開方式（テスラ車載ブラウザの WebCodecs に公的 CA の HTTPS が必須）**
   ご自身の回線環境・方針に合わせて、まず次の 3 パターンから選びます：

| 方式 | ポート開放 | 自宅 IP 非公開 | 月額費用目安 | こんな方におすすめ・詳細ガイド |
| :--- | :---: | :---: | :--- | :--- |
| **パターン A: 自宅 Caddy / Nginx** | 必要 (80/443) | 不可 | 無料〜（独自ドメイン任意） | ポート開放できて外部サービスゼロ・最小遅延で運用したい方（[docs/NETWORK.md](NETWORK.md#パターン-a-自宅サーバー--リバースプロキシ-caddy--nginx)） |
| **パターン B: VPS 中継 / 直接ホスト** | 不要 | 可 | 数百円〜/月 | CGNAT 回線や NAT 相性を気にせず TCP 443 で 100% 確実に繋ぎたい方（[docs/NETWORK.md](NETWORK.md#パターン-b-クラウド-vm--vps)） |
| **パターン C: Cloudflare Workers + WebRTC（BYO）** | **不要** | **可** | **無料〜**（Workers Free + STUN。必要時のみ TURN 追加） | ポート開放なし・自宅 IP 非公開・VPS なしで始めたい方（**[専用ガイド](CLOUDFLARE_WEBRTC_GUIDE.md)**） |

> [!TIP]
> パターン C は **「第 1 段階: Cloudflare Workers (Free) + STUN のみ（完全無料・クレカ不要）で試す → 第 2 段階: Symmetric NAT 等で繋がらない回線だけ Cloudflare Realtime TURN（月 1,000 GB 無料）を追加」** の 2 段階導入が安心です。

> [!WARNING]
> **Cloudflare Tunnel（Public Hostname）および Quick Tunnels（`*.trycloudflare.com`）について**:
> Cloudflare の CDN 利用規約上、動画や大容量ファイルを CDN プロキシ経由で配信する行為は制限対象となります（キャッシュ無効化でも回避不可）。Quick Tunnels もテスト・開発用途専用のため、日常運用には上記のパターン A / B / C をご利用ください（詳細は [docs/NETWORK.md](NETWORK.md#非推奨規約上の注意-cloudflare-tunnel--quick-tunnels)）。

---

## Step 1: Docker / GPU 環境を確認する

- **Windows（Docker Desktop for Windows / PowerShell）の場合**:
  - Docker Desktop が **WSL2 バックエンド（Linux コンテナモード）** で起動していることを PowerShell で確認します（Settings ➔ General ➔ `Use the WSL 2 based engine` が有効であること）：
    ```powershell
    docker info --format "{{.OSType}} / {{.KernelVersion}}"
    # "linux / ...-microsoft-standard-WSL2" のように表示されれば OK
    ```
  - **NVIDIA GPU を使う場合**（NVENC 対応 GPU + 最新 NVIDIA 公式ドライバが必要。Windows Docker Desktop では NVIDIA Container Toolkit の手動導入や別途 WSL2 ディストリビューション導入は不要です）:
    ```powershell
    nvidia-smi -L
    docker run --rm --gpus all ubuntu:24.04 nvidia-smi
    ```
    2 つ目のコマンドでコンテナ内から GPU 情報が表示されれば `nvidia` プロファイルを利用できます。
- **Linux の場合**:
  - **Intel / AMD GPU を使う場合**: `/dev/dri` が認識されていること、および実行ユーザーに権限があることを確認します：
    ```bash
    ls -la /dev/dri
    sudo usermod -aG render,video,docker "$USER"
    # ※ 反映には一度ログアウトして再ログインが必要です
    ```
  - **NVIDIA GPU を使う場合**: NVIDIA 公式ドライバ（`nouveau` は不可）と **NVIDIA Container Toolkit** を導入し、Docker ランタイムを登録したうえで疎通確認を行います：
    ```bash
    sudo nvidia-ctk runtime configure --runtime=docker
    sudo systemctl restart docker
    nvidia-smi -L
    docker run --rm --gpus all ubuntu:24.04 nvidia-smi
    ```

---

## Step 2: Docker Compose で Tesroid を起動する

Tesroid は単一の [`docker-compose.yml`](../docker-compose.yml) で全環境（Linux / Windows / NVIDIA / CPU）に対応しています。

> [!TIP]
> **`git` をインストールしていない環境の場合**: GitHub リポジトリ画面の右上 **「Code」➔「Download ZIP」** でアーカイブをダウンロードして任意のフォルダに展開するか、[`docker-compose.yml`](../docker-compose.yml) と該当 OS のスクリプト（[`scripts/install.ps1`](../scripts/install.ps1) または [`scripts/install.sh`](../scripts/install.sh)）を同じフォルダに保存して実行すれば `git` なしで導入できます。

### 方法 A: ワンショット導入スクリプトを使う場合（推奨）

展開したフォルダ（または `git clone` したリポジトリ直下）で OS に合わせたスクリプトを実行すると、GPU を自動判定して `.env` の `COMPOSE_PROFILES`（`vaapi` / `nvidia` / `cpu`）を設定し、コンテナを起動します（`TUNNEL_TOKEN` の入力プロンプトは **そのまま Enter でスキップ** してください）。

- **Windows（Docker Desktop / PowerShell）**:
  ```powershell
  # 展開した Tesroid フォルダ（docker-compose.yml がある場所）へ移動して実行
  powershell -ExecutionPolicy Bypass -File scripts\install.ps1
  ```
- **Linux（Ubuntu / Debian 等）**:
  ```bash
  # 展開した Tesroid フォルダ（docker-compose.yml がある場所）へ移動して実行
  bash scripts/install.sh
  ```

### 方法 B: 手動で `.env` を作成して起動する場合

1. 展開した Tesroid フォルダへ移動します（[`docker-compose.yml`](../docker-compose.yml) だけ保存した空フォルダでも動作します）。
2. 同じフォルダに `.env` を作成し、環境に合わせて **`COMPOSE_PROFILES`** を設定します：
   - **`vaapi`**: Linux（Intel / AMD GPU）
   - **`nvidia`**: Linux（NVIDIA Container Toolkit 導入済み）/ Windows（Docker Desktop + NVIDIA GPU）
   - **`cpu`**: Windows（非 NVIDIA）/ GPU なし VPS

   - **PowerShell（Windows）の例**（BOM なし UTF-8 で `.env` を作成）:
     ```powershell
     $envText = @"
     COMPOSE_PROFILES=cpu
     TESROID_PORT=9001
     ENCODER_MODE=auto
     "@ -replace "`r`n", "`n"
     [System.IO.File]::WriteAllText((Join-Path (Get-Location) ".env"), ($envText.TrimEnd() + "`n"), (New-Object System.Text.UTF8Encoding($false)))
     ```
   - **Bash（Linux）の例**:
     ```bash
     cat <<'EOF' > .env
     COMPOSE_PROFILES=vaapi
     TESROID_PORT=9001
     ENCODER_MODE=auto
     EOF
     chmod 600 .env
     ```
   > [!TIP]
   > `LIBVA_DRIVER_NAME` と `VAAPI_DEVICE` は未指定のままでコンテナ起動時に自動判定されます（Intel Broadwell 以降: `iHD`、旧世代 Intel: `i965`、AMD Radeon: `radeonsi`）。

3. コンテナを起動します（初回起動時のみ Google Chrome を自動取得するため、数十秒〜1〜2 分かかります）：
   ```bash
   docker compose up -d
   docker compose logs -f
   ```
4. ヘルスチェックを確認します（Windows PowerShell では `curl.exe` を使用してください）：
   ```bash
   curl -s http://127.0.0.1:9001/api/health
   ```
   `/api/health` が `{"ok":true,...}` を返したら起動完了です（`encoder.backend` で `vaapi` / `nvenc` / `software` のどれが動作中か確認できます）。

5. （任意）HTTPS 公開前のローカル動作テスト：
   LAN 内の別 PC から `http://localhost:9001`（セキュアコンテキスト扱い）で事前確認したい場合は、付属のプロキシスクリプトを使用できます。
   ```bash
   TARGET_HOST=<DOCKER_HOST_IP> npm run proxy
   ```

---

## Step 3: テスラ車載ブラウザ向けに HTTPS 公開する

テスラ車載ブラウザで WebCodecs を有効にするため、選んだパターンに沿って有効な公的 CA 証明書付き HTTPS で公開します。

- **ポート 80 / 443 を開放できる自宅環境（パターン A）**: [自宅サーバー + リバースプロキシ (Caddy / Nginx)](NETWORK.md#パターン-a-自宅サーバー--リバースプロキシ-caddy--nginx)（自宅グローバル IP が DNS に公開される点、および Cloudflare DNS 併用時はプロキシ OFF の DNS only 必須である点に注意）
  - 独自ドメインまたは無料 DDNS（DuckDNS 等）＋ Caddy なら数行の設定で自動 HTTPS 化できます。
  - 同じ NAS 上の他サービスと隔離したい場合は [セキュリティ分離構成](NETWORK.md#セキュリティ分離構成の例ddns--専用-caddy--専用-docker-ネットワーク) を参照してください。
- **CGNAT・二重ルーター等でポート開放できない環境（パターン B）**: [クラウド VM / VPS](NETWORK.md#パターン-b-クラウド-vm--vps)
  - 自宅サーバーの GPU を活かすなら **B-1（VPS リバースプロキシ中継）**、自宅にサーバーを置かないなら **B-2（VPS 直接ホスト）** を選択してください。
- **ポート開放不要・自宅 IP 非公開・VPS 不要（パターン C・BYO）**: **[Cloudflare Workers + WebRTC 完全導入ガイド](CLOUDFLARE_WEBRTC_GUIDE.md)**
  - 手元の PC で自前の Cloudflare Worker をデプロイし、控えた環境変数を NAS / サーバーへ設定します（映像は Worker を通らず WebRTC DataChannel で直接流れるため Cloudflare CDN 動画規約に抵触しません）。

> [!NOTE]
> 公的 CA 証明書は公開ログ（Certificate Transparency）に記録されるため、サブドメインには `tesroid` のようなサービス名そのものではなく、他者から推測されにくい名称を選ぶことを推奨します。
> また、パターン A / B のリバースプロキシ経由で公開する場合は、クライアント単位の認証 IP レート制限を有効にするため `.env` に `TRUST_PROXY=loopback`（別 Docker ネットワークや WireGuard 中継時は `TRUST_PROXY=true`、詳細は [docs/NETWORK.md](NETWORK.md)）を追加することを推奨します。

---

## Step 4: 初回 PIN 設定とテスラ車載ブラウザでの接続

1. Step 3 で設定した URL（例: `https://<your-subdomain>.your-domain.com` または `https://<your-worker>.<your-subdomain>.workers.dev`）をブラウザで開き、鍵マーク（SSL 証明書が有効）が表示されることを確認します。
2. 初回セットアップ画面（オンボードガイド Step 1 → 初期設定 Step 2）が表示されるので、**半角数字 4〜8 桁の PIN コード（0〜9 の数字のみ）**、タイムゾーン、サーバー負荷プリセット、およびクライアント負荷プロファイル（MCU3 向け標準 / MCU2 向け軽量）を設定します。
3. テスラ車載ブラウザで同じ URL を開き、PIN を入力して接続します。接続方法として **メインとして接続**（操作権を取得）／ **セカンダリとして接続**（2 台目）／ **後席待機モードで接続** から選べます。車載ディスプレイ単体での利用では「メインとして接続」で問題ありません。
4. （任意・パターン C 時は強く推奨）固定ドメイン HTTPS 環境では、設定モーダル「一般・配信」タブから **デバイス認証（既定 OFF）** を有効化できます。未承認端末を PIN 検証前に遮断してロックアウト DoS や未承認端末への SDP 露出を防ぎつつ、承認済み車載ブラウザの PIN 省略ログインを利用できます（運用上の注意事項や管理スマホ紛失時の `device-auth.json` 削除復旧は [docs/DEPLOYMENT.md](DEPLOYMENT.md) を参照）。
5. 映像が映ったら、HUD 右端の歯車アイコン ➔ **「品質統計」** タブを開くと、現在の接続経路（`WebSocket直結` / `WebRTCリレー (P2P)` / `WebRTCリレー (TURN)` 等）・稼働中エンコーダ・サーバー CPU 使用率を確認できます。

---

## 更新方法（新しいバージョンが出たとき）

以下を実行すると、V2 系同士の更新ではログイン状態や PIN 設定を保持したまま最新イメージに更新できます：

> [!NOTE]
> **V0.8.0（V0.X 系）から V2 へ更新した場合**:
> 保存データ構造の刷新に伴い、更新後の初回アクセス時に「旧バージョン (V0.X) の保存データを検出しました」画面が自動表示されます。旧 PIN で初期化を承認するとコンテナが自動再起動し、オンボードガイドから安全に再設定できます（詳細は [docs/DEPLOYMENT.md](DEPLOYMENT.md)）。

```bash
docker compose pull
docker compose up -d --remove-orphans
```

> [!TIP]
> 旧バージョン（複数の `docker-compose.*.yml` ファイルに分かれていた構成）から移行する場合は、既存 `.env` への `COMPOSE_PROFILES` 追記などが必要です。手順は [docs/DEPLOYMENT.md](DEPLOYMENT.md#旧-compose-ファイル構成からの移行既存-v2-ユーザー向け) を参照してください。

---

## 関連ドキュメント

- **ポート開放ゼロ・Cloudflare Workers + WebRTC 完全導入ガイド（NAS / 初心者向け）**: [docs/CLOUDFLARE_WEBRTC_GUIDE.md](CLOUDFLARE_WEBRTC_GUIDE.md)
- **ローカルビルド・NAS 運用・PIN ロックアウト解除・VAAPI 診断**: [docs/DEPLOYMENT.md](DEPLOYMENT.md)
- **外部公開・リバースプロキシ・VPS 中継の詳細設定**: [docs/NETWORK.md](NETWORK.md)
