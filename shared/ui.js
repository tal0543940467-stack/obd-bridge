// ui.js - small helpers shared by both apps: routing, dialogs, toasts, sharing, storage.
import { sfx, go } from './fx.js';
export { sfx };

export const $ = (id) => document.getElementById(id);
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const pad2 = (n) => String(n).padStart(2, '0');
export const stamp = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}-${pad2(d.getMinutes())}`;
export const clock = (d = new Date()) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

// ---------- routing: one screen per hash, tab bar follows ----------
export function router(defaultId, { onRoute = () => {} } = {}) {
  const screens = new Set([...document.querySelectorAll('.screen')].map((s) => s.id));
  let current = null;
  const route = () => {
    const id = location.hash.slice(1);
    const target = screens.has(id) ? id : defaultId;
    document.querySelectorAll('.modal.on').forEach((m) => m.classList.remove('on'));
    document.querySelectorAll('.tabbar a').forEach((a) => {
      const tabs = (a.dataset.tabs || a.getAttribute('href').slice(1)).split(' ');
      a.classList.toggle('on', tabs.includes(target));
    });
    if (target === current) return;
    const first = current == null;
    current = target;
    go(target, { wipe: !first });
    onRoute(target);
  };
  for (const id of screens) document.getElementById(id).addEventListener('enter', (e) => animateIn(e.currentTarget));
  addEventListener('hashchange', route);
  document.addEventListener('click', (e) => {
    const g = e.target.closest('[data-go]');
    if (g) { e.preventDefault(); location.hash = g.dataset.go; }
    // every press makes a sound, unless the element plays its own
    const hit = e.target.closest('button, a, .tile, .code, .dev, label, select');
    if (hit && !hit.disabled && !hit.closest('[data-quiet]')) {
      if (hit.closest('.btn.fill')) sfx.stamp(); else sfx.click();
    }
  });
  route();
  return { get current() { return current; }, show: (id) => { location.hash = id; } };
}

/** Stagger the cards, tiles and buttons of a screen in, like stickers slapped on a wall. */
export function animateIn(root) {
  if (!root || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const els = root.querySelectorAll('.card, .tile, .mini, .dev, .rep, .stack > .btn, .dos, .gauge, .chips, .field, .steps li, .label');
  let i = 0;
  for (const el of els) {
    if (el.offsetParent === null) continue;
    el.classList.remove('rise'); void el.offsetWidth;
    el.style.animationDelay = Math.min(i++ * 45, 600) + 'ms';
    el.classList.add('rise');
  }
}

/** Set a status chip; it pops when its text changes. */
export function setChip(el, text, cls) {
  const changed = el.textContent !== text;
  el.textContent = text;
  el.className = 'chip ' + cls + (changed ? ' bump' : '');
  if (changed) { el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); }
}

/** Put a value in an element; it flashes when the value changes. */
export function setVal(el, text) {
  if (!el || el.textContent === text) return;
  el.textContent = text;
  el.classList.remove('tick'); void el.offsetWidth; el.classList.add('tick');
}

// ---------- toast ----------
let toastTimer = null;
export function toast(msg, kind = '') {
  let t = document.querySelector('.toast');
  if (t) t.remove();
  t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.textContent = msg;
  document.body.appendChild(t);
  if (kind === 'bad') sfx.err(); else if (kind === 'ok') sfx.ok(); else sfx.tick();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), 2600);
}

// ---------- dialogs ----------
function modalShell() {
  const m = document.createElement('div');
  m.className = 'modal on';
  document.body.appendChild(m);
  return m;
}

/** Ask yes/no. Resolves true when the main button is pressed. */
export function ask({ title, text = '', textRtl = '', ok = 'OK', cancel = 'CANCEL', danger = false }) {
  return new Promise((resolve) => {
    const m = modalShell();
    m.innerHTML = `<div class="dlg" role="dialog" aria-modal="true" data-quiet>
      <h3>${esc(title)}</h3>
      ${text ? `<p>${esc(text)}</p>` : ''}
      ${textRtl ? `<p dir="rtl">${esc(textRtl)}</p>` : ''}
      <div class="stack">
        <button class="btn fill ${danger ? 'danger' : ''}" data-r="1">${esc(ok)}</button>
        ${cancel ? `<button class="btn slim" data-r="0">${esc(cancel)}</button>` : ''}
      </div></div>`;
    sfx.glitch();
    m.addEventListener('click', (e) => {
      const b = e.target.closest('[data-r]');
      if (!b && e.target !== m) return;
      const yes = !!b && b.dataset.r === '1';
      if (yes && danger) sfx.stamp(); else sfx.click();
      m.remove();
      resolve(yes);
    });
  });
}

/** Read-only DOS window with text (rtl for Hebrew reports). Returns the body element. */
export function dosView({ title, text = '', rtl = false, actions = [] }) {
  const m = modalShell();
  m.innerHTML = `<div class="dos" data-quiet>
    <div class="bar" dir="ltr"><span>${esc(title)}</span><button data-close>[X] CLOSE</button></div>
    <div class="body ${rtl ? 'rtl' : ''}"></div>
    ${actions.length ? `<div class="stack" style="padding:0 12px 14px;margin-top:4px">${actions.map((a, i) => `<button class="btn slim" data-a="${i}">${esc(a.label)}</button>`).join('')}</div>` : ''}
  </div>`;
  const body = m.querySelector('.body');
  body.textContent = text;
  m.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]') || e.target === m) { sfx.click(); m.remove(); return; }
    const a = e.target.closest('[data-a]');
    if (a) actions[+a.dataset.a].run(m);
  });
  sfx.click();
  return body;
}

// ---------- share / save a file ----------
export async function shareText(name, text, type = 'text/plain') {
  const blob = new Blob([text], { type: type + ';charset=utf-8' });
  try {
    const file = new File([blob], name, { type });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: name });
      return 'shared';
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return 'cancelled';
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  return 'downloaded';
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (_) { return false; }
}

// ---------- settings in localStorage ----------
export function prefs(ns, defaults) {
  let data = { ...defaults };
  try { Object.assign(data, JSON.parse(localStorage.getItem(ns) || '{}')); } catch (_) {}
  return new Proxy(data, {
    set(o, k, v) { o[k] = v; try { localStorage.setItem(ns, JSON.stringify(o)); } catch (_) {} return true; },
  });
}

// ---------- files kept on the phone (IndexedDB) ----------
export class FileStore {
  constructor(dbName) { this.dbName = dbName; this.db = null; }
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((resolve, reject) => {
      const r = indexedDB.open(this.dbName, 1);
      r.onupgradeneeded = () => {
        const s = r.result.createObjectStore('files', { keyPath: 'id', autoIncrement: true });
        s.createIndex('kind', 'kind');
      };
      r.onsuccess = () => { this.db = r.result; resolve(this.db); };
      r.onerror = () => reject(r.error);
    });
  }
  async tx(mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const t = db.transaction('files', mode);
      const res = fn(t.objectStore('files'));
      t.oncomplete = () => resolve(res && 'result' in res ? res.result : undefined);
      t.onerror = () => reject(t.error);
    });
  }
  /** Save or replace (same kind + name) a text file. Returns its id. */
  async save(kind, name, text) {
    const list = await this.list(kind);
    const old = list.find((f) => f.name === name);
    const rec = { kind, name, text, size: text.length, date: new Date().toISOString() };
    if (old) rec.id = old.id;
    return this.tx('readwrite', (s) => s.put(rec));
  }
  async append(id, more) {
    const f = await this.get(id);
    if (!f) return;
    f.text += more; f.size = f.text.length;
    return this.tx('readwrite', (s) => s.put(f));
  }
  get(id) { return this.tx('readonly', (s) => s.get(id)); }
  del(id) { return this.tx('readwrite', (s) => s.delete(id)); }
  async list(kind) {
    const all = await this.tx('readonly', (s) => (kind ? s.index('kind').getAll(kind) : s.getAll()));
    return (all || []).sort((a, b) => (a.date < b.date ? 1 : -1));
  }
}

// ---------- keep the screen on while recording ----------
export const wake = {
  lock: null,
  async on() {
    try { if ('wakeLock' in navigator && !this.lock) { this.lock = await navigator.wakeLock.request('screen'); this.lock.addEventListener('release', () => { this.lock = null; }); } } catch (_) {}
    return !!this.lock;
  },
  async off() { try { await this.lock?.release(); } catch (_) {} this.lock = null; },
};

// ---------- offline + "no Web Bluetooth" banner ----------
export function boot({ swPath = '../sw.js' } = {}) {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register(swPath).catch(() => {});
  }
  const ms = document.querySelector('[data-sound]');
  if (ms) {
    const paint = () => { ms.textContent = 'SOUND ' + (sfx.muted ? 'OFF' : 'ON'); };
    paint();
    ms.addEventListener('click', () => { sfx.toggle(); paint(); sfx.click(); });
  }
}

export const standalone = !!(navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches));
if (standalone) document.documentElement.classList.add('standalone');

export function bluetoothBanner(el) {
  if (navigator.bluetooth) { el.classList.add('hidden'); return true; }
  el.classList.remove('hidden');
  if (standalone) {
    el.innerHTML = 'This home screen app has no Bluetooth: iPhone does not run Safari extensions here. ' +
      'Demo, reports and the fuel log work. To connect to the bridge, <a href="x-safari-' + esc(location.href) + '" style="color:#fff"><b>open it in Safari</b></a>.';
    return false;
  }
  el.innerHTML = 'No Bluetooth in this browser. Open this page in <b>Safari</b> with the <b>beacio</b> extension allowed for this site. ' +
    'If you opened it from the home screen icon, delete the icon and add it again with <b>Open as Web App</b> turned off. ' +
    'You can still try <b>DEMO</b> mode.';
  return false;
}
