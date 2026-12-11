# ドメインモデル: 仮想ブラウザコンテキスト（サーバー側 Xvfb / Chrome / CDP）

<!-- ファイル名規約: docs/domain/<context>.md（英語スラッグ、`shared` 除く各コンテキスト 1 本）。 -->
<!-- 本書は DDD モデリング手続の合意記録であり、コードを含まない。要件の正典は docs/specs/、層構造と Port 契約の正典は docs/architecture.md §2 にあり、本書はそれらに優先しない。 -->

## 1. コンテキスト定義とスコープ

- 責任: Xvfb + Openbox + PulseAudio（仮想シンク `VIRTUAL_SINK_NAME`）+ Google Chrome のプロセス群を起動・監視・停止し、起動引数と環境変数を保護された構成で組み立てる。CDP 接続の確立・再接続・Chrome クラッシュの自動再起動、単一ページスクリプト注入（`buildCombinedPageInitScript`）、グローバル／サイト別 User-Agent および Client Hints 適用（`browser-user-agent.ts`）、タッチ・テキスト・特殊キーの CDP ネイティブ入力注入、ナビゲーションコマンド、URL・タイトル監視（遷移イベント即時同期を主経路、3 秒間隔ポーリングはフォールバック）を担う（[仕様書 06](../specs/06-browser-input-cdp.md)）。
- スコープ外（明示的に他コンテキストへ委譲するもの）:
  - 電源状態の権威とスリープ排他タイマー → `domains/power`。本コンテキストは `PowerBrowserPort` コマンド（`freezeTree` / `resumeTree` / `restartBrowser` / `setMonitoringPaused`）を実行するのみで、電源 FSM を持たない。
  - CDP のトランスポート実装と DOM プロトコル詳細 → `server/src/infra/cdp-client.ts`。本コンテキストは `CdpClientPort` を消費するのみ。
  - 入力座標のマップ（キャンバス点 → ストリーム点、20px 上端ガード、スロップ）→ `client/input`。サーバー側は受信済み `TouchFrame` を透過するのみ。
  - 設定の検証・永続化 → `shared/settings` + `domains/settings`。本コンテキストは `SettingsRepository.getCurrent()` の読み取りのみ。
  - VAAPI・GPU デバイスの検出とハードウェアエンコード → `domains/encoder` の責務。Chrome はソフトウェア描画固定であり、ブラウザ側は GPU 検出結果を一切受け取らない（仕様 06 §2.1）。
  - 起動引数・環境変数の文字列組み立てと Chrome Preferences 消毒の純粋関数 → 域内 `launch-args.ts`（既存の位置のまま移動しない）。ページ注入スクリプト本文 → 域内 `page-scripts.ts`（同上）。
- 対応ディレクトリ: `server/src/domains/browser`

## 2. ユビキタス言語

| 業務用語 | コード上の英語名（正典） | 定義 | 禁止別名 |
| :--- | :--- | :--- | :--- |
| 仮想ブラウザプロセス群 | `pulseProc` / `xvfbProc` / `openboxProc` / `chromeProc`（`ManagedProcess`） | PulseAudio・Xvfb・Openbox・Chrome の 4 プロセスハンドル。起動順 pulse→Xvfb→openbox→Chrome、停止順は厳密な逆順（仕様 06 AC-05） | browserプロセス, WMプロセス |
| ライフサイクルゲート | `BrowserLifecycleState`（`IDLE` / `STARTING` / `RUNNING` / `FROZEN` / `RESTARTING` / `STOPPING`）+ `monitoringPaused` | プロセス群の排他的ライフサイクル状態（凍結中の保留同期フラグ群を含む）および監視一時停止フラグ。状態遷移は `browser-lifecycle-fsm.ts` の単一純粋遷移関数 `transitionBrowserLifecycle` へ集約する | isRunning（電源状態との混同） |
| クラッシュ自動再起動 | `scheduleCrashRestart()` / `handleCrashRestart()` | Chrome の意図しない終了検知から 2,000 ms 遅延で Chrome プロセスのみを再起動する自己修復。`STOPPING` / `RESTARTING` 中は発火しない | auto restart（電源復帰との混同） |
| 単一停止経路 | `terminateAllProcesses()`（7F で `browser-processes.ts` に新設） | chrome→openbox→xvfb→pulse の固定順序で `terminateWithEscalation`（猶予 1,500 ms）を直列実行する唯一の解放経路 | kill-all, cleanup |
| ページ情報スナップショット | `BrowserPageInfo { url, title }` | 現ページの観測値。`url` は `isAllowedHttpUrl` を通った値のみ外部へ露出し、不正値には旧値を保持する（仕様 06 §2.4） | pageInfo文字列 |
| 入力破棄通知 | `DroppedInputKind` / `onDroppedInput(kind, reason)` | CDP 未接続時にタッチ・ナビゲーション等を安全に破棄した事実の種別と理由（AGENTS.md §4-5「CDP 未接続時の入力は安全に破棄」） | inputError |
| 起動前・起動後自己修復 | `cleanupPulseAudio()` / `waitForPulseAudioReadyWithSelfHeal()` / `ensureVirtualSink()` | stale ソケット除去とデーモン停止でコンテナ再起動残存状態を継承せず、仮想シンク欠落時は同一構成で再ロードし既定・音量・ミュートを強制する（仕様 06 AC-08） | pulseリセット |
| User-Agent 適用スライス | `browser-user-agent.ts` / `applyUserAgentForUrl()` / `applyUserAgentSettings()` | 現 URL と設定から解決した UA と Client Hints（`userAgentMetadata`）を CDP `Emulation.setUserAgentOverride` で Chrome 再起動なしに適用する（仕様 06 §2.6） | deviceEmulation |

## 3. ドメインイベントとコマンド

本コンテキストは独立状態機械を持たない。電源 FSM の権威は `domains/power`（architecture §2.2-1）にあり、以下はすべて app saga / coordinator / power からのコマンド実行である。

| 名称 | 種別 | トリガー元 | 主なペイロード | 対象集約 | 既存 FSM への集約可否 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `start()` / `stop()` | command | power saga（起動・停止） | なし | BrowserService | 電源 FSM の遷移側から呼ばれる。ブラウザ側に遷移は作らない |
| `freezeTree()` / `resumeTree()` | command | power saga（`SIGSTOP` 子→親 / `SIGCONT` 親→子） | Chrome PID ツリー | BrowserService | `PowerBrowserPort` 行（architecture §2.3）。監視一時停止の可否判断のみ域内 |
| `restartBrowser()` | command | power saga / app（GPU 散発クラッシュ復帰手順） | なし | BrowserService | 上記 Port 行。HW 復帰手順の詳細は MEMORY 実機記録参照 |
| `setMonitoringPaused(paused)` | command | power saga | bool | BrowserService | ページ監視タイマーの開始・停止のみ |
| `navigate(url)` / `goBack()` / `goForward()` / `reload()` / `toggleFullscreen()` | command | coordinator（HUD 操作） | URL 文字列等 | BrowserService | CDP 未接続時は `onDroppedInput` で安全破棄。`navigate` 時は遷移前に解決済み UA を適用 |
| `applyUserAgentSettings()` | command | coordinator（設定更新ハンドラ） | なし（`SettingsRepository` から最新読取） | BrowserService | 現 URL に対する UA 差分がある場合のみ `setUserAgentOverride` と 1 回のリロードを実行 |
| `injectTouch(frame)` / `injectText(text)` / `injectKey(key)` | command | coordinator（WS 入力チャネル） | `TouchFrame` / テキスト / `SpecialKey` | BrowserInputRouter | CDP 専用（`Input.dispatchTouchEvent` 等）。マウスエミュレーション・X11 へのフォールバック禁止（AGENTS.md §4-5） |
| `PageNavigationEvent` | event（外部由来） | CdpClientPort（Chrome） | 遷移種別 | BrowserService | 即時同期の主経路。ドメイン跨ぎ遷移で UA 解決結果が変わった場合は `setUserAgentOverride` 後に 1 回のみリロード（ループ防止、仕様 06 §2.6） |

## 4. 集約と不変条件

### 集約: BrowserService（仮想ブラウザ集約）

- 集約ルート: `BrowserService`（`server/src/domains/browser/browser-service.ts`、`BrowserControlPort extends PowerBrowserPort` を実装）
- 内部メンバー（Phase 7F 分割後の所有帰属は §7 裁定に従う）:
  - プロセスハンドル群: `pulseProc`, `xvfbProc`, `openboxProc`, `chromeProc`, バイナリ解決キャッシュ `chromeBinary`
  - 表示状態: `viewport: AlignedDimensions`, `displayScale`, ページ情報 `currentPageInfo`
  - ライフサイクルゲート: `lifecycle: BrowserLifecycleState`（`IDLE` / `STARTING` / `RUNNING` / `FROZEN` / `RESTARTING` / `STOPPING`）, `monitoringPaused`
  - タイマー: `monitorTimer`, `cdpReconnectTimer`, `crashRestartTimer`（すべて `Clock` 由来の `TimerHandle`）
- 不変条件（常に真でなければならない制約）:
1. **コンポジタ・GPU 環境変数保護**: Chrome の起動引数は `buildChromeLaunchArgs()`、環境は `buildChromeProcessEnv()` 経由でのみ構成する。Xvfb 上の Chrome は `--disable-gpu` を常に付与しソフトウェア描画固定とする（GPU プロセス連続クラッシュ cascade の構造的排除。仕様 06 §2.1）。その上で `--enable-gpu-rasterization`・`--enable-zero-copy`・`--disable-gpu-vsync` を絶対に付与しない（AGENTS.md §4-4、仕様 06 §3）。`GALLIUM_DRIVER=d3d12` は FFmpeg / `vainfo` サブプロセスのみで Chrome へ絶対付与しない（AGENTS.md §4-6）。
2. **プロセス起動・停止の固定順序**: 起動は pulse → Xvfb → openbox → Chrome、解放は chrome → openbox → xvfb → pulse の直列逆順のみ（仕様 06 AC-05）。停止猶予は `PROCESS_TERMINATE_GRACE_MS = 1,500 ms` で `terminateWithEscalation` を用いる。
3. **ゲート優先とハンドル一致**: `STOPPING` / `RESTARTING` / `FROZEN` の間（`isCdpOperationBlocked`）、クラッシュ再起動・CDP 再接続・ページポーリングは発火しない。`stop()` 完了時は必ず `IDLE` へ戻る。`FROZEN` 中は CDP コマンド（`resizeViewport` / `setDisplayScale` / `applyUserAgentSettings`）を抑止して保持値と保留フラグのみを更新し、`resumeTree()` 成功後に遅延適用する（CDP 失敗時は切断・再接続自己修復へ委ね、電源遷移を破綻させない）。`restartBrowser()` からの凍結解除では `skipDeferredCdpSync: true` により不要な遅延 CDP 適用をスキップする。Chrome の `onExit` コールバックは自分のハンドル一致（`chromeProc === proc`）を先に確認する。
4. **URL 許可リスト**: `navigate()` は `isAllowedHttpUrl` を通らない URL を拒否し、`currentPageInfo.url` も検証を通った値のみ更新（不正時は旧値保持）、他へ露出しない（仕様 06 §2.4）。宅内 IP・ホストパスを公開契約に載せない。
5. **単一ページスクリプト注入元と初期音量の非監視原則**: `setPageInitScript` は `buildCombinedPageInitScript()` の結果のみを渡す。WebAuthn・パスワード保存・翻訳のネイティブ Views バブル抑止はこの単一注入元に依存する（architecture §2.2-5、AGENTS.md §4）。またページ側動画音量の最大化はセッション開始時（初回ドキュメント適用時）に 1 回だけ実行し、`volumechange` / `play` 監視や定期ポーリングによる再介入は行わない（仕様 06 §2.4）。
6. **CDP 未接続時の安全破棄**: 入力・ナビゲーション系コマンドは CDP 未接続時に例外を投げず `onDroppedInput` を発火して終了する。X11 フォールバック（`xdotool` 等）へ戻さない（AGENTS.md §4-5）。
7. **表示スケール・寸法のクランプ**: `displayScale` は `clampDisplayScale()`（範囲 `[50, 250]`）を通った値のみ保持し、`viewport` は `AlignedDimensions` のみを受け取る（仕様 06 AC-04、仕様 05 §2.3）。
8. **タイマーの単一所有と固定順序クリア**: 3 タイマーは facade が start/stop し、`Clock` 抽象のみを用いる。`stop()` は `clearAllTimers()`（monitor → cdpReconnect → crashRestart）→ CDP 切断 → プロセス逆順解放の唯一経路を通る。
9. **PulseAudio 自己修復**: 起動前掃除（stale ソケット除去 + デーモン停止）→ 起動 → 最大 3 秒待機、無応答時は掃除・再生成を 1 度だけ再試行してから失敗とする（fail-fast は自己修復の後。仕様 06 §2.1 / AC-08）。仮想シンクは既定・音量 100%・ミュート解除を強制する。
10. **UA 上書きと画面寸法の分離**: UA 変更は CDP `Emulation.setUserAgentOverride`（Chromium 系は Client Hints `userAgentMetadata` 含む）のみで行い、起動引数 `--user-agent=`（`default` 復帰不能の要因）および `Emulation.setDeviceMetricsOverride`（物理ウィンドウ境界・Xvfb 配信寸法との不整合要因）は絶対に呼ばない（仕様 06 AC-23・AC-24）。すべての UA 適用とリロード判定は単一直列キュー（`enqueueUserAgentSync`）経由で実行し、同一 UA 適用済み状態での重複リロードを抑止する。

## 5. 値オブジェクトと公開契約

| VO 名 | 属性 | 不変性・等値性の根拠 |
| :--- | :--- | :--- |
| `BrowserLaunchConfig`（`ports.ts`） | `display`, `cdpPort`, `userDataDir`, `pulseSocketPath`, `viewport`, `locale` 等 | 構築時不変の起動設定。`initialUrl` / `timezone` は起動時点の設定から解決（仕様 06 §2.1） |
| `BrowserPageInfo`（`ports.ts`） | `url: string \| null`, `title: string \| null` | 検証済み値のみのスナップショット。変更時のみ `onPageInfoChanged` で通知 |
| `PageNavigationEvent`（`ports.ts`） | 遷移種別（`navigatedWithinDocument` 等） | CDP 由来の排他的文字列 union。SPA 検知はこれ単一が根拠 |
| `BrowserServiceDeps`（`browser-service.ts`） | `clock`, `settings`, `processRunner`, `processTree`, `cdp`, `inputRouter`, `config`, 通知 callback 2 | 構築時不変の注入契約。実行時に書き換えない |
| `DroppedInputKind`（`input-router.ts`） | `"touch" \| "text" \| "key" \| "navigate" \| "navigation" \| "fullscreen"` | 安全破棄の種別。理由文字列と組で観測可能にする |

- 他コンテキストへ公開する DTO / イベント / Port（`shared/` の型または `architecture.md` §2.3 の契約に限定）:
  - 提供 Port: `BrowserControlPort extends PowerBrowserPort`（`ports.ts`。ライフサイクル制御 + ナビゲーション・入力注入・ページ情報照会）。
  - 消費 Port（本コンテキストが要求側）: `CdpClientPort`（域内 Port、実装は infra `cdp-client.ts`）、`SettingsRepository`、`Clock` / `ProcessRunner` / `ProcessTreeController`（infra）、`BrowserInputRouter`（域内）。

## 6. 他のコンテキストとの関係

| 相手コンテキスト | 方向 | 契約（Port 名 / DTO / イベント） | architecture.md §2.3 対応行 |
| :--- | :--- | :--- | :--- |
| power（`domains/power`） | power → browser（提供側として） | `PowerBrowserPort`: `freezeTree()`, `resumeTree()`, `restartBrowser()`, `setMonitoringPaused(bool)` | `PowerBrowserPort` 行 |
| settings（`domains/settings`） | settings → browser | `SettingsRepository.getCurrent()`（ホーム URL・タイムゾーン・`displayScale`・`userAgent`・`favorites` の読み取りのみ。設定保存はしない） | `SettingsRepository` 行 |
| app / coordinator | 双方向 | `container.ts` が通知 callback を配線。HUD 操作は coordinator 経由で `BrowserControlPort` コマンドとして届く | §2.1 マトリクス `server/app` 行 |
| infra（`server/src/infra`） | 消費 | `Clock`（全待機・タイマー）、`ProcessRunner` / `ProcessTreeController`（spawn・`terminateWithEscalation`・`SIGSTOP`/`SIGCONT`）、`CdpClientPort` 実装 | `Clock` 行・`PowerBrowserPort` 行の脚注 |

## 7. 確定済み裁定（Phase 7F: browser-service.ts 651 行分割。オーナー合意 2026-11-30、Plan-First 承認）

1. **トラック判定**: 振る舞い不変の構造分割とし、状態機械再設計は行わない。`started` / `stopping` / `restarting` / `monitoringPaused` の boolean ゲートを判別ユニオンへ統合することは挙動変更を伴うため本フェーズの範囲外（別案件）。既存テスト（`browser-domain.test.ts` は公開 API と barrel 経由のみ使用、private 参照ゼロ）は無変更で成立する。
2. **状態の単一所有と kernel 契約**: プロセスハンドル 4 + `chromeBinary` + 表示状態 3 + ゲート 4 + タイマー 3 の計 14 可変フィールドは `BrowserService` facade がインスタンス単位で唯一所有する（テストが複数インスタンスを構築するためモジュールレベル可変状態は禁止）。スライス 3 は状態レス関数とし、`browser-kernel.ts` の狭い `BrowserRuntimeKernel` 契約（deps 参照・ゲート読み・ハンドル取得・タイマー schedule/clear・スライス間呼び出し）経由でのみ状態へ触れる。
3. **プロセス寿命スライスと単一停止経路**: `browser-processes.ts` に PulseAudio 掃除→起動→自己修復→仮想シンク強制、Xvfb / openbox / Chrome の spawn、`prepareUserDataDir()`（Singleton\* ワイルドカード除去と Preferences 消毒）、Chrome バイナリ解決（候補 4 個の試行とキャッシュ）、`terminateProcess()` を集約する。chrome→openbox→xvfb→pulse の固定順序解放は `terminateAllProcesses()` の単一関数へ集約し、facade の `stop()` はこれと呼び出し順序のゲートのみを担う（不変条件 2 の順序は不変）。
4. **CDP スライス**: `browser-cdp.ts` に `connectCdpAndInitialize()`（接続→ページイベントリスナー設定→単一スクリプト注入→寸法適用→初回ポーリング）、CDP 再接続スケジュール（2,000 ms）、クラッシュ再起動スケジュールと `handleCrashRestart()` を集約する。タイマーハンドル自体は facade が所有し、スライス kernel の schedule/clear のみ呼ぶ。`restarting` ゲートの設定・解除も facade kernel 実装側で行う。
5. **ページ監視スライス**: `browser-page-monitor.ts` に `pollPageInfoOnce()`（URL 検証・変更検知・`onPageInfoChanged` 通知・未接続時の再接続誘発）と `handlePageNavigationEvent()`（即時同期 + SPA のため 400 ms 後 1 度だけタイトル再取得）を集約する。監視タイマー（3,000 ms 間隔）の start/stop は facade kernel 実装に残す（不変条件 8）。
6. **公開契約・barrel 不変と DoD**: `BrowserControlPort` / `PowerBrowserPort` 実装、`domains/browser/index.ts` の re-export、`ports.ts`・`launch-args.ts`・`page-scripts.ts`・`input-router.ts`、テストツリーは無変更。新規スライス・kernel は barrel に載せない域内内部モジュールとする。DoD は biome 整形後実測で facade ≤400 行・全ファイル ≤450 行、テスト件数ベースライン一致（30 files / 197 tests）、委譲は非 async ラッパーとして await 段数不変、文字列・数値リテラル multiset 突合、秘匿・簡体字 HARD scan 0。
