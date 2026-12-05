# ドメインモデル: エンコーディングコンテキスト（サーバーエンコーダ）

<!-- ファイル名規約: docs/domain/<context>.md（英語スラッグ、`shared` 除く各コンテキスト 1 本）。 -->
<!-- 本書は DDD モデリング手続の合意記録であり、コードを含まない。要件の正典は docs/specs/、層構造と Port 契約の正典は docs/architecture.md §2 にあり、本書はそれらに優先しない。 -->

## 1. コンテキスト定義とスコープ

- 責任: 仮想ディスプレイのキャプチャと PulseAudio モニタ出力から、映像（H.264: VAAPI / NVENC / libx264）と音声（libopus 20ms）の独立 FFmpeg サブプロセスを起動・監視・再起動し、Annex-B→AVCC と OggOpus パースを経た媒体パケットを単一マスタークロックと `streamEpoch` で採番して送出する。音声 PTS 採番は単一純粋遷移関数 `transitionAudioClock`（`audio-pts-clock.ts`）が単独で担い、Ogg 出口ページは 20ms 確定（`-page_duration 20000`）として出口滞留を排除する。バックエンド自動検出と段階フォールバック（仕様 05 §2.2）、ウォッチドッグ・指数バックオフ再試行（仕様 05 §2.1 / AC-04 / AC-06）、クライアント負荷プロファイルに基づく寸法・FPS スナップ計画（仕様 05 §2.4）を担う。
- スコープ外（明示的に他コンテキストへ委譲するもの）:
  - 電源状態の権威と排他タイマー（`autoSleepTimer` / `holdExpireTimer`）→ `domains/power`。本コンテキストは `PowerEncoderPort` コマンドを実行するのみで、電源 FSM を持たない。
  - 配信基準・バッファ・CATCHUP・送出選別 → `domains/streaming`。媒体パケットの受け渡しは `container.ts` の `subscribePackets` 配線のみ（ドメイン間直接参照なし）。
  - 設定の検証・永続化 → `shared/settings` + `domains/settings`。本コンテキストは `SettingsRepository.getCurrent()` の読み取りと `applySettingsUpdate` の実行のみ。
  - GPU 検出・フォールバック梯子の**純粋判定関数**（`detectBestEncoderBackend` / `computeNextFallbackStep` / `getEncoderRetryDelayMs` / `ENCODER_WATCHDOG_CONSTANTS`）→ 域内 `gpu-detector.ts`（既存の位置のまま移動しない）。
- 対応ディレクトリ: `server/src/domains/encoder`

## 2. ユビキタス言語

| 業務用語 | コード上の英語名（正典） | 定義 | 禁止別名 |
| :--- | :--- | :--- | :--- |
| エンコーダバックエンド | `activeBackend: EncoderBackend`（`"vaapi"` / `"nvenc"` / `"software"`） | 検出・フォールバックで確定した現行の映像エンコードバックエンド。`ENCODER_MODE` 固定時は降格しない | codec, encoder種別 |
| フォールバック梯子状態 | `fallbackState: FallbackLadderState`（`gpu-detector.ts`） | `mode` / `backend` / `vaapiLowPower` / `gpuColorConvert` / `retryAttempt` の排他的スナップショット。降格・再試行の進行はこれ単一のみが保持する | isDowngraded 等の bool 群, retryFlag |
| 単一マスタークロック | `masterClockStartMs` / `computeMasterPtsUs()` / `peekMasterPtsUs()` | 映像 PTS の唯一の時間基準。音声 PTS はこの基準点上で単一純粋遷移関数 `transitionAudioClock`（`audio-pts-clock.ts`）のみが採番し、`peekMasterPtsUs()` はそのアンカー用の非破壊読み取り（仕様 05 §2.1 / AC-09〜AC-11） | システム時刻, wall clock |
| 音声 PTS クロック | `AudioClockState` / `transitionAudioClock`（`audio-pts-clock.ts`） | 排他状態 `UNANCHORED` / `DRAINING` / `TRACKING`。起動時バーストバックログのドレイン（上限 125 パケット）→ `peekMasterPtsUs()` 逆算アンカー（下限 0n）→ `TRACKING` での閉ループ微小校正（デッドバンド 20ms、±50µs/パケット、対称平滑化 α=0.02）（仕様 05 §2.1 / AC-09 / AC-10） | PTS カウンタ |
| ライフサイクルゲート | `intentionallyStopped` / `pausedForHold` | 意図的停止・Buffer-Hold 中の一時停止を示す排他的でない動作ゲート。ウォッチドッグ・異常終了再起動・音声再試行の発火を止める（仕様 05 §2.1） | isStopped（電源状態との混同） |
| タイムライン補償 | `timelineCompMs` / `pauseWithTimelineComp()` | Hold 一時停止中に経過した実時間を PTS から差し引く累計（仕様 10 §2.3 復帰時の連続 PTS） | drift |

## 3. ドメインイベントとコマンド

本コンテキストは独立状態機械を持たない。電源 FSM の権威は `domains/power`（architecture §2.2-1）にあり、以下はすべて app saga / coordinator からのコマンド実行である。

| 名称 | 種別 | トリガー元 | 主なペイロード | 対象集約 | 既存 FSM への集約可否 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `ensureDualRunning()` | command | power saga（起動・復帰） | なし（設定は `SettingsRepository` から読む） | EncoderService | 電源 FSM の `STARTING → ACTIVE` 条件側から呼ばれる。エンコーダ側に遷移は作らない |
| `stopAll()` | command | power saga（停止） | なし | EncoderService | 同上（`SLEEP_PAUSED` 等への離脱処理側） |
| `pauseWithTimelineComp()` | command | power saga（Hold 進入・スリープ退避） | なし | EncoderService | 時刻記録のみ。電源状態自体は power が保持 |
| `clearTimelineComp()` | command | power saga | なし | EncoderService | — |
| `advanceEpochAndResetClock()` | command | app saga（配信リセット・寸法変更・`USER_INTERACTION` エポック前進） | なし → 新 `streamEpoch` を返す | EncoderService | `transitionStreamingState` の `ADVANCE_EPOCH_AND_RESET` effect が発火経路（architecture §3.5）。実行先が本コンテキスト |
| `reconfigureDimensions(layoutDimensions)` | command | app saga（リサイズ） | `AlignedDimensions` | EncoderService | 上記 epoch 前進 saga と同一経路で呼ばれる |
| `applySettingsUpdate({videoChanged, audioChanged, dimensionsChanged})` | command | coordinator 設定ハンドラ | 変更区分フラグのみ | EncoderService | — |
| `detectBackend()` | command（自己初期化） | 初回 `ensureDualRunning` / `restartVideoOnly` | → `GpuProbeResult` | EncoderService | — |

## 4. 集約と不変条件

### 集約: EncoderService（デュアルエンコーダ集約）

- 集約ルート: `EncoderService`（`server/src/domains/encoder/encoder-service.ts`、`EncoderControlPort extends PowerEncoderPort` を実装）
- 内部メンバー（Phase 6B 分割後の所有帰属は §7 裁定に従う）:
  - タイムライン群: `streamEpoch`, `masterClockStartMs`, `timelineCompMs`, `holdPausedAtMs`, `lastVideoPtsUs`。非破壊読み取り `peekMasterPtsUs()`（マスタークロック未開始時は null、床は `lastVideoPtsUs`、仕様 05 AC-11）
  - バックエンド・梯子群: `backendDetected`, `activeBackend`, `vaapiDevice`, `vaapiDriver`, `vaapiFallbackCache`, `fallbackState`, `lastFallbackReason`, `lastFallbackAt`
  - 映像プロセス群: `videoProc`, `restartingVideo`, `videoStartedAtMs`, `videoReceivedFrame`, `videoWatchdogTimer`, `videoRetryTimer`, `H264AvccParser`
  - 音声プロセス群: `audioProc`, `restartingAudio`, `audioRetryTimer`, `audioClock`（`AudioClockState`: `UNANCHORED` / `DRAINING` / `TRACKING`）, `OggOpusParser`
  - ゲート・寸法: `intentionallyStopped`, `pausedForHold`, `baseLayoutDimensions`, `activeCaptureDimensions`, `activeEncodeDimensions`
- 不変条件（常に真でなければならない制約）:
1. **V/A 両稼働保証**: `ensureDualRunning()` の完了時点で映像・音声両プロセスが起動している（片肺防止。architecture §2.3 `PowerEncoderPort` 行、仕様 10 §2.3）。`ACTIVE` 復帰時は必ず双方のエンコーダ稼働を保証する（AGENTS.md §4-8）。
2. **単一マスタークロックと世代単調増加**: 映像 PTS は `computeMasterPtsUs()` のみから生成し、`ptsUs < lastVideoPtsUs` へは逆行しない。音声 PTS は単一純粋遷移関数 `transitionAudioClock`（`audio-pts-clock.ts`、排他状態 `AudioClockState`: `UNANCHORED` / `DRAINING` / `TRACKING`）のみが採番する: 起動時バーストバックログをドレイン（`DRAINING`、上限 125 パケット）し、`EncoderTimeline.peekMasterPtsUs()`（非破壊読み取り、マスタークロック未開始時は null で全パケット破棄）から逆算アンカーを張り、`TRACKING` でサンプル数時計の閉ループ微小校正（デッドバンド 20ms、±50µs/パケット、対称平滑化）を行う。Ogg 出口ページは 20ms 確定（`-page_duration 20000`）として 1s ページ出口滞留による PTS への定数オフセット焼き込みを排除する（仕様 05 §2.1 / AC-09〜AC-11）。`streamEpoch` は `nextStreamEpoch()` で単調増加し、`BUFFER_HOLD` 一時停止中の epoch 前進では `masterClockStartMs` を再設定せず `timelineCompMs` 補償で連続性を保つ分岐構造を持つ（仕様 03 §2.1 / AC-09、architecture §2.2-3）。
3. **寸法の原子的コミット**: `activeCaptureDimensions` / `activeEncodeDimensions` は新しい映像プロセスの spawn 成功後にのみ更新し、稼働中変更は再起動完了まで旧値を保持する（仕様 05 §2.4 / AC-03）。停止中・ゲート有効時は即時反映（`maxSize` 即時反映: 仕様 05 §2.3 / AC-02）。
4. **ゲート優先**: `intentionallyStopped || pausedForHold` が有効な間、ウォッチドッグ再起動・異常終了再起動・音声再試行・設定由来の再起動は発火しない。既存コールバックは自分のプロセスハンドル一致（`this.videoProc !== proc` 等）と併せてこれを参照する（仕様 05 §2.1）。
5. **固定モード非上書きと梯子進行の単一所有**: `ENCODER_MODE` 固定時は他バックエンドへ降格せず同バックエンドで再試行する。梯子の進行（lowPower 無効化 → gpuColorConvert 無効化 → software 降格）と `retryAttempt` は `fallbackState` 単一が保持し、再試行待機は `[1000, 2000, 4000, 8000, 10000] ms` 指数バックオフ、最初の有効フレーム出力でリセットする。音声異常終了再試行は `1,000 ms` 固定（仕様 05 §2.2 / AC-05 / AC-06）。
6. **GPU 環境変数境界**: FFmpeg サブプロセスの環境は `buildEncoderProcessEnv()` 経由でのみ構成し、`GALLIUM_DRIVER=d3d12`・`LIBVA_DRIVER_NAME` はエンコーダ / `vainfo` サブプロセスに限定、Chrome へ絶対付与しない。未指定 `LIBVA_DRIVER_NAME` へ勝手な既定値を注入しない（仕様 05 §3、仕様 09、AGENTS.md §4-6/7）。
7. **音声独立再起動**: 音声ビットレートのみ変更時は映像プロセスを止めず、映像のみ変更時は音声プロセスを止めない。サーバー側リセット・電源復帰時は双方同時（仕様 05 §2.1 / AC-04）。
8. **タイマーの単一所有と固定順序解放**: ウォッチドッグ・再試行・再開待機の各タイマーは保持スライスが start/stop し、`Clock` 抽象のみを用いる。facade は `stopAll` / `pauseWithTimelineComp` で全スライスのクリアを固定順序 fan-out で行う（仕様 05 §2.1、architecture §2.2-1 の Clock 契約）。

## 5. 値オブジェクトと公開契約

| VO 名 | 属性 | 不変性・等値性の根拠 |
| :--- | :--- | :--- |
| `EncodedMediaPacket`（`ports.ts`） | `mediaType`, `flags`, `streamEpoch`, `ptsUs: bigint`, `payload: Uint8Array` | `readonly`。跨ドメイン不変スナップショット。PTS は `bigint` µs で整数厳密 |
| `GpuProbeResult`（`ports.ts`） | `backend`, `vaapiDevice`, `vaapiDriver`, `reason` | 検出結果の決定論的戻り値。`reason` は固定モード失敗判別（`fixed_vaapi_probe_failed` 等）に機械使用する |
| `FallbackLadderState`（`gpu-detector.ts`） | `mode`, `backend`, `vaapiLowPower`, `gpuColorConvert`, `retryAttempt` | 梯子進行は `computeNextFallbackStep` の純関数が次の完全な値を返し、代入のみで更新する |
| `EncoderServiceDeps`（`encoder-service.ts`） | `clock`, `settings`, `processRunner`, `gpuProbe`, `mode`, `display`, `pulseSocketPath`, `explicitVaapiDevice/Driver`, `baseEnv?` | 構築時不変の注入契約。実行時に書き換えない |
| `EncoderHealthStatus` / `AlignedDimensions`（`@tesroid/shared`） | 稼働状態・寸法スナップショット | 観測用値オブジェクト。プライベート IP・ホストパスを露出しない（仕様 05 §3） |

- 他コンテキストへ公開する DTO / イベント / Port（`shared/` の型または `architecture.md` §2.3 の契約に限定）:
  - 提供 Port: `EncoderControlPort extends PowerEncoderPort`（`server/src/domains/encoder/ports.ts`。検出・照会・寸法・設定反映・単独再起動・パケット購読を含む）。
  - 消費 Port（本コンテキストが要求側）: `SettingsRepository`、`Clock` / `ProcessRunner` / `TimerHandle`（infra）、`GpuHardwareProbePort`（域内 Port、実装は `NodeGpuHardwareProbe`）。

## 6. 他のコンテキストとの関係

| 相手コンテキスト | 方向 | 契約（Port 名 / DTO / イベント） | architecture.md §2.3 対応行 |
| :--- | :--- | :--- | :--- |
| power（`domains/power`） | power → encoder（提供側として） | `PowerEncoderPort`: `ensureDualRunning()`, `stopAll()`, `advanceEpochAndResetClock()`, `pauseWithTimelineComp()`, `clearTimelineComp()`（+ `getCurrentEpoch()`） | `PowerEncoderPort` 行 |
| settings（`domains/settings`） | settings → encoder | `SettingsRepository.getCurrent().stream`（読み取りのみ。`applySettingsUpdate` の呼び出し判断は coordinator 側） | `SettingsRepository` 行 |
| streaming（`domains/streaming`） | encoder → streaming（データのみ。app 配線） | `container.ts` が `encoder.subscribePackets(listener)` を購読し `streaming.ingestEncodedPacket` へ fan-out。ドメイン間直接 import なし | §2.3 表外（`PowerEncoderPort` 行は power ↔ encoder。データ契約の根拠は architecture §2.2-3・§3.5） |
| app / coordinator | 双方向 | epoch 前進・寸法変更は app saga、設定反映区分判定は coordinator ハンドラが `applySettingsUpdate(options)` として渡す。エンコーダ側で変更差分を判定しない | §2.1 マトリクス `server/app` 行 |
| infra（`server/src/infra`） | 消費 | `Clock`（全時刻・タイマー）、`ProcessRunner.terminateWithEscalation()`（`SIGTERM` → `80ms` → `SIGKILL`。仕様 05 §2.1） | `Clock` 行 |

## 7. 確定済み裁定（Phase 6B: encoder-service.ts 741 行分割。オーナー合意 2026-11-30、Plan-First 承認）

1. **トラック判定**: 振る舞い不変の構造分割とし、状態機械再設計は行わない。`intentionallyStopped` / `pausedForHold` の boolean ゲートを判別ユニオンへ統合することは挙動変更を伴うため本フェーズの範囲外（別案件）。既存テスト（公開 API のみ使用、`as any` private 参照ゼロ）は無変更で成立する。
2. **タイムライン・epoch 状態の単一所有**: `streamEpoch` / `masterClockStartMs` / `timelineCompMs` / `holdPausedAtMs` / `lastVideoPtsUs` は域内内部モジュール `encoder-timeline.ts` が唯一所有し、`advanceEpochAndResetClock()` の `holdPausedAtMs !== null` 分岐（補償 vs 再設定）は丸ごと同スライスへ移植する。音声 PTS 基準（`audioClock`）のクリアは裁定 4 の音声スライス（`audio-encoder-process.ts`）所有のまま、facade が epoch 前進時に固定順序で呼ぶ。
3. **バックエンド・フォールバック梯子状態の単一所有**: `backendDetected` / `activeBackend` / `vaapiDevice` / `vaapiDriver` / `vaapiFallbackCache` / `fallbackState` / `lastFallbackReason` / `lastFallbackAt` は `encoder-backend-state.ts` が唯一所有する。梯子進行の純粋判定（`gpu-detector.ts`）は移動せず、状態ミューテーションとヘルス露出値の生成のみを新モジュールが担う。
4. **プロセススライス分割**: `video-encoder-process.ts` / `audio-encoder-process.ts` が各自のプロセスハンドル・ウォッチドッグ/再試行タイマー・`restarting*` フラグ・起動計測フィールド・パーサを唯一所有し、spawn/onStdout/onExit のコールバックを自己所有状態のゲート（ハンドル一致 + facade ゲート参照）で保護する。ライフサイクルゲート 2 値は facade 単一所有とし、スライスは kernel の狭い context accessor 経由でのみ読む。
5. **寸法計画の純粋関数分離**: `computeDimensionsAndFps()` は `encoder-plan.ts` の純粋関数へ移し、梯子由来の上書き値（`vaapiLowPower` / `gpuColorConvert`）は引数で受ける（スライス間状態参照を作らない）。`baseLayoutDimensions` / `active*Dimensions` は facade が保持し、不変条件 3 の原子的コミット順序は現状のまま facade 側経路に残留させる。
6. **公開契約・barrel 不変と DoD**: `EncoderControlPort` / `PowerEncoderPort` / `domains/encoder/index.ts` の re-export / テストツリーは無変更。新規スライス・kernel は barrel に載せない域内内部モジュールとする。DoD は biome 整形後実測で facade ≤400 行・全ファイル ≤450 行、テスト件数ベースライン一致（30 files / 197 tests）。
