# Tesroid

**Tesla-Optimized Self-Hosted Cloud Browser Streaming System**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

自宅サーバー（Linux / NAS / Windows Docker Desktop）上の Docker で動かした Google Chrome の画面と音声を、**テスラ車載ブラウザだけでそのまま視聴・タッチ操作できるセルフホスト型リモートブラウザ** です。

車に乗ったら純正ブラウザのブックマークを開くだけ。スマホを取り出したりテザリングを繋いだりする必要はなく、テスラのプレミアムコネクティビティ回線だけで、いつもの YouTube や動画サービスを車内ディスプレイで楽しめます。

<p align="center">
  <img src="docs/assets/hero-playback.jpg" alt="テスラ車載ブラウザでの動画再生と上部常設 HUD（LIVE 表示）" width="760" />
</p>

---

## 何ができるアプリなのか（Tesroid の魅力）

Tesroid は「車内で気楽に・クリーンに・安定して動画を観たい」というニーズに振り切って設計されています。

1. **セルフホスト費用以外は完全無料**
   - オープンソース（MIT ライセンス）として公開されており、アプリの利用料・月額サブスク・広告などは一切ありません。
   - 自宅の Linux PC・NAS・Windows PC（＋必要に応じて年数ドル程度の独自ドメイン等）の維持費だけでずっと使い続けられます。
2. **動画視聴に特化 ＆ 電波悪化に強いバッファリング対応**
   - テスラ車載ブラウザの「走行開始（D/Rレンジ）で動画が止まる」制約を回避し、同乗者が走行中も動画や Web コンテンツの視聴を継続できます（※1）。
   - トンネルや郊外など通信状況が悪化しやすいドライブ中でも再生が途切れにくいよう、**クライアント側最大 30 秒の先読みバッファリング＋サーバー側最大 10 秒の一時保持（合計最大 40 秒）＆ 自動追っかけ再生** に対応。10 秒を超える通信断ではサーバー側が自動で生成を一時停止して待機し、リアルタイムへ戻したいときは画面上の **`LIVE`** ボタンひとつで即座に最新位置へ同期できます。
   - 前席・後席モニターの同時視聴や、片手で押しやすいお気に入り切り替え・YouTube 専用検索バーなど、車内操作に最適化した専用 HUD を備えています。

   <img src="docs/assets/hud-buffer-gauge.png" alt="通信悪化時の 2 層バッファ表示（Local 5.3s / Server 5.1s）" width="460" />
   <br /><sub>▲ 通信遅延時の 2 層バッファ表示（水色: 端末側 Local バッファ / 橙色: サーバー側 Server バッファ）</sub>
3. **使うときの特別なアプリ起動や面倒な操作はゼロ**
   - スマートフォンで専用アプリを起動したり、画面ミラーリング／キャストを繋ぎ直したりする手間は一切不要です。
   - 車両の純正ブラウザから自分のサーバー URL を開いて PIN を入力すれば、数秒で前回の続きから視聴できます。
   - ブラウザを閉じて車から離れれば、サーバーは自動で省電力スリープ（CPU/GPU 負荷 0%）に入るため、サーバー側の管理操作もいりません。
4. **スマホの通信量を使わない（プレミアムコネクティビティのみで完結）**
   - スマホのテザリングや Wi-Fi 共有を使わず、車両の純正ブラウザと自宅サーバーが直接通信します。
   - スマートフォンのデータ通信量（ギガ）やバッテリーを消費せず、テスラの **プレミアムコネクティビティ（プレコネ）の通信のみ** で完結します。
5. **著作権や公衆送信権を侵害しない完全にクリーンな仕組み**
   - 動画の再配信や他者へコンテンツを公開する仕組みではなく、海賊版の配信も行いません。**自宅にある自分専用のブラウザ画面を、自分の車のディスプレイに映して操作する 1 対 1 のプライベートなリモート接続** であり、権利を侵害しないクリーンなソリューションです。
6. **YouTube 等のログイン情報をクラウドに出さない透明性**
   - 第三者のクラウドサーバーに Google / YouTube などのアカウント情報、Cookie、視聴履歴を預ける必要は一切ありません。
   - ログイン状態やブラウザ設定はすべて自分の手元のサーバー内（Docker ボリューム）だけで完結し、ソースコードもすべて公開されているため挙動が完全に透明です。接続時の PIN 認証や 10 回連続失敗時の自動緊急停止など、公開時のセキュリティ対策も備えています。

> [!NOTE]
> ※1 走行中の画面注視・操作はドライバー以外の同乗者のみが行ってください（詳細は末尾の「[安全運転に関する警告](#ライセンス--免責事項)」を参照）。

---

## どういう人に向いているのか

### こんな方におすすめです

- **上記の「Tesroid の魅力」に共感できる方**
  - 「怪しい外部サービスやサブスクには頼りたくない」「ログイン情報をクラウドに渡したくない」「法的にクリーンな形で、無料かつストレスなく車内で動画を観たい」という考え方に共感いただける方。
- **スマホのテザリングや毎回の接続操作から解放されたい方**
  - 乗車するたびにスマホを操作して画面を飛ばすのではなく、車載ディスプレイ単体・プレミアムコネクティビティ回線だけでサッと完結させたい方。
- **ある程度のネットワーク / サーバー知識があり、自分で試してみたい方**
  - 自宅の Linux マシン、ミニ PC、NAS、または Windows PC（Docker Desktop）などで Docker を動かしたり、Cloudflare Tunnel やリバースプロキシを使って自宅環境を HTTPS 公開したりする作業を試せる方（初心者向けの [かんたん導入ガイド](docs/QUICKSTART.md) も用意しています）。

### MCU2（Intel Atom 搭載車）でのデバッグ・最適化仲間を募集中

- 現状の Tesroid は **MCU3（AMD Ryzen 搭載車）** を中心に調整されており、Ryzen 環境では 30/60fps で快適に動作します。
- 一方で **MCU2（Intel Atom 搭載車）** では車載ブラウザ側の処理性能が厳しく、現状どうしても動作が重くなってしまう場面があります（軽量 2 秒バッファ設定などの対策は用意していますが、実車でのチューニングがまだ十分ではありません）。
- **「MCU2 の実車でデバッグログを取ったり、さらなる軽量化・最適化を一緒に手伝ってもいいよ！」という稀有なオーナー様・開発者の方** のご参加を心よりお待ちしています。Issue での動作報告や Pull Request での改善提案をぜひお寄せください。

---

## 車載ブラウザでの操作方法 & ログイン手順

車載ブラウザからサーバーの URL を開くと、フルスクリーン PIN 認証画面が表示されます。半角数字 4〜8 桁の PIN を入力して接続すると、そのまま自宅 Chrome の画面を利用できます。

テスラ車載ディスプレイ（15/17インチ）での快適な操作のために、画面上部に **常設 HUD（ヘッドアップディスプレイ）** を搭載しています。

```text
[ Top HUD ] ── [停止] [15ms / 60FPS] [LIVE] [60FPS] [2.0M] ── [YT検索] [キーボード] [戻る] [ホーム] [お気に入り] [設定]
  │
  ├── (YouTube 検索ボタンをタップで展開 ※YouTube 閲覧中のみ表示)
  │    [ YouTube 検索ドロワー ] ── [ 検索語 / URL 入力欄 ] [検索] [閉じる]
  │
  ├── (キーボードボタンをタップで展開)
  │    [ キーボードバー ] ── [ 入力欄 (テスラキーボード起動) ] [送信] [Enter] [BS] [Tab] [閉じる]
  │
  └── (お気に入りボタンをタップで展開)
       [ お気に入りドロワー ] ── [＋ 現在のページを追加] [編集 / 管理] [閉じる]
                              ── [YouTube (ホーム)] [Netflix] [ABEMA] ...
```

![YouTube 閲覧時の上部常設 HUD と専用検索アイコン表示](docs/assets/youtube-browse.jpg)
*▲ 固定幅の上部常設 HUD（YouTube 閲覧時は右側に専用検索ボタンを表示）*

### 1. 基本操作 (タッチ & ナビゲーション)
- **タップ / スワイプ**: 画面内の動画サムネイルやボタンを直接タップ。上下にスワイプすると慣性スクロールします。
- **戻る / ホーム**: ブラウザ履歴を戻る、またはお気に入りで「ホーム」に設定したサイトへ瞬時にジャンプします（初期設定は YouTube）。
- **YouTube 専用検索ボタン**: YouTube 閲覧中のみ HUD 右側先頭に虫眼鏡アイコンが表示され、タップすると検索ドロワーが展開して車載キーボードから検索語や URL を直接送信できます。他サイト閲覧時は自動的に非表示になります。
- **LIVE ボタン**: ネットワーク一時途絶時の追っかけ再生バッファをスキップし、最新の低遅延ライブ配信へ強制同期します。
- **画質・レート切替**: `24 / 30 / 60 FPS`（軽量プロファイル時は `24 / 30 FPS`）、`0.25M 〜 2.0M` ビットレートをワンタップで切り替え可能です。
- **先行バッファ深度 / 音質調整・完全リセット（設定ボタン）**: 走行環境に合わせて先行バッファ（オフ〜最大 30 秒）や音声ビットレート（128k〜320k）を調整でき、設定の「一般・配信」タブ最下部から保存データを完全リセットしてオンボードガイドからやり直すことも可能です。

![設定モーダル「一般・配信」タブ（タッチ専用ピッカー・即時反映・VAAPI 状態表示）](docs/assets/settings-console.jpg)
*▲ 設定・管理コンソール「一般・配信」タブ（すべての項目がタッチ専用ピッカー・即時反映に対応）*

### 2. お気に入り機能・ホーム設定の使い方
上部 HUD の **お気に入りボタン（星アイコン）** から、映像配信サービスやよく使うサイトへ 1〜2 タップで切り替えられます。

- **サイト切り替え**: お気に入りドロワーを開き、登録済みのサイトボタンを押すと即座に移動し、ドロワーは自動で閉じます。
- **閲覧中のページをお気に入りに追加**: ドロワー上部の **「＋ 現在のページを追加」** をタップすると、現在開いているページのタイトルと URL がそのまま登録されます。
- **お気に入りの編集・並び替え・ホーム変更**:
  - ドロワーの **「編集 / 管理」**（または HUD 右端の設定ボタン ➔ **「ブラウザ」タブ**）から管理画面を開きます。
  - サイトの追加・編集・削除・上下の並び替え、**「ホームに設定」** の切り替え、**「初期プリセットに戻す」** が行えます。
  - 設定内容はサーバー側（`/data/settings.json`）に保存されるため、スマホや PC から事前登録したお気に入りをそのまま車内で利用でき、コンテナ起動時の初期ページも「ホーム」に設定したサイトと連動します。
- **グローバル／サイト別 User-Agent（UA）設定**:
  - 設定の **「ブラウザ」タブ** から、全サイト共通のグローバル UA（標準・Windows・Android・任意に追加できるカスタムプリセット最大 20 件）と、お気に入りサイト別の個別 UA を表示名から選択できます（既定プリセットの TVer には標準で Windows UA が割り当てられています）。
  - 変更は Chrome を再起動せず CDP 経由で即時反映され、別サイトへ遷移した際も対象サイトの UA へ自動で切り替わります。

![お気に入りドロワーのワンタップ切り替えグリッド](docs/assets/favorites-drawer.jpg)
*▲ お気に入りドロワー（1〜2 タップで動画サイトへ切り替え・現在ページ登録が可能）*

### 3. Google / YouTube へのサインイン手順（文字入力方法）
テスラ車載ブラウザでは、映像キャンバスを直接タップしても車載キーボードが起動しない仕様となっています。サインインや検索は以下の手順で行ってください：

1. 画面上の **「Sign in (ログイン)」** ボタンをタップして Google ログイン画面を開きます。
2. 上部 HUD の **キーボードボタン** をタップして、キーボード入力バーを展開します。
3. 入力バーのテキスト欄をタップすると、**テスラ車載のソフトウェアキーボードが起動** します。
4. メールアドレスを入力し、**「送信」**（または **「Enter」**）を押すと、画面内の入力欄へ即座に入力されます。
5. **「次へ (Next)」** を押してパスワード入力画面へ進みます。
   > [!NOTE]
   > **パスキー（Passkey）が有効なアカウントの場合**:
   > 通常の Chrome では操作不能なパスキー選択ダイアログが出現しますが、Tesroid はこれを自動抑止します。画面内に **「別の方法を試す」** または **「パスワードを入力」** が表示されますので、パスワードを入力してサインインを完了してください。
6. パスワードも同様にキーボードバーから入力して **「Enter」** を押せばサインイン完了です。ログイン状態は永続化ボリュームに保存され、次回以降は自動ログインされます。

---

## 動作要件

- **アーキテクチャ**: `x86_64` (`amd64`) 専用
- **OS**:
  - Linux (`Ubuntu 20.04/22.04/24.04`, `Debian 11/12` 等)、NAS OS (`TrueNAS SCALE` 等)
  - Windows 10 / 11（**Docker Desktop for Windows** / WSL2 バックエンド有効環境 — PowerShell / CMD から直接起動可能で、別途 WSL2 Linux ディストリビューションの導入は不要）
- **GPU / エンコーダ**:
  - **Intel Quick Sync Video (VAAPI)**: 第5世代 Broadwell 以降は `iHD`、それ以前の旧世代（Haswell 等）は `i965` (`i965-va-driver-shaders`) に対応（起動時に自動判定）
  - **AMD Radeon GPU (VAAPI)**: `radeonsi` に対応（コンテナ内の Ubuntu 24.04 `Mesa 25.2.x` により RDNA 4 を含む新旧 Radeon に対応。起動時に自動判定）
  - **Windows (Docker Desktop / WSL2 D3D12 + `libx264` 自動フォールバック)**: [`docker-compose.windows.yml`](docker-compose.windows.yml) により `/dev/dxg` + `/usr/lib/wsl` の D3D12 ブリッジ構成に対応。Docker Desktop 側で `vgem`（`/dev/dri/renderD*`）が露出されない環境や、D3D12 VAAPI エンコード非対応 GPU（例: AMD RX 9070 XT の WSL UMD 制限）では、`ENCODER_MODE=auto`（既定値）により自動的に **`libx264` ソフトウェアエンコード** へ安全にフォールバックします
  - **マルチ GPU / GPU なし環境**: Linux では `/dev/dri/renderD*` を自動走査し、NVIDIA (`0x10de`) より Intel / AMD の VAAPI ノードを優先選択します。VAAPI 非対応 GPU・GPU なし環境では `ENCODER_MODE=auto` / `software` により `libx264` で動作可能です
- **動作確認済み GPU / 環境**:
  | GPU / 環境 | アーキテクチャ / 方式 | ドライバ / バックエンド | 動作確認状況 | 備考 |
  | :--- | :--- | :--- | :--- | :--- |
  | **Intel UHD Graphics 630** | Coffee Lake (第8/9世代 Core) | `iHD` (VAAPI) | 動作確認済み | 開発基準環境（1280x720@30/60fps 安定動作） |
  | **Intel UHD Graphics 600** | Gemini Lake (Celeron 等) | `iHD` (VAAPI) | 動作確認済み | 省電力 iGPU 環境（パフォーマンス調整・軽量プリセット等により安定動作） |
  | **Windows 10/11 + Docker Desktop** (AMD Radeon RX 9070 XT) | D3D12 ブリッジ + 自動フォールバック | `libx264` (Software) | 動作確認済み | Docker Desktop 既定 VM では `vgem` 不在および RX 9070 XT WSL UMD のため `ENCODER_MODE=auto` により `libx264` へ自動フォールバックし 1280x720@30fps でリアルタイム動作（他 GPU での D3D12 報告も募集中） |
  | **AMD Radeon (Linux)** | RDNA 3/4 系等 (Ubuntu 24.04 Mesa 25.2.x) | `radeonsi` (VAAPI) | 動作確認済み | RX 9070 XT 実機で検証済: 起動時の `radeonsi` / レンダーノード自動判定、H.264 VAAPI エンコード（`scale_vaapi` GPU CSC 有効・VCN で 1280x720@30 を 20 倍超の速度で処理） |
  | **旧世代 Intel iGPU** | Haswell 以前 | `i965` (VAAPI) | 動作確認済み | Intel HD Graphics 4600 (Core i5-4590) で H.264 ハードウェアエンコード動作確認。`vainfo` プローブで `iHD` 非対応時に自動選択 |
- **メモリ**: 2 GB 以上推奨
- **ソフトウェア**: Docker Engine 24.0+ / Docker Compose v2.0+（Windows は Docker Desktop for Windows）
- **ネットワーク**: テスラ車載ブラウザから接続する場合は **公的 CA による HTTPS (SSL/TLS) 環境** が必須です（詳細は [docs/NETWORK.md](docs/NETWORK.md) を参照）
- **車両環境**: MCU3（AMD Ryzen 搭載車）推奨。MCU2（Intel Atom 搭載車）は動作が重くなるため実験的サポート（デバッグ・最適化協力者を募集中）

### 注意が必要な環境・非対応環境

Tesroid は低遅延・省リソースを実現するため、ハードウェア支援エンコード（VAAPI）を推奨しつつ、非対応環境向けには `ENCODER_MODE=auto` による `libx264` ソフトウェアフォールバックも備えています：

| 環境 | 対応状況 | 主な理由 |
| :--- | :---: | :--- |
| **Windows PC (Docker Desktop / WSL2)** | 対応（運用注意） | [`docker-compose.windows.yml`](docker-compose.windows.yml) で PowerShell / CMD から直接起動できます（`d3d12` VAAPI が使えない環境では自動的に `libx264` へフォールバック）。ただし PC のスリープ移行や Windows Update 自動再起動で接続が途切れやすいため、24時間常時稼働用途には Linux / NAS を推奨します。 |
| **格安 VPS / GPU なしクラウド VM** | 動作可能（非推奨） | `ENCODER_MODE=auto` / `software` による `libx264` CPU エンコードで動作可能ですが、快適動作には 2〜4 vCPU / 2GB〜4GB RAM 以上のスペックと高い CPU 負荷（月額コスト増）を伴うため非推奨です。 |
| **ARM CPU 搭載 NAS 等 (Raspberry Pi / ARM64 NAS)** | 非対応 | `x86_64` (`amd64`) 専用設計であり、Google Chrome Stable (`amd64`) および `x86_64` 向けコンテナイメージに依存しているため動作しません。 |

---

## クイックスタート (Docker Compose)

### かんたん導入（推奨：Docker Compose ＋ Cloudflare Tunnel）

**最も簡単でおすすめの導入方法です。** 公開済みベースイメージ（`ghcr.io/ranasgenoa/tesroid:latest`）と **Cloudflare Tunnel（`TUNNEL_TOKEN`）** を組み合わせることで、**Docker ビルド不要・ルーターのポート開放不要・SSL 証明書の手動取得なし** で、テスラ車載ブラウザ必須の HTTPS/WSS 公開まで迷わず完了できます（初回起動時にコンテナが Google Chrome を自動取得します）。

> [!TIP]
> **初心者向けステップバイステップガイドを用意しています**
> Cloudflare の無料アカウント登録から安価な独自ドメイン購入（年 \$5 前後〜）、`TUNNEL_TOKEN` 発行、Docker Compose 起動までを順番に解説しています：
> **[かんたん導入ガイド (docs/QUICKSTART.md)](docs/QUICKSTART.md)**

- **方法 A: Docker Compose コピペ導入（一番おすすめ）**
  - **Linux / NAS**: [`docker-compose.prebuilt.yml`](docker-compose.prebuilt.yml) を取得し、`.env` に `TUNNEL_TOKEN` を貼り付けて `docker compose -f docker-compose.prebuilt.yml up -d` を実行するだけで起動します（手順の詳細は [docs/QUICKSTART.md](docs/QUICKSTART.md)）。
  - **Windows（Docker Desktop for Windows）**: [`docker-compose.windows.yml`](docker-compose.windows.yml) を取得し、PowerShell / CMD から `docker compose -f docker-compose.windows.yml up -d` を実行して直接起動できます（別途 WSL2 Linux ディストリビューションの導入は不要。手順は [docs/QUICKSTART.md](docs/QUICKSTART.md)）。
- **方法 B: ワンショット導入スクリプト（x86_64 Linux 向け・WSL2 Linux ディストリも副次的に対応）**
  Ubuntu / Debian 等の Linux 環境（および副次的に WSL2 Linux ディストリビューション内）では、Docker 確認・GPU 権限設定・マルチ GPU / ドライバ自動検出・設定ファイル生成・起動までを対話式で一括実行できます（途中で `TUNNEL_TOKEN` の貼り付けにも対応）：
  ```bash
  curl -fsSL https://raw.githubusercontent.com/RanasGenoa/Tesroid/main/scripts/install.sh -o install.sh
  bash install.sh
  ```
  （リポジトリをクローン済みの場合は `bash scripts/install.sh`）

### 高度なセットアップ（ローカルビルド・自前リバースプロキシ・NAS 運用向け）

ソースコードからのローカルイメージビルド、TrueNAS SCALE 等の NAS 環境での構築、Caddy / Nginx / DuckDNS / VPS を用いた公開構成については、以下の詳細ガイドを参照してください：
- **デプロイ・ローカルビルド・保守・トラブルシューティング**: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- **外部公開・リバースプロキシ（Caddy / Nginx / VPS）構成**: [docs/NETWORK.md](docs/NETWORK.md)

> [!IMPORTANT]
> 本リポジトリの `Dockerfile` からビルドした Google Chrome 同梱イメージは、Google Chrome の利用規約に基づきパブリックレジストリへ再配布しないでください。配布済みの `ghcr.io/ranasgenoa/tesroid:latest` は Chrome 非同梱のベースイメージであり、ユーザー環境での初回起動時に公式パッケージを取得します。

<details>
<summary>ローカルビルド版の最小手順（開発者・カスタマイズ向け）</summary>

```bash
# 1. リポジトリのクローン
git clone https://github.com/RanasGenoa/Tesroid.git
cd Tesroid

# 2. 環境変数ファイルの作成（必要に応じてポート等を調整）
cp .env.example .env

# 3. コンテナイメージのローカルビルド & バックグラウンド起動
docker compose up -d --build

# 4. ヘルスチェック確認
curl http://localhost:9001/api/health
```

初回アクセス時にブラウザ上で **初期セットアップウィザード** が表示されます。認証用 PIN コード（**半角数字 4〜8 桁 / 0〜9 の数字のみ**）を設定してください。

</details>

### 主要な環境変数 (`.env`)

| 変数名 | デフォルト値 | 説明 |
| :--- | :--- | :--- |
| `TESROID_PORT` | `9001` | ホスト側に公開する HTTP / WebSocket ポート |
| `ENCODER_MODE` | `auto` | エンコーダ動作モード（`auto`: NVENC → VAAPI 優先・不可時 `libx264` 自動フォールバック / `nvenc` / `vaapi` / `software`） |
| `VAAPI_DEVICE` | *(自動検出)* | 使用する VAAPI レンダーノード（未指定時は `/dev/dri/renderD*` を走査し Intel/AMD を優先選択、D3D12/`software` 時は空欄可） |
| `LIBVA_DRIVER_NAME` | *(自動判定)* | VAAPI ドライバ名（空欄または `auto` で自動判定。手動指定: `iHD` / `i965` / `radeonsi` / `d3d12`） |
| `TUNNEL_TOKEN` | *(空)* | Cloudflare Tunnel コネクタ用トークン（設定時は内蔵 `cloudflared` を自動起動） |

---

## 外部公開 & テスラ車載ブラウザ接続

テスラ車載ブラウザ（Chromium）のセキュリティ仕様により、`WebCodecs API` は **セキュアコンテキスト（HTTPS）** でのみ有効化されます（非暗号化 HTTP や自己署名証明書では動作しません）。

環境に応じた推奨構築手順と設定テンプレートは **[docs/NETWORK.md](docs/NETWORK.md)** を参照してください：

- **Cloudflare Tunnels (推奨・ポート開放不要)**: CGNAT 回線や自宅ルーターのポート開放なしで安全に HTTPS/WSS 公開
- **Caddy / Nginx リバースプロキシ**: 独自ドメイン + Let's Encrypt 自動証明書取得と低遅延設定（`proxy_buffering off`）
- **クラウド VM / VPS**: ファイアウォール（UFW）とリバースプロキシの組み合わせ

### PC ブラウザでのローカル検証
LAN 内の別 PC から HTTPS 構成前に動作テストを行う場合は、付属のローカルプロキシを使用することで `http://localhost:9001`（セキュアコンテキスト扱い）として検証できます：

```bash
TARGET_HOST=<DOCKER_HOST_IP> npm run proxy
```

---

## アーキテクチャ & 技術的な特徴

```text
[ Tesla In-Car Browser (Client) ]
        │  HTTPS / WSS (Port 443 via Reverse Proxy / Cloudflare Tunnel)
        │  - WebCodecs VideoDecoder -> <canvas> zero-copy rendering
        │  - Web Audio API (Opus low-latency playback & A/V sync)
        ▼
[ Docker Host (Linux / VPS / NAS / Windows Docker Desktop) ]
  └── [ Container: tesroid (Ubuntu 24.04 / Single Container) ]
        ├── GPU Passthrough : /dev/dri (Intel iHD/i965, AMD radeonsi) or /dev/dxg (Windows D3D12)
        ├── Virtual Display : Xvfb (:99) + Openbox (undecorated window)
        ├── Virtual Audio   : PulseAudio (unix:/tmp/pulse-socket, virtual_sink)
        ├── Cloud Browser   : Google Chrome Stable (CDP Page Script Injection)
        ├── Media Encoder   : FFmpeg (x11grab -> h264_vaapi / libx264 fallback + libopus)
        └── Streaming Server: Node.js Fastify (Multiplexed WS + CDP Touch Bridge)
```

<details>
<summary>技術的な実装詳細（WebCodecs / VAAPI / CDP タッチ / 省電力制御など）</summary>

1. **Dレンジ走行中のブラックアウト完全回避 (Canvas2D + WebCodecs)**
   - テスラ車載 OS は走行開始（D/Rレンジ投入）時にブラウザ内のすべての `<video>` 要素を強制停止します。
   - Tesroid は `<video>` タグを一切使用せず、単一 WebSocket から受信した H.264 ストリームを **WebCodecs API (`VideoDecoder`)** でデコードし、**HTML5 `<canvas>`** に直接描画します（サーバー側での AVCC 事前パッキングによりクライアント側のメモリ負荷と GC を最小化）。
2. **FFmpeg VAAPI ハードウェアエンコード ＆ `libx264` 自動フォールバック**
   - **映像デコード・描画**: コンテナ内の Google Chrome は `--disable-gpu` により描画・デコードともソフトウェアへ固定します（Xvfb 仮想画面での安定性のため、GPU プロセスの連続クラッシュ cascade を回避）。ハードウェア アクセラレーションは FFmpeg による出力ストリームのエンコード側に適用されます。
   - **映像・音声エンコード**: FFmpeg が X11 仮想画面を直接キャプチャし、`h264_vaapi`（ゼロ遅延）+ `libopus`（20ms 低遅延フレーム）でリアルタイム配信。ハードウェアエンコード（VAAPI / NVENC）が利用できない環境では `ENCODER_MODE=auto` により自動的に `libx264`（既定 `-preset veryfast -tune zerolatency`）へフォールバック。
3. **CDP ネイティブ静電容量タッチ & 慣性スクロール**
   - Chrome DevTools Protocol (`Input.dispatchTouchEvent`) により Blink エンジンへ直接マルチタッチイベントを注入し、滑らかな慣性スクロールと正確なタップ操作を実現。
4. **車載ソフトウェアキーボード対応 & WebAuthn 抑止**
   - `<canvas>` タッチで OS キーボードが開かないテスラ車載ブラウザ向けに、HUD の DOM `<input>` から CDP (`Input.insertText`) で文字を注入します。
   - パスキー設定済み Google アカウントのログイン時に操作不能になる Chrome ネイティブダイアログも自動抑止し、パスワード入力へ安全にフォールバックさせます。
5. **省電力オートスリープ & 即時レジューム (`SIGSTOP` / `SIGCONT`)**
   - クライアント切断後、一定時間経過で Chrome プロセスツリーを `SIGSTOP` で自動凍結し、CPU/GPU 使用率を 0% に下げる。再接続時に `SIGCONT` でミリ秒単位で復帰します。
6. **フルスクリーン PIN 認証 & 自動ロックアウト**
   - 外部公開時のブルートフォース攻撃を防ぐため、**10回連続で PIN を誤入力した時点でサーバープロセスを即座に緊急停止（`exit 1`）** します。
7. **ブラウザプロファイルの永続化 (`/data/chrome-profile`)**
   - `/data/chrome-profile` は Docker ボリュームとして永続化されるため、コンテナ再起動後もログイン状態や Cookie が保持されます（初期化手順・V0.X からのアップグレード案内は [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) を参照）。

詳細仕様は [docs/OPTIMIZATION_KNOWLEDGE.md](docs/OPTIMIZATION_KNOWLEDGE.md) を参照してください。

</details>

> [!NOTE]
> **V0.8.0（V0.X 系）から V2 へアップグレードする場合**:
> V2 では設定ファイル（`settings.json`）とブラウザプロファイル（`chrome-profile`）の構造が刷新されています。旧データを保持したまま V2 へ更新すると起動時に自動で初期化確認画面が表示され、旧 PIN で承認すると非互換データを安全に削除してコンテナを再起動し、初回オンボードガイドから再設定できます（詳細は [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)）。

---

## 開発・テストコマンド

```bash
# 依存パッケージのインストール（npm workspaces 一括）
npm install

# リント・フォーマット・厳格型チェック (Biome + tsc)
npm run check

# 単体テスト・結合テスト・ガードレールテストの実行 (Vitest)
npm test

# フロントエンド & バックエンドのビルド確認
npm run build

# ローカルコンテナのビルド & 起動
docker compose up -d --build
```

---

## ドキュメント一覧

- **[docs/QUICKSTART.md](docs/QUICKSTART.md)**: かんたん導入ガイド（Cloudflare 登録〜ドメイン購入〜Docker Compose ＋ `TUNNEL_TOKEN` 起動）
- **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**: 高度なデプロイメント・運用・保守ガイド（ローカルビルド / NAS / ロックアウト解除 / VAAPI 診断）
- **[docs/NETWORK.md](docs/NETWORK.md)**: 外部公開 & ネットワーク設定詳細ガイド（Cloudflare Tunnel 技術仕様 / Caddy / Nginx / VPS）
- **[CONTRIBUTING.md](CONTRIBUTING.md)**: コントリビューション・ブランチ運用 & バージョニングガイド
- **[docs/OPTIMIZATION_KNOWLEDGE.md](docs/OPTIMIZATION_KNOWLEDGE.md)**: 描画最適化・ヒステリシス制御・CDP ネイティブタッチ技術仕様書
- **[AGENTS.md](AGENTS.md)**: 開発者・コントリビューター・AI エージェント向け設計ガイド
- **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**: サードパーティライセンス表記および再配布に関する注意事項

---

## ライセンス & 免責事項

本プロジェクトのソースコードは **[MIT License](LICENSE)** の下で公開されています。サードパーティ製ライブラリおよびビルド時に取得される外部パッケージのライセンスについては [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) をご確認ください。

- **商標に関する免責事項**: "Tesla" は Tesla, Inc. の登録商標です。"Google Chrome" および "YouTube" は Google LLC の商標です。本プロジェクトは独立したオープンソースプロジェクトであり、Tesla, Inc. および Google LLC とは一切関係ありません（非公式・非提携）。
- **安全運転に関する警告**: 走行中のドライバーによる画面注視やタッチ操作は大変危険であり、各国の道路交通法により禁止されています。走行中の操作・視聴は必ず同乗者のみが行い、ドライバーは常に安全運転に専念してください。本ソフトウェアの使用により生じたいかなる損害・事故についても開発者は一切の責任を負いません。
