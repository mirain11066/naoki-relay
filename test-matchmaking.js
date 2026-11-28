'use strict';

// ランダムマッチ検証用テストクライアント
// 使い方: サーバーを起動した状態で `node test-matchmaking.js`（または npm run test:match）
// 流れ: Cがキュー入り（マッチせず待機）→ Dがキュー入り → 双方に matched → マッチ部屋で双方向リレー
//       → Eがキューをキャンセル → Fは一人ではマッチしない → Gが切断されキューから消える → HとIでマッチ

const WebSocket = require('ws');

const PORT = process.env.PORT || 8080;
const WS_URL = `ws://127.0.0.1:${PORT}`;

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

// 一定時間その type が来ないことを確認する
function expectNone(ws, type, waitMs = 600) {
  return new Promise((resolve) => {
    const started = Date.now();
    const iv = setInterval(() => {
      if (ws._log.some((m) => m.type === type)) {
        clearInterval(iv);
        resolve(false);
      } else if (Date.now() - started > waitMs) {
        clearInterval(iv);
        resolve(true);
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

(async () => {
  const open = [];
  try {
    // 1. C がキューに入る（1人だけではマッチしない）
    const c = await connect(); open.push(c);
    await waitFor(c, 'welcome');
    const noMatchC = expectNone(c, 'matched');
    c.send(JSON.stringify({ type: 'queue' }));
    const queuedC = await waitFor(c, 'queued');
    check('C: キュー入りできた (queued)', queuedC.position === 1);
    check('C: 1人ではマッチしない', await noMatchC);

    // 2. D がキューに入ると双方に matched が届く
    const d = await connect(); open.push(d);
    await waitFor(d, 'welcome');
    const matchedC = waitFor(c, 'matched');
    const matchedD = waitFor(d, 'matched');
    d.send(JSON.stringify({ type: 'queue' }));
    const [mc, md] = await Promise.all([matchedC, matchedD]);
    check('C/D: マッチ成立 (matched) が双方に届いた', !!mc.room && mc.room === md.room);
    check('C: 先に並んだ方が host=true', mc.host === true && md.host === false);
    check('C/D: opponent の ID が相互に合っている', mc.opponent === md.peerId && md.opponent === mc.peerId);

    // 3. マッチした部屋で双方向リレーできる
    const relayToD = waitFor(d, 'relay');
    c.send(JSON.stringify({ type: 'relay', payload: { kind: 'pos', x: 1 } }));
    const gotD = await relayToD;
    check('D: マッチ部屋で C からのリレーを受信', gotD.payload && gotD.payload.x === 1);
    const relayToC = waitFor(c, 'relay');
    d.send(JSON.stringify({ type: 'relay', payload: { kind: 'hit', dmg: 9 } }));
    const gotC = await relayToC;
    check('C: マッチ部屋で D からのリレーを受信', gotC.payload && gotC.payload.dmg === 9);
    c.close(); d.close();

    // 4. キャンセル: E がキューを抜けたら F はマッチしない
    const e = await connect(); open.push(e);
    await waitFor(e, 'welcome');
    e.send(JSON.stringify({ type: 'queue' }));
    await waitFor(e, 'queued');
    e.send(JSON.stringify({ type: 'cancel_queue' }));
    const canceled = await waitFor(e, 'queue_canceled');
    check('E: キューをキャンセルできた (queue_canceled)', canceled.type === 'queue_canceled');

    const f = await connect(); open.push(f);
    await waitFor(f, 'welcome');
    const noMatchF = expectNone(f, 'matched');
    f.send(JSON.stringify({ type: 'queue' }));
    await waitFor(f, 'queued');
    check('F: キャンセル済みの E とはマッチしない', await noMatchF);

    // 5. 切断した待機者はキューから消える: F が切断 → G は一人で待機 → H が来て G でなく H と… ではなく G は残っているので G と H がマッチ
    //    ここでは F を切断し、G が一人でマッチしないことを確認してから H と組ませる
    f.close();
    await new Promise((r) => setTimeout(r, 300));
    const g = await connect(); open.push(g);
    await waitFor(g, 'welcome');
    const noMatchG = expectNone(g, 'matched');
    g.send(JSON.stringify({ type: 'queue' }));
    await waitFor(g, 'queued');
    check('G: 切断した F の残骸とはマッチしない', await noMatchG);

    const h = await connect(); open.push(h);
    await waitFor(h, 'welcome');
    const matchedG = waitFor(g, 'matched');
    const matchedH = waitFor(h, 'matched');
    h.send(JSON.stringify({ type: 'queue' }));
    const [mg, mh] = await Promise.all([matchedG, matchedH]);
    check('G/H: 正常にマッチする', !!mg.room && mg.room === mh.room && mg.host === true);
    g.close(); h.close(); e.close();
  } catch (err) {
    check('例外なく完了する (' + err.message + ')', false);
  } finally {
    for (const ws of open) { try { ws.close(); } catch {} }
  }

  console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})();
