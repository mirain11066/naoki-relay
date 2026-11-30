# naoki-relay

ゲーム「ナオキズアドベンチャー」のオンライン対戦（マルチバーサス）用 WebSocket 中継サーバーです。

役割は「部屋（ルーム）単位のメッセージ中継」のみで、ゲームロジックは持ちません。状態同期はクライアント同士がメッセージでやり取りします。依存は `ws` のみ、Node.js 18 以上で動きます。

対戦方式は2つあります。

- **ルームマッチ**: ルームコードを決めて部屋を作る／入る（知り合い同士の対戦向け）
- **ランダムマッチ**: 待機キューに入り、2人揃ったら自動で部屋が組まれる（相手を探す対戦向け）

## ローカルでの動かし方

```bash
npm install
npm start          # ポート 8080（環境変数 PORT で変更可）
```

検証用テスト（サーバーを起動した状態で別ターミナルから実行）:

```bash
npm test           # ルームマッチの検証（部屋作成→参加→双方向リレー→切断通知）
npm run test:match # ランダムマッチの検証（キュー→マッチ成立→リレー→キャンセル・切断の掃除）
```

ヘルスチェック: `GET /` または `GET /health` に HTTP 200 で `{"ok":true,...}` を返します（現在の部屋数・キュー人数つき）。無料ホスティングの死活確認に使えます。

## デプロイ手順（Render 無料枠・第一候補）

1. このフォルダを GitHub リポジトリに push します。
2. Render（https://render.com）にサインアップし、ダッシュボードで **New → Blueprint** を選び、リポジトリを指定します。同梱の `render.yaml`（Free プラン、build: `npm install`、start: `npm start`）が読み込まれます。
   - Blueprint を使わない場合は **New → Web Service** でリポジトリを選び、Plan = **Free**、Build Command = `npm install`、Start Command = `npm start` と手動で設定しても同じです。
3. デプロイが終わると、ゲーム側が接続する URL は次の形になります。

   ```
   wss://<サービス名>.onrender.com
   ```

   （例: サービス名が `naoki-relay` なら `wss://naoki-relay.onrender.com`）

注意: Render 無料枠は無通信が続くとスリープし、次の接続で起動待ち（数十秒）が発生します。対戦前に一度 `https://<サービス名>.onrender.com/` へアクセスして起こしておくとスムーズです。

### 代替: Fly.io

`Dockerfile` と `fly.toml` を同梱しています（`fly launch` / `fly deploy`）。ただし Fly.io は無料枠ではなく従量課金の小額マシンになるため、使う場合は Fly 側の料金条件を確認してください。第一候補は Render 無料枠です。

## プロトコル

接続先: `wss://<ホスト>`（ローカルでは `ws://127.0.0.1:8080`）。全メッセージは JSON です。

接続すると、サーバーからまず次のメッセージが届きます。

```json
{ "type": "welcome", "peerId": "p1" }
```

`peerId` は接続ごとにサーバーが割り振る自分の ID です。

### 共通

| 方向 | 形式 | 説明 |
|---|---|---|
| C→S | `{ "type": "ping" }` | 疎通確認。サーバーが `{ "type": "pong" }` を返す |
| C→S | `{ "type": "relay", "payload": <自由形式> }` | 同じ部屋の相手へそのまま転送される。`payload` の中身はゲーム側の自由形式（位置・攻撃・状態同期など） |
| S→C | `{ "type": "relay", "from": "<送信者のpeerId>", "payload": <自由形式> }` | 相手からの転送メッセージ |
| C→S | `{ "type": "leave" }` | 部屋を出る。自分に `{ "type": "left", "room": "<コード>" }`、相手に `peer_left` が届く |
| S→C | `{ "type": "peer_left", "room": "<コード>", "peerId": "<相手のID>" }` | 相手が退室・切断した通知 |
| S→C | `{ "type": "error", "message": "<内容>" }` | エラー（存在しない部屋、満室、JSON 不正など） |

部屋は2人までです。両者とも抜けると部屋は自動で削除されます。

### ルームマッチ（ルームコード方式）

| 方向 | 形式 | 説明 |
|---|---|---|
| C→S | `{ "type": "create", "room": "<ルームコード>", "max": 4 }` | 部屋を作る。`max` で上限人数を2〜4で指定できる（未指定は2＝対戦用。4は酒場マルチプレイ用）。成功すると自分に `created` が返る。同じコードの部屋が使用中の場合は `error` |
| S→C | `{ "type": "created", "room": "<コード>", "peerId": "<自分のID>", "max": 4 }` | 部屋作成の成功通知（`max` はその部屋の上限人数） |
| C→S | `{ "type": "join", "room": "<ルームコード>" }` | 部屋に入る。部屋が無い・満室の場合は `error` |
| S→C | `{ "type": "joined", "room": "<コード>", "peerId": "<自分のID>", "max": 4, "members": 2 }` | 参加の成功通知（`max` は部屋の上限、`members` は参加後の人数） |
| S→C | `{ "type": "peer_joined", "room": "<コード>", "peerId": "<相手のID>" }` | 既存メンバーへの参加通知 |

流れ: 片方が `create` → もう片方が同じコードで `join` → 以後は `relay` で対戦データをやり取りします。

### ランダムマッチ（マッチングキュー方式）

| 方向 | 形式 | 説明 |
|---|---|---|
| C→S | `{ "type": "queue" }` | ランダムマッチの待機キューに入る。既に部屋にいる場合は `error` |
| S→C | `{ "type": "queued", "position": <順番> }` | キュー入りの受理通知（`position` は現在の並び順） |
| S→C | `{ "type": "matched", "room": "<自動生成コード>", "peerId": "<自分のID>", "opponent": "<相手のID>", "host": true/false }` | 2人揃った時点で双方に届く。先に並んでいた方が `host: true`。`room` は自動生成された部屋コードで、この時点で2人は同じ部屋に入っている |
| C→S | `{ "type": "cancel_queue" }` | 待機をやめる。自分に `queue_canceled` が返る |
| S→C | `{ "type": "queue_canceled" }` | キャンセルの受理通知 |

流れ: 双方が `queue` → 2人目が入った瞬間に双方へ `matched` → 以後はルームマッチと同じく `relay` で対戦データをやり取りします。待機中に接続が切れたクライアントはキューから自動で取り除かれます。

### パーティ用ランダムマッチ（最大4人、酒場マルチプレイ用）

対戦用キューとは別の待機列で、最大4人のパーティを組みます。

| 方向 | 形式 | 説明 |
|---|---|---|
| C→S | `{ "type": "queue_party" }` | パーティ用待機キューに入る。既に部屋にいる場合は `error` |
| S→C | `{ "type": "queued_party", "waiting": <待機人数>, "position": <順番> }` | キュー入りの受理通知 |
| S→C | `{ "type": "party_waiting", "waiting": <待機人数>, "position": <順番> }` | 待機人数が変わるたびに待機者全員へ届く |
| S→C | `{ "type": "matched", "mode": "party", "room": "<自動生成コード>", "peerId": "<自分のID>", "members": ["<全員のID>"], "host": true/false }` | パーティ成立時に全員へ届く。先に並んでいた方が `host: true` |
| C→S | `{ "type": "cancel_queue" }` | 待機をやめる（対戦用キューと共通）。自分に `queue_canceled` が返る |

成立の条件: 4人揃ったら即成立。それ以外は、最初の待機者が入ってから10秒（環境変数 `PARTY_WAIT_MS` で変更可）が過ぎ、2人以上いればその人数で成立します。1人だけの場合は待機が続きます。成立した部屋の上限は4人で、以後はルームマッチと同じく `relay` でやり取りします。

### トレード用ランダムマッチ（2人のみ、モンスター交換用）

対戦用・パーティ用とは別の待機列で、2人だけが組になります。

| 方向 | 形式 | 説明 |
|---|---|---|
| C→S | `{ "type": "queue_trade" }` | トレード用待機キューに入る。既に部屋にいる場合は `error` |
| S→C | `{ "type": "queued_trade", "position": <順番> }` | キュー入りの受理通知 |
| S→C | `{ "type": "matched", "mode": "trade", "room": "<自動生成コード>", "peerId": "<自分のID>", "opponent": "<相手のID>", "host": true/false }` | 2人揃った時点で双方に届く。先に並んでいた方が `host: true` |
| C→S | `{ "type": "cancel_queue" }` | 待機をやめる（全キュー共通）。自分に `queue_canceled` が返る |

成立後はルームマッチと同じく `relay` で交換データをやり取りします。ルームマッチでトレードする場合は、対戦・協力と混ざらないよう `TRADE-` で始まるルームコードを使う想定です（上限2人）。

## ファイル構成

```
server.js            本体（HTTP ヘルスチェック + WebSocket リレー + マッチングキュー）
test-clients.js      ルームマッチの自動検証
test-matchmaking.js  ランダムマッチの自動検証
package.json         start / test スクリプト、engines (node >=18)
render.yaml          Render 無料枠用 Blueprint
Dockerfile / fly.toml Fly.io 用の代替構成
```
