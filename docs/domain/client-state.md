# ドメインモデル: クライアント UI 状態集約 (client-state)

## 1. コンテキスト定義とスコープ

- 責任:
  - クライアント UI の単方向データフローの唯一の根状態 `AppState` と、`AppAction` に対する純粋 reducer `reduceAppState` の所有。UI へは `getState` / `subscribe` / `dispatch` + コマンドメソッドという制御面のみを公開する（architecture.md §2.1 `client/state` 行）。
  - セッション認証オーケストレーション: `bootstrap` / `submitSetup` / `loginPrimaryPin` / `loginSecondaryPin` / `submitPinReauth` / `openSettingsWithAuthCheck` / `disconnectExplicit` / `returnToPin` / `reconnectFromSuperseded`、`connectWithAuthPayload` による `encodeAuthFrame` 単一送信（仕様 01 AC-08）、`handleWsClose` による終端 close code（1008 / 4000 / 4009）の画面振り分け。
  - サーバー制御フレーム（`decodeServerControlFrame`）の解釈と `AppRoute`・`SessionRole` のクライアント側ミラー維持。
  - 設定のサーバー権威同期: `saveSettings`（`PUT /api/settings`）→ `applyAuthoritativeSettings` 一元経路。設定のブラウザ側永続化はゼロ（localStorage 禁止、sessionStorage は `token` / `role` のみ）。
  - 電源・配信操作コマンド: `requestStreamReset` / `sleepSystem` / `resumeSystem` / `restartBrowser` と `isPrimaryAuthorityRole` ゲート・連打デバウンス。
  - HUD 表示状態とテレメトリ集計: `HudUiState`、`computeSignalQuality`、`syncPlaybackHudMetrics`（modeBadge は shared の `selectHudModeBadge` のみで導出）、自動減光、オーバーレイ稼働状態バッジのヘルスポーリング。
  - 運用タイマー（fps/bitrate デバウンス、`autoDimTimer`、`overlayHealthTimer`、`pingTickerTimer`、`reloadTimer`）の所有と `clearOperationalTimers` / `dispose` の後片付け。
- スコープ外（明示的に他コンテキストへ委譲するもの）:
  - 映像・音声デコード、AV 同期、`transitionStreamingState` の実行: `client/media`（`playback-controller.ts`）へ委譲。`client/src/state` は `PlaybackControllerPort` 経由の制御面結線のみ。
  - 生 WebSocket 接続・再接続タイマー・送信バッファ水位: `client/transport`（`ws-client.ts` および排他的ライフサイクル状態機械 `ws-client-state.ts` の `WsClientLifecycleState` / `transitionWsClientState`）とサーバー streaming / `shared/src/geometry/watermarks.ts`（`calculateLiveWatermarks`）側。AppStore はソケット輻輳を一切扱わない。
  - タッチ前処理・座標スロップ: `client/input`。DOM 構築・描画: `client/ui`。
  - 設定の保存権威: サーバー `domains/settings`。電源 FSM 権威: サーバー `domains/power`（本コンテキストは `PowerState` をミラーするのみ）。
- 対応ディレクトリ: `client/src/state`（`app-store.ts`、`app-state.ts`（re-export バレル）、`app-state-types.ts`、`app-reducer.ts`、`hud-formatters.ts`、`slice-auth-session.ts`、`slice-stream-control.ts`、`slice-settings-sync.ts`、`slice-power-commands.ts`、`slice-hud-presentation.ts`、`session-storage.ts`、`index.ts`）

## 2. ユビキタス言語

| 業務用語 | コード上の英語名（正典） | 定義 | 禁止別名 |
| :--- | :--- | :--- | :--- |
| 画面ルート | `AppRoute`（`CONNECTING` / `CONNECTION_ERROR` / `SETUP` / `PIN` / `STREAMING` / `LOCKED` / `SUPERSEDED_4000` / `CONFLICT_4009`） | 単一排他的文字列和。複数画面の同時表現は不可 | `screen`, `page`, `view` |
| アプリ状態スナップショット | `AppState` | 単方向データフローの唯一の根不変スナップショット。`reduceAppState` が同一値時に同一参照を返して通知を抑制する | `storeState`, `uiState` |
| アプリ内モーダル | `ActiveModalState`（`none` / `onboarding_guide` / `power_control` / `restart_confirm` / `pin_reauth` / `settings`） | 排他的判別ユニオン。モーダル多重表示・bool 群での表現は不可（完全タッチオンリー、`window.prompt` / `confirm` 不使用） | `isSettingsOpen` 等の bool 群 |
| HUD ドロワー | `HudDrawerState`（`none` / `keyboard` / `favorites` / `youtube_search`） | 相互排他の単一値（仕様 07 AC-02 / AC-15） | `drawerOpen`, `isKeyboardOpen` |
| 配信権威ロール判定 | `isPrimaryAuthorityRole` | `PRIMARY` または `ACTING_PRIMARY` のみ true。reset / 電源操作 / resize 許可の唯一のゲート | `isMain`, `isMaster` |
| 権威設定 | `applyAuthoritativeSettings` / `PublicAppSettings` | サーバー応答成功時のみ `SET_SETTINGS` する単一更新経路。楽観更新禁止（仕様 07 AC-03） | `localSettings`, `draftSettings` |
| タブセッション | `StoredTabSession` / `TabSessionStoragePort`（キー `tesroid.tabSession.v1`） | タブ内再接続用の `token` と `role` のみ保持。不正 role は `load()` で null に落ちる | `sessionStore`, `persistedSession` |
| 信号品質 | `SignalQualityLevel`（`disconnected` / `reconnecting` / `stall` / `degraded` / `good`） | `computeSignalQuality` が wsStatus・pong/video 不在時間・RTT から導出する HUD 表示値 | `connectionQuality` |
| HUD モードバッジ | `HudModeBadge` + `selectHudModeBadge`（shared 正典） | `StreamingState` とバッファ量からのみ導出される排他バッジ。クライアント側でのローカル再計算・文字列合成の独自実装は不可 | `isLive`（badge 由来） |

## 3. ドメインイベントとコマンド

| 名称 | 種別（command / event） | トリガー元 | 主なペイロード | 対象集約 | 既存 FSM への集約可否 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `bootstrap` | command | `client/src/main.ts` 起動 | — | セッション認証 | 不可（`AppRoute` は shared streaming-fsm の対象外。ルート遷移表の要不要は §7） |
| `submitSetup` | command | SETUP 画面 | `SetupRequestInput` | セッション認証 | 不可 |
| `loginPrimaryPin` / `loginSecondaryPin` | command | PIN 画面（タッチテンキー） | `pin`, `preferStandby` | セッション認証 | 不可（ロール権威はサーバー `SessionRegistry`、仕様 02） |
| `submitPinReauth` | command | `pin_reauth` モーダル | `pin` → サーバー再検証トークン | セッション認証 | 不可（仕様 01 AC-04 設定前の再認証） |
| `connectWithAuthPayload`（AUTH フレーム送出） | command | ログイン / `reconnectFromSuperseded` / transport `onOpen` | `AuthPayload`（`kind: TOKEN / PRIMARY_PIN / SECONDARY_PIN`） | セッション認証 | 不可。`authFrameSentOnCurrentConnection` が同一接続試行での単一送信を保証（仕様 01 AC-08、`client/test/auth-frame-single-send.test.ts`） |
| WS `AUTH_REQUIRED` / `AUTH_OK` / `AUTH_FAILED` | event | サーバー制御フレーム | `token`, `role`, `powerState`, `settings`, `streamEpoch` / `remainingAttempts`, `reason` | セッション認証 | 部分的に可: `AUTH_OK` 後は `SESSION_ACTIVATED` / `ENTER_STANDBY(REAR_STANDBY)` / `POWER_SLEEP` を `PlaybackControllerPort.dispatchStreamingEvent` 経由で shared `transitionStreamingState` へ集約済み |
| WS `SESSION_ROLE_CHANGED` / `PRIMARY_SESSION_STATUS` | event | サーバー session ドメイン | `role`, `streamEpoch`, `active` | セッション認証（ロールミラー） | 可（済み）: `ENTER_STANDBY` / `SESSION_ACTIVATED` として FSM イベント化。`SECONDARY_STANDBY` の STANDBY オーバーレイは `BROWSER_STATUS` で上書きしない（仕様 02 AC-04） |
| WS close 1008 / 4000 / 4009（`handleWsClose`） | event | `client/transport` | `WsCloseEventInfo { code, reason, terminal }` | セッション認証 | 不可（画面ルート側の終端処理。再接続は transport 側だが 3 コードは terminal 扱いで再接続しない） |
| `saveSettings` / `refreshSettings` / WS `SETTINGS_UPDATED` | command / event | 設定モーダル・HUD・サーバー通知 | `SettingsUpdateInput` → `PublicAppSettings` | 設定同期 | 不可（設定に状態機械なし。更新は `applyAuthoritativeSettings` 単一経路） |
| `cycleFps` / `cycleBitrate` | command | HUD `cycle-fps` / `cycle-bitrate` | `nextAllowedFps` / `nextHudBitrate` の次値 | 設定同期 | 不可。`fpsDebounceTimer` / `bitrateDebounceTimer`（`HUD_QUICK_TOGGLE_DEBOUNCE_MS` 300 ms）で `saveSettings` へデバウンス |
| `requestStreamReset` | command | HUD `stream-reset` | `POST /api/stream/reset` 応答 `{ state, streamEpoch }` | 電源操作 | 部分的: クライアント側は `resetForNewEpoch(streamEpoch)` のみ発行し、`STREAM_RESET` 自体はサーバー streaming-fsm が発火、クライアントは WS `STREAM_STATE` で追随する |
| `sleepSystem` / `resumeSystem` / `restartBrowser` | command | `power_control` / `restart_confirm` モーダル | `PowerState`, `streamEpoch` | 電源操作 | 可（済み）: `POWER_SLEEP` / `SESSION_ACTIVATED` を `dispatchStreamingEvent` 経由で shared `transitionStreamingState` へ集約。電源 FSM 権威はサーバー（architecture.md §3.4） |
| `sendControl`（`NAVIGATE` / `HISTORY_BACK` / `INPUT_TEXT` / `INPUT_KEY` / `PING` / `DISCONNECT`） | command | HUD バー、HUD 仮想キーボード（`data-testid="virtual-keyboard-input"`） | `ClientControlMessage`（`encodeClientControlFrame`） | トランスポート制御フレーム | 不可（制御フレーム中継のみ。文字入力はこの経路とサーバー側 CDP `insertText` のみで、`keydown` 依存 UI は禁止、仕様 06） |
| `sendTouchFrame` / `sendResizeFrame` | command | `client/input` 経由 | `TouchFrame` / `ResizeFrame`（`encodeTouchFrame` / `encodeResizeFrame`） | トランスポート制御フレーム | 不可（`SECONDARY_STANDBY` は入力破棄、resize は `isPrimaryAuthorityRole` のみ、仕様 03・06） |
| `notifyUserInteraction` | command | UI ポインタ操作 | `atMs`, 現在 `streamEpoch` | トランスポート制御フレーム | 可（済み）: `StreamingEvent` の `USER_INTERACTION` として FSM へ（INTERACTIVE 遷移と 4 s タイマーは FSM 側） |
| WS `PONG` | event | サーバー streaming | `clientTimestampMs`, `primaryRenderedPts`, `serverRemainingBufferMs` | トランスポート制御フレーム / HUD 表示 | 不可（RTT 計測のみ。`updatePrimarySyncRef` で media へ透過） |
| WS `STREAM_STATE` / `BUFFER_HOLD` / `BROWSER_STATUS` | event | サーバー streaming / power | `StreamingState`, `active`, `PowerState`, `streamEpoch` | トランスポート制御フレーム | 可（済み）: `ENTER_STANDBY` / `HOLD_THRESHOLD_REACHED` / `HOLD_DRAINED` / `SESSION_ACTIVATED` / `POWER_SLEEP` として shared streaming-fsm（`shared/src/state/streaming-fsm.ts`）へ集約。クライアントは FSM を再実装しない |
| WS `PAGE_INFO` | event | サーバー browser ドメイン | `url`, `title`（`isStrictYouTubeUrl` で検索バー露出判定） | HUD 表示 | 不可 |
| `recordHudActivity` / `toggleDrawer` / `closeDrawer` / `openModal` / `closeModal` | command | HUD・モーダル UI | `HudDrawerState` / `ActiveModalState` | HUD 表示 | 不可（単一値の相互排他であり FSM ではない） |
| `openSettingsWithAuthCheck` | command | HUD `open-settings` | `initialPin` | セッション認証 → 設定同期 | 不可（未認証時 `pin_reauth` モーダル、認証済みで `settings` モーダル + `fetchHealth` / `refreshSettings`、仕様 01 / 07 AC-08） |
| `dispose` | command | `main.ts` ライフサイクル | — | 全スライス | 不可（後片付けの単一出口） |

## 4. 集約と不変条件

Phase 4 スライス分割案。`AppStore` は公開 API（§5 のメソッド一式）と全テスト（`ui-hud` / `ui-pin-auth` / `ui-settings-modal` / `ws-url-derivation` / `auth-frame-single-send`）を不変のファサードとして残し、内部を下記 5 集約（1 ファイル 400 行以下）へ分割する。bool 表示フラグ（`audioUnlockNeeded`、`localBufferSurvivalActive`、`preferSecondaryStandby`）は状態機械ではない UI 表示フラグに限定し、新規 bool 状態の追加は禁止（AGENTS.md §3.1）。

### 集約: セッション認証（auth-session）

- 集約ルート: `AuthSessionSlice`（提案。`AppStore` ファサードが委譲）
- 内部メンバー: `bootstrap`, `submitSetup`, `loginPrimaryPin`, `loginSecondaryPin`, `submitPinReauth`, `openSettingsWithAuthCheck`, `disconnectExplicit`, `returnToPin`, `reconnectFromSuperseded`, `connectWithAuthPayload`, `resolveReconnectAuthPayload`, `handleWsClose`, `pendingAuth`, `authFrameSentOnCurrentConnection`, `reloadTimer`
- 不変条件（常に真でなければならない制約）:
1. 認証フレーム送出は 1 接続試行あたり最大 1 回（`authFrameSentOnCurrentConnection`、`AUTH_REQUIRED` 多重到達でも再送しない。仕様 01 AC-08）。
2. `sessionStorage`（キー `tesroid.tabSession.v1`）は `StoredTabSession`（`token` + `role`）のみ。localStorage の読み書きはゼロ（ガードレールテスト検証済み）。
3. `SESSION_SUPERSEDED`(4000) では `sessionStorage` を保持したまま `SUPERSEDED_4000` へ、`SESSION_CONFLICT`(4009) は `CONFLICT_4009` へ、`POLICY_VIOLATION`(1008) は `LOCKED` へ。三者で片付け内容が変わる（4000 はトークン保持、仕様 02 AC-02）。
4. `remainingPinAttempts <= 0` なら `LOCKED` + `clearOperationalTimers` + `transport.disconnect`。
5. 明示切断（`disconnectExplicit`）は `DISCONNECT` 制御フレーム送信 → タイマー停止 → `sessionStorage.clear` → リロード（`reloadTimer`、`DISCONNECT_RELOAD_DELAY_MS`）の順序で完了する。
- 状態変更経路: ルート経由 / `dispatch(AppAction)` のみ（bool フラグでの状態表現は不可）

### 集約: トランスポート制御フレーム（stream-control）

- 集約ルート: `StreamControlSlice`（提案）
- 内部メンバー: `handleWsBinaryMessage`（`CHANNEL_ID` 分岐）, `sendControl`, `sendTouchFrame`, `sendResizeFrame`, `notifyUserInteraction`, `PONG` 処理, `defaultWsUrl`
- 不変条件:
1. WS URL は `globalThis.location` のアクセッサ読み出しで同一 origin から導出する。値ディスクリプタ経由の読み出しが undefined でも機能する（仕様 03 AC-07 / AC-15、`ws-url-derivation.test.ts`）。
2. `SECONDARY_STANDBY` では touch・navigate・入力・PING 以外の制御フレーム送出を全て破棄し、`sendResizeFrame` は `isPrimaryAuthorityRole` のみ許可。
3. メディアフレーム（`CHANNEL_ID.VIDEO` / `CHANNEL_ID.AUDIO`）は制御面で解釈せず `playback.handleMediaFrame` へ透過する。バックプレッシャ（水位は `shared/geometry/watermarks.ts` 権威）はこの集約の責務外。
4. ソケット再接続タイマーは `client/transport`（`reconnectTimer`）が所有し、本集約は再接続時の `resolveReconnectAuthPayload` 再認証判断のみ持つ。
- 状態変更経路: ルート経由 / 遷移関数へのイベント投入のみ。`StreamingState` 系イベントは `PlaybackControllerPort.dispatchStreamingEvent`（= shared `transitionStreamingState`）経由に限定

### 集約: 設定同期（settings-sync）

- 集約ルート: `SettingsSyncSlice`（提案）
- 内部メンバー: `saveSettings`, `refreshSettings`, `applyAuthoritativeSettings`, `cycleFps`, `cycleBitrate`, `pendingFpsValue`, `pendingBitrateValue`, `fpsDebounceTimer`, `bitrateDebounceTimer`, `fetchHealth`, `fetchMetricsSummary`, `deleteTelemetryLogs`, `dispatchSettingsUpdatedDomEvent`（`SETTINGS_UPDATED_EVENT_NAME = "tesroid:settings-updated"`）
- 不変条件:
1. 設定の更新はサーバー応答成功時（`PUT /api/settings`・`AUTH_OK.settings`・WS `SETTINGS_UPDATED`）のみ `applyAuthoritativeSettings` を経由する。失敗時は楽観更新せず `errorBanner` に載せる（仕様 07 AC-03）。
2. fps / bitrate 連打は 300 ms デバウンスで 1 回の `saveSettings` に集約される（`HUD_QUICK_TOGGLE_DEBOUNCE_MS`）。
3. 設定保存成功時の波及は `playback.setTargetFps` / `setTargetBufferMs` / `telemetry.setEnabled` / `onSettingsUpdated` / DOM `CustomEvent` のみ。ブラウザ側への設定永続化は行わない（車載 localStorage 禁止）。
- 状態変更経路: ルート経由 / `dispatch(AppAction)` のみ

### 集約: 電源・配信操作（power-commands）

- 集約ルート: `PowerCommandSlice`（提案）
- 内部メンバー: `requestStreamReset`, `sleepSystem`, `resumeSystem`, `restartBrowser`, `lastResumeClickedAtMs`, `hud.lastResetClickedAtMs` ゲート
- 不変条件:
1. 実行は `isPrimaryAuthorityRole` のみ（`SECONDARY_STREAMING` / `SECONDARY_STANDBY` は reset・電源操作を発行できない、仕様 02）。
2. stream reset デバウンス 1,000 ms（`HUD_RESET_DEBOUNCE_MS`）、resume デバウンス 800 ms（`RESUME_DEBOUNCE_MS`）。
3. 各操作はサーバー応答の `PowerState` を `SET_POWER_STATE` で反映し、`resetForNewEpoch(streamEpoch)` / `dispatchStreamingEvent` はサーバーが返した `streamEpoch` でのみ実行する（世代隔離）。
4. `StreamingState` のローカル遷移判断（if 文による kind 推論）は持たず、FSM へのイベント投入に限定する。
- 状態変更経路: 遷移関数（`transitionStreamingState`）へのイベント投入のみ

### 集約: HUD 表示（hud-presentation）

- 集約ルート: `HudPresentationSlice`（提案。`reduceAppState` と `HudUiState` を含む）
- 内部メンバー: `AppAction` reducer, `toggleDrawer` / `closeDrawer` / `openModal` / `closeModal` / `recordHudActivity`, `rearmAutoDimTimer` / `autoDimTimer`, `computeSignalQuality`, `syncPlaybackHudMetrics`, `lastPongAtMs` / `lastVideoFrameAtMs`, `overlayHealthTimer` + `overlayHealthPollGen`, `startPingTicker` / `pingTickerTimer`, `formatHudModeLabel` / `formatBitrateLabel` / `buildYouTubeSearchUrl`
- 不変条件:
1. ドロワー・モーダルは排他的単一値（`HudDrawerState` / `ActiveModalState`）。keyboard と favorites の同時表示、モーダル多重は不可（仕様 07 AC-02/AC-05）。
2. 自動減光（`HUD_AUTO_DIM_MS = 4,000 ms`）は `route === "STREAMING"` かつ drawer `none` かつ modal `none` の時にのみ再武装・発火する（仕様 07 AC-02/AC-07C）。
3. RTT は `PROTOCOL_TIMING.rttStaleTimeoutMs`（5,000 ms）超過で null へ戻す（仕様 07 AC-02）。
4. `modeBadge` は shared `selectHudModeBadge(streamingState, …)` の導出のみ。ラベル整形（`formatHudModeLabel`）は表示整形に限定し判定を複製しない。
5. オーバーレイ稼働状態（`STARTING` / `STOPPED` / `SLEEP_PAUSED`）のヘルスポーリングは `overlayHealthPollGen` 世代により単一チェーンを保証される。二重起動せず、`dispose` 後に届いた応答は再生起動しない（仕様 07 AC-07B 付則）。
6. `pingTickerTimer` は `route === "STREAMING"` かつ `wsStatus === "CONNECTED"` の間だけ PING を送出し、`PROTOCOL_TIMING.pingIntervalMs` 周期で HUD 時刻更新を駆動する。
- 状態変更経路: `dispatch(AppAction)` → `reduceAppState` へのイベント投入のみ（bool フラグでの状態表現は不可）

### タイマー所有権（スライス横断の明示表）

| タイマー | 所有スライス | 後片付け |
| :--- | :--- | :--- |
| `fpsDebounceTimer` / `bitrateDebounceTimer` | settings-sync | `clearOperationalTimers` |
| `autoDimTimer` / `overlayHealthTimer` / `pingTickerTimer` | hud-presentation | `clearOperationalTimers` |
| `reloadTimer` | auth-session | `clearReloadTimer`（`dispose` のみ） |
| WS 再接続 `reconnectTimer` | （外部）`client/transport` | transport 側の `disconnect` |

`clearOperationalTimers()` と `dispose()` はファサードに残し、全スライスの後片付けを fan-out する単一出口とする。テスト `pendingTimerCount()` 検証（仕様 07 AC-07B 付則）が分割後も成立する。

## 5. 値オブジェクトと公開契約

| VO 名 | 属性 | 不変性・等値性の根拠 |
| :--- | :--- | :--- |
| `AppState` | `route`, `wsStatus`, `powerState`, `streamingState`, `role`, `isAuthenticated`, `systemStatus`, `settings`, `health`, `metricsSummary`, `activeModal`, `hud`, `remainingPinAttempts`, `errorBanner`, `lastCloseReason`, `audioUnlockNeeded`, `localBufferSurvivalActive`, `preferSecondaryStandby` | 全 readonly。reducer は同一値時に同一参照を返す（参照等値で通知抑制） |
| `HudUiState` | `drawer`, `dimmed`, `modeBadge`, `localBufferedMs`, `serverBufferedMs`, `rttMs`, `signalLevel`, `renderedFps`, `isStaticScreen`, `waitingForKeyframe`, `liveLatencyOffsetMs`, `currentUrl`, `currentTitle`, `isYouTubePage`, `lastResetClickedAtMs` | 不変置換 + 構造的共有 |
| `AppAction` | 22 種の `SET_*` / `UPDATE_*` / `OPEN_MODAL` / `CLOSE_MODAL` 判別ユニオン | 閉じた和。reducer の switch が網羅（default なし） |
| `ActiveModalState` / `HudDrawerState` / `AppRoute` / `SignalQualityLevel` | 判別ユニオン・文字列和 | 不正組合せを型で表現不能にする |
| `StoredTabSession` | `token`, `role` | `load()` 時に `SESSION_ROLE_SET` と文字列検証。不正時は null |
| `AppStoreDeps` | `rest`, `transport`, `playback`, `sessionStorage`, `clock?`, `wsUrl?`, `telemetry?`, `metrics?`, `onReload?`, `onSettingsUpdated?` | 外部境界 Port の注入点（`ClientClock` により決定論テスト可能） |

- 他コンテキストへ公開する DTO / イベント / Port（`shared/` の型または `architecture.md` §2.3 の契約に限定）:
  - `client/ui` へ: `getState(): AppState`、`subscribe(listener): () => void`、`dispatch(action: AppAction)`、および §3 に列挙したコマンドメソッドのみ。UI は transport 生ソケット・media 内部へ直接触れない（architecture.md §2.1 `client/ui` 行）。
  - 消費 Port: `RestApiClientPort`, `WsTransportPort`（`client/transport/ports.ts`）、`PlaybackControllerPort`（`client/media/ports.ts`）、`TabSessionStoragePort`, `ClientClock` / `ClientTimerHandle`, `AppTelemetryPort`（= `Pick<ClientTelemetryReporter, "setEnabled">`）, `AppMetricsPort`（= `Pick<ClientMetricsCollector, "start"|"stop"|"recordRttSample"|"recordVideoPacket"|"recordAudioPacket"|"setAvDriftMs"|"setDecodeQueueSize"|"setViewportMetrics">`）。
  - DOM 外への送出イベントは `CustomEvent(SETTINGS_UPDATED_EVENT_NAME)` の単一経路のみ。
  - shared 正典の再利用: `StreamingState` / `StreamingEvent` / `transitionStreamingState`（`shared/src/state/streaming-fsm.ts`）、`PublicAppSettings` / `SettingsUpdateInput` / `SetupRequestInput`, `WS_CLOSE_CODE`, `PROTOCOL_TIMING`, `AUTH_SECURITY_CONSTANTS`, `HudModeBadge` / `selectHudModeBadge` / `nextHudBitrate` / `resolveClientProfile` / `resolveHomeUrl` / `isAllowedHttpUrl` / `isStrictYouTubeUrl`。
  - 公開定数（テスト・UI 共有）: `HUD_AUTO_DIM_MS`, `HUD_RESET_DEBOUNCE_MS`, `HUD_QUICK_TOGGLE_DEBOUNCE_MS`, `RESUME_DEBOUNCE_MS`, `STATIC_SCREEN_THRESHOLD_MS`, `SIGNAL_STALL_THRESHOLD_MS`, `SIGNAL_DEGRADED_THRESHOLD_MS`, `SIGNAL_DEGRADED_RTT_MS`, `LOCAL_SURVIVAL_MIN_BUFFERED_MS`, `DISCONNECT_RELOAD_DELAY_MS`。

## 6. 他のコンテキストとの関係

| 相手コンテキスト | 方向 | 契約（Port 名 / DTO / イベント） | architecture.md §2.3 対応行 |
| :--- | :--- | :--- | :--- |
| `client/transport` | 消費 | `WsTransportPort`（`connect` / `sendBinary` / `disconnect` / `getStatus`）, `RestApiClientPort`, `WsCloseEventInfo`, `WsConnectionStatus`。再接続・水位は transport / server 側 | §2.3 に client 側 Port の表はない。§2.1 依存マトリクス `client/state` → `client/transport` 行 |
| `client/media` | 消費 | `PlaybackControllerPort`（`dispatchStreamingEvent`, `getStreamingState`, `handleMediaFrame`, `resetForNewEpoch`, `getStatsSnapshot`, `setPrimaryAuthority`, `setAudioEnabled`, `setTargetFps`, `setTargetBufferMs`, `updatePrimarySyncRef`, `unlockAudioOnGesture`）。media 内部完結、state は制御面のみ | §2.1 `client/state` → `client/media` 制御面行 |
| `client/observability` | 消費 | `AppMetricsPort` / `AppTelemetryPort`（Pick 狭義契約のみ） | §2.1 `client/state` 行 |
| `client/ui` | 提供 | `AppState` / `AppAction` / `subscribe` / コマンドメソッドのみ。生ソケット・デコーダ内部・`window.prompt` / `confirm`・`localStorage` は UI から不可 | §2.1 `client/ui` → `client/state` 行 |
| `client/input` | 提供（経由） | `sendTouchFrame` / `notifyUserInteraction` へのタッチフレーム・操作通知の受け口 | §2.1 `client/input` 行 |
| `shared` | 消費 | `streaming-fsm.ts` の状態・イベント・副作用型、protocol エンコード/デコード、settings 型、geometry の profile / home URL / YouTube 検証 | architecture.md §3.5 遷移契約 |
| サーバー（`session` / `auth` / `power` / `settings` / `browser` / `streaming` 各ドメイン） | 遠隔（REST + WS） | `GET /api/status`・`POST /api/power/*`・`POST /api/stream/reset`・`PUT/GET /api/settings`・`GET /api/health`・`/api/metrics/summary`・`/api/telemetry/*` と WS 制御フレーム（`decodeServerControlFrame`）。共有 DTO 経由のみ | §3.3 クライアント状態管理、仕様 01 / 02 / 03 / 07 |

## 7. 確定済み裁定（旧・未決事項。PR #144 実装 + オーナー合意 2026-11-29）

1. **`AppRoute` の遷移集約**: 新しい純粋ルート遷移関数（route FSM）は新設しない。命令型 `SET_ROUTE` dispatch を各スライス（auth-session / hud-presentation）へ寄せるに留める。FSM 新設は既存 AC の範囲を超える設計拡張となるため見送り。
2. **`pingTickerTimer` の所有スライス**: hud-presentation が所有する。PING 制御フレーム送出は kernel 契約（`sendControl`）経由で stream-control 側を呼ぶ参照方向とし、スライス間直参照は持たない。
3. **`lastPongAtMs` / `lastVideoFrameAtMs` の単一情報源**: hud-presentation が保持し、PONG 受信は `handlePong()`、メディアフレーム到着は `noteVideoFrameArrived()` の単一イベント経路でのみ更新する（読み取り専用参照の共有は禁止）。`computeSignalQuality` は hud 内セレクタとして同一モジュールに寄せる。
4. **transport 自動再接続と再認証の境界**: 現行境界を維持する。`reconnectTimer` / backoff は `client/transport`、`onOpen → resolveReconnectAuthPayload → encodeAuthFrame` の判定と `authFrameSentOnCurrentConnection`（仕様 01 AC-08 の単一送信保証）は auth-session スライスが持つ。新しい再接続 Port 契約は新設せず、AC-08 の検証は `client/test/auth-frame-single-send.test.ts` の既存結線（`AppStore` 単一入口）のまま担保する。
