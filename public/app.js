(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const els = {
    menu: $('menu'),
    game: $('game'),
    nameInput: $('nameInput'),
    createBtn: $('createBtn'),
    codeInput: $('codeInput'),
    joinBtn: $('joinBtn'),
    menuError: $('menuError'),
    roomChip: $('roomChip'),
    roomCode: $('roomCode'),
    phaseChip: $('phaseChip'),
    phaseText: $('phaseText'),
    timerText: $('timerText'),
    timerFill: $('timerFill'),
    leaveBtn: $('leaveBtn'),
    players: $('players'),
    playersCount: $('playersCount'),
    banner: $('banner'),
    roleCard: $('roleCard'),
    actions: $('actions'),
    log: $('log'),
    chat: $('chat'),
    chatTitle: $('chatTitle'),
    chatForm: $('chatForm'),
    chatInput: $('chatInput'),
    toasts: $('toasts'),
    connBanner: $('connBanner'),
  };

  const ROLE_INFO = {
    mafia: {
      icon: '🔪',
      name: 'Мафия',
      desc: 'Каждую ночь выбираете жертву. Побеждаете, когда мафии становится столько же, сколько мирных жителей.',
    },
    doctor: {
      icon: '💉',
      name: 'Доктор',
      desc: 'Каждую ночь лечите одного игрока. Нельзя лечить одного и того же две ночи подряд.',
    },
    detective: {
      icon: '🔍',
      name: 'Детектив',
      desc: 'Каждую ночь проверяете одного игрока: мафия он или нет.',
    },
    civilian: {
      icon: '👤',
      name: 'Мирный житель',
      desc: 'Ночью спите, днём вычисляете мафию и голосуете.',
    },
  };

  const SESSION_KEY = 'mafia_session';
  const NAME_KEY = 'mafia_name';

  let ws = null;
  let state = null;
  let session = loadSession();
  let timer = null; // { end, total }
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let intentionalClose = false;

  // ------------------------------------------------------------ storage

  function loadSession() {
    try {
      const s = JSON.parse(sessionStorage.getItem(SESSION_KEY));
      return s && s.code && s.playerId ? s : null;
    } catch {
      return null;
    }
  }
  function saveSession(s) {
    session = s;
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
    } catch {
      /* ignore */
    }
  }
  function clearSession() {
    session = null;
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {
      /* ignore */
    }
  }

  // ------------------------------------------------------------ socket

  function send(obj) {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  function connectSocket() {
    return new Promise((resolve, reject) => {
      let settled = false;
      let sock;
      try {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        sock = new WebSocket(`${proto}//${location.host}`);
      } catch (e) {
        reject(e);
        return;
      }
      ws = sock;
      sock.onopen = () => {
        settled = true;
        resolve(sock);
      };
      sock.onmessage = (ev) => {
        let m;
        try {
          m = JSON.parse(ev.data);
        } catch {
          return;
        }
        handleMessage(m);
      };
      sock.onerror = () => {};
      sock.onclose = () => {
        if (!settled) {
          settled = true;
          reject(new Error('connect failed'));
        }
        if (ws === sock) {
          ws = null;
          onSocketClosed();
        }
      };
    });
  }

  async function ensureOpen() {
    if (ws && ws.readyState === 1) return;
    await connectSocket();
  }

  function onSocketClosed() {
    if (!session || intentionalClose) return;
    els.connBanner.classList.remove('hidden');
    scheduleReconnect();
  }

  function scheduleReconnect() {
    if (!session || intentionalClose) return;
    clearTimeout(reconnectTimer);
    if (reconnectAttempts >= 8) {
      els.connBanner.classList.add('hidden');
      resetToMenu('Соединение с сервером потеряно. Попробуйте войти снова.');
      return;
    }
    reconnectAttempts++;
    reconnectTimer = setTimeout(async () => {
      try {
        await connectSocket();
        send({ type: 'reconnect', code: session.code, playerId: session.playerId });
      } catch {
        scheduleReconnect();
      }
    }, reconnectAttempts === 1 ? 600 : 1300);
  }

  function resetToMenu(msg) {
    state = null;
    timer = null;
    clearTimeout(reconnectTimer);
    clearSession();
    intentionalClose = false;
    showScreen('menu');
    els.menuError.textContent = msg || '';
  }

  // ------------------------------------------------------------ messages

  function handleMessage(m) {
    if (m.type === 'state') {
      applyState(m);
    } else if (m.type === 'error') {
      if (!state) els.menuError.textContent = m.message || 'Ошибка';
      else toast(m.message || 'Ошибка');
    } else if (m.type === 'reconnect_failed') {
      els.connBanner.classList.add('hidden');
      resetToMenu('Комната не найдена — возможно, она уже закрыта.');
    }
  }

  function applyState(st) {
    reconnectAttempts = 0;
    els.connBanner.classList.add('hidden');
    state = st;
    saveSession({ code: st.roomCode, playerId: st.you.id });
    intentionalClose = false;
    if (st.phaseEndsIn != null) timer = { end: Date.now() + st.phaseEndsIn, total: st.phaseDuration || 1 };
    else timer = null;
    els.roomCode.textContent = st.roomCode;
    showScreen('game');
    render();
  }

  function showScreen(name) {
    els.menu.classList.toggle('hidden', name !== 'menu');
    els.game.classList.toggle('hidden', name !== 'game');
    if (name === 'menu') els.menuError.textContent = '';
  }

  // ------------------------------------------------------------ helpers

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function hue(name) {
    let h = 0;
    for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) % 360;
    return h;
  }

  function timeStr(ts) {
    try {
      return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function isNearBottom(el) {
    return el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }

  function toast(text) {
    const t = document.createElement('div');
    t.className = 'toast';
    t.textContent = text;
    els.toasts.appendChild(t);
    setTimeout(() => {
      t.classList.add('out');
      setTimeout(() => t.remove(), 300);
    }, 2600);
  }

  function menuErr(text) {
    els.menuError.textContent = text || '';
  }

  // ------------------------------------------------------------ rendering

  function render() {
    if (!state) return;
    renderTopbar();
    renderPlayers();
    renderStage();
    renderChat();
  }

  function renderTopbar() {
    const st = state;
    els.phaseChip.dataset.phase = st.phase;
    els.timerFill.dataset.phase = st.phase;
    els.phaseText.textContent =
      st.phase === 'night'
        ? `🌙 Ночь ${st.round}`
        : st.phase === 'day'
        ? `☀️ День ${st.round}`
        : st.phase === 'vote'
        ? `🗳 Голосование ${st.round}`
        : st.phase === 'ended'
        ? '🏁 Игра окончена'
        : 'Лобби';
    els.playersCount.textContent = `${st.players.length}/${st.maxPlayers}`;
  }

  function validTargets() {
    const st = state;
    const me = st.you;
    const out = new Set();
    if (!me.alive) return out;
    if (st.phase === 'night') {
      if (me.role === 'mafia') {
        for (const p of st.players) if (p.alive && p.role !== 'mafia') out.add(p.id);
      } else if (me.role === 'doctor') {
        for (const p of st.players) if (p.alive && p.id !== me.lastDoctorTarget) out.add(p.id);
      } else if (me.role === 'detective') {
        const checked = new Set(me.checks.map((c) => c.id));
        for (const p of st.players) if (p.alive && p.id !== me.id && !checked.has(p.id)) out.add(p.id);
      }
    } else if (st.phase === 'vote') {
      for (const p of st.players) if (p.alive && p.id !== me.id) out.add(p.id);
    }
    return out;
  }

  function renderPlayers() {
    const st = state;
    const me = st.you;
    const targets = validTargets();
    const nameById = new Map(st.players.map((p) => [p.id, p.name]));
    const isHost = st.hostId === me.id;

    els.players.innerHTML = st.players
      .map((p) => {
        const info = p.role ? ROLE_INFO[p.role] : null;
        const cls = ['pcard'];
        if (!p.alive) cls.push('dead');
        if (p.isYou) cls.push('you');
        if (targets.has(p.id)) cls.push('target');
        if (me.action === p.id) cls.push('chosen');
        if (!p.connected) cls.push('offline');

        let status = '';
        if (!p.alive) status = '💀';
        else if (st.phase === 'vote') {
          if (p.votedFor === 'skip') status = '🤐';
          else if (p.votedFor && nameById.has(p.votedFor)) status = `→ ${nameById.get(p.votedFor)}`;
          else status = '…';
        }

        const canRemove = st.phase === 'lobby' && p.bot && isHost;
        const badge = info
          ? `<div class="pbadge role-${p.role}">${info.icon} ${esc(info.name)}</div>`
          : p.connected
          ? ''
          : '<div class="pbadge">отключён</div>';

        return `<div class="${cls.join(' ')}" data-id="${p.id}">
          <div class="avatar" style="--hue:${hue(p.name)}">${esc(p.name.slice(0, 1).toUpperCase())}</div>
          <div class="pmeta">
            <div class="pname">${esc(p.name)}${p.isYou ? ' <span class="you-tag">вы</span>' : ''}${
          p.isHost ? ' <span title="Хост">👑</span>' : ''
        }${p.bot ? ' <span class="bot-tag" title="Бот">🤖</span>' : ''}</div>
            ${badge}
          </div>
          <div class="pstatus">${esc(status)}</div>
          ${canRemove ? `<button class="rm" data-remove="${p.id}" title="Убрать бота">✕</button>` : ''}
        </div>`;
      })
      .join('');
  }

  function phaseHint() {
    const st = state;
    const me = st.you;
    switch (st.phase) {
      case 'lobby':
        if (st.hostId === me.id) {
          return st.players.length < st.minPlayers
            ? `Нужно ещё ${st.minPlayers - st.players.length} игрока — позовите друзей или добавьте ботов.`
            : 'Все готовы? Нажимайте «Начать игру»!';
        }
        return 'Ждём, когда хост начнёт игру.';
      case 'ended':
        return st.winner === 'mafia'
          ? 'Мафия захватила город. В следующий раз город отомстит!'
          : 'Мафия изгнана — город спасён!';
    }
    if (!me.alive) return 'Вы мертвы — наблюдайте за игрой и пишите в чат мёртвых.';
    if (st.phase === 'night') {
      if (me.role === 'mafia') return me.action ? 'Жертва выбрана. Можно передумать, пока не рассвело.' : 'Выберите, кого убить этой ночью.';
      if (me.role === 'doctor') return me.action ? 'Пациент выбран. Можно передумать.' : 'Выберите, кого вылечить этой ночью.';
      if (me.role === 'detective') return me.action ? 'Цель проверки выбрана.' : 'Выберите, кого проверить этой ночью.';
      return 'Спите крепко. Ночью город молчит…';
    }
    if (st.phase === 'day') return 'Обсуждайте в чате: кто ведёт себя подозрительно?';
    if (st.phase === 'vote') {
      if (me.action === 'skip') return 'Вы воздержались. Можно переголосовать.';
      if (me.action) return 'Голос отдан. Можно поменять, пока идёт голосование.';
      return 'Кликните по карточке игрока, чтобы отдать голос.';
    }
    return '';
  }

  function renderStage() {
    const st = state;
    const me = st.you;

    const titles = {
      lobby: 'Лобби',
      night: `Ночь ${st.round}`,
      day: `День ${st.round}`,
      vote: `Голосование — день ${st.round}`,
      ended: st.winner === 'mafia' ? 'Победа мафии!' : 'Победа города!',
    };
    els.banner.dataset.phase = st.phase;
    els.banner.innerHTML = `<div class="banner-title">${esc(titles[st.phase] || '')}</div><div class="banner-hint">${esc(
      phaseHint() || ''
    )}</div>`;

    // Карточка роли
    if (me.role) {
      const info = ROLE_INFO[me.role];
      let extra = '';
      if (me.role === 'mafia') {
        const allies = st.players.filter((p) => p.role === 'mafia' && !p.isYou);
        extra = allies.length
          ? `<div class="role-extra">Сообщники: ${allies.map((a) => `${esc(a.name)}${a.alive ? '' : ' 💀'}`).join(', ')}</div>`
          : '<div class="role-extra">Вы — единственный мафия.</div>';
      } else if (me.role === 'detective') {
        if (me.checks.length) {
          extra = `<div class="role-extra"><div class="checks-title">Ваши проверки</div>${me.checks
            .map(
              (c) =>
                `<div class="check ${c.isMafia ? 'bad' : 'good'}">${c.isMafia ? '🔪' : '✅'} ${esc(c.name)} — ${
                  c.isMafia ? 'мафия' : 'не мафия'
                }</div>`
            )
            .join('')}</div>`;
        } else {
          extra = '<div class="role-extra muted">Проверок пока не было.</div>';
        }
      } else if (me.role === 'doctor' && me.lastDoctorTarget) {
        const prev = st.players.find((p) => p.id === me.lastDoctorTarget);
        if (prev) extra = `<div class="role-extra muted">Прошлой ночью лечили: ${esc(prev.name)} — сегодня его лечить нельзя.</div>`;
      }

      els.roleCard.className = `role-card role-${me.role}`;
      els.roleCard.innerHTML = `<div class="role-head">
          <span class="role-icon">${info.icon}</span>
          <div>
            <div class="role-name">Вы — ${esc(info.name)}</div>
            ${me.alive ? '' : '<div class="dead-note">💀 Вы мертвы и наблюдаете за игрой</div>'}
          </div>
        </div>
        <div class="role-desc">${esc(info.desc)}</div>
        ${extra}`;
    } else {
      els.roleCard.className = 'role-card hidden';
      els.roleCard.innerHTML = '';
    }

    renderActions();
    renderLog();
  }

  function renderActions() {
    const st = state;
    const me = st.you;
    let html = '';

    if (st.phase === 'vote' && me.alive) {
      html += `<div class="action-row"><button class="btn small" data-act="skip">🤐 Воздержаться</button></div>`;
    }

    if (st.phase === 'lobby') {
      html += '<button class="btn ghost" data-act="invite">🔗 Пригласить друзей</button>';
    }

    if (st.phase === 'lobby' && st.hostId === me.id) {
      const canStart = st.players.length >= st.minPlayers;
      const canAdd = st.players.length < st.maxPlayers;
      html += `<button class="btn primary" data-act="start" ${canStart ? '' : 'disabled'}>▶ Начать игру (${st.players.length}/${st.minPlayers})</button>`;
      html += `<button class="btn" data-act="addBot" ${canAdd ? '' : 'disabled'}>🤖 Добавить бота</button>`;
    }

    if (st.hostId === me.id && (st.phase === 'day' || st.phase === 'vote')) {
      html += `<button class="btn ghost small" data-act="skipPhase">⏩ Пропустить фазу</button>`;
    }

    if (st.phase === 'ended') {
      if (st.hostId === me.id) html += '<button class="btn primary" data-act="restart">🔄 Играть снова</button>';
      else html += '<span class="hint">Ждём хоста, чтобы начать новую партию…</span>';
    }

    els.actions.innerHTML = html;
  }

  function renderLog() {
    const near = isNearBottom(els.log);
    els.log.innerHTML = state.log
      .map((l) => `<div class="log-item${l.to ? ' private' : ''}">${esc(l.text)}</div>`)
      .join('');
    if (near) els.log.scrollTop = els.log.scrollHeight;
  }

  function renderChat() {
    const st = state;
    const me = st.you;
    const near = isNearBottom(els.chat);
    const titles = { all: 'Чат', mafia: 'Чат мафии', dead: 'Чат мёртвых' };
    els.chatTitle.textContent = titles[me.chatChannel] || 'Чат';

    if (!st.chat.length) {
      els.chat.innerHTML = '<div class="chat-empty">Сообщений пока нет</div>';
    } else {
      els.chat.innerHTML = st.chat
        .map(
          (m) => `<div class="msg${m.from === me.id ? ' mine' : ''}${m.channel !== 'all' ? ' secret' : ''}">
            <div class="msg-head"><span class="msg-name">${esc(m.name)}</span><span>${timeStr(m.ts)}</span></div>
            <div class="msg-text">${esc(m.text)}</div>
          </div>`
        )
        .join('');
    }
    if (near) els.chat.scrollTop = els.chat.scrollHeight;

    const ch = me.chatChannel;
    els.chatInput.disabled = !ch;
    els.chatInput.placeholder =
      ch === 'mafia'
        ? 'Только мафия слышит вас…'
        : ch === 'dead'
        ? 'Чат мёртвых…'
        : ch === 'all'
        ? 'Сообщение…'
        : 'Ночью город молчит…';
    els.chatForm.querySelector('button').disabled = !ch;
  }

  // ------------------------------------------------------------ timer

  setInterval(() => {
    if (!state || !timer) {
      els.timerFill.style.width = '0%';
      els.timerFill.classList.remove('low');
      els.timerText.textContent = '';
      return;
    }
    const left = Math.max(0, timer.end - Date.now());
    els.timerFill.style.width = Math.min(100, (left / timer.total) * 100) + '%';
    els.timerFill.classList.toggle('low', left < 10000);
    els.timerText.textContent = `⏱ ${Math.ceil(left / 1000)} с`;
  }, 100);

  // ------------------------------------------------------------ events

  els.createBtn.addEventListener('click', async () => {
    const name = els.nameInput.value.trim();
    if (!name) return menuErr('Введите имя');
    menuErr('');
    try {
      await ensureOpen();
      saveName(name);
      send({ type: 'create', name });
    } catch {
      menuErr('Сервер недоступен. Попробуйте ещё раз.');
    }
  });

  els.joinBtn.addEventListener('click', async () => {
    const name = els.nameInput.value.trim();
    const code = els.codeInput.value.trim().toUpperCase();
    if (!name) return menuErr('Введите имя');
    if (code.length !== 4) return menuErr('Код комнаты — 4 символа');
    menuErr('');
    try {
      await ensureOpen();
      saveName(name);
      send({ type: 'join', code, name });
    } catch {
      menuErr('Сервер недоступен. Попробуйте ещё раз.');
    }
  });

  els.nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') els.createBtn.click();
  });
  els.codeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') els.joinBtn.click();
  });
  els.codeInput.addEventListener('input', () => {
    els.codeInput.value = els.codeInput.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  });

  els.leaveBtn.addEventListener('click', () => {
    if (!confirm('Выйти из комнаты?')) return;
    leaveRoom();
  });

  function leaveRoom() {
    intentionalClose = true;
    send({ type: 'leave' });
    clearTimeout(reconnectTimer);
    state = null;
    timer = null;
    clearSession();
    els.connBanner.classList.add('hidden');
    showScreen('menu');
  }

  els.chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = els.chatInput.value.trim();
    if (!text) return;
    if (send({ type: 'chat', text })) els.chatInput.value = '';
    else toast('Нет соединения с сервером');
  });

  els.actions.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    if (act === 'start') send({ type: 'start' });
    else if (act === 'addBot') send({ type: 'addBot' });
    else if (act === 'restart') send({ type: 'restart' });
    else if (act === 'skip') send({ type: 'action', targetId: 'skip' });
    else if (act === 'skipPhase') send({ type: 'skip' });
    else if (act === 'invite') copyInviteLink();
  });

  els.players.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-remove]');
    if (rm) {
      send({ type: 'removeBot', playerId: rm.dataset.remove });
      return;
    }
    const card = e.target.closest('.pcard.target');
    if (card) send({ type: 'action', targetId: card.dataset.id });
  });

  async function copyInviteLink() {
    const url = `${location.origin}/?room=${state ? state.roomCode : ''}`;
    try {
      await navigator.clipboard.writeText(url);
      toast('Ссылка-приглашение скопирована');
    } catch {
      window.prompt('Скопируйте ссылку:', url);
    }
  }

  els.roomChip.addEventListener('click', copyInviteLink);

  // ------------------------------------------------------------ init

  function saveName(name) {
    try {
      localStorage.setItem(NAME_KEY, name);
    } catch {
      /* ignore */
    }
  }

  function init() {
    try {
      els.nameInput.value = localStorage.getItem(NAME_KEY) || '';
    } catch {
      /* ignore */
    }

    const params = new URLSearchParams(location.search);
    const room = (params.get('room') || '').trim().toUpperCase();
    if (room.length === 4) {
      els.codeInput.value = room;
      if (els.nameInput.value) els.codeInput.focus();
      else els.nameInput.focus();
    }

    showScreen('menu');

    if (session) {
      els.connBanner.classList.remove('hidden');
      scheduleReconnect();
    }
  }

  init();
})();
