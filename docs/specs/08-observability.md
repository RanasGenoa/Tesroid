# 仕様書 08: 観測性・メトリクス・詳細テレメトリ

## 1. 概要と目的

実車走行検証およびセルフホスト運用において、映像描画 FPS・ネットワーク RTT・実効ビットレート・符号付きの正確な A/V ドリフト・エンコーダ状態・通信停滞/同期イベントを定量的に記録・可視化・エクスポートできるようにし、現場特有の障害原因を迅速に特定する。

---

## 2. 機能要件（入力・処理・出力・状態遷移）

### 2.1 品質メトリクス収集・集計・配信
- **収集指標（クライアント 10 秒ウィンドウ）**:
  - **ウィンドウ差分計測（10 秒ごとにリセット）**: 実描画 FPS（実際の `<canvas>` 描画完了時点で計測）、最小/最大 FPS、**ウィンドウ内ドロップフレーム数（同期維持のために映像側で破棄したフレームを含む）**、**ウィンドウ内デコーダエラー数**、受信映像パケット/バイト数、受信音声パケット数、実効ビットレート（kbps）、1 フレーム描画所要時間 p50 / p95（1 窓最大 1,200 サンプル）。
  - **累積補助計測**: 総描画フレーム数。
  - **瞬間スナップショット**: デコードキュー長、鮮度有効な RTT（5 秒超過時は `0`）、**丸め・クリップなしの符号付き A/V ドリフト（ms）**、表示幅・高さ・DPR。
- **送信・サーバー統計**:
  - メトリクス投入経路は **WebSocket 専用チャンネル (`0x14`) に一本化** し、クライアントは `10 秒` 周期で送信する（重複していた WS コマンドおよび HTTP POST 投入経路は廃止）。
  - サーバーは直近 **360 エントリ（約 1 時間分）** をメモリ内リングバッファに保持する。
  - サーバーは認証済みクライアントが存在する場合、**2 秒周期** でサーバー側統計（エンコード FPS、送出ビットレート kbps、音声 PPS、ブラウザ状態）を配信する。
- **REST API（閲覧・診断用）**:
  - `GET /api/metrics/summary`: 全保持サンプルの統計サマリ（サンプル数、計測時間秒、現在/平均/最小/最大 FPS、平均/最大 RTT、**10 秒窓差分値の合算による正確な総ドロップ数・総デコーダエラー数**、平均ビットレート、**符号付き平均 A/V ドリフトおよび先行/遅延が判別可能な統計値**、最終更新時刻）に加え、呼び出し時のみオンデマンド算出するオプショナルな `server` 診断ブロック（`cpuUsagePercent`（Linux `/proc/stat` 先頭行差分 %、初回・非 Linux・失敗時は `null`）、`loadAvg1m`、`cpuCores`、`requestViaRelay`（BYO 外部リレー経由の内部転送リクエストか））を返却（未計測時はサマリ数値項目 0 値）。常駐タイマーや外部コマンドは一切使用せず、内部リレー判定は起動時ランダムマーカーの定数時間比較＋外部からの同名ヘッダー除去により偽装を拒否し、トークン・内部マーカー・URL・IP は一切露出しない。
  - `GET /api/metrics/history?limit=`: 時系列履歴を返却（既定 `60` 件、正の整数へサニタイズ）。
  - `GET /api/health`（公開）: 稼働状態、稼働時間、現在時刻、エンコーダ稼働状態（実行有無、バックエンド、動作モード、圧縮設定、x264 プリセット、ドライバ名、直近フォールバック理由・時刻、キャプチャ解像度、エンコード解像度）、および**配信診断ブロック `streaming`**（ストリーミング状態 `stateKind`、現在 `streamEpoch`、リングバッファ使用バイト数 `ringBytes` と上限 `ringMaxBytes`・エントリ数 `ringEntryCount`、未消費占有率 `unconsumedOccupancyRatio`（[仕様書 03 §2.4](03-streaming-transport.md) の `calculateBufferHoldOccupancy` と同一式、確認済み PTS 未確立時は `0`）、CATCHUP 送出キュー長 `catchupQueueSize`）を返却する。セッション ID・IP・トークン等の識別子は含めない。
  - `GET /api/status`（公開・端末ゲート配下）: 既存の認証・電源・`transportMode` 等に加え、初回ロード時点の接続診断フィールド `requestViaRelay: boolean`（`GET /api/metrics/summary` と同一の定数時間内部リレーマーカー比較。外部からの同名ヘッダー偽装は無視）および `webrtcTurnConfigured: boolean`（動的 TURN API または静的 TURN サーバーが設定済みか。URL・トークン・資格情報・IP は一切非露出）を返却する。
  - ※ メトリクスおよびテレメトリ REST API は、機密情報やサービス停止を伴わないためループバック接続の認証免除を維持し、外部 IP からの接続には Bearer トークンを必須とする。
  - ※ テスト音声出力機能（`POST /api/audio/test`）は不要のため仕様から完全削除する。

### 2.2 詳細テレメトリ（JSONL セッションログ）
- **クライアント収集（オプトイン・サーバー設定保存）**:
  - 既定は **無効（OFF）** とし、有効/無効フラグはサーバー設定に一元保存する（`localStorage` 不使用）。無効時はイベント記録・コンソールフック・フラッシュを行わずゼロオーバーヘッドとする。
  - 有効化時は `1,000 ms` 周期（キュー上限 `500` 件）で WS `0x15` チャンネルへ送信し、`console.warn` / `console.error` も再帰ガードおよび循環参照安全なシリアライズ付きで記録する。無効化時は停止前に最終イベント（`telemetry_disabled`）をフラッシュする。
  - 高頻度の同期微調整イベントは `500 ms` スロットル＋抑止件数カウンタで記録量を抑制する。
  - `av_sync/av_drift` イベントは `signedDriftMs` に加え、評価時点の同期決定 `action`、`streamingKind`、キュー占有率（`slotCount` / `preDecodeCount` / `decodeQueueSize`）、同期計画状態（`sinceLastRenderMs` / `plannedLeadMs`）、破棄内訳 `drops`、および評価時点のジッタ・停滞状態（`adaptiveDelayMs` / `stallCushionMs` / `videoBuffering`）、マスタークロック種別・音声コンテキスト状態（`masterSource` / `audioContextState`）を読み取り専用の付帯診断として含む。また `AudioContext` の状態変化時は `audio/context_state`（`from` / `to`）を記録する。付帯診断は制御経路へ一切影響しない。
  - クライアントの破棄計上は、既存の総計契約（`droppedFrames`）を不変に保ったまま、排他的な理由別内訳（`drop_late` / `slot_evict` / `pre_decode` / `direct_latest` / `live_jump`）を保持する。理由別カウンタの合計は常に総計と一致しなければならない。
  - **接続・再生停止診断イベント（Plan 009 Phase 4）**: 同一のオプトイン詳細テレメトリ（WS `0x15`）上で、初期読み込み時の `network/page_load`（`navigation`: `navigate` / `reload` / `back_forward`）および描画が 2,000 ms 以上停止・再開した際の `pacer/playback_stall`（開始 `phase: "start"`、再開 `phase: "end"` + `durationMs`）を記録する（既定 OFF 時はゼロオーバーヘッド）。
- **サーバー永続化 & ローテーション**:
  - セッション開始時はメモリ上で一意なセッション ID（`session-YYYYMMDD-HHMMSS-<ランダム>`）を発行するのみとし、**最初のイベントが実際に到着するまでディスク I/O を行わない（遅延ファイル作成）**。
  - 有効イベント検証: 非配列オブジェクトであり、文字列 `event` および許可種別（`av_sync`, `buffering`, `decoder`, `pacer`, `audio`, `network`, `log` — プロトコル型定義と完全整合）に一致するもののみ受理し、`sessionId` と `serverTimestamp` を付与してセッション単位の直列化書き込みキューで JSONL 追記する。
  - 容量・件数制限:
    - 1 回の WebSocket ペイロード上限: **512 KiB**（超過時は即破棄）。
    - 1 バッチ最大処理イベント数: **500 件**。
    - 1 セッションログファイル上限: **10 MiB**（超過後は上限到達フラグを立て以降の追記を拒否。再起動後も既存ファイル行数・サイズから状態を復元する）。
    - 保持セッション数上限: **15 セッション**（新規ファイル作成時に超過分を最古更新時刻から自動削除）。
- **テレメトリ管理 REST API**:
  - `GET /api/telemetry/sessions`: セッション一覧（ID、ファイルサイズ、行数、作成/更新時刻）を返却。
  - `GET /api/telemetry/sessions/latest/download` / `GET /api/telemetry/sessions/:sessionId/download`: NDJSON 形式（`application/x-ndjson`）でダウンロード。未存在時は HTTP `404`。
  - `DELETE /api/telemetry/sessions`: 全テレメトリセッションログを削除。

### 2.3 構造化遷移ログ（サーバー stdout）

- サーバーは状態遷移と認証成否を **1 イベント 1 行の JSON**（`event` と `at` を含む固定キー＋事象別フィールド）として標準出力へ出力する。人間向け自由文字列ログは追加しない。
- 許可イベントとフィールド（値は列挙子・数値・真偽値・`null` のみ）:
  - `power_transition`: 電源 FSM の確定遷移のみ（`from`, `to`）。
  - `streaming_transition`: `StreamingState` の単一遷移関数における状態種別または `streamEpoch` の変化のみ（`trigger`（投入イベント種別。例: `SESSION_ACTIVATED` / `SOCKET_CONGESTED` / `STREAM_LAG_DETECTED` / `USER_INTERACTION`。`trigger` により遷移源を判別する — ソケット送信残量の水位超過（`SOCKET_CONGESTED`）とエンドツーエンド実滞留の閾値持続超過（`STREAM_LAG_DETECTED`、[仕様書 03 §2.4](03-streaming-transport.md)）を区別できる）, `from`, `to`, `streamEpoch`）。同一状態・同一 epoch への無効果遷移は出力しない。
  - `catchup_lifecycle`: CATCHUP 排水の開始と完了（`phase`（`start`/`drained`）、開始時のみ `backlogEntries`, `targetBufferMs`）。
  - `ws_auth_lifecycle`: WS 認証の成否確定時（`kind`（`PRIMARY_PIN`/`SECONDARY_PIN`/`TOKEN`/`DEVICE`/`SECONDARY_DEVICE`）, `ok`、失敗時は `reason`, `closeCode`、成功時は `role`, `connectMode`）。
  - `ws_close`: WS 接続クローズ（`closeCode`, `authenticated`）。未認証ソケットの切断も `authenticated: false` で区別可能とする。
  - `webrtc_relay_lifecycle`: 外向き外部リレー接続の遷移（`phase`: `connecting` / `connected` / `disconnected` / `stopped`）。
  - `webrtc_ice_lifecycle`: WebRTC シグナリングおよび ICE 経路確定の診断イベント。**IP アドレス・ポート・SDP 原文・資格情報・トークン・セッション ID は一切含めない**。
    - `phase: "negotiated"`: Offer / Answer SDP 内の ICE 候補種別件数（`offerHost`, `offerSrflx`, `offerRelay`, `offerUdp`, `offerTcp`, `answerHost`, `answerSrflx`, `answerRelay`, `answerUdp`, `answerTcp`）、`answerGatherMs`、`viaRelay`。
    - `phase: "connected" | "failed" | "timeout"`: サーバー側で選択された候補ペアの種別サマリ（`path`: `p2p` / `turn` / `unknown`、`localType`、`remoteType`、`protocol`: `udp` / `tcp` / `unknown`、`elapsedMs`）。
  - `auth_rate_limited`（Plan 009 Phase 1）: 認証 IP レート制限超過（`surface`: `http_auth` / `http_setup` / `http_reset_legacy` / `ws_upgrade` / `webrtc_signal`）。
  - `device_pairing_lifecycle`（Plan 009 Phase 2）: 端末承認ゲート操作（`action`: `invite_created` / `invite_consumed` / `pairing_started` / `pairing_approved` / `pairing_rejected` / `device_revoked` / `onboarding_completed` / `gate_disabled_reset` / `gate_toggled`（`enabled` 真偽値付き））。
  - `device_trust_lifecycle`（Plan 009 Phase 3）: PIN 省略記憶トークン操作（`action`: `issued` / `verified` / `rejected` / `revoked` / `revoked_all`）。
- **機密非出力（絶対）**: 生 PIN・トークン文字列・Cookie 値・セッション ID・IP アドレスをフィールドに含めない（型レベルでも渡さない）。
- **日次ファイル永続化（`TESROID_LOG_DIR`、Plan 009 Phase 1）**:
  - 環境変数 `TESROID_LOG_DIR`（既定空文字）が指定された場合のみ、stdout 出力を維持しつつ `<TESROID_LOG_DIR>/tesroid-YYYY-MM-DD.jsonl`（UTC 日付）へ 1 行 JSON を追記する。
  - 未指定・空文字のときはディスク I/O を行わない。日付切替時にストリームを切り替え、**14 日より古い** `tesroid-YYYY-MM-DD.jsonl` を自動削除する。
  - ファイル書き込み失敗時は例外を外へ漏らさず（fail-open）、stdout 出力および配信処理を継続する。
- 遷移が発生しない定常稼働時の出力はゼロとし、ログ由来の処理負荷・スロットリング機構は持たない。

---

## 3. 非機能要件・制約条件

- **非有効時の負荷ゼロ**: テレメトリ設定が OFF の環境ではクライアント処理およびサーバー側ファイルシステムへの書き込みを一切発生させないこと。
- **ファイルシステム安全性**: セッション ID は英数字・アンダースコア・ハイフン以外の文字をサニタイズし、パストラバーサルを完全に防止すること。
- **コンソールフック安全性**: エラーオブジェクトや循環参照オブジェクトを記録しても例外や無限再帰を起こさないこと。

---

## 4. 判明しているエッジケースとエラー時の振る舞い

1. **未計測状態でのサマリ要求**: 履歴が 0 件の場合でも例外を起こさず数値項目 0 埋め・`lastUpdated: null` の正常レスポンスを返す。
2. **ファイルサイズ上限（10 MiB）到達**: 到達後の追加イベントはディスクを圧迫しないよう安全に切り捨て、既存ファイルはダウンロード可能なまま保持する。
3. **未認証 WebSocket からのテレメトリ・メトリクス送信**: 認証完了前の `0x14` / `0x15` チャンネル送信は無視し、記録・永続化しない。
4. **存在しないセッションのダウンロード要求**: 不正または未存在のセッション ID に対しては HTTP `404` を返す。
5. **セッション削除中の書き込み競合**: 削除 API 実行時・追記時は直列キューおよびディレクトリ再構築によりファイル欠損エラーを防ぐ。

---

## 5. 受け入れ条件（テスト観点）

- **AC-01 (10 秒差分メトリクス・符号付きドリフト・WS `0x14` 一本化)**:
  - **Given** クライアントのメトリクス収集器とサーバー側集計履歴
  - **When** 10 秒ウィンドウ内で描画・ドロップ（同期破棄含む）・デコーダエラー・5 秒超の A/V ドリフトを発生させ、WS `0x14` 経由で 360 件超報告する
  - **Then** 各ウィンドウの差分値が重複水増しなく正確にサマリ合算され、5 秒超ドリフトも符号付きのまま隠蔽されず集計され、360 件リング上限が維持される。
- **AC-02 (テレメトリ遅延作成・既定 OFF・種別整合)**:
  - **Given** サーバー設定で管理されたテレメトリ無効/有効状態
  - **When** 無効状態でイベントを発生させる／有効状態で `network` を含む全許可種別・コンソールエラーを送信する
  - **Then** 無効時はディスク I/O が一切発生せず、有効時は `network` を含む全種別が JSONL へ記録され、循環参照でクラッシュしない。
- **AC-03 (テレメトリ 10MiB 上限・15 セッションローテーション・API)**:
  - **Given** セッション上限・サイズ上限を設定したテレメトリ管理機能
  - **When** 10 MiB を超えてイベントを追記する／15 セッションを超えて新規作成する／一覧・特定・最新ダウンロード・削除を実行する
  - **Then** 10 MiB 超過後は追記が拒否され再起動後も件数が復元され、16 個目作成時に最古が削除され、各 API が正常応答（未存在時は 404）を返す。
- **AC-04 (認証境界・ペイロード上限)**:
  - **Given** 未認証クライアント・外部 IP・ループバック IP からのリクエスト
  - **When** 512 KiB 超のテレメトリ送信、未認証 WS からの送信、外部 IP vs ループバックからの `/api/metrics/*`・`/api/telemetry/*` 呼び出しを行う
  - **Then** 512 KiB 超および未認証 WS 送信は破棄され、外部からの無認証 API 呼び出しは HTTP `401` で拒否され、ループバックからの参照は許可される。
- **AC-05 (/api/health 配信診断ブロック)**:
  - **Given** 稼働中のサーバー（認証不要の公開エンドポイント）
  - **When** プライマリセッション認証後に映像パケットをリングへ投入した状態で `GET /api/health` を呼ぶ
  - **Then** `streaming` ブロックが `stateKind`・`streamEpoch`・`ringBytes`（投入分が増加）・`ringMaxBytes`・`ringEntryCount`・`unconsumedOccupancyRatio`（数値）・`catchupQueueSize` を含み、レスポンスにセッション ID・トークン等の識別子が含まれない。
- **AC-06 (構造化遷移ログ・機密非出力)**:
  - **Given** 記録用 `StructuredLogger` を注入したサーバー
  - **When** PIN 認証で ACTIVE 化し、クライアント切断を行う
  - **Then** `ws_auth_lifecycle`（成功）・`power_transition` 遷移連鎖・`streaming_transition`（`STANDBY` 起点の遷移）・`ws_close` が 1 行 JSON イベントとして記録され、出力文字列に生 PIN・トークン文字列が一切含まれない。
- **AC-07 (破棄理由別内訳の計上一致)**:
  - **Given** 音声・映像ストリームが稼働中のクライアント再生エンジン
  - **When** 音声先行による後方破棄（`drop_late`）と CATCHUP 経由 LIVE 復帰による `live_jump` 破棄を層別に発生させる
  - **Then** 理由別カウンタ `drop_late` / `live_jump` が各 1 件以上であり、全理由の合計が観測者へ報告された破棄総計と完全一致する。
- **AC-08 (av_drift イベントの付帯診断フィールド)**:
  - **Given** テレメトリを有効化したクライアント
  - **When** A/V ドリフトが検出閾値（150 ms）を超えて `av_drift` を発火させる
  - **Then** イベント data に `signedDriftMs` のほか `action`・`streamingKind`・`slotCount`・`preDecodeCount`・`decodeQueueSize`・`sinceLastRenderMs`・`plannedLeadMs`・`drops` が含まれる。
- **AC-09 (av_drift イベントのジッタ・停滞付帯診断)**:
  - **Given** テレメトリを有効化したクライアント
  - **When** A/V ドリフトが検出閾値（150 ms）を超えて `av_drift` を発火させる
  - **Then** イベント data に評価時点のジッタ・停滞状態 `adaptiveDelayMs`・`stallCushionMs`・`videoBuffering` が含まれ、制御経路へ影響しない。
- **AC-10 (av_drift のクロック種別・音声状態付帯診断と context_state 遷移記録)**:
  - **Given** テレメトリを有効化したクライアント
  - **When** `av_drift` イベントを発火させる／`AudioContext` の状態が変化する
  - **Then** `av_drift` の data に `masterSource` と `audioContextState` が含まれ、状態変化時には `audio/context_state`（`{ from, to }`）が 1 回記録される（制御経路へ影響しない）。
- **AC-11 (`TESROID_LOG_DIR` 日次ファイル出力・14 日保持・fail-open・既定 OFF)**:
  - **Given** `TESROID_LOG_DIR` を指定または未指定としたサーバー
  - **When** 日付をまたいで構造化ログを出力する／書込不能ディレクトリを指定する／未指定で出力する
  - **Then** 指定時は UTC 日付別ファイルへ 1 行 JSON 追記され 14 日より古いファイルが削除され、書込失敗時は配信が継続し（fail-open）、未指定時はファイルが一切作成されない。
- **AC-12 (セキュリティ系構造化イベントの機密・IP 非出力)**:
  - **Given** 記録用 `StructuredLogger` を注入したサーバー
  - **When** `auth_rate_limited`・`device_pairing_lifecycle`・`device_trust_lifecycle` を発生させる
  - **Then** 各イベントが 1 行 JSON として記録され、出力文字列に PIN・トークン・Cookie 値・セッション ID・IP アドレスが一切含まれない。
- **AC-13 (`network/page_load` および `pacer/playback_stall` の既存テレメトリ統合)**:
  - **Given** 詳細テレメトリが有効および無効のクライアント
  - **When** ページを読み込み、続けて描画を 2,500 ms 停止させてから再開する
  - **Then** 有効時は WS `0x15` 経由で `network/page_load` と `pacer/playback_stall`（`start` および `durationMs >= 2000` の `end`）が記録され、無効時は記録・送信されない。

- **AC-14 (`GET /api/metrics/summary` のオンデマンドサーバー CPU 診断・リレー経路判定・偽装拒否)**:
  - **Given** 稼働中のサーバー（認証 Bearer またはループバック）と BYO 外部リレークライアント
  - **When** 直接 HTTP 呼び出し（偽装ヘッダー付与含む）および外部リレー経由で `GET /api/metrics/summary` を呼び出す
  - **Then** 直接呼び出しでは `server` ブロックに CPU 使用率・1 分ロードアベレージ・コア数と `requestViaRelay: false` が返り（偽装ヘッダーは無視）、外部リレー経由の呼び出しでのみ `requestViaRelay: true` となり、レスポンスに内部マーカー・リレートークン・URL・IP が一切含まれない。
- **AC-15 (`GET /api/status` の `requestViaRelay`・`webrtcTurnConfigured` 診断フィールドと偽装拒否)**:
  - **Given** 稼働中のサーバー（TURN 構成あり／なし、BYO 外部リレークライアントあり）
  - **When** 直接 HTTP 呼び出し（偽装 `x-tesroid-internal-relay` ヘッダー付与含む）および外部リレー経由で `GET /api/status` を呼び出す
  - **Then** 直接呼び出しでは `requestViaRelay: false`（偽装ヘッダーは無視）、リレー経由では `requestViaRelay: true` となり、TURN 構成有無が `webrtcTurnConfigured` 真偽値として返り、レスポンスに URL・トークン・資格情報・内部マーカー・IP が一切含まれない。
- **AC-16 (`webrtc_ice_lifecycle` 構造化ログの候補件数・経路サマリ記録と機密非出力)**:
  - **Given** 記録用 `StructuredLogger` を注入した WebRTC シグナリングサーバー
  - **When** Offer/Answer ネゴシエーション後に DataChannel が開通（`connected`）・開通前切断（`failed`）・タイムアウト（`timeout`）する
  - **Then** `negotiated` で Offer/Answer の `host`/`srflx`/`relay`/`udp`/`tcp` 件数・`answerGatherMs`・`viaRelay`、`connected`/`failed`/`timeout` で `path`/`localType`/`remoteType`/`protocol`/`elapsedMs` が 1 行 JSON 記録され、出力文字列に IP アドレス・ポート・SDP 原文・トークン・セッション ID が一切含まれない。

### 2.4 オプトイン匿名テレメトリ自動送信（Plan 011・既定 OFF）

- **既定完全 OFF & `DO_NOT_TRACK` 優先**: 初期状態は `enabled: false`・`consentDecided: false` とし、ユーザーが明示的に有効化するまで鍵生成・PoW・外部 HTTP 通信を一切行わない。`PUT /api/telemetry/reporting` で ON または OFF を確定した時点でサーバー設定ファイル（`telemetry-reporting.json`）に `consentDecided: true` を永続化し、`GET /api/telemetry/reporting/status` に含めることで、v3 未満からのアップデート時の初回接続確認を `localStorage` なしで 1 回限り制御する。環境変数 `DO_NOT_TRACK=1`・`TELEMETRY_REPORTING_ENABLED=false`・空文字の `TELEMETRY_ENDPOINT_URL` が設定されている場合は UI 設定より優先して無条件に無効化する。
- **匿名認証（Ed25519 ＋ PoW）**: 有効化初回（および匿名 ID リセット時）のみ `GET /v1/challenge` で取得した PoW を解決してローカル生成 Ed25519 公開鍵を `POST /v1/enroll` へ登録し、秘密鍵と `instanceId` を永続データ領域へ `0600` 権限・アトミック書き込みで保存する。送信時は `X-Instance-Id`・`X-Timestamp`・`X-Signature`（`${timestamp}.${rawBody}` の Ed25519 署名）を付与する。
- **ホワイトリスト固定スキーマ（`schemaVersion: 1`・最大 32 KiB）**:
  - 配信中（ACTIVE）は既存 WS `0x14` の 10 秒ウィンドウを 1 サンプルとして蓄積し、5 分ごと（通常 30 件・最大 60 件/バッチ）に `metrics_batch` として送信する（セッション終了時・重大エラー発生時は即時フラッシュ）。待機中（STANDBY）は 6 時間ごとに `heartbeat` を送信し、重大エラーは同一 `(category, code, stackTopFrame)` を 10 分窓で集約して `error_summary` を送信する。
  - IP アドレス・公開ドメイン・認証 PIN・トークン・Cookie・TURN 資格情報・Chrome 閲覧 URL/タイトル/画面データは型レベルで含めず、`stackTopFrame` はプロジェクト内相対パス＋行番号へ正規化する。
- **レート制限・fail-open・プレビュー API**:
  - ローカル日次上限は **400 件/日**、HTTP タイムアウトは **3 秒** とし、失敗時は例外を漏らさず破棄する（fail-open）。コレクタから `403`（失効）を受信した場合は自動送信を自動停止する。
  - 管理 REST API: `GET /api/telemetry/reporting/status`、`PUT /api/telemetry/reporting`、`GET /api/telemetry/reporting/preview`（外部送信なしで次回送信相当の JSON を返却）、`POST /api/telemetry/reporting/reset-id`（ローカル鍵破棄・匿名 ID 再生成）。既存 `/api/telemetry/*` と同一の認証境界（外部 IP は Bearer 必須・ループバック免除）を適用する。

- **AC-17 (匿名テレメトリ既定 OFF・`DO_NOT_TRACK` 優先・外部通信ゼロ)**:
  - **Given** 既定設定または `DO_NOT_TRACK=1` / `TELEMETRY_REPORTING_ENABLED=false` / 空 `TELEMETRY_ENDPOINT_URL` のサーバー
  - **When** 起動・セッション稼働・エラー発生を行う
  - **Then** 鍵生成・PoW・外部 HTTP 送信が一切発生せず、配信・UI に影響しない。
- **AC-18 (ホワイトリスト構築・32 KiB / 60 サンプル上限・機密非混入・パス正規化)**:
  - **Given** 匿名テレメトリのペイロード構築器および検証器
  - **When** 許可外フィールド・絶対パス付きスタックトレース・32 KiB 超・61 サンプル以上の入力を処理する
  - **Then** 許可フィールドのみが採用されて 32 KiB / 60 サンプル上限が強制され、スタックフレームから絶対パス・IP・ドメイン・トークンが完全に除外される。
- **AC-19 (オプトイン登録・Ed25519 署名・匿名 ID リセット)**:
  - **Given** 模擬コレクタへ接続したテレメトリ送信器
  - **When** 匿名テレメトリを有効化して送信し、続けて匿名 ID リセットを実行する
  - **Then** PoW 解決→公開鍵登録後に有効な `X-Instance-Id` / `X-Timestamp` / `X-Signature` 付きで送信され、リセット後はローカル鍵が差し替わり新しい `instanceId` が発行される。
- **AC-20 (10 秒サンプル 5 分バッチ・重複排除・日次 400 件上限・`403` 自動停止)**:
  - **Given** 有効化済みのテレメトリ送信器と仮想クロック
  - **When** 10 秒サンプルを 5 分分投入する／セッションを終了する／同一エラーを 10 分以内に再発生させる／日次 400 件を超えて送信する／`403` を受信する
  - **Then** 5 分経過およびセッション終了で `metrics_batch` が送信され、同一エラーは 10 分間抑止され、401 件目以降は破棄され、`403` 受信時は自動送信が停止する。
- **AC-21 (fail-open・非ブロッキング)**:
  - **Given** 応答不能・タイムアウト・HTTP 500 を返すコレクタ
  - **When** 登録またはメトリクス送信を実行する
  - **Then** 例外が呼び出し元へ伝播せず、キュー肥大化を起こさず安全に破棄される。
- **AC-22 (送信内容プレビュー API・認証境界)**:
  - **Given** 稼働中のサーバー（外部 IP およびループバック）
  - **When** `GET /api/telemetry/reporting/preview` 等を呼び出す
  - **Then** 外部送信を一切行わずにホワイトリスト済みプレビュー JSON が返却され、外部 IP からの無認証アクセスは HTTP `401` で拒否される。

---

## 6. 要確認事項

未解決の確認事項はありません（すべて方針確定済み）。クライアント生成テレメトリの事象名（`audio/underrun`・`audio/resume`・`audio/context_state`・`av_sync/av_drift`・`av_sync/video_long_wait`）とその検出閾値（音ズレ 150ms、映像待ち 500ms）、および `av_drift` 付帯診断（AC-08）・破棄理由別内訳（AC-07）は正式仕様として確定済み。
