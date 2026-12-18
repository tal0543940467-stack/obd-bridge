// fx.js - sounds (8-bit PC speaker style, synthesized live) and screen effects
export const sfx = (() => {
  let ctx = null;
  let muted = false;
  try { muted = localStorage.getItem('punk-sound') === 'off'; } catch (_) {}

  // iPhone: sound may only start after a touch. Mix with music (CarPlay) instead of stopping it.
  try { if (navigator.audioSession) navigator.audioSession.type = 'ambient'; } catch (_) {}
  const wake = () => { ac(); };
  for (const ev of ['pointerdown', 'touchstart', 'keydown']) addEventListener(ev, wake, { capture: true, passive: true });

  function ac() {
    if (!ctx) {
      const C = window.AudioContext || window.webkitAudioContext;
      if (!C) return null;
      ctx = new C();
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }

  function tone(freq, dur, { type = 'square', vol = 0.08, at = 0, slide = 0 } = {}) {
    const c = ac(); if (!c || muted) return;
    const t = c.currentTime + at;
    const o = c.createOscillator(), g = c.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(30, freq + slide), t + dur);
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(c.destination);
    o.start(t); o.stop(t + dur + 0.02);
  }

  function noise(dur, { vol = 0.12, at = 0, freq = 3000, q = 0.8, type = 'bandpass' } = {}) {
    const c = ac(); if (!c || muted) return;
    const t = c.currentTime + at;
    const len = Math.floor(c.sampleRate * dur);
    const buf = c.createBuffer(1, len, c.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    const s = c.createBufferSource(), f = c.createBiquadFilter(), g = c.createGain();
    s.buffer = buf; f.type = type; f.frequency.value = freq; f.Q.value = q;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(f).connect(g).connect(c.destination);
    s.start(t);
  }

  return {
    get muted() { return muted; },
    toggle() { muted = !muted; try { localStorage.setItem('punk-sound', muted ? 'off' : 'on'); } catch (_) {} return muted; },
    unlock: ac,
    click() { tone(1400, 0.025, { vol: 0.05 }); },
    stamp() { noise(0.09, { vol: 0.25, freq: 400, type: 'lowpass' }); tone(90, 0.12, { type: 'sine', vol: 0.3, slide: -40 }); },
    spray() { noise(0.35, { vol: 0.09, freq: 5200, q: 0.6 }); },
    tick() { tone(2400, 0.008, { vol: 0.025 }); },
    ok() { [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.07, { at: i * 0.065, vol: 0.06 })); },
    err() { tone(196, 0.16, { vol: 0.09 }); tone(147, 0.22, { at: 0.18, vol: 0.09 }); },
    connect() { tone(300, 0.25, { slide: 900, vol: 0.06 }); tone(1200, 0.08, { at: 0.26, vol: 0.05 }); },
    glitch() { for (let i = 0; i < 6; i++) tone(200 + Math.random() * 2400, 0.02, { at: i * 0.025, vol: 0.05 }); },
    wipe() { noise(0.4, { vol: 0.07, freq: 1800, q: 0.4 }); },
  };
})();

// Screen switching with a torn-paper wipe
export function go(id, { wipe = true } = {}) {
  const next = document.getElementById(id);
  if (!next) return;
  const show = () => {
    document.querySelectorAll('.screen.on').forEach((s) => s.classList.remove('on'));
    next.classList.add('on');
    next.scrollTop = 0;
    next.querySelectorAll('.reveal, .drip, .pop').forEach((el) => {
      el.style.animation = 'none'; void el.offsetWidth; el.style.animation = '';
    });
    next.dispatchEvent(new Event('enter'));
  };
  const w = document.querySelector('.wipe');
  if (!wipe || !w || matchMedia('(prefers-reduced-motion: reduce)').matches) { show(); return; }
  sfx.wipe();
  w.classList.remove('go'); void w.offsetWidth; w.classList.add('go');
  setTimeout(show, 260);
}

// Type text into an element like an old DOS program
export function typeOut(el, parts, { speed = 18 } = {}) {
  // parts: [{ text, cls }]
  el.innerHTML = '';
  const cur = document.createElement('span');
  cur.className = 'cur';
  el.appendChild(cur);
  let p = 0, i = 0, span = null;
  return new Promise((done) => {
    const step = () => {
      if (p >= parts.length) { done(); return; }
      if (!span) {
        span = document.createElement('span');
        if (parts[p].cls) span.className = parts[p].cls;
        el.insertBefore(span, cur);
      }
      const t = parts[p].text;
      const n = Math.min(t.length, i + 2);
      span.textContent = t.slice(0, n);
      i = n;
      if (i % 4 === 0) sfx.tick();
      if (i >= t.length) { p++; i = 0; span = null; }
      setTimeout(step, speed);
    };
    step();
  });
}

export function glitch(el) {
  el.classList.remove('glitch'); void el.offsetWidth; el.classList.add('glitch');
  sfx.glitch();
}
