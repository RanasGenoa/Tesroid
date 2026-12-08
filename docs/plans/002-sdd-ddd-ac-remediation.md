# 計画 002: SDD / DDD 健全化・AC 原子化・God File 段階分割（NextAction 作業計画）

> 基準監査: [`docs/audits/2026-11-29-sdd-ddd-ac-granularity-audit.md`](../audits/2026-11-29-sdd-ddd-ac-granularity-audit.md)
> 対象ベース: `restart/v2`（`99e5b4c` 以降）
> 運用トラック: **フル DDD トラック**（`AGENTS.md §6.1` 準拠。Phase 3 以降のコード分割前に必ず `docs/domain/<context>.md` を先行作成する）

## 1. 目的と絶対制約

本計画は、[`AGENTS.md`](../../AGENTS.md) および [`.github/workflows/ai-review.yml`](../../.github/workflows/ai-review.yml) に追加した **AC 原子性・責務上限・`docs/domain/` ゲート** に沿って、既存リポジトリの肥大箇所を **観測可能な振る舞い・外部契約（API / WS / UI / テスト結果）を一切変えずに** 段階的に是正する。

### 実行エージェント向け絶対制約
- **1 Phase = 1 トピックブランチ = 1 PR = 1 新規セッション**: 複数 Phase を 1 PR に混ぜない。各 Phase 完了時に必ずセッションを切り替える（`AGENTS.md §6.6`）。
- **Plan-First 承認**: 各 Phase のコード・仕様編集に入る前に、変更対象ファイル一覧と分割設計をユーザーへ提示し承認を得る。
- **振る舞い不変（Refactor / Docs Only）**: 本計画のどの Phase でも新機能追加や仕様変更を行わない。既存テストが全 PASS したまま構造のみを改善する。
- **品質ゲート必須**: すべての PR で `npm run check`・`npm test`・`npm run build` の全 PASS を確認する。
- **2 回連続失敗時の停止**: テスト修復や型整合が 2 ラウンドで収束しない場合はワークアラウンドを書かず停止し、原因と選択肢をユーザーへ報告する。

---

## 2. Phase 一覧（実行順序と依存関係）

| Phase | ブランチ例 | 種別 | 主な対象 | 完了条件（Definition of Done） |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 0** | `chore/sdd-ddd-ac-atomicity-guardrails` | 規約・監査固定 | `AGENTS.md`, `ai-review.yml`, 本計画, `launch-args.ts:17` | 規約・AI レビュー更新済み、`launch-args.ts:17` の履歴コメント削除、CI 全 PASS |
| **Phase 1** | `docs/decompose-bloated-acs-spec06-03` | 仕様・テスト整理 | `docs/specs/06`, `03`, 対応テスト `describe` | 肥大 AC（06 AC-01/07, 03 AC-03/06/07）を原子的 AC へ分解、全テスト `describe` が 1 AC = 1 ブロック |
| **Phase 2** | `docs/decompose-bloated-acs-spec04-07` | 仕様・テスト整理 | `docs/specs/04`, `07`, `ui-*.test.ts`, `playback-avsync.test.ts` | 04 AC-03/06 と 07 AC-06/07A〜C/09 の整理、UI テスト 3 ファイルの重複 `describe` 見出し解消 |
| **Phase 2C** | `docs/decompose-bloated-acs-spec01-05-10` | 仕様・テスト整理 | `docs/specs/01`, `05`, `10`, 対応テスト `describe` | 01 AC-07/08、05 AC-01、10 AC-01/03 を原子的 AC へ分解（旧→新対応表で要件保存を証明） |
| **Phase 3** | `docs/domain-models-client-and-media` | フル DDD 設計 | `docs/domain/client-state.md`, `client-media.md`, `streaming.md` | 肥大コンテキストの集約・不変条件・スライス分割設計を文書化し合意取得 |
| **Phase 4** | `refactor/split-client-app-store` | コード分割 | `client/src/state/app-store.ts`（1,615 行） | 400 行以下の責務別スライス／コントローラへ分割（外部公開 API・全テスト不変） |
| **Phase 5** | `refactor/split-audio-player-and-coordinator` | コード分割 | `client/src/media/audio-player.ts`（788 行）, `server/src/app/coordinator.ts`（821 行） | `audio-player` の boolean 7 個を明示状態ユニオン化＋責務分離、`coordinator` を薄い配線へ整理 |
| **Phase 5C** | `refactor/split-streaming-controller-5c` | コード分割 | `server/src/domains/streaming/streaming-controller.ts`（723 行） | 集約ルートを facade 400 行以下＋域内スライスへ分割（公開 API・バレル・全テスト不変） |
| **Phase 6** | `refactor/split-validation-and-encoder-service` | コード分割 | `shared/src/settings/validation.ts`（788 行）, `server/src/domains/encoder/encoder-service.ts`（741 行） | §4 進捗確認で検出された計画外 500 行超 2 ファイルを 500 行以下へ分割（オーナー指示: 都合の良いタイミングで実施） |
| **Phase 7** | `refactor/split-control-codec-7a` … `refactor/split-streaming-fsm-7h`（1 対象 = 1 PR の 8 本） | コード分割（7G のみ docs 先行付き） | §4 進捗確認（2026-11-29・8ccfa53）で wc -l 実測した残存 500 行超 8 ファイル | 整形後 facade ≤400・全ファイル ≤450、テスト 30/197 件数一致（7G は裁定 P7-2 の例外として仕様 04 AC 先行更新付き） |

---

## 3. 各 Phase の詳細作業タスク

### Phase 0: 規約・AI レビュー・監査文書の統合と履歴コメント除去
- [x] `AGENTS.md`（§1・§3.1・§3.3・§6.1・§6.4）へ AC 原子性・ファイル責務上限（400〜500 行）・`docs/domain/` ゲートを追記
- [x] `.github/workflows/ai-review.yml` へ同観点をブロッカー基準として追記
- [x] `docs/audits/2026-11-29-sdd-ddd-ac-granularity-audit.md` および本計画書を作成
- [x] `server/src/domains/browser/launch-args.ts:17` の禁止履歴コメント（`V0.8.0 実測準拠`）を削除し、「Why（PulseAudio ソケット到達に必要な不変条件）」のみへ書き換え
- [x] トピックブランチ `chore/sdd-ddd-ac-atomicity-guardrails` として PR 作成 → `npm run check && npm test && npm run build` 全 PASS 確認

### Phase 1: 仕様書 06・03 の肥大 AC 分解とテスト追跡性回復（振る舞い不変）
**対象**:
- `docs/specs/06-browser-input-cdp.md` **AC-01**（1,039 文字・9 要件）→ 以下を目安に独立 AC へ分解（既存番号の意味を壊さないよう新番号採番 or 明確な対応表を PR 本文へ記載）:
  - Chrome 起動フラグ・禁止 GPU フラグ排除・ホーム URL・LOCALE 整合
  - VAAPI `render-node-override` / `--ignore-gpu-blocklist` / `LIBVA_DRIVER_NAME` 伝播
  - ブラウザバイナリ 4 候補実行時検出・起動耐性フラグ
  - PulseAudio 専用ソケット・`PULSE_SINK`・削除済みオプション排除
  - 単一スクリプト注入による H.264 強制（`MediaSource.isTypeSupported`）
- `docs/specs/06-browser-input-cdp.md` **AC-07**（368 文字）→ 「YouTube フルスクリーン保護・SPA 解除」と「CDP イベント即時ページ同期」へ分離
- `docs/specs/03-streaming-transport.md` **AC-03**（585 文字・6 要件）→ 「25〜30 秒無欠落復旧」「低排水リンク認識パラメータ切替」「確認済み PTS 基準の未消費占有率算出と `streamEpoch` リセット」「85% Hold 発動〜10% 排水再開」へ分離
- `docs/specs/03-streaming-transport.md` **AC-06**（554 文字）→ 状態遷移の不変条件を関心単位（`LIVE` 輻輳非遷移・`INTERACTIVE` タイムアウト・`BUFFER_HOLD` 生成停止/送出継続・`STANDBY` 全抑止）へ整理
- `docs/specs/03-streaming-transport.md` **AC-07**（332 文字）→ 「WS URL の同一 origin 導出」に限定し、`location` アクセッサプロパティ耐性条項を独立 AC へ分離

**採番方式（オーナー承認済み）**: 既存 AC 番号の意味は変更せず、分解で生じる新 AC は各仕様書の現行最大番号の後ろへ新採番する。旧 AC → 新 AC の対応表を PR 本文へ記載し要件保存を証明する。

**チェックリスト**:
- [x] 分解後の全 AC が「1 Given / 1 When / 1 Then・目安 300 文字以内・独立シナリオ 2 件以内」を満たすこと
- [x] `server/test/unit/browser-domain.test.ts`（1,434 行）および `server/test/unit/streaming-engine.test.ts`（745 行）の `describe` を 1 AC = 1 `describe` へ再編成し、必要に応じてドメイン観点別ファイルへ分割
- [x] 要件の欠落・追加がないことを PR 本文の「旧 AC → 新 AC 対応表」で証明

### Phase 2: 仕様書 04・07 の肥大 AC 整理と UI / 再生テストの 1:1 化（振る舞い不変）
**対象**:
- `docs/specs/04-client-playback-avsync.md` **AC-03**（382 文字）→ 「LIVE/CATCHUP キュー分離」「音声アンダーラン保護・Opus 再送冪等・完了イベント自己持続供給」「UI 全域ポインタ解禁」へ分離
- `docs/specs/04-client-playback-avsync.md` **AC-06** → 「strict 1x ペーシング（実 PTS 間隔維持）」と「PLL マイクロ同期（45ms デッドバンド・±0.75ms 追従）」へ分離
- `docs/specs/07-ui-hud-settings.md` **AC-06**（400 文字）→ 選択肢コントロールのタッチ専用ピッカー統一を振る舞い単位へ分離
- `docs/specs/07-ui-hud-settings.md` **AC-09**（315 文字）→ VAAPI custom 詳細編集の契約に限定し残りを独立 AC へ分離
- `client/test/playback-avsync.test.ts`（1,786 行）を責務別テストファイル（例: `video-decode-epoch.test.ts`, `audio-jitter-unlock.test.ts`, `avsync-pll-pacing.test.ts`）へ分割し、各 `describe` を単一 AC へ紐付け
- `client/test/ui-hud.test.ts`・`ui-pin-auth.test.ts`・`ui-settings-modal.test.ts` に複製されている `describe("仕様 07 AC-07A〜C/08/09 ...")` を、各ファイルが実際に検証する単一 AC ごとの `describe` へ修正

**チェックリスト**:
- [x] 全テストファイルで複数 AC 束ね `describe` が 0 件であること
- [x] `npm run check && npm test && npm run build` 全 PASS

### Phase 2C: 仕様書 01・05・10 の肥大 AC 整理（振る舞い不変）

計画 002 策定後の再スキャンで検出された基準超 AC（オーナー裁定: 全量編入）を対象化する。

**対象**:
- `docs/specs/01-auth-security.md` **AC-07**（403 文字・静的フロントエンドの公開配信）
- `docs/specs/01-auth-security.md` **AC-08**（378 文字・認証フレームの単一送信とサーバー側冪等）
- `docs/specs/05-encoder-gpu.md` **AC-01**（307 文字・マルチ GPU 優先順位と固定モード）
- `docs/specs/10-power-lifecycle.md` **AC-01**（333 文字・単一電源制御 API による状態一貫性）
- `docs/specs/10-power-lifecycle.md` **AC-03**（339 文字・Hold 中の手動停止・4009 奪取・操作/リセット・`LIVE` 転落時の安全遷移）

**チェックリスト**:
- [x] 分解後の全 AC が「1 Given / 1 When / 1 Then・目安 300 文字以内・独立シナリオ 2 件以内」を満たすこと（採番方式は Phase 1 と同一）
- [x] 対応テストの `describe` を 1 AC = 1 ブロックへ再編成し、旧→新対応表で要件保存を証明
- [x] `npm run check && npm test && npm run build` 全 PASS

### Phase 3: フル DDD トラック `docs/domain/` 整備（コード分割の前提設計）
`docs/domain/_template.md` に従い、肥大コンテキストのドメインモデル文書を先に作成しオーナー承認を得る。

- [x] `docs/domain/client-state.md`: `AppStore`（1,615 行）の責務境界・スライス分割案・タイマー所有権・外部公開契約を定義
- [x] `docs/domain/client-media.md`: `AudioPlayer` の明示的ライフサイクル状態機械（7 boolean 廃止案）と `PlaybackController` の責務分割を定義
- [x] `docs/domain/streaming.md`: `StreamingController` と `app/coordinator.ts` の境界（どこまでがドメイン責務でどこからが配線か）を定義

### Phase 4: `client/src/state/app-store.ts`（1,615 行）の責務分割（振る舞い不変）
Phase 3 の `docs/domain/client-state.md` に基づき、外部公開インターフェースを維持したまま内部を 400 行以下のモジュールへ分割する。

**分割案（Phase 3 `docs/domain/client-state.md` で最終確定・オーナー承認済み）**:
- `client/src/state/app-store.ts`: 状態コンテナ・購読・単一 `dispatch`・スライス配線・公開ファサードのみ
- `client/src/state/app-state.ts`: `AppState` / `AppAction` / 純粋 reducer / HUD 純粋セレクタと定数
- `client/src/state/slice-auth-session.ts`: セットアップ・PIN 認証・再認証・4000/4009 遷移・リロード再接続
- `client/src/state/slice-ws-frames.ts`: WS バイナリ受信ディスパッチ・制御フレーム送出・role ゲート
- `client/src/state/slice-settings-sync.ts`: 設定保存・FPS/ビットレートデバウンス・ヘルス/メトリクス API
- `client/src/state/slice-power-commands.ts`: stream reset・スリープ/復帰・ブラウザ再起動とデバウンス
- `client/src/state/slice-hud-presentation.ts`: ドロワー/モーダル排他・自動減光・PING ティッカー・オーバーレイヘルス監視（世代カウンタ）
- `client/src/state/store-kernel.ts`: スライス間共有の狭い内部 Port 契約（`AppStore` が実装）

**チェックリスト**:
- [x] 分割後の全ファイルが 450 行以下であること
- [x] 既存の `client/test/ui-*.test.ts`・`auth-frame-single-send.test.ts`・`ws-url-derivation.test.ts` が無修正で全 PASS すること

### Phase 5: `audio-player.ts` の状態明確化と `coordinator.ts` の薄型化（振る舞い不変）
Phase 3 の設計に基づき、以下を個別に実施する（規模が大きければ 5A / 5B に PR 分割）。

- [x] **5A (`client/src/media/audio-player.ts`)**: 7 個の独立 boolean フィールドを排他的ライフサイクル状態（例: `UNCONFIGURED | READY | PLAYING | HOLDING_FOR_VIDEO | MUTED | DISPOSED`）と最小限の設定値へ整理し、スケジューリング純粋計算を分離
- [x] **5B (`server/src/app/coordinator.ts`)**: 821 行のうちドメイン判断（Hold 遷移条件・WS バイナリ種別ごとの処理等）を該当ドメイン／薄いハンドラモジュールへ委譲し、配線層を 400 行以下へスリム化

### Phase 5C: `server/src/domains/streaming/streaming-controller.ts`（723 行）の責務分割（振る舞い不変）
Phase 3 `docs/domain/streaming.md` §1/§4 に基づき、集約ルートを薄い facade + 域内スライスへ整理する（裁定 5〜7 は 2026-11-29 追記・§7 確定済み）。`StreamingControlPort` 公開 API、`domains/streaming/index.ts` バレル、全テストは無変更。

**分割案（オーナー承認済み 2026-11-29）**:
- `streaming-controller.ts`: 集約ルート（`StreamingState` 唯一保持、単一遷移関数 effects 実行シェル、`interactionTimer`、`dispose` / `clearBufferAndQueues` の固定順序 fan-out、スライス配線）
- `streaming-kernel.ts`: スライス間狭い中介契約 `ControllerCore` + `ClientBufferSnapshot` / `toPrimaryPlaybackMode`
- `slice-ingest.ts`: メディア投入とキュー選択・LIVE GOP ドロップ分岐
- `slice-feedback.ts`: PRIMARY フィードバックと占有率評価。`lastClientBuffers` 唯一所有（裁定 7）
- `slice-join-catchup.ts`: セッション参加配送と CATCHUP 排水
- `slice-control-frames.ts`: 制御フレーム生成と配信セッション fan-out
- `hysteresis-registry.ts`: `socketHysteresis` Map と settings 購読の唯一所有（裁定 6）

**チェックリスト**:
- [x] 整形後に facade 400 行以下・全ファイル 450 行以下
- [x] テスト件数ベースライン一致（30 files / 197 tests）で全 PASS

### Phase 6: 計画外 500 行超 2 ファイルの分割（振る舞い不変・オーナー指示 2026-11-29）
§4 進捗確認（2026-11-29）で検出された、監査レポート列挙に漏れていた 2 ファイル。オーナー指示は「都合の良いタイミングで修正（忘却禁止）」。Phase 5 と同様にドメイン設計先行（必要なら `docs/domain/` 追記）で実施する。

**6A 分割案（オーナー承認済み 2026-11-29・PR #149）**: 純粋検証のため `docs/domain/` 不要（軽量トラックの機械分割）。barrel `shared/src/settings/index.ts` の re-export 経路は無変更。
- `validation.ts`: 公開 API の re-export ファサード（9 行）
- `validation-helpers.ts`: 型ガード・レンジ検証ヘルパー
- `validation-scalars.ts`: 単項目スカラー検証
- `validation-stream-update.ts`: `validateStreamUpdate` 本体（部分更新マージ検証）
- `validation-request.ts`: リクエスト検証と権限別マージ
- `settings-sanitize.ts`: 保存時サニタイズ

**6B 分割案（オーナー承認済み 2026-11-29・docs 先行 #150→実装 #151）**: 設計正典は `docs/domain/encoder.md` §7 裁定 1〜6。`EncoderControlPort` 公開 API、`domains/encoder/index.ts` バレル、`app/container.ts` 結線、全テストは無変更。
- `encoder-service.ts`: 集約ルート facade（ゲート 2 状態と寸法結果の単一所有、fan-out）
- `encoder-kernel.ts`: スライス間狭い中介契約 + `terminateEncoderProcess` 単一停止経路
- `encoder-plan.ts`: 寸法・fps 計画の純粋関数
- `encoder-timeline.ts`: `streamEpoch`・マスタークロック・`timelineCompMs` 単一所有（裁定 2）
- `encoder-backend-state.ts`: フォールバック梯子状態・プロブキャッシュ単一所有（裁定 3）
- `video-encoder-process.ts` / `audio-encoder-process.ts`: V/A プロセス寿命の単一所有（裁定 4）

**チェックリスト**:
- [x] **6A (`shared/src/settings/validation.ts`、788 行)**: 設定項目群ごとの検証スライスへ分割（純粋検証のため `shared/test/` で振る舞い不変を検証）
- [x] **6B (`server/src/domains/encoder/encoder-service.ts`、741 行)**: エンコーダ起動・タイムライン・プローブ等の責務単位へ分割（`PowerEncoderPort` 公開契約不変）
- [x] 整形後に facade 400 行以下・全ファイル 450 行以下（自主目標。計画基準の 500 行以下を内包。実測最大 341 行）
- [x] テスト件数ベースライン一致（30 files / 197 tests）で全 PASS

### Phase 7: §4 進捗確認（2026-11-29・8ccfa53）で検出された残存 500 行超 8 ファイルの分割

行数は 8ccfa53 で wc -l 再実測した値を正典とする（テストベースライン 30 files / 197 tests PASS 実測済み）。Phase 6 と同一手順: Plan-First → 対象別トラック判定 → 1 対象 = 1 PR（7A〜7H、純粋度順）→ biome 整形後 facade ≤400・全ファイル ≤450（計画基準 500 を内包）→ テスト無変更・30/197 件数一致。

**オーナー裁定（2026-11-29）**:
- **裁定 P7-1（7H）**: `shared/src/state/streaming-fsm.ts`（567 行）は案 A のファイル分割を採用。単一入口 `transitionStreamingState` と状態別遷移ヘルパー全てを同一ファイル（`streaming-fsm-transition.ts`）へ集約したまま、型とセレクタを分離し、re-export ファサードで元 import 経路を維持する。AGENTS.md §3.1 の単一純粋遷移関数不変は関数レベルの不変でありファイルレベルではないため、本分割は不変条件と両立する。
- **裁定 P7-2（7G）**: `client/src/media/playback-controller.ts` の `isPrimaryAuthority` boolean を排他的ユニオンへ統合する作業を 7G の範囲に含める。本裁定は §1「振る舞い不変」に対するオーナー裁定による例外（7G のみ）であり、仕様 04 の AC 先行更新（docs 先行）を必須とする。設計裁定の正典は `docs/domain/client-media.md` §7 に記録する。

**7A 分割案**: 純粋 encode/decode のみ・可変状態 0（6A と同一の機械分割、軽量トラック）。barrel `protocol/index.ts` と全テストは無変更。
- `control-codec.ts`: 公開 API の re-export ファサード（〜15 行）
- `codec-guards.ts`: 型ガード・検証 Set・テキスト符号化ヘルパー（〜140 行）
- `codec-asserts.ts`: 制御メッセージ・メトリクス・テレメトリの assertValid\*（〜260 行）
- `codec-frames.ts`: frame 12 種の encode/decode + terminal close code / reconnect delay（〜150 行）

**7B 分割案**: 純粋関数分離 + engine スライス化（軽量・機械）。
- `touch-mapping.ts`: 純粋 `mapCanvasPointToStream` と clamp / encodePressure + 純粋型（〜135 行）
- `touch-input-engine.ts`: `TouchInputEngine`（状態 4 フィールド単一所有のまま）（〜240 行）
- `touch-processor.ts`: DOM 付着シェル `TouchInputProcessor` + 元経路の re-export（〜160 行）。`input-touch.test.ts` 無変更

**7C 分割案**: 純粋解析と描画の分離（軽量）。`<video>` 禁止・`desynchronized` 不変条件は guardrail テストがスライス先でも検査する。
- `avcc-parse.ts`: `parseAvccConfigRecord`・codec 文字列生成・probe 候補生成・`VIDEO_DECODER_CONSTANTS`（〜230 行）
- `video-decoder-pipeline.ts`: `VideoDecoderPipeline`（復旧タイマー含む、〜290 行）
- `canvas-renderer.ts`: `Canvas2DRenderer`（〜55 行）
- `video-decoder.ts`: 元経路の re-export ファサード（参照元 playback-controller・barrel 無変更）

**7D 分割案**: HUD 表示領域別スライス（軽量）。HudBarView シェルが 6 可変フィールドを単一所有。タッチオンリー制約（hover / keydown 新設禁止）厳守。テストは ui-harness 経由で無変更。
- keyboard drawer（〜90 行）/ favorites drawer + 追加処理（〜120 行）/ youtube form + signal badge（〜90 行）
- `hud-bar-view.ts`: シェル + 共有 toast / ドロワー開閉（〜300 行）

**7E 分割案**: 認証スライス分離（軽量。読了後に再判定可）。サービス本体が可変 2 フィールドと `tokenLastRole` Map を単一所有し、仕様 02 のロール不変（配信権威排他）は統合テストで担保する。
- `session-authenticate.ts`: authenticatePrimaryPin / authenticateSecondaryPin / authenticateToken（〜290 行、ロール判定はサービス側セレクタ経由）
- `session-service.ts`: grace・昇格・epoch・ロール制御（〜250 行）

**7F 分割案**: フル DDD（`docs/domain/browser.md` §7 裁定先行）。Phase 6B の kernel 狭契約 + 単一停止経路パターンを準用する。Xvfb 起動引数保護が launch-args 側へ集約済みであることは確認済み。
- `browser-kernel.ts`: スライス間狭い中介契約 + 単一プロセス停止経路
- `browser-processes.ts`: pulse / xvfb / openbox / chrome プロセス寿命の単一所有 + Chrome バイナリ解決
- `browser-cdp.ts`: CDP 接続・再接続・クラッシュ再起動スライス
- `browser-page-monitor.ts`: ページ監視タイマー・pageInfo ポーリングスライス
- `browser-service.ts`: facade（started / stopping / restarting と全タイマーの単一所有、〜350 行）

**7G 分割案**: フル DDD（`docs/domain/client-media.md` §7 + 仕様 04 AC 先行更新）。裁定 P7-2 に従い `isPrimaryAuthority` の排他的ユニオン統合を含む。構造分割は facade + sync-step + feedback の 3 分割とし、await 段数不変（有限 microtask 窓の罠）を厳守する。
- `playback-controller.ts`: 集約ルート facade（可変状態の単一所有、〜400 行）
- `playback-sync-step.ts`: runSyncStep / stepDirectLowLatency / stepMasterClockSync / renderQueuedFrame（〜210 行）
- `playback-feedback.ts`: sendFeedbackIfDue + feedback タイマー管理（〜110 行）

**7H 分割案**: 裁定 P7-1 確定済みの機械分割（軽量）。`shared/test/streaming-fsm.test.ts` と barrel・import 元は無変更。
- `streaming-fsm-types.ts`: 状態・イベント・副作用の型 + 定数（〜105 行）
- `streaming-fsm-transition.ts`: activateSessionState + 状態別遷移ヘルパー 6 個 + assertNever + createInitial + 単一入口 `transitionStreamingState`（〜355 行）
- `streaming-fsm-selectors.ts`: セレクタ 6 個 + HUD プロジェクション（〜95 行）
- `streaming-fsm.ts`: 元経路の re-export ファサード（〜10 行）

**共通 DoD**: biome 整形後 facade ≤400・全ファイル ≤450、テスト無変更・30/197 件数一致（7G は裁定 P7-2 により件数が増え得るため仕様 04 の AC 番号で追跡）、文字列・数値リテラル multiset 突合、await 段数不変、秘匿・簡体字 HARD scan 0。

**観測事項（対象外）**: `server/src/domains/browser/page-scripts.ts`（454 行）は計画基準 500 以下だが自主目標 450 を僅少超過。次回の §4 確認時に自動捕捉されるため個別追記しない。

**チェックリスト**:
- [x] **7A（`shared/src/protocol/control-codec.ts`、536 行）**: guards / asserts / frames スライスへ分割（re-export ファサード・barrel 不変）→ PR #153
- [x] **7B（`client/src/input/touch-processor.ts`、532 行）**: mapping 純粋分離 + engine / DOM シェル分割 → PR #154
- [x] **7C（`client/src/media/video-decoder.ts`、545 行）**: avcc 解析 / pipeline / renderer 分割（車載不変条件は guardrail で担保）→ PR #155
- [x] **7D（`client/src/ui/views/hud-bar-view.ts`、558 行）**: HUD 表示領域別スライス（タッチオンリー制約厳守）→ PR #156
- [x] **7E（`server/src/domains/session/session-service.ts`、613 行）**: 認証スライス分離（ロール不変は統合テストで担保）→ PR #157
- [x] **7F（`server/src/domains/browser/browser-service.ts`、651 行）**: docs/domain/browser.md §7 先行（docs PR #158）→ プロセス寿命 / CDP / ページ監視へ分割（実装 PR #159）
- [x] **7G（`client/src/media/playback-controller.ts`、753 行）**: docs/domain/client-media.md §7 + 仕様 04 AC-11/AC-12 先行（docs PR #160）→ boolean→ユニオン統合 + facade / sync-step / feedback / frame-intake / streaming-shell / stats の 7 スライス分割（実装 PR #161、追加スライスは裁定 8）
- [x] **7H（`shared/src/state/streaming-fsm.ts`、567 行）**: 裁定 P7-1 に従い types / transition / selectors へ分割（単一入口不変）→ PR #162
- [x] 整形後に facade 400 行以下・全ファイル 450 行以下（分割対象の実測最大: facade 396 行 = 7G、スライス 379 行 = 7H-transition）
- [x] テスト件数ベースライン一致で全 PASS（7A〜7F・7H は 30 files / 197 tests の無変更一致。7G のみ裁定 P7-2 により 31 files / 199 tests へ増加し、増分は仕様 04 AC-11 / AC-12 の 2 describe に限定される）

**Phase 7 完了記録（2026-11-30、09aebad で機械検証）**: 8 対象すべてマージ済み。`restart/v2` の `09aebad` で `npm run check` / `npm test`（31 files / 199 tests）/ `npm run build` 全 exit 0、500 行超ファイルゼロ（実測最大は対象外の `page-scripts.ts` 454 行で計画基準内）、追加行の秘匿・簡体字 HARD scan 0 を実測。各 PR でリテラル multiset 突合と公開 export 集合一致を機械検証した。

---

## 4. 進捗確認コマンド（各 Phase 完了時に実行）

```bash
# 1. 品質ゲート（必須）
npm run check && npm test && npm run build

# 2. 500行超ファイルの残存確認
wc -l shared/src/**/*.ts server/src/**/*.ts client/src/**/*.ts 2>/dev/null | sort -rn | head -n 15

# 3. AC 文字数・連結数の簡易確認（300文字超 AC の抽出）
python3 -c '
import glob, re
for f in sorted(glob.glob("docs/specs/[0-9]*.md")):
    txt = open(f).read()
    m = re.search(r"^## 5\..*?(?=^## 6\.|\Z)", txt, re.M | re.S)
    for title, body in re.findall(r"^- \*\*(AC-[0-9A-Z]+[^*]*)\*\*:?(.*?)(?=^- \*\*AC-|\Z)", m.group(0) if m else "", re.M | re.S):
        if len(body.strip()) > 300:
            print(f"{len(body.strip()):4d} chars | {f} | {title.strip()}")
'
```
