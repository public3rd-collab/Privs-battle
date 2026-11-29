'use strict';
/*
 * Battle Privs - servidor multiplayer online.
 * Serve o index.html e atende o WebSocket na MESMA porta (funciona no Render).
 * Protocolo = o que o jogo já usa (conn()/onMsg): hi, lobby, start, p, b, f, pk, dmg, hit, d, left, host.
 * Não precisa de conta nenhuma: cada conexão recebe um id aleatório.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = +process.env.PORT || 3000;
const LOBBY_SECS = 15;      // tempo da sala de espera (igual ao do jogo)
const MAX_CLIENTS = 1000;
const MAX_RATE = 300;       // mensagens por segundo por jogador

// ---------- HTTP: serve o jogo ----------
let HTML = fs.readFileSync(path.join(__dirname, 'index.html'));
let GZ = zlib.gzipSync(HTML, { level: 9 });

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health' || url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  if (url === '/' || url === '/index.html') {
    const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const h = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' };
    if (gz) h['Content-Encoding'] = 'gzip';
    const body = gz ? GZ : HTML;
    h['Content-Length'] = body.length;
    res.writeHead(200, h);
    return res.end(req.method === 'HEAD' ? undefined : body);
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

// ---------- utilidades ----------
const num = (v, lim = 1e5) => typeof v === 'number' && isFinite(v) && Math.abs(v) <= lim;
const vec3 = a => Array.isArray(a) && a.length === 3 && a.every(v => num(v));
const clampD = d => Math.min(100, Math.max(0, d));
const cleanName = n => String(n == null ? 'Jogador' : n).replace(/[<>]/g, '').trim().slice(0, 12) || 'Jogador';
const newId = () => crypto.randomBytes(5).toString('hex');

// ---------- estado ----------
const clients = new Set();
const lobbies = new Map();   // key -> lobby (ainda não começou)
let matchCount = 0;

function send(c, o) {
  if (c.ws.readyState === 1) c.ws.send(JSON.stringify(o));
}
function sendAll(list, o, except) {
  const s = JSON.stringify(o);
  for (const c of list) if (c !== except && c.ws.readyState === 1) c.ws.send(s);
}

// ---------- salas de espera ----------
function joinLobby(c, m) {
  leave(c);
  const mode = [0, 1, 2, 3, 4].includes(m.m | 0) ? m.m | 0 : 0;
  const duel = mode === 4 ? 1 : 0;
  const dq = mode < 3 && m.dq ? 1 : 0;
  c.name = cleanName(m.n);
  c.skin = Math.max(0, Math.min(99, m.skin | 0));
  const key = mode + '|' + dq;
  let L = lobbies.get(key);
  if (!L) {
    L = { key, mode, duel, dq, comp: mode === 1 ? 1 : 0, left: LOBBY_SECS, players: [] };
    lobbies.set(key, L);
  }
  L.players.push(c);
  c.lobby = L;
  const max = lobbyMax(L);
  if (L.duel && L.players.length >= max && L.left > 3) L.left = 3; // 1x1 completo: começa logo
  sendAll(L.players, { t: 'lobby', left: L.left, n: L.players.length });
}
const lobbyMax = L => (L.mode === 4 ? 2 : L.mode === 2 ? 12 : 30);
const lobbyMin = L => (L.mode >= 3 ? 2 : 1);

function startMatch(L) {
  const chosen = L.players.slice(0, lobbyMax(L));
  const rest = L.players.slice(chosen.length);
  const M = { id: ++matchCount, players: chosen.slice(), host: chosen[0] };
  for (const c of chosen) { c.lobby = null; c.match = M; }
  if (rest.length) { L.players = rest; L.left = LOBBY_SECS; sendAll(rest, { t: 'lobby', left: L.left, n: rest.length }); }
  else lobbies.delete(L.key);
  sendAll(chosen, {
    t: 'start',
    seed: crypto.randomInt(1, 1e9),
    c: L.comp, du: L.duel, dq: L.dq,
    host: M.host.id,
    ps: chosen.map(c => ({ id: c.id, n: c.name, skin: c.skin }))
  });
}

setInterval(() => {
  for (const L of [...lobbies.values()]) {
    if (L.left > 0) L.left--;
    if (L.left <= 0) {
      if (L.players.length >= lobbyMin(L)) { startMatch(L); continue; }
      L.left = LOBBY_SECS; // faltam jogadores: espera mais
    }
    sendAll(L.players, { t: 'lobby', left: L.left, n: L.players.length });
  }
}, 1000);

// ---------- saída ----------
function leave(c) {
  const L = c.lobby;
  if (L) {
    c.lobby = null;
    L.players = L.players.filter(x => x !== c);
    if (!L.players.length) { if (lobbies.get(L.key) === L) lobbies.delete(L.key); }
    else sendAll(L.players, { t: 'lobby', left: L.left, n: L.players.length });
  }
  const M = c.match;
  if (M) {
    c.match = null;
    M.players = M.players.filter(x => x !== c);
    if (M.players.length) {
      sendAll(M.players, { t: 'left', id: c.id });
      if (M.host === c) { M.host = M.players[0]; sendAll(M.players, { t: 'host', id: M.host.id }); }
    }
  }
}

// ---------- mensagens do jogo ----------
function onMessage(c, m) {
  switch (m.t) {
    case 'join': return joinLobby(c, m);
    case 'leave': return leave(c);
  }
  const M = c.match;
  if (!M) return;
  switch (m.t) {
    case 'p':
      if (!num(m.x) || !num(m.y) || !num(m.z)) return;
      return sendAll(M.players, { t: 'p', id: c.id, x: m.x, y: m.y, z: m.z, yaw: num(m.yaw, 1e3) ? m.yaw : 0, w: m.w | 0, n: m.n ? 1 : 0, c: m.c ? 1 : 0 }, c);
    case 'b': // só o host manda os bots
      if (M.host !== c || !Array.isArray(m.a)) return;
      return sendAll(M.players, { t: 'b', a: m.a.slice(0, 40).filter(a => Array.isArray(a) && a.length >= 7 && a.every(v => num(v))) }, c);
    case 'f':
      if (!vec3(m.a) || !vec3(m.b)) return;
      return sendAll(M.players, { t: 'f', a: m.a, b: m.b, w: num(m.w, 100) ? m.w : -1 }, c);
    case 'pk':
      if (!num(m.i, 1e4)) return;
      return sendAll(M.players, { t: 'pk', i: m.i }, c);
    case 'd':
      return sendAll(M.players, { t: 'd', id: c.id, by: m.by == null ? 0 : String(m.by).slice(0, 32) }, c);
    case 'dmg': { // dano em outro jogador: só o alvo recebe
      if (!num(m.d, 1e4)) return;
      const to = M.players.find(x => x.id === m.to);
      if (to && to !== c) send(to, { t: 'dmg', from: c.id, d: clampD(m.d), bot: m.bot ? 1 : 0 });
      return;
    }
    case 'hit': // dano em bot: quem decide é o host
      if (!num(m.i, 1e4) || !num(m.d, 1e4) || M.host === c) return;
      return send(M.host, { t: 'hit', i: m.i, d: clampD(m.d), from: c.id });
  }
}

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, maxPayload: 16 * 1024, perMessageDeflate: false });

wss.on('connection', (ws, req) => {
  if (clients.size >= MAX_CLIENTS) return ws.close(1013, 'cheio');
  try { req.socket.setNoDelay(true); } catch (e) {}
  const c = { ws, id: newId(), name: 'Jogador', skin: 0, lobby: null, match: null, alive: true, win: 0, cnt: 0 };
  clients.add(c);
  send(c, { t: 'hi', id: c.id });
  ws.on('pong', () => { c.alive = true; });
  ws.on('message', data => {
    const now = Date.now();
    if (now - c.win >= 1000) { c.win = now; c.cnt = 0; }
    if (++c.cnt > MAX_RATE) return; // excesso: ignora
    let m;
    try { m = JSON.parse(data); } catch (e) { return; }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;
    try { onMessage(c, m); } catch (e) { console.error('erro msg', e.message); }
  });
  const gone = () => { if (clients.delete(c)) leave(c); };
  ws.on('close', gone);
  ws.on('error', gone);
});

// mantém a conexão viva (proxies/Render derrubam conexões ociosas) e remove mortos
setInterval(() => {
  for (const c of clients) {
    if (!c.alive) { c.ws.terminate(); continue; }
    c.alive = false;
    try { c.ws.ping(); } catch (e) {}
  }
}, 25000);

server.listen(PORT, '0.0.0.0', () => console.log('Battle Privs rodando na porta ' + PORT));
process.on('SIGTERM', () => { wss.close(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000); });
