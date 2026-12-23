'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const NIGHT_MS = 35_000;
const DAY_MS = 60_000;
const VOTE_MS = 30_000;
const MIN_PLAYERS = 4;
const MAX_PLAYERS = 12;
const LOBBY_GRACE_MS = 15_000;

const ROLE_NAMES = { mafia: 'Мафия', doctor: 'Доктор', detective: 'Детектив', civilian: 'Мирный житель' };
const BOT_NAMES = ['Борис', 'Клара', 'Лео', 'Марта', 'Оскар', 'Рита', 'Тихон', 'Феликс', 'Цезарь', 'Шура', 'Эмма', 'Юлий'];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// ---------------------------------------------------------------- static

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400);
    res.end();
    return;
  }
  if (pathname === '/') pathname = '/index.html';
  if (pathname.includes('\0')) {
    res.writeHead(400);
    res.end();
    return;
  }
  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Не найдено');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

// ---------------------------------------------------------------- helpers

const rooms = new Map(); // code -> room
const wsInfo = new Map(); // ws -> { roomCode, playerId }

function uid() {
  return crypto.randomBytes(12).toString('base64url');
}

function pick(arr) {
  return arr.length ? arr[crypto.randomInt(arr.length)] : null;
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
function genCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}

function sanitizeName(raw) {
  return String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 16);
}

function uniqueName(room, raw) {
  const base = sanitizeName(raw) || 'Игрок';
  const taken = new Set([...room.players.values()].map((p) => p.name.toLowerCase()));
  let name = base;
  let i = 2;
  while (taken.has(name.toLowerCase())) name = `${base} ${i++}`;
  return name;
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {
      /* ignore */
    }
  }
}

function after(room, ms, fn) {
  const h = setTimeout(() => {
    room.timeouts.delete(h);
    fn();
  }, ms);
  room.timeouts.add(h);
}

function clearTimeouts(room) {
  for (const h of room.timeouts) clearTimeout(h);
  room.timeouts.clear();
  room.pendingEnd = false;
}

function addLog(room, text, to = null) {
  room.log.push({ text, to, ts: Date.now() });
  if (room.log.length > 300) room.log.splice(0, room.log.length - 300);
}

function addChat(room, player, text, channel) {
  room.chat.push({ name: player.name, from: player.id, text, channel, ts: Date.now() });
  if (room.chat.length > 200) room.chat.splice(0, room.chat.length - 200);
}

// ---------------------------------------------------------------- rooms

function createRoom() {
  const room = {
    code: genCode(),
    hostId: null,
    phase: 'lobby',
    round: 0,
    winner: null,
    players: new Map(),
    sockets: new Map(),
    timeouts: new Set(),
    pendingEnd: false,
    chat: [],
    log: [],
    lastDoctorTarget: null,
    phaseEndsAt: 0,
    lastActivity: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}

function cleanupRoom(room) {
  clearTimeouts(room);
  rooms.delete(room.code);
}

function addPlayer(room, name, bot) {
  const p = {
    id: uid(),
    name: uniqueName(room, name),
    role: null,
    alive: true,
    connected: true,
    bot: !!bot,
    nightAction: null,
    votedFor: null,
    checks: [],
    lastChat: 0,
    leaveTimer: null,
  };
  room.players.set(p.id, p);
  if (!room.hostId) room.hostId = p.id;
  return p;
}

function ensureHost(room) {
  const cur = room.players.get(room.hostId);
  if (cur && (cur.connected || cur.bot)) return;
  const human = [...room.players.values()].find((p) => !p.bot && p.connected);
  if (human) room.hostId = human.id;
}

function attach(ws, room, p) {
  const prev = wsInfo.get(ws);
  if (prev) {
    wsInfo.delete(ws);
    const oldRoom = rooms.get(prev.roomCode);
    if (oldRoom && oldRoom.sockets.get(prev.playerId) === ws) oldRoom.sockets.delete(prev.playerId);
  }
  const old = room.sockets.get(p.id);
  if (old && old !== ws) {
    wsInfo.delete(old);
    try {
      old.close();
    } catch {
      /* ignore */
    }
  }
  room.sockets.set(p.id, ws);
  wsInfo.set(ws, { roomCode: room.code, playerId: p.id });
  p.connected = true;
  clearTimeout(p.leaveTimer);
}

function ctx(ws) {
  const info = wsInfo.get(ws);
  if (!info) return {};
  const room = rooms.get(info.roomCode);
  if (!room) return {};
  const p = room.players.get(info.playerId);
  if (!p) return { room };
  return { room, p };
}

// ---------------------------------------------------------------- state

function chatChannelFor(room, p) {
  if (room.phase === 'lobby' || room.phase === 'ended') return 'all';
  if (!p.alive) return 'dead';
  if (room.phase === 'night') return p.role === 'mafia' ? 'mafia' : null;
  return 'all';
}

function canSeeChat(p, m) {
  if (m.channel === 'all') return true;
  if (m.channel === 'mafia') return p.role === 'mafia';
  return !p.alive; // dead
}

function buildState(room, p) {
  const isOver = room.phase === 'ended';
  const players = [...room.players.values()].map((x) => {
    const roleVisible =
      isOver || !p.alive || !x.alive || x.id === p.id || (p.role === 'mafia' && x.role === 'mafia');
    return {
      id: x.id,
      name: x.name,
      alive: x.alive,
      connected: x.connected || x.bot,
      bot: x.bot,
      isHost: x.id === room.hostId,
      isYou: x.id === p.id,
      role: roleVisible ? x.role : null,
      votedFor: room.phase === 'vote' ? x.votedFor || null : null,
    };
  });

  return {
    type: 'state',
    roomCode: room.code,
    phase: room.phase,
    round: room.round,
    winner: room.winner,
    minPlayers: MIN_PLAYERS,
    maxPlayers: MAX_PLAYERS,
    hostId: room.hostId,
    phaseEndsIn:
      room.phase === 'lobby' || room.phase === 'ended'
        ? null
        : Math.max(0, room.phaseEndsAt - Date.now()),
    phaseDuration:
      room.phase === 'night' ? NIGHT_MS : room.phase === 'day' ? DAY_MS : room.phase === 'vote' ? VOTE_MS : null,
    you: {
      id: p.id,
      name: p.name,
      role: p.role,
      alive: p.alive,
      action: p.nightAction || p.votedFor || null,
      chatChannel: chatChannelFor(room, p),
      checks: p.role === 'detective' ? p.checks : [],
      lastDoctorTarget: p.role === 'doctor' ? room.lastDoctorTarget : null,
    },
    players,
    log: room.log.filter((l) => !l.to || l.to === p.id).slice(-80),
    chat: room.chat.filter((m) => canSeeChat(p, m)).slice(-80),
  };
}

function broadcast(room) {
  room.lastActivity = Date.now();
  for (const p of room.players.values()) {
    const ws = room.sockets.get(p.id);
    if (ws) send(ws, buildState(room, p));
  }
}

// ---------------------------------------------------------------- game flow

function allNightDone(room) {
  const actors = [...room.players.values()].filter(
    (p) => p.alive && (p.role === 'mafia' || p.role === 'doctor' || p.role === 'detective')
  );
  return actors.length > 0 && actors.every((p) => p.nightAction);
}

function allVoted(room) {
  const alive = [...room.players.values()].filter((p) => p.alive);
  return alive.length > 0 && alive.every((p) => p.votedFor);
}

function maybeResolveNight(room) {
  if (room.phase !== 'night' || !allNightDone(room) || room.pendingEnd) return;
  room.pendingEnd = true;
  after(room, 700, () => {
    room.pendingEnd = false;
    if (room.phase === 'night' && allNightDone(room)) resolveNight(room);
  });
}

function maybeResolveVote(room) {
  if (room.phase !== 'vote' || !allVoted(room) || room.pendingEnd) return;
  room.pendingEnd = true;
  after(room, 700, () => {
    room.pendingEnd = false;
    if (room.phase === 'vote' && allVoted(room)) resolveVote(room);
  });
}

function startGame(room) {
  clearTimeouts(room);
  const players = [...room.players.values()];
  const n = players.length;
  if (n < MIN_PLAYERS) return;

  const mafiaCount = n < 6 ? 1 : n < 9 ? 2 : 3;
  const roles = [];
  for (let i = 0; i < mafiaCount; i++) roles.push('mafia');
  if (n >= 5) roles.push('doctor');
  if (n >= 6) roles.push('detective');
  while (roles.length < n) roles.push('civilian');
  shuffle(roles);

  players.forEach((p, i) => {
    p.role = roles[i];
    p.alive = true;
    p.nightAction = null;
    p.votedFor = null;
    p.checks = [];
  });

  room.round = 1;
  room.winner = null;
  room.chat = [];
  room.log = [];
  room.lastDoctorTarget = null;
  beginNight(room);
}

function beginNight(room) {
  clearTimeouts(room);
  room.phase = 'night';
  room.phaseEndsAt = Date.now() + NIGHT_MS;
  for (const p of room.players.values()) {
    p.nightAction = null;
    p.votedFor = null;
  }
  const alive = [...room.players.values()].filter((p) => p.alive).length;
  addLog(room, `🌙 Ночь ${room.round}. Город засыпает… Живых: ${alive}.`);
  scheduleBotNight(room);
  after(room, NIGHT_MS, () => {
    if (room.phase === 'night') resolveNight(room);
  });
  broadcast(room);
}

function resolveNight(room) {
  if (room.phase !== 'night') return;
  clearTimeouts(room);

  const alive = [...room.players.values()].filter((p) => p.alive);
  const mafia = alive.filter((p) => p.role === 'mafia');
  const doctor = alive.find((p) => p.role === 'doctor');
  const detective = alive.find((p) => p.role === 'detective');

  // Цель мафии — большинство голосов мафии
  const counts = new Map();
  for (const m of mafia) {
    const t = m.nightAction ? room.players.get(m.nightAction) : null;
    if (t && t.alive && t.role !== 'mafia') counts.set(t.id, (counts.get(t.id) || 0) + 1);
  }
  let attackId = null;
  if (counts.size) {
    const max = Math.max(...counts.values());
    attackId = pick([...counts.entries()].filter(([, c]) => c === max).map(([id]) => id));
  }

  // Доктор
  let healId = null;
  if (doctor && doctor.nightAction) {
    const t = room.players.get(doctor.nightAction);
    if (t && t.alive) healId = t.id;
  }
  room.lastDoctorTarget = healId;

  // Детектив
  if (detective && detective.nightAction) {
    const t = room.players.get(detective.nightAction);
    if (t && t.alive && !detective.checks.some((c) => c.id === t.id)) {
      const isMafia = t.role === 'mafia';
      detective.checks.push({ round: room.round, id: t.id, name: t.name, isMafia });
      addLog(room, `🔍 Проверка: ${t.name} — ${isMafia ? 'МАФИЯ!' : 'не мафия'}.`, detective.id);
    }
  }

  // Итоги ночи
  let killed = null;
  if (attackId && attackId !== healId) {
    killed = room.players.get(attackId);
    if (killed) killed.alive = false;
  }

  if (killed) addLog(room, `☀️ Утро. Погиб ${killed.name}. Его роль — ${ROLE_NAMES[killed.role]}.`);
  else addLog(room, '☀️ Утро. Этой ночью никто не погиб.');

  if (doctor && healId) {
    const hn = room.players.get(healId).name;
    addLog(
      room,
      attackId === healId ? `💉 Вы лечили ${hn} — и спасли его от смерти!` : `💉 Вы лечили ${hn}.`,
      doctor.id
    );
  }
  if (attackId && attackId === healId) {
    for (const m of mafia) {
      addLog(room, `🩹 Ваша цель (${room.players.get(attackId).name}) выжила — её спас врач.`, m.id);
    }
  }

  for (const p of room.players.values()) p.nightAction = null;

  if (checkWin(room)) return;
  beginDay(room);
}

function beginDay(room) {
  clearTimeouts(room);
  room.phase = 'day';
  room.phaseEndsAt = Date.now() + DAY_MS;
  for (const p of room.players.values()) p.votedFor = null;
  const alive = [...room.players.values()].filter((p) => p.alive).length;
  addLog(room, `☀️ День ${room.round}. Живых: ${alive}. Обсуждайте!`);
  after(room, DAY_MS, () => {
    if (room.phase === 'day') beginVote(room);
  });
  broadcast(room);
}

function beginVote(room) {
  clearTimeouts(room);
  room.phase = 'vote';
  room.phaseEndsAt = Date.now() + VOTE_MS;
  for (const p of room.players.values()) p.votedFor = null;
  addLog(room, '🗳 Голосование! Выберите, кого изгнать, или воздержитесь.');
  scheduleBotVotes(room);
  after(room, VOTE_MS, () => {
    if (room.phase === 'vote') resolveVote(room);
  });
  broadcast(room);
}

function resolveVote(room) {
  if (room.phase !== 'vote') return;
  clearTimeouts(room);

  const alive = [...room.players.values()].filter((p) => p.alive);
  const tally = new Map();
  for (const p of alive) {
    if (!p.votedFor) continue;
    tally.set(p.votedFor, (tally.get(p.votedFor) || 0) + 1);
  }

  let top = null;
  let topCount = 0;
  let tie = false;
  for (const [id, c] of tally) {
    if (c > topCount) {
      top = id;
      topCount = c;
      tie = false;
    } else if (c === topCount) {
      tie = true;
    }
  }

  if (top && top === 'skip' && !tie) {
    addLog(room, '⚖️ Город решил никого не изгонять.');
  } else if (top && top !== 'skip' && !tie) {
    const victim = room.players.get(top);
    if (victim && victim.alive) {
      victim.alive = false;
      addLog(room, `⚖️ Город изгнал ${victim.name}. Его роль — ${ROLE_NAMES[victim.role]}.`);
    }
  } else if (top) {
    addLog(room, '⚖️ Голоса разделились — никого не изгнали.');
  } else {
    addLog(room, '⚖️ Никто не голосовал — никого не изгнали.');
  }

  for (const p of room.players.values()) p.votedFor = null;

  if (checkWin(room)) return;
  room.round++;
  beginNight(room);
}

function checkWin(room) {
  if (room.phase === 'ended') return true;
  const alive = [...room.players.values()].filter((p) => p.alive);
  const mafia = alive.filter((p) => p.role === 'mafia').length;
  const town = alive.length - mafia;
  if (mafia === 0) {
    endGame(room, 'town');
    return true;
  }
  if (town === 0 || mafia >= town) {
    endGame(room, 'mafia');
    return true;
  }
  return false;
}

function endGame(room, winner) {
  clearTimeouts(room);
  room.phase = 'ended';
  room.winner = winner;
  for (const p of room.players.values()) {
    p.nightAction = null;
    p.votedFor = null;
  }
  addLog(room, winner === 'mafia' ? '🏁 Мафия победила! Город в её власти.' : '🏁 Город победил! Мафия изгнана.');
  broadcast(room);
}

// ---------------------------------------------------------------- bots

function scheduleBotNight(room) {
  for (const p of room.players.values()) {
    if (!p.bot || !p.alive) continue;
    if (p.role !== 'mafia' && p.role !== 'doctor' && p.role !== 'detective') continue;
    after(room, 1500 + Math.random() * 2500, () => {
      if (room.phase !== 'night' || !p.alive) return;
      const alive = [...room.players.values()].filter((x) => x.alive);
      let target = null;
      if (p.role === 'mafia') {
        target = pick(alive.filter((x) => x.role !== 'mafia'));
      } else if (p.role === 'doctor') {
        target = pick(alive.filter((x) => x.id !== room.lastDoctorTarget));
      } else {
        const checked = new Set(p.checks.map((c) => c.id));
        let opts = alive.filter((x) => x.id !== p.id && !checked.has(x.id));
        if (!opts.length) opts = alive.filter((x) => x.id !== p.id);
        target = pick(opts);
      }
      if (!target) return;
      p.nightAction = target.id;
      broadcast(room);
      maybeResolveNight(room);
    });
  }
}

function scheduleBotVotes(room) {
  for (const p of room.players.values()) {
    if (!p.bot || !p.alive) continue;
    after(room, 1200 + Math.random() * 2500, () => {
      if (room.phase !== 'vote' || !p.alive || p.votedFor) return;
      const alive = [...room.players.values()].filter((x) => x.alive && x.id !== p.id);
      let opts = alive;
      if (p.role === 'mafia') {
        const others = alive.filter((x) => x.role !== 'mafia');
        if (others.length) opts = others;
      }
      if (!opts.length) return;
      p.votedFor = Math.random() < 0.1 ? 'skip' : pick(opts).id;
      broadcast(room);
      maybeResolveVote(room);
    });
  }
}

// ---------------------------------------------------------------- socket handlers

function handleMessage(ws, msg) {
  switch (msg.type) {
    case 'create': {
      const room = createRoom();
      const p = addPlayer(room, msg.name, false);
      attach(ws, room, p);
      broadcast(room);
      break;
    }

    case 'join': {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        send(ws, { type: 'error', message: 'Комната не найдена' });
        return;
      }
      if (room.phase !== 'lobby') {
        send(ws, { type: 'error', message: 'Игра уже идёт. Создайте свою комнату или зайдите позже.' });
        return;
      }
      if (room.players.size >= MAX_PLAYERS) {
        send(ws, { type: 'error', message: `В комнате уже максимум игроков (${MAX_PLAYERS})` });
        return;
      }
      const p = addPlayer(room, msg.name, false);
      attach(ws, room, p);
      broadcast(room);
      break;
    }

    case 'reconnect': {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      const p = room && room.players.get(msg.playerId);
      if (!room || !p) {
        send(ws, { type: 'reconnect_failed' });
        return;
      }
      attach(ws, room, p);
      broadcast(room);
      break;
    }

    case 'leave': {
      handleLeave(ws);
      break;
    }

    case 'start': {
      const { room, p } = ctx(ws);
      if (!room || !p) return;
      if (p.id !== room.hostId) return send(ws, { type: 'error', message: 'Только хост может начать игру' });
      if (room.phase !== 'lobby') return;
      if (room.players.size < MIN_PLAYERS) {
        send(ws, {
          type: 'error',
          message: `Нужно минимум ${MIN_PLAYERS} игрока (сейчас ${room.players.size}). Позовите друзей или добавьте ботов.`,
        });
        return;
      }
      startGame(room);
      break;
    }

    case 'restart': {
      const { room, p } = ctx(ws);
      if (!room || !p) return;
      if (p.id !== room.hostId) return;
      if (room.phase !== 'ended') return;
      startGame(room);
      break;
    }

    case 'addBot': {
      const { room, p } = ctx(ws);
      if (!room || !p) return;
      if (p.id !== room.hostId || room.phase !== 'lobby') return;
      if (room.players.size >= MAX_PLAYERS) {
        send(ws, { type: 'error', message: 'Комната заполнена' });
        return;
      }
      const used = new Set([...room.players.values()].map((x) => x.name));
      let name = BOT_NAMES.find((n) => !used.has(n));
      if (!name) {
        let i = 1;
        while (used.has(`Бот ${i}`)) i++;
        name = `Бот ${i}`;
      }
      addPlayer(room, name, true);
      broadcast(room);
      break;
    }

    case 'removeBot': {
      const { room, p } = ctx(ws);
      if (!room || !p) return;
      if (p.id !== room.hostId || room.phase !== 'lobby') return;
      const b = room.players.get(msg.playerId);
      if (b && b.bot) {
        room.players.delete(b.id);
        broadcast(room);
      }
      break;
    }

    case 'chat': {
      const { room, p } = ctx(ws);
      if (!room || !p) return;
      const ch = chatChannelFor(room, p);
      if (!ch) {
        send(ws, { type: 'error', message: 'Ночью переписываться могут только мафия' });
        return;
      }
      const text = String(msg.text == null ? '' : msg.text)
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, 200);
      if (!text) return;
      const now = Date.now();
      if (now - p.lastChat < 250) return;
      p.lastChat = now;
      addChat(room, p, text, ch);
      broadcast(room);
      break;
    }

    case 'action': {
      const { room, p } = ctx(ws);
      if (!room || !p || !p.alive) return;
      const targetId = msg.targetId;

      if (room.phase === 'night') {
        if (p.role === 'mafia') {
          const t = room.players.get(targetId);
          if (!t || !t.alive || t.role === 'mafia') {
            return send(ws, { type: 'error', message: 'Нельзя выбрать эту цель' });
          }
          p.nightAction = targetId;
        } else if (p.role === 'doctor') {
          const t = room.players.get(targetId);
          if (!t || !t.alive) return send(ws, { type: 'error', message: 'Нельзя выбрать эту цель' });
          if (targetId === room.lastDoctorTarget) {
            return send(ws, { type: 'error', message: 'Этого игрока вы лечили прошлой ночью — выберите другого' });
          }
          p.nightAction = targetId;
        } else if (p.role === 'detective') {
          const t = room.players.get(targetId);
          if (!t || !t.alive || targetId === p.id) {
            return send(ws, { type: 'error', message: 'Нельзя выбрать эту цель' });
          }
          if (p.checks.some((c) => c.id === t.id)) {
            return send(ws, { type: 'error', message: 'Вы уже проверяли этого игрока' });
          }
          p.nightAction = targetId;
        } else {
          return send(ws, { type: 'error', message: 'Ночью у вас нет действий' });
        }
        broadcast(room);
        maybeResolveNight(room);
      } else if (room.phase === 'vote') {
        if (targetId === 'skip') {
          p.votedFor = 'skip';
        } else {
          const t = room.players.get(targetId);
          if (!t || !t.alive || targetId === p.id) {
            return send(ws, { type: 'error', message: 'Нельзя голосовать за этого игрока' });
          }
          p.votedFor = targetId;
        }
        broadcast(room);
        maybeResolveVote(room);
      }
      break;
    }

    case 'skip': {
      const { room, p } = ctx(ws);
      if (!room || !p || p.id !== room.hostId) return;
      if (room.phase === 'day') beginVote(room);
      else if (room.phase === 'vote') resolveVote(room);
      break;
    }
  }
}

function handleLeave(ws) {
  const info = wsInfo.get(ws);
  if (!info) return;
  wsInfo.delete(ws);
  const room = rooms.get(info.roomCode);
  if (!room) return;
  if (room.sockets.get(info.playerId) === ws) room.sockets.delete(info.playerId);
  const p = room.players.get(info.playerId);
  if (!p) return;

  p.connected = false;
  clearTimeout(p.leaveTimer);

  if (room.phase === 'lobby') {
    room.players.delete(p.id);
    if (room.players.size === 0) return cleanupRoom(room);
    ensureHost(room);
    broadcast(room);
    return;
  }

  ensureHost(room);

  if (room.phase !== 'ended' && p.alive) {
    p.alive = false;
    p.nightAction = null;
    p.votedFor = null;
    addLog(room, `🚪 ${p.name} покинул игру.`);
    if (checkWin(room)) return;
    if (room.phase === 'night' && allNightDone(room)) {
      resolveNight(room);
      return;
    }
    if (room.phase === 'vote' && allVoted(room)) {
      resolveVote(room);
      return;
    }
  }
  broadcast(room);
}

function handleClose(ws) {
  const info = wsInfo.get(ws);
  if (!info) return;
  wsInfo.delete(ws);
  const room = rooms.get(info.roomCode);
  if (!room) return;
  if (room.sockets.get(info.playerId) === ws) room.sockets.delete(info.playerId);
  const p = room.players.get(info.playerId);
  if (!p) return;

  p.connected = false;

  if (room.phase === 'lobby') {
    // Даём время на перезагрузку страницы / переподключение
    clearTimeout(p.leaveTimer);
    p.leaveTimer = setTimeout(() => {
      if (room.players.get(p.id) === p && !p.connected && room.phase === 'lobby') {
        room.players.delete(p.id);
        if (room.players.size === 0) return cleanupRoom(room);
        ensureHost(room);
        broadcast(room);
      }
    }, LOBBY_GRACE_MS);
    broadcast(room);
    return;
  }

  ensureHost(room);
  broadcast(room);
}

// ---------------------------------------------------------------- ws server

const wss = new WebSocketServer({ server, maxPayload: 4096 });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    try {
      handleMessage(ws, msg);
    } catch (err) {
      console.error('handleMessage error:', err);
    }
  });
  ws.on('close', () => handleClose(ws));
  ws.on('error', () => {});
});

// пинги, чтобы отлавливать мёртвые соединения
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);

// уборка пустых комнат
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const online = [...room.players.values()].some((p) => !p.bot && p.connected);
    if (!online && now - room.lastActivity > 120_000) cleanupRoom(room);
  }
}, 30_000);

server.listen(PORT, () => {
  console.log(`🕵️  Мафия онлайн: http://localhost:${PORT}`);
});
