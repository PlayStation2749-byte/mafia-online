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
    roomSettings: $('roomSettings'),
    roleCard: $('roleCard'),
    actions: $('actions'),
    log: $('log'),
    chat: $('chat'),
    chatTitle: $('chatTitle'),
    chatTabs: $('chatTabs'),
    chatForm: $('chatForm'),
    chatInput: $('chatInput'),
    toasts: $('toasts'),
    connBanner: $('connBanner'),
    deathFlash: $('deathFlash'),
  };

  const ROLE_INFO = {
    mafia: {
      icon: '🔪',
      name: 'Мафия',
      desc: 'Ночью убиваете мирных жителей. Пока жив Дон, жертву выбирает он. Побеждаете, когда мафии становится не меньше, чем мирных.',
    },
    don: {
      icon: '👑',
      name: 'Дон',
      desc: 'Глава мафии: только вы решаете, кого убить ночью. Если Дон погибает, его роль переходит случайной живой мафии. Побеждаете вместе с мафией.',
    },
    doctor: {
      icon: '💉',
      name: 'Доктор',
      desc: 'Каждую ночь лечите одного игрока — он переживёт ночные смерти. Себя можно вылечить только один раз за игру. Нельзя лечить одного человека две ночи подряд.',
    },
    commissar: {
      icon: '🕵️',
      name: 'Комиссар',
      desc: 'Каждую ночь либо проверяете одного игрока и узнаёте его точную роль, либо стреляете. Если выстрел пришёлся по мирному — все узнают, что комиссар это вы.',
    },
    sergeant: {
      icon: '🎖️',
      name: 'Сержант',
      desc: 'Помощник комиссара. С самого начала вы знаете, кто комиссар, видите все его проверки и имеете с ним общий тайный служебный чат (пока оба живы). Ночью спите, днём вычисляете мафию.',
    },
    prostitute: {
      icon: '💋',
      name: 'Проститутка',
      desc: 'Каждую ночь навещаете одного игрока: на следующий день он лишается права голоса и возможности писать в чат. Побеждаете вместе с городом.',
    },
    kamikaze: {
      icon: '💣',
      name: 'Камикадзе',
      desc: 'Если вас убьют или изгонят, перед смертью вы забираете с собой одного выбранного игрока. Ночью спите, побеждаете вместе с городом.',
    },
    lunatic: {
      icon: '🌙',
      name: 'Лунатик',
      desc: 'Каждую ночь ходите к одному игроку. Если он погибнет этой ночью, вы получите двух подозреваемых — и только один из них убийца. Ночью больше ничего не делаете, побеждаете с городом.',
    },
    maniac: {
      icon: '🪓',
      name: 'Маньяк',
      desc: 'Каждую ночь убиваете любого игрока. Ваша цель — остаться последним выжившим.',
    },
    civilian: {
      icon: '👤',
      name: 'Мирный житель',
      desc: 'Ночью спите, днём вычисляете мафию и голосуете.',
    },
  };

  const ROLE_LIMITS = {
    mafia: [0, 3],
    don: [0, 1],
    doctor: [0, 1],
    commissar: [0, 1],
    sergeant: [0, 1],
    prostitute: [0, 1],
    kamikaze: [0, 1],
    lunatic: [0, 1],
    maniac: [0, 1],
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
  let commissarMode = 'check'; // 'check' | 'shoot'
  let settingsSig = '';
  let activeChatTab = 'all';
  let deathFlashTimer = null;
  let lastRoomCode = null;
  let shownDeathAt = 0;
  let lastWordDeadline = 0;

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
    hideDeathFlash();
    shownDeathAt = 0;
    lastWordDeadline = 0;
    activeChatTab = 'all';
    lastRoomCode = null;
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
    const prev = state;
    reconnectAttempts = 0;
    els.connBanner.classList.add('hidden');
    state = st;
    // Вкладка чата: сбрасываем при смене комнаты, ночью и если канал исчез
    const phaseChanged = !prev || prev.phase !== st.phase || prev.round !== st.round;
    if (lastRoomCode !== st.roomCode) {
      lastRoomCode = st.roomCode;
      activeChatTab = null;
    }
    if (phaseChanged && st.phase === 'night') activeChatTab = null;
    const tabs = st.you.chatChannels || [];
    if (!activeChatTab || !tabs.some((c) => c.key === activeChatTab)) {
      activeChatTab =
        st.you.chatChannel && tabs.some((c) => c.key === st.you.chatChannel)
          ? st.you.chatChannel
          : tabs.length
          ? tabs[0].key
          : 'all';
    }
    // Анимация смерти: игрок только что погиб (в т.ч. после переподключения или перезагрузки)
    const diedNow = !!(prev && prev.you && prev.you.alive && !st.you.alive);
    const diedAt = st.you.diedAt || 0;
    const freshDeath = !!(!st.you.alive && diedAt && diedAt !== shownDeathAt && Date.now() - diedAt < 5000);
    if (diedNow || freshDeath) {
      if (diedAt) shownDeathAt = diedAt;
      showDeathFlash();
    }
    lastWordDeadline = st.you.lastWordInMs > 0 ? Date.now() + st.you.lastWordInMs : 0;
    // Режим комиссара: синхронизируем в начале новой ночи или после перезагрузки
    if (st.you.role !== 'commissar') {
      commissarMode = 'check';
    } else if (!prev || prev.phase !== 'night' || prev.round !== st.round || prev.you.role !== 'commissar') {
      commissarMode = st.you.mode === 'shoot' ? 'shoot' : 'check';
    }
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

  function showDeathFlash() {
    if (!els.deathFlash) return;
    clearTimeout(deathFlashTimer);
    els.deathFlash.classList.remove('show');
    // перезапуск анимации
    void els.deathFlash.offsetWidth;
    els.deathFlash.classList.add('show');
    deathFlashTimer = setTimeout(() => {
      els.deathFlash.classList.remove('show');
    }, 2000);
  }

  function hideDeathFlash() {
    clearTimeout(deathFlashTimer);
    if (els.deathFlash) els.deathFlash.classList.remove('show');
  }

  // Открыто ли окно последнего слова у погибшего игрока
  function lastWordOpen() {
    return !!(state && state.you && !state.you.alive && state.you.lastWordInMs > 0 && lastWordDeadline > Date.now());
  }

  function isMafiaTeam(role) {
    return role === 'mafia' || role === 'don';
  }

  function settingsInfo(cfg) {
    return {
      specials:
        cfg.mafia +
        cfg.don +
        cfg.doctor +
        cfg.commissar +
        cfg.sergeant +
        cfg.prostitute +
        cfg.kamikaze +
        cfg.lunatic +
        cfg.maniac,
      killers: cfg.mafia + cfg.don + cfg.maniac,
    };
  }

  function secStr(ms) {
    return `${Math.round(ms / 1000)} с`;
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
        : st.phase === 'kamikaze'
        ? `💥 Камикадзе`
        : st.phase === 'ended'
        ? '🏁 Игра окончена'
        : 'Лобби';
    els.playersCount.textContent = `${st.players.length}/${st.maxPlayers}`;
  }

  function validTargets() {
    const st = state;
    const me = st.you;
    const out = new Set();
    if (st.phase === 'kamikaze') {
      if (!me.kamikazeTurn) return out;
      for (const p of st.players) if (p.alive && p.id !== me.id) out.add(p.id);
      return out;
    }
    if (!me.alive) return out;
    if (st.phase === 'night') {
      if (me.role === 'mafia') {
        if (st.players.some((p) => p.alive && p.role === 'don')) return out; // решает Дон
        for (const p of st.players) if (p.alive && !isMafiaTeam(p.role)) out.add(p.id);
      } else if (me.role === 'don') {
        for (const p of st.players) if (p.alive && !isMafiaTeam(p.role)) out.add(p.id);
      } else if (me.role === 'doctor') {
        for (const p of st.players) {
          if (!p.alive) continue;
          if (p.id === me.lastDoctorTarget) continue;
          if (p.id === me.id && !me.canSelfHeal) continue;
          out.add(p.id);
        }
      } else if (me.role === 'commissar') {
        if (commissarMode === 'check') {
          const checked = new Set(me.checks.map((c) => c.id));
          for (const p of st.players) if (p.alive && p.id !== me.id && !checked.has(p.id)) out.add(p.id);
        } else {
          for (const p of st.players) if (p.alive && p.id !== me.id) out.add(p.id);
        }
      } else if (me.role === 'maniac' || me.role === 'prostitute' || me.role === 'lunatic') {
        for (const p of st.players) if (p.alive && p.id !== me.id) out.add(p.id);
      }
    } else if (st.phase === 'vote') {
      if (me.blocked) return out;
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
        else if (p.blocked) status = '🤐';
        else if (st.phase === 'vote') {
          if (st.settings.anonymousVote) {
            if (p.isYou && me.action === 'skip') status = '🤐';
            else if (p.voted) status = '✓';
            else status = '…';
          } else if (p.votedFor === 'skip') status = '🤐';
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
        }${p.bot ? ' <span class="bot-tag" title="Бот">🤖</span>' : ''}${
          p.blocked ? ' <span class="block-badge" title="Лишён права голоса и чата до конца дня">🤐</span>' : ''
        }</div>
            ${badge}
          </div>
          <div class="pstatus">${esc(status)}</div>
          ${canRemove ? `<button class="rm" data-remove="${p.id}" title="Убрать бота">✕</button>` : ''}
        </div>`;
      })
      .join('');
  }

  function winnerTitle(w) {
    if (w === 'mafia') return 'Победа мафии!';
    if (w === 'town') return 'Победа города!';
    if (w === 'maniac') return 'Победа маньяка!';
    return 'Ничья';
  }

  function phaseHint() {
    const st = state;
    const me = st.you;
    switch (st.phase) {
      case 'lobby': {
        if (st.hostId === me.id) {
          const { specials, killers } = settingsInfo(st.settings);
          if (st.players.length < st.minPlayers)
            return `Нужно ещё ${st.minPlayers - st.players.length} игрока — позовите друзей или добавьте ботов.`;
          if (specials > st.players.length)
            return 'В настройках ролей больше, чем игроков — уберите лишние роли или добавьте ботов.';
          if (killers === 0) return 'Выберите хотя бы одну роль-убийцу: мафия, дон или маньяк.';
          return 'Все готовы? Нажимайте «Начать игру»!';
        }
        return 'Ждём, когда хост начнёт игру.';
      }
      case 'ended':
        if (st.winner === 'mafia') return 'Мафия захватила город. В следующий раз город отомстит!';
        if (st.winner === 'town') return 'Мафия и маньяк повержены — город спасён!';
        if (st.winner === 'maniac') return 'Маньяк остался последним выжившим. Жуткая выдалась ночь…';
        return 'Живых не осталось — объявлена ничья.';
      case 'kamikaze':
        return me.kamikazeTurn
          ? 'Вы — камикадзе! Выберите, кого забрать с собой на тот свет, или никого.'
          : 'Камикадзе погиб и выбирает, кого забрать с собой…';
    }
    if (!me.alive && lastWordOpen())
      return 'Вы погибли. У вас есть последнее слово — напишите его в общий чат, пока роли других игроков скрыты.';
    if (!me.alive) return 'Вы мертвы — наблюдайте за игрой и читайте общий чат.';
    if (st.phase === 'night') {
      const chosen = me.action ? 'Цель выбрана. Можно передумать, пока не рассвело.' : null;
      if (me.role === 'mafia') {
        if (st.players.some((p) => p.alive && p.role === 'don')) return 'Убийство решает Дон — ждите его решения.';
        return me.action ? chosen : 'Выберите, кого убить этой ночью.';
      }
      if (me.role === 'don') return me.action ? chosen : 'Вы — Дон. Выберите, кого убить этой ночью.';
      if (me.role === 'doctor') return me.action ? chosen : 'Выберите, кого вылечить этой ночью.';
      if (me.role === 'commissar') {
        if (commissarMode === 'shoot') {
          return me.action && me.mode === 'shoot'
            ? 'Цель выстрела выбрана. Если ошибётесь — раскроете себя!'
            : 'Выстрел: если цель не мафия — все узнают, кто вы!';
        }
        return me.action && me.mode === 'check'
          ? 'Цель проверки выбрана. Можно передумать.'
          : 'Выберите, кого проверить, или переключитесь на выстрел.';
      }
      if (me.role === 'maniac') return me.action ? chosen : 'Выберите, кого убить этой ночью.';
      if (me.role === 'prostitute')
        return me.action
          ? 'Цель выбрана. Можно передумать, пока не рассвело.'
          : 'Выберите, к кому пойти: завтра он не сможет голосовать и писать в чат.';
      if (me.role === 'lunatic') return me.action ? chosen : 'Выберите, за кем следить этой ночью.';
      if (me.role === 'sergeant') return 'Спите крепко. Комиссар и его проверки — в вашей карточке роли.';
      return 'Спите крепко. Ночью город молчит…';
    }
    if (st.phase === 'day') {
      if (me.blocked) return 'Вас лишили права голоса и чата до конца дня — сегодня вы только наблюдаете.';
      if (st.daySkip && st.daySkip.you)
        return `Вы за то, чтобы закончить обсуждение (${st.daySkip.count}/${st.daySkip.needed}). Ждём остальных…`;
      return 'Обсуждайте в чате: кто ведёт себя подозрительно? Когда закончите — нажмите «Закончить день».';
    }
    if (st.phase === 'vote') {
      const anon = st.settings.anonymousVote ? ' Голосование анонимное — никто не видит, кто за кого голосует.' : '';
      if (me.blocked) return 'Вас лишили права голоса до конца дня. Дождитесь ночи.' + anon;
      if (me.action === 'skip') return 'Вы воздержались. Можно переголосовать.' + anon;
      if (me.action) return 'Голос отдан. Можно поменять, пока идёт голосование.' + anon;
      return 'Кликните по карточке игрока, чтобы отдать голос.' + anon;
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
      kamikaze: '💥 Последний выбор камикадзе',
      ended: winnerTitle(st.winner),
    };
    els.banner.dataset.phase = st.phase;
    els.banner.innerHTML = `<div class="banner-title">${esc(titles[st.phase] || '')}</div><div class="banner-hint">${esc(
      phaseHint() || ''
    )}</div>`;

    renderSettings();

    // Карточка роли
    if (me.role) {
      const info = ROLE_INFO[me.role];
      let extra = '';
      if (isMafiaTeam(me.role)) {
        const allies = st.players.filter((p) => !p.isYou && p.role && isMafiaTeam(p.role));
        const allyText = allies.length
          ? `<div class="role-extra">Сообщники: ${allies
              .map((a) => `${esc(a.name)} (${ROLE_INFO[a.role].name})${a.alive ? '' : ' 💀'}`)
              .join(', ')}</div>`
          : `<div class="role-extra">${
              me.role === 'don' ? 'Вы — единственный представитель мафии.' : 'Вы — единственный мафия.'
            }</div>`;
        let donNote = '';
        if (me.role === 'mafia' && st.players.some((p) => p.alive && p.role === 'don')) {
          donNote =
            '<div class="role-extra muted">Пока Дон жив, жертву ночью выбирает он. Если Дон погибнет — вы можете стать новым Доном.</div>';
        }
        extra = allyText + donNote;
      } else if (me.role === 'commissar') {
        if (me.checks.length) {
          extra = `<div class="role-extra"><div class="checks-title">Ваши проверки</div>${me.checks
            .map((c) => {
              const ri = ROLE_INFO[c.role] || { icon: '❔', name: 'Неизвестно' };
              const badRole = isMafiaTeam(c.role) || c.role === 'maniac';
              return `<div class="check ${badRole ? 'bad' : 'good'}">${ri.icon} ${esc(c.name)} — ${esc(ri.name)}</div>`;
            })
            .join('')}</div>`;
        } else {
          extra = '<div class="role-extra muted">Проверок пока не было.</div>';
        }
      } else if (me.role === 'sergeant') {
        const head = me.knowsCommissar
          ? `<div class="role-extra"><b>Комиссар:</b> ${esc(me.knowsCommissar.name)}${
              me.knowsCommissar.alive ? '' : ' 💀'
            }</div>`
          : '<div class="role-extra muted">В этой игре комиссара нет.</div>';
        if (me.checks.length) {
          extra =
            head +
            `<div class="role-extra"><div class="checks-title">Проверки комиссара</div>${me.checks
              .map((c) => {
                const ri = ROLE_INFO[c.role] || { icon: '❔', name: 'Неизвестно' };
                const badRole = isMafiaTeam(c.role) || c.role === 'maniac';
                return `<div class="check ${badRole ? 'bad' : 'good'}">${ri.icon} ${esc(c.name)} — ${esc(ri.name)}</div>`;
              })
              .join('')}</div>`;
        } else {
          extra = head + '<div class="role-extra muted">Комиссар ещё никого не проверял.</div>';
        }
      } else if (me.role === 'lunatic') {
        if (me.clues.length) {
          extra = `<div class="role-extra"><div class="checks-title">Ваши наблюдения</div>${me.clues
            .map(
              (c) =>
                `<div class="clue">Ночь ${c.round}: погиб ${esc(c.victim)} — убийца один из: ${c.options
                  .map((o) => esc(o.name))
                  .join(', ')}</div>`
            )
            .join('')}</div>`;
        } else {
          extra = '<div class="role-extra muted">Вы ещё никого не выследили.</div>';
        }
      } else if (me.role === 'prostitute') {
        extra =
          '<div class="role-extra muted">Игрок, к которому вы придёте, узнает об этом утром и не сможет голосовать и писать в чат до конца дня.</div>';
      } else if (me.role === 'kamikaze') {
        extra = '<div class="role-extra muted">Если вас убьют или изгонят — вы заберёте с собой одного игрока.</div>';
      } else if (me.role === 'doctor') {
        const lines = [];
        if (me.lastDoctorTarget) {
          const prevT = st.players.find((p) => p.id === me.lastDoctorTarget);
          if (prevT) lines.push(`Прошлой ночью лечили: ${esc(prevT.name)} — сегодня его лечить нельзя.`);
        }
        lines.push(`Самолечение: ${me.canSelfHeal ? 'доступно (один раз за игру)' : 'уже использовано'}.`);
        extra = `<div class="role-extra muted">${lines.join('<br>')}</div>`;
      }

      els.roleCard.className = `role-card role-${me.role}`;
      els.roleCard.innerHTML = `<div class="role-head">
          <span class="role-icon">${info.icon}</span>
          <div>
            <div class="role-name">Вы — ${esc(info.name)}</div>
            ${
              me.alive
                ? ''
                : lastWordOpen()
                ? '<div class="dead-note last-word-note">🕯 Вы мертвы — у вас есть последнее слово</div>'
                : '<div class="dead-note">💀 Вы мертвы и наблюдаете за игрой</div>'
            }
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

  function settingsWarnings(cfg, n) {
    const { specials, killers } = settingsInfo(cfg);
    const out = [];
    if (specials > n)
      out.push(
        `<div class="s-warn bad">Ролей на ${specials - n} больше, чем игроков — уберите роли или позовите ещё игроков.</div>`
      );
    if (killers === 0) out.push('<div class="s-warn bad">Нужна хотя бы одна роль-убийца: мафия, дон или маньяк.</div>');
    if (!out.length && cfg.sergeant && !cfg.commissar)
      out.push('<div class="s-warn">Сержант без комиссара: знать некого, служебного чата не будет.</div>');
    if (!out.length && cfg.don && cfg.mafia > 0)
      out.push(
        '<div class="s-warn">Пока Дон жив, убийство решает он; после его смерти роль перейдёт случайной мафии.</div>'
      );
    if (!out.length && cfg.don && cfg.mafia === 0)
      out.push('<div class="s-warn">Дон — единственный мафиози: убийство за ним.</div>');
    return out.join('');
  }

  function renderSettings() {
    const st = state;
    const me = st.you;
    if (st.phase !== 'lobby') {
      els.roomSettings.classList.add('hidden');
      settingsSig = '';
      return;
    }
    const isHost = st.hostId === me.id;
    const cfg = st.settings;
    const n = st.players.length;
    const sig = JSON.stringify([cfg, isHost, n]);
    els.roomSettings.classList.remove('hidden');
    if (sig === settingsSig) return;
    settingsSig = sig;

    if (isHost) {
      const roles = [
        ['mafia', '🔪', 'Мафия', 'до 3, убивают ночью'],
        ['don', '👑', 'Дон', 'решает убийство'],
        ['doctor', '💉', 'Доктор', 'лечит ночью'],
        ['commissar', '🕵️', 'Комиссар', 'проверка или выстрел'],
        ['sergeant', '🎖️', 'Сержант', 'знает комиссара и его проверки'],
        ['prostitute', '💋', 'Проститутка', 'лишает голоса и чата на день'],
        ['lunatic', '🌙', 'Лунатик', 'следит за жертвой ночью'],
        ['kamikaze', '💣', 'Камикадзе', 'забирает одного после смерти'],
        ['maniac', '🪓', 'Маньяк', 'убивает всех'],
      ];
      const { specials } = settingsInfo(cfg);
      const civ = n - specials;
      const rows = roles
        .map(([key, icon, label, hint]) => {
          const v = cfg[key];
          const max = ROLE_LIMITS[key][1];
          return `<div class="s-row">
            <span class="s-label">${icon} ${label} <span class="s-note">${hint}</span></span>
            <div class="stepper">
              <button class="step" data-role="${key}" data-dir="-1" ${v <= 0 ? 'disabled' : ''} aria-label="Меньше: ${label}">−</button>
              <span class="s-max">${v}</span>
              <button class="step" data-role="${key}" data-dir="1" ${v >= max ? 'disabled' : ''} aria-label="Больше: ${label}">+</button>
            </div>
          </div>`;
        })
        .join('');
      const dayS = Math.round(cfg.dayMs / 1000);
      const nightS = Math.round(cfg.nightMs / 1000);
      els.roomSettings.innerHTML = `
        <div class="settings-head"><span>⚙️ Настройки комнаты</span><span class="s-note">меняет хост</span></div>
        <div class="s-roles">
          ${rows}
          <div class="s-row">
            <span class="s-label">👤 Мирные жители <span class="s-note">остальные слоты</span></span>
            <span class="s-civ${civ < 0 ? ' bad' : ''}">${civ >= 0 ? `×${civ}` : 'не хватает игроков'}</span>
          </div>
        </div>
        <div class="s-times">
          <label class="s-time">
            <span>☀️ Днём на переговоры: <b data-out="dayMs">${dayS} с</b></span>
            <input type="range" data-time="dayMs" min="15" max="300" step="5" value="${dayS}">
          </label>
          <label class="s-time">
            <span>🌙 Время на ночные действия: <b data-out="nightMs">${nightS} с</b></span>
            <input type="range" data-time="nightMs" min="10" max="180" step="5" value="${nightS}">
          </label>
        </div>
        <label class="s-check">
          <input type="checkbox" data-anon ${cfg.anonymousVote ? 'checked' : ''}>
          <span>Анонимное голосование <span class="s-note">${
            cfg.anonymousVote ? '— никто не видит, кто за кого голосует' : '— видно, кто за кого голосует'
          }</span></span>
        </label>
        ${settingsWarnings(cfg, n)}`;
    } else {
      const { specials } = settingsInfo(cfg);
      const civ = n - specials;
      const bits = [];
      if (cfg.mafia) bits.push(`🔪 Мафия ×${cfg.mafia}`);
      if (cfg.don) bits.push('👑 Дон');
      if (cfg.doctor) bits.push('💉 Доктор');
      if (cfg.commissar) bits.push('🕵️ Комиссар');
      if (cfg.sergeant) bits.push('🎖️ Сержант');
      if (cfg.prostitute) bits.push('💋 Проститутка');
      if (cfg.lunatic) bits.push('🌙 Лунатик');
      if (cfg.kamikaze) bits.push('💣 Камикадзе');
      if (cfg.maniac) bits.push('🪓 Маньяк');
      if (civ > 0) bits.push(`👤 Мирные ×${civ}`);
      if (!bits.length) bits.push('👤 Только мирные');
      bits.push(`☀️ День ${secStr(cfg.dayMs)}`);
      bits.push(`🌙 Ночь ${secStr(cfg.nightMs)}`);
      bits.push(cfg.anonymousVote ? '🗳 Голосование: анонимно' : '🗳 Голосование: открыто');
      els.roomSettings.innerHTML = `
        <div class="settings-head"><span>⚙️ Настройки комнаты</span><span class="s-note">задаёт хост</span></div>
        <div class="s-summary">${bits.map((b) => `<span class="chip2">${esc(b)}</span>`).join('')}</div>
        ${settingsWarnings(cfg, n)}`;
    }
  }

  function renderActions() {
    const st = state;
    const me = st.you;
    const isHost = st.hostId === me.id;
    let html = '';

    if (!me.alive && lastWordOpen()) {
      const left = Math.ceil(Math.max(0, lastWordDeadline - Date.now()) / 1000);
      html += `<div class="action-row last-word-row">
        <span class="hint last-word-hint">🕯 Последнее слово: напишите сообщение в чат (осталось <b id="lastWordLeft">${left}</b> с). Пока оно не сказано, роли остальных скрыты.</span>
        <button class="btn ghost small" data-act="lastWordSkip">Пропустить</button>
      </div>`;
    }

    if (st.phase === 'night' && me.alive && me.role === 'commissar') {
      html += `<div class="action-row">
        <button class="btn small${commissarMode === 'check' ? ' primary' : ''}" data-act="cmode" data-mode="check">🔍 Проверить</button>
        <button class="btn small${commissarMode === 'shoot' ? ' primary' : ''}" data-act="cmode" data-mode="shoot">🔫 Выстрелить</button>
        ${
          commissarMode === 'shoot'
            ? '<span class="hint warn-hint">Ошибётесь — все узнают, что комиссар это вы!</span>'
            : ''
        }
      </div>`;
    }

    if (st.phase === 'kamikaze' && me.kamikazeTurn) {
      html += `<div class="action-row">
        <button class="btn small" data-act="kamikazeSkip">🕊 Никого не забирать</button>
        <span class="hint">Или кликните по карточке игрока, чтобы забрать его с собой.</span>
      </div>`;
    }

    if (st.phase === 'day' && me.alive && !me.blocked && st.daySkip) {
      html += `<div class="action-row">
        <button class="btn ghost small" data-act="skipDay" ${st.daySkip.you ? 'disabled' : ''}>⏭ Закончить день (${st.daySkip.count}/${st.daySkip.needed})</button>
      </div>`;
    }

    if (st.phase === 'vote' && me.alive) {
      html += me.blocked
        ? '<div class="action-row"><span class="hint warn-hint">🤐 Вас лишили права голоса до конца дня.</span></div>'
        : '<div class="action-row"><button class="btn small" data-act="skip">🤐 Воздержаться</button></div>';
    }

    if (st.phase === 'lobby') {
      html += '<button class="btn ghost" data-act="invite">🔗 Пригласить друзей</button>';
    }

    if (st.phase === 'lobby' && isHost) {
      const { specials, killers } = settingsInfo(st.settings);
      const canStart =
        st.players.length >= st.minPlayers && specials <= st.players.length && killers > 0;
      const canAdd = st.players.length < st.maxPlayers;
      html += `<button class="btn primary" data-act="start" ${canStart ? '' : 'disabled'}>▶ Начать игру (${st.players.length}/${st.minPlayers})</button>`;
      html += `<button class="btn" data-act="addBot" ${canAdd ? '' : 'disabled'}>🤖 Добавить бота</button>`;
    }

    if (isHost && (st.phase === 'day' || st.phase === 'vote')) {
      html += `<button class="btn ghost small" data-act="skipPhase">⏩ Пропустить фазу</button>`;
    }

    if (st.phase === 'ended') {
      if (isHost) html += '<button class="btn primary" data-act="restart">🔄 Играть снова</button>';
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
    const tabs =
      me.chatChannels && me.chatChannels.length
        ? me.chatChannels
        : [{ key: 'all', label: 'Общий', canWrite: me.alive }];
    if (!tabs.some((c) => c.key === activeChatTab)) activeChatTab = tabs[0].key;
    const active = tabs.find((c) => c.key === activeChatTab) || tabs[0];

    const titles = { all: 'Чат', mafia: 'Чат мафии', police: 'Чат комиссара и сержанта' };
    els.chatTitle.textContent = titles[active.key] || 'Чат';

    if (els.chatTabs) {
      els.chatTabs.innerHTML =
        tabs.length > 1
          ? tabs
              .map(
                (c) =>
                  `<button class="chat-tab${c.key === active.key ? ' active' : ''}${
                    c.canWrite ? '' : ' readonly'
                  }" data-chat-tab="${c.key}">${esc(c.label)}</button>`
              )
              .join('')
          : '';
    }

    const msgs = st.chat.filter((m) => m.channel === active.key);
    if (!msgs.length) {
      els.chat.innerHTML = '<div class="chat-empty">Сообщений пока нет</div>';
    } else {
      els.chat.innerHTML = msgs
        .map(
          (m) => `<div class="msg${m.from === me.id ? ' mine' : ''}${m.channel !== 'all' ? ' secret' : ''}${
            m.lastWord ? ' last-word' : ''
          }">
            <div class="msg-head"><span class="msg-name">${m.lastWord ? '🕯 ' : ''}${esc(m.name)}</span><span>${timeStr(
            m.ts
          )}</span></div>
            <div class="msg-text">${esc(m.text)}</div>
          </div>`
        )
        .join('');
    }
    if (near) els.chat.scrollTop = els.chat.scrollHeight;

    const lwOpen = active.key === 'all' && lastWordOpen();
    const canWrite = !!active.canWrite || lwOpen;
    els.chatInput.disabled = !canWrite;
    els.chatInput.placeholder = lwOpen
      ? '🕯 Ваше последнее слово…'
      : !canWrite
      ? !me.alive
        ? 'Мёртвые читают общий чат, но писать не могут'
        : me.blocked
        ? 'Вам запрещено писать в чат до конца дня'
        : active.key === 'all' && st.phase === 'night'
        ? 'Ночью город молчит…'
        : 'Сейчас писать нельзя'
      : active.key === 'mafia'
      ? 'Только мафия слышит вас…'
      : active.key === 'police'
      ? 'Только комиссар и сержант видят это…'
      : 'Сообщение…';
    els.chatForm.querySelector('button').disabled = !canWrite;
  }

  // ------------------------------------------------------------ timer

  setInterval(() => {
    const lwLeft = lastWordDeadline ? Math.max(0, lastWordDeadline - Date.now()) : 0;
    const lwEl = document.getElementById('lastWordLeft');
    if (lwEl) lwEl.textContent = String(Math.ceil(lwLeft / 1000));
    if (state && state.you && state.you.lastWordInMs > 0 && lastWordDeadline && lwLeft <= 0) {
      state.you.lastWordInMs = 0;
      render();
    }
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
    hideDeathFlash();
    shownDeathAt = 0;
    lastWordDeadline = 0;
    activeChatTab = 'all';
    lastRoomCode = null;
    els.connBanner.classList.add('hidden');
    showScreen('menu');
  }

  els.chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = els.chatInput.value.trim();
    if (!text) return;
    const ok = lastWordOpen()
      ? send({ type: 'lastWord', text })
      : send({ type: 'chat', text, channel: activeChatTab });
    if (ok) els.chatInput.value = '';
    else toast('Нет соединения с сервером');
  });

  if (els.chatTabs) {
    els.chatTabs.addEventListener('click', (e) => {
      const b = e.target.closest('[data-chat-tab]');
      if (!b) return;
      activeChatTab = b.dataset.chatTab;
      renderChat();
    });
  }

  els.actions.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    if (act === 'cmode') {
      commissarMode = btn.dataset.mode === 'shoot' ? 'shoot' : 'check';
      render();
    } else if (act === 'start') send({ type: 'start' });
    else if (act === 'addBot') send({ type: 'addBot' });
    else if (act === 'restart') send({ type: 'restart' });
    else if (act === 'skip') send({ type: 'action', targetId: 'skip' });
    else if (act === 'skipPhase') send({ type: 'skip' });
    else if (act === 'skipDay') send({ type: 'skipDay' });
    else if (act === 'kamikazeSkip') send({ type: 'action', targetId: 'skip' });
    else if (act === 'lastWordSkip') send({ type: 'lastWordSkip' });
    else if (act === 'invite') copyInviteLink();
  });

  els.players.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-remove]');
    if (rm) {
      send({ type: 'removeBot', playerId: rm.dataset.remove });
      return;
    }
    const card = e.target.closest('.pcard.target');
    if (card) {
      const payload = { type: 'action', targetId: card.dataset.id };
      if (state && state.phase === 'night' && state.you.role === 'commissar') payload.mode = commissarMode;
      send(payload);
    }
  });

  // Настройки комнаты (только лобби)
  els.roomSettings.addEventListener('click', (e) => {
    const stepBtn = e.target.closest('[data-role]');
    if (!stepBtn || stepBtn.disabled) return;
    if (!state || state.phase !== 'lobby' || state.hostId !== state.you.id) return;
    const key = stepBtn.dataset.role;
    const lim = ROLE_LIMITS[key];
    if (!lim) return;
    const dir = Number(stepBtn.dataset.dir) > 0 ? 1 : -1;
    const cur = Number(state.settings[key]) || 0;
    const val = Math.max(lim[0], Math.min(lim[1], cur + dir));
    if (val === cur) return;
    const next = { ...state.settings, [key]: val };
    state.settings = next;
    settingsSig = '';
    send({ type: 'settings', settings: next });
    render();
  });

  els.roomSettings.addEventListener('input', (e) => {
    const r = e.target.closest('input[data-time]');
    if (!r) return;
    const out = els.roomSettings.querySelector(`[data-out="${r.dataset.time}"]`);
    if (out) out.textContent = `${r.value} с`;
  });

  els.roomSettings.addEventListener('change', (e) => {
    if (!state || state.phase !== 'lobby' || state.hostId !== state.you.id) return;
    const r = e.target.closest('input[data-time]');
    if (r) {
      const key = r.dataset.time; // 'dayMs' | 'nightMs'
      if (key !== 'dayMs' && key !== 'nightMs') return;
      const ms = Math.max(0, Math.round(Number(r.value))) * 1000;
      const next = { ...state.settings, [key]: ms };
      state.settings = next;
      settingsSig = '';
      send({ type: 'settings', settings: next });
      return;
    }
    const cb = e.target.closest('input[data-anon]');
    if (cb) {
      const next = { ...state.settings, anonymousVote: !!cb.checked };
      state.settings = next;
      settingsSig = '';
      send({ type: 'settings', settings: next });
    }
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
