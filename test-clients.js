'use strict';

// ローカル検証用テストクライアント
// 使い方: サーバーを起動した状態で `node test-clients.js`（または npm test）
// 流れ: ヘルスチェック → Aが部屋作成 → Bが参加 → A→B リレー → B→A リレー → B切断 → Aが peer_left を受信

const http = require('http');
const WebSocket = require('ws');

const PORT = process.env.PORT || 8080;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}`;
const ROOM = 'test-' + Math.random().toString(36).slice(2, 8);

let failures = 0;
function check(name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'}: ${name}`);
  if (!cond) failures++;
}

// 受信メッセージは接続直後から全てバッファに貯める（welcome のような即時メッセージを取りこぼさないため）
function waitFor(ws, type, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const iv = setInterval(() => {
      const i = ws._log.findIndex((m) => m.type === type);
      if (i >= 0) {
        clearInterval(iv);
        resolve(ws._log.splice(i, 1)[0]);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(iv);
        reject(new Error(`timeout waiting for "${type}"`));
      }
    }, 10);
  });
}

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    ws._log = [];
    ws.on('message', (data) => {
      try { ws._log.push(JSON.parse(data.toString())); } catch {}
    });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function healthCheck() {
  return new Promise((resolve, reject) => {
    http.get(BASE + '/', (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

(async () => {
  try {
    // 1. ヘルスチェック
    const health = await healthCheck();
    check('HTTP GET / が 200 を返す', health.status === 200);
    check('ヘルス応答に ok:true が含まれる', health.body.includes('"ok":true'));

    // 2. A が部屋を作成
    const a = await connect();
    await waitFor(a, 'welcome');
    a.send(JSON.stringify({ type: 'create', room: ROOM }));
    const created = await waitFor(a, 'created');
    check('A: 部屋を作成できた', created.room === ROOM);

    // 3. B が参加し、A に peer_joined が届く
    const b = await connect();
    await waitFor(b, 'welcome');
    const joinedPromise = waitFor(a, 'peer_joined');
    b.send(JSON.stringify({ type: 'join', room: ROOM }));
    const joined = await waitFor(b, 'joined');
    check('B: 部屋に参加できた', joined.room === ROOM);
    await joinedPromise;
    check('A: B の参加通知 (peer_joined) を受け取った', true);

    // 4. A → B リレー
    const relayToB = waitFor(b, 'relay');
    a.send(JSON.stringify({ type: 'relay', payload: { kind: 'pos', x: 12, y: 3 } }));
    const gotB = await relayToB;
    check('B: A からのリレーを受信', gotB.payload && gotB.payload.kind === 'pos' && gotB.payload.x === 12);

    // 5. B → A リレー
    const relayToA = waitFor(a, 'relay');
    b.send(JSON.stringify({ type: 'relay', payload: { kind: 'attack', id: 7 } }));
    const gotA = await relayToA;
    check('A: B からのリレーを受信', gotA.payload && gotA.payload.kind === 'attack' && gotA.payload.id === 7);

    // 6. B が切断 → A が peer_left を受け取る
    const leftPromise = waitFor(a, 'peer_left');
    b.close();
    await leftPromise;
    check('A: B の切断通知 (peer_left) を受け取った', true);

    a.close();
  } catch (err) {
    check('例外なく完了する (' + err.message + ')', false);
  }

  console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})();
