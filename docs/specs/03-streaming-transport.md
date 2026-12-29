# 仕様書 03: ストリーミング転送・WS / WebRTC プロトコル・輻輳／バッファ制御

> 関連: Issue #104

## 1. 概要と目的

単一の多重化接続（既定の WebSocket [WSS] またはオプトインの WebRTC DataChannel）上で映像・音声・タッチ入力・制御・計測データを低遅延で多重転送し、トンネルや地下駐車場などの一時通信断（サーバー側保持最大 10 秒、ローカル保持最大 30 秒と合わせ合計最大 40 秒）および狭帯域モバイル LTE 回線の輻輳環境下でも、明示的なストリーム世代 ID（`streamEpoch`）を中核とした一貫した状態管理により、破綻や恒久的な音ズレを起こさない安定した追っかけ視聴と自動復旧を実現する。

---

## 2. 機能要件（入力・処理・出力・状態遷移）

### 2.1 単一多重化バイナリ WebSocket プロトコル & 単調増加世代 ID (`streamEpoch`)
- **接続仕様**: 単一エンドポイント `/ws`（バイナリ `arraybuffer`、ソケット `TCP_NODELAY` 有効）。クライアントは WS URL を必ずページ origin から導出する（`http` → `ws`、`https` → `wss`、同一ホスト・パス `/ws`）。
- **最重要仕様 — 単調増加ストリーム世代 ID (`streamEpoch`)**:
  - サーバーは配信セッション開始・再起動・同期リセット・電源復帰のたびに **1 ずつ単調増加する符号なし 32bit 整数 `streamEpoch`** を発行する。
  - すべてのメディアパケットおよびストリーム状態制御メッセージへ最新の `streamEpoch` を付与する。
  - クライアントおよびサーバーの送信キューは、現在有効な `streamEpoch` と一致しない旧世代の映像・音声パケットを検知した時点で **即時破棄** し、PTS 比較による後付けバリアなしに世代跨ぎの古い音声・映像混入を構造的に遮断する。
- **チャンネル ID（先頭 1 バイト）**:
  - サーバー → クライアント: `0x01`（映像）、`0x02`（音声）、`0x03`（制御応答 JSON）
  - クライアント → サーバー: `0x10`（タッチ入力）、`0x11`（リサイズ）、`0x12`（認証）、`0x13`（制御コマンド JSON）、`0x14`（品質メトリクス JSON）、`0x15`（詳細テレメトリ JSON、最大 `512 KiB`）
- **メディアフレーム形式（`0x01` / `0x02`、最小 14 バイト）**:
  - `[Channel: 1B][Flags: 1B][streamEpoch: 4B UInt32BE][PTS: 8B Int64BE (µs)][Payload: NB]`
  - 映像フラグ: `KEYFRAME (0x01)`, `CONFIG (0x02)`, `AVCC (0x04)`
  - 音声フラグ: `KEYFRAME (0x01)`, `CONFIG (0x02)`
- **リサイズ通知（`0x11`、7 バイト）**:
  - `[0x11][幅: UInt16BE][高さ: UInt16BE][DPR×100: UInt16BE]`
  - クライアント側デバウンス `350 ms`、サーバー側デバウンス `400 ms`（プライマリのみ有効）。
  - 認証完了（`AUTH_OK`）またはロール変更（`SESSION_ROLE_CHANGED`）によりプライマリ権限（`PRIMARY` / `ACTING_PRIMARY`）が確立した際、クライアントはデバウンスや前回通知値との重複スキップを介さず現在ビューポート寸法の `RESIZE` フレームを即時送信する（未認証時に発火した初回 `ResizeObserver` 通知が破棄されていてもサーバー寸法を実ビューポートへ確実に同期する）。
  - 幅 `1000 px` 未満時は DPR（未指定・`<= 1` 時は `1.35`）を `[1.25, 1.5]` へクランプしてスケーリングし、設定最大辺（`640〜1920`、既定 `1280`）以下に収めた上で、幅を 8 ピクセル境界（`& ~7`、下限 `640`）・高さを 2 ピクセル境界（`& ~1`、下限 `360`、上限 `min(1080, maxSize)`）へアライメントする。実車利用ではナビ等と並べた小窓表示（代表基準 `773×553 CSS / DPR 1.53`）を主対象とし、将来のファームウェア更新に伴う DPR 変化は `1.53` 等の固定値直書きを行わずクライアント物理ピクセルと本リサイズ計算で吸収する。
- **タッチ入力パケット（`0x10`、33 バイト固定）**:
  - `[0x10][type=2: 1B][action: 1B][pointerId: 8B Int64BE][x: 4B Int32BE][y: 4B Int32BE][screenW: 2B][screenH: 2B][pressure: 2B][actionButton: 4B][buttons: 4B]`
  - action 定義: `DOWN=0, UP=1, MOVE=2, CANCEL=3, POINTER_DOWN=5, POINTER_UP=6`。

### 2.2 ストリーミング状態のカプセル化と単一遷移関数（スタブ先行設計）
- **排他的 5 状態の判別ユニオン定義（Illegal States Unrepresentable）**:
  - セッションの配信・視聴状態は複数の独立した boolean フラグ（`isLive`, `isCatchup`, `isStandby`, `isInteractive`, `isHolding` 等）で分散保持してはならず、以下の排他的な単一状態（判別ユニオン）としてカプセル化する。
    - **`STANDBY`**: 非配信・待機中（未接続・後席待機 `SECONDARY_STANDBY`・電源スリープ `SLEEP_PAUSED`）。メディア送出・入力注入・バッファ蓄積をすべて抑止する。
    - **`INTERACTIVE`**: ユーザー操作直後の超低遅延モード（操作から `4,000 ms` 未満）。進行中の `CATCHUP` キューは即破棄し、ライブエッジ最小遅延配信を行う。
    - **`LIVE`**: 通常リアルタイム視聴（`LIVE` 経路およびビットレート連動ヒステリシスを適用する。`targetBufferMs > 0` のプライマリではソケット送信残量が高水位を超過した時点、またはエンドツーエンドの実滞留（確認済み PTS 基準の未消費遅延）が移行閾値を持続超過した時点で `CATCHUP` へのタイムシフト移行を行う（§2.3 / §2.4）。`INTERACTIVE`・`SECONDARY_STREAMING`・`targetBufferMs === 0` では輻輳・実滞留いずれでも `CATCHUP` へ遷移しない）。
    - **`CATCHUP`**: 通信断またはアイドル復帰からの追っかけ視聴（リンク認識フロー制御で排水する。`targetBufferMs > 0` では初期バックログ送出完了後も無欠落タイムシフト再生を維持し、離脱は明示経路のみ。自動 `LIVE` 遷移は `targetBufferMs === 0` の排水経路に限る）。
    - **`BUFFER_HOLD`**: サーバー側バッファリング残量（ローカル保持 `L` を除いたサーバー未送出・滞留分 `S`）が上限 **10 秒** に達した、またはリング未消費バイト数が上限（`48 MiB × 85%`）に達したことによりサーバー生成を `0.0x` に停止した状態（クライアント未接続時や滞留時の過剰バッファリング・リング溢れを防止する）。既生成バッファの再接続クライアントへの送出（`CATCHUP` 排水）は抑止せず、サーバー未送出キューが空になりクライアント側ローカル保持も含めて再生し切った時点（残量 `<= 250 ms`）、または `USER_INTERACTION`・`STREAM_RESET`・別プライマリによるセッション奪取（`4009`）で解除される。
- **単一遷移関数契約（Stub-First）**:
  - 状態遷移の判定・更新は **1 つの純粋遷移関数** `transitionStreamingState(state, event) => { nextState, effects }` に完全集約する。
  - 周辺モジュール（WS ハンドラ、タイマー、入力注入、電源連携、クライアント描画・HUD）は遷移条件を独自に評価してはならず、**イベント投入** と **返却された宣言的 `effects` の実行**、および **状態モジュールが提供する純粋セレクタ参照** のみを行う。
  - 実装着手時は周辺コードより先に、状態型・イベント型・副作用型・網羅性チェック（`assertNever`）を備えた単一遷移関数のスタブおよび状態遷移表を先行定義する。

### 2.3 LIVE 配信のバックプレッシャー制御（ビットレート連動ヒステリシス）
- **水位算出（正典）**: 配信ビットレート設定（`bps`）に連動した二段階水位を唯一正典とする。
  - `高水位 = clamp(round((bps / 8) * 3.0), 512 KiB, 1536 KiB)`
  - `低水位 = max(96 KiB, round(高水位 * 0.2))`
- **状態遷移**:
  - プライマリ・セカンダリそれぞれのソケット送信キュー残量（`bufferedAmount`）が独立に高水位を超過した場合、当該ソケットのみ GOP ドロップモードへ遷移し映像フレーム送出をスキップする。
  - 送信キュー残量が低水位以下へ減少し、かつ **新しい IDR キーフレームが到達した場合のみ** 当該ソケットを通常配信へ復帰させる。
  - 音声パケットは GOP ドロップの対象外とし、ソケット残量 `2 MiB` 以下で送信する。
- **不変条件（責務境界）**: `INTERACTIVE`・`SECONDARY_STREAMING`・`targetBufferMs === 0` のプライマリではソケット輻輳で `CATCHUP` へ遷移させず、ヒステリシスによる GOP スキップのみへ一元化して低遅延を維持する。エンドツーエンド実滞留に基づくタイムシフト移行（§2.4 `STREAM_LAG_DETECTED`）でもこの 3 条件は同一に適用する。`targetBufferMs > 0` の `LIVE` プライマリでは高水位超過時に `CATCHUP` へのタイムシフト移行（§2.4）を行い、無欠落連続再生を優先する。

### 2.4 統合バッファ・追っかけ（CATCHUP）・生成一時停止（Buffer-Hold）制御
通信断や狭帯域でも途切れず復帰後は滑らかに追いつき、過大な滞留時にはサーバー生成を一時停止して追従させるというユーザー体験を実現するため、リングバッファ・CATCHUP・リンク認識制御・生成一時停止を単一の統合モデルとして扱う（電源・タイマー排他・スリープ遷移は [10-power-lifecycle.md](10-power-lifecycle.md) へ集約）。

- **サーバー側リングバッファ（60 秒 / 48 MiB）**:
  - 保持時間既定 **60 秒**（`PLAYBACK_BUFFER_SECONDS`）・メモリ上限既定 **48 MiB**（`PLAYBACK_BUFFER_MAX_BYTES`）。
  - 設定パケット（`CONFIG`, `PTS=0`）はフレーム列へ混入させず専用メタデータとして別保持する。
  - 上限超過時は最古の完全 GOP 単位とそれに先行する音声を破棄する（進行中の最後の 1 GOP は保持）。
  - ストリームリセット、スリープ移行、新規プライマリ切替（[02-session-multidisplay](./02-session-multidisplay.md) §2.2 の一時切断中のセッション継続引き継ぎに該当しないログイン、明示的切断後の再ログインを含む）、エンコード寸法の**実際変更**、ナビゲーション/再起動時はバッファを全消去し、`streamEpoch` を進める。同一 `streamEpoch` に対する寸法指定の再送（ページリロード後の初期 `RESIZE` 等）は無効（no-op）とし、消去・世代進行・`RESUME_REQUESTED` を行わない。
- **追っかけ（CATCHUP）開始・配送制御（関連: Issue #104）**:
  - プライマリがアイドル視聴状態（最終操作から `IDLE_TO_BUFFER_SECONDS` 既定 `5 秒` 超）から再接続し、サーバー設定の目標バッファ深度 `targetBufferMs`（`[0, 30000] ms`、既定 `10,000 ms`）のもとで同一 `streamEpoch` 上の有効確認済み PTS が存在する場合、直前キーフレーム（最古から 5 秒以内まで許容）から追っかけ配信を開始する（実効ウィンドウ下限 `400 ms`）。
  - **リンク認識フロー制御（名前付き定数による固定値定義・後続チューニング対応）**:
    - プライマリの再生進捗（有効サンプル窓 `250 ms〜5,000 ms`、進捗レート `[0, 20]`）から実効排水レート（EWMA `0.7 * prev + 0.3 * rate`）を推定する。
    - 排水レート `< 0.85x`（定数 `DRAIN_RATE_CONGESTION_THRESHOLD`）または連続ソケット詰まり `>= 3` 回の輻輳リンク時のみ、実効ウィンドウを `min(targetBufferMs, max(2500 ms, round(targetBufferMs * rate)))` へ縮小し、ソケットガードを `128 KiB → 32〜64 KiB`、バースト間隔を `2 ms → 10 ms` へ緩和して自己輻輳（bufferbloat）を防ぐ。健全リンクでは `128 KiB / 2 ms` を維持する。
    - 合計最大 40 秒（サーバー側保持最大 10 秒＋ローカル保持最大 30 秒）の一時断復旧は無欠落で保護しつつ、`CatchupPacer` へ `max(2 × 目標バッファ, 30 秒)` を超えるバックログ（異常バースト等）が投入された場合はフェイルセーフとして最古 GOP を間引く（キュー絶対上限 `6,600` フレーム）。
  - **再開アンカー基準のフローゲート**: head 側間引きまたは直前キーフレーム探索により CATCHUP キュー先頭 PTS がプライマリ確認済み PTS より前方へ移動した場合、当該先頭キーフレーム PTS を **再開アンカー（`resumeAnchorPtsUs`）** として保持し、`CATCHUP.resumePtsUs` にも間引き後の先頭 PTS を設定する。フロー制御ゲートの実効基準点は `max(プライマリ確認済み PTS, 再開アンカー)` とし、送出条件は `max(entry PTS − 基準点, クライアント滞留) ≤ 実効ウィンドウ` のままとする。一時切断からの再参加時は切断前の古いクライアント滞留スナップショットを破棄して `0` から評価する。確認済み PTS が再開アンカーに追いついた後は自動的に確認済み PTS 基準へ合流する。CATCHUP 継続中の新規投入で追加の head 間引きが起きた場合は再開アンカーを新先頭 PTS へ前進させ、排水レート推定の進捗サンプルをリセットする。クライアントフィードバック未着（滞留未知）の間も entry PTS 上限（基準点からの先行が実効ウィンドウ以内）を適用し、初回バーストを実効ウィンドウ内に抑える。
  - **1.0x 時間保存則と CATCHUP 完了意味（docs/plans/004-catchup-equilibrium.md）**: サーバー生成 1.0x・クライアント再生 1.0x のもとでは、リングバックログ `B`（確認済み PTS から最新生成 PTS までの未消費 PTS 深度）は自然には変化せず、追っかけキュー（`CatchupPacer`）も自然には空にならない。
    - `B > targetBufferMs`: CATCHUP は無欠落のタイムシフト再生として継続する。送出ゲート窓 = 実効ウィンドウ（上記再開アンカー基準）であり、クライアントの圧縮蓄積破棄窓は仕様 04 §2.1 の式により実効ウィンドウより厳密に大きく設定されるため、窓衝突による GOP 破棄は発生せず、実効 FPS は targetFps を維持する。ライブ端への復帰は明示経路（ユーザー操作、配信リセット要求、`BUFFER_HOLD` 生成再開時の世代進行）でのみ起こる。
    - `B ≤ targetBufferMs`: `CATCHUP` を維持する。`CatchupPacer` は初期バックログ送出完了後も武装状態を保ち、新規生成フレームを同一フローゲート（実効ウィンドウ = 目標バッファ深度基準・ソケットガード・バースト間隔）経由で 1.0x 継続供給する（`CATCHUP_DRAINED`・`FLUSH_CATCHUP_QUEUE`・live-jump は発生しない）。クライアントは保持バッファから再生位置を飛ばさず連続再生する。`CATCHUP` の離脱は明示経路（`USER_INTERACTION` / `STREAM_RESET` / `BUFFER_HOLD` 生成再開時の世代進行 / バックログなしの `SESSION_ACTIVATED`）のみ。
    - head 間引き（`max(2 × 目標バッファ, 30 秒)` 超過時の最古 GOP 間引き）はバックログがその上限へ成長した場合のみに発火し、保存則平衡下では発火しない。
  - **自動遷移**: 自動 `LIVE` 遷移は `targetBufferMs === 0` 時の `CATCHUP_DRAINED` 経路（追っかけ送出完了後に live-jump flush でライブエッジへ合流する低遅延設定の意味論。AC-24）のみ。`targetBufferMs > 0` では自動遷移は発生しない。ユーザー操作・配信リセット要求・画面遷移・リサイズ時は即座にキュー破棄し新 `streamEpoch` で `LIVE` へ戻る。
  - **LIVE 輻輳からのタイムシフト移行（`SOCKET_CONGESTED`）**: `targetBufferMs > 0` のプライマリが `LIVE`（非 `INTERACTIVE`）配信中にソケット送信残量が高水位を超過すると、サーバーは `streamEpoch` を進めずに `SOCKET_CONGESTED`（ペイロード: `targetBufferMs` およびプライマリ確認済み PTS `resumePtsUs`）を投入して `CATCHUP` へ遷移する。`targetBufferMs === 0` または `resumePtsUs` 未知の場合は従来どおりヒステリシスの GOP スキップを維持する（AC-26）。遷移は effects を `[BROADCAST_STATE, START_CATCHUP_PACER]` の順序で宣言し先頭から順次実行する: 先に `BROADCAST_STATE` が `STREAM_STATE CATCHUP` をブロードキャストし（クライアントは同一 `streamEpoch` のまま `CATCHUP` へ遷移し `RESET_PLAYBACK_PIPELINE` でデコーダを未構成状態へ初期化する）、続いて `START_CATCHUP_PACER` 実行シェルが ① 当該プライマリへの映像・音声 `CONFIG` パケット再送（`sendCurrentConfigsToPrimary` 相当。これを行わないとクライアントは再配送フレームをデコードできない）→ ② `resumePtsUs` のキーフレームから再シーディングした `CatchupPacer` による送出開始（CONFIG 到達前のメディアフレームはクライアント intake 境界で安全破棄される）→ ③ 当該プライマリソケットの `SocketLiveHysteresis`（`droppingGop`）リセット（後続の `LIVE` 復帰に古いドロップ状態を残留させない）を実行する。リングバッファへの push はヒステリシス判定より無条件で先行するため（既存構造）、移行区間はリングから無欠落で再配送され、再生位置はジャンプしない（アンカー = 移行直前の音声再生位置）。
- **エンドツーエンド実滞留に基づくタイムシフト移行（`STREAM_LAG_DETECTED`）**: 通信経路が Cloudflare Tunnel・リバースプロキシ・直接 TCP のいずれであっても、実滞留はトンネル／OS カーネルバッファに蓄積するためソケット送信残量（`ws.bufferedAmount`）へ反映されないことがある。そこでプライマリからの `PLAYBACK_FEEDBACK`（`250 ms` ごと）に基づくエンドツーエンド実滞留検知による移行経路をソケット高水位経路と並設する。
  - **検知信号（単一 SSOT）**: `unconsumedLagMs = max(0, (latestGeneratedPtsUs − primaryConfirmedPtsUs) / 1,000)`。`latestGeneratedPtsUs` はリングバッファ最新メディア PTS、`primaryConfirmedPtsUs` はプライマリ確認済み PTS（§2.4 の未消費占有率と同じ基準点）。クライアント側滞留は `clientBufferedMs <= unconsumedLagMs` が常時成立するため、この単一信号がトンネル滞留とローカル蓄積の双方を包含する。
  - **移行閾値（SSOT `calculateLiveLagMigrationThresholdMs`）**: `min(2,000 ms, max(800 ms, round(targetBufferMs × 0.8)))`。`targetBufferMs <= 0` では無効（`null`）。`BUFFER_HOLD` のサーバー側発動上限（`10 秒`）未満を構造保証し、「滞留蓄積 → 移行 → 排水」の順序を維持する（hold は最終安全網として温存）。値は暫定（§6 参照）。
  - **デバウンスと鮮度**: 閾値超が `500 ms` 以上連続した場合のみ移行する（フィードバック 2 周期相当の単発スパイク除外）。確認済み PTS 未受信またはフィードバック鮮度（`primaryFeedbackAgeMs`）が `PROTOCOL_TIMING.primaryFeedbackMaxAgeMs`（`5,000 ms`）超のときは発火しない（安全側リセット。長期無応答は `BUFFER_HOLD` が上位安全網として発動する）。
  - **二経路評価**: `PLAYBACK_FEEDBACK` 受信時とメディア投入時（占有率評価経路）の双方で評価する。双方向滞留（WS 未切断かつ c2s フィードバックも滞留）でも、滞留が閾値＋持続に達した時点で確実に発火する。
  - **移行経路（`SOCKET_CONGESTED` と単一化）**: 閾値持続超過で `STREAM_LAG_DETECTED`（ペイロード: `targetBufferMs` およびプライマリ確認済み PTS `resumePtsUs`）を投入し、`streamEpoch` を進めずに `CATCHUP` へ遷移する。effects は `[BROADCAST_STATE, START_CATCHUP_PACER]` の順序で、移行シェル（`CONFIG` 再送 → 確認済み PTS キーフレームからの `CatchupPacer` 再シーディング → ヒステリシス リセット）は AC-25 と同一であり、再生位置はジャンプしない（アンカー = 移行直前の音声再生位置）。`resumePtsUs` 未知の場合は no-op 自己遷移（`ENTER_LIVE_HYSTERESIS` は発火しない — ソケット水位固有の意味論ではないため）。
  - **低遅延 3 条件**: `INTERACTIVE` プライマリ・`SECONDARY_STREAMING`・`targetBufferMs === 0` では `STREAM_LAG_DETECTED` を投入せず（サーバー側 dispatch ゲート）、遷移関数でも同イベントは全状態で no-op 自己遷移を宣言する（AC-28）。
- **一時切断再接続の追っかけ（resume catchup）**: [02-session-multidisplay](./02-session-multidisplay.md) §2.2 の一時切断中のセッション継続引き継ぎ（PIN 再認証・TOKEN 自動再接続の双方）でプライマリが再参加し、その `streamEpoch` 上の有効なプライマリ確認済み PTS から最新生成 PTS までの区間がリング保持（60 秒・48 MiB）内に残る場合、上記アイドル条件に関わらず `SESSION_ACTIVATED` に先立ち `resumeCatchup(primaryConfirmedPtsUs)` を発火する。`BUFFER_HOLD` 中（生成凍結中）でも発火し、既生成バッファの CATCHUP 排水は抑止されない（本節の生成停止と送出継続の分離に従う）。確認済み PTS が無効な場合（明示的切断後、スリープ復帰後、別世代、リング保持からの退避済み）は従来通りライブエッジ同期のみとする。
- **統合された生成一時停止（Buffer-Hold）連携**:
  - 主目的を「クライアント未接続時および滞留時のサーバー側バッファリングを最大 **10 秒** に制限し、リングバッファ溢れ・送出漏れを防ぐ」こととし、ローカル目標バッファ設定 `targetBufferMs`（`0〜30 秒`）に関わらずサーバー側の保持上限を固定 **10 秒**（`BUFFER_HOLD_CONSTANTS.maxServerBufferSeconds = 10`）とする（例: ローカル最大 30 秒保持中はサーバー側最大 10 秒までバッファでき、合計最大 40 秒となる。リングバッファ本体は `60 秒 / 48 MiB` を維持し、40 秒全区間を退避させず収容する）。
  - **唯一の基準点（カーソル）**: `SessionRegistry` が保持する **プライマリ（不在時は `ACTING_PRIMARY`）の確認済み PTS（音声実再生地点）** と、同一 `streamEpoch` 上のクライアント報告ローカル保持量 `clientBufferedMs = max(videoBufferedMs, audioBufferedMs)` を用いる。セカンダリの再生位置・遅延は計算に一切含めない。
  - **算出式（サーバー側残量 `10 秒` 上限・容量安全網 `48 MiB × 85%` に対する正規化比率）**:
    - 全体未消費時間 `totalUnconsumedMs = max(0, (最新生成 PTS - プライマリ確認済み PTS) / 1,000)`
    - サーバー側残量 `serverRemainingMs = max(0, totalUnconsumedMs - clientBufferedMs)`
    - サーバー時間占有率 = `serverRemainingMs / 10,000 ms`（リング保持時間が 10 秒未満の構成では `min(ringBufferMaxSeconds, 10)` 秒）
    - 容量安全網占有率 = `リングバッファ内の「プライマリ確認済み PTS より新しいフレーム」の合計バイト数 / (48 MiB × 0.85)`
    - 正規化占有率 = `max(サーバー時間占有率, 容量安全網占有率)`
  - **境界ケースの扱い（固定ルール）**:
    - **初回未受信時**: 起動直後や `streamEpoch` 更新直後で現世代の確認済み PTS を未受信（`null`）の間は、正規化占有率を **`0`** とみなす。
    - **世代整合（`streamEpoch`）**: 現在の `streamEpoch` と一致しない古い確認済み PTS は無視し、`streamEpoch` 更新時は基準点およびクライアント保持スナップショットを即座に未受信（`null`）へリセットして旧世代 PTS との引き算を防ぐ。
    - **プライマリ切断中**: 切断直前の最終確認済み PTS と直前の `clientBufferedMs` をそのまま維持する。これにより、ローカル 30 秒保持中の切断であっても即座に HOLD せず、切断時点からサーバーが新規生成した未送出分 `S` が 10 秒に達した時点で `BUFFER_HOLD` へ移行する。
    - **LIVE 輻輳スキップ時**: 映像 GOP スキップが発生しても、音声再生が進み確認済み PTS が更新される限り占有率は増加しない。
  - **発動条件**: 正規化占有率が **`>= 1.0`**（サーバー側残量 `>= 10 秒` または未消費バイト数 `>= 48 MiB × 85%`）に達したら、`BUFFER_HOLD` 状態へ遷移してブラウザ（`SIGSTOP`）とエンコーダを停止し、サーバー生成を `0.0x` へ落とす。
  - **生成停止と送出継続の分離**: `BUFFER_HOLD` はサーバー側の **生成停止** のみを意味し、再接続したクライアントへの既生成バッファ送出（`CATCHUP` 排水）は抑止しない（送出抑止セレクタ `shouldSuppressMediaSend` は `STANDBY` のみ `true`、生成停止セレクタ `shouldPauseGeneration` は `STANDBY` と `BUFFER_HOLD` で `true`）。
  - **再開条件（映像飛び防止の完全再生待ち）**: `HOLD_DRAINED` は `streamEpoch` 進行とクライアント側デコーダ・キュー破棄（`ADVANCE_EPOCH_AND_RESET`）を伴うため、サーバー残量 `S` が尽きただけでは解除しない。以下の 3 条件をすべて満たし、ローカル保持 `L` も含めて再生し切った時点で `ACTIVE`（生成再開）へ自動復帰し、新 `streamEpoch` でライブ配信を再開する。
    1. サーバー側追っかけ送出キューが空である（`catchupPacer.isDrained()`）。
    2. 全体未消費残量 `totalUnconsumedMs <= 250 ms`（`BUFFER_HOLD_CONSTANTS.resumeRemainingMs`、`PLAYBACK_FEEDBACK` 1 周期相当）。
    3. クライアント報告のローカル保持量 `clientBufferedMs <= 250 ms`（フィードバック未着時は条件 1・2 で判定）。
  - **例外的な即復帰**: `USER_INTERACTION`、`STREAM_RESET`、または別プライマリによるセッション奪取（`4009` / ライブ端転落）時は未消費バッファを破棄して即 `ACTIVE` へ復帰する。
  - Hold 期限タイマー・自動スリープ排他・`autoSleepMinutes = 0` 時の期限再武装・手動停止変換はすべて [10-power-lifecycle.md](10-power-lifecycle.md) で一元管理する。

### 2.5 ライブ同期・配信リセット（`POST` への完全一本化）
- **単一リセット API（REST `POST` 統一）**:
  - 従来の複数の LIVE ジャンプ・エンコーダ再起動経路（WS コマンド群＋スキップ付き REST API）を廃止し、**単一の `POST` エンドポイント（`POST /api/stream/reset`、プライマリ認証必須）** へ統一する。
  - 「健全 LIVE 時の全体再起動スキップ」仕様は **完全に削除** する。`POST /api/stream/reset` が呼ばれた場合、サーバーは状態にかかわらず **常に映像・音声双方のエンコーダおよびクライアント側の映像・音声デコーダを完全にリセット** し、リングバッファ・送信キューを破棄して新しい `streamEpoch` を発行した上でクリーンなライブ配信を開始する。

### 2.6 RTT 鮮度管理 & 統一バッファ計測
- **PING / PONG**: クライアントは `1,000 ms` ごとに `PING` を送信し、サーバーが `PONG`（最新メディア PTS、モード、バッファ残量、プライマリ基準 PTS 等）を返す。
  - サーバー残量算出はクライアントの映像・音声双方の滞留を考慮した `max(0, serverLagMs - max(clientVideoBufferedMs, clientAudioBufferedMs))`（`serverLagMs` は最新メディア PTS 基準）を用いる。
- **RTT 鮮度**: クライアントの瞬間 RTT（EWMA `0.7 * prev + 0.3 * raw`、最小値履歴窓 8）は LIVE かつ**映像キュー滞留ゼロ**時のサンプルのみで更新し（音声スケジュールのクッション滞留はサンプリングを阻害しない。音声滞留は Hold・輻輳判定側で扱う）、有効計測から **5 秒超過** した場合は鮮度切れとして破棄（`0` / `接続中`）する。
- **統一フィードバック**: クライアントは `250 ms` ごと（またはフレーム進行・滞留変化 `>= 250 ms` 時）に映像・音声双方の滞留量を報告し、サーバーは `max(PTS 差分, 映像滞留, 音声滞留)` を用いてフロー制御する。

### 2.7 選択式トランスポート（WebSocket 既定・WebRTC DataChannel オプトイン / Plan 010）
- **トランスポートモード（`TRANSPORT_MODE`）**: 既定は `ws`（外部サービス依存ゼロの完全セルフホスト）。オプトイン構成として `webrtc` / `both` を定義し、コアドメイン（`server/src/domains/*`・`client/src/media`・`client/src/ui`）には WebRTC 固有分岐を持ち込まず、`SessionTransportPort` / `WsTransportPort` アダプタ境界のみで差し替える（[docs/domain/transport.md](../domain/transport.md)）。
- **DataChannel 16 KiB チャンクフレーミング（`shared/src/transport/dc-framing.ts`）**:
  - 既存の多重化バイナリフレームを **8 バイトヘッダ**（`magic: u8 = 0xDC`, `flags: u8` [`0x01=DATA`, `0x02=CLOSE`], `messageId: u16BE`, `chunkIndex: u16BE`, `totalChunks: u16BE`）＋最大 **16 KiB（`16,384` bytes）** のペイロードチャンクへ分割・再構成する。
  - 受信再構成（`DataChannelReassembler`）は不正マジック・未知フラグ・`totalChunks === 0`・`chunkIndex >= totalChunks`・同一 `messageId` での `totalChunks` 不一致・合計サイズ **`8 MiB`** 超過をすべて安全に拒否（`{ kind: "invalid" }`）し、未完了メッセージ同時滞留上限を **`8` 件**（超過時は最古エントリを破棄）として DoS を防ぐ。
- **クローズコード封筒**:
  - DataChannel の標準 `close()` は WebSocket アプリ層クローズコードを保持できないため、切断前に `flags = 0x02` の専用フレーム（`[code: u16BE, reasonUtf8...]`）を送信し、`1000` / `1008` / `4009` / `4401` 等の切断セマンティクスを無欠落で伝搬する。
- **シグナリング状態機械（`shared/src/transport/webrtc-signaling-fsm.ts`）**:
  - 接続確立・再接続・終端閉鎖の状態を排他的判別ユニオン `SignalingState`（`IDLE | OFFERING | ANSWERING | CONNECTED | RECONNECTING | CLOSED`）で保持し、すべての遷移を `assertNever` 網羅性チェック付きの単一純粋遷移関数 `transitionSignalingState(state, event)` に集約する。`CLOSED` は吸収終端状態とし、いかなる後続イベントでも状態・副作用を発生させない。
- **同一オリジン シグナリング API（`POST /api/webrtc/signal` / Phase 2）**:
  - `TRANSPORT_MODE=webrtc | both` のときのみ Fastify へ登録し、`ws`（既定）時は未登録（HTTP `404`）とする。
  - **Vanilla ICE（1 往復完結）**: クライアントは `ordered: true`・ラベル `"tesroid"` の DataChannel を作成し、ICE gathering 完了（上限 `3,000 ms` タイムアウト）後の Offer SDP を `{ type: "offer", sdp: string }` として `credentials: "same-origin"` 付きで送信する。サーバーは `WebRtcPeerPort`（Pure TypeScript `werift` を単一アダプタへ隔離）で受理し、ICE gathering 完了後の Answer SDP を `{ type: "answer", sdp: string }`（`Cache-Control: no-store`）で返却する。
  - **セキュリティ同等性**: `AuthRateLimiter`（`surface: "webrtc_signal"`、60 秒 20 回上限・`429`）と `deviceGate`（未承認 `401`・Answer SDP 非返却）を `preHandler` へ必須適用し、リクエスト Cookie から `deviceId`・`trustToken` を抽出して `WebRtcDataChannelAdapter` へ引き継ぐ（[01-auth-security.md](01-auth-security.md) AC-33 / AC-34）。
  - **DoS・リソースリーク防御**: Offer SDP は最大 **`64 KiB`（`65,536` bytes）** かつ必須形式に限定（超過・不正は HTTP `400`）、同時アクティブ PeerConnection 上限は **`8`**（超過は HTTP `503`）、Offer 受理から **`15,000 ms`** 以内に DataChannel が開通しない場合は自動クローズし、サーバー終了時（`onClose` / `dispose`）に残存 PeerConnection をすべて解放する。
- **クライアント ICE 設定配布 API（`GET /api/webrtc/ice-config`）**:
  - `TRANSPORT_MODE=webrtc | both` のときのみ Fastify へ登録し、`ws`（既定）時は未登録（HTTP `404`）とする。応答は `Cache-Control: no-store`・`{ iceServers: readonly WebRtcIceServerConfig[] }`（未設定時は `[]`）。
  - `POST /api/webrtc/signal` と同じ `AuthRateLimiter`（`surface: "webrtc_signal"`）および `deviceGate`（未承認 `401`・非露出）を `preHandler` へ必須適用する（認証前公開の `GET /api/status` へは引き続き一切露出しない）。
  - **TURN 資格情報の fail-safe 保護**: `username` または `credential` を含むエントリは `deviceGate` 有効かつ承認済み端末（有効な端末 Cookie 検証済み）のときのみ返却し、`deviceGate` 無効時は資格情報を持たないエントリ（公開 STUN 等）のみを返却する。
  - **時限 TURN クレデンシャル自動発行（BYO 汎用 API）**: `TRANSPORT_MODE=webrtc | both` かつ `WEBRTC_TURN_API_URL`（`https://`）・`WEBRTC_TURN_API_TOKEN` の双方が有効な場合、承認済み端末の `GET /api/webrtc/ice-config` および `POST /api/webrtc/signal` 処理時のみオンデマンドで `POST`（`Authorization: Bearer`、ボディ `{ ttl }`、タイムアウト `5,000 ms`）を呼び出し、単一オブジェクトまたは配列形式の `iceServers` を静的設定へ結合して返却・適用する。常駐タイマーは持たず TTL の半分（上限は満了 `60 秒` 前、下限 `10 秒`）までメモリキャッシュと single-flight 抑止を行い、`deviceGate` 無効時・未承認時および API 障害時は外部呼び出し抑止または静的設定のみへ安全フォールバックする。
  - クライアントは `iceServers` 明示未指定時、`RTCPeerConnection` 生成前に `GET /api/webrtc/ice-config`（`credentials: "same-origin"`）を 1 回取得して `RTCConfiguration.iceServers` へ適用する（取得失敗・不正応答時は空配列へ安全フォールバックする）。また `iceTransportPolicy` は既定 `"all"` とし、URL クエリ `?ice=relay` 指定時のみ `"relay"`（P2P 禁止・TURN 検証用、`localStorage` 不使用）へ切り替える。
- **リレー経由の管理招待 QR 公開オリジン整合**:
  - `POST /api/auth/admin-invite` が内部リレーマーカーで検証された BYO 外部リレー経由リクエストである場合、リレーが除去する `Host` / `X-Forwarded-Host` へ依存せず `WEBRTC_SIGNALING_URL` のホストから導出した公開オリジン（`wss:` → `https:` / `ws:` → `http:`）を用いて `inviteUrl` および QR コードを生成する。
- **クライアント接続切替（`GET /api/status` + リレー判定・クエリ選択）**:
  - `GET /api/status` は稼働中の `transportMode`（`"ws" | "webrtc" | "both"`）および `requestViaRelay` を返却する（認証情報を含む `WEBRTC_ICE_SERVERS` は認証前公開の `/api/status` へ露出しない）。
  - クライアントは `WsTransportPort` の切替ラッパーで接続方式を選択し（`localStorage` 不使用）、`ws` 時は常に WebSocket、`webrtc` 時は常に WebRTC、`both` 時は外部リレー経由（`requestViaRelay === true`）または URL クエリ `?transport=webrtc` 指定時に WebRTC を選択し、それ以外の直接アクセスでは WebSocket を選択する。クライアント側 `RTCPeerConnection` の `iceTransportPolicy` は既定 `"all"`（P2P 優先・必要時 TURN フォールバック）とする。
- **外向き外部リレー RPC 転送（BYO シグナリング・ポート開放不要 / Phase 3）**:
  - `TRANSPORT_MODE=webrtc | both` かつ `WEBRTC_SIGNALING_URL` と `WEBRTC_RELAY_TOKEN` の双方が有効設定されている場合のみ、自宅サーバーはリレーエンドポイントへ **外向き WebSocket**（認証ヘッダー `Authorization: Bearer <WEBRTC_RELAY_TOKEN>`、URL クエリには付与しない）を接続する。どちらか一方でも欠落している場合は fail-closed（接続を開始しない）。
  - リレーから受信した軽量 HTTP RPC 封筒（`shared/src/transport/relay-rpc.ts`：`{ type: "http_request", id, method, url, headers, bodyBase64?, clientIp? }`）を Fastify の **`app.inject()`** へそのまま注入し、応答封筒（`{ type: "http_response", id, statusCode, headers, bodyBase64 }`）を外向き WebSocket 経由で返却する。認証・設定・ペアリング・`deviceGate`・`POST /api/webrtc/signal` のロジックを一切二重実装しない。
  - **安全上限とヘッダー整合**: リクエストボディ上限は **`256 KiB`（`262,144` bytes）**（超過時は `app.inject()` を呼ばず HTTP **`413`** 応答封筒を即時返却）、同時実行 RPC 上限は **`16`**（超過時は HTTP **`503`**）、1 リクエストタイムアウトは **`15,000 ms`**（超過時は HTTP **`504`**）とする。`Set-Cookie` を含む複数値ヘッダー配列を無欠落で透過し、承認済み端末へ Answer SDP を返却した後の映像・音声メディアは P2P WebRTC DataChannel のみを通り、外部リレーを経由しない。
  - **再接続状態機械と終了時解放**: 外向きリレー接続のライフサイクルは単一純粋遷移関数 `transitionRelayConnectionState(state, event)`（排他的状態 `IDLE | CONNECTING | CONNECTED | BACKOFF | CLOSED`、`assertNever` 網羅）に集約し、指数バックオフ（初期 `1,000 ms`・最大 `30,000 ms`）で自動再接続する。サーバー終了時（Fastify `onClose` / `dispose`）は `CLOSED` へ遷移し、保留中タイマーと外向き WebSocket を確実に解放する。

---

## 3. 非機能要件・制約条件

- **単一接続原則**: 動画・音声・操作・テレメトリを単一の接続（WSS または WebRTC DataChannel）上で多重化すること。
- **無欠落耐性**: 60fps 映像 + 50pps 音声環境での一時通信断（サーバー側保持最大 10 秒・ローカル保持最大 30 秒と合わせ合計最大 40 秒、最大 6,600 フレーム / 48 MiB）からの復帰時に GOP 途中破棄を起こさず、10 秒超の未送出滞留時は `BUFFER_HOLD` で生成停止して待機すること。
- **ビット完全対称性**: メディアパケットヘッダ（Channel・Flags・`streamEpoch`・PTS）のバイナリレイアウトをクライアント・サーバー間で完全一致させること。
- **ホットパス低負荷・ゼロコピー規律**: `decodeMediaFrame` は受信バッファから `subarray` によるゼロコピービューを返し、毎フレームの不要なペイロード複製を行わないこと。またサーバー側の `MediaRingBuffer`（最新/最古 PTS 取得・未消費バイト集計・先頭退避）および `CatchupPacer`（先頭送出デキュー）は、毎パケット O(N) の全件走査や `shift()` / `splice(0, n)` による O(N) 配列シフトを避け、先頭インデックス管理と増分キャッシュで低負荷かつ簡潔に実装すること。

---

## 4. 判明しているエッジケースとエラー時の振る舞い

1. **旧 `streamEpoch` パケットの遅延到着**: ネットワーク経路やクライアントキューに残留していた古い世代の映像・音声パケットが到着しても、`streamEpoch` 不一致により即座に破棄し A/V ズレやデコーダ汚染を起こさない。
2. **不正・切り詰めバイナリメッセージの受信**: 最小長未満または不正 JSON の制御コマンドは無視して例外で接続やサーバーを落とさない。
3. **目標バッファ `0 ms` 設定時**: CATCHUP ウィンドウに下限 `400 ms` を保証して送出停止を回避する（Buffer-Hold は固定のサーバー残量上限 `10 秒` / 容量安全網 `48 MiB × 85%`・完全再生解除 `<= 250 ms` で動作する）。
4. **テレメトリペイロード肥大**: クライアントから `512 KiB` を超えるテレメトリフレームを受信した場合は即座に破棄する。
5. **静止画連続時の未消費滞留誤判定防止**: 画面変化がなく映像フレームが生成されない間も壁時計ベースで未消費滞留を膨張させず、リングバッファ上の最新メディア PTS を基準に滞留量を算出する。
6. **再認証後の同寸法 `RESIZE` 再送**: ページリロードや PIN 再認証後、クライアントは同一寸法の `RESIZE` を再送することがある（初期化シーケンス由来）。これは無効（no-op）とし、`streamEpoch` を進めず、リングバッファ・CATCHUP 配信を中断しない。寸法が実際に異なる場合のみ §2.4 の全消去・世代進行を行う。

---

## 5. 受け入れ条件（テスト観点）

- **AC-01 (プロトコル対称性 & `streamEpoch` 排他)**:
  - **Given** `streamEpoch` を含む映像・音声・制御・タッチ・リサイズ各パケット
  - **When** エンコード/デコード往復、および `streamEpoch` 更新後に旧世代パケットを投入する
  - **Then** バイナリレイアウトはビット完全一致し、旧世代の映像・音声パケットはデコードおよび再生へ一切投入されず即時破棄される。
- **AC-02 (ビットレート連動 LIVE ヒステリシス & セカンダリ分離)**:
  - **Given** 設定ビットレートに基づく高水位・低水位で運用中のプライマリおよびセカンダリ接続
  - **When** プライマリに単発 IDR バーストが起きる／セカンダリのみ高水位を超過する／プライマリが高水位超過後に低水位+キーフレームで回復する
  - **Then** 単発 IDR ではドロップせず、セカンダリ輻輳はプライマリへ影響せず、`targetBufferMs === 0` のプライマリ輻輳は CATCHUP 遷移せず低水位+キーフレームで即時復帰する。
- **AC-03 (通信断からの無欠落復旧と 10 秒上限 HOLD)**:
  - **Given** 60 秒/48 MiB リングバッファと CatchupPacer を備えた配信パイプライン
  - **When** サーバー側保持上限（10 秒）以内の通信断から復帰する、またはローカル 30 秒保持中に 10 秒分の新規生成が溜まる
  - **Then** 上限内の通信断は無欠落で GOP 欠落を残さず復旧し、サーバー側残量 10 秒到達時点で `BUFFER_HOLD` へ移行して生成停止する。
- **AC-04 (`POST /api/stream/reset` による完全リセット一本化)**:
  - **Given** 正常配信中・CATCHUP 中・Hold 中のいずれかの配信状態
  - **When** プライマリから `POST /api/stream/reset` を呼び出す
  - **Then** スキップ判定は行われず常に映像・音声双方のエンコーダおよびデコーダがリセットされ、新 `streamEpoch` でクリーンな LIVE 配信が再開する。
- **AC-05 (RTT 鮮度 & 映像/音声滞留反映)**:
  - **Given** 接続中のクライアント
  - **When** 5 秒間有効 PONG が途絶える／音声滞留が映像滞留を上回る
  - **Then** RTT は 5 秒超過で鮮度切れ破棄（`接続中`）となり、PONG 残量およびフロー制御に音声滞留を含めた実効値が反映される。
- **AC-06 (ストリーミング状態カプセル化 & 単一遷移関数不変条件)**:
  - **Given** `STANDBY` / `INTERACTIVE` / `LIVE` / `CATCHUP` / `BUFFER_HOLD` を表現する単一純粋遷移関数と純粋セレクタ（`shouldSuppressMediaSend`, `shouldPauseGeneration`）
  - **When** 各ストリーミング状態下でメディア・操作・シグナリングの任意の組合せのイベントを投入する
  - **Then** すべての状態遷移は単一遷移関数のみで決定論的に解決され、独立 boolean フラグ群による状態表現・判定漏れが存在しない。
- **AC-07 (WS URL の同一 origin 導出)**:
  - **Given** クライアントページが `http` または `https` の origin で読み込まれている
  - **When** クライアントが WS 接続を確立する（認証・再接続を問わず）
  - **Then** 接続先はその origin から導出した `ws://<同一ホスト>/ws`（`https` の場合は `wss:`）であり、別 origin（フォールバックの `127.0.0.1` 等）へは接続しない。
- **AC-08 (低排水リンク認識パラメータ切替)**:
  - **Given** リングバッファ配信パイプラインの CatchupPacer
  - **When** 排水レートが `< 0.85x` に落ちる／詰まりが 3 回以上起きる
  - **Then** 窓縮小・ガード 32〜64KiB 化・10ms 緩和が発動する。
- **AC-09 (確認済み PTS 基準の占有率と `streamEpoch` 基準点リセット)**:
  - **Given** `SessionRegistry` のプライマリ確認済み PTS 基準点
  - **When** 確認済み PTS 未受信のまま生成が続く／`streamEpoch` が更新される
  - **Then** 未受信時の未消費占有率は `0` で、LIVE GOP スキップ中も音声再生の進行により占有率は増加せず、`streamEpoch` 更新時は基準点が即時 `null` リセットされ新世代 PTS=0 のフィードバックを正常受理する。
- **AC-10 (`BUFFER_HOLD` 発動と完全再生待ちによる生成自動再開)**:
  - **Given** 切断中または滞留中の生成が続く配信パイプライン（ローカル保持 `L` は任意、最大 30 秒）
  - **When** サーバー側残量 `S` が `>= 10 秒`（または未消費バイト数が `>= 48 MiB × 85%`）に達する
  - **Then** 生成のみ `0.0x` 停止して既生成バッファの CATCHUP 送出は継続し、送出キューが空かつローカル保持 `L` を含む全体残量が `<= 250 ms` まで再生し切るか、操作・リセット・4009 奪取が発生すると生成が自動再開する。
- **AC-11 (`INTERACTIVE` 輻輳時の `CATCHUP` 非遷移)**:
  - **Given** `INTERACTIVE` 配信中のプライマリ
  - **When** ソケット輻輳（高水位超過）が起きる
  - **Then** `CATCHUP` へ遷移せず、低水位+キーフレームで即時復帰する。
- **AC-12 (`CATCHUP` 中の操作による即時 `INTERACTIVE` 遷移)**:
  - **Given** `CATCHUP` 配信中のプライマリ
  - **When** ユーザー操作が発生する
  - **Then** `CATCHUP` キューを破棄し新 `streamEpoch` を採番して即 `INTERACTIVE` へ遷移する。
- **AC-13 (`INTERACTIVE` のタイムアウト自動復帰)**:
  - **Given** `INTERACTIVE` 状態
  - **When** 新しい操作なく `4,000 ms` が経過する
  - **Then** `LIVE` へ自動復帰する。
- **AC-14 (`STANDBY` の全抑止)**:
  - **Given** `STANDBY` 状態
  - **When** メディア・生成・操作イベントを投入する
  - **Then** 送出・生成・操作がすべて抑止される。
- **AC-15 (WS URL 導出の `location` アクセッサ耐性)**:
  - **Given** `location` がアクセッサプロパティ（値ディスクリプタの読み出しが `undefined`）であるブラウザ
  - **When** クライアントが WS 接続 URL を導出する
  - **Then** `location` オブジェクトのプロパティ提示方法に依存せず同一 origin 導出が機能する。
- **AC-16 (リングバッファ保持と GOP 単位退避)**:
  - **Given** §2.4 のサーバー側リングバッファ（既定 60 秒 / 48 MiB。`BUFFER_HOLD` 10 秒上限とは独立し、ローカル最大 30 秒＋サーバー最大 10 秒＝合計最大 40 秒を退避させず収容する容量を持つ）
  - **When** 映像・音声フレームおよび CONFIG パケットを送入し、容量上限（60 秒または 48 MiB）を超過させる
  - **Then** CONFIG パケットはフレーム列へ混入させず専用メタデータとして別保持され、上限超過時は最古の完全 GOP とそれに先行する音声が破棄され、進行中の最後の 1 GOP は保持される。
- **AC-17 (一時断再認証からの CATCHUP 発火と世代不変)**:
  - **Given** プライマリがアイドル視聴状態で配信されており、一時的な回線断（コード `1006` 等）で切断し、自動スリープ猶予未超過のままリングバッファに切断区間の映像・音声が保持されている状態
  - **When** 同じ PIN で再認証してプライマリとして再参加する
  - **Then** `streamEpoch` は進まないまま確認済み PTS 付近のキーフレームから CATCHUP 配信が開始し、同寸法 `RESIZE` の再送（初期化由来）でも世代進行・CATCHUP 中断は起きない。クライアント側の深度収束は [04-client-playback-avsync](./04-client-playback-avsync.md) AC-20 と結合して担保する。
- **AC-18 (リング保持超過の一時断復帰は追っかけない)**:
  - **Given** プライマリが一時的な回線断で切断し、自動スリープ猶予は未超過だが、確認済み PTS から最新生成 PTS までの区間がリング保持（60 秒・48 MiB）からの GOP 単位退避（高ビットレートによる 48 MiB 容量超過や確認済み PTS 未受信中の 60 秒超過等）で退避済みの状態
  - **When** 同じ PIN で再認証してプライマリとして再参加する
  - **Then** 継続引き継ぎは成立し `streamEpoch` は進まないが、CATCHUP は発火せず、ライブエッジ同期（`LIVE`）で再生を開始する。自動スリープ猶予を超過した場合は [02-session-multidisplay](./02-session-multidisplay.md) AC-09 の新規切替となる。
- **AC-19 (`CatchupPacer` フェイルセーフ上限超過バックログの head 間引きと再開アンカー基準の CATCHUP 排水)**:
  - **Given** `targetBufferMs = 10,000 ms` で稼働し、異常バースト投入や `BUFFER_HOLD` 閾値拡張構成等により、`CatchupPacer` 開始キューにフェイルセーフ上限 `max(2 × 目標バッファ, 30 秒)` を超えるバックログ（例: 44 秒分。通常運用では §2.4 のサーバー側 10 秒上限 `BUFFER_HOLD` によりこれ未満で停止する）が供給されている状態
  - **When** セッション継続引き継ぎ（PIN 再認証または TOKEN 再接続）でプライマリが再参加する
  - **Then** 最古 GOP が head 側から間引かれた後の先頭キーフレーム PTS を再開アンカーとし、そのアンカーから `実効ウィンドウ` 分の映像・音声送出がフィードバック到着を待たずに開始し、古い確認済み PTS や切断前滞留値による永久停止は起きず、再生進捗に応じて残余キューが継続供給される。
- **AC-20 (`BUFFER_HOLD` 維持中のバックログ実排水と完全再生後の生成自動再開)**:
  - **Given** サーバー残量 `>= 10 秒`（または容量安全網到達）で `BUFFER_HOLD`（生成凍結）に入り、既生成バックログがリングに保持されている状態
  - **When** 同一セッション継続でプライマリが再参加し、サーバーから実際に受信したフレームの再生進捗を `PLAYBACK_FEEDBACK` で逐次報告する
  - **Then** `BUFFER_HOLD` を維持したまま再開アンカーから実効ウィンドウ窓で既生成フレームが実送出され、送出キュー完了かつローカル保持 `L` を含む全体残量が `<= 250 ms` に到達した時点で生成再開・新 `streamEpoch` の `LIVE` へ移行する（残量が `250 ms` 超の間は早期解除による映像飛びを起こさない）。
- **AC-21 (操作直後の瞬断でも resume catchup は発火する)**:
  - **Given** プライマリがユーザー操作直後（最終操作から `IDLE_TO_BUFFER_SECONDS` 未満）に一時回線断で切断し、確認済み PTS から最新生成 PTS までがリング保持内に残っている状態
  - **When** 同じ PIN で再認証してプライマリとして再参加する
  - **Then** アイドル条件に関わらず確認済み PTS 付近のキーフレームから resume catchup が発火し、`streamEpoch` は進まない。
- **AC-22 (1.0x 平衡下の CATCHUP タイムシフト継続と無欠落供給)**:
  - **Given** `targetBufferMs = 10,000 ms` で稼働中、一時切断中の生成継続によりサーバー残量 `S < 10 秒`（例: ローカル 9 秒＋サーバー残量 8 秒でバックログ `B = 17 秒`、`targetBufferMs < B ≤ max(2 × 目標バッファ, 30 秒)`）の同一 `streamEpoch` で resume catchup が発火し、再生が 1.0x で継続している状態
  - **When** 供給（生成・送出）と再生が 1.0x のまま 60 秒以上継続する
  - **Then** CATCHUP が維持され自発的な `LIVE` 遷移は起きず、サーバー側 head 間引きは 0 件のままプライマリへの供給が targetFps 相当のレートで 60 秒以上継続し永久停止しない。クライアント側の無欠落維持は仕様 04 AC-23 で検証する。
- **AC-23 (初期バックログ ≤ targetBufferMs の無欠落継続)**:
  - **Given** `targetBufferMs = 10,000 ms` で稼働し、セッション継続引き継ぎでバックログ `B = 8,000 ms`（`B ≤ targetBufferMs`）のプライマリが再参加した状態
  - **When** `CatchupPacer` の初期バックログ送出が完了し、1.0x の生成が継続する
  - **Then** `CATCHUP` を維持し（`CATCHUP_DRAINED` は不発・`STREAM_STATE LIVE` はブロードキャストされない）、新規生成フレームが同一フローゲート経由で 1.0x に継続供給され、head 間引き 0 件のまま 60 秒以上供給が永続して永久停止しない。
- **AC-24 (`CATCHUP_DRAINED` は `targetBufferMs === 0` でのみ発火する)**:
  - **Given** `targetBufferMs = 0` のプライマリが `CATCHUP` でバックログを排水中の状態
  - **When** `CatchupPacer` の送出が完了する
  - **Then** `CATCHUP_DRAINED` → `LIVE` が発火し、クライアントは live-jump flush でライブエッジへ合流する（ゼロバッファ低遅延設定の従来意味論の保持）。
- **AC-25 (LIVE 輻輳からの CATCHUP タイムシフト移行)**:
  - **Given** `targetBufferMs > 0` の非 `INTERACTIVE` プライマリが `LIVE` 配信中である状態
  - **When** ソケット送信残量が高水位を超過する
  - **Then** サーバーは `streamEpoch` を進めずに `CATCHUP` へ遷移し、確認済み PTS のキーフレームから `CatchupPacer` を再シーディングする。`STREAM_STATE CATCHUP` ブロードキャスト → 映像・音声 `CONFIG` 再送 → 送出開始の順序を保証し、当該ソケットのヒステリシス ドロップ状態（`droppingGop`）をリセットする。クライアントは同一 `streamEpoch` のパイプライン再初期化後、アンカー位置から再生位置をジャンプさせず連続再生する。
- **AC-26 (INTERACTIVE / SECONDARY / targetBufferMs = 0 の低遅延維持)**:
  - **Given** `INTERACTIVE` プライマリ、`SECONDARY_STREAMING` セカンダリ、または `targetBufferMs === 0` プライマリ（いずれも高水位超過の入力に晒す）
  - **When** 各ケースでソケット輻輳が起きる
  - **Then** いずれも `CATCHUP` へ遷移せず、従来どおりのヒステリシス GOP スキップで低遅延を維持する。
- **AC-27 (エンドツーエンド実滞留超過による `LIVE -> CATCHUP` タイムシフト移行)**:
  - **Given** `targetBufferMs > 0` で `LIVE` 配信中のプライマリで、ソケット送信残量が 0 かつ有効な確認済み PTS（鮮度 `<= 5,000 ms`）が存在する状態
  - **When** 未消費遅延（`latestGeneratedPtsUs − primaryConfirmedPtsUs`）が `calculateLiveLagMigrationThresholdMs(targetBufferMs)` を `500 ms` 以上連続超過する（片方向滞留・双方向滞留を問わない）
  - **Then** サーバーは `STREAM_LAG_DETECTED` により `streamEpoch` を進めずに `CATCHUP` へ遷移し、`STREAM_STATE CATCHUP` ブロードキャスト → 映像・音声 `CONFIG` 再送 → 確認済み PTS キーフレームからの `CatchupPacer` 再シーディングを順に実行して無欠落で継続する。再生位置はジャンプしない（アンカー = 移行直前の音声再生位置）。
- **AC-28 (低遅延 3 条件におけるエンドツーエンド実滞留非遷移)**:
  - **Given** `INTERACTIVE` プライマリ、`SECONDARY_STREAMING` セカンダリ、または `targetBufferMs === 0` の `LIVE` プライマリ
  - **When** 未消費遅延が移行閾値相当を `500 ms` 以上連続超過する
  - **Then** いずれも `CATCHUP` へ遷移せず、`ENTER_LIVE_HYSTERESIS` も誤発火せず、従来の低遅延動作を維持する。
- **AC-29 (単発スパイクおよびフィードバック鮮度切れ時の非移行)**:
  - **Given** `targetBufferMs > 0` で `LIVE` 配信中のプライマリ
  - **When** 未消費遅延が閾値を `500 ms` 未満の単発で超過して復帰する／確認済み PTS が未受信または鮮度 `> 5,000 ms` の状態で生成が進む
  - **Then** `STREAM_LAG_DETECTED` は発火せず `LIVE` を維持する（長期未消費時は `BUFFER_HOLD` のサーバー残量 10 秒上限が独立に発動する）。
- **AC-30 (メディアフレームのゼロコピーデコードとリング／ペーサの等価性)**:
  - **Given** WS メディアフレーム（`decodeMediaFrame`）、`MediaRingBuffer`、および `CatchupPacer`
  - **When** メディアフレームをデコードする／大量フレーム投入・GOP 単位退避・未消費バイト集計・追っかけ送出デキューを連続実行する
  - **Then** `decodeMediaFrame` の `payload` は入力バッファと同一の `ArrayBuffer` を共有するゼロコピービュー（`subarray`）であり、`MediaRingBuffer` の `getStats()`・`getUnconsumedBytesAfter()`・`sliceFromKeyframe()` および `CatchupPacer` の送出順序・間引き挙動が既存仕様（AC-16〜AC-29）と完全に一致する。
- **AC-31 (プライマリ権限確立・昇格・再接続時の初期 `RESIZE` 即時送信)**:
  - **Given** 起動時にビューポートへ `ViewportResizeReporter` が接続済みで、未認証中の初回 `ResizeObserver` 発火が権限不在により破棄された状態のクライアント
  - **When** （a）`AUTH_OK` で `PRIMARY` として初回ログインまたは再接続する、（b）`SESSION_ROLE_CHANGED` で `SECONDARY_STREAMING` から `ACTING_PRIMARY` へ昇格する、（c）`SECONDARY_STREAMING` / `SECONDARY_STANDBY` として認証・状態更新される
  - **Then** （a）（b）では後続のウィンドウリサイズを待たずデバウンスなしで現在ビューポート寸法の `RESIZE` フレーム（`0x11`）が即時送信され、（c）では `RESIZE` フレームは一切送信されない。
- **AC-32 (DataChannel 16 KiB チャンク分割・再構成と過大・破損入力の安全拒否)**:
  - **Given** `encodeDataChannelFrames` および `DataChannelReassembler`（上限 `8 MiB`・同時未完了上限 `8` 件）
  - **When** 16 KiB 超のバイナリフレームを分割・再構成（順不同到着含む）する／不正マジック・未知フラグ・範囲外 `chunkIndex`・矛盾 `totalChunks`・`8 MiB` 超過・9 件目の同時未完了メッセージを投入する
  - **Then** 正常フレームはビット完全一致で復元され、破損・矛盾・過大入力は `{ kind: "invalid" }`（またはエンコード時 `RangeError`）として安全に拒否され、同時滞留超過時は最古の未完了エントリが退避される。
- **AC-33 (DataChannel クローズコード封筒による `1000` / `1008` / `4009` / `4401` の厳密伝搬)**:
  - **Given** `encodeTransportCloseFrame`・`decodeTransportCloseFrame` および `DataChannelReassembler`
  - **When** 各クローズコード（`1000` / `1008` / `4009` / `4401`）と UTF-8 理由文字列をエンコードして再構成器へ投入する
  - **Then** `{ kind: "close", code, reason }` としてコードと理由文字列が完全一致で復元される。
- **AC-34 (WebRTC シグナリング状態機械の単一遷移関数と終端 `CLOSED` 吸収)**:
  - **Given** `createInitialSignalingState` および `transitionSignalingState(state, event)`
  - **When** オファー・アンサー・開通・切断・再試行・終了要求イベントを順に投入し、`CLOSED` 状態へ到達後に任意イベントを投入する
  - **Then** 規定の排他的状態と宣言的副作用（`CREATE_OFFER` / `SCHEDULE_RECONNECT` / `NOTIFY_OPEN` 等）が返り、`CLOSED` 到達後は常に `CLOSED` のまま副作用ゼロで吸収される。
- **AC-35 (DataChannel アダプタ経由の既存配信・セッション奪取・輻輳バックプレッシャー等価性)**:
  - **Given** 16 KiB チャンク上限のインメモリ DataChannel ペアで `WebRtcClientTransport` と `WebRtcDataChannelAdapter` を介し、既存の `AppContainer`（`ServerCoordinator` / `SessionService` / `StreamingService`）へ接続した構成
  - **When** プライマリ PIN 認証・256 KiB 映像フレーム往復・別プライマリ奪取（`4009`）・ロックアウト相当クローズ（`1008`）・高 `bufferedAmount` 観測を実行する
  - **Then** コアドメイン無変更のまま全フレームがビット完全一致で往復し、`4009` / `1008` クローズコードがクライアントへ無欠落伝搬し、送信残量が `getBufferedAmount()` に正しく反映される。
- **AC-36 (`POST /api/webrtc/signal` のモード制御と実 PeerConnection による Answer SDP・DataChannel 開通)**:
  - **Given** `TRANSPORT_MODE=ws` および `TRANSPORT_MODE=webrtc` / `both` で起動した HTTP サーバー
  - **When** `POST /api/webrtc/signal` へ有効な `{ type: "offer", sdp }` を送信する
  - **Then** `ws` モードでは HTTP `404` が返り、`webrtc` / `both` モードでは `Cache-Control: no-store` 付き HTTP `200` で `{ type: "answer", sdp }` が返却され、対向 Peer と `ordered: true` の DataChannel が開通して既存多重化フレームを往復できる。
- **AC-37 (WebRTC シグナリングの SDP 検証・同時 Peer 上限・タイムアウトおよび終了時解放)**:
  - **Given** `TRANSPORT_MODE=both` で起動したサーバーと注入 `Clock`（上限: SDP `64 KiB`・同時 Peer `8`・開通タイムアウト `15,000 ms`）
  - **When** 不正形式または `64 KiB` 超の Offer SDP を送信する／9 件目の同時接続を要求する／DataChannel 未開通のまま `15,000 ms` 経過させる／サーバーを終了する
  - **Then** 不正・過大 SDP は HTTP `400`、9 件目は HTTP `503` で拒否され、タイムアウトおよびサーバー終了時に該当 PeerConnection が確実に `close()` されてカウントが解放される。
- **AC-38 (`GET /api/status` と `requestViaRelay` / `?transport=webrtc` に基づくクライアントトランスポート自動切替)**:
  - **Given** `GET /api/status` が `transportMode`（`"ws"` / `"webrtc"` / `"both"`）と `requestViaRelay` を返す環境と、単一の `WsTransportPort` 切替ラッパーを備えたクライアント
  - **When** `transportMode` ごとに通常 URL・`?transport=webrtc` 付き URL・外部リレー経由（`requestViaRelay: true`）でブートストラップ・接続を実行する
  - **Then** `ws` では常に WebSocket、`webrtc` では常に WebRTC、`both` では直接アクセス通常 URL で WebSocket・外部リレー経由（`requestViaRelay: true`）または `?transport=webrtc` 指定時に WebRTC が選択され、`localStorage` への読み書きおよび `media` / `ui` 層の変更を伴わない。
- **AC-39 (外向き外部リレー正常 RPC 転送・Bearer 認証・`Set-Cookie` / Answer SDP 透過)**:
  - **Given** `TRANSPORT_MODE=both` かつ有効な `WEBRTC_SIGNALING_URL`・`WEBRTC_RELAY_TOKEN` でインメモリ模擬リレーへ接続したサーバー
  - **When** 模擬リレー経由で Cookie 発行を伴うエンドポイントおよび `POST /api/webrtc/signal` の RPC 封筒を転送する
  - **Then** 外向き接続は `Authorization: Bearer <token>` ヘッダーで認証され、`app.inject()` 経由で `Set-Cookie` 複数値配列と Answer SDP が無欠落で返却される。
- **AC-40 (外向き外部リレー RPC のボディ上限 `413`・同時実行上限 `503`・タイムアウト `504`)**:
  - **Given** `TRANSPORT_MODE=both` で模擬リレーへ接続したサーバー（上限: ボディ `256 KiB`・同時 RPC `16`・タイムアウト `15,000 ms`、注入 `Clock` 付き）
  - **When** `256 KiB` 超のリクエストボディ送信、17 件目の同時 RPC 投入、または `15,000 ms` 超の未完了リクエストを発生させる
  - **Then** ボディ超過は `app.inject()` を呼ばず HTTP `413`、同時実行超過は HTTP `503`、タイムアウト超過は HTTP `504` の応答封筒がそれぞれ返却される。
- **AC-41 (`transitionRelayConnectionState` の指数バックオフ再接続と終了時 `CLOSED` 解放)**:
  - **Given** 模擬リレーへ接続中のサーバーと単一純粋遷移関数 `transitionRelayConnectionState`（注入 `Clock` 付き）
  - **When** 外向きリレー接続が一時切断してバックオフ待機（初期 `1,000 ms`・最大 `30,000 ms`）を経た後、サーバー終了（`onClose`）を実行する
  - **Then** 切断時は `BACKOFF` を経て指数バックオフ間隔で自動再接続し、終了時は終端 `CLOSED` へ遷移して保留タイマーと外向きソケットがすべて解放され、以降のイベントを副作用ゼロで吸収する。
- **AC-42 (`GET /api/webrtc/ice-config` によるクライアント ICE 設定配布と TURN 資格情報の fail-safe 保護)**:
  - **Given** `WEBRTC_ICE_SERVERS` に公開 STUN と資格情報付き TURN を設定したサーバー、および `iceServers` 未指定のクライアント
  - **When** `TRANSPORT_MODE=ws`・`both`（`deviceGate` OFF / ON 未承認 / ON 承認済み）で `GET /api/webrtc/ice-config` を呼び出し、クライアントで WebRTC チャネルを開通させる
  - **Then** `ws` 時は `404`、`deviceGate` ON 未承認は `401`（`code: "DEVICE_UNAPPROVED"`）で遮断しクライアントは再接続ループを行わず終端クローズ `4401 DEVICE_REVOKED` を通知して `/pair/` へ復帰、`deviceGate` OFF 時は STUN のみを返して TURN 資格情報を除外、`deviceGate` ON 承認済み時は STUN・TURN 双方を `cache-control: no-store` で返し、クライアントは取得値を `RTCPeerConnection` へ適用する（取得失敗時は空配列へフォールバック）。`POST /api/webrtc/signal` が `401 DEVICE_UNAPPROVED` を返した場合も同様に終端クローズ `4401 DEVICE_REVOKED` とする。
- **AC-43 (時限 TURN クレデンシャルのオンデマンド自動発行・キャッシュ・フォールバックおよび `?ice=relay`)**:
  - **Given** `WEBRTC_TURN_API_URL`（`https://`）・`WEBRTC_TURN_API_TOKEN` を設定したサーバー（`Clock`・`fetch` 注入）と、URL クエリ `?ice=relay` 有無のクライアント
  - **When** `deviceGate` OFF / ON 承認済みで `GET /api/webrtc/ice-config` および `POST /api/webrtc/signal` を並列・期限前・期限後・API 障害時に呼び出し、クライアントの `RTCPeerConnection` 設定を確認する
  - **Then** `deviceGate` OFF 時は外部 API を呼ばず、承認済み時は single-flight と TTL キャッシュで 1 回のみ発行（単一オブジェクト/配列形式両対応）し、期限経過後に再発行、API 失敗時は静的設定のみへフォールバックし、クライアントは既定 `"all"`・`?ice=relay` 時のみ `"relay"` を適用する。
- **AC-44 (BYO 外部リレー経由の `POST /api/auth/admin-invite` における `WEBRTC_SIGNALING_URL` 由来公開オリジン生成)**:
  - **Given** `WEBRTC_SIGNALING_URL` で模擬リレーへ接続したサーバー
  - **When** 模擬リレー経由で `POST /api/auth/admin-invite`（偽装 `Host` / `X-Forwarded-Host` ヘッダー付き）を呼び出す
  - **Then** 返却される `inviteUrl` は `http://localhost` や偽装ホストではなく `WEBRTC_SIGNALING_URL` のオリジン（`https://` / `http://`）＋ `/pair/admin/?invite=...` となる。

---

## 6. 要確認事項

未解決の確認事項はありません（すべて方針確定済み）。CATCHUP 完了意味（§2.4 1.0x 保存則）は無欠落タイムシフト単一モデルとして確定済みである（`B > targetBufferMs` は無欠落タイムシフト継続、`B ≤ targetBufferMs` も `CATCHUP` 維持・非破棄継続で、ライブ端復帰は明示操作のみ。`CATCHUP_DRAINED` は `targetBufferMs === 0` 専用。docs/plans/005-lossless-jitter-recovery.md）。

- **エンドツーエンド実滞留検知の暫定定数（§2.4 `STREAM_LAG_DETECTED`）**: 移行閾値 `calculateLiveLagMigrationThresholdMs` の係数（上限 `2,000 ms`・下限 `800 ms`・`targetBufferMs` 比例 `0.8`）と持続デバウンス `500 ms` は暫定値である。確定は docs/plans/006-tunnel-aware-lossless-buffering.md §4 の境界値計算＋決定論的シミュレーション＋実機検証（同 §8・E1〜E4 / D1〜D4 シナリオ）によるキャリブレーションで行う。キャリブレーション完了までは暫定値として扱い、低遅延 3 条件（AC-28）と `BUFFER_HOLD` の順序保証（§2.4）は暫定値にかかわらず不変条件として維持しなければならない。
