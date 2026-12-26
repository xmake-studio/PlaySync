import {shareable} from './page.js';
import {DEFAULT_HOST, endpoint, endpointLabel} from './endpoint.js';

const $ = selector => document.querySelector(selector);
const show = (selector, value) => { $(selector).hidden = !value; };
const label = (selector, text) => { $(selector).textContent = text; };
const icon = (selector, name) => $(selector + ' use').setAttribute('href', '#' + name);
const group = code => code.match(/.{1,4}/g)?.join(' ') || '';
const clean = () => $('#code').value.toUpperCase().replace(/[\s-]/g, '');
const player = () => players[$('#players').selectedIndex];
const clock = seconds => {
  const n = Math.floor(seconds);
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60]
    .slice(n >= 3600 ? 0 : 1).map(t => String(t).padStart(2, '0')).join(':');
};

let players = [], tabId, pageUrl, room, busy = false, scanning = false, scanError = '', copied;
let saved = endpoint();

function serverLabel() {
  const active = room?.endpoint || saved;
  label('#server', endpointLabel(active));
  $('#server').title = active;
}
function previewServer() {
  let warning = '', address = '';
  try {
    address = endpoint($('#address').value);
    if (address.startsWith('ws:')) warning = 'Соединение без шифрования. Для интернета используйте wss://';
  } catch (e) { warning = e.message; }
  label('#destination', address);
  label('#warning', warning);
  show('#warning', warning);
  $('#save').disabled = !address;
  return address;
}
function preferences(open) {
  show('#preferences', open);
  show('main', !open);
  show('#guide', !open);
  show('#tips', false);
  show('#nextRoom', room);
  icon('#settings', open ? 'close' : 'gear');
  $('#settings').ariaExpanded = String(open);
  $('#settings').title = $('#settings').ariaLabel = open ? 'Закрыть настройки' : 'Настройки сервера';
  if (open) {
    $('#address').value = endpointLabel(saved);
    previewServer();
  }
}
$('#settings').onclick = () => preferences($('#preferences').hidden);
$('#address').oninput = previewServer;
$('#reset').onclick = () => {
  $('#address').value = DEFAULT_HOST;
  previewServer();
};
$('#preferences').onsubmit = async e => {
  e.preventDefault();
  const address = previewServer();
  if (!address) return;
  if (address === endpoint()) await chrome.storage.local.remove('endpoint');
  else await chrome.storage.local.set({endpoint: address});
  saved = address;
  serverLabel();
  preferences(false);
  message('');
};
async function ask(type, data = {}) {
  const response = await chrome.runtime.sendMessage({type, ...data});
  if (response?.failure) throw Error(response.failure);
  return response;
}
function message(text) {
  label('#error', text || '');
  show('#error', text);
}
function buttons() {
  const disabled = busy || scanning || !player()?.ready;
  $('#create').disabled = disabled;
  $('#enter').disabled = busy || (disabled && !$('#follow').checked) || !/^[A-HJ-NP-Z2-9]{12}$/.test(clean());
  $('#scan').disabled = busy || scanning;
  $('#players').disabled = busy;
}
function media() {
  const v = room?.player || player();
  const warning = room?.waiting ? 'Ждём фильм. Если нужно, запустите его на сайте и нажмите ↻.' :
    !room && !v && $('#follow').checked ? '' :
    scanError || (room && !room.player ? 'Плеер исчез. Найдите видео заново кнопкой ↻.' :
    !v ? 'Откройте фильм и запустите его. Затем повторите поиск кнопкой ↻.' :
    !v.ready ? 'Запустите видео. Прямые эфиры не поддерживаются.' :
    !room && !pageUrl ? 'Этот адрес нельзя передать. Комната будет без ссылки.' :
    v.blocked ? 'Chrome ожидает нажатия. Запустите видео на странице фильма.' : '');
  label('#notice', warning);
  show('#notice', warning);
  label('#host', v?.host || 'Видео не найдено');
  label('#meta', !v ? (room ? 'Ожидаем видео' : 'Откройте фильм или введите код ниже') : !v.ready ? 'Нет длительности' :
    (v.buffering ? 'Загрузка' : v.playing ? 'Идёт просмотр' : 'Пауза') + '  ·  ' + clock(v.position) + ' / ' + clock(v.duration));
  label('#videoLabel', room ? 'Видео в комнате' : 'Видео в этой вкладке');
  show('#focus', room && room.tabId !== tabId);
  show('#replace', room && !room.player && player()?.ready);
  show('#sharing', !room && v?.ready && pageUrl);
  show('#preview', $('#share').checked);
  if (room?.player && players.some(p => p.id === room.player.id)) $('#players').value = room.player.id;
  buttons();
}
async function scan() {
  scanning = true;
  scanError = '';
  buttons();
  const prev = room?.player?.id || player()?.id;
  try {
    players = (await ask('scan', {tabId})).players;
  } catch (e) {
    scanError = e.message;
    players = [];
  }
  const list = $('#players');
  list.replaceChildren();
  for (const [i, p] of players.entries()) {
    const option = new Option('№ ' + (i + 1), p.id);
    option.title = p.host + ' · ' + p.width + '×' + p.height + ' · ' + clock(p.duration);
    option.disabled = !p.ready;
    list.add(option);
  }
  if (players.some(p => p.id === prev && p.ready)) list.value = prev;
  show('#players', players.length > 1);
  scanning = false;
  media();
}
async function render(result) {
  const previous = room;
  room = result.room;
  serverLabel();
  show('#home', !room);
  show('#room', room);
  document.body.classList.toggle('connected', !!room?.online);
  label('#latency', room?.online ? room.latency + ' мс' : '');
  if (room) {
    const {online, code, count, player: v} = room;
    label('#presence', !online ? (code ? 'Восстанавливаем связь…' : 'Подключение…') :
      count >= 2 ? 'Смотрите вместе' : 'Ждём зрителей');
    label('#people span', online ? count + ' / ' + room.capacity : '—');
    show('#limits', room.owner);
    show('#limitError', room.capacityRejected);
    if (room.owner) {
      const select = $('#capacity');
      select.disabled = !online;
      for (const option of select.options) option.disabled = Number(option.value) < count;
      if (select.value !== String(room.capacity)) select.value = String(room.capacity);
    }
    label('#secret', group(code) || '…');
    $('#invite').disabled = !code;
    icon('#toggle', v?.playing ? 'pause' : 'play');
    $('#toggle').ariaLabel = v?.playing ? 'Пауза' : 'Воспроизведение';
    for (const b of document.querySelectorAll('[data-action]')) b.disabled = !v?.ready || !online;
  } else if (previous) {
    await scan();
  }
  if (result.error) message(result.error);
  media();
}
async function action(type, data) {
  if (busy) return;
  busy = true;
  message('');
  buttons();
  try {
    await render(await ask(type, data));
  } catch (err) {
    message(err.message);
  } finally {
    busy = false;
    buttons();
  }
}
$('#guide').onclick = () => show('#tips', $('#tips').hidden);
for (let n = 2; n <= 10; n++) $('#capacity').add(new Option(String(n), String(n)));
$('#capacity').onchange = () => ask('capacity', {capacity: Number($('#capacity').value)})
  .catch(() => show('#limitError', true));
$('#scan').onclick = scan;
$('#replace').onclick = () => action('select', {player: player()});
$('#players').onchange = () => room ? action('select', {player: player()}) : media();
$('#share').onchange = media;
$('#follow').onchange = media;
$('#create').onclick = () => action('start', {player: player(), code: '', share: $('#share').checked ? pageUrl : ''});
$('#code').oninput = () => {
  $('#code').value = group(clean().slice(0, 12));
  message('');
  buttons();
};
$('#join').onsubmit = e => {
  e.preventDefault();
  if (!$('#enter').disabled) action('start', {player: player(), code: clean(), follow: $('#follow').checked, tabId});
};
$('#invite').onclick = async () => {
  try {
    await navigator.clipboard.writeText(group(room.code));
    label('#copyLabel', 'Код скопирован');
    icon('#invite', 'tick');
  } catch {
    const selection = window.getSelection();
    selection.selectAllChildren($('#secret'));
    label('#copyLabel', 'Скопируйте код вручную');
  }
  clearTimeout(copied);
  copied = setTimeout(() => {
    label('#copyLabel', 'Код комнаты');
    icon('#invite', 'copy');
  }, 1800);
};
for (const b of document.querySelectorAll('[data-action]')) {
  b.onclick = () => action('control', {action: b.dataset.action});
}
$('#leave').onclick = () => action('leave');
$('#focus').onclick = async () => { await action('focus'); window.close(); };

async function init() {
  saved = endpoint((await chrome.storage.local.get('endpoint')).endpoint);
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  tabId = tab.id;
  pageUrl = shareable(tab.url);
  if (pageUrl) {
    label('#domain', new URL(pageUrl).host);
    label('#url', pageUrl);
  }
  await render(await ask('status'));
  await scan();
  setInterval(async () => {
    if (busy || scanning || !room) return;
    const result = await ask('status');
    if (!busy && !scanning && room) await render(result);
  }, 700);
}
init().catch(e => message(e.message));
