export const DEFAULT_HOST = 'nl.xmake-games.ru';
const PATH = '/playsync/ws';

// Accept a bare host[:port] or an explicit HTTP(S) / WebSocket URL.
export function endpoint(input = DEFAULT_HOST) {
  const raw = input.trim();
  if (!raw || /[\s\\?#@]/.test(raw)) throw Error('Введите домен без пробелов, логина и параметров.');
  let url;
  try {
    const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'wss://' + raw;
    if (!/^(?:https?|wss?):\/\/[^/]/i.test(full)) throw Error();
    url = new URL(full);
    if (!url.hostname.startsWith('[') && !url.hostname.replace(/\.$/, '').split('.').every(
      part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))) throw Error();
    if (url.port === '0') throw Error();
  } catch {
    throw Error('Проверьте адрес сервера и порт. Например, sync.example.org:8443.');
  }
  url.protocol = ['http:', 'ws:'].includes(url.protocol) ? 'ws:' : 'wss:';
  if (url.pathname === '/') url.pathname = PATH;
  return url.href;
}

export function endpointLabel(address) {
  const url = new URL(address);
  return (url.protocol === 'ws:' ? 'ws://' : '') + url.host + (url.pathname === PATH ? '' : url.pathname);
}
