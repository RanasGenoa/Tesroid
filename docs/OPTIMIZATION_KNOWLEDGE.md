# Tesroid - 描画最適化 & ストリーミング制御 技術ナレッジベース

本ドキュメントは、Tesroid の開発・運用を通じて得られた **「コンテナ内 Chrome の安定描画」「超低遅延ストリーミング」「車載向けネイティブタッチ操作」「弱電波・輻輳時の配信制御および A/V 同期」** に関するアーキテクチャ設計と実装上の不変条件をまとめた技術仕様書です。

今後プロジェクトに参加する開発者および AI エージェントが、過去の障害や設計上の落とし穴を再発させることなく、システムの性能と安定性を維持・発展させることを目的とします。設計・要件の正典は [docs/specs/](specs/) と [docs/architecture.md](architecture.md) であり、本書はそれらを補足する背景・経緯ナレッジです。

---

## 1. 全体アーキテクチャ & パイプライン

Tesroid は、一般的なリモートデスクトップ（VNC / RDP）や `<video>` 要素前提の WebRTC メディアトラック（RTP/SRTP）とは異なる独自パイプライン（WebCodecs + `<canvas>`）を採用し、転送層は WebSocket と WebRTC DataChannel を選択できます。

```text
[ Tesla Browser (Client) ]
  │  ▲
  │  ├── 1. WebSocket（単一 WSS 接続）または WebRTC DataChannel（バイナリ多重化）
  │  │      - 論理チャネル: 映像 / 音声 / 制御コマンド / 制御応答 / タッチ入力 / メトリクス / テレメトリ
  │  │      - 映像描画: WebCodecs VideoDecoder -> <canvas desynchronized> ゼロコピー描画（D レンジ動画停止回避）
  │  │      - 音声再生: WebCodecs AudioDecoder -> Web Audio API（20ms Opus 低遅延再生・単一マスタークロック）
  │  │
  ▼  │
[ Docker Host: tesroid コンテナ ]
  ├── 2. CDP Touch Bridge（Chrome DevTools Protocol）
  │      - Input.dispatchTouchEvent（Blink ネイティブタッチ注入：慣性スクロール・フリック・タップ）
  │      - Input.insertText / Input.dispatchKeyEvent（HUD 仮想キーボード経由の文字・キー注入）
  │
  ├── 3. Google Chrome（Standalone App Mode: --app=<初期URL>）
  │      - 描画・デコード: --disable-gpu によりソフトウェア固定（Xvfb GPU プロセス連続クラッシュ回避・仕様 06 §2.1）
  │      - 2D DOM 描画: Chrome ネイティブ CPU ラスター（Skia software）
  │
  ├── 4. Virtual Display & Audio
  │      - Xvfb (:99, 1920x1080x24) + Openbox（ウィンドウ枠なし）
  │      - PulseAudio（/etc/pulse/tesroid.pa, unix:/tmp/pulse-socket, virtual_sink 48kHz stereo s16le）
  │
  ├── 5. FFmpeg Dual Encoders（ENCODER_MODE=auto|vaapi|nvenc|software）
  │      - Video: x11grab -> h264_vaapi / h264_nvenc / libx264（zerolatency・B フレームなし）
  │      - Audio: pulse -> libopus（20ms frame・lowdelay・Ogg ページ 20ms 確定）
  │
  └── 6. Stream Flow & Backpressure Controller
         - LIVE 背圧: ビットレート連動 高低水位ヒステリシス制御（High: 512KB〜1536KB, Low: High×20% 下限 96KB）
         - 弱電波耐性: リングバッファ（60 秒 / 48MB）+ 再接続 CATCHUP + BUFFER_HOLD（生成 0.0x 制御）
```

クライアント再生エンジン（`client/src/media/`）は内部完結し、UI へは `client/state`（AppStore）制御面経由のみ結合します。サーバーは `server/src/domains/` のドメイン（auth / browser / encoder / power / session / settings / streaming / observability）を `app/` で配線し、ドメイン間は狭い Port インターフェースでのみ会話します（[docs/architecture.md](architecture.md) §2）。

---

## 2. コンテナ内 Chrome の安定描画（ソフトウェア固定）

### 背景・現象
Xvfb 上のコンテナ内 Chrome に対し、GPU 高速化フラグ（`--enable-gpu-rasterization`, `--enable-zero-copy`, `--disable-gpu-vsync` 等）を付与すると、YouTube 再生時に **動画下部が黒く描画されなくなり、数秒後に画面更新が完全フリーズする** 事象が発生しました。

### 根本原因
Xvfb にはハードウェア DRM/KMS 画面合成や DRI3 ページフリップ機構が存在せず、OpenGL は **Mesa llvmpipe（CPU ソフトウェアエミュレーション）** で提供されます。この環境下で GPU プロセスを有効化すると、映像合成パスの GL 共有画像確保失敗が **GPU プロセスの連続クラッシュ cascade** を恒久化し、Viz コンポジタがデッドロックして X11 への `SwapBuffers` が停止します。

### 解決策：描画・デコードのソフトウェア固定
V2 では Chrome の GPU プロセス自体を起動せず、**描画・動画デコードともソフトウェアへ固定** しています（`server/src/domains/browser/launch-args.ts`・仕様 06 §2.1）。

| 項目 | 処理担当 | 使用技術 / フラグ |
| :--- | :--- | :--- |
| **2D DOM / テキスト / レイアウト** | Chrome CPU ラスター | `--disable-gpu`（Skia software・AVX2 / SIMD） |
| **動画デコード** (H.264 強制) | Chrome ソフトウェアデコード | `--disable-gpu` により HW デコード無効・`--disable-features=Av1Decoder,Dav1dVideoDecoder,MediaFoundationAV1Decoding` ＋単一ページスクリプトで VP9/AV1 を拒否し H.264 へ誘導 |
| **出力ストリームのエンコード** | **FFmpeg（ハードウェア推奨）** | `h264_vaapi` / `h264_nvenc` / `libx264`（`ENCODER_MODE` と GPU 検出で決定） |

> [!IMPORTANT]
> ハードウェアで高速化されるのは **FFmpeg による出力ストリームのエンコード側** です。Chrome 内の動画デコードはソフトウェアです。Xvfb 環境では GPU プロセスの安定性が性能より優先されます。

```typescript
// server/src/domains/browser/launch-args.ts - 安定起動フラグ構成（抜粋）
const args = [
  `--app=${config.initialUrl}`,
  "--remote-debugging-address=127.0.0.1",
  `--remote-debugging-port=${config.cdpPort}`,
  `--user-data-dir=${config.userDataDir}`,
  "--window-position=0,0",
  `--window-size=${width},${height}`,
  "--password-store=basic",
  "--no-first-run",
  "--no-default-browser-check",
  "--no-sandbox",
  "--test-type", // コンテナ起動構成への Chrome ネイティブ警告 UI を恒久抑止
  "--disable-session-crashed-bubble",
  "--hide-crash-restore-bubble",
  "--disable-notifications",
  "--disable-translate",
  "--disable-sync",
  "--touch-events=enabled", // 車載はタッチのみ・Blink タッチ機能を明示有効化
  "--force-dark-mode",
  "--disable-gpu", // 描画・デコードをソフトウェア固定（Xvfb GPU プロセス連続クラッシュ回避）
  `--disable-features=${DISABLED_CHROME_FEATURES}`,
  "--autoplay-policy=no-user-gesture-required",
];
```

> [!NOTE]
> **マルチ GPU・`/etc/libva.conf`・Windows D3D12 に関する注意点**:
> - `libva` は環境変数 `LIBVA_DRIVER_NAME` より `/etc/libva.conf` を優先するため、`/etc/libva.conf` にドライバ名を直書きせずコメントのみを維持し、実行時に `iHD` / `i965` / `radeonsi` / `d3d12` を切り替えられるようにします。
> - `GALLIUM_DRIVER=d3d12` は FFmpeg / `vainfo` サブプロセスのみに限定し、Chrome へは絶対付与しません（`buildChromeProcessEnv` で Chrome 環境から `GALLIUM_DRIVER` / `LIBVA_DRIVER_NAME` / `TUNNEL_TOKEN` を除去します）。
> - Chrome はソフトウェア描画固定で libva を用いないため、エンコーダ側の検出変数をブラウザへ伝播しません。

---

## 3. バックプレッシャー制御・解像度アライメント・先読みバッファ設計

### 3.1 高低水位ヒステリシスによるバックプレッシャー制御
単一閾値（例: `bufferedAmount > 128KB`）で P フレームを破棄し、次のキーフレーム到着時にソケット残量を確認せず復帰させる方式では、IDR キーフレーム送出のたびに `bufferedAmount` が再超過し、**キーフレームのみが送信され続ける 2 FPS の無限ドロップループ** に陥ります。

そのため V2 では、配信ビットレートに連動した **高低水位ヒステリシス制御** を採用しています（`server/src/domains/streaming/live-hysteresis.ts`・水位境界は `shared/src/geometry/watermarks.ts` の `LIVE_HYSTERESIS_BOUNDS` が単一正典）。

- **High水位**: `max(512KB, min(1536KB, bps/8 × 3.0秒))` — 深刻な輻輳時のみ GOP ドロップ（キーフレーム単位スキップ）へ移行。
- **Low水位**: `max(96KB, High × 0.2)` — 低水位までバッファが抜け、かつ新しい IDR キーフレームが来た場合のみ復帰。
- **`INTERACTIVE`・`SECONDARY_STREAMING`・`targetBufferMs === 0` のプライマリにおけるソケット詰まりはこのヒステリシス GOP スキップへ一元化** します。一方、`LIVE` かつ `targetBufferMs > 0` のプライマリでは高水位超過時に `CATCHUP` へのタイムシフト移行を行い、無欠落連続再生を優先します（仕様 03 §2.3/§2.4・AGENTS.md §4）。

### 3.2 解像度の境界アライメント
リサイズ要求は幅を 8 ピクセル境界、高さを 2 ピクセル境界へ揃えます（`shared/src/geometry/` の寸法アライメント式が単一正典）。これにより FFmpeg の `swscaler` 非アライメント警告と余計なメモリコピーを防ぎ、CPU–GPU 転送効率を維持します。

### 3.3 弱電波向け先読みバッファと CATCHUP キュー上限
車載 LTE のトンネル・地下駐車場などの一時的な通信断に備え、クライアントの目標バッファ深度 `targetBufferMs` は最大 30 秒（`0〜30000ms`）まで設定できます（`shared/src/settings/constants.ts` の `TARGET_BUFFER_MS_OPTIONS`）。

- **サーバー側リングバッファ**: 60fps / 高ビットレート映像 + 音声を保持するリングバッファは **保持時間 60 秒 / 上限 48MB**（`shared/src/geometry/watermarks.ts` の `CATCHUP_FLOW_CONSTANTS`・`server/src/domains/streaming/ring-buffer.ts`）。
- **CATCHUP 送出キュー上限**: 60fps 映像 + 50pps（20ms）Opus 音声の混在を見込み、上限を **6,600 フレーム（60 秒相当）**（`maxQueueFrames`）として設定し、30 秒リカバリ時の GOP 途中破棄を防いでいます。
- **スリープ移行時のクリア**: スリープ（`SIGSTOP`）移行時はリングバッファと既知 ACK PTS をクリアし、復帰時に古いフレームが誤送出されないようにします。

---

## 4. ネイティブタッチ操作の実現（CDP `Input.dispatchTouchEvent`）

### 背景と課題
`xdotool` によるマウスエミュレーション（`mousedown 1` + `mousemove`）では、指を動かし始めた微小移動で Chrome がリンク・画像のドラッグ＆ドロップやテキスト選択を開始してしまい、モバイル端末のような自然なフリック・慣性スクロールが成立しませんでした。

### 解決策：CDP ネイティブタッチ注入のみ
Chrome に `--touch-events=enabled` を付与した上で、`server/src/domains/browser/` の CDP ブリッジ（`browser-cdp.ts` / `input-router.ts`）から Chrome DevTools Protocol（CDP）の `Input.dispatchTouchEvent`（`touchStart` / `touchMove` / `touchEnd`）を Blink へ直接注入しています。

- **慣性スクロール（Fling Inertia）**: Chrome 内部の物理エンジンが指の初速から自然な減速スクロールを生成。
- **誤ドラッグ・テキスト選択の抑止**: タッチイベントとして処理されるため、HTML5 ドラッグや範囲選択が誤爆しない。
- **低遅延・フォールバック方針**: X11 / XTest を経由せずレイテンシ最小で到達します。**V2 では `xdotool` 等のマウスエミュレーション / X11 フォールバックを持ちません。CDP 未接続時の入力は安全に破棄します**（AGENTS.md §4・仕様 06）。

---

## 5. コンテナ内 PulseAudio と音声ストリーミングの安定化

### 背景と根本原因
root コンテナ内で `pulseaudio --system` や `/etc/pulse/system.pa` のみに依存すると、ユーザーモードへのフォールバック時に `virtual_sink` および Unix ソケットが消失し、FFmpeg の音声プロセスが `No such device or address` で即死ループして無音状態になります。

### 解決策
1. **専用設定ファイルの明示指定**: `Dockerfile` が `/etc/pulse/tesroid.pa` を生成し、`virtual_sink`（`module-null-sink`・48000Hz / stereo / s16le）と UNIX ドメインソケット `/tmp/pulse-socket`（`module-native-protocol-unix`）を確実に定義します。起動時は `pulseaudio -n -F /etc/pulse/tesroid.pa --daemonize=no --exit-idle-time=-1 --disallow-exit --disable-shm` を使用します（`server/src/domains/browser/launch-args.ts` の `buildPulseAudioLaunchArgs`）。
2. **仮想シンクへの明示バインド**: Chrome には `PULSE_SERVER=unix:/tmp/pulse-socket` と `PULSE_SINK=virtual_sink` を、FFmpeg には `PULSE_SERVER=unix:/tmp/pulse-socket` と `-f pulse -i default` を明示指定し、暗黙の既定接続先への依存を排除します（シンク名 `virtual_sink` は Dockerfile の `.pa` と launch-args で同一名称として整合テストにより強制）。
3. **Chrome 音声サンドボックス無効化**: `--disable-features=AudioServiceSandbox` により、コンテナ内の PulseAudio ソケットへのアクセス失敗を防ぎます。
4. **クライアント側のアンロック**: 音声プレイヤーは `f32-planar` / `f32` の双方を安全にデコードし、ユーザー操作（タップ）を契機に `AudioContext.resume()` を試みます。

---

## 6. Chrome ネイティブ UI（Views Bubble）の抑止

### 背景と根本原因
CDP の `Input.dispatchTouchEvent` は Web ページの DOM に対してイベントを注入するため、Chrome ブラウザ自身のネイティブ UI（**Views Bubble**）にはタッチが届きません。そのため以下のバブルが表示されると車載画面から閉じられず、操作が阻害されます。

- パスキー / WebAuthn ダイアログ（"No passkeys available"）
- パスワード保存確認（"Save password?"）・自動サインイン・漏洩検知・住所／カード自動入力バブル

### 解決策
1. **WebAuthn インターセプト**: `server/src/domains/browser/page-scripts.ts`（CDP `Page.addScriptToEvaluateOnNewDocument` による単一ページスクリプト注入）で、`PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()` 等が常に `false` を返すよう上書きし、`navigator.credentials.get/create({ publicKey })` をネイティブ UI 起動前に `DOMException(..., 'NotAllowedError')` で即座に拒絶して、パスワード入力等のフォールバック画面へ安全に遷移させます。
2. **パスワードマネージャー・自動入力バブル抑止**: `launch-args.ts` の `sanitizeChromePreferences()` が `Default/Preferences` へ `credentials_enable_service: false`、`credentials_enable_autosignin: false`、`profile.password_manager_enabled: false`、`profile.password_manager_leak_detection: false`、`autofill.profile_enabled: false`、`autofill.credit_card_enabled: false`、`translate.enabled: false` を書き込みます（あわせて `profile.exit_type` を `Normal`、`profile.exited_cleanly` を `true` へ正常値修復し、クラッシュ復元バブルを抑止します）。あわせて起動引数に `--password-store=basic` と `--test-type` を付与し、OS キーリングプロンプトと Chrome ネイティブ警告 UI を抑止します。

---

## 7. 車載ソフトウェアキーボード（OSK）と CDP 文字入力

テスラ車載 Chromium は DOM の編集可能要素（`<input>` / `<textarea>`）へのフォーカス時のみ OS ソフトウェアキーボードを起動します。Tesroid は D レンジ動画停止ガード回避のため映像全体を `<canvas>` で描画しているため、映像内の検索窓を直接タップしても OSK は起動しません。

### 解決策
- 上部 HUD のキーボードボタンから展開するドロワー内に、`user-select: text` を明示した実 HTML `<input class="virtual-keyboard-input" data-testid="virtual-keyboard-input">` を配置し、タップで車載 OSK を確実に起動させます。
- 入力テキストは制御チャンネル（WebSocket / WebRTC DataChannel）経由でサーバーへ送り、CDP `Input.insertText` でフォーカス中の入力欄へ直接注入します（日本語・記号のエンコーディング化けやクリップボード依存なし）。
- `Enter` / `Backspace` / `Tab` は CDP `Input.dispatchKeyEvent` で送信します。物理キーボードや `keydown` 依存の UI は実装しません（車載は完全タッチオンリー）。

---

## 8. H.264 Annex-B → AVCC サーバーオフロードとゼロコピー描画

### 背景と課題
従来のクライアント側 Annex-B 走査・AVCC 変換は毎秒 30〜60 回の線形スキャンと `Uint8Array` 再確保を伴い、CPU 性能の限られるテスラ MCU2（Intel Atom）環境で V8 の GC Pause によるマイクロスタッターを引き起こしていました。

### 解決策
変換処理をサーバー側（`server/src/domains/encoder/` の `h264-avcc-parser.ts` / `video-encoder-process.ts`）へ集約し、クライアント側を完全ゼロコピー化しました。

1. **SPS / PPS の分離送信**: SPS / PPS をスタートコードへ正規化し、設定用フラグとしてスライスに先行送信します。
2. **単一パス AVCC パッキング**: Access Unit 内の全スライス総長を事前算出し、1 回の確保へ 4 バイト長ヘッダとスライス本体を隙間なくコピーします（書き込みオフセットが総長に一致する不変条件を検証）。
3. **AUD / SEI の意図的破棄**: デコードに寄与しない AUD（NAL Type 9）・SEI（NAL Type 6）は帯域・負荷削減のため破棄します。
4. **クライアント完全ゼロコピー**: `client/src/media/avcc-parse.ts` / `video-decoder.ts` はサーバー側 AVCC パッキング済みペイロードをコピーせず直接 `new EncodedVideoChunk({ data })` へ渡します。

---

## 9. NAS・カスタム Linux カーネル環境におけるシステムコール非互換対策

### 背景と根本原因
Docker コンテナはホスト OS の Linux カーネルを共有します。Ubuntu 24.04 ベースで `pulseaudio` → `dconf-service` の OR 依存を通じて `dbus-user-session` → `libpam-systemd` → `systemd` が暗黙的にインストールされると、`systemd` の `fchmod_opath()` が特定カーネルで未対応のシステムコール（`fchmodat2` 等）を発行し、NAS のカスタムカーネル（Linux 5.10 系等）では空パス引数に対して `ENOENT` を返してフォールバックに失敗し、`dpkg --configure systemd` が異常終了してビルド不能となることがあります。

### 3 重の防止ガードレール（ホストカーネル非依存原則）
Tesroid は特定の Linux カーネルバージョンに依存せず、Linux / TrueNAS / QNAP / Synology / Unraid / Windows Docker Desktop 等で広く動作することを設計原則とします。単一プロセスのコンテナに不要なシステムデーモンを入れないため、以下を徹底します（`Dockerfile`・仕様 09 §2）：

1. **非 systemd 代替パッケージの明示**: `apt-get install --no-install-recommends` に `dbus-x11` を明示指定し、`dbus-user-session` / `systemd` の引き込みを断つ。
2. **APT Pinning（`/etc/apt/preferences.d/no-systemd`）**: `systemd`, `systemd-sysv`, `libpam-systemd`, `dbus-user-session`, `udev` 等を `Pin-Priority: -1` で強制ブロックする。
3. **パッケージ追加・更新時の事前監査**: `apt-get install -s` で `systemd*` / `udev` / `polkitd` / `snapd` が混入しないこと、および対象パッケージの `postinst` が特定カーネルの最新システムコールに依存しないことを確認する。

---

## 10. 弱電波・モバイル回線におけるストリーミング制御と A/V 同期

モバイル LTE 回線での車載実走および極端な輻輳テストから確立した配信制御・A/V 同期の仕様です。V2 ではストリーミング状態と音声 PTS 採番を **単一の排他状態型 + 単一純粋遷移関数** へ集約しています。

### 10.1 ストリーミング状態機械（`StreamingState`）
`STANDBY` / `INTERACTIVE` / `LIVE` / `CATCHUP` / `BUFFER_HOLD` の 5状態を、不正な組み合わせを表現不能にする **排他的判別ユニオン**（`shared/src/state/`）でカプセル化します。状態遷移は **1 つの純粋遷移関数** `transitionStreamingState(state, event)`（`assertNever` による完全網羅チェック付き）に集約し、WS ハンドラ・タイマー・入力注入・UI・エンコーダ連携側へ遷移条件を散在させません。状態依存の判定（キュー選択・入力許可・HUD 表示）は純粋セレクタへ限定します。

- **LIVE**: 通常配信。低遅延条件（`targetBufferMs === 0` 等）では高低水位ヒステリシスの GOP スキップで吸収し、`targetBufferMs > 0` のプライマリでは高水位超過・実滞留検知時に `CATCHUP` へタイムシフト移行する。
- **CATCHUP**: 再接続 / resume および `targetBufferMs > 0` 輻輳時の無欠落タイムシフト送出経路。
- **BUFFER_HOLD**: サーバー側残量 `>= 10 秒`（または未消費容量 `>= 48 MiB × 85%`）で発動する生成停止状態（送出完了かつ全体・ローカル残量 `<= 250 ms` で解除）。

### 10.2 単一音声マスタークロック（`audio-pts-clock`）
音声 PTS 採番は `server/src/domains/encoder/audio-pts-clock.ts` の単一純粋遷移関数 `transitionAudioClock` に集約し、排他的状態 `AudioClockState`（`UNANCHORED` / `DRAINING` / `TRACKING`）で管理します。

- **frameDurationUs = 20ms**: 音声は 20ms フレーム（Ogg 出口ページも `-page_duration 20000` で 20ms 確定）し、恒常的な音ズレ（ページ境界のキュー滞留）を防ぎます。
- **デッドバンド 20ms・対称平滑化 α=0.02・毎パケット最大スルー 50µs**: 単発の到着ジッタはデッドバンド未満で減衰させ、持続的な時計ドリフトのみがなめらかな位相補正（slew）へ移行します。
- **アンカー確立前（`UNANCHORED`）は PTS を採番しない**: 未開始状態を保持し、0n 下限・期待マスター逆算で対称に平滑化します（これにより音声 PTS の単調増加とライブエッジ追随を両立）。

### 10.3 Buffer-Hold（生成一時停止）と状態遷移の不変条件
極端な帯域制限後の再接続などでサーバー生成とクライアント消費が均衡すると、CATCHUP のバックログが解消しません。これを構造的に解決するため、サーバー側で生成を一時停止する **BUFFER_HOLD** を導入しています。

- **発動 / 解除条件**: サーバー側残量 `>= 10 秒`（ローカル目標バッファ設定に依存しない固定上限）または未消費容量 `>= 48 MiB × 85%` で発動。送出キュー空かつ全体残量・ローカル残量ともに `<= 250 ms`（完全再生待ち）で解除し、ローカル保持破棄による映像飛びを防ぐ。
- **有効期限タイマーの排他**: `autoSleepTimer` と `holdExpireTimer`（既定 10 分・`BUFFER_HOLD_EXPIRE_MINUTES`）を同時稼働させません。`holdExpireTimer` 満了時は共通スリープフローへ合流します（`autoSleepMinutes = 0` でも `BUFFER_HOLD` 中のプライマリ切断時は `holdExpireTimer` を再武装する）。
- **両プロセス稼働の保証（片肺無音防止）**: 復帰・再開経路では映像・音声の **両エンコーダ稼働** を必ず保証します（`ACTIVE` 復帰時は映像・音声双方のエンコーダ稼働を保証する不変条件・AGENTS.md §4）。
- **HUD 表示**: HUD には保持状態をタップで即 LIVE 同期できるよう表示します（完全タッチオンリー）。

### 10.4 復帰時 A/V 境界保護とクライアント側同期
- **ライブエッジ境界**: 再接続 / ジャンプ時は、サーバー起因の境界 PTS より古い先行音声・映像を破棄し、ライブエッジへ対称に収束させます。定常配信中の通常キーフレームで復帰境界を上書きしません。
- **クライアント A/V 同期**: `client/src/media/` の再生同期ステップ（`playback-sync-step.ts`）と単一同期クロック（`sync-clock.ts`）、音声スケジュール（`audio-playback-scheduler.ts`）が映像・音声の位相を制御します。適応ジッタ判定は `jitter-stall-estimator.ts` の排他状態 `JitterStallPhase`（`NORMAL` / `STALL_DETECTED` / `BUFFERING` / `STALL_BUFFERING`）で表現します。
- **デコーダ世代ガード**: フルパイプラインリセット時は映像・音声デコーダを明示的に破棄し、同一設定（OpusHead 等）再送時のデコーダ再利用による PTS エポック残留を防ぎます。

---

## 11. アンチパターン集（厳禁事項）

今後このプロジェクトを修正・拡張する際、以下を行ってはなりません（[AGENTS.md](../AGENTS.md) §4 の絶対厳禁事項と整合）。

1. ❌ **Xvfb 環境で `--enable-gpu-rasterization` / `--enable-zero-copy` / `--disable-gpu-vsync` を追加すること**
   - llvmpipe 上の GPU プロセスは連続クラッシュ cascade を恒久化し、コンポジタがデッドロックします。V2 は `--disable-gpu` でソフトウェア固定が正典です。
2. ❌ **バックプレッシャー制御で単一閾値（ヒステリシスなし）のフレーム破棄を行うこと**
   - キーフレーム送信時の瞬間的なバッファ上昇で P フレームが全破棄され、2 FPS の無限ドロップループに陥ります。高低水位ヒステリシスを維持してください。
3. ❌ **`INTERACTIVE`・`SECONDARY_STREAMING`・`targetBufferMs === 0` のプライマリでソケット輻輳により `CATCHUP` へ遷移させること**
   - これら低遅延条件のソケット詰まりはヒステリシス GOP スキップへ一元化します（`LIVE` かつ `targetBufferMs > 0` のプライマリのみタイムシフト移行を許可・仕様 03 AC-11/25/26）。
4. ❌ **タッチ操作を `mousedown 1` + `mousemove` のマウスエミュレーションや `xdotool` へ戻すこと**
   - ドラッグ選択が誤爆し、フリック・慣性スクロールが破綻します。必ず CDP `Input.dispatchTouchEvent` を使用し、CDP 未接続時の入力は破棄してください。
5. ❌ **テスラ車載ブラウザ向けに `<video>` タグを使うこと**
   - テスラ OS の安全機能により D レンジ走行時に強制停止されます。描画は必ず WebCodecs `VideoDecoder` → `<canvas desynchronized>` を経由してください。
6. ❌ **`client/` に物理キーボード・マウス前提の UI を実装すること**
   - 車載ディスプレイは完全タッチオンリーです。`Escape` キー閉じ、ショートカット、`keydown` 依存、`hover` 専用 UI、右クリック、マウスドラッグ、ネイティブ `window.prompt()` / `confirm()` を実装してはなりません。文字入力は HUD 仮想キーボード `<input>` 経由の CDP 注入のみです。
7. ❌ **コンテナ内 PulseAudio で `--system` や `system.pa` のみに依存すること**
   - ユーザーモードへのフォールバック時に `virtual_sink` が消失して FFmpeg が即死します。必ず `-F /etc/pulse/tesroid.pa` を使用してください。
8. ❌ **WebAuthn インターセプト・パスワード保存 / 自動入力抑止を外すこと**
   - Chrome ネイティブダイアログ（Views Bubble）は DOM タッチでは閉じられません。`sanitizeChromePreferences()` と `--password-store=basic` / `--test-type` による抑止を維持してください。
9. ❌ **クライアント側で毎フレーム H.264 Annex-B 走査および `Uint8Array` 再確保を行うこと**
   - MCU2（Intel Atom 等）で頻繁な GC Pause が発生します。サーバー側 AVCC パッキングとクライアント側ゼロコピーを維持してください。
10. ❌ **`StreamingState` を独立 boolean フラグ群で表現・分散保持すること**
    - `isLive` / `isCatchup` / `isBufferHold` 等の bool 群はレビューで即 FAIL です。排他的判別ユニオン + 単一純粋遷移関数（`transitionStreamingState`）へ集約してください。
11. ❌ **`Dockerfile` から `dbus-x11` や `/etc/apt/preferences.d/no-systemd` を外して `systemd` を引き込むこと**
    - NAS カスタムカーネル（Linux 5.10 系等）で `fchmodat2` が `ENOENT` を返し、`dpkg --configure` が失敗してビルド不能になります。
12. ❌ **`/etc/libva.conf` へのドライバ名ハードコード、および `GALLIUM_DRIVER=d3d12` の Chrome への付与**
    - ドライバ名は実行時環境変数で切り替えます。`GALLIUM_DRIVER=d3d12` は FFmpeg / `vainfo` サブプロセスのみに限定し、Chrome へは絶対付与しません。
13. ❌ **`TUNNEL_TOKEN` をコマンドライン引数へ渡したり子プロセス環境へ残存させること**
    - トークンは起動後速やかに環境から除去し（`buildChromeProcessEnv` で Chrome 環境から `TUNNEL_TOKEN` を除去）、コマンドラインへ渡しません。
14. ❌ **内部実装のモック乱用（`vi.mock` / `vi.spyOn`）によるテスト**
    - 同一プロセス内のドメインモジュールを差し替えるテストは禁止です。許容されるのは外部 OS/I/O 境界の Port Fake と `Clock` のみ。
15. ❌ **機密情報・環境固有情報のコミット**
    - 平文 PIN・トークン・API キー・SSH 鍵・プライベート固定 IP・ローカル絶対パスをリポジトリやログへ出力・コミットしません（公開文書には `<SERVER_IP>` 等のプレースホルダーを使用）。

---

## 12. 実機デバッグ & 診断コマンド集

トラブルシューティング時にコンテナ内の状態を確認するためのコマンド一覧です（`docker-compose.yml` の全プロファイル共通でコンテナ名は `tesroid`）。

```bash
# 0. 接続先ホストの設定（実 IP は環境に応じてください・公開リポジトリには記載しない）
SERVER_HOST="<SERVER_IP>"
SERVER_USER="<DEPLOY_USER>"

# 1. ヘルスチェック & エンコーダバックエンド確認（ホストから）
curl -s http://127.0.0.1:9001/api/health
# encoder.backend / encoder.mode / encoder.x264Preset / encoder.vaapiDriver
# encoder.lastFallbackReason / encoder.lastFallbackAt でフォールバック履歴を確認

# 2. コンテナ内 Chrome の CDP バージョン確認
ssh "${SERVER_USER}@${SERVER_HOST}" \
  "docker exec tesroid curl -s http://127.0.0.1:9222/json/version"

# 3. X11 仮想画面 (:99) のリアルタイム画面キャプチャ
ssh "${SERVER_USER}@${SERVER_HOST}" \
  "docker exec tesroid sh -c 'ffmpeg -y -f x11grab -draw_mouse 0 -i :99 -vframes 1 /tmp/debug_screen.png' \
   && docker cp tesroid:/tmp/debug_screen.png /tmp/debug_screen.png"
scp "${SERVER_USER}@${SERVER_HOST}:/tmp/debug_screen.png" ./debug_screen.png

# 4. VAAPI デバイス診断（Xvfb :99 を誤プローブしないよう --display drm --device を明示）
ssh "${SERVER_USER}@${SERVER_HOST}" \
  "docker exec tesroid vainfo --display drm --device \${VAAPI_DEVICE:-/dev/dri/renderD128}"

# 5. コンテナログのリアルタイム確認
ssh "${SERVER_USER}@${SERVER_HOST}" "docker logs -f --tail 50 tesroid"
```

> [!NOTE]
> TrueNAS SCALE 等の Custom App 環境では `docker compose` を直実行せず、`midclt call app.stop tesroid` / `midclt call app.start tesroid` を使用します。デバッグ用 PC ブラウザを接続したままスリープ・放置すると自動再接続で別解像度のリサイズ要求が飛び、車載側の表示乱れを起こすことがあるため、実車検証時はデバッグ用タブを閉じてください。

---

## 13. テスラ車載ブラウザのディスプレイ仕様・実測値 & ローカル再現手順

実機ログ調査およびコミュニティ知見から整理した、テスラ車載ブラウザ（MCU / Chromium）の表示・DPR 仕様とローカル PC での再現手順です。

### 車載ブラウザの DPR・解像度仕様
- **DPR の変化点（SW 2026.26 世代）**:
  - テスラ車載ブラウザにはユーザーズーム操作がなく、UI 設定やウィンドウ状態では DPR は変化しません（変わるのは CSS キャンバス寸法のみ）。
  - **Tesla Software 2026.26（Chromium 140 → 148）で `devicePixelRatio` が `1.0 → 約 1.53` へ変更されました。**
  - 物理パネル解像度 `1920×1200` に対し、SW 2026.26 以降の CSS 画面全体は `1254×784`（`1920 / 1.53 ≒ 1254.9`）です。
- **実機実測値（Tesla Model 3 / SW 2026.26 以降）**:
  - **小窓表示（主対象）**: CSS `773×553` / `DPR 1.53` → サーバー実効フレーム `1160×830`
  - **全画面相当（コンテナ）**: CSS `1256×659` / `DPR 1.53` → サーバー実効フレーム `1256×658`（HUD を除いたビューポート）
  - **全画面（画面全体参考値）**: CSS `1254×784` / `DPR 1.53`
  - **SW 2026.26 以前**: CSS `1920×1200` / `DPR 1.0`

### 設計上の留意点
- **小窓表示を主対象とする**: 実車利用ではナビ等と並べる小窓表示が中心となるため、UI 視認性・エンコード解像度は小窓（`773×553` CSS / `DPR 1.53`）を基準に最適化します。
- **DPR 値の非ハードコード**: 将来のファームウェア更新で DPR が変化し得るため、`1.53` を固定値として直書きせず、物理ピクセルおよびサーバー側リサイズ計算で吸収します。
- **複数クライアント混線への注意**: デバッグ用 PC ブラウザを接続したままスリープ・放置すると、自動再接続により別解像度のリサイズ要求が飛び、車載側のエンコーダ再起動や表示乱れを起こすことがあります。実車検証時はデバッグ用タブを閉じてください。

### ローカル PC（Chrome）での実車環境再現手順
1. Chrome で Tesroid クライアントを開き、`F12`（macOS は `Cmd+Opt+I`）で DevTools を開く。
2. デバイスツールバー（`Cmd+Shift+M`）を有効化し、上部プルダウンから **Edit... → Add custom device...** を選択する。
3. 以下のプロファイルを追加して切り替える。

| 再現対象 | Width × Height (CSS px) | Device pixel ratio | 備考 |
| :--- | :--- | :--- | :--- |
| **小窓（主対象）** | `773 × 553` | `1.53` | サーバー実効 `1160×830` |
| **全画面（コンテナ）** | `1256 × 659` | `1.53` | サーバー実効 `1256×658` |
| **全画面（画面全体）** | `1254 × 784` | `1.53` | SW 2026.26 以降参考値 |
| **旧世代（2026.26 以前）** | `1920 × 1200` | `1.0` | レガシー互換確認用 |

DevTools コンソールで `devicePixelRatio` / `innerWidth` / `innerHeight` / `screen.width` を評価し、意図した値になっていることを確認して検証を行ってください。