import {shareable} from './page.js';
import {endpoint} from './endpoint.js';

const now = () => performance.timeOrigin + performance.now();
const errors = {
  4000: 'Сервер отклонил запрос. Обновите расширение.',
  4001: 'Комната не найдена. Проверьте код или создайте новую.',
  4002: 'Все места заняты. Попросите создателя комнаты увеличить лимит.',
  4003: 'Сервер занят. Попробуйте чуть позже.',
  4004: 'Это подключение заменено другим.',
  4005: 'Слишком много команд. Подключитесь ещё раз.'
};

let session, socket, retry, heartbeat, lastState, recovery;
let online = false, count = 0, latency = 0, attempts = 0, error = '';
let missing = false, blocked = false;

async function scan(tabId) {
  const frames = await chrome.scripting.executeScript({
    target: {tabId, allFrames: true}, files: ['player.js'], injectImmediately: true
  });
  const main = frames.find(f => f.frameId === 0)?.documentId;
  return frames.flatMap(f => (f.result || []).map(v => ({
    ...v, tabId, main, documentId: f.documentId
  }))).sort((a, b) => b.score - a.score);
}

async function tell(s, type, fields = {}) {
  if (!s.documentId) return null;
  return chrome.tabs.sendMessage(s.tabId, {type, token: s.token, ...fields}, {documentId: s.documentId});
}

function badge() {
  const warn = missing || blocked || !online || session?.waiting;
  chrome.action.setBadgeBackgroundColor({color: warn ? '#ffd27b' : '#6af2c8'});
  chrome.action.setBadgeText({text: !session ? '' : warn ? '!' : String(count)});
}

function disconnect(reason = '') {
  const old = session, ws = socket;
  session = socket = lastState = null;
  online = blocked = missing = false;
  count = attempts = latency = 0;
  error = reason;
  clearTimeout(retry);
  clearTimeout(recovery);
  clearInterval(heartbeat);
  ws?.close();
  if (old) tell(old, 'stop').catch(() => {});
  chrome.storage.session.remove('room');
  chrome.alarms.clear('reconnect');
  badge();
}

// A site may replace the <video> or its iframe without navigating the main page.
// Rebind only when there is one unambiguous match for the original film.
function recover(s, token, attempt = 0) {
  if (session !== s || s.token !== token || (missing && !attempt)) return;
  missing = true;
  badge();
  const valid = () => session === s && s.token === token && missing;
  recovery = setTimeout(async () => {
    if (!valid()) return;
    const players = await scan(s.tabId).catch(() => []);
    if (!valid()) return;
    const found = players.filter(p => p.main === s.main && p.ready && Math.abs(p.duration - s.duration) < 2);
    if (found.length === 1) {
      try { await bind(found[0], s); return; } catch { /* the page changed again */ }
    }
    if (attempt < 5 && valid()) recover(s, token, attempt + 1);
  }, Math.min(5000, 500 * 2 ** attempt));
}

// A code opens the creator's page once. Navigating later never moves the peer.
async function openMovie(s, msg) {
  const url = shareable(msg.url);
  if (!url || !Number.isFinite(msg.duration)) {
    return disconnect('Нет доступной ссылки. Откройте фильм, снимите галочку «Открыть страницу друга» и войдите по коду.');
  }
  const current = await chrome.tabs.get(s.tabId).catch(() => null);
  if (session !== s) return;
  if (current?.url !== url) {
    const tab = await chrome.tabs.create({url, active: true});
    if (session !== s) return;
    s.tabId = tab.id;
  }
  s.duration = msg.duration;
  s.waiting = true;
  chrome.storage.session.set({room: s});
  findMovie(s);
}

function findMovie(s, attempt = 0) {
  clearTimeout(recovery);
  recovery = setTimeout(async () => {
    if (session !== s || !s.waiting) return;
    const players = await scan(s.tabId).catch(() => []);
    if (session !== s || !s.waiting) return;
    const matches = players.filter(p => p.ready && Math.abs(p.duration - s.duration) < 2);
    if (matches.length === 1) {
      try { await bind(matches[0], s); return; } catch { /* still loading */ }
    }
    if (attempt < 32) findMovie(s, attempt + 1);
  }, Math.min(4000, 300 * (attempt + 1)));
}

function apply(force = false) {
  const s = session;
  if (!s?.documentId || missing || !lastState) return;
  const token = s.token;
  tell(s, 'apply', {state: lastState, force}).then(ok => {
    if (!ok) recover(s, token);
  }).catch(() => recover(s, token));
}

function transmit(type, state) {
  const delay = Math.min(2, Math.max(0, (now() - state.at + latency / 2) / 1000));
  const link = type === 'create' && session.share ? {url: session.share, duration: session.duration} : {};
  socket.send(JSON.stringify({type, client: session.client, position: state.position,
    rate: state.rate, playing: state.playing, delay, ...link}));
}

function connect() {
  const s = session;
  if (!s || socket) return;
  clearTimeout(retry);
  const ws = socket = new WebSocket(s.endpoint);
  let hello, received = now();
  const timeout = setTimeout(() => ws.close(), 10000);
  ws.onopen = async () => {
    if (ws !== socket) return;
    if (s.code) {
      hello = now();
      ws.send(JSON.stringify({type: 'join', code: s.code, client: s.client, follow: !!s.follow}));
    } else {
      const player = await tell(s, 'status').catch(() => null);
      if (ws !== socket || ws.readyState !== WebSocket.OPEN) return;
      if (!player?.ready) return disconnect('Выбранное видео недоступно.');
      hello = now();
      transmit('create', {...s.initial, position: player.position, playing: player.playing, at: hello});
    }
  };
  ws.onmessage = ({data}) => {
    if (ws !== socket) return;
    const msg = JSON.parse(data);
    received = now();
    if (msg.type === 'welcome') {
      clearTimeout(timeout);
      online = true;
      attempts = 0;
      latency = received - hello;
      s.code = msg.code;
      s.owner = msg.owner;
      if (s.owner) chrome.storage.session.set({hostRoom: {code: s.code, client: s.client, endpoint: s.endpoint}});
      s.joined = true;
      delete s.initial;
      delete s.share;
      if (s.follow) {
        delete s.follow;
        openMovie(s, msg).catch(() => {
          if (session === s) disconnect('Не удалось открыть страницу. Войдите со своим видео.');
        });
        if (session !== s) return;
      } else {
        chrome.storage.session.set({room: s});
        if (s.waiting) findMovie(s);
      }
      chrome.alarms.create('reconnect', {periodInMinutes: 1});
      heartbeat = setInterval(() => {
        if (ws !== socket || ws.readyState !== WebSocket.OPEN) return;
        if (now() - received > 25000) return ws.close();
        ws.send(JSON.stringify({type: 'ping', sent: now()}));
      }, 10000);
    } else if (msg.type === 'pong') {
      latency = latency * 0.7 + (received - msg.sent) * 0.3;
    }
    count = msg.count;
    s.capacity = msg.capacity ?? 2; // The original two-seat server omits this field.
    s.capacityRejected = msg.type === 'capacityRejected';
    if (msg.type === 'capacity' || s.capacityRejected) return;
    lastState = {position: msg.position, playing: msg.playing, rate: msg.rate,
      at: received - Math.min(2000, latency / 2)};
    if (!msg.playing) blocked = false;
    apply(msg.type === 'welcome');
    badge();
  };
  ws.onclose = event => {
    clearTimeout(timeout);
    if (ws !== socket) return;
    socket = null;
    online = false;
    clearInterval(heartbeat);
    if (errors[event.code]) return disconnect(errors[event.code]);
    if (!s.joined) return disconnect('Не удалось связаться с сервером. Проверьте подключение.');
    retry = setTimeout(connect, Math.min(10000, 800 * 2 ** attempts++));
    badge();
  };
}

async function bind(player, prev = null, start = {}) {
  if (!player?.ready) throw Error('Сначала запустите фильм на сайте.');
  const {tabId, documentId, main, id} = player;
  const s = {tabId, documentId, main, id, duration: player.duration, token: crypto.randomUUID(),
    client: prev?.client || start.client, code: prev?.code || start.code};
  const initial = await tell(s, 'bind', {id}).catch(() => null);
  if (!initial) throw Error('Плеер изменился. Повторите поиск.');
  if ((session || null) !== prev) {
    tell(s, 'stop').catch(() => {});
    return;
  }
  if (prev) {
    // Keep the connection: websocket callbacks refer to this same object.
    tell(prev, 'stop').catch(() => {});
    Object.assign(prev, s, {waiting: false});
    chrome.storage.session.set({room: prev});
    missing = blocked = false;
    apply(true);
    badge();
  } else {
    session = {...s, initial, share: start.share, endpoint: start.endpoint};
    error = '';
    connect();
    badge();
  }
}

async function status() {
  const s = session;
  if (!s) return {error};
  const player = await tell(s, 'status').catch(() => null);
  if (session !== s) return {error};
  if (!player && s.documentId) recover(s, s.token);
  else missing = false;
  blocked = !!player?.blocked;
  badge();
  return {room: {code: s.joined ? s.code : '', tabId: s.tabId, online, count, player,
    capacity: s.capacity, owner: s.owner, capacityRejected: s.capacityRejected, endpoint: s.endpoint,
    waiting: s.waiting, latency: Math.round(latency)}};
}

const ready = chrome.storage.session.get('room').then(({room}) => {
  if (!room) return;
  session = room;
  connect();
});

async function handle(msg, sender) {
  await ready;
  if (sender.url !== chrome.runtime.getURL('popup.html')) {
    if (!session || sender.tab?.id !== session.tabId || sender.documentId !== session.documentId ||
        msg.token !== session.token) return;
    if (msg.type === 'change' && online && socket?.readyState === WebSocket.OPEN) {
      blocked = false;
      transmit('set', msg.state);
    }
    if (msg.type === 'lost') recover(session, msg.token);
    if (msg.type === 'blocked') blocked = true;
    badge();
    return;
  }
  if (msg.type === 'scan') {
    const tabId = session?.tabId ?? msg.tabId;
    try { return {players: await scan(tabId)}; }
    catch { throw Error('Откройте страницу фильма и разрешите PlaySync доступ к сайту.'); }
  }
  if (msg.type === 'start' && !session) {
    // Pin the room and creator identity to the original server, including on reconnect.
    const address = endpoint((await chrome.storage.local.get('endpoint')).endpoint);
    const {hostRoom} = await chrome.storage.session.get('hostRoom');
    const returning = msg.code && hostRoom?.endpoint === address && hostRoom.code === msg.code;
    const client = returning ? hostRoom.client : crypto.randomUUID();
    if (msg.code && msg.follow) {
      session = {client, endpoint: address, tabId: msg.tabId, code: msg.code, follow: true, waiting: true};
      error = '';
      connect();
      badge();
    } else {
      if (msg.share && (msg.share !== shareable(msg.share) ||
          (await chrome.tabs.get(msg.player.tabId)).url !== msg.share)) {
        throw Error('Адрес изменился. Откройте расширение заново.');
      }
      await bind(msg.player, null, {code: msg.code, share: msg.share, client, endpoint: address});
    }
  }
  if (msg.type === 'select' && session) await bind(msg.player, session);
  if (msg.type === 'capacity' && session?.owner && online && socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({type: 'capacity', capacity: msg.capacity}));
  }
  if (msg.type === 'leave') disconnect();
  if (msg.type === 'focus' && session) {
    const tab = await chrome.tabs.update(session.tabId, {active: true});
    await chrome.windows.update(tab.windowId, {focused: true});
  }
  if (msg.type === 'control' && online) {
    if (msg.action === 'align') apply(true);
    else await tell(session, 'control', {action: msg.action});
  }
  return status();
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  handle(msg, sender).then(respond, e => respond({failure: e.message}));
  return true;
});
chrome.alarms.onAlarm.addListener(async alarm => {
  await ready;
  if (alarm.name === 'reconnect' && !socket && session) connect();
});
chrome.tabs.onRemoved.addListener(async id => {
  await ready;
  if (session?.tabId === id) disconnect();
});
chrome.tabs.onUpdated.addListener(async (id, changes) => {
  await ready;
  if (session?.tabId !== id || session.waiting || changes.status !== 'complete') return;
  const s = session;
  const [frame] = await chrome.scripting.executeScript({
    target: {tabId: id}, func: () => true
  }).catch(() => []);
  if (session === s && frame?.documentId !== s.main) disconnect('Вкладка перезагружена. Войдите в комнату снова.');
});
