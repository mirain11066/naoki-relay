'use strict';

// ナオキズアドベンチャー マルチバーサス用 WebSocket リレーサーバー
// 役割は「部屋（ルーム）単位のメッセージ中継」のみ。ゲームロジックは持たない。
// クライアント同士が JSON メッセージをやり取りし、サーバーは同じ部屋の相手へそのまま転送する。
// 対戦方式は2つ:
//   - ルームマッチ: ルームコードで部屋を作る／入る（create / join）
//   - ランダムマッチ: 待機キューに入り、2人揃ったら自動で部屋を組む（queue）

const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
// 部屋の上限人数。既定は2人（タイマン対戦用）。
// 部屋を作るときに create の max で 2〜4人を指定できる（酒場マルチプレイ用）。
const MAX_PER_ROOM = 2;
const ROOM_CAP_LIMIT = 4;

// rooms: Map<roomCode, Set<WebSocket>>
const rooms = new Map();
// roomCaps: Map<roomCode, number> 部屋ごとの上限人数
const roomCaps = new Map();
// ランダムマッチ待機キュー（接続中ソケットの配列、先入先出）
const matchQueue = [];
// パーティ用ランダムマッチ待機キュー（最大4人で1パーティを組む、対戦用とは分離）
// ws._naoki.partySince にキュー入り時刻（ms）を保持する
const partyQueue = [];
// トレード用ランダムマッチ待機キュー（2人のみ、対戦・パーティ用とは分離）
const tradeQueue = [];
const PARTY_SIZE = 4;
// パーティ成立の待ち時間：最初の待機者が入ってからこの時間が過ぎたら、2人以上でその人数で成立する
const PARTY_WAIT_MS = parseInt(process.env.PARTY_WAIT_MS, 10) || 10000;
let autoRoomSeq = 1;
// 各ソケットに付けるメタ情報
// ws._naoki = { room: string|null, id: string }
let nextId = 1;

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function roomMembers(room) {
  const set = rooms.get(room);
  return set ? [...set] : [];
}

function leaveRoom(ws, { notifySelf = false } = {}) {
  const meta = ws._naoki;
  if (!meta || !meta.room) return;
  const room = meta.room;
  const set = rooms.get(room);
  if (set) {
    set.delete(ws);
    // 相手へ切断・退室を通知
    for (const peer of set) {
      send(peer, { type: 'peer_left', room, peerId: meta.id });
    }
    // 空になった部屋は自動で掃除
    if (set.size === 0) { rooms.delete(room); roomCaps.delete(room); }
  }
  meta.room = null;
  if (notifySelf) send(ws, { type: 'left', room });
}

function removeFromQueue(ws) {
  const i = matchQueue.indexOf(ws);
  if (i >= 0) matchQueue.splice(i, 1);
  const j = partyQueue.indexOf(ws);
  if (j >= 0) partyQueue.splice(j, 1);
  const k = tradeQueue.indexOf(ws);
  if (k >= 0) tradeQueue.splice(k, 1);
}

// ランダムマッチ: 待機キューに2人揃ったら自動で部屋を組んで双方へ通知する
function tryMatch() {
  // 切断済みソケットを掃除
  for (let i = matchQueue.length - 1; i >= 0; i--) {
    if (matchQueue[i].readyState !== matchQueue[i].OPEN) matchQueue.splice(i, 1);
  }
  while (matchQueue.length >= 2) {
    const host = matchQueue.shift();
    const guest = matchQueue.shift();
    const room = 'auto-' + (autoRoomSeq++) + '-' + Math.random().toString(36).slice(2, 8);
    rooms.set(room, new Set([host, guest]));
    roomCaps.set(room, MAX_PER_ROOM);
    host._naoki.room = room;
    guest._naoki.room = room;
    send(host, { type: 'matched', room, peerId: host._naoki.id, opponent: guest._naoki.id, host: true });
    send(guest, { type: 'matched', room, peerId: guest._naoki.id, opponent: host._naoki.id, host: false });
  }
}

// パーティ用ランダムマッチ: 最大4人で1パーティを組む
// 4人揃ったら即成立。それ以外は、最初の待機者が入ってから PARTY_WAIT_MS 経過し
// 2人以上いれば、その人数で成立する（1人だけなら待機継続）。
function formParty(members) {
  const room = 'auto-party-' + (autoRoomSeq++) + '-' + Math.random().toString(36).slice(2, 8);
  rooms.set(room, new Set(members));
  roomCaps.set(room, PARTY_SIZE);
  const ids = members.map((m) => m._naoki.id);
  members.forEach((m, i) => {
    m._naoki.room = room;
    m._naoki.partySince = null;
    send(m, { type: 'matched', mode: 'party', room, peerId: m._naoki.id, members: ids, host: i === 0 });
  });
}

function notifyPartyWaiting() {
  partyQueue.forEach((m, i) => {
    send(m, { type: 'party_waiting', waiting: partyQueue.length, position: i + 1 });
  });
}

function tryPartyMatch() {
  // 切断済みソケットを掃除
  for (let i = partyQueue.length - 1; i >= 0; i--) {
    if (partyQueue[i].readyState !== partyQueue[i].OPEN) partyQueue.splice(i, 1);
  }
  if (partyQueue.length >= PARTY_SIZE) {
    formParty(partyQueue.splice(0, PARTY_SIZE));
    notifyPartyWaiting();
    return;
  }
  if (partyQueue.length >= 2) {
    const first = partyQueue[0]._naoki.partySince || 0;
    if (Date.now() - first >= PARTY_WAIT_MS) {
      formParty(partyQueue.splice(0, partyQueue.length));
    }
  }
}
// 待ち時間によるパーティ成立を定期的に評価する
setInterval(tryPartyMatch, 1000);

// トレード用ランダムマッチ: 2人揃ったら即成立（対戦用キューとは混ざらない）
function tryTradeMatch() {
  for (let i = tradeQueue.length - 1; i >= 0; i--) {
    if (tradeQueue[i].readyState !== tradeQueue[i].OPEN) tradeQueue.splice(i, 1);
  }
  if (tradeQueue.length < 2) return;
  const a = tradeQueue.shift();
  const b = tradeQueue.shift();
  const room = 'auto-trade-' + (autoRoomSeq++) + '-' + Math.random().toString(36).slice(2, 8);
  rooms.set(room, new Set([a, b]));
  roomCaps.set(room, MAX_PER_ROOM);
  a._naoki.room = room;
  b._naoki.room = room;
  send(a, { type: 'matched', mode: 'trade', room, peerId: a._naoki.id, opponent: b._naoki.id, host: true });
  send(b, { type: 'matched', mode: 'trade', room, peerId: b._naoki.id, opponent: a._naoki.id, host: false });
}

const httpServer = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'naoki-relay', rooms: rooms.size, queue: matchQueue.length, partyQueue: partyQueue.length, tradeQueue: tradeQueue.length }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
});

const wss = new WebSocketServer({ server: httpServer });

wss.on('connection', (ws) => {
  ws._naoki = { room: null, id: 'p' + nextId++ };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  send(ws, { type: 'welcome', peerId: ws._naoki.id });

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      send(ws, { type: 'error', message: 'invalid JSON' });
      return;
    }
    if (!msg || typeof msg.type !== 'string') {
      send(ws, { type: 'error', message: 'missing type' });
      return;
    }

    switch (msg.type) {
      case 'create': {
        const room = String(msg.room || '').trim();
        if (!room) { send(ws, { type: 'error', message: 'room is required' }); return; }
        if (rooms.has(room) && rooms.get(room).size > 0) {
          send(ws, { type: 'error', message: 'room already exists' });
          return;
        }
        removeFromQueue(ws);
        leaveRoom(ws);
        rooms.set(room, new Set([ws]));
        // 上限人数は create の max（2〜4、未指定は2）
        let cap = parseInt(msg.max, 10);
        if (!Number.isFinite(cap)) cap = MAX_PER_ROOM;
        cap = Math.max(2, Math.min(ROOM_CAP_LIMIT, cap));
        roomCaps.set(room, cap);
        ws._naoki.room = room;
        send(ws, { type: 'created', room, peerId: ws._naoki.id, max: cap });
        break;
      }

      case 'join': {
        const room = String(msg.room || '').trim();
        if (!room) { send(ws, { type: 'error', message: 'room is required' }); return; }
        const set = rooms.get(room);
        if (!set) { send(ws, { type: 'error', message: 'room not found' }); return; }
        const cap = roomCaps.get(room) || MAX_PER_ROOM;
        if (set.size >= cap) { send(ws, { type: 'error', message: 'room is full' }); return; }
        removeFromQueue(ws);
        leaveRoom(ws);
        set.add(ws);
        ws._naoki.room = room;
        send(ws, { type: 'joined', room, peerId: ws._naoki.id, max: cap, members: set.size });
        // 既存メンバーへ参加を通知
        for (const peer of set) {
          if (peer !== ws) send(peer, { type: 'peer_joined', room, peerId: ws._naoki.id });
        }
        break;
      }

      case 'relay': {
        const meta = ws._naoki;
        if (!meta.room) { send(ws, { type: 'error', message: 'not in a room' }); return; }
        // 同じ部屋の相手へそのまま転送（payload はゲーム側の自由形式）
        for (const peer of roomMembers(meta.room)) {
          if (peer !== ws) send(peer, { type: 'relay', from: meta.id, payload: msg.payload });
        }
        break;
      }

      case 'leave': {
        leaveRoom(ws, { notifySelf: true });
        break;
      }

      case 'queue': {
        // ランダムマッチ待機キューへ入る
        if (ws._naoki.room) { send(ws, { type: 'error', message: 'already in a room' }); return; }
        if (!matchQueue.includes(ws)) matchQueue.push(ws);
        send(ws, { type: 'queued', position: matchQueue.indexOf(ws) + 1 });
        tryMatch();
        break;
      }

      case 'queue_party': {
        // パーティ用ランダムマッチ待機キューへ入る（対戦用キューとは分離、最大4人で成立）
        if (ws._naoki.room) { send(ws, { type: 'error', message: 'already in a room' }); return; }
        if (!partyQueue.includes(ws)) {
          ws._naoki.partySince = Date.now();
          partyQueue.push(ws);
        }
        send(ws, { type: 'queued_party', waiting: partyQueue.length, position: partyQueue.indexOf(ws) + 1 });
        notifyPartyWaiting();
        tryPartyMatch();
        break;
      }

      case 'queue_trade': {
        // トレード用ランダムマッチ待機キューへ入る（2人のみ、他のキューとは分離）
        if (ws._naoki.room) { send(ws, { type: 'error', message: 'already in a room' }); return; }
        if (!tradeQueue.includes(ws)) tradeQueue.push(ws);
        send(ws, { type: 'queued_trade', position: tradeQueue.indexOf(ws) + 1 });
        tryTradeMatch();
        break;
      }

      case 'cancel_queue': {
        removeFromQueue(ws);
        send(ws, { type: 'queue_canceled' });
        break;
      }

      case 'ping': {
        send(ws, { type: 'pong' });
        break;
      }

      default:
        send(ws, { type: 'error', message: 'unknown type: ' + msg.type });
    }
  });

  ws.on('close', () => { removeFromQueue(ws); leaveRoom(ws); });
  ws.on('error', () => { removeFromQueue(ws); leaveRoom(ws); });
});

// 死活監視：応答のない接続を落とす（無料ホスティングのゾンビ接続対策）
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

httpServer.listen(PORT, () => {
  console.log(`naoki-relay listening on port ${PORT}`);
});
