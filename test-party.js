'use strict';

// パーティ用ランダムマッチの検証用テストクライアント
// 使い方: PARTY_WAIT_MS=300 でサーバーを起動した状態で `node test-party.js`
// 流れ: 4人キュー入り→即成立（members 4人）／ 2人キュー入り→待ち時間後に2人で成立
//        ／ 1人だけでは成立しない ／ 対戦用キューは従来どおり2人で成立し、混ざらない

const WebSocket = require('ws');

const PORT = process.env.PORT || 8080;
const WS_URL = `ws://127.0.0.1:${PORT}`;

let failures = 0;
function check(name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'}: ${name}`);
  if (!cond) failures++;
}
function connect() {
  return new Promise((resolve) => {
    const ws = new WebSocket(WS_URL);
    ws._msgs = []; ws._waiters = [];
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      ws._msgs.push(m);
      ws._waiters = ws._waiters.filter((w) => !w(m));
    });
    ws.on('open', () => resolve(ws));
  });
}
function waitFor(ws, pred, timeout = 5000) {
  const found = ws._msgs.find(pred);
  if (found) return Promise.resolve(found);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), timeout);
    ws._waiters.push((m) => {
      if (pred(m)) { clearTimeout(t); resolve(m); return true; }
      return false;
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isMatched = (m) => m.type === 'matched';

(async () => {
  // --- 4人で即成立 ---
  const group = [];
  for (let i = 0; i < 4; i++) {
    const ws = await connect();
    group.push(ws);
    ws.send(JSON.stringify({ type: 'queue_party' }));
  }
  const matched4 = await Promise.all(group.map((ws) => waitFor(ws, isMatched)));
  check('4人: 全員に matched が届く', matched4.length === 4);
  check('4人: mode=party で同じ部屋', matched4.every((m) => m.mode === 'party' && m.room === matched4[0].room));
  check('4人: members が4人分ある', matched4.every((m) => Array.isArray(m.members) && m.members.length === 4));
  check('4人: host は先頭の1人だけ', matched4.filter((m) => m.host).length === 1 && matched4[0].host === true);
  // パーティ内で relay が他全員に届く
  group[0].send(JSON.stringify({ type: 'relay', payload: { kind: 'party-hello' } }));
  const relays = await Promise.all(group.slice(1).map((ws) => waitFor(ws, (m) => m.type === 'relay')));
  check('4人: relay が残り3人全員に届く', relays.every((m) => m.payload && m.payload.kind === 'party-hello'));
  group.forEach((ws) => ws.close());
  await sleep(200);

  // --- 2人で待ち時間後に成立 ---
  const a = await connect();
  a.send(JSON.stringify({ type: 'queue_party' }));
  await sleep(150);
  const b = await connect();
  b.send(JSON.stringify({ type: 'queue_party' }));
  const [ma, mb] = await Promise.all([waitFor(a, isMatched, 6000), waitFor(b, isMatched, 6000)]);
  check('2人: 待ち時間後に2人で成立', ma.members.length === 2 && ma.room === mb.room);
  a.close(); b.close();
  await sleep(200);

  // --- 1人だけでは成立しない ---
  const solo = await connect();
  solo.send(JSON.stringify({ type: 'queue_party' }));
  await sleep(1500);
  check('1人: matched は来ない', !solo._msgs.some(isMatched));
  solo.send(JSON.stringify({ type: 'cancel_queue' }));
  await waitFor(solo, (m) => m.type === 'queue_canceled');
  check('1人: cancel_queue で抜けられる', true);
  solo.close();
  await sleep(200);

  // --- 対戦用キューは2人で成立し、パーティ待機者と混ざらない ---
  const p1 = await connect();
  p1.send(JSON.stringify({ type: 'queue_party' }));
  const v1 = await connect();
  v1.send(JSON.stringify({ type: 'queue' }));
  const v2 = await connect();
  v2.send(JSON.stringify({ type: 'queue' }));
  const [mv1, mv2] = await Promise.all([waitFor(v1, isMatched), waitFor(v2, isMatched)]);
  check('対戦: 2人で matched（mode なし）', mv1.room === mv2.room && mv1.mode === undefined);
  await sleep(300);
  check('対戦: パーティ待機者は巻き込まれない', !p1._msgs.some(isMatched));
  p1.close(); v1.close(); v2.close();

  console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => { console.error(err); process.exit(1); });
