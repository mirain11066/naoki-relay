'use strict';

// トレード用ランダムマッチの検証用テストクライアント
// 使い方: サーバーを起動した状態で `node test-trade.js`
// 流れ: 2人が queue_trade → matched(mode:trade) で成立し relay が届く
//        対戦用・パーティ用キューの待機者とは混ざらない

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
function waitFor(ws, pred, timeout = 4000) {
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
  // 他キューの待機者を先に置く（混ざらないことの確認用）
  const v = await connect();
  v.send(JSON.stringify({ type: 'queue' }));
  const p = await connect();
  p.send(JSON.stringify({ type: 'queue_party' }));
  await sleep(250);

  const a = await connect();
  a.send(JSON.stringify({ type: 'queue_trade' }));
  const qa = await waitFor(a, (m) => m.type === 'queued_trade');
  check('A: queued_trade を受け取る', qa.position === 1);
  await sleep(250);
  check('A: 1人では成立しない', !a._msgs.some(isMatched));

  const b = await connect();
  b.send(JSON.stringify({ type: 'queue_trade' }));
  const [ma, mb] = await Promise.all([waitFor(a, isMatched), waitFor(b, isMatched)]);
  check('A/B: matched(mode:trade) で同じ部屋', ma.mode === 'trade' && mb.mode === 'trade' && ma.room === mb.room);
  check('A/B: opponent が相互に合っている', ma.opponent === mb.peerId && mb.opponent === ma.peerId);
  check('A/B: host は先に並んだ A', ma.host === true && mb.host === false);
  check('他キュー待機者は巻き込まれない', !v._msgs.some(isMatched) && !p._msgs.some(isMatched));

  a.send(JSON.stringify({ type: 'relay', payload: { kind: 'trade-offer' } }));
  const r = await waitFor(b, (m) => m.type === 'relay');
  check('B: A の relay（交換データ）を受信', r.payload && r.payload.kind === 'trade-offer');

  for (const ws of [a, b, v, p]) ws.close();
  console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => { console.error(err); process.exit(1); });
