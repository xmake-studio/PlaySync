// Injected only on demand, once per document, in Chrome's isolated world.
(() => {
  if (globalThis.playSyncScan) return globalThis.playSyncScan();

  const ids = new WeakMap();
  let active;
  const now = () => performance.timeOrigin + performance.now();

  function videos(root, found = []) {
    for (const el of root.querySelectorAll('*')) {
      if (el instanceof HTMLVideoElement) {
        if (!ids.has(el)) ids.set(el, crypto.getRandomValues(new Uint32Array(4)).join('-'));
        found.push(el);
      } else if (el.localName.includes('-') || el.shadowRoot || shadowHosts.has(el.localName)) {
        const nested = el.shadowRoot || chrome.dom?.openOrClosedShadowRoot(el);
        if (nested) videos(nested, found);
      }
    }
    return found;
  }

  const shadowHosts = new Set('article aside blockquote body div footer h1 h2 h3 h4 h5 h6 header main nav p section span'.split(' '));

  function describe(v) {
    const rect = v.getBoundingClientRect();
    const area = rect.width * rect.height;
    const duration = Number.isFinite(v.duration) ? v.duration : 0;
    const ready = v.readyState >= 1 && duration > 0;
    return {
      id: ids.get(v), host: location.hostname, duration, ready,
      position: v.currentTime, width: Math.round(rect.width), height: Math.round(rect.height),
      playing: !v.paused,
      score: (ready ? 1e9 : 0) + (area > 0 ? 1e8 : 0) +
        (duration > 300 ? 1e7 : 0) + (!v.paused ? 1e6 : 0) + Math.min(area, 999999)
    };
  }

  function bind(v, token) {
    const events = new AbortController();
    let goal, timer, blocked = false, starting = false, prompt;
    let autoSeek = null, correctionRate = null, localSeek = false;
    let lastSend = 0, trailing, lastSeek = 0;

    const listen = (name, fn) => v.addEventListener(name, fn, {signal: events.signal});
    const baseRate = () => correctionRate === v.playbackRate ? goal.rate : v.playbackRate;
    const sample = () => ({
      position: v.currentTime, playing: !v.paused && !v.ended,
      rate: baseRate(), at: now()
    });
    const notify = (type, data = {}) => {
      chrome.runtime.sendMessage({type, token, ...data}).catch(stop);
    };
    function unblock() {
      blocked = false;
      prompt?.remove();
      prompt = null;
    }
    function stop() {
      events.abort();
      clearInterval(timer);
      clearTimeout(trailing);
      if (goal && correctionRate === v.playbackRate) v.playbackRate = goal.rate;
      unblock();
      if (active?.token === token) active = null;
    }
    function send() {
      clearTimeout(trailing);
      if (!goal || !v.isConnected || !Number.isFinite(v.duration) || !v.readyState) return;
      // Adopt the local intent immediately, even while its server echo is in flight.
      goal = sample();
      const wait = 100 - (now() - lastSend);
      if (wait > 0) {
        trailing = setTimeout(send, wait);
        return;
      }
      lastSend = now();
      notify('change', {state: goal});
    }

    function requestPlay() {
      if (starting || blocked || !v.paused) return;
      starting = true;
      v.play().catch(error => {
        if (events.signal.aborted || !goal?.playing || error.name === 'AbortError') return;
        blocked = true;
        prompt = document.createElement('button');
        prompt.textContent = '▶  PlaySync · Нажмите, чтобы начать просмотр';
        prompt.style.cssText = 'all:initial;position:fixed;z-index:2147483647;left:50%;top:12%;transform:translateX(-50%);background:#69ebc5;color:#101b23;font:600 15px system-ui;padding:14px 20px;border-radius:16px;cursor:pointer';
        prompt.onclick = () => { unblock(); align(true); };
        (document.fullscreenElement || document.documentElement).append(prompt);
        notify('blocked');
      }).finally(() => { starting = false; });
    }

    function align(force = false) {
      if (!goal || !v.readyState || !Number.isFinite(v.duration) || localSeek || blocked) return;
      const elapsed = goal.playing ? Math.max(0, now() - goal.at) / 1000 : 0;
      const target = Math.min(v.duration, goal.position + elapsed * goal.rate);
      const delta = target - v.currentTime;
      const drift = Math.abs(delta);
      if (!goal.playing && !v.paused) v.pause();
      const seek = force || !goal.playing ? drift > 0.06 :
        drift > 0.85 && now() - lastSeek > 1500 && v.readyState >= 3;
      if (seek && (!v.seeking || force || !goal.playing)) {
        autoSeek = target;
        lastSeek = now();
        v.currentTime = target;
      }
      const ease = goal.playing && !seek && !v.seeking && drift > (correctionRate ? 0.035 : 0.10);
      const speed = ease ? goal.rate * (delta > 0 ? 1.06 : 0.94) : goal.rate;
      const nextRate = Math.max(0.0625, Math.min(16, speed));
      if (Math.abs(v.playbackRate - nextRate) > 0.0001) {
        v.playbackRate = nextRate;
        correctionRate = ease ? v.playbackRate : null;
      }
      if (goal.playing && target < v.duration) requestPlay();
    }

    listen('play', () => {
      if (v.paused) return;
      if (blocked) { unblock(); align(true); }
      else if (goal && !goal.playing) send();
    });
    listen('pause', () => {
      if (goal?.playing && v.paused && !blocked && !v.ended) send();
    });
    listen('ended', () => { if (goal?.playing && v.ended) send(); });
    listen('seeking', () => {
      if (autoSeek === null || Math.abs(v.currentTime - autoSeek) > 0.25) localSeek = true;
    });
    listen('seeked', () => {
      if (v.seeking) return;
      if (localSeek || autoSeek === null) send();
      localSeek = false;
      autoSeek = null;
    });
    listen('ratechange', () => {
      if (goal && correctionRate !== v.playbackRate && Math.abs(v.playbackRate - goal.rate) > 0.0001) {
        correctionRate = null;
        send();
      }
    });
    listen('loadedmetadata', () => align(true));
    window.addEventListener('pagehide', stop, {signal: events.signal});
    timer = setInterval(() => {
      if (!chrome.runtime?.id) return stop();
      if (!v.isConnected) {
        notify('lost');
        stop();
      } else if (!v.seeking) align();
    }, 500);
    return {
      token, stop, sample,
      status: () => ({...describe(v), blocked, buffering: !v.paused && v.readyState < 3}),
      apply(state, force) {
        if (!state.playing) unblock();
        const jump = force || !goal || state.playing !== goal.playing ||
          Math.abs(state.position - goal.position - (goal.playing ? (state.at - goal.at) * goal.rate / 1000 : 0)) > 0.45;
        goal = state;
        align(jump);
      },
      control(action) {
        if (action === 'toggle') {
          if (v.paused) { unblock(); requestPlay(); }
          else v.pause();
        } else if (action === 'back' || action === 'forward') {
          localSeek = true;
          v.currentTime = Math.max(0, Math.min(v.duration, v.currentTime + (action === 'back' ? -10 : 10)));
        }
      }
    };
  }

  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg.type === 'bind') {
      const video = videos(document).find(v => ids.get(v) === msg.id);
      if (!video || !describe(video).ready) return respond(null);
      active?.stop();
      active = bind(video, msg.token);
      respond(active.sample());
    } else if (active && msg.token === active.token) {
      if (msg.type === 'stop') active.stop();
      if (msg.type === 'apply') active.apply(msg.state, msg.force);
      if (msg.type === 'control') active.control(msg.action);
      if (msg.type === 'status') return respond(active.status());
      respond(true);
    }
  });
  globalThis.playSyncScan = () => videos(document).map(describe);
  return globalThis.playSyncScan();
})();
