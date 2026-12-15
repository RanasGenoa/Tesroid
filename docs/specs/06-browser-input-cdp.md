# 仕様書 06: 仮想ブラウザ・入力注入・電源管理

## 1. 概要と目的

Docker コンテナ内の仮想ディスプレイ上でソフトウェア描画固定により安定稼働する Google Chrome と仮想オーディオ環境を稼働させ、テスラ車載ディスプレイからの直感的なネイティブタッチ操作・ソフトウェアキーボード文字入力・Web フルスクリーン視聴・操作不能な Chrome ネイティブ UI の抑止を提供する（電源・スリープ・再起動のライフサイクル状態管理および外部 API は単一ドメイン [10-power-lifecycle.md](10-power-lifecycle.md) に集約して制御する）。

---

## 2. 機能要件（入力・処理・出力・状態遷移）

### 2.1 仮想ディスプレイ・音声・仮想ブラウザ描画スタック
- **仮想オーディオ環境**:
  - 専用設定ファイル（`/etc/pulse/tesroid.pa`）を明示指定して PulseAudio を起動し、UNIX ドメインソケット（`/tmp/pulse-socket`、匿名許可）および仮想シンク（`48000Hz / stereo / s16le`、音量 `100%`・ミュート解除は `.pa` スクリプトのみで保証する）を生成する（起動待ち上限 `3,000 ms`）。あわせてコンテナイメージへ `/etc/pulse/client.conf`（`default-server = unix:/tmp/pulse-socket`、`autospawn = no`）および `/etc/pulse/daemon.conf`（4×25ms フラグメント・`flat-volumes = no`）を配置し、Chrome 音声サービスと FFmpeg 音声キャプチャの接続先とバッファ粒度を統一する。flat-volume 切替は PulseAudio `14` 以降で削除済みのため、対応 CLI オプション（`--flat-volumes` 等）は起動引数に含めない。
  - **起動前・起動後の自己修復**: 起動前に stale なソケットファイルと既存デーモン（`pulseaudio -k`）を掃除する。起動後に仮想シンクが欠落している場合は `pactl load-module` で再ロードし、既定シンク設定・音量 `100%`・ミュート解除を強制する。この自己修復を試みた後も応答しない場合のみ起動失敗とする（fail-fast は自己修復の後に適用する）。
- **仮想ディスプレイ & ウィンドウマネージャ**:
  - 仮想 X11 ディスプレイ（`>= 1920×1080 × 24bit`、`-ac`・GLX/RANDR/RENDER 有効、リセット抑止）を起動前に古い X11 ロック掃除の上で立ち上げ、X11 UNIX ソケットの疎通確認完了後に、すべてのウィンドウを枠なし・座標 `(0, 0)` 固定・最大化/OS フルスクリーン無効化する軽量ウィンドウマネージャ（Openbox）および Chrome を起動する。
- **Google Chrome 起動構成（ソフトウェア描画固定）**:
  - 永続データディレクトリ内のプロファイル配下 `Singleton*` を**ワイルドカードで全除去**し、クラッシュ状態（`exit_type` 等）を**トップレベル `Preferences` と `Default/Preferences` の両方**について正常値へ修復した上でスタンドアロンアプリモード（`--app=<url>`）で起動する。
  - **ブラウザバイナリ実行時検出**: `google-chrome-stable` → `google-chrome` → `chromium-browser` → `chromium` の順に実行可能な最初のものを選択し、固定シンボルリンク名に依存しない。
  - **起動時初期 URL**: 環境変数 `BROWSER_URL` は廃止し、常にサーバー設定のお気に入り「ホーム」URL（未設定時は `https://www.youtube.com`）から解決する。`ALLOW_FILE_URL=true` 時はホームお気に入りの有効なローカル `file://` URL（`file:///...`）も初期起動 URL として許可する（既定 `false` 時は従来どおり `http:` / `https:` のみ許可し、非許可時は `https://www.youtube.com` へフォールバックする）。
  - **ソフトウェア描画固定（GPU cascade の構造的排除）**: Xvfb 仮想ディスプレイでは Chrome GPU プロセスに GLX/DRI が実効提供されず、映像合成パスが GL 共有画像を確保できずに GPU プロセス連続クラッシュ（3 回連続で恒久無効化 cascade）へ収束するため、`--disable-gpu` を常に付与し、Chrome はソフトウェア描画・ソフトウェア動画デコードで安定稼働させる（対照実験で同一トリガー条件での GPU クラッシュ 0 回・droppedVideoFrames=0 のフルレート再生を実測済み）。サーバー側配信の映像エンコードは Chrome と独立した FFmpeg プロセス（x11grab キャプチャ → VAAPI / NVENC ハードウェアエンコード）であり、ハードウェアエンコードは引き続き維持する（[05-encoder-gpu.md](05-encoder-gpu.md)）。AV1 デコードは `--disable-features` により無効化し H.264/VP9 へ誘導する。さらに単一ページスクリプト注入により、**GPU のデコード能力の有無にかかわらず**ページ側のコーデック選択は VP9/AV1 を選ばず常に H.264 を選択する（互換性優先: H.264 はソフトウェアデコードで成立する唯一のユニバーサルコーデックであり、VP9 高ビット深度配信時のソフトウェアデコードによるレンダラ CPU飽和を構造的に起こさない。実測: 非対応環境での VP9 10bit 配信時にレンダラ CPU 100%）。
  - **言語・タイムゾーン・音声シンク**: 環境変数 `LOCALE`（既定 `ja-JP`）および設定タイムゾーン（既定 `Asia/Tokyo`）をプロセス環境およびブラウザ設定へ反映する。`--lang` に加え、`LOCALE` から導出する Accept-Language 順序リスト（既定は `ja-JP,ja,en-US,en`）を起動引数 `--accept-lang` と Preferences（`intl.accept_languages` / `selected_languages`）の両方で明示する。ブラウザプロセス環境には `PULSE_SERVER`（UNIX ソケット）に加え `PULSE_SINK`（仮想シンク名）を設定し、既定シンクへの暗黙依存を排除する。
  - **VAAPI 環境変数の非伝播**: Chrome はソフトウェア描画固定で稼働するため libva を用いず、ブラウザプロセス環境へ `LIBVA_DRIVER_NAME` を含まない（ホスト側のエンコーダ検出変数を漏らさない）。ブラウザプロセス環境の GPU 関連変数境界は [09-deploy-infra.md](09-deploy-infra.md) §2.4 に従う。
  - **車載表示・タッチ能力・耐障害フラグ**: 起動引数に `--touch-events=enabled`（タッチ能力検出で UI を切り替えるサイトがあるため Blink のタッチ機能を有効化）、`--force-dark-mode`（車載表示の防眩のためダークテーマを Cookie に加え恒久化）、`--hide-crash-restore-bubble`（クラッシュ状態修復と併用する復元バブル抑止の二重保証）、`--autoplay-policy=no-user-gesture-required`（車載は起動直後からユーザージェスチャなしで配信を開始するため、ジェスチャ待ちの自動再生制限だとページ側動画要素が一時停止のまま取り残され、音声マスタークロックの起点が遅延する）を常に含める。
  - **異常終了回復 & 安全性**: Chrome が予期せず終了した場合は再起動を予定する。再起動待ちは生存時間により決定し、起動から `1,000 ms` 以内の即死（Singleton ロック競合・プロファイル修復残り等が即刻クラッシュする経路）は待機 `0 ms` で即再試行、それ以上の生存でクラッシュした場合は `2,000 ms` のバックオフ後再試行とする。ナビゲーション URL は既定で `http:` および `https:` スキームのみ厳格に許可し、`ALLOW_FILE_URL=true` の場合のみ有効なローカル `file://` URL（`file:///...` / `file://localhost/...`、非空絶対パス・リモートホストなし・制御文字なし）を追加許可する。`javascript:` / `chrome:` / `data:` / `about:` 等の危険・対象外スキームは設定にかかわらず常に拒否する。
  - **起動前の残留プロセス掃討**: Chrome 起動の直前、起動引数に本プロファイルの `--user-data-dir` パスを含むプロセスを `pkill -9` で掃討してから spawn する（名前一致ではなく `--user-data-dir=<自プロファイル>` スコープ限定であり、他ブラウザや別プロファイルのインスタンスへ干渉しない。追跡ハンドルの無い孤児 Chrome によるプロファイルロック・GPU デバイスリークの自己修復）。
  - **ナビゲーション失敗時の自動回復**: CDP `Page.navigate` が失敗した場合は入力破棄テレメトリを記録し、`2,000 ms` バックオフで Chrome 再起動を予定した上で、失敗を呼び出し元へ返す（ハングしたレンダラをプロセス終了を伴わず復旧させる自己修復経路。再起動時はホーム URL へ再到達する）。
  - **ブラウザ stdout/stderr の境界付きログ捕捉**: Chrome プロセスの stdout/stderr は必ずドレインし、永続データディレクトリ配下 `logs/chrome.log` へ追記保持する（GPU cascade・コンテキスト喪失等の診断情報の取りこぼし防止。未ドレインパイプは 64 KB で埋まりログ書き込み側を停止させ得る）。ログは容量上限 `2 MB` を超えた時点で切り詰め再開始する境界付きとし、無制限成長しない。

### 2.2 ネイティブタッチ入力 & OSK 文字・キー注入
- **クライアント側前処理 & 座標変換**:
  - 画面上端 **20 px 以内** のタッチ開始は車載 OS ブラウザの上端スワイプ終了ジェスチャー保護のため抑止する。
  - `6 px` のタッチスロップ、`60 ms / 20 px` の接点チャタリングデバウンス、非プライマリボタン無視、ウィンドウフォーカス喪失・キャプチャ喪失時の全タッチキャンセルを適用し、`object-fit: contain` のレターボックス/ピラーボックス余白を除外したキャンバス相対座標へ変換する。
  - タッチ座標は**有効レイアウト寸法**（共有 `alignLayoutDimensions` を現在の `stream.maxSize` に適用した結果）空間で正規化し、フレームの `screenWidth` / `screenHeight` もこの有効寸法を保持する。クライアントは同一関数をローカルで適用して同一値を算出するため、サーバーは CDP へそのまま注入する（変換なし・同一関数による構成的一致）。`maxSize` 設定変更時は次のリサイズ報告を待たず再計算・反映する（[05-encoder-gpu.md](05-encoder-gpu.md) §2.3 の即反映規定と整合）。
  - マルチタッチアクション（`DOWN=0, UP=1, MOVE=2, CANCEL=3, POINTER_DOWN=5, POINTER_UP=6`）を送出する。
- **サーバー側 CDP タッチ注入**:
  - Chrome DevTools Protocol（CDP）接続（`127.0.0.1:9222`、切断時は `2,000 ms` 周期で自動再接続）専用の単一経路とし、Blink エンジンへネイティブタッチイベント（`touchStart / touchMove / touchEnd / touchCancel`）を直接注入することで慣性スクロールおよび誤ドラッグ防止を実現する。
  - サーバー側でも `8 px` スロップ、`80 ms / 15 px` デバウンス（デバウンス中に `8 px` 超ドラッグしたら即時 `touchStart` へ昇格）、`2,500 ms` 無応答タッチの自動キャンセル、新規 `DOWN` 時の残留タッチ自動リセットを行う。
  - CDP 未接続・切断時のタッチイベントは X11（`xdotool`）等へフォールバックせず安全に破棄（ログ記録可）し、進行中タッチのローカル状態をリセットした上で `2,000 ms` 周期の CDP 自動再接続を待つ。
- **文字・特殊キー・ナビゲーション注入**:
  - クライアントの編集可能入力欄経由で送信された文字列は、検索欄への自動フォーカス等に依存しないシンプルな CDP テキスト注入で直接入力する。
  - 特殊キー（`Enter`, `Backspace`, `Tab`, `Escape`, `Space`, `Delete`, 方向キー）および戻る・進む・再読み込み・フルスクリーン切替も CDP 経由のみで実行する。CDP 未接続・切断時はフォールバックせず安全に破棄（ログ記録可）し、再接続後に再び注入を受け付ける（非許可スキーム URL — 既定は `http:`/`https:` 以外、`ALLOW_FILE_URL=true` 時は `http:`/`https:`/ローカル `file:` 以外 — の `navigate` 要求は接続状態に関わらず即時拒否する）。

### 2.3 Chrome ネイティブ UI（Views Bubble・infobar）抑止
- **WebAuthn / パスキー抑止**:
  - プラットフォーム認証器・条件付きメディエーション利用可否を常に `false` とし、`publicKey` オプション付きのクレデンシャル取得・作成要求をネイティブダイアログ起動前に `NotAllowedError` で即座に拒絶する（非パスキー要求は元メソッドへ透過）。
- **パスワード保存・自動入力・翻訳バブル抑止**:
  - ブラウザ設定ファイルおよび起動引数により、翻訳機能・パスワード保存/漏洩検知・自動サインイン・住所/カード自動入力バブルおよび OS キーリングプロンプトを恒久抑止する（既存の正常終了フラグは保持）。
- **コマンドラインフラグ警告 infobar 抑止**:
  - `--no-sandbox`（コンテナ root 稼働で必須）により Chrome が「サポートされていないコマンドラインフラグ」のネイティブ infobar を表示する。これは現行 Chrome で `--disable-infobars` が廃止済みで起動引数では抑止できず、車載タッチオンリーでは閉じる操作もできないため、managed policy（`/etc/opt/chrome/policies/managed/` に `CommandLineFlagSecurityWarningsEnabled: false`）をイメージへ焼き込んで恒久抑止する。
- **安定化フラグ `--test-type`**:
  - 起動引数に `--test-type` を常に含める。自動化モードを宣言し、コンテナ起動構成に対する Chrome ネイティブの警告 UI を恒久抑止する。managed policy による infobar 抑止と別建てで併存し、廃止済みの `--disable-infobars` を復活させない。なお GPU プロセスの連続クラッシュ（`gpu-recent-crash-count` cascade）に対する単独防御因子ではないことが統制実験で確定しており（Issue #169、2026-11-30 実測）、cascade 対策として本フラグに依存しない。
- **不要なスロットル解除・メトリクス群の禁止**:
  - 起動引数に `--disable-background-timer-throttling`・`--disable-renderer-backgrounding`・`--disable-backgrounding-occluded-windows`・`--metrics-recording-only` を含めない（バックグラウンド負荷増加や長時間稼働時の不安定化要因を避けるため）。

### 2.4 車載表示拡大・Web フルスクリーン・スクリプト集約 & ページ監視
- **スクリプト注入元の単一集約**: WebAuthn 抑止・車載表示拡大・Web フルスクリーン・セッション開始時の初期音量設定のスクリプト注入および設定反映は単一の制御箇所へ集約し、多重定義や拡大率フォールバック値の食い違いを防ぐ。
- **表示拡大ズーム**: 許容範囲 `50%〜250%`・**既定値 `100%`**（範囲外・無効値は `100%` へフォールバック）をページ全体に適用し、Web フルスクリーン再生中も `100%` を維持する。REST API および WebSocket `SET_ZOOM` の双方で `[50, 250]` クランプと有限数値検証を一貫適用する。
- **仮想 Web フルスクリーン**: DOM Fullscreen API（`fullscreenElement` / `webkitFullscreenElement` を含む）をインターセプトし、OS フルスクリーンへ遷移させずビューポート全面（`100vw × 100vh`・最前面・アスペクト比維持）へ拡大する。`fullscreenchange` イベントは W3C 仕様準拠の `{ bubbles: true, composed: true }` で接続済みターゲット要素（未接続時は `document`）から発火し、`element`・`document`・`window` のいずれで監視するサイトでもフルスクリーン状態を正しく同期させる。YouTube の画面サイズ判定（2 秒後のフルスクリーンボタン無効化）をウィンドウ寸法応答で回避し、ダークテーマ/シアターモード Cookie 付与を行う。YouTube プレイヤーではフルスクリーンボタンの操作維持（`disabled` / `aria-disabled` 除去・`pointer-events` 強制・capture 位相でのボタンタップ遮断）、プレイヤー内部 `toggleFullscreen` の仮想フルスクリーンへの接続、SPA 遷移（`yt-navigate-start`）時の仮想フルスクリーン自動解除を適用し、動画領域以外の装飾（ヘッダー、サイドバー、コメント欄、ガイド、cinematics 効果、プレイヤー背景）を非表示化する。非 YouTube の一般動画要素およびコンテナ要素も同様に全画面化する。
- **物理ウィンドウ寸法追従**: リサイズ処理および `maxSize` 即時反映では、CDP `Browser.getWindowForTarget` / `Browser.setWindowBounds` のみで物理ウィンドウを原点 `(0, 0)`・同一のアライメント済み寸法へ設定し、`Emulation.setDeviceMetricsOverride` は呼び出さない（物理ウィンドウ寸法とキャプチャ矩形を一致させ、レイアウト解像度と配信ピクセルの対応を一意に保つ）。上限はキャプチャキャンバス `1920×1080`（[05-encoder-gpu.md](05-encoder-gpu.md) §2.3 の高さ上限 `min(1080, maxSize)` と整合）。
- **レイアウト再フロー通知**: 仮想フルスクリーンの進入/解除時および表示拡大ズーム適用後に `window.dispatchEvent(new Event("resize"))` を発行し、プレイヤー側レイアウト再計算を確実に引き起こす。YouTube では併せてプレイヤー内部状態 `setFauxFullscreen(true/false)` を同期する（拡張機能ロードには依存せず CDP 注入スクリプトで再フロー通知を実現する）。
- **動画サイト側音量のセッション開始時初期化**: セッション開始時（初回ドキュメント適用時）に 1 回だけ動画プレイヤーのミュート解除・音量 100% を適用し、それ以降はイベント監視（`volumechange` / `play`）や定期ポーリングによる再介入を行わない（YouTube インラインプレビュー等のサイト側ミュート制御との非同期 `ScheduleEvent` 無限ループを構造的に排除し、開始後の音量操作はサイト／ユーザー側へ委ねる）。
- **リアルタイムページ監視**: CDP イベントによる即時同期（`Page.frameNavigated` / `navigatedWithinDocument`（発火 400 ms 後にタイトル再取得）/ `loadEventFired` / `Page.domContentEventFired` で直ちに URL・タイトルを評価）を主経路とし、3 秒間隔の状態確認をフォールバックとして、許可された現在 URL（既定は `http:`/`https:` のみ、`ALLOW_FILE_URL=true` 時は有効なローカル `file://` URL を含む）とタイトルを同期し、クライアントへ通知する（スリープ・Buffer-Hold 凍結時は監視を停止する）。

### 2.5 電源・ライフサイクル管理ドメインとの連携（プロセス操作責務）
- 電源状態の遷移、タイマー排他、REST/WS 外部制御窓口はすべて **[10-power-lifecycle.md](10-power-lifecycle.md)** の単一ドメインへ集約し、本ドメインは以下のプリミティブ操作のみを単一ドメインからの指示で実行する:
  - ブラウザプロセスツリーの凍結（`SIGSTOP`：子孫→親のボトムアップ順）および再開（`SIGCONT`：親→子のトップダウン順、存在しない PID は無視）。
  - ブラウザの再起動および起動/停止状態の報告。

### 2.6 User-Agent プリセット解決 & CDP オーバーライド
- **単一軸の実効 UA 解決**: サーバー設定 `userAgent`（`globalPresetId` + `customPresets` 最大 20 件）およびお気に入り各項目の `userAgentPresetId`（`null` / 未指定はグローバル設定に従う）に基づき、対象 URL の実効プリセットを単一ルールで決定する。
  - 組み込みプリセット（読み取り専用・削除不可）: `default`（標準 Linux / Chrome、オーバーライド解除）、`windows`（Windows Chrome、`platform: "Win32"` / `Sec-CH-UA-Platform: "Windows"` / `mobile: false`）、`android`（Android モバイル Chrome、`platform: "Linux armv8l"` / `Sec-CH-UA-Platform: "Android"` / `mobile: true`）。
  - ホスト照合は `www.` / `m.` 等のサブドメイン差異を吸収しつつ、同一ルートドメイン配下に複数のお気に入りがある場合は登録順に依存せず **最長一致（完全ホスト一致 ＞ より長いサブドメインサフィックス一致）** を優先適用する。無関係なホスト（例: `accounts.google.com`）は一致させず `globalPresetId` へフォールバックする。また `file://` URL はホスト名照合の未一致扱いとして例外を起こさず安全に `globalPresetId`（未設定時は `default`）へフォールバックする。
- **CDP `Emulation.setUserAgentOverride` の適用と整合性**:
  - 非 `default` プリセット適用時は `Emulation.setUserAgentOverride` へ `userAgent` と `platform` を送信し、Chromium 系 UA については `userAgentMetadata`（`brands` / `fullVersionList` / `platform` / `mobile` 等、`platformVersion` は 3 セグメント正規化）を同時送信して `User-Agent` ヘッダーと Client Hints（`Sec-CH-UA-*` / `navigator.userAgentData`）の不整合を防ぐ。非 Chromium 系カスタム UA（Safari / Firefox 等）では偽の Chrome Client Hints を付与しないよう `userAgentMetadata` を省略する。
  - `default` プリセット適用時は `{ userAgent: "" }` を送出してオーバーライドを解除し、Chrome 本来の Linux 標準 UA へ戻す。これを常に保証するため、Chrome 起動引数へ `--user-agent=` は付与しない。
  - `Emulation.setDeviceMetricsOverride` は一切呼び出さない（AC-21 の物理ウィンドウ寸法追従不変条件を維持する）。
- **適用タイミングと直列化・リロードループ防止**:
  1. Chrome 起動時・CDP 初期接続時: Chrome は標準 UA のまま起動し、CDP 初期接続時に初期ホーム URL の実効 UA を `Emulation.setUserAgentOverride` で同期適用する。非 `default` プリセットが解決された場合は 1 回リロードして初回表示から整合した UA / Client Hints を反映する。
  2. `navigate(url)` 直前: 遷移先 URL の実効 UA を解決し、前回適用値と異なる場合は `Page.navigate` の前に `Emulation.setUserAgentOverride` を適用する。
  3. 設定保存時（`PUT /api/settings` ライブ反映）: 現在ページ URL の実効 UA が変化した場合、Chrome を再起動せずオーバーライド適用 + 現在ページリロードで即時反映する（ライブ反映失敗は設定永続化と分離する）。
  4. ページ内リンク遷移・リダイレクト（`Page.frameNavigated`）: すべての UA 適用・リロード判定を単一直列キューで実行し、遷移先ドメインで実効 UA が変化した場合のみオーバーライド適用後にループガード付きで 1 回のみリロードする。

---

## 3. 非機能要件・制約条件

- **コンポジタデッドロック禁止フラグ**: Xvfb 環境の Chrome に対し、`--enable-gpu-rasterization`・`--enable-zero-copy`・`--disable-gpu-vsync` を絶対に付与しないこと。
- **CDP ネイティブ入力専用原則**: 常設入力をマウスエミュレーションや X11 入力フォールバックへ戻さず、常に CDP 経由のみで注入すること。
- **ネイティブ UI 抑止の維持**: 車載 DOM タッチで閉じられないパスキー・パスワード保存・翻訳等のネイティブダイアログを絶対に出現させないこと。
- **OSK 入力制約**: 映像キャンバス直接タップでは車載ソフトウェアキーボードが開かないため、常に編集可能 DOM 入力欄を介した文字注入経路を維持すること。

---

## 4. 判明しているエッジケースとエラー時の振る舞い

1. **不正または `<= 0` の画面サイズに対するタッチ入力**: 例外やゼロ除算を起こさず安全に無視する。
2. **非許可スキーム URL への遷移要求**: `chrome://`, `javascript:`, `data:`, `about:` 等、および `ALLOW_FILE_URL=false` 時の `file://`（または `ALLOW_FILE_URL=true` 時でも不正構文やリモートホスト付き `file://`）は入力検証で即時拒否し遷移させない。
3. **プロセス親子関係の循環異常**: プロセス一覧取得時の PPID 循環に対しても無限ループせず安全に走査を打ち切る。また Linux の 15 文字実行名切り詰めに対応する。
4. **動画要素が存在しないページでのフルスクリーン操作**: エラーを出さず安全に無処理（no-op）とする。
5. **非同期タイマー残存による凍結中タイムアウト**: ブラウザ凍結中に CDP 評価ポーリングが実行されタイムアウトエラーを量産することがないよう、凍結時は監視タイマーを停止する。

---

## 5. 受け入れ条件（テスト観点）

- **AC-01 (禁止 GPU フラグ非含有と初期ホーム URL)**:
  - **Given** お気に入りホーム URL が設定された仮想ブラウザ起動環境
  - **When** 起動引数を生成し、環境を初期化する
  - **Then** `--enable-gpu-rasterization`・`--enable-zero-copy`・`--disable-gpu-vsync` が含まれず、`--app=<お気に入りホームURL>` が含まれ、`LOCALE` 既定 `ja-JP` と一致する `--accept-lang` / Preferences `intl.accept_languages` が適用され、基本パスワードストアが有効である。
- **AC-02 (タッチ座標変換・上端ガード・CDP 注入と切断時安全破棄)**:
  - **Given** 映像キャンバス上のタッチ操作および CDP 接続/切断状態
  - **When** 上端 20px 以内へのタッチ、8px 以上のドラッグ、マルチタッチ、`2,500 ms` 以上の無応答タッチ、および CDP 未接続・切断時のタッチ／文字／キー／ナビゲーション入力をテストする
  - **Then** 上端 20px 以内は無視され、有効タッチは余白補正を行った上で CDP 注入され（デバウンス・スロップ・自動キャンセル・残留リセット適用）、CDP 未接続・切断時の入力はフォールバックやクラッシュを起こさず安全に破棄され、再接続後に正常注入へ復帰する。
- **AC-03 (WebAuthn & パスワードバブル抑止)**:
  - **Given** 単一制御元からスクリプトが注入されたブラウザページ（`<all_urls>`）
  - **When** プラットフォーム認証器確認および `publicKey` 指定の有無それぞれで `credentials.get/create` を呼び出し、また設定ファイルを書き込む
  - **Then** 認証器利用可否は `false`、パスキー要求は `NotAllowedError` で拒否、非パスキー要求は元処理へ委譲され、多重注入でも無限再帰せず、設定ファイルでは終了状態を保持したまま保存・自動入力・翻訳バブルが無効化される。
- **AC-04 (車載ズーム既定 100% & Web フルスクリーン & 初期音量 1 回適用)**:
  - **Given** YouTube および一般動画ページ
  - **When** 未設定時の拡大率確認、REST/WS 経由での範囲外拡大率送信、フルスクリーン操作、および初回適用後のミュート・音量変更・`volumechange` / `play` 発火・時間経過をテストする
  - **Then** 拡大率既定は `100%` で `[50, 250]` クランプが REST/WS 双方で働き、フルスクリーン時は `screen` 寸法がウィンドウ寸法に一致してボタン無効化が回避され、動画プレイヤーは初回適用時に 1 回だけアンミュート・音量 100% に設定された後は監視や再介入を行わない。
- **AC-05 (プロセスツリー凍結/復帰順序)**:
  - **Given** 親子孫プロセスを持つブラウザ稼働状態
  - **When** 単一電源ドメインからの指示で凍結・復帰を実行する
  - **Then** `SIGSTOP` は末端から親へ、`SIGCONT` は親から末端へ送出されてプロセス状態が正しく遷移する。
- **AC-06 (managed policy による infobar 恒久抑止)**:
  - **Given** 稼働イメージのビルド定義
  - **When** `/etc/opt/chrome/policies/managed/` の policy ファイルと Chrome 起動引数を検査する
  - **Then** `CommandLineFlagSecurityWarningsEnabled: false` を含む JSON がイメージへ焼き込まれており、廃止済みで無効な `--disable-infobars` は起動引数に含まれない。
- **AC-07 (フルスクリーン保護と SPA 解除)**:
  - **Given** 単一ページスクリプトが注入された YouTube および一般動画ページ
  - **When** 仮想フルスクリーン中にプレイヤーがフルスクリーンボタンを `disabled` 化する／`yt-navigate-start` の SPA 遷移が発生する
  - **Then** ボタンは操作可能なまま（`disabled`/`aria-disabled` 除去・`pointer-events` 強制・`opacity: 1` 復元）で capture 位相でのボタンタップ遮断が接続され、SPA 遷移で仮想フルスクリーン状態が自動解除されコメント欄等の装飾が残留しない。
- **AC-08 (PulseAudio 起動前・起動後自己修復)**:
  - **Given** stale ソケットまたは仮想シンク欠落（設定再読込等）が残存する起動環境
  - **When** 仮想オーディオ環境の初期化を実行する
  - **Then** stale ソケットと既存デーモンの掃除、`pactl load-module` によるシンク再ロード、既定シンク・音量 100%・ミュート解除強制が試みられた上で応答が得られ、自己修復後も無応答の場合のみ起動失敗となる。
- **AC-09 (ソフトウェア描画固定と VAAPI デコードフラグ・環境変数の非含有)**:
  - **Given** お気に入りホーム URL が設定された仮想ブラウザ起動環境
  - **When** Chrome 起動引数とブラウザプロセス環境を生成する
  - **Then** 起動引数に `--disable-gpu` が常に含まれ、`--ignore-gpu-blocklist`・`--disable-gpu-sandbox`・`--render-node-override`・`AcceleratedVideoDecodeLinuxGL` / `VaapiIgnoreDriverChecks` を含む `--enable-features` を含まず、ブラウザプロセス環境に `LIBVA_DRIVER_NAME` を含まない。
- **AC-10 (PulseAudio 専用ソケット設定)**:
  - **Given** 仮想オーディオ環境の初期化
  - **When** PulseAudio 設定と起動引数を生成する
  - **Then** 専用 UNIX ソケット設定と `PULSE_SINK` への明示バインドが適用され、PulseAudio 起動引数はイメージ稼働バージョンで受理されない削除済みオプション（`--flat-volumes` 等）を含まない。
- **AC-11 (車載表示・タッチ能力・耐障害フラグセット)**:
  - **Given** Chrome 起動引数の生成
  - **When** 起動引数のフラグ群を検査する
  - **Then** `--touch-events=enabled`・`--force-dark-mode`・`--hide-crash-restore-bubble`・`--autoplay-policy=no-user-gesture-required` が含まれる。
- **AC-12 (ブラウザバイナリ実行時検出)**:
  - **Given** 候補バイナリの起動可否が環境ごとに異なる状態
  - **When** ブラウザ起動がバイナリを解決する
  - **Then** 4 候補（`google-chrome-stable` / `google-chrome` / `chromium-browser` / `chromium`）から実行可能な最初のものを選ぶ。
- **AC-13 (単一スクリプト注入による常時 H.264 強制)**:
  - **Given** GPU 能力にかかわらず単一ページスクリプトが注入されたページ
  - **When** ページ側プレイヤーが `MediaSource.isTypeSupported` を呼び出す
  - **Then** vp9/av1 を拒否し h264 のみ受理するためプレイヤーは常に H.264 配信を選択し、メインフレームのドキュメントが遷移で差し替わっても単一登録点から冪等に再適用される。
- **AC-14 (CDP 遷移イベントによるページ即時同期)**:
  - **Given** CDP 接続されたページ
  - **When** `Page.frameNavigated`・`navigatedWithinDocument` イベントが発火する
  - **Then** URL・タイトルは 3 秒ポーリングを待たずイベント即時で同期される。
- **AC-15 (安定化フラグ `--test-type`)**:
  - **Given** Chrome 起動引数の生成
  - **When** 起動引数のフラグ群を検査する
  - **Then** `--test-type` が含まれ、廃止済みの `--disable-infobars` は含まれない。
- **AC-16 (スロットル・メトリクス群の非含有)**:
  - **Given** Chrome 起動引数の生成
  - **When** 起動引数のフラグ群を検査する
  - **Then** `--disable-background-timer-throttling`・`--disable-renderer-backgrounding`・`--disable-backgrounding-occluded-windows`・`--metrics-recording-only` のいずれも含まれない。
- **AC-17 (即死時即時再起動と通常クラッシュ時バックオフ)**:
  - **Given** 手動操作なしで自動再起動しながら稼働中の Chrome
  - **When** 起動から `1,000 ms` 以内に終了する／`1,000 ms` 超生存後に終了する
  - **Then** 即死時は待機 `0 ms`、通常クラッシュ時は `2,000 ms` 後に再起動が予定される。
- **AC-18 (起動前残留 Chrome 掃討のスコープ限定)**:
  - **Given** 前セッションから孤児化した同一 `--user-data-dir` の Chrome 残留
  - **When** Chrome 起動を実行する
  - **Then** spawn 前に `--user-data-dir=<本プロファイル>` スコープ限定の `pkill -9` が実行され、他の起動コマンドパターン（自プロファイル以外）への掃討は発生しない。
- **AC-19 (ナビゲーション失敗時の再起動予定と失敗応答)**:
  - **Given** CDP 接続済みだが `Page.navigate` が失敗するブラウザ状態
  - **When** ナビゲーション要求を実行する
  - **Then** 入力破棄テレメトリが記録され、`2,000 ms` バックオフで Chrome 再起動が予定され、要求自体は失敗として応答される。
- **AC-20 (仮想フルスクリーンとズーム適用時のレイアウト再フロー通知とイベント伝播)**:
  - **Given** 注入済みの仮想 Web フルスクリーンおよび表示拡大ズームのスクリプト
  - **When** `requestFullscreen` の仮想進入・解除、または表示拡大ズームの再適用を行う
  - **Then** 各適用後に `window` へ `resize` イベントが発火し、`fullscreenchange` が `{ bubbles: true, composed: true }` で接続済みターゲット要素から `document`・`window` へ伝播し、`webkitFullscreenElement` も `fullscreenElement` と同期し、YouTube ホストではプレイヤー要素の `setFauxFullscreen` が進入 `true` / 解除 `false` で同期される。
- **AC-21 (物理ウィンドウ寸法追従によるリサイズ)**:
  - **Given** CDP 接続済みブラウザと、クライアント縦長ビューポート報告から算出したアライメント済み寸法
  - **When** リサイズ処理がビューポートを適用する
  - **Then** `Browser.setWindowBounds` が `(0, 0)` 原点・同一のアライメント済み寸法で適用され、`Emulation.setDeviceMetricsOverride` は送出されない。
- **AC-22 (ブラウザ stdout/stderr の境界付きログ捕捉)**:
  - **Given** `logs/` を持つデータディレクトリで起動したブラウザプロセス
  - **When** プロセスが stderr へ診断出力を行う
  - **Then** 出力は `logs/chrome.log` に追記され観測可能であり、ログファイルは容量上限 `2 MB` を超えて成長しない。
- **AC-23 (実効 User-Agent 解決と CDP オーバーライド・ライブ反映)**:
  - **Given** グローバル UA・カスタムプリセット・お気に入り別 UA（例: `TVer` = `windows`、`YouTube` = `android`）が設定されたブラウザサービス
  - **When** 初期起動引数の生成、`navigate(url)` の実行、および設定変更のライブ反映（`applyUserAgentSettings`）を実行する
  - **Then** ホスト一致するサイトはお気に入り別 UA、非一致サイトはグローバル UA が解決され、遷移前に `Emulation.setUserAgentOverride` が `userAgent`・`platform`・`userAgentMetadata` 付き（`default` は `{ userAgent: "" }`）で送出され、`Emulation.setDeviceMetricsOverride` は一切呼ばれず、設定変更で現在 URL の実効 UA が変化した場合のみオーバーライド適用＋ページリロードが実行される。
- **AC-24 (クロスドメイン遷移時の UA 自動追従とリロードループ防止)**:
  - **Given** CDP 接続済みブラウザでページ監視が稼働している状態
  - **When** `Page.frameNavigated` により実効 UA が異なる別ドメインへ遷移する、および同一 URL で再通知される
  - **Then** 実効 UA 変化時は `Emulation.setUserAgentOverride` 適用後に 1 回だけリロードが実行され、同一 URL に対する重複リロードはループガードにより抑止される。
- **AC-25 (`ALLOW_FILE_URL=false` 既定時の `file://` 拒否)**:
  - **Given** `allowFileUrl: false`（既定）の仮想ブラウザ起動引数生成および `BrowserService`
  - **When** `file:///media/player.html` を初期起動 URL・`navigate(url)`・ページ監視同期へ渡す
  - **Then** 起動引数生成と `navigate` は例外で即時拒否し、ページ監視も `file://` URL を採用せず直前の有効 URL を維持する。
- **AC-26 (`ALLOW_FILE_URL=true` 時の有効 `file://` 許可と危険スキーム拒否)**:
  - **Given** `allowFileUrl: true` の仮想ブラウザ起動引数生成・`BrowserService`・実効 UA 解決器
  - **When** 有効な `file:///media/player.html` と危険・対象外スキーム（`javascript:` / `chrome:` / `data:` / `about:` / 不正 `file://` / リモートホスト付き `file://`）を処理する
  - **Then** `file:///media/player.html` は初期起動引数・`navigate`・ページ監視で許可され実効 UA 解決は例外なく `globalPresetId` へフォールバックし、危険・対象外スキームはすべて拒否される。

---

## 6. 要確認事項

- （現在、要確認事項はない）
