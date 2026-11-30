'use strict';

// 4人部屋の検証用テストクライアント
// 使い方: サーバーを起動した状態で `node test-room4.js`
// 流れ: Aが max:4 で部屋作成 → B,C,D が参加（4人成立）→ E は満室で error
//        → A の relay が B,C,D 全員に届く → 既定（max未指定）の部屋は2人で満室になる

const WebSocket = require('ws');

const PORT = process.env.PORT || 8080;
const WS_URL = `ws://127.0.0.1:${PORT}`;
const ROOM = 'room4-' + Math.random().toString(36).slice(2, 8);
const ROOM2 = 'room2-' + Math.random().toString(36).slice(2, 8);

let failures = 0;
function check(name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'}: ${name}`);
  if (!cond) failures++;
}

function connect() {
  return new Promise((resolve) => {
    const ws = new WebSocket(WS_URL);
    ws._msgs = [];
    ws._waiters = [];
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      ws._msgs.push(m);
      ws._waiters = ws._waiters.filter((w) => !w(m));
    });
    ws.on('open', () => resolve(ws));
  });
}
function waitFor(ws, pred, timeout = 3000) {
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
const isType = (t) => (m) => m.type === t;

(async () => {
  const a = await connect();
  a.send(JSON.stringify({ type: 'create', room: ROOM, max: 4 }));
  const created = await waitFor(a, isType('created'));
  check('A: max:4 で部屋を作成、created.max=4', created.room === ROOM && created.max === 4);

  const b = await connect();
  b.send(JSON.stringify({ type: 'join', room: ROOM }));
  const jb = await waitFor(b, isType('joined'));
  check('B: 参加でき、members=2', jb.members === 2 && jb.max === 4);

  const c = await connect();
  c.send(JSON.stringify({ type: 'join', room: ROOM }));
  const jc = await waitFor(c, isType('joined'));
  check('C: 参加でき、members=3', jc.members === 3);

  const d = await connect();
  d.send(JSON.stringify({ type: 'join', room: ROOM }));
  const jd = await waitFor(d, isType('joined'));
  check('D: 参加でき、members=4（4人成立）', jd.members === 4);

  const e = await connect();
  e.send(JSON.stringify({ type: 'join', room: ROOM }));
  const ee = await waitFor(e, isType('error'));
  check('E: 5人目は満室で error', ee.message === 'room is full');

  a.send(JSON.stringify({ type: 'relay', payload: { kind: 'hello' } }));
  const [rb, rc, rd] = await Promise.all([
    waitFor(b, isType('relay')), waitFor(c, isType('relay')), waitFor(d, isType('relay')),
  ]);
  check('A の relay が B,C,D 全員に届く', [rb, rc, rd].every((m) => m.payload && m.payload.kind === 'hello'));

  // 既定の部屋（max 未指定）は従来どおり2人で満室
  const f = await connect();
  f.send(JSON.stringify({ type: 'create', room: ROOM2 }));
  const cf = await waitFor(f, isType('created'));
  check('F: max 未指定の created.max=2', cf.max === 2);
  const g = await connect();
  g.send(JSON.stringify({ type: 'join', room: ROOM2 }));
  await waitFor(g, isType('joined'));
  const h = await connect();
  h.send(JSON.stringify({ type: 'join', room: ROOM2 }));
  const eh = await waitFor(h, isType('error'));
  check('H: 既定の部屋は3人目で満室 error', eh.message === 'room is full');

  for (const ws of [a, b, c, d, e, f, g, h]) ws.close();
  console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => { console.error(err); process.exit(1); });
