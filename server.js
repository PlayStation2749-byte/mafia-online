'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const VOTE_MS = 30_000;
const MIN_PLAYERS = 4;
const MAX_PLAYERS = 12;
const LOBBY_GRACE_MS = 15_000;

const ROLE_NAMES = {
  mafia: 'Мафия',
  don: 'Дон',
  doctor: 'Доктор',
  commissar: 'Комиссар',
  maniac: 'Маньяк',
  civilian: 'Мирный житель',
};

// Настройки комнаты по умолчанию
const DEFAULT_SETTINGS = {
  mafia: 1,
  don: 0,
  doctor: 1,
  commissar: 1,
  maniac: 0,
  dayMs: 60_000,
  nightMs: 35_000,
  anonymousVote: false,
};

const SETTINGS_LIMITS = {
  mafia: [0, 3],
  don: [0, 1],
  doctor: [0, 1],
  commissar: [0, 1],
  maniac: [0, 1],
  dayMs: [15_000, 300_000],
  nightMs: [10_000, 180_000],
};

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

// ---------------------------------------------------------------- roles helpers

function isMafiaTeam(role) {
  return role === 'mafia' || role === 'don';
}

function isTownRole(role) {
  return role === 'civilian' || role === 'doctor' || role === 'commissar';
}

function specialCount(cfg) {
  return cfg.mafia + cfg.don + cfg.doctor + cfg.commissar + cfg.maniac;
}

function donAlive(room) {
  for (const p of room.players.values()) if (p.alive && p.role === 'don') return true;
  return false;
}

function mergeSettings(base, src) {
  const out = { ...base };
  if (!src || typeof src !== 'object') return out;
  for (const key of Object.keys(SETTINGS_LIMITS)) {
    const [min, max] = SETTINGS_LIMITS[key];
    const n = Number(src[key]);
    out[key] = Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : base[key];
  }
  if (typeof src.anonymousVote === 'boolean') out.anonymousVote = src.anonymousVote;
  return out;
}

// ---------------------------------------------------------------- rooms

function createRoom() {
  const room = {
    code: genCode(),
    hostId: null,
    phase: 'lobby',
    round: 0,
    winner: null,
    settings: { ...DEFAULT_SETTINGS },
    players: new Map(),
    sockets: new Map(),
    timeouts: new Set(),
    pendingEnd: false,
    chat: [],
    log: [],
    lastDoctorTarget: null,
    revealed: {}, // id -> роль, которую все узнали публично (например, провалившийся комиссар)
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
    nightMode: null,
    votedFor: null,
    checks: [],
    selfHealUsed: false,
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
  if (room.phase === 'night') return isMafiaTeam(p.role) ? 'mafia' : null;
  return 'all';
}

function canSeeChat(p, m) {
  if (m.channel === 'all') return true;
  if (m.channel === 'mafia') return isMafiaTeam(p.role);
  return !p.alive; // dead
}

function buildState(room, p) {
  const isOver = room.phase === 'ended';
  const anon = room.settings.anonymousVote;
  const players = [...room.players.values()].map((x) => {
    const roleVisible =
      isOver ||
      !p.alive ||
      !x.alive ||
      x.id === p.id ||
      !!room.revealed[x.id] ||
      (isMafiaTeam(p.role) && isMafiaTeam(x.role));
    return {
      id: x.id,
      name: x.name,
      alive: x.alive,
      connected: x.connected || x.bot,
      bot: x.bot,
      isHost: x.id === room.hostId,
      isYou: x.id === p.id,
      role: roleVisible ? x.role : null,
      voted: !!x.votedFor,
      votedFor: room.phase === 'vote' && !anon ? x.votedFor || null : null,
    };
  });

  const cfg = room.settings;
  return {
    type: 'state',
    roomCode: room.code,
    phase: room.phase,
    round: room.round,
    winner: room.winner,
    minPlayers: MIN_PLAYERS,
    maxPlayers: MAX_PLAYERS,
    settings: { ...cfg },
    hostId: room.hostId,
    phaseEndsIn:
      room.phase === 'lobby' || room.phase === 'ended'
        ? null
        : Math.max(0, room.phaseEndsAt - Date.now()),
    phaseDuration:
      room.phase === 'night' ? cfg.nightMs : room.phase === 'day' ? cfg.dayMs : room.phase === 'vote' ? VOTE_MS : null,
    you: {
      id: p.id,
      name: p.name,
      role: p.role,
      alive: p.alive,
      action: p.nightAction || p.votedFor || null,
      mode: p.role === 'commissar' ? p.nightMode || null : null,
      chatChannel: chatChannelFor(room, p),
      checks: p.role === 'commissar' ? p.checks : [],
      lastDoctorTarget: p.role === 'doctor' ? room.lastDoctorTarget : null,
      canSelfHeal: p.role === 'doctor' ? !p.selfHealUsed : false,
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

function nightActors(room) {
  const alive = [...room.players.values()].filter((p) => p.alive);
  const hasDon = alive.some((p) => p.role === 'don');
  return alive.filter((p) => {
    if (p.role === 'mafia') return !hasDon; // при живом Доне убийство — его решение
    return p.role === 'don' || p.role === 'doctor' || p.role === 'commissar' || p.role === 'maniac';
  });
}

function allNightDone(room) {
  const actors = nightActors(room);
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
  if (n < MIN_PLAYERS) return { error: `Нужно минимум ${MIN_PLAYERS} игрока` };

  const cfg = room.settings;
  const specials = specialCount(cfg);
  if (specials > n) {
    return {
      error: `Ролей больше, чем игроков (${specials} на ${n}). Уберите роли в настройках или позовите ещё игроков.`,
    };
  }
  if (cfg.mafia + cfg.don + cfg.maniac === 0) {
    return { error: 'Нужна хотя бы одна роль-убийца: мафия, дон или маньяк.' };
  }

  const roles = [];
  for (let i = 0; i < cfg.mafia; i++) roles.push('mafia');
  if (cfg.don) roles.push('don');
  if (cfg.doctor) roles.push('doctor');
  if (cfg.commissar) roles.push('commissar');
  if (cfg.maniac) roles.push('maniac');
  while (roles.length < n) roles.push('civilian');
  shuffle(roles);

  players.forEach((p, i) => {
    p.role = roles[i];
    p.alive = true;
    p.nightAction = null;
    p.nightMode = null;
    p.votedFor = null;
    p.checks = [];
    p.selfHealUsed = false;
  });

  room.round = 1;
  room.winner = null;
  room.chat = [];
  room.log = [];
  room.lastDoctorTarget = null;
  room.revealed = {};
  beginNight(room);
  return {};
}

function beginNight(room) {
  clearTimeouts(room);
  room.phase = 'night';
  room.phaseEndsAt = Date.now() + room.settings.nightMs;
  for (const p of room.players.values()) {
    p.nightAction = null;
    p.nightMode = null;
    p.votedFor = null;
  }
  const alive = [...room.players.values()].filter((p) => p.alive).length;
  addLog(room, `🌙 Ночь ${room.round}. Город засыпает… Живых: ${alive}.`);
  scheduleBotNight(room);
  after(room, room.settings.nightMs, () => {
    if (room.phase === 'night') resolveNight(room);
  });
  broadcast(room);
}

// Смерть дона: роль переходит случайной живой мафии
function promoteDonIfNeeded(room, dead) {
  if (!dead || dead.role !== 'don') return;
  const candidates = [...room.players.values()].filter((p) => p.alive && p.role === 'mafia');
  if (!candidates.length) return;
  const newDon = pick(candidates);
  newDon.role = 'don';
  addLog(room, '👑 Вы стали Доном — теперь только вы решаете, кого убить ночью.', newDon.id);
  for (const p of room.players.values()) {
    if (p.alive && isMafiaTeam(p.role) && p.id !== newDon.id) {
      addLog(room, `👑 Дон ${dead.name} погиб. Новый Дон — ${newDon.name}.`, p.id);
    }
  }
}

function resolveNight(room) {
  if (room.phase !== 'night') return;
  clearTimeouts(room);

  const alive = [...room.players.values()].filter((p) => p.alive);
  const mafiaTeam = alive.filter((p) => isMafiaTeam(p.role));
  const don = alive.find((p) => p.role === 'don');
  const doctor = alive.find((p) => p.role === 'doctor');
  const commissar = alive.find((p) => p.role === 'commissar');
  const maniac = alive.find((p) => p.role === 'maniac');

  // --- цель мафии ---
  let attackId = null;
  if (don) {
    // Дон решает единолично
    const t = don.nightAction ? room.players.get(don.nightAction) : null;
    if (t && t.alive && !isMafiaTeam(t.role)) attackId = t.id;
  } else {
    const counts = new Map();
    for (const m of mafiaTeam) {
      const t = m.nightAction ? room.players.get(m.nightAction) : null;
      if (t && t.alive && !isMafiaTeam(t.role)) counts.set(t.id, (counts.get(t.id) || 0) + 1);
    }
    if (counts.size) {
      const max = Math.max(...counts.values());
      attackId = pick([...counts.entries()].filter(([, c]) => c === max).map(([id]) => id));
    }
  }

  // --- доктор ---
  let healId = null;
  if (doctor && doctor.nightAction) {
    const t = room.players.get(doctor.nightAction);
    if (t && t.alive) {
      healId = t.id;
      if (healId === doctor.id) doctor.selfHealUsed = true;
    }
  }
  room.lastDoctorTarget = healId;

  // --- маньяк ---
  let maniacId = null;
  if (maniac && maniac.nightAction) {
    const t = room.players.get(maniac.nightAction);
    if (t && t.alive && t.id !== maniac.id) maniacId = t.id;
  }

  // --- комиссар ---
  let shotId = null;
  let shotCorrect = false;
  if (commissar && commissar.nightAction) {
    const t = room.players.get(commissar.nightAction);
    if (t && t.alive && t.id !== commissar.id) {
      if (commissar.nightMode === 'shoot') {
        shotId = t.id;
        shotCorrect = isMafiaTeam(t.role);
      } else if (!commissar.checks.some((c) => c.id === t.id)) {
        commissar.checks.push({ round: room.round, id: t.id, name: t.name, role: t.role });
        addLog(room, `🔍 Проверка: ${t.name} — ${ROLE_NAMES[t.role]}.`, commissar.id);
      }
    }
  }

  // --- жертвы ночи (лечение защищает от любой ночной смерти) ---
  const attacked = new Map();
  const note = (id, reason) => {
    if (!id || id === healId) return;
    if (!attacked.has(id)) attacked.set(id, []);
    attacked.get(id).push(reason);
  };
  note(attackId, 'mafia');
  note(maniacId, 'maniac');
  note(shotId, 'commissar');

  const deadPlayers = [];
  for (const id of attacked.keys()) {
    const v = room.players.get(id);
    if (v && v.alive) {
      v.alive = false;
      deadPlayers.push(v);
    }
  }

  // --- публичные итоги ---
  if (deadPlayers.length === 0) addLog(room, '☀️ Утро. Этой ночью никто не погиб.');
  else for (const v of deadPlayers) addLog(room, `☀️ Утро. Погиб ${v.name}. Его роль — ${ROLE_NAMES[v.role]}.`);

  if (shotId) {
    const t = room.players.get(shotId);
    const landed = attacked.has(shotId);
    if (shotCorrect) {
      addLog(
        room,
        landed
          ? `⚡ Комиссар застрелил ${t.name} — выстрел был точным.`
          : `⚡ Комиссар стрелял в ${t.name}, но того спас врач.`
      );
    } else {
      room.revealed[commissar.id] = 'commissar';
      addLog(
        room,
        `🕵️ Комиссар выстрелил в ${t.name}, но ошибся — теперь всем известно: комиссар — ${commissar.name}!`
      );
    }
  }

  // --- приватные итоги ---
  if (doctor && healId) {
    const hn = room.players.get(healId).name;
    const saved = attackId === healId || maniacId === healId || shotId === healId;
    addLog(room, saved ? `💉 Вы лечили ${hn} — и спасли от смерти!` : `💉 Вы лечили ${hn}.`, doctor.id);
  }
  if (attackId && attackId === healId) {
    const an = room.players.get(attackId).name;
    for (const m of mafiaTeam) addLog(room, `🩹 Ваша цель (${an}) выжила — её спас врач.`, m.id);
  }
  if (maniac && maniacId && maniacId === healId) {
    addLog(room, `🩹 Ваша цель (${room.players.get(maniacId).name}) выжила — её спас врач.`, maniac.id);
  }

  // --- передача роли Дона ---
  for (const v of deadPlayers) promoteDonIfNeeded(room, v);

  for (const p of room.players.values()) {
    p.nightAction = null;
    p.nightMode = null;
  }

  if (checkWin(room)) return;
  beginDay(room);
}

function beginDay(room) {
  clearTimeouts(room);
  room.phase = 'day';
  room.phaseEndsAt = Date.now() + room.settings.dayMs;
  for (const p of room.players.values()) p.votedFor = null;
  const alive = [...room.players.values()].filter((p) => p.alive).length;
  addLog(room, `☀️ День ${room.round}. Живых: ${alive}. Обсуждайте!`);
  after(room, room.settings.dayMs, () => {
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
      promoteDonIfNeeded(room, victim);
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
  const mafiaTeam = alive.filter((p) => isMafiaTeam(p.role)).length;
  const maniac = alive.filter((p) => p.role === 'maniac').length;
  const town = alive.filter((p) => isTownRole(p.role)).length;

  if (mafiaTeam + town + maniac === 0) {
    endGame(room, 'draw');
    return true;
  }
  if (mafiaTeam === 0 && maniac === 0) {
    endGame(room, 'town');
    return true;
  }
  if (town === 0 && maniac === 0 && mafiaTeam > 0) {
    endGame(room, 'mafia');
    return true;
  }
  if (town === 0 && mafiaTeam === 0 && maniac > 0) {
    endGame(room, 'maniac');
    return true;
  }
  // классический паритет — только если маньяка нет
  if (maniac === 0 && mafiaTeam > 0 && mafiaTeam >= town) {
    endGame(room, 'mafia');
    return true;
  }
  return false;
}

const WIN_LOGS = {
  town: '🏁 Город победил! Мафия и маньяк повержены.',
  mafia: '🏁 Мафия победила! Город в её власти.',
  maniac: '🏁 Маньяк победил! Он остался последним выжившим.',
  draw: '🏁 Ничья — живых не осталось.',
};

function endGame(room, winner) {
  clearTimeouts(room);
  room.phase = 'ended';
  room.winner = winner;
  for (const p of room.players.values()) {
    p.nightAction = null;
    p.nightMode = null;
    p.votedFor = null;
  }
  addLog(room, WIN_LOGS[winner] || '🏁 Игра окончена.');
  broadcast(room);
}

// ---------------------------------------------------------------- bots

function scheduleBotNight(room) {
  for (const p of room.players.values()) {
    if (!p.bot || !p.alive || p.role === 'civilian') continue;
    after(room, 1500 + Math.random() * 2500, () => {
      if (room.phase !== 'night' || !p.alive) return;
      const alive = [...room.players.values()].filter((x) => x.alive);
      let target = null;

      if (p.role === 'mafia') {
        if (donAlive(room)) return; // убийство решает Дон
        target = pick(alive.filter((x) => !isMafiaTeam(x.role)));
      } else if (p.role === 'don') {
        target = pick(alive.filter((x) => !isMafiaTeam(x.role)));
      } else if (p.role === 'doctor') {
        target = pick(alive.filter((x) => x.id !== room.lastDoctorTarget && !(x.id === p.id && p.selfHealUsed)));
      } else if (p.role === 'commissar') {
        const checked = new Set(p.checks.map((c) => c.id));
        const unchecked = alive.filter((x) => x.id !== p.id && !checked.has(x.id));
        if (unchecked.length && Math.random() < 0.75) {
          p.nightMode = 'check';
          target = pick(unchecked);
        } else {
          p.nightMode = 'shoot';
          target = pick(alive.filter((x) => x.id !== p.id));
        }
      } else if (p.role === 'maniac') {
        target = pick(alive.filter((x) => x.id !== p.id));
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
      if (isMafiaTeam(p.role)) {
        const others = alive.filter((x) => !isMafiaTeam(x.role));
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

    case 'settings': {
      const { room, p } = ctx(ws);
      if (!room || !p) return;
      if (p.id !== room.hostId) return send(ws, { type: 'error', message: 'Настройки меняет только хост' });
      if (room.phase !== 'lobby') return;
      room.settings = mergeSettings(room.settings, msg.settings);
      broadcast(room);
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
      const res = startGame(room);
      if (res && res.error) send(ws, { type: 'error', message: res.error });
      break;
    }

    case 'restart': {
      const { room, p } = ctx(ws);
      if (!room || !p) return;
      if (p.id !== room.hostId) return;
      if (room.phase !== 'ended') return;
      const res = startGame(room);
      if (res && res.error) send(ws, { type: 'error', message: res.error });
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
        const t = room.players.get(targetId);

        if (p.role === 'mafia') {
          if (donAlive(room)) return send(ws, { type: 'error', message: 'Убийство решает Дон — ждите его решения' });
          if (!t || !t.alive || isMafiaTeam(t.role)) return send(ws, { type: 'error', message: 'Нельзя выбрать эту цель' });
          p.nightAction = targetId;
        } else if (p.role === 'don') {
          if (!t || !t.alive || isMafiaTeam(t.role)) return send(ws, { type: 'error', message: 'Нельзя выбрать эту цель' });
          p.nightAction = targetId;
        } else if (p.role === 'doctor') {
          if (!t || !t.alive) return send(ws, { type: 'error', message: 'Нельзя выбрать эту цель' });
          if (targetId === room.lastDoctorTarget) {
            return send(ws, { type: 'error', message: 'Этого игрока вы лечили прошлой ночью — выберите другого' });
          }
          if (targetId === p.id && p.selfHealUsed) {
            return send(ws, { type: 'error', message: 'Лечить себя можно только один раз за игру' });
          }
          p.nightAction = targetId;
        } else if (p.role === 'commissar') {
          if (!t || !t.alive || targetId === p.id) return send(ws, { type: 'error', message: 'Нельзя выбрать эту цель' });
          const mode = msg.mode === 'shoot' ? 'shoot' : 'check';
          if (mode === 'check' && p.checks.some((c) => c.id === t.id)) {
            return send(ws, { type: 'error', message: 'Вы уже проверяли этого игрока' });
          }
          p.nightMode = mode;
          p.nightAction = targetId;
        } else if (p.role === 'maniac') {
          if (!t || !t.alive || targetId === p.id) return send(ws, { type: 'error', message: 'Нельзя выбрать эту цель' });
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
    p.nightMode = null;
    p.votedFor = null;
    addLog(room, `🚪 ${p.name} покинул игру.`);
    promoteDonIfNeeded(room, p);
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
