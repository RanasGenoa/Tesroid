# SDD / DDD 運用監査レポート（`restart/v2` @ `99e5b4c`）

> 監査日: 2026-11-29
> 監査対象: `origin/restart/v2`（`99e5b4c` — PR #138 統合済み断面）
> 関連改善計画: [`docs/plans/002-sdd-ddd-ac-remediation.md`](../plans/002-sdd-ddd-ac-remediation.md)

## 1. エグゼクティブサマリー

`restart/v2` は Port 境界の厳守、古典派 TDD（`vi.mock` ゼロ）、単一純粋遷移関数 `transitionStreamingState` といった **DDD / TDD の構造的土台は非常に高い水準で維持** されている。

一方で、V0.8.0 パリティ復元（PR #129〜#138）に伴う機能拡充の過程で、以下の 3 点に明確な構造劣化が認められた。

1. **仕様書 `AC-X` のコンテナ化（Critical）**: 数行の 1 AC へ 5〜9 個の独立要件が `／`・`And` で追記され続け、AC が「検証可能な受け入れ条件」から「機能カテゴリーのラベル」へ変質している。
2. **God File 化と責務集中（High）**: `client/src/state/app-store.ts`（1,615 行）を筆頭に、単一ファイル・単一クラスへ異種責務が集中し、直交状態の組み合わせ漏れ（PR #129〜#134 の AI レビューブロッカー群）を引き起こしている。
3. **フル DDD トラックの手続漏れ（High）**: `AGENTS.md §6.1` で大型変更時の作成を必須としている `docs/domain/<context>.md` が 0 件（`_template.md` のみ）のまま運用されている。

## 2. 規模メトリクス（実測値）

| 区分 | ファイル数 | 総行数 | 備考 |
| :--- | ---: | ---: | :--- |
| 仕様書（`docs/specs/01〜10`） | 10 | 1,186 | 全 63 AC |
| ドメインモデル（`docs/domain/`） | 0 | 0 | `_template.md` のみ |
| 実装コード（`shared/` `server/` `client/`） | 130 | 25,812 | TS / CSS |
| テストコード（`*test*.ts`） | 32 | 14,637 | `vi.mock` / `vi.spyOn` は 0 件 |

## 3. 健全に機能している領域（維持すべき強み）

- **依存方向と Port 境界**: `server/src/domains/*` から `infra` への参照は `Clock` / `ProcessRunner` / `ManagedProcess` / `TimerHandle` 等の抽象型（`import type`）に限定され、他ドメイン参照も `../<domain>/ports.js` の公開契約のみを経由している。
- **古典派 TDD の徹底**: 全 32 テストファイル（14,637 行）において `vi.mock()`・`vi.spyOn()` の使用は **0 件**。Port Fake と決定論的 `Clock` による外部観測可能な振る舞いテストが一貫している。
- **コメント衛生**: `src/` 配下での禁止経緯コメントは `server/src/domains/browser/launch-args.ts:17` の 1 件のみ（ほぼクリーン）。
- **コアドメイン FSM**: `StreamingState`（`STANDBY` / `INTERACTIVE` / `LIVE` / `CATCHUP` / `BUFFER_HOLD`）は判別ユニオン＋単一遷移関数へ集約されている。

## 4. 検出された課題とエビデンス

### 4.1 【Critical】`AC-X` のコンテナ化（1 AC への要件詰め込み）

`AGENTS.md §3.3` と AI レビューが「対応 AC のない変更は FAIL」を強制する一方、**AC の粒度上限（原子性）のルールが存在しなかった** ため、新要件を既存 AC にぶら下げる挙動が定着した。

| 対象仕様書・AC | 行数 / 文字数 | 連結数（`／`・`And`） | 1 AC に詰め込まれている独立要件 |
| :--- | :---: | :---: | :--- |
| `06-browser-input-cdp.md` **AC-01** | 5 行 / **1,039 文字** | `／`×4, `And`×2 | ①禁止 GPU フラグ排除 ②ホーム URL 解決 ③`LOCALE`/`--accept-lang` ④VAAPI `render-node-override` & blocklist 解除 ⑤PulseAudio ソケット・`PULSE_SINK`・削除済みオプション排除 ⑥`LIBVA_DRIVER_NAME` 伝播 ⑦起動耐性フラグ 4 種 ⑧バイナリ 4 候補検出 ⑨H.264 強制スクリプト注入（計 9 要件） |
| `03-streaming-transport.md` **AC-03** | 3 行 / **585 文字** | `／`×5 | ①25〜30 秒無欠落復旧 ②低排水リンク認識パラメータ切替 ③確認済み PTS 未受信時占有率 0 ④LIVE GOP スキップ時の音声進行整合 ⑤`streamEpoch` 更新時基準点リセット ⑥85% Hold 発動〜10% 排水自動再開（計 6 要件） |
| `03-streaming-transport.md` **AC-06** | 3 行 / **554 文字** | `／`×4 | 全 5 状態（`STANDBY` / `INTERACTIVE` / `LIVE` / `CATCHUP` / `BUFFER_HOLD`）の遷移不変条件を一括圧縮 |
| `04-client-playback-avsync.md` **AC-03** | 4 行 / **382 文字** | `／`×3, `And`×1 | キュー分離・40ms 未満ジッタ保護・Opus 再送冪等・source 終了起点の自己持続音声供給・UI 全域ポインタ解禁を 1 AC に統合 |
| `06-browser-input-cdp.md` **AC-07** | 3 行 / **368 文字** | `／`×2 | YouTube フルスクリーンボタン保護・SPA 遷移時解除・CDP イベント即時ページ同期（異種ドメイン動作が同居） |

**テスト側への波及**:
- `client/test/playback-avsync.test.ts` は **1,786 行** に対して `it()` が 17 件（1 ケース平均 100 行超）、`server/test/unit/browser-domain.test.ts` は **1,434 行** に対して `it()` が 14 件と、テストケース自体が巨大シナリオ化している。
- `client/test/ui-hud.test.ts`・`ui-pin-auth.test.ts`・`ui-settings-modal.test.ts` の 3 ファイルすべてに `describe("仕様 07 AC-07A〜C/08/09 ...")` という複数 AC を束ねた同一見出しが複製されており、AC とテストの 1:1 追跡性が失われている。

### 4.2 【High】God File 化と責務集中

| ファイル | 行数 | 確認された構造的問題 |
| :--- | ---: | :--- |
| `client/src/state/app-store.ts` | **1,615** | 認証/PIN・セットアップ・設定 CRUD・お気に入り・HUD 自動減光・オーバーレイヘルス監視・WS バイナリ受信ディスパッチ・再生コントローラ同期・モーダル・トーストが 1 クラスに同居（タイマー系フィールド/メソッド 10 本、約 50 メソッド） |
| `server/src/app/coordinator.ts` | **821** | 薄い配線層であるべき `app/` にドメイン間制御分岐が集中 |
| `client/src/media/audio-player.ts` | **788** | `StreamingState` 外で独立 boolean フィールドが **7 個**（`configured`, `disposed`, `muted`, `holdForVideoBuffering`, `playing`, `needsDeclickFade`, `supported`）に増殖 |
| `client/src/media/playback-controller.ts` | **753** | 映像デコード制御・キュー選択・同期評価・テレメトリ収集が 1 クラスへ集中 |
| `server/src/domains/encoder/encoder-service.ts` | **741** | V/A 双方のプロセスライフサイクル・ウォッチドッグ・再起動・タイムライン補正が単一ファイルに集中 |
| `server/src/domains/streaming/streaming-controller.ts` | **723** | LIVE / CATCHUP / セカンダリ参加バックログ / Hold 制御が単一クラスに集中 |
| `server/src/domains/browser/browser-service.ts` | **651** | PulseAudio 自己修復・Chrome 起動・CDP 監視・プロセスツリー操作が単一ファイルに集中 |

直近 PR（#129〜#134）の AI レビューブロッカー修正（オーバーレイ健康ポーリングの世代カウンタ漏れ、PLL シフト累積、初期化スクリプト並列登録リーク、セカンダリバックログ一括送出の High 水位バイパス）は、いずれも **過密な単一クラス／過密な単一 AC 内で直交状態の相互作用が漏れ落ちた** 構造的帰結である。

### 4.3 【High】フル DDD トラックの `docs/domain/` 空運用

`AGENTS.md §6.1` は複数ドメイン跨ぎの大型変更で `docs/domain/<context>.md` の作成・更新を必須としているが、`docs/plans/001-v080-parity-restoration.md`（仕様 04/05/06/07 に跨る大型変更）の実施後も `docs/domain/` は `_template.md` のみで実体 0 件。コンテキスト内部の集約・責務境界を先に合意する工程がスキップされたことが 4.2 の肥大化に直結している。

### 4.4 【Medium】軽微な規約ドリフト

- `server/src/domains/browser/launch-args.ts:17`: 禁止対象の履歴コメント（`V0.8.0 実測準拠`）が残存。

## 5. 是正の基本方針

1. **規約・レビューゲートの先行強化（実施済み）**: `AGENTS.md`（§1・§3.1・§3.3・§6.1・§6.4）および `.github/workflows/ai-review.yml` へ「AC 原子性原則」「1 AC = 1 `describe`」「ファイル責務上限 400〜500 行」「フル DDD トラック時の `docs/domain/` ゲート」を明文化した。
2. **段階的・振る舞い不変での解消**: 具体的な実行手順・PR 分割・検証基準は [`docs/plans/002-sdd-ddd-ac-remediation.md`](../plans/002-sdd-ddd-ac-remediation.md) に定義する。
