import assert from 'node:assert/strict';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';
import {localServer} from './support.js';

const live = process.env.LIVE === '1';
const temp = mkdtempSync(join(tmpdir(), 'playsync-test-'));
const contexts = [];
const servers = [];
let backend;
mkdirSync('test-output', {recursive:true});
const movie = join(temp, 'test.webm');
const ext = live ? resolve('extension') : join(temp, 'ext');

async function site(html) {
  const server = createServer((req, res) => {
    if (req.url === '/test.webm') {
      const v = readFileSync(movie);
      const start = Number(req.headers.range?.match(/bytes=(\d+)/)?.[1] || 0);
      res.writeHead(206, {'Content-Type':'video/webm', 'Accept-Ranges':'bytes',
        'Content-Length':v.length-start, 'Content-Range':'bytes ' + start + '-' + (v.length-1) + '/' + v.length});
      res.end(v.subarray(start));
    } else {
      res.setHeader('Content-Type', 'text/html');
      res.end(html);
    }
  });
  server.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function viewer(url, embedded = false) {
  const context = await chromium.launchPersistentContext('', {
    channel:'chromium', headless:true, args:['--disable-extensions-except=' + ext, '--load-extension=' + ext,
      '--host-resolver-rules=MAP movie.example.test 127.0.0.1']
  });
  contexts.push(context);
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const page = context.pages()[0];
  const errors = [];
  context.on('weberror', e => {errors.push(e.error()); console.error(e.error());});
  await page.goto(url);
  const frame = page.frames()[embedded ? 1 : 0];
  await frame.waitForFunction(() => window.v?.readyState >= 3);
  await frame.evaluate(() => {
    window.counts = {seeked:0, play:0, pause:0, ratechange:0};
    for (const event in counts) v.addEventListener(event, () => counts[event]++);
  });
  const open = async () => {
    const popup = await context.newPage();
    await page.bringToFront();
    await popup.goto(new URL('popup.html', worker.url()).href);
    popup.setDefaultTimeout(6000);
    return popup;
  };
  return {frame, page, open, errors, worker, get: () => frame.evaluate(() => ({
    pos:v.currentTime, paused:v.paused, rate:v.playbackRate, counts
  }))};
}

async function waitFor(fn, name) {
  for (let i = 0; i < 60; i++) {
    if (await fn()) { console.log('OK', name); return; }
    await delay(100);
  }
  throw Error('Timeout: ' + name);
}

try {
  if (!live) {
    backend = await localServer();
    cpSync('extension', ext, {recursive:true});
    const file = join(ext,'worker.js');
    writeFileSync(file, readFileSync(file,'utf8') +
      '\nglobalThis.dropForTest = () => socket.close();');
  }
  execFileSync('ffmpeg', ['-loglevel','error','-f','lavfi','-i','testsrc=size=320x180:rate=15:duration=100',
    '-c:v','libvpx','-deadline','realtime','-cpu-used','8','-g','15','-pix_fmt','yuv420p',movie], {windowsHide:true});
  const video = '<video muted controls preload="auto" src="/test.webm"></video>';
  const normal = (await site(video + '<script>window.v=document.querySelector("video")</script>'))
    .replace('127.0.0.1', 'movie.example.test') + '/movie?id=123#episode-4';
  const shadow = await site('<div id="host"></div><script>const root=host.attachShadow({mode:"closed"});root.innerHTML=\'' + video + '\';window.v=root.querySelector("video")</script>');
  const iframe = await site('<iframe src="' + shadow + '" width=500 height=300></iframe>');
  const a = await viewer(normal);
  const b = await viewer(iframe, true);
  await a.frame.evaluate(() => {v.currentTime=15;});
  const one = await a.open();
  await delay(400);
  await one.locator('body').screenshot({path:'test-output/home.png'});
  assert.equal(await one.textContent('#url'),normal);
  assert.ok(await one.isChecked('#share'));
  assert.equal(await one.textContent('#server'),'nl.xmake-games.ru');
  if (!live) {
    await one.click('#settings');
    await one.locator('body').screenshot({path:'test-output/settings.png'});
    await one.fill('#address', 'https://bad host');
    assert.ok(await one.isDisabled('#save'));
    await one.fill('#address', 'sync.example.org:8443');
    assert.equal(await one.textContent('#destination'), 'wss://sync.example.org:8443/playsync/ws');
    await one.click('#reset');
    assert.equal(await one.inputValue('#address'), 'nl.xmake-games.ru');
    await one.fill('#address', backend.url);
    await one.click('#save');
    await one.waitForSelector('#preferences', {state:'hidden'});
  }
  await one.click('#create');
  await one.waitForSelector('#invite:enabled');
  const code = await one.textContent('#secret');
  const two = await b.open();
  if (!live) {
    await two.click('#settings');
    await two.fill('#address', backend.url);
    await two.click('#save');
  }
  await two.uncheck('#follow');
  await two.fill('#code',code);
  await two.click('#enter');
  await waitFor(async () => Math.abs((await b.get()).pos-15)<0.1,'late join in cross-origin closed shadow root');
  await one.waitForSelector('text=Смотрите вместе');
  await two.waitForSelector('text=Смотрите вместе');
  assert.equal(await one.inputValue('#capacity'), '3');
  assert.equal(await one.locator('#capacity option').count(), 9);
  assert.ok(await two.isHidden('#limits'));
  await one.selectOption('#capacity', '10');
  await waitFor(async () => (await two.textContent('#people span')) === '2 / 10', 'guest sees updated capacity');
  await one.selectOption('#capacity', '2');
  await waitFor(async () => (await two.textContent('#people span')) === '2 / 2', 'shrink to current occupancy');
  await one.selectOption('#capacity', '3');
  await waitFor(async () => (await one.textContent('#people span')) === '2 / 3', 'restore default limit');
  await one.locator('body').screenshot({path:'test-output/room.png'});
  if (!live) {
    await one.click('#settings');
    await one.click('#reset');
    await one.click('#save');
    assert.equal(await one.textContent('#server'), new URL(backend.url).origin);
  }
  await one.close(); await two.close();
  await b.frame.evaluate(() => v.play());
  await waitFor(async () => !(await a.get()).paused,'play with popups closed');
  await a.frame.evaluate(() => {v.currentTime=52;});
  await waitFor(async () => (await b.get()).pos>51,'seek while playing');
  await b.frame.evaluate(() => {v.playbackRate=1.5;});
  await waitFor(async () => (await a.get()).rate>1.4,'change speed');
  await delay(2200);
  const drift = Math.abs((await a.get()).pos-(await b.get()).pos);
  console.log('drift (s)',drift);
  assert.ok(drift<0.4);
  await a.frame.evaluate(() => v.pause());
  await waitFor(async () => (await b.get()).paused,'pause');
  await b.frame.evaluate(() => {v.currentTime=7;});
  await waitFor(async () => Math.abs((await a.get()).pos-7)<0.1,'seek while paused');
  await delay(1200);
  for (const client of [a,b]) {
    const {counts} = await client.get();
    console.log(counts);
    assert.ok(counts.seeked<=5 && counts.play<=2 && counts.pause<=2 && counts.ratechange<12);
    assert.deepEqual(client.errors, []);
  }
  const controls = await b.open();
  await controls.click('[data-action=forward]');
  await waitFor(async () => Math.abs((await a.get()).pos-17)<0.1,'popup +10s');
  await a.frame.evaluate(() => {
    const next = v.cloneNode(true);
    v.replaceWith(next);
    window.v = next;
  });
  await waitFor(async () => Math.abs((await a.get()).pos-17)<0.1,'replacement video rebound');
  if (!live) {
    await a.worker.evaluate(() => globalThis.dropForTest());
    await delay(220);
    await b.frame.evaluate(() => {v.currentTime=37;});
    await waitFor(async () => Math.abs((await a.get()).pos-37)<0.1,'socket reconnect and catch-up');
    await a.frame.evaluate(() => {v.currentTime=17;});
    await waitFor(async () => Math.abs((await b.get()).pos-17)<0.1,'sync after reconnect');
  }
  if (process.env.IDLE) {
    await controls.close();
    await delay(35000);
    await a.frame.evaluate(() => v.play());
    await waitFor(async () => !(await b.get()).paused,'sync after worker idle window');
    await a.frame.evaluate(() => v.pause());
    await waitFor(async () => (await b.get()).paused,'pause after idle');
    await a.frame.evaluate(() => {v.currentTime=17;});
    await waitFor(async () => Math.abs((await b.get()).pos-17)<0.1,'seek after idle');
  }
  const exit = controls.isClosed() ? await b.open() : controls;
  await exit.click('#leave');
  await b.frame.evaluate(() => {v.currentTime=25;});
  await delay(600);
  assert.ok(Math.abs((await a.get()).pos-17)<0.1);
  await exit.close();
  await b.page.goto('about:blank');
  const invite = await b.open();
  if (!live) assert.equal(await invite.textContent('#server'), new URL(backend.url).origin);
  await invite.fill('#code', code);
  assert.ok(await invite.isChecked('#follow'));
  const opened = contexts[1].waitForEvent('page', {timeout:8000});
  await invite.click('#enter');
  const next = await opened;
  await next.waitForURL(normal, {timeout:6000});
  assert.equal(b.page.url(), 'about:blank');
  await waitFor(async () => next.evaluate(() => Math.abs(window.v?.currentTime - 17) < .1),
    'auto-open exact movie from a blank tab and catch up');
  await next.evaluate(() => { v.currentTime=31; });
  await waitFor(async () => Math.abs((await a.get()).pos-31)<.1,'control after auto-open');
  console.log(live ? 'PASS NL' : 'PASS local');
} catch (e) {
  for (const c of contexts) for(const page of c.pages()) {
    if (page.url().startsWith('chrome-extension://')) console.log((await page.locator('body').innerText()).replace(/[A-Z2-9]{4} [A-Z2-9]{4} [A-Z2-9]{4}/g,'***'));
  }
  throw e;
} finally {
  await Promise.all(contexts.map(c => c.close()));
  servers.forEach(s => s.close());
  backend?.stop();
  rmSync(temp, {recursive:true, force:true});
}
