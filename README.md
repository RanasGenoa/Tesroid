# Tesroid

**Tesla-Optimized Self-Hosted Cloud Browser Streaming System**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

自宅サーバー（Linux / NAS / Windows Docker Desktop）上の Docker で動かした Google Chrome の画面と音声を、**テスラ車載ブラウザだけでそのまま視聴・タッチ操作できるセルフホスト型リモートブラウザ** です。

車に乗ったら純正ブラウザのブックマークを開くだけ。スマホを取り出したりテザリングを繋いだりする必要はなく、テスラのプレミアムコネクティビティ回線だけで、いつもの YouTube や動画サービスを車内ディスプレイで楽しめます。

<p align="center">
  <img src="docs/assets/hero-playback.jpg" alt="テスラ車載ブラウザでの動画再生と上部常設 HUD（LIVE 表示）" width="760" />
</p>

> [!TIP]
> **詳しい使い方・4 つのネットワーク方式・NAS 別ガイド・トラブルシュートはオンラインヘルプ（Wiki）へ集約しました**
> - **まずはここから（最短導入）**: [かんたん導入ガイド（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/quickstart)（Linux / NAS / Windows のタブ切替付きで、ポート開放不要の推奨構成を 1 本道で案内）
> - **オンラインヘルプ（Wiki）**: [オンラインヘルプ（Wiki）](https://ranasgenoa.github.io/Tesroid/latest/)（起動後の設定画面 `?` ボタンからバージョン対応 URL とスマホ用 QR も開けます）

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
   - ログイン状態やブラウザ設定はすべて自分の手元のサーバー内（Docker ボリューム）だけで完結し、ソースコードもすべて公開されているため挙動が完全に透明です。接続時の PIN 認証や 10 回連続失敗時の自動緊急停止、認証 IP レート制限に加え、オプションのデバイス認証（管理用スマホ承認・PIN 省略ログイン）も備えています。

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
  - 自宅の Linux マシン、ミニ PC、NAS、または Windows PC（Docker Desktop）などで Docker を動かしたり、リバースプロキシ（Caddy / Nginx）や VPS を使って自宅環境を HTTPS 公開したりする作業を試せる方（初心者向けの [かんたん導入ガイド（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/quickstart) も用意しています）。

### MCU2（Intel Atom 搭載車）でのデバッグ・最適化仲間を募集中

- 現状の Tesroid は **MCU3（AMD Ryzen 搭載車）** を中心に調整されており、Ryzen 環境では 30/60fps で快適に動作します。
- 一方で **MCU2（Intel Atom 搭載車）** では車載ブラウザ側の処理性能が厳しく、現状どうしても動作が重くなってしまう場面があります（軽量 2 秒バッファ設定などの対策は用意していますが、実車でのチューニングがまだ十分ではありません）。
- **「MCU2 の実車でデバッグログを取ったり、さらなる軽量化・最適化を一緒に手伝ってもいいよ！」という稀有なオーナー様・開発者の方** のご参加を心よりお待ちしています。Issue での動作報告や Pull Request での改善提案をぜひお寄せください。

---

## 車載ブラウザでの操作の概要

URL を開いて 4〜8 桁の PIN（または承認済み端末の PIN 省略ログイン）で接続すると、画面上部の **常設 HUD** から片手で操作できます。

![YouTube 閲覧時の上部常設 HUD と専用検索アイコン表示](docs/assets/youtube-browse.jpg)
*▲ 上部常設 HUD（YouTube 閲覧時は右側に専用検索ボタンを表示）*

- **タッチ / スワイプ**: 画面を直接タップ＆慣性スクロール。**`LIVE`** ボタンでバッファをスキップして最新位置へ即時同期。
- **YouTube 専用検索 / キーボードバー**: 車載ソフトウェアキーボードから検索語や Google ログイン情報を入力（パスキー選択ダイアログも自動抑止）。
- **お気に入り / サイト別 UA**: 登録済み動画サイトへ 1〜2 タップで切り替え（既定で TVer は Windows UA を割り当て済み）。
- **設定・品質統計・オンラインヘルプ**: 歯車アイコンから画質・デバイス認証（管理スマホ承認）・品質統計（P2P / TURN / WebSocket・エンコーダ・CPU）を確認でき、ヘッダーの **`?`** ボタンからバージョン対応オンラインヘルプ URL とスマホ用 QR を表示できます。

詳しい操作マニュアルは **[使い方ガイド（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/usage/)** および **[デバイス認証ガイド（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/usage/device-auth)** をご覧ください。

---

## 動作要件

- **アーキテクチャ**: `x86_64` (`amd64`) 向けに公開。ARM64 は [CPU 版のローカルビルド](docs/DEPLOYMENT.md#arm64-で-cpu-版をローカルビルドする場合) で利用可能
- **OS**: Linux (`Ubuntu / Debian / TrueNAS SCALE` 等)、Windows 10 / 11（Docker Desktop for Windows / WSL2 バックエンド）
- **メモリ / ソフトウェア**: 2 GB 以上推奨 / Docker Engine 24.0+ & Docker Compose v2.0+
- **ネットワーク**: テスラ車載ブラウザ接続には **公的 CA による有効な HTTPS 接続**（WebSocket または WebRTC DataChannel）が必須（[4 つのネットワーク方式（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/network/) / [docs/NETWORK.md](docs/NETWORK.md)）
- **車両環境**: MCU3（AMD Ryzen 搭載車）推奨。MCU2（Intel Atom 搭載車）は実験的サポート（デバッグ・最適化協力者を募集中）

### GPU / エンコーダ対応状況

Tesroid は単一の [`docker-compose.yml`](docker-compose.yml) で 3 つのプロファイル（`vaapi` / `nvidia` / `cpu`）を提供し、環境に応じて最適なエンコーダ（`ENCODER_MODE=auto`）を選択します。

| GPU / 環境 | プロファイル | 方式 / ドライバ | 状況 | 備考 |
| :--- | :--- | :--- | :---: | :--- |
| **Intel iGPU (Broadwell 以降)** | `vaapi` | `iHD` (VAAPI) | 動作確認済み | UHD 630 / 600（Celeron J4125）/ UHD 24EUs（Intel N100 / N150）等で 1280x720@30/60fps 安定動作 |
| **旧世代 Intel iGPU (Haswell 以前)** | `vaapi` | `i965` (VAAPI) | 動作確認済み | Core i5-4590 (HD Graphics 4600 / Proxmox Ubuntu VM) で確認。`vainfo` で自動選択 |
| **AMD Radeon (Linux)** | `vaapi` | `radeonsi` (VAAPI) | 動作確認済み | RX 9070 XT 等 (Ubuntu 24.04 Mesa 25.2.x) で検証済 |
| **NVIDIA GPU (Linux / Windows WSL2)** | `nvidia` | `h264_nvenc` (NVENC) | 実装済み（v2.x 検証中） | v0.x で RTX 4060 Laptop 動作確認済。v2.x では一部環境（eGPU 等）で黒画面報告あり。不可時は `libx264` へ自動降格（`cpu` へ切替可） |
| **Windows (非 NVIDIA) / VPS / GPU なし** | `cpu` | `libx264` (Software) | 動作確認済み | Windows 11 Docker Desktop（Ryzen 7 5800X + RX 9070 XT / RTX 4060 Laptop 等）で 30fps 実用動作。VPS は 2〜4 vCPU 推奨 |

#### コミュニティ動作確認済み環境（実機報告）

フォーラムや Issue で動作報告をいただいた代表的な環境です（いずれも `x86_64`）：

| 環境・機種 | CPU / GPU | OS / Docker 環境 | エンコーダ | 備考 |
| :--- | :--- | :--- | :--- | :--- |
| **UGREEN NASync DXP2800** | Intel N100 / UHD Graphics 24EUs (RAM 8GB) | Debian 12 / UGREEN Docker | VAAPI (`iHD`) | 1280x720@30fps リアルタイム動作（MCU3 で快適） |
| **QNAP TS-453D** | Intel Celeron J4125 / UHD Graphics 600 (RAM 16GB) | QTS / Container Station | VAAPI (`iHD`) | Model Y (Juniper) 前席・後席モニター動作確認 |
| **省電力ミニ PC** | Intel N150 (RAM 16GB) | Debian（Home Assistant 兼用） | VAAPI (`iHD`) | 導入・動画再生動作確認 |
| **自作 / 仮想化ホスト** | Core i5-4590 / HD Graphics 4600 (Haswell) | Proxmox + Ubuntu VM | VAAPI (`i965`) | GPU パススルーで H.264 HW エンコード確認 |
| **Windows 11 PC / ノート** | Ryzen 7 5800X / Ryzen 7 7735HS / DeskMini B760 等 | Windows 11 Docker Desktop (WSL2) | `libx264` (`cpu`) | ソフトウェアエンコードで 30fps 実用動作 |

#### NVIDIA GPU を使用する場合の事前準備

`nvidia` プロファイル（`h264_nvenc`）を利用するには、起動前にホスト環境側で以下が準備されている必要があります（非対応・未設定時は `ENCODER_MODE=auto` で `libx264` へ自動フォールバックします）：

- **Windows 10 / 11（Docker Desktop for Windows）**:
  - NVENC 対応の NVIDIA GPU ＋ 最新の **Windows 用 NVIDIA 公式ドライバ**（Game Ready / Studio）
  - Docker Desktop の **Settings ➔ General ➔ `Use the WSL 2 based engine`** が有効（Linux コンテナモード）。※ Windows Docker Desktop では **NVIDIA Container Toolkit の手動導入や別途 WSL2 Linux ディストリビューションの導入は不要** です。
- **Linux（Ubuntu / Debian 等）**:
  - NVENC 対応の NVIDIA GPU ＋ **Linux 用 NVIDIA 公式ドライバ**（`nouveau` は不可）
  - **NVIDIA Container Toolkit** を導入し、Docker に `nvidia` ランタイムを登録：
    ```bash
    sudo nvidia-ctk runtime configure --runtime=docker
    sudo systemctl restart docker
    ```
- **事前確認コマンド（Windows PowerShell / Linux 共通）**:
  ```bash
  nvidia-smi -L
  docker run --rm --gpus all ubuntu:24.04 nvidia-smi
  ```
  具体的な起動手順は [クイックスタート（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/quickstart)、コンテナ内の NVENC / VAAPI 診断および黒画面時の切り分けは [トラブルシューティング（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/reference/troubleshooting)（または [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#3-品質統計タブvaapi--エンコーダバックエンドの動作診断)）を参照してください。

> [!NOTE]
> Windows PC はスリープや Windows Update で接続が途切れやすいため、24 時間常時稼働には Linux / NAS を推奨します。

---

## クイックスタート & 4 つのネットワーク方式

公開イメージ（初回起動時に Google Chrome を自動取得）を使うことで、**ビルド不要** で導入できます。

- **最短導入（ここだけ見れば OK）**: **[クイックスタート（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/quickstart)**
  - **Linux / NAS（Docker GUI）/ Windows** の 3 環境別に、自宅ポート開放不要・自宅 IP 非公開で確実に車載接続できる **方式 3（WebRTC + Cloudflare Workers + TURN）** の 1 本道手順を案内しています（テスラ車載ブラウザは固定 Wi-Fi を含め P2P 不可のため TURN 必須・デバイス認証 ON 必須）。
- **4 つのネットワーク方式（＋ VPS 応用）から選ぶ**: **[4 つのネットワーク方式の選び方（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/network/)**
  - **[方式 1](https://ranasgenoa.github.io/Tesroid/latest/network/selfhost-ws)**: WebSocket + 自宅ポート開放（Caddy / Nginx による完全無料 100% セルフホスト）
  - **[方式 2](https://ranasgenoa.github.io/Tesroid/latest/network/selfhost-webrtc)**: WebRTC + 自宅ポート開放（車載利用時は TURN 必須）
  - **[方式 3](https://ranasgenoa.github.io/Tesroid/latest/network/cloudflare-webrtc)**: WebRTC + Cloudflare Workers + TURN（ポート開放不要・クイックスタート標準）
  - **[方式 4](https://ranasgenoa.github.io/Tesroid/latest/network/turn-relay)**: TURN リレー詳細（Cloudflare Realtime TURN 月 1,000 GB 無料 / 自前 `coturn` 定額運用）
- **環境変数リファレンス / NAS 別ガイド / トラブルシュート**: [環境変数一覧](https://ranasgenoa.github.io/Tesroid/latest/reference/env) / [NAS ガイド](https://ranasgenoa.github.io/Tesroid/latest/nas/) / [トラブルシューティング](https://ranasgenoa.github.io/Tesroid/latest/reference/troubleshooting)

> [!WARNING]
> Cloudflare Tunnel（Public Hostname）および Quick Tunnels は Cloudflare CDN 利用規約上の動画配信制限対象となるため **常用非推奨** です（詳細は [docs/NETWORK.md](docs/NETWORK.md)）。

> [!IMPORTANT]
> 本リポジトリの `Dockerfile` からビルドした Google Chrome 同梱イメージは、Google Chrome の利用規約に基づきパブリックレジストリへ再配布しないでください。

---

## アーキテクチャ & 技術的な特徴

```text
[ Tesla In-Car Browser (Client) ]
        │  HTTPS + Multiplexed WebSocket (WSS) or WebRTC DataChannel
        │  (Reverse Proxy / VPS or BYO Cloudflare Workers Relay + STUN/TURN)
        │  - WebCodecs VideoDecoder -> <canvas> zero-copy rendering
        │  - Web Audio API (Opus low-latency playback & A/V sync)
        ▼
[ Docker Host (Linux / VPS / NAS / Windows Docker Desktop) ]
  └── [ Container: tesroid (Ubuntu 24.04 / Single Container) ]
        ├── GPU Passthrough : /dev/dri (Intel / AMD VAAPI) or NVIDIA NVENC
        ├── Virtual Display : Xvfb (:99) + Openbox (undecorated window)
        ├── Virtual Audio   : PulseAudio (unix:/tmp/pulse-socket, virtual_sink)
        ├── Cloud Browser   : Google Chrome Stable (CDP Page Script Injection)
        ├── Media Encoder   : FFmpeg (x11grab -> h264_nvenc / h264_vaapi / libx264 + libopus)
        └── Streaming Server: Node.js Fastify (WS / WebRTC DataChannel + CDP Touch Bridge)
```

<details>
<summary>技術的な実装詳細（WebCodecs / VAAPI / CDP タッチ / 省電力制御など）</summary>

1. **Dレンジ走行中のブラックアウト完全回避 (Canvas2D + WebCodecs)**
   - テスラ車載 OS は走行開始（D/Rレンジ投入）時にブラウザ内のすべての `<video>` 要素を強制停止します。
   - Tesroid は `<video>` タグを一切使用せず、単一の多重化接続（WebSocket または WebRTC DataChannel）から受信した H.264 ストリームを **WebCodecs API (`VideoDecoder`)** でデコードし、**HTML5 `<canvas>`** に直接描画します（サーバー側での AVCC 事前パッキングによりクライアント側のメモリ負荷と GC を最小化）。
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
6. **フルスクリーン PIN 認証 & 自動ロックアウト・デバイス認証（オプション）**
   - 外部公開時のブルートフォース攻撃を防ぐため、認証 IP レート制限に加え、**10回連続で PIN を誤入力した時点でサーバープロセスを即座に緊急停止（`exit 1`）** します。
   - 固定ドメイン HTTPS 環境（`*.workers.dev` や独自ドメイン等）では、設定モーダル「一般・配信」タブから **デバイス認証（既定 OFF）** を有効化でき、管理用スマホで承認していない端末を PIN 検証前に遮断（ロックアウト DoS 防止）したり、承認済み車載ブラウザの **PIN 省略ログイン** を利用したりできます（管理スマホ紛失時の `device-auth.json` 削除復旧手順は [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) を参照）。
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

# ローカルコンテナのビルド & 起動（プロファイルは環境に合わせて vaapi / nvidia / cpu を選択）
docker build --build-arg INSTALL_CHROME=true -t ghcr.io/ranasgenoa/tesroid:latest .
COMPOSE_PROFILES=vaapi docker compose up -d --remove-orphans
```

---

## ドキュメント一覧

- **[オンラインヘルプ（Wiki）](https://ranasgenoa.github.io/Tesroid/latest/)**: 検索・環境切替タブ付きの公式ガイド（[クイックスタート](https://ranasgenoa.github.io/Tesroid/latest/quickstart) / [使い方](https://ranasgenoa.github.io/Tesroid/latest/usage/) / [4 つのネットワーク方式](https://ranasgenoa.github.io/Tesroid/latest/network/) / [NAS ガイド](https://ranasgenoa.github.io/Tesroid/latest/nas/) / [環境変数](https://ranasgenoa.github.io/Tesroid/latest/reference/env) / [トラブルシュート](https://ranasgenoa.github.io/Tesroid/latest/reference/troubleshooting)）
- **[docs/QUICKSTART.md](docs/QUICKSTART.md)**: リポジトリ内（オフライン／タグ時点参照用）の最短クイックスタート（Linux / NAS / Windows × 方式 3 + TURN）
- **[docs/CLOUDFLARE_WEBRTC_GUIDE.md](docs/CLOUDFLARE_WEBRTC_GUIDE.md)**: ポート開放ゼロ・Cloudflare Workers + WebRTC 完全導入ガイド（時限 TURN・品質統計確認）
- **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** / **[docs/NETWORK.md](docs/NETWORK.md)**: 高度なデプロイ・ローカルビルド・保守・ネットワーク詳細
- **[docs/OPTIMIZATION_KNOWLEDGE.md](docs/OPTIMIZATION_KNOWLEDGE.md)**: 描画最適化・ヒステリシス制御・CDP ネイティブタッチ技術仕様書
- **[AGENTS.md](AGENTS.md)**: 開発者・コントリビューター・AI エージェント向け設計ガイド

---

## ライセンス & 免責事項

本プロジェクトのソースコードは **[MIT License](LICENSE)** の下で公開されています。サードパーティ製ライブラリおよびビルド時に取得される外部パッケージのライセンスについては [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) をご確認ください。

- **商標に関する免責事項**: "Tesla" は Tesla, Inc. の登録商標です。"Google Chrome" および "YouTube" は Google LLC の商標です。本プロジェクトは独立したオープンソースプロジェクトであり、Tesla, Inc. および Google LLC とは一切関係ありません（非公式・非提携）。
- **安全運転に関する警告**: 走行中のドライバーによる画面注視やタッチ操作は大変危険であり、各国の道路交通法により禁止されています。走行中の操作・視聴は必ず同乗者のみが行い、ドライバーは常に安全運転に専念してください。本ソフトウェアの使用により生じたいかなる損害・事故についても開発者は一切の責任を負いません。
