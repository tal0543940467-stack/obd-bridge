// BLUETOOTH - general serial terminal through the ESP32 bridge.
import { Bridge, sleep } from '../shared/bridge.js';
import { sfx, glitch } from '../shared/fx.js';
import { $, esc, router, toast, ask, shareText, copyText, prefs, boot, bluetoothBanner, clock, stamp, setChip, setVal } from '../shared/ui.js';

const VERSION = 'bt 1.1';
const COMMON_PINS = ['1234', '0000', '6789', '1111'];
const DEFAULT_MACROS = [['AT', 'AT'], ['ATI', 'ATI'], ['ATZ', 'ATZ'], ['VOLTS', 'ATRV'], ['0100', '0100'], ['RPM', '010C'], ['VERSION', 'AT+VERSION?']];

const P = prefs('bt-prefs', { pin: '1234', autoPin: true, eol: '\r\n', mode: 'text', hexView: false, times: false, macros: DEFAULT_MACROS });
const bridge = new Bridge();
const nav = router('home');
boot();
const btOk = bluetoothBanner($('noBt'));
$('ver').textContent = VERSION;

// ------------------------------------------------------------------ status painting
const WORDS = { IDLE: 'idle', SCANNING: 'scanning', CONNECTING: 'connecting', CONNECTED: 'connected', FAILED: 'failed' };
let fwVersion = '-';
let debugOn = false;
let scanning = false;
let connecting = false;

function deviceText() {
  const s = bridge.last;
  if (!bridge.connected) return ['-', 'dim'];
  if (s.demo) return ['demo ELM327 (inside the bridge)', 'info'];
  if (s.state === 'CONNECTED') return [(s.name || s.mac) + ' connected', 'ok'];
  if (s.state === 'CONNECTING') return ['connecting to ' + (s.name || s.mac || 'device') + '...', 'warn'];
  if (s.state === 'SCANNING') return ['scanning...', 'warn'];
  if (s.state === 'FAILED') return ['connection failed', 'bad'];
  return ['none', 'dim'];
}

function paint() {
  const on = bridge.connected;
  const s = bridge.last;
  $('hBridge').textContent = on ? 'connected' : 'not connected';
  $('hBridge').className = on ? 'ok' : 'dim';
  const [dt, dc] = deviceText();
  setVal($('hDevice'), dt); $('hDevice').className = dc;
  $('hSaved').textContent = on ? (s.mac ? (s.name || s.mac) : 'none') : '-';
  $('hSaved').className = on && s.mac ? '' : 'dim';
  $('hOff').classList.toggle('hidden', on);
  $('hOn').classList.toggle('hidden', !on);
  $('hero').classList.toggle('live', bridge.deviceReady);
  let hint = '';
  if (!on) hint = 'Plug the ESP32 into power first. Its light blinks slowly while it waits for the phone.';
  else if (s.demo) hint = 'Demo is on: the terminal talks to a fake ELM327 inside the bridge. Turn it off in BRIDGE.';
  else if (s.state === 'CONNECTED') hint = 'Ready. Open the terminal.';
  else if (s.mac && (s.state === 'IDLE' || s.state === 'FAILED')) hint = 'The bridge retries the saved device every 15 seconds. Make sure it is powered and close.';
  else if (!s.mac) hint = 'No device yet. Tap FIND A DEVICE.';
  $('hHint').textContent = hint;

  const chip = setChip;
  const ready = bridge.deviceReady;
  const chipTxt = !on ? 'no bridge' : s.demo ? 'demo' : s.state === 'CONNECTED' ? (s.name || 'device') : WORDS[s.state] || s.state.toLowerCase();
  const chipCls = !on ? 'off' : ready ? 'ok' : s.state === 'FAILED' ? 'bad' : s.state === 'IDLE' ? 'off' : 'busy';
  chip($('chipDev'), chipTxt, chipCls);
  chip($('chipTerm'), chipTxt, chipCls);
  chip($('chipBridge'), on ? 'online' : 'offline', on ? 'ok' : 'off');

  $('termTitle').textContent = s.demo ? 'DEMO ELM327' : ready ? (s.name || s.mac) : 'NO DEVICE';
  const n = $('termNotice');
  if (!on) { n.textContent = 'Connect the bridge first (HOME).'; n.classList.remove('hidden'); }
  else if (!ready) { n.textContent = 'No device is connected. Connect one in DEVICES, or turn on DEMO in BRIDGE to try the terminal.'; n.classList.remove('hidden'); }
  else n.classList.add('hidden');

  // saved device card
  $('savedCard').classList.toggle('hidden', !(on && s.mac));
  $('savedName').textContent = s.name || 'unnamed device';
  $('savedMac').textContent = s.mac;
  $('savedState').textContent = s.state === 'CONNECTED' ? 'connected now' : s.state === 'CONNECTING' ? 'connecting...' : 'not connected, the bridge keeps retrying';
  $('btnDevNow').disabled = !on || s.state === 'CONNECTED' || s.state === 'CONNECTING' || connecting;
  $('btnDevOff').disabled = !on || s.state !== 'CONNECTED';
  $('btnScan').disabled = !on || scanning || connecting || s.state === 'CONNECTING';
  document.querySelectorAll('#devList .pair').forEach((b) => { b.disabled = !on || connecting || scanning; });

  $('tFw').textContent = on ? fwVersion : '-';
  $('tDemo').textContent = s.demo && on ? 'ON' : 'off'; $('tDemo').className = s.demo && on ? 'info' : '';
  $('tLog').textContent = debugOn && on ? 'ON' : 'off';
  for (const id of ['btnSelf', 'btnSpeed', 'btnDemo', 'btnLog', 'btnBonds', 'btnStats', 'btnClearBonds', 'btnReboot', 'btnBridgeOff']) $(id).disabled = !on;
}

// ------------------------------------------------------------------ bridge connection
async function connectBridge() {
  if (!btOk) { toast('No Bluetooth in this browser', 'bad'); return; }
  try {
    $('btnBridge').disabled = true;
    await bridge.connect();
    sfx.connect();
    toast('Bridge connected', 'ok');
    bridge.request('INFO', 'INFO|', 4000).then((l) => { fwVersion = l.split('|')[1] || '-'; paint(); }).catch(() => {});
  } catch (e) {
    if (e && e.name !== 'NotFoundError') { sfx.err(); toast(String(e.message || e), 'bad'); }
  } finally {
    $('btnBridge').disabled = false;
    paint();
  }
}
$('btnBridge').onclick = connectBridge;

let userClosed = false;
let lastState = '';
bridge.addEventListener('state', (e) => {
  const s = e.detail.state;
  if (s !== lastState) {
    if (s === 'CONNECTED') sfx.connect();
    else if (s === 'FAILED') sfx.err();
    else if (s === 'CONNECTING' || s === 'SCANNING') sfx.spray();
  }
  lastState = s;
  paint();
});
bridge.addEventListener('connected', paint);
bridge.addEventListener('disconnected', async () => {
  scanning = false; connecting = false;
  paint();
  addEv('link to the bridge lost', 'r');
  if (userClosed) { userClosed = false; return; }
  sfx.err();
  toast('Bridge link lost, reconnecting...', 'bad');
  for (let i = 0; i < 3 && !bridge.connected; i++) {
    await sleep(1500 + i * 1500);
    try { await bridge.reconnect(); toast('Bridge back', 'ok'); sfx.connect(); } catch (_) {}
  }
  paint();
});

// ------------------------------------------------------------------ events window
const evOut = $('evOut');
function addEv(text, cls = '') {
  const line = document.createElement('div');
  line.className = cls;
  line.textContent = clock() + ' ' + text;
  evOut.appendChild(line);
  while (evOut.childElementCount > 400) evOut.firstChild.remove();
  evOut.scrollTop = evOut.scrollHeight;
}
bridge.addEventListener('event', (e) => {
  const l = e.detail;
  const cls = l.startsWith('ERR|') || l.includes('FAIL') ? 'r' : l.startsWith('STATE|') ? 'y' : l.startsWith('LOG|') ? 'c' : l.startsWith('SELF|') || l === 'PONG' ? 'g' : '';
  addEv(l, cls);
  if (l.startsWith('INFO|')) { fwVersion = l.split('|')[1] || '-'; paint(); }
  if (l === 'LOG|debug on') { debugOn = true; paint(); }
  if (l === 'LOG|debug off') { debugOn = false; paint(); }
  if (l.startsWith('ERR|device disconnected')) termLine('device disconnected', 'e');
});
bridge.addEventListener('sent-cmd', (e) => addEv('> ' + e.detail, 't'));
$('btnEvClear').onclick = () => { evOut.textContent = ''; };
$('btnEvCopy').onclick = async () => { toast((await copyText(evOut.innerText)) ? 'Copied' : 'Copy failed'); };

// ------------------------------------------------------------------ devices
$('pin').value = P.pin;
$('autoPin').checked = P.autoPin;
$('pin').addEventListener('change', () => { P.pin = $('pin').value.trim(); });
$('autoPin').addEventListener('change', () => { P.autoPin = $('autoPin').checked; });

const found = new Map();
function bars(rssi) {
  const n = rssi >= -60 ? 4 : rssi >= -70 ? 3 : rssi >= -80 ? 2 : 1;
  return `<span class="bars">${[1, 2, 3, 4].map((i) => `<i class="${i > n ? 'off' : ''}" style="height:${i * 3 + 2}px"></i>`).join('')}</span>`;
}
const looksSerial = (n) => /obd|elm|hc-0|hc0|hm-|jdy|spp|serial|bt0|vlink|v-link|vgate|konnwei|ble|esp/i.test(n || '');
function paintDevices() {
  const list = [...found.values()].sort((a, b) => (looksSerial(b.name) - looksSerial(a.name)) || (b.rssi - a.rssi));
  $('devList').innerHTML = list.map((d) => `<div class="dev">
      <div><div class="nm">${esc(d.name || 'no name')}</div><div class="mac">${esc(d.mac)} ${bars(d.rssi)}</div>
      ${looksSerial(d.name) ? '<div class="star">&#9733; looks like a serial device</div>' : ''}</div>
      <button class="pair" data-mac="${esc(d.mac)}">CONNECT</button></div>`).join('');
  paint();
}

$('btnScan').onclick = async () => {
  if (scanning) return;
  scanning = true; found.clear(); paintDevices();
  $('scanLine').classList.remove('hidden');
  $('scanLine').querySelector('i').classList.remove('hidden');
  $('scanTxt').textContent = 'Listening for devices, about 12 seconds...';
  sfx.spray();
  try {
    const list = await bridge.scan((d) => { found.set(d.mac, d); paintDevices(); sfx.ok(); });
    $('scanTxt').textContent = list.length ? `Found ${list.length}. Tap CONNECT on yours.` : 'Nothing found. Is the device on and not connected to something else?';
    list.length ? sfx.ok() : sfx.err();
  } catch (e) {
    $('scanTxt').textContent = 'Scan did not finish: ' + e.message;
    sfx.err();
  } finally {
    scanning = false;
    $('scanLine').querySelector('i').classList.add('hidden');
    paint();
  }
};

const cLog = $('cLog');
function clog(text, cls = '') {
  $('cLogLabel').classList.remove('hidden'); $('cLogBox').classList.remove('hidden');
  const d = document.createElement('div'); d.className = cls; d.textContent = text; cLog.appendChild(d);
}

async function connectFlow(mac) {
  if (connecting || !mac) return;
  connecting = true; paint();
  cLog.textContent = '';
  const first = ($('pin').value.trim() || '1234');
  P.pin = first;
  const pins = P.autoPin ? [first, ...COMMON_PINS.filter((p) => p !== first)] : [first];
  $('cLogState').textContent = found.get(mac)?.name || (bridge.last.mac === mac ? bridge.last.name : '') || mac;
  const res = await bridge.connectDevice(mac, pins, clog);
  connecting = false;
  paint();
  if (res.ok) { sfx.ok(); toast('Connected', 'ok'); } else { sfx.err(); }
}

$('devList').addEventListener('click', (e) => {
  const b = e.target.closest('.pair');
  if (b) connectFlow(b.dataset.mac);
});
$('btnDevNow').onclick = () => connectFlow(bridge.last.mac);
$('btnDevOff').onclick = async () => { await bridge.command('DISCONNECT').catch(() => {}); toast('Disconnected. It will not reconnect until you connect again.'); };
$('btnForget').onclick = async () => {
  const yes = await ask({ title: 'FORGET DEVICE?', text: `The bridge stops reconnecting to ${bridge.last.name || bridge.last.mac} and removes the pairing.`, ok: 'FORGET', danger: true });
  if (!yes) return;
  await bridge.request('FORGET', 'FORGOT', 5000).catch(() => {});
  toast('Forgotten');
};

// ------------------------------------------------------------------ terminal
const out = $('termOut');
let termText = '';
let rxLine = null;
function termLine(text, cls) {
  const d = document.createElement('div');
  d.className = cls;
  if (P.times) { const t = document.createElement('span'); t.className = 't'; t.textContent = clock() + ' '; d.appendChild(t); }
  d.appendChild(document.createTextNode(text));
  out.appendChild(d);
  termText += (cls === 's' ? '> ' : '') + text + '\n';
  while (out.childElementCount > 600) out.firstChild.remove();
  out.scrollTop = out.scrollHeight;
  return d;
}
const hex = (bytes) => [...bytes].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
const show = (s) => s.replace(/\r\n|\r|\n/g, '\n');

let lastTick = 0;
bridge.addEventListener('raw', (e) => {
  const bytes = e.detail;
  if (performance.now() - lastTick > 90) { sfx.tick(); lastTick = performance.now(); }
  if (P.hexView) { termLine(hex(bytes), 'r'); rxLine = null; return; }
  const text = new TextDecoder().decode(bytes).replace(/\r\n?/g, '\n');
  const parts = text.split('\n');
  parts.forEach((part, i) => {
    if (i > 0) rxLine = null;
    if (!part) return;
    const vis = part.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, (c) => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0'));
    if (!rxLine) rxLine = termLine(vis, 'r');
    else { rxLine.appendChild(document.createTextNode(vis)); termText += vis; }
  });
  out.scrollTop = out.scrollHeight;
});

function parseHex(s) {
  const clean = s.replace(/0x/gi, '').replace(/[^0-9a-f]/gi, '');
  if (!clean.length || clean.length % 2) return null;
  return new Uint8Array(clean.match(/../g).map((h) => parseInt(h, 16)));
}

async function sendLine(text) {
  if (!bridge.deviceReady) { glitch($('termNotice')); toast('No device connected', 'bad'); return; }
  try {
    if (P.mode === 'hex') {
      const bytes = parseHex(text);
      if (!bytes) { toast('Hex must be pairs like 41 54 0D', 'bad'); return; }
      termLine(hex(bytes), 's');
      rxLine = null;
      await bridge.send(bytes);
    } else {
      termLine(text, 's');
      rxLine = null;
      await bridge.send(text + P.eol);
    }
    sfx.click();
  } catch (e) {
    termLine('send failed: ' + e.message, 'e');
    sfx.err();
  }
}

$('termForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const t = $('termIn').value;
  if (!t && P.mode === 'hex') return;
  $('termIn').value = '';
  sendLine(t);
});
$('btnClear').onclick = () => { out.textContent = ''; termText = ''; rxLine = null; };
$('btnCopyTerm').onclick = async () => { toast((await copyText(termText)) ? 'Copied' : 'Copy failed'); };
$('btnSaveTerm').onclick = async () => {
  if (!termText) { toast('Nothing to save yet'); return; }
  await shareText(`terminal ${stamp()}.txt`, termText);
};

$('eol').value = P.eol; $('mode').value = P.mode; $('hexView').checked = P.hexView; $('times').checked = P.times;
$('eol').onchange = () => { P.eol = $('eol').value.replace('\\r', '\r').replace('\\n', '\n'); };
// the <option> values are written as \r and \n text; store the real characters
for (const o of $('eol').options) o.value = o.value.replace('\\r', '\r').replace('\\n', '\n');
$('eol').value = P.eol;
$('mode').onchange = () => { P.mode = $('mode').value; $('termIn').placeholder = P.mode === 'hex' ? '41 54 0D' : 'type here'; };
$('mode').onchange();
$('hexView').onchange = () => { P.hexView = $('hexView').checked; rxLine = null; };
$('times').onchange = () => { P.times = $('times').checked; };

let editing = false;
function paintMacros() {
  $('macros').innerHTML = P.macros.map(([n, t], i) => `<button class="chipbtn" data-i="${i}" title="${esc(t)}">${esc(n)}</button>`).join('');
  $('macros').classList.toggle('editing', editing);
}
paintMacros();
$('macros').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-i]');
  if (!b) return;
  const [n, t] = P.macros[+b.dataset.i];
  if (editing) {
    if (await ask({ title: 'REMOVE BUTTON?', text: `${n} sends: ${t}`, ok: 'REMOVE', danger: true })) {
      const m = [...P.macros]; m.splice(+b.dataset.i, 1); P.macros = m; paintMacros();
    }
    return;
  }
  sendLine(t);
});
$('btnEditMacros').onclick = () => {
  editing = !editing;
  $('btnEditMacros').textContent = editing ? 'DONE' : 'EDIT';
  $('macroForm').classList.toggle('hidden', !editing);
  paintMacros();
};
$('mAdd').onclick = () => {
  const n = $('mName').value.trim(), t = $('mText').value;
  if (!n || !t) { toast('Give it a name and a text', 'bad'); return; }
  P.macros = [...P.macros, [n, t]];
  $('mName').value = ''; $('mText').value = '';
  paintMacros(); sfx.ok();
};

// ------------------------------------------------------------------ bridge tools
async function collectSelf() {
  addEv('--- self test ---', 'y');
  try {
    const lines = await (async () => { const p = bridge.collectEvents('SELF|', (l) => l === 'SELF|done', 6000); await bridge.command('SELFTEST'); return p; })();
    const txt = lines.join(' ');
    const bad = /FAIL/.test(txt);
    const heap = +(txt.match(/heap=(\d+)/) || [])[1];
    const verdict = bad ? 'Something inside failed, see the red lines.' : heap && heap < 40000 ? 'Works, but memory is low. Restart the bridge.' : 'All good inside the bridge.';
    addEv(verdict, bad ? 'r' : 'g');
    bad ? sfx.err() : sfx.ok();
    toast(verdict, bad ? 'bad' : 'ok');
  } catch (e) { addEv('self test: ' + e.message, 'r'); sfx.err(); }
}
$('btnSelf').onclick = collectSelf;
$('btnSpeed').onclick = async () => {
  addEv('--- speed test: 10 pings ---', 'y');
  const times = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    try { await bridge.request('PING', 'PONG', 3000); times.push(performance.now() - t0); } catch (_) { addEv('ping ' + (i + 1) + ' lost', 'r'); }
  }
  if (!times.length) { sfx.err(); return; }
  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  const msg = `round trip: average ${Math.round(avg)} ms, best ${Math.round(Math.min(...times))}, worst ${Math.round(Math.max(...times))} (${times.length}/10)`;
  addEv(msg, 'g'); toast(msg, 'ok'); sfx.ok();
};
$('btnDemo').onclick = async () => {
  const on = !bridge.last.demo;
  await bridge.request('DEMO|' + (on ? 'ON' : 'OFF'), 'DEMO|', 4000).catch(() => {});
  await bridge.command('STATUS').catch(() => {});
  toast(on ? 'Demo on: the terminal now talks to a fake ELM327' : 'Demo off');
};
$('btnLog').onclick = async () => { await bridge.command('LOG|' + (debugOn ? 'OFF' : 'ON')).catch(() => {}); };
$('btnBonds').onclick = async () => {
  try {
    const l = await bridge.request('BONDS', 'BONDS|', 4000);
    const [, n, ...macs] = l.split('|');
    addEv(`paired with ${n} device${n === '1' ? '' : 's'}${macs.length ? ': ' + macs.join(', ') : ''}`, 'g');
  } catch (e) { addEv(e.message, 'r'); }
};
$('btnStats').onclick = async () => {
  try {
    const l = await bridge.request('STATS', 'STATS|', 4000);
    const to = (l.match(/to_device=(\d+)/) || [])[1], from = (l.match(/from_device=(\d+)/) || [])[1];
    addEv(`sent to device: ${to} bytes, received: ${from} bytes`, 'g');
  } catch (e) { addEv(e.message, 'r'); }
};
$('btnClearBonds').onclick = async () => {
  if (!(await ask({ title: 'CLEAR PAIRINGS?', text: 'The bridge forgets every pairing key. Devices will ask for the PIN again next time.', ok: 'CLEAR', danger: true }))) return;
  await bridge.request('CLEARBONDS', 'BONDS|', 5000).catch(() => {});
  toast('Pairings cleared');
};
$('btnReboot').onclick = async () => {
  if (!(await ask({ title: 'RESTART BRIDGE?', text: 'The link drops for a few seconds. The app reconnects by itself.', ok: 'RESTART', danger: true }))) return;
  await bridge.command('REBOOT').catch(() => {});
};
$('btnBridgeOff').onclick = () => { userClosed = true; bridge.disconnect(); toast('Bridge disconnected'); };

paint();
window.__bt = { bridge, P, nav };
