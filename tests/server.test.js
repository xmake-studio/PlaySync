import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import WebSocket from 'ws';
import {localServer} from './support.js';
import {shareable} from '../extension/page.js';
import {endpoint, endpointLabel} from '../extension/endpoint.js';

test('default server, domain names, ports, WebSocket paths and invalid input', () => {
  assert.equal(endpoint(), 'wss://nl.xmake-games.ru/playsync/ws');
  assert.equal(endpoint(' Sync.Example.COM:8443 '), 'wss://sync.example.com:8443/playsync/ws');
  assert.equal(endpoint('https://sync.example.org/'), 'wss://sync.example.org/playsync/ws');
  assert.equal(endpoint('http://127.0.0.1:18743'), 'ws://127.0.0.1:18743/playsync/ws');
  for (const host of ['ws://localhost:9000', '[::1]:8080', 'wss://пример.рф/ws', 'sync.example.org']) {
    assert.equal(endpoint(endpointLabel(endpoint(host))), endpoint(host));
  }
  for (const input of ['', 'file:///path', 'bad host', 'a:99999', 'a:0', 'ws://user:pw@server',
    'https://', 'ftp://invalid', 'a#b', 'a?b', 'server..com']) assert.throws(() => endpoint(input));
});

test('page link validation', () => {
  const url = 'https://www.example.com/movie?v=123#episode';
  assert.equal(shareable(url), url);
  for (const raw of ['file:///test', 'chrome://settings', 'javascript:alert(1)', 'http://127.0.0.1/',
    'http://localhost/', 'https://name:pw@example.org/', 'https://example.com/?access_token=secret']) {
    assert.equal(shareable(raw), '');
  }
});

test('movie page is delivered only on requested join', {timeout:10000}, async t => {
  const connect = await setup(t);
  const url = 'https://example.com/episode?season=3';
  const a = await connect({...create, url, duration:300});
  const {code} = await a.welcome;
  const join = {type:'join',code};
  const b = await connect(join);
  assert.equal((await b.welcome).url, undefined);
  const c = await connect({...join,follow:true}, b.client);
  assert.equal((await c.welcome).url, url);
  assert.equal((await c.welcome).duration, 300);
  const pong = c.read('pong');
  c.send({type:'ping', sent:10});
  assert.equal((await pong).url, undefined);
  const other = await connect(create);
  const guest = await connect({...join, code:(await other.welcome).code, follow:true});
  assert.equal((await guest.welcome).url, undefined);
});

const origin = 'chrome-extension://' + 'a'.repeat(32);
const create = {type: 'create', position: 42, rate: 1, playing: false};
async function setup(t) {
  const server = await localServer();
  t.after(server.stop);
  return async (hello, client = crypto.randomUUID()) => {
    const ws = new WebSocket(server.url, {origin});
    t.after(() => ws.terminate());
    await once(ws, 'open');
    const read = kind => new Promise(resolve => {
      function handler(bytes) {
        const value = JSON.parse(bytes);
        if (value.type !== kind) return;
        ws.off('message', handler);
        resolve(value);
      }
      ws.on('message', handler);
    });
    const send = msg => ws.send(JSON.stringify(msg));
    const welcome = read('welcome');
    const close = once(ws, 'close').then(([code]) => code);
    send({...hello, client});
    return {send, read, close, welcome, ws, client};
  };
}

test('only the creator can resize a room, with no eviction or timeline change', {timeout:10000}, async t => {
  const connect = await setup(t);
  const host = await connect(create);
  const {code, capacity, owner} = await host.welcome;
  assert.equal(capacity, 3);
  assert.equal(owner, true);
  const join = {type:'join', code};
  const guest = await connect(join);
  assert.equal((await guest.welcome).owner, false);
  const third = await connect(join);
  assert.equal((await third.welcome).count, 3);
  assert.equal(await (await connect(join)).close, 4002);

  async function resize(sender, value, accepted) {
    const reply = sender.read(accepted ? 'capacity' : 'capacityRejected');
    sender.send({type:'capacity', capacity:value});
    const state = await reply;
    assert.equal(state.position, 42);
    return state.capacity;
  }
  assert.equal(await resize(guest, 4, false), 3);
  for (const invalid of [1, 2, 11, 3.5, '4', null, true]) {
    assert.equal(await resize(host, invalid, false), 3);
  }
  const update = guest.read('capacity');
  assert.equal(await resize(host, 10, true), 10);
  assert.equal((await update).capacity, 10);
  for (let count = 4; count <= 10; count++) {
    const next = await (await connect(join)).welcome;
    assert.equal(next.count, count);
    assert.equal(next.capacity, 10);
  }
  assert.equal(await (await connect(join)).close, 4002);
  const resumed = await connect(join, host.client);
  assert.equal((await resumed.welcome).owner, true);
  assert.equal((await resumed.welcome).capacity, 10);
  assert.equal(await host.close, 4004);
  assert.equal(await resize(resumed, 9, false), 10);
  const left = resumed.read('state');
  third.ws.close();
  assert.equal((await left).count, 9);
  assert.equal(await resize(resumed, 9, true), 9);
  const changed = resumed.read('state');
  guest.send({type:'set', position:18, playing:false, rate:1});
  assert.equal((await changed).position, 18);
});

test('two-seat limit, late join, bidirectional timeline and reconnect', {timeout: 10000}, async t => {
  const connect = await setup(t);
  const a = await connect(create);
  const {code, count} = await a.welcome;
  assert.equal(count, 1);
  const resized = a.read('capacity');
  a.send({type:'capacity', capacity:2});
  assert.equal((await resized).capacity, 2);
  assert.match(code, /^[A-HJ-NP-Z2-9]{12}$/);
  const join = {type: 'join', code};
  const b = await connect(join);
  const first = await b.welcome;
  assert.equal(first.position, 42);
  assert.equal(first.count, 2);
  assert.equal(await (await connect(join)).close, 4002);
  const started = b.read('state');
  a.send({type:'set', position:20, playing:true, rate:1.5, delay:0.1});
  assert.ok((await started).position >= 20.15);
  await delay(220);
  const pong = b.read('pong');
  b.send({type:'ping', sent:10});
  assert.ok((await pong).position >= 20.45);
  const changed = a.read('state');
  b.send({type:'set', position:9, playing:false, rate:1});
  assert.equal((await changed).position, 9);
  const replacement = await connect(join, b.client);
  assert.equal((await replacement.welcome).position, 9);
  assert.equal(await b.close, 4004);
  a.ws.close();
  replacement.ws.close();
  await Promise.all([a.close, replacement.close]);
  assert.equal((await (await connect(join)).welcome).position, 9);
});
test('unknown room and invalid messages', {timeout:10000}, async t => {
  const connect = await setup(t);
  assert.equal(await (await connect({type:'join', code:'UNKNOWN'})).close, 4001);
  assert.equal(await (await connect({...create, rate:0})).close, 4000);
  const a = await connect(create);
  await a.welcome;
  a.send({type:'set', playing:1, rate:1, position:10});
  assert.equal(await a.close, 4000);
});
test('regular web pages cannot join as extensions', async t => {
  const server = await localServer();
  t.after(server.stop);
  const s = new WebSocket(server.url, {origin:'https://example.org'});
  const [error] = await once(s, 'error');
  assert.match(error.message, /403/);
});
