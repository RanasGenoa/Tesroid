# ドメインモデル: 選択式トランスポート（`transport` / Plan 010）

<!-- 本書は DDD モデリング手続の合意記録であり、コードを含まない。要件の正典は docs/specs/03-streaming-transport.md・docs/specs/09-deploy-infra.md、層構造と Port 契約の正典は docs/architecture.md §2 にあり、本書はそれらに優先しない。 -->

## 1. コンテキスト定義とスコープ

- 責任:
  - 既存の多重化バイナリプロトコル（映像・音声・制御・タッチ・リサイズ・メトリクス・テレメトリ）を、**WebSocket（既定・100% セルフホスト）** と **WebRTC DataChannel（オプトイン）** の双方へ同一セマンティクスで送受信するトランスポートアダプタ境界および純粋プロトコル変換を提供する。
  - DataChannel のメッセージサイズ制約（SCTP 安全性）を満たす **16 KiB チャンク分割／再構成**、**クローズコード封筒（`1000` / `1008` / `4009` / `4401` 等の無欠落伝搬）**、および **WebRTC シグナリング状態機械（`transitionSignalingState`）** を `shared/src/transport/` に単一正典として集約する。
- スコープ外（明示的に上位・他コンテキストへ委譲するもの）:
  - `streamEpoch`・2 層バッファリング・`BUFFER_HOLD`・A/V 同期・セッション奪取・デバイス認証・設定保存のロジック（既存ドメインを変更せず流用する）。
  - 特定クラウド事業者固有のシグナリング Worker デプロイ手順や自動インストーラ（本家コアに含めず、Phase 3 にて薄い任意アドオンテンプレートとして分離する）。
- 対応ディレクトリ:
  - `shared/src/transport/`（純粋フレーム変換・クローズ封筒・単一遷移関数、ランタイム依存ゼロ）
  - `server/src/interfaces/transport/`（`SessionTransportPort` 実装アダプタ・Coordinator 結線）
  - `client/src/transport/`（`WsTransportPort` 実装の WebSocket / WebRTC アダプタ）

## 2. ユビキタス言語

| 業務用語 | コード上の英語名（正典） | 定義 | 禁止別名 |
| :--- | :--- | :--- | :--- |
| トランスポートモード | `TransportMode`（`"ws" \| "webrtc" \| "both"`） | サーバーの待ち受けトランスポート方式。既定値は `"ws"`（完全セルフホスト・外部サービス依存ゼロ） | `networkMode`, `protocolMode` |
| 媒体トランスポート Port | `SessionTransportPort` / `WsTransportPort` | サーバー・クライアント双方でバイト列送受信・送信バッファ残量取得・クローズコード付き切断を抽象化する契約 | `socketWrapper`, `rtcBridge` |
| DataChannel チャンクフレーミング | `encodeDataChannelFrames` / `DataChannelReassembler` | バイナリフレームを 8 バイトヘッダ付き最大 16 KiB チャンクへ分割・再構成する純粋コーデック | `fragmenter`, `packetSplitter` |
| クローズコード封筒 | `encodeTransportCloseFrame` / `decodeTransportCloseFrame` | DataChannel の標準 `close()` がアプリ層クローズコードを運べない制約を補い、`1008` / `4009` / `4401` 等を無欠落伝搬する専用フレーム | `disconnectReason` |
| シグナリング状態機械 | `SignalingState` / `transitionSignalingState` | `IDLE` / `OFFERING` / `ANSWERING` / `CONNECTED` / `RECONNECTING` / `CLOSED` の排他的判別ユニオンと単一純粋遷移関数 | `isConnecting` 等の bool 群 |

## 3. ドメインイベントとコマンド

| 名称 | 種別（command / event） | トリガー元 | 主なペイロード | 対象集約 | 既存 FSM への集約可否 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| バイナリフレーム送信 | command | `StreamingService` / `AppStore` | `Uint8Array`（既存多重化フレーム） | `WebRtcDataChannelAdapter` / `WebRtcClientTransport` | 不可（トランスポート境界のエンコード処理） |
| チャンク受信・再構成 | event | DataChannel `onmessage` | `Uint8Array` チャンク | `DataChannelReassembler` | 不可（受信境界の純粋再構成） |
| クローズコード付き切断 | command | `SessionService` / `AppStore` | `code: WsCloseCode`, `reason?: string` | 両アダプタ | 不可（終了コード伝搬のため封筒を先行送信） |
| シグナリング状態遷移 | event | オファー開始・受信・チャネル開通・切断・再試行タイマー・終了要求 | `SignalingEvent` | `webrtc-signaling-fsm` | 必須（`transitionSignalingState` 単一純粋遷移関数に集約） |

## 4. 集約と不変条件

### 集約: DataChannel 再構成器（`DataChannelReassembler`）

- 責務: 受信した 8 バイトヘッダ付きチャンクをメッセージ単位へ復元し、過大・破損入力によるメモリ枯渇（DoS）を構造的に遮断する。
- 不変条件:
  1. すべてのチャンクは先頭マジック `0xDC`・有効フラグ（`0x01=DATA` / `0x02=CLOSE`）・`totalChunks >= 1`・`chunkIndex < totalChunks` を満たすこと。違反時は `{ kind: "invalid" }` を返し、上位へ不正データを渡さない。
  2. 再構成後の合計バイト数は `DC_MAX_MESSAGE_BYTES`（`8 MiB`）を超過してはならない。
  3. 同時滞留（未完了）メッセージ数は `DC_MAX_INFLIGHT_MESSAGES`（`8`）を上限とし、超過時は最古の未完了エントリを退避する。
  4. 同一 `messageId` で異なる `totalChunks` を受信した場合は矛盾フレームとして破棄し `{ kind: "invalid" }` を返す。

### 集約: シグナリング状態機械（`SignalingState`）

- 責務: WebRTC 接続確立・再接続・終端閉鎖の排他的なライフサイクル状態を単一遷移関数 `transitionSignalingState(state, event)` で管理する。
- 不変条件:
  1. 状態は独立 boolean フラグ群へ分解せず、`SignalingState` 判別ユニオンのみで保持する。
  2. `CLOSED` は吸収終端状態であり、`CLOSED` に対するいかなる後続イベントも `CLOSED` へ留まり副作用を発生させない。
  3. `assertNever` により全状態・全イベントの網羅性をコンパイル時に強制する。

### 集約: サーバー側 PeerConnection レジストリ（`WebRtcPeerRegistry` / Phase 2）

- 責務: `POST /api/webrtc/signal` 経由で生成されたサーバー側 `WebRtcPeerPort` インスタンスのライフサイクルを一元管理し、DoS および UDP ソケットリークを防止する。
- 不変条件:
  1. 受信 Offer SDP は最大 `64 KiB`（`65,536` bytes）かつ有効な `{ type: "offer", sdp: string }` 形式に限定し、超過・不正入力は HTTP `400` で拒否する。
  2. 同時アクティブ（ハンドシェイク中および接続中）PeerConnection 数は上限 **`8`** とし、超過時は HTTP `503` で拒否する。
  3. Offer 受理から **`15,000 ms`** 以内に DataChannel が `open` しない場合は自動的に `close()` して破棄する。
  4. DataChannel は既存多重化プロトコルの信頼・順序保証を保つため **`ordered: true`**（再送制限なし）で運用する。
  5. サーバー終了（Fastify `onClose` / `container.dispose()`）時に残存する全 PeerConnection を確実に `close()` し、ソケットリークを残さない。

### 全体不変条件（アーキテクチャ境界）

1. **既定 WebSocket・100% セルフホスト不変**: `TRANSPORT_MODE` 未指定時は常に `"ws"` となり、`/api/webrtc/signal` は未登録（`404`）、外部クラウド・追加ポート・追加依存を一切要求しない。
2. **コアドメイン非汚染**: `server/src/domains/*` および `client/src/media` / `client/src/ui` に WebRTC 固有の分岐を持ち込まない。
3. **クロスプラットフォーム互換**: Windows（Docker Desktop）・NAS GUI・Linux（`x86_64`）のいずれでも同一のコンテナイメージと環境変数で動作し、ネイティブ C++ アドオンビルドを必須化しない（Phase 2 では Pure TypeScript 実装 `werift` を `WebRtcPeerPort` 配下の単一ファイル `werift-peer-adapter.ts` へ隔離採用する）。
4. **未承認端末への SDP 非返却と完全 BYO 原則**: `deviceGate` 有効時は未承認端末をシグナリング実行前に HTTP `401` で遮断し ICE candidate（自宅 IP）を返却しない。また認証情報（`username`/`credential`）を含む ICE サーバー設定は認証前公開の `GET /api/status` へ露出しない。公式の共有リレー／共有 TURN サーバーは提供せず、外部経路は常に利用者自身の BYO（Bring Your Own）構成に限定する。

## 5. 値オブジェクトと公開契約

| 名称 | 形式 / 定数 | 正典配置 |
| :--- | :--- | :--- |
| `DC_FRAME_MAGIC` | `0xDC` | `shared/src/transport/dc-framing.ts` |
| `DC_HEADER_BYTES` | `8`（`magic:u8`, `flags:u8`, `messageId:u16BE`, `chunkIndex:u16BE`, `totalChunks:u16BE`） | `shared/src/transport/dc-framing.ts` |
| `DC_DEFAULT_MAX_CHUNK_PAYLOAD` | `16,384` bytes（16 KiB） | `shared/src/transport/dc-framing.ts` |
| `DC_MAX_MESSAGE_BYTES` | `8,388,608` bytes（8 MiB） | `shared/src/transport/dc-framing.ts` |
| `DC_MAX_INFLIGHT_MESSAGES` | `8` | `shared/src/transport/dc-framing.ts` |
| `TRANSPORT_MODES` | `["ws", "webrtc", "both"] as const` | `server/src/infra/env.ts` |
| `WEBRTC_SIGNALING_LIMITS` | `maxOfferSdpBytes = 65_536` / `maxConcurrentPeers = 8` / `handshakeTimeoutMs = 15_000` / `iceGatheringTimeoutMs = 3_000` / `dataChannelLabel = "tesroid"` | `shared/src/transport/webrtc-signaling-limits.ts` |

## 6. 他のコンテキストとの関係

| 相手コンテキスト | 方向 | 契約 | architecture.md §2.3 対応行 |
| :--- | :--- | :--- | :--- |
| `server/app`（`Coordinator`） | アダプタ → `app` | `handleWsOpen(SessionTransportPort)` / `handleWsBinaryMessage` / `handleWsClose` | §1.3 / §2.1（`interfaces` → `app`） |
| `server/domains/session`・`streaming` | `app` 経由（直参照なし） | `SessionTransportPort`（`sendBinary` / `getBufferedAmount` / `close`） | §2.1 / §2.3 |
| `client/state`（`AppStore`） | `state` → `transport` | `WsTransportPort`（`connect` / `sendBinary` / `disconnect` / `getStatus`） | §2.1 |

## 7. 未決事項

- Phase 2（同一オリジン実 WebRTC 疎通）での `werift` 負荷実測（2.0 Mbps / 60 fps・5〜10 分連続、WS 比 CPU 差分 +15%pt 以内・メモリリークなし・`|avSyncDriftMs| <= 60ms`）。基準を満たさない場合は `WebRtcPeerPort` 配下の `werift-peer-adapter.ts` のみ `node-datachannel` 等へ差し替えを検討する。
- Phase 3（外部リレー連携）での任意アドオン（シグナリング Worker テンプレート）の認証連携契約（Fastify `app.inject()` RPC 転送の最小 API 範囲確定、P2P 優先 `iceTransportPolicy: "all"` と BYO-TURN フォールバック）。
