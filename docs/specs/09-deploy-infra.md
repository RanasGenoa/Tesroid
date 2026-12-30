# 仕様書 09: コンテナ・配布・デプロイ・CI 基盤

## 1. 概要と目的

Linux・各種 NAS OS（TrueNAS / QNAP 等）・Windows Docker Desktop・NVIDIA GPU 搭載機など多様なセルフホスト環境において、ホストの Linux カーネルバージョンへ過度に依存せず、Google Chrome の再配布規約を遵守したまま、ビルド不要で安全に導入・公開・継続検証できるインフラ基盤を提供する。

---

## 2. 機能要件（入力・処理・出力・状態遷移）

### 2.1 単一コンテナ基盤 & ホストカーネル非依存原則
- **対象プラットフォーム**: `linux/amd64` (`x86_64`) を公開イメージ・自動導入の対象とする（推奨メモリ 2 GB 以上）。ローカルビルドでは linux/arm64 の CPU モードも対象とする。
- **マルチステージコンテナ構成 & Node.js 22 LTS 統一**:
  - ビルドステージ・ランタイムステージ・CI 実行環境すべてを **Node.js 22 LTS** へ統一する。
  - Ubuntu 24.04 ランタイム上に Node.js 22、マルチ GPU VAAPI ドライバ群（`libva2`, `libva-drm2`, `intel-media-va-driver-non-free`, `i965-va-driver-shaders`, `mesa-va-drivers`, `libdrm-amdgpu1`, `vainfo`）、仮想ディスプレイ/音声/エンコーダ（Xvfb, Openbox, wmctrl, PulseAudio, FFmpeg）、日本語・絵文字フォント（Noto CJK / Color Emoji）を集約する。
- **ホストカーネル非依存（`no-systemd` ガードレール）**:
  - 商用 NAS 等の旧世代・カスタム Linux カーネル（例: Linux 5.10 系）では、新しい `systemd` 系パッケージが発行する Linux 6.6+ 固有システムコール（`fchmodat2(..., AT_EMPTY_PATH)` 等）が `ENOENT` を返しビルド・起動不能となるため、`systemd`, `systemd-sysv`, `systemd-standalone-sysusers`, `systemd-standalone-tmpfiles`, `libpam-systemd`, `dbus-user-session`, `udev` を APT Pinning（`Pin-Priority: -1`）で強制ブロックし、D-Bus セッションバス依存は `dbus-x11` で明示解決する。
  - パッケージ導入は `--no-install-recommends` を徹底し、特定の新しい Linux カーネルシステムコールへ依存しないことを維持する。
- **プロセス管理 & 永続データ**:
  - `init: true`（tini）および `TINI_KILL_PROCESS_GROUP=1` によりコンテナ停止時のゾンビプロセス防止とプロセスグループ一括終了を保証する。
  - Chrome 共有メモリ不足を防ぐため `shm_size: 1g` を確保し、永続ボリューム `/data` に設定・ロックアウト状態・ブラウザプロファイル・テレメトリログを格納する。

### 2.2 Google Chrome ライセンス準拠の配布契約
- 公開レジストリ（GHCR 等）へ配布する事前ビルドイメージはビルド引数 `INSTALL_CHROME=false` とし、Google Chrome パッケージを一切同梱しない。
- コンテナ初回起動時、未導入であれば公式パッケージ（`google-chrome-stable_current_<arch>.deb`）を TLS 1.2+ で自動取得し、`dpkg-deb` でパッケージ妥当性を検証した上で導入・キャッシュ削除する（ローカルソースビルド時は `INSTALL_CHROME=true` での事前同梱を許容）。

### 2.3 内蔵 Cloudflare Tunnel & トークン秘匿（後方互換・非推奨）
- バージョン固定（`2026.11.1`）および SHA256 ハッシュ検証済み `cloudflared` をコンテナへ内蔵する。
- 環境変数 `TUNNEL_TOKEN` が設定されている場合のみバックグラウンド起動する（未設定・空欄時は起動しない）。なお、Cloudflare Tunnel の Public Hostname 経由で動画を配信する運用は Cloudflare の CDN 利用規約（Service-Specific Terms）上の制限対象となり、Quick Tunnels もテスト・開発用途専用であるため、**本機能は後方互換・一時検証用途に限定し、日常運用は非推奨**とする（推奨構成は [`docs/NETWORK.md`](../NETWORK.md) の Caddy / Nginx 直結および VPS 中継・直接ホスト）。
- **秘匿性**: トークンはコマンドライン引数へ渡さず（`/proc/<pid>/cmdline` 露出防止）環境変数経由で `cloudflared` サブシェルへ渡し、起動直後に親環境から `unset TUNNEL_TOKEN` を実行してアプリケーションおよび Chrome ブラウザの子プロセスへ継承させない。

### 2.4 エンコーダ指定・環境変数・GPU 検出の責務分離
- **エントリーポイントでの `ENCODER_MODE=nvenc` 正式受理**:
  - 起動スクリプトは `ENCODER_MODE` として `auto | nvenc | vaapi | software` をすべて正規値として受理し、`nvenc` を `auto` へ上書きしない。
- **ユーザー明示入力変数と自動検出の区別**:
  - 起動スクリプト側で無条件に既定値（例: `iHD`）を環境変数 `LIBVA_DRIVER_NAME` へエクスポートしてアプリケーション側の詳細プローブ（NVIDIA → AMD → Intel → Software）を上書きしてしまう二重判定を廃止する。
  - ユーザーが明示指定した場合のみ明示変数として引き継ぎ、未指定または `auto` の場合は環境変数を空（未指定）のまま維持して、アプリケーション本体の検出ロジックへ一元化する。
- **廃止環境変数と整理対象**:
  - 効いていなかったまたは不要な環境変数 **`FPS`、`VIDEO_BITRATE`、`AUDIO_BITRATE`、`DISPLAY_WIDTH`、`DISPLAY_HEIGHT`、`BROWSER_URL`** は仕様から廃止する（解像度はクライアント接続に連動し、仮想 X11 画面は最小 1920×1080 で起動。配信品質・ホーム URL はサーバー永続設定で管理）。
  - システム表示言語用の `LOCALE`（既定 `ja-JP`）を環境変数としてサポートする。
- **ポート体系 & 環境サンプル整備**:
  - コンテナ内部のサーバー待受・内蔵 `cloudflared` 接続先ポートは **`PORT`（既定 `8080`）**、Docker ホスト側へ公開するポートは **`TESROID_PORT`（既定 `9001`）** として責務を明確に分離し、`.env.example` から存在しないデプロイスクリプト向け変数（`DEPLOY_*`）を削除して実態に整備する。
- **`ALLOW_FILE_URL` オプトイン設定**:
  - コンテナにマウントしたローカルメディア / HTML プレイヤー（NAS 動画等）をブラウザ遷移・お気に入りで利用するためのオプトイン真偽値環境変数 `ALLOW_FILE_URL`（既定 `false`）をサポートする。
  - `parseServerEnv` では前後空白トリム・大文字小文字無視で `"true"` / `"1"` のみ `true` とし、未設定・空文字・`"false"`・`"0"`・不正値はすべて安全側 `false` へフォールバックする。
- **`TESROID_LOG_DIR` / `TRUST_PROXY` 設定（Plan 009 Phase 1）**:
  - `TESROID_LOG_DIR`（既定空文字）: 構造化ログの日次ファイル保存先ディレクトリ（未指定・空文字時は OFF＝ディスク I/O ゼロ）。前後空白をトリムして空なら `null` / `""` とする。
  - `TRUST_PROXY`（既定 `"false"`）: 認証 IP レート制限用の実クライアント IP 解決モード。前後空白トリム・小文字化で `"false"` / `"loopback"` / `"true"` のみ受理し、未設定・空文字・不正値は安全側 `"false"` へフォールバックする。
- **`TRANSPORT_MODE` / `WEBRTC_*` オプトイン設定（Plan 010）**:
  - `TRANSPORT_MODE`（既定 `"ws"`、`ws | webrtc | both`）: 既定 `"ws"` では外部依存・追加ポートなしで動作する。`webrtc` / `both` 時もサーバー側 WebRTC 実装には Pure TypeScript の `werift` を採用し、ネイティブ C++ アドオンビルドなしで Linux / Windows Docker Desktop / 商用 NAS GUI の単一イメージ互換を維持する。
  - **`WEBRTC_RELAY_TOKEN`（Phase 3・既定空）**: 外向き外部リレー（`WEBRTC_SIGNALING_URL`）との認証用共有シークレット。前後空白をトリムして空文字の場合は `null` とし、`WEBRTC_SIGNALING_URL` と `WEBRTC_RELAY_TOKEN` の **双方が非空で揃った場合のみ** 外向きリレー接続を有効化する（片方のみ指定時は fail-closed で接続しない）。トークンは必ず `Authorization: Bearer <WEBRTC_RELAY_TOKEN>` ヘッダーで送信し、URL クエリ文字列・構造化ログ・`GET /api/status`・Chrome/FFmpeg 等の子プロセス環境（`sanitizeChildProcessEnv` / `buildChromeProcessEnv` / `buildEncoderProcessEnv` で `TUNNEL_TOKEN` と共に除去し、`startServer` 起動後に `process.env` からも削除）へ一切露出させない。
  - **`WEBRTC_TURN_API_URL` / `WEBRTC_TURN_API_TOKEN` / `WEBRTC_TURN_TTL_SECONDS`（時限 TURN 自動発行・既定空）**: BYO 時限 TURN 発行 API（Cloudflare Realtime TURN 互換: `POST` + `Authorization: Bearer` + `{ ttl }` → `{ iceServers }`）から短命クレデンシャルを取得する設定（既定 `TRANSPORT_MODE=ws` では不要だが、テスラ車載ブラウザで WebRTC を利用する場合は静的 `coturn` または本 API の設定とデバイス認証 ON が必須）。`WEBRTC_TURN_API_URL` は **`https://` のみ受理** し、非 `https://`・不正 URL・空白は `null` とする。`WEBRTC_TURN_API_TOKEN` は前後空白をトリムし空文字時は `null`、URL クエリ・ログ・`GET /api/status`・子プロセス環境へ一切露出しない。`WEBRTC_TURN_TTL_SECONDS` は整数 `60〜86,400`（既定 `3,600`）へ制限し、範囲外・非数は既定値へフォールバックする。
  - **完全 BYO 原則 & 認証情報非露出**: Tesroid 公式の共有リレー／共有 TURN サーバーは提供しない。`WEBRTC_ICE_SERVERS` に認証情報（`username`/`credential`）が含まれる場合でも認証前公開の `GET /api/status` へ露出せず、同一オリジン Phase 2 運用時はホスト／LAN UDP 疎通（必要に応じ公開 STUN・テスラ車載は TURN 併用）を利用する。

### 2.5 マルチ環境デプロイ・導入支援・ローカル検証
- **Docker Compose 定義（単一ファイル・3 プロファイル統合）**:
  - `docker-compose.yml` 1 本に統合し、YAML アンカー（`x-tesroid-base` / `x-tesroid-env`）で共通設定を一元化する（`container_name: tesroid`、ボリューム `tesroid-data:/data`、全環境 `ENCODER_MODE=auto`）。
  - `profiles` によりハードウェア露出のみを切り替える：
    - `cpu`（Windows 非 NVIDIA / VPS / GPU なし環境）: デバイス指定なし（`libx264` 動作）
    - `vaapi`（Linux Intel / AMD）: `/dev/dri:/dev/dri` マウント
    - `nvidia`（Linux / Windows Docker Desktop WSL2 共通）: `driver: nvidia` + `NVIDIA_VISIBLE_DEVICES=all` / `NVIDIA_DRIVER_CAPABILITIES=video,compute,utility`
  - ローカルソースビルドは `docker build -t ghcr.io/ranasgenoa/tesroid:latest .`（または NAS 向けタグ）として運用手順へ分離する。
- **ワンショット対話導入スクリプト（`scripts/install.sh` / `scripts/install.ps1`）**:
  - Linux (`scripts/install.sh`): x86_64 チェック（ARM64 は `docs/DEPLOYMENT.md` のローカル CPU ビルドへ案内）、メモリ 2GB 推奨確認、Docker/Compose 導入確認、NVIDIA NVENC / `/dev/dri` 自動検出とグループ権限設定、BYO WebRTC リレー＋時限 TURN 設定（`WEBRTC_SIGNALING_URL` / `WEBRTC_RELAY_TOKEN` 入力時は `TRANSPORT_MODE=webrtc`＋既定 STUN に加えて `WEBRTC_TURN_API_URL` / `WEBRTC_TURN_API_TOKEN` / `WEBRTC_TURN_TTL_SECONDS` を対話設定、スキップまたは非 TTY 時は `TRANSPORT_MODE=ws`）、全 `.env.example` キーを含む `.env`（権限 `0600`・`COMPOSE_PROFILES`・`ENCODER_MODE=auto`・`ALLOW_FILE_URL=false`・`TRUST_PROXY=false`）出力および起動を自動実行する。
  - Windows (`scripts/install.ps1`): PowerShell から Docker Desktop 稼働確認・`nvidia-smi` による `nvidia` / `cpu` 自動判定、BYO WebRTC リレー＋時限 TURN 設定、全 `.env.example` キーを含む `.env`（BOM なし UTF-8）出力および起動を自動実行する。
- **ローカル検証プロキシ（`scripts/pc-proxy.mjs`）**: LAN 内別 PC 等から HTTPS 公開前にテストできるよう、`http://127.0.0.1:<ポート>`（WebCodecs セキュアコンテキスト扱い）として HTTP + WebSocket を転送する。

### 2.6 CI/CD & 品質ガードレール
- **CI ワークフロー（Node.js 22）**: `main` / `restart/**` / `release/**` 向け push およびすべての PR でリント/フォーマット（Biome）、厳格型チェック（tsc）、全単体/結合テスト（Vitest）、プロダクションビルド、ビルド成果物に対する車載 DOM 制約検証（`<video>` ゼロ・`<canvas>` 存在・HUD 中央揃え）を実行する。権限は `contents: read` のみ（シークレット不使用、`pull_request_target` 不使用）。
- **品質ガードレールテスト**: プロトコル対称性、禁止 Chrome フラグ、PulseAudio/WebAuthn/パスワードバブル抑止、完全タッチオンリー規約、機密情報（プライベート IP・鍵・ローカルパス）の混入ゼロを自動検査する。
- **コンテナ公開ワークフロー**: `main` への push および `v*` タグ時に Chrome 非同梱イメージ（`INSTALL_CHROME=false`）をビルド・公開し、`latest` タグはプレリリースを含まない安定版 `v*` タグ時のみ付与する。
- **AI PR レビュー**: 読み取り専用トークン分離で差分（3MB 上限）を解析し、機械ゲート（CI・ガードレールテスト）と役割分担した高シグナルレビューコメントを更新する（Fork PR 時は `pull_request_target` で安全性分離）。

---

## 3. 非機能要件・制約条件

- **サードパーティ再配布禁止**: Google Chrome 同梱イメージのパブリックレジストリ公開を禁止する。
- **機密非コミット原則**: 平文パスワード・API トークン・SSH 鍵・プライベート固定 IP・開発者ローカルパスをリポジトリへコミットしない。
- **環境変数（整理後主要一覧）**: `COMPOSE_PROFILES` (`cpu` / `vaapi` / `nvidia`), `PORT` (既定 `8080`), `TESROID_PORT` (既定 `9001`), `DATA_DIR` (`/data`), `DISPLAY` (`:99`), `LOCALE` (`ja-JP`), `TZ` (`Asia/Tokyo`), `ENCODER_MODE` (`auto` / `nvenc` / `vaapi` / `software`), `VAAPI_DEVICE`, `LIBVA_DRIVER_NAME`, `TUNNEL_TOKEN`, `TELEMETRY_LOG_DIR`, `TESROID_LOG_DIR` (既定空), `TRUST_PROXY` (`false` / `loopback` / `true`, 既定 `false`), `BUFFER_HOLD_EXPIRE_MINUTES` (`10`), `ALLOW_FILE_URL` (`false`), `TRANSPORT_MODE` (`ws` / `webrtc` / `both`, 既定 `ws`), `WEBRTC_SIGNALING_URL` (既定空), `WEBRTC_RELAY_TOKEN` (既定空), `WEBRTC_ICE_SERVERS` (JSON 配列, 既定空), `WEBRTC_TURN_API_URL` (`https://`, 既定空), `WEBRTC_TURN_API_TOKEN` (既定空), `WEBRTC_TURN_TTL_SECONDS` (`60〜86400`, 既定 `3600`)。

---

## 4. 判明しているエッジケースとエラー時の振る舞い

1. **初回 Chrome ダウンロード失敗・破損アーカイブ**: `dpkg-deb` 検証でエラーを検知した場合は一時ディレクトリをクリーンアップした上で、起動失敗として終了する（不完全導入のまま稼働させない）。
2. **非対応 OS / ARM64 環境での導入スクリプト実行**: 起動前チェックで理由を明示して即時終了する。
3. **Windows / GPU なし環境での `/dev/dri` 不在時の起動**: `docker-compose.yml` では `cpu` / `nvidia` プロファイルが `/dev/dri` をマウントしないため、デバイス不在による起動エラーを起こさず稼働する（NVIDIA 非搭載の Windows / VPS では `cpu` プロファイルで `libx264` 動作）。
4. **`cloudflared` の予期せぬ終了**: 終了コードが 130/143 以外の場合、その値をエラーログへ出力してトークン確認を促す（メインサーバー自体はローカルアクセス用に継続稼働）。
5. **コンテナ内での `/etc/libva.conf` 干渉**: `libva` が環境変数より設定ファイルを優先するため、設定ファイルはコメントのみに保ち自動検出・明示環境変数の適用を阻害しない。

---

## 5. 受け入れ条件（テスト観点）

- **AC-01 (カーネル非依存パッケージ制約 & Node.js 22 統一)**:
  - **Given** コンテナビルド定義および CI ワークフロー定義
  - **When** パッケージ依存関係・APT ピン設定・Node.js バージョンを検査する
  - **Then** `systemd` 系・`dbus-user-session`・`udev` がすべてブロックされて `dbus-x11` と `--no-install-recommends` が維持され、コンテナと CI の双方が Node.js 22 に統一されている。
- **AC-02 (Chrome 非同梱公開 & 初回取得)**:
  - **Given** `INSTALL_CHROME=false` でビルドされたイメージ
  - **When** イメージ内パッケージ検査および初回起動を行う
  - **Then** 公開イメージ自体に Chrome は含まれず、初回起動時のみ公式パッケージの検証済み導入と一時ファイル清掃が行われる。
- **AC-03 (`ENCODER_MODE=nvenc` 受理・環境変数整理・GPU 検出分離)**:
  - **Given** `ENCODER_MODE=nvenc` または未設定の `LIBVA_DRIVER_NAME` で起動するコンテナ
  - **When** 起動スクリプトを実行する
  - **Then** `nvenc` が `auto` へ書き換えられず維持され、未指定のドライバ環境変数へ勝手な既定値が注入されずアプリ側の NVIDIA→AMD→Intel 自動検出が正常に動作し、廃止済み環境変数・未実装スクリプト変数は存在しない。
- **AC-04 (`TUNNEL_TOKEN` 秘匿性 & CI 品質ゲート)**:
  - **Given** `TUNNEL_TOKEN` を設定して起動したコンテナおよびリポジトリ変更内容
  - **When** プロセス環境検査および CI ゲートを実行する
  - **Then** コマンドライン引数および Node.js / Chrome のプロセス環境にトークンが含まれず、CI 全ゲートと車載 DOM ガードが PASS する。
- **AC-05 (リリース公開タグ規則)**:
  - **Given** コンテナ公開ワークフロー定義
  - **When** プレリリース（`v*-rc.1` 等）と安定版（`vX.Y.Z`）タグの付与条件を評価する
  - **Then** プレリリースタグでは `latest` が更新されず、安定版タグ時のみ `latest` が付与され、常に `INSTALL_CHROME=false` でビルドされる。
- **AC-06 (`ALLOW_FILE_URL` 環境変数の厳密パースと既定 `false`)**:
  - **Given** `ALLOW_FILE_URL` の各種値（未設定・空文字・`false`・`0`・不正文字列・`true`・`TRUE`・`1`・前後空白付き）
  - **When** `parseServerEnv` でサーバー環境設定を解析する
  - **Then** 未設定・空文字・`false`・`0`・不正文字列はすべて `allowFileUrl: false` となり、`true` / `1`（大文字小文字無視・前後空白トリム）のみ `allowFileUrl: true` となる。
- **AC-07 (`TESROID_LOG_DIR` / `TRUST_PROXY` の厳密パースと安全側フォールバック)**:
  - **Given** `TESROID_LOG_DIR`（未設定・空白・有効パス）および `TRUST_PROXY`（未設定・空・不正値・`loopback`・`TRUE`）
  - **When** `parseServerEnv` でサーバー環境設定を解析する
  - **Then** `TESROID_LOG_DIR` の未設定・空白は OFF 扱いとなり、`TRUST_PROXY` の未設定・空・不正値はすべて安全側 `"false"` へフォールバックし、`"loopback"` / `"true"` のみそのまま受理される。
- **AC-08 (ローカル CPU ビルドのアーキテクチャ選択)**:
  - **Given** amd64 または arm64 をターゲットにビルドする。
  - **When** ビルド時または初回起動時に Chrome を取得する。
  - **Then** 対象に合う公式 deb のパッケージ名とアーキテクチャを検証し、不一致なら導入しない。cloudflared は同じ対象の SHA-256 で検証し、Intel 専用ドライバは amd64 に限定する。
- **AC-09 (`TRANSPORT_MODE` / `WEBRTC_*` 環境変数の厳密パースと既定 `ws` フォールバック)**:
  - **Given** `TRANSPORT_MODE`（未設定・空・不正値・`webrtc`・`BOTH`）、`WEBRTC_SIGNALING_URL`（未設定・非 HTTP/WS URL・有効 HTTPS/WSS URL）、および `WEBRTC_ICE_SERVERS`（未設定・不正 JSON・オブジェクト JSON・配列 JSON）
  - **When** `parseServerEnv` でサーバー環境設定を解析する
  - **Then** `TRANSPORT_MODE` の未設定・空・不正値は `"ws"` へフォールバックし有効値のみ小文字正規化して受理され、不正な `WEBRTC_SIGNALING_URL` は `null`、配列以外または破損した `WEBRTC_ICE_SERVERS` は `null` となる。
- **AC-10 (`WEBRTC_RELAY_TOKEN` の厳密パース・fail-closed 起動条件・機密非露出)**:
  - **Given** `WEBRTC_SIGNALING_URL` と `WEBRTC_RELAY_TOKEN` の組合せ（両方未設定・片方のみ設定・空白のみ・両方有効設定）
  - **When** `parseServerEnv` で解析し、外向きリレークライアント初期化・`GET /api/status`・構造化ログ出力を実行する
  - **Then** 空白のみのトークンは `null` へ正規化され、URL とトークンの双方が有効でない限り外向きリレー接続は開始されず（fail-closed）、接続時はトークンが `Authorization: Bearer` ヘッダーのみに送出されて URL クエリ・構造化ログ・`GET /api/status` のいずれにも露出しない。
- **AC-11 (`WEBRTC_TURN_API_*` 環境変数の厳密パース・fail-closed 起動条件・機密非露出)**:
  - **Given** `WEBRTC_TURN_API_URL`（未設定・`http://` 非 TLS・不正 URL・有効 `https://`）、`WEBRTC_TURN_API_TOKEN`（未設定・空白のみ・有効値）、`WEBRTC_TURN_TTL_SECONDS`（未設定・範囲外・非数・有効値）
  - **When** `parseServerEnv` で解析し、動的 TURN プロバイダ初期化および `GET /api/status`・構造化ログを確認する
  - **Then** 非 `https://` URL と空白トークンは `null` となり、範囲外・非数 TTL は既定 `3600` へフォールバックし、URL・トークンの双方が有効かつ `TRANSPORT_MODE !== "ws"` でない限り外部呼び出しは行われず、トークンは `GET /api/status`・ログへ一切露出しない。
- **AC-12 (`TELEMETRY_REPORTING_ENABLED` / `TELEMETRY_ENDPOINT_URL` / `DO_NOT_TRACK` 環境変数の厳密パースと強制停止)**:
  - **Given** `DO_NOT_TRACK`（`"1"` / 未設定）、`TELEMETRY_REPORTING_ENABLED`（`"false"` / `"0"` / 未設定 / `"true"`）、`TELEMETRY_ENDPOINT_URL`（未設定・空文字・非 `https://`・有効 `https://`）
  - **When** `parseServerEnv` で解析する
  - **Then** `DO_NOT_TRACK=1` または `TELEMETRY_REPORTING_ENABLED=false|0` または空/非 `https://` の `TELEMETRY_ENDPOINT_URL` 指定時は匿名テレメトリ送信が強制停止扱いとなり、未指定時は UI 設定（既定 OFF）へ委譲される。

---

## 6. 要確認事項

- **内蔵 `cloudflared` / `TUNNEL_TOKEN` の将来的な廃止判断**: Cloudflare Tunnel（Public Hostname）は CDN 利用規約上の動画配信制限対象となるため、現在は後方互換・一時検証用途として残しつつドキュメント上で非推奨としている。代替構成（Caddy / Nginx 直結・VPS 中継）への移行案内の定着状況を踏まえ、次期メジャーバージョン等で `cloudflared` 同梱および `TUNNEL_TOKEN` 受理を廃止するか継続検討する。
