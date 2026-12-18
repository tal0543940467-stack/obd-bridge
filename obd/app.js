// OBD SCAN - car diagnostics through the ESP32 bridge. Logic ported from Tal's Mac app.
import { Bridge, ElmLink, sleep } from '../shared/bridge.js';
import { sfx, glitch, typeOut } from '../shared/fx.js';
import { $, esc, router, toast, ask, dosView, shareText, copyText, prefs, boot, bluetoothBanner, FileStore, wake, clock, stamp, pad2, setChip, setVal } from '../shared/ui.js';
import { OBDEngine, PIDs, Mode06, allEntries, DTCKind } from './core.js';
import { DTCDatabase, ReportWriter } from './dtc.js';
import { DriveAnalyzer, Fuel, FuelHistory, verdictMark } from './analysis.js';
import { Mazda2Simulator } from './sim.js';

const VERSION = 'obd 1.1';
const P = prefs('obd-prefs', { pins: '1234, 0000, 6789, 1111' });
const files = new FileStore('obd-scan');
const bridge = new Bridge();
let nav = { current: null };
boot();
const btOk = bluetoothBanner($('noBt'));
$('ver').textContent = VERSION;

// ------------------------------------------------------------------ app state
const S = {
  mode: 'off',          // off | bridge | demo
  engine: null,
  sim: null,
  initState: 'none',    // none | running | noAdapter | noCar | ready
  protocol: '',
  adapterId: '',
  volts: '',
  busy: '',             // name of the running job, '' when free
  lastReport: null,
  live: null,           // { token, record } while polling
  recording: null,      // recording session
  lastDrive: null,      // { text, csvName, csvId, secs, fuel }
};
let history = loadHistory();

// ------------------------------------------------------------------ technical log
const logLines = [];
let logDirty = [];
const toolsOut = $('toolsOut');
function tlog(text, cls = '') {
  const line = `[${clock()}] ${text}`;
  logLines.push(line);
  if (logLines.length > 3000) logLines.splice(0, logLines.length - 3000);
  logDirty.push(line);
  const d = document.createElement('div');
  d.className = cls; d.textContent = line;
  toolsOut.appendChild(d);
  while (toolsOut.childElementCount > 500) toolsOut.firstChild.remove();
  if (nav.current === 'tools') toolsOut.scrollTop = toolsOut.scrollHeight;
  if (S.busy === 'scan' || S.busy === 'modules' || S.busy === 'clear') scanLog(text, cls);
}
/** The engine logs in Hebrew like the Mac app ("שולח"/"תשובה"); show commands as > and answers as <. */
function engineLog(s) {
  if (s.startsWith('שולח: ')) return tlog('> ' + s.slice(6), 's');
  if (s.startsWith('תשובה: ')) return tlog('< ' + s.slice(7), 'r');
  tlog(s, 'msg');
}
// keep a daily log file, written in batches
setInterval(flushLog, 5000);
async function flushLog() {
  if (!logDirty.length) return;
  const more = logDirty.join('\n') + '\n';
  logDirty = [];
  const d = new Date();
  const name = `tech log ${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}.txt`;
  try {
    const list = await files.list('log');
    const f = list.find((x) => x.name === name);
    if (f) await files.append(f.id, more); else await files.save('log', name, more);
  } catch (_) {}
}
addEventListener('pagehide', flushLog);

// ------------------------------------------------------------------ painting
const isReady = () => S.initState === 'ready' && !!S.engine;
function paint() {
  const on = bridge.connected;
  const st = bridge.last;
  const demo = S.mode === 'demo';
  $('demoTag').classList.toggle('hidden', !demo);
  $('gBridge').textContent = demo ? 'not needed in demo' : on ? 'connected' : 'not connected';
  $('gBridge').className = demo ? 'dim' : on ? 'ok' : 'dim';

  let ad = '-', adc = 'dim';
  if (demo) { ad = 'simulated ELM327'; adc = 'info'; }
  else if (on) {
    if (st.demo) { ad = 'bridge demo ELM327'; adc = 'info'; }
    else if (st.state === 'CONNECTED') { ad = (st.name || st.mac) + (S.adapterId ? ', ' + S.adapterId : ''); adc = 'ok'; }
    else if (st.state === 'CONNECTING') { ad = 'connecting to ' + (st.name || st.mac) + '...'; adc = 'warn'; }
    else if (st.state === 'SCANNING') { ad = 'scanning...'; adc = 'warn'; }
    else if (st.mac) { ad = (st.name || st.mac) + ', waiting'; adc = 'warn'; }
    else { ad = 'none saved'; }
  }
  setVal($('gAdapter'), ad); $('gAdapter').className = adc;

  let car = '-', carc = 'dim';
  if (S.initState === 'running') { car = 'talking to the car...'; carc = 'warn'; }
  else if (S.initState === 'noCar') { car = 'no answer, ignition on?'; carc = 'bad'; }
  else if (S.initState === 'noAdapter') { car = 'adapter does not answer'; carc = 'bad'; }
  else if (isReady()) { car = S.protocol || 'connected'; carc = 'ok'; }
  setVal($('gCar'), car); $('gCar').className = carc;
  setVal($('gBat'), S.volts || '-');
  const vn = parseFloat(S.volts);
  $('gBat').className = !S.volts ? 'dim' : vn < 11.8 ? 'bad' : vn < 12.3 ? 'warn' : 'ok';

  const waiting = S.mode === 'bridge' && on && !bridge.deviceReady;
  const show = (id, yes) => $(id).classList.toggle('hidden', !yes);
  show('gOff', S.mode === 'off' || (S.mode === 'bridge' && !on));
  show('gNoAdapter', waiting && !st.mac);
  show('gWait', waiting && !!st.mac);
  show('gRetry', (S.initState === 'noCar' || S.initState === 'noAdapter') && (demo || bridge.deviceReady) && !S.busy);
  show('gReady', isReady());
  show('gLeave', S.mode !== 'off' && (demo || on));
  $('btnLeave').textContent = demo ? 'LEAVE DEMO' : 'DISCONNECT BRIDGE';
  $('btnAdapterNow').disabled = !!S.busy || st.state === 'CONNECTING';
  $('btnBridge').disabled = !btOk;

  let hint = '';
  if (S.mode === 'off') hint = btOk ? 'Power the ESP32 bridge from the car or a USB charger, then connect.' : '';
  else if (S.mode === 'bridge' && !on) hint = 'The link to the bridge dropped. Connect again.';
  else if (waiting && !st.mac) hint = 'The bridge is connected but has no adapter yet.';
  else if (waiting && st.mac) hint = st.state === 'CONNECTING' ? 'The bridge is reaching the adapter. This takes up to 10 seconds.' : 'The bridge retries the saved adapter every 15 seconds. Ignition on? Adapter plugged in?';
  else if (S.initState === 'noCar') hint = 'The adapter answers but the car does not. Turn the ignition on (engine can stay off) and try again.';
  else if (S.initState === 'noAdapter') hint = 'The Bluetooth link is up but the adapter does not answer commands.';
  $('gHint').textContent = hint;

  const busyTxt = { init: 'Talking to the adapter...', scan: 'Scanning...', clear: 'Clearing codes...', modules: 'Checking modules...', analyze: 'Analyzing...', connect: 'Connecting to the adapter...' }[S.busy];
  show('gBusy', !!busyTxt); $('gBusyTxt').textContent = busyTxt || '';

  // MIL card
  const r = S.lastReport;
  const mc = $('milCard');
  if (!r) { mc.className = 'card mil none'; $('milTitle').textContent = 'NO SCAN YET'; $('milSub').textContent = 'tap SCAN FAULTS'; }
  else {
    const n = allEntries(r).length;
    mc.className = 'card mil ' + (n ? '' : 'clean');
    $('milTitle').textContent = r.milOn ? 'CHECK ENGINE IS ON' : n ? 'LIGHT OFF, CODES FOUND' : 'NO FAULTS';
    $('milSub').textContent = n ? `${n} fault code${n > 1 ? 's' : ''} found` : 'last scan was clean';
  }
  for (const id of ['tScan']) $(id).disabled = !!S.busy || !!S.recording;

  // chips
  const chip = setChip;
  const linkTxt = demo ? 'demo' : isReady() ? 'car ready' : on ? 'no car' : 'offline';
  const linkCls = isReady() ? 'ok' : on || demo ? 'busy' : 'off';
  chip($('chipTools'), linkTxt, linkCls);
  chip($('chipAd'), on ? (bridge.deviceReady ? 'adapter linked' : st.state.toLowerCase()) : 'no bridge', on ? (bridge.deviceReady ? 'ok' : 'busy') : 'off');
  chip($('chipLive'), S.live ? (S.recording ? 'recording' : 'live') : 'stopped', S.live ? 'ok' : 'off');
  chip($('chipRec'), S.recording ? 'recording' : 'idle', S.recording ? 'bad' : 'off');
  chip($('chipF'), linkTxt, linkCls);

  // buttons that need the car
  const free = isReady() && !S.busy && !S.recording;
  $('btnScan2').disabled = !free;
  $('btnModules').disabled = !free;
  $('btnClear').disabled = !free;
  $('btnFull').disabled = !S.lastReport;
  $('btnShareRep').disabled = !S.lastReport;
  $('btnLive').disabled = !isReady() || !!S.busy || !!S.recording;
  $('btnLive').textContent = S.live && !S.recording ? 'STOP' : 'START';
  $('btnRec').disabled = !isReady() || !!S.busy;
  $('btnReinit').disabled = !(S.mode === 'demo' || bridge.deviceReady) || !!S.busy || !!S.recording;
  $('btnSelf').disabled = !on;

  // recording bars
  $('recbar1').classList.toggle('hidden', !S.recording);
  $('dIdle').classList.toggle('hidden', !!S.recording || S.busy === 'analyze' || !!S.lastDrive);
  $('dRec').classList.toggle('hidden', !S.recording);
  $('dBusy').classList.toggle('hidden', S.busy !== 'analyze');
  $('dResult').classList.toggle('hidden', !S.lastDrive || !!S.recording || S.busy === 'analyze');

  // adapter screen
  $('adSaved').classList.toggle('hidden', !(on && st.mac));
  $('adName').textContent = st.name || 'unnamed adapter';
  $('adMac').textContent = st.mac + (st.state === 'CONNECTED' ? ' · connected' : '');
  $('btnAdNow').disabled = !on || st.state === 'CONNECTED' || !!S.busy || st.state === 'CONNECTING';
  $('btnAdScan').disabled = !on || !!S.busy || st.state === 'CONNECTING' || !!S.recording;
  document.querySelectorAll('#adList .pair').forEach((b) => { b.disabled = !on || !!S.busy; });
  $('adPins').textContent = pinList().join(' ');
}

// ------------------------------------------------------------------ connecting
function pinList() {
  const l = P.pins.split(/[\s,]+/).map((x) => x.trim()).filter((x) => x && x.length <= 16 && !x.includes('|'));
  return l.length ? l : ['1234'];
}

$('btnBridge').onclick = async () => {
  if (!btOk) return;
  try {
    $('btnBridge').disabled = true;
    await bridge.connect();
    S.mode = 'bridge';
    sfx.connect();
    toast('Bridge connected', 'ok');
    tlog('bridge connected');
  } catch (e) {
    if (e && e.name !== 'NotFoundError') { sfx.err(); toast(String(e.message || e), 'bad'); }
  } finally { paint(); }
};

$('btnDemo').onclick = async () => {
  if (S.mode === 'bridge' && bridge.connected) { userClosed = true; bridge.disconnect(); }
  S.mode = 'demo';
  S.sim = new Mazda2Simulator();
  S.sim.latency = 0.03;
  tlog('=== demo mode: simulated Mazda 2 ===', 'msg');
  sfx.connect();
  await initEngine(S.sim);
};

$('btnLeave').onclick = async () => {
  if (S.recording && !(await ask({ title: 'STOP RECORDING?', text: 'A drive is being recorded. Leaving stops it and analyzes what was recorded so far.', ok: 'STOP AND LEAVE', danger: true }))) return;
  if (S.recording) await stopRecording();
  stopLive();
  if (S.mode === 'bridge') { userClosed = true; bridge.disconnect(); }
  S.mode = 'off'; S.engine = null; S.sim = null; S.initState = 'none'; S.adapterId = ''; S.protocol = ''; S.volts = '';
  tlog('disconnected');
  paint();
};

let userClosed = false;
let lastState = '';
bridge.addEventListener('state', (e) => {
  const s = e.detail.state;
  if (s !== lastState && S.mode === 'bridge') {
    if (s === 'CONNECTED') sfx.connect();
    else if (s === 'FAILED') sfx.err();
    else if (s === 'CONNECTING' || s === 'SCANNING') sfx.spray();
  }
  lastState = s;
  onBridgeState(); paint();
});
bridge.addEventListener('connected', paint);
bridge.addEventListener('event', (e) => {
  const l = e.detail;
  if (l.startsWith('ERR|') || l.startsWith('AUTH|') || l.startsWith('SAVED|') || l.startsWith('FORGOT')) tlog('bridge: ' + l, l.startsWith('ERR') ? 'e' : 'msg');
});
bridge.addEventListener('disconnected', async () => {
  tlog('link to the bridge lost', 'e');
  linkDown();
  paint();
  if (userClosed) { userClosed = false; return; }
  sfx.err();
  toast('Bridge link lost, reconnecting...', 'bad');
  for (let i = 0; i < 4 && !bridge.connected && S.mode === 'bridge'; i++) {
    await sleep(1500 + i * 1500);
    try { await bridge.reconnect(); toast('Bridge back', 'ok'); tlog('bridge reconnected'); } catch (_) {}
  }
  paint();
});

function linkDown() {
  if (S.mode !== 'bridge') return;
  if (S.initState !== 'none') tlog('adapter link down', 'e');
  S.initState = 'none';
  if (!S.recording) stopLive();
}

let initWanted = false;
function onBridgeState() {
  if (S.mode !== 'bridge') return;
  if (bridge.deviceReady) {
    if (S.initState === 'none' && !S.busy) initEngine(new ElmLink(bridge));
  } else if (S.initState !== 'none') {
    linkDown();
  }
}

async function initEngine(transport) {
  if (S.busy && S.busy !== 'connect') return false;
  S.busy = 'init';
  S.initState = 'running';
  paint();
  const e = new OBDEngine(transport);
  e.log = engineLog;
  S.engine = e;
  let ok = false;
  try {
    const r = await e.initialize();
    tlog(`adapter: ${r.adapterID ?? '-'}, voltage: ${r.voltage ?? '-'}`, 'msg');
    S.adapterId = (r.adapterID || '').split('\n').pop();
    S.volts = r.voltage ? r.voltage.split('\n').pop() : '';
    if (!r.adapterID) S.initState = 'noAdapter';
    else if (!r.carConnected) S.initState = 'noCar';
    else { S.initState = 'ready'; S.protocol = r.protocolName; ok = true; }
  } catch (err) {
    tlog('init failed: ' + err.message, 'e');
    S.initState = 'noAdapter';
  }
  S.busy = '';
  if (ok) { sfx.ok(); toast('Car connected', 'ok'); } else sfx.err();
  paint();
  return ok;
}
$('btnInit').onclick = () => initEngine(S.mode === 'demo' ? S.sim : new ElmLink(bridge));
$('btnReinit').onclick = () => { stopLive(); initEngine(S.mode === 'demo' ? S.sim : new ElmLink(bridge)); };

// ------------------------------------------------------------------ adapter screen
const adFound = new Map();
const looksOBD = (n) => /obd|elm|v-?link|vgate|icar|konnwei|scan|car|mini/i.test(n || '');
function bars(rssi) {
  const n = rssi >= -60 ? 4 : rssi >= -70 ? 3 : rssi >= -80 ? 2 : 1;
  return `<span class="bars">${[1, 2, 3, 4].map((i) => `<i class="${i > n ? 'off' : ''}" style="height:${i * 3 + 2}px"></i>`).join('')}</span>`;
}
function paintAdList() {
  const list = [...adFound.values()].sort((a, b) => (looksOBD(b.name) - looksOBD(a.name)) || (b.rssi - a.rssi));
  $('adList').innerHTML = list.map((d) => `<div class="dev"><div><div class="nm">${esc(d.name || 'no name')}</div>
    <div class="mac">${esc(d.mac)} ${bars(d.rssi)}</div>${looksOBD(d.name) ? '<div class="star">&#9733; looks like an OBD adapter</div>' : ''}</div>
    <button class="pair" data-mac="${esc(d.mac)}">CONNECT</button></div>`).join('');
  paint();
}
$('btnAdScan').onclick = async () => {
  if (S.busy) return;
  S.busy = 'adscan'; adFound.clear(); paintAdList();
  $('adScanLine').classList.remove('hidden'); $('adScanLine').querySelector('i').classList.remove('hidden');
  $('adScanTxt').textContent = 'Listening for the adapter, about 12 seconds...';
  sfx.spray();
  try {
    const list = await bridge.scan((d) => { adFound.set(d.mac, d); paintAdList(); sfx.ok(); });
    $('adScanTxt').textContent = list.length ? `Found ${list.length}. Tap CONNECT on the adapter.` : 'Nothing found. Ignition on? Some adapters only show up for a minute after power.';
    list.length ? sfx.ok() : sfx.err();
  } catch (e) { $('adScanTxt').textContent = 'Scan did not finish: ' + e.message; sfx.err(); }
  S.busy = '';
  $('adScanLine').querySelector('i').classList.add('hidden');
  paint();
};
const adLog = $('adLog');
function alog(text, cls = '') {
  $('adLogLabel').classList.remove('hidden'); $('adLogBox').classList.remove('hidden');
  const d = document.createElement('div'); d.className = cls; d.textContent = text; adLog.appendChild(d);
  tlog('adapter: ' + text, cls === 'r' ? 'e' : 'msg');
}
async function connectAdapter(mac) {
  if (S.busy || !mac) return;
  S.busy = 'connect'; paint();
  adLog.textContent = '';
  const res = await bridge.connectDevice(mac, pinList(), alog);
  if (S.busy === 'connect') S.busy = '';
  if (res.ok) { sfx.ok(); toast('Adapter connected', 'ok'); location.hash = 'garage'; } else sfx.err();
  paint();
  onBridgeState();
}
$('adList').addEventListener('click', (e) => { const b = e.target.closest('.pair'); if (b) connectAdapter(b.dataset.mac); });
$('btnAdNow').onclick = () => connectAdapter(bridge.last.mac);
$('btnAdapterNow').onclick = () => connectAdapter(bridge.last.mac);
$('btnAdForget').onclick = async () => {
  if (!(await ask({ title: 'FORGET ADAPTER?', text: 'The bridge stops reconnecting to it and removes the pairing.', ok: 'FORGET', danger: true }))) return;
  await bridge.request('FORGET', 'FORGOT', 5000).catch(() => {});
  toast('Forgotten');
};

// ------------------------------------------------------------------ fault scan
const PHASES = {
  'בודק את נורית בדיקת המנוע': 'Checking the check engine light',
  'קורא מספר שלדה': 'Reading the VIN',
  'קורא מונים': 'Reading counters',
  'קורא קודי תקלה': 'Reading fault codes',
  'קורא תקלות ממתינות': 'Reading pending codes',
  'קורא תמונת מצב של התקלה': 'Reading the snapshot taken at the fault',
  'קורא את הבדיקות העצמיות של המחשב': "Reading the computer's own test results",
  'הסריקה הסתיימה': 'Done',
  'הבדיקה הסתיימה': 'Done',
};
const scanLogEl = $('scanLog');
function scanLog(text, cls) {
  const d = document.createElement('div'); d.className = cls === 's' ? 'c' : cls === 'e' ? 'r' : cls === 'msg' ? 'y' : ''; d.textContent = text;
  scanLogEl.appendChild(d);
  while (scanLogEl.childElementCount > 300) scanLogEl.firstChild.remove();
  scanLogEl.scrollTop = scanLogEl.scrollHeight;
}
function progress(f, label) {
  $('scanBar').style.width = Math.round(f * 100) + '%';
  $('scanPct').textContent = Math.round(f * 100) + '%';
  const en = PHASES[label] || (label.startsWith('בודק: ') ? 'Checking ' + label.slice(6) : label);
  $('scanSub').textContent = en;
  sfx.tick();
}

async function runScan() {
  if (!isReady() || S.busy || S.recording) return;
  stopLive();
  location.hash = 'scan';
  S.busy = 'scan'; paint();
  scanLogEl.textContent = '';
  $('scanTitle').textContent = 'SCANNING...';
  $('scanAgainBox').classList.add('hidden');
  $('scanProto').textContent = S.protocol ? S.protocol.replace('ISO 15765-4 ', '') : 'ELM327';
  progress(0, '');
  try {
    const rep = await S.engine.scan(progress);
    const old = S.lastReport;
    if (old && old.modules.length && Date.now() - new Date(old.date).getTime() < 600000) rep.modules = old.modules;
    S.lastReport = rep;
    await saveFaultReport(rep);
    S.busy = '';
    const n = allEntries(rep).length;
    $('scanTitle').textContent = n ? `${n} FOUND` : 'ALL CLEAN';
    glitch($('scanTitle'));
    n ? sfx.glitch() : sfx.ok();
    paintFaults();
    setTimeout(() => { if (nav.current === 'scan') location.hash = 'faults'; }, 900);
  } catch (e) {
    S.busy = '';
    $('scanTitle').textContent = 'NO ANSWER';
    $('scanSub').textContent = 'The car computer did not answer. Ignition on? Try again in a few seconds.';
    $('scanAgainBox').classList.remove('hidden');
    tlog('scan stopped: the car computer did not answer, no report made', 'e');
    sfx.err();
  }
  paint();
}
$('tScan').onclick = runScan;
$('btnScan2').onclick = runScan;
$('btnScanAgain').onclick = runScan;

async function saveFaultReport(rep) {
  const text = ReportWriter.text(rep);
  const demo = S.mode === 'demo';
  const name = (demo ? 'demo fault report ' : 'fault report ') + stamp(new Date(rep.date)) + '.txt';
  try { await files.save(demo ? 'demo' : 'faults', name, text); } catch (_) {}
  try { localStorage.setItem('obd-last-report', JSON.stringify(rep)); } catch (_) {}
  return name;
}

function restoreReport() {
  try {
    const r = JSON.parse(localStorage.getItem('obd-last-report') || 'null');
    if (!r) return;
    r.tests = (r.tests || []).map((t) => Mode06Result.from(t));
    S.lastReport = r;
  } catch (_) {}
}

const KIND_EN = { [DTCKind.stored]: 'stored', [DTCKind.pending]: 'pending', [DTCKind.permanent]: 'permanent' };
const SEV_EN = ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH'];

function paintFaults() {
  const r = S.lastReport;
  if (!r) return;
  const entries = allEntries(r);
  const n = entries.length;
  const h = $('fHead');
  h.textContent = n ? `${n} FAULT${n > 1 ? 'S' : ''}` : 'NO FAULTS';
  h.className = 'spray title faulthead reveal ' + (n ? '' : 'clean');
  $('fSub').textContent = n ? 'Tap a code to read what it means, what causes it and what to check.' : 'No fault codes in the computers that answered.';
  $('fBody').classList.remove('hidden');
  const d = new Date(r.date);
  $('fInfo').innerHTML = [
    ['Scanned', `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`],
    ['Light', r.milOn == null ? '-' : r.milOn ? '<span class="bad">ON</span>' : '<span class="ok">off</span>'],
    ['VIN', r.vin ? esc(r.vin) : '-'],
  ].map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
  $('codes').innerHTML = entries.map((e, i) => {
    const info = DTCDatabase.lookup(e.code);
    return `<div class="card code" data-i="${i}">
      <span class="c">${esc(e.code)}</span><div class="t">${esc(info.title)}</div>
      <div class="meta"><span class="sev s${info.severity}">${SEV_EN[info.severity]}</span>
      ${e.kinds.map((k) => `<span class="kind">${KIND_EN[k] || esc(k)}</span>`).join('')}
      <span class="mod">${esc(e.module)}</span><span class="tap">READ &rarr;</span></div></div>`;
  }).join('');
  $('fKey').classList.toggle('hidden', !n);

  let extra = '';
  const box = (title, text) => `<div class="label">${title}</div><div class="dos rtlbox"><div class="body">${esc(text)}</div></div>`;
  if (r.freezeFrameDTC) extra += box(`Snapshot when ${esc(r.freezeFrameDTC)} was stored`, r.freezeFrame.map(([k, v]) => `${k}: ${v}`).join('\n'));
  if (r.readiness.length) {
    const t = r.readiness.map((x) => `${x.complete ? '✓' : '…'} ${x.name}: ${x.complete ? 'הושלמה' : 'עוד לא הושלמה'}`).join('\n');
    extra += box('Self checks (readiness)', t + (r.readiness.some((x) => !x.complete) ? '\n\nבדיקה שלא הושלמה זה לא תקלה. המחשב עוד לא סיים לבדוק את המערכת מאז שמחקו קודים או ניתקו מצבר.' : ''));
  }
  if (r.tests.length) {
    const tests = r.tests.map(asTest);
    let t = Mode06.report(tests).join('\n');
    const cat = tests.find((x) => x.mid === 0x21);
    if (cat) t += '\n\n' + Mode06.catalystComment(cat).join('\n');
    extra += box("The computer's own test results", t);
  }
  if (r.counters.length) extra += box('Counters', r.counters.map(([k, v]) => `${k}: ${v}`).join('\n'));
  if (r.modules.length) {
    extra += box('Other modules', r.modules.map((m) => `${m.name} (${m.address}): ${m.state === 'answered' ? (m.dtcs.length ? `${m.dtcs.length} תקלות` : 'ענה, אין תקלות') : 'לא נבדק. ' + m.note}`).join('\n'));
  }
  if (r.warnings.length) extra += box('Warnings', r.warnings.join('\n'));
  $('fExtra').innerHTML = extra;
}
// Mode06 results come back as plain objects after a reload; give them their methods again.
import { Mode06Result } from './core.js';
const asTest = (t) => (t instanceof Mode06Result ? t : Mode06Result.from(t));

$('codes').addEventListener('click', (ev) => {
  const c = ev.target.closest('.code');
  if (!c) return;
  const e = allEntries(S.lastReport)[+c.dataset.i];
  const info = DTCDatabase.lookup(e.code);
  const body = dosView({ title: e.code + (e.failureType != null ? ':' + e.failureType.toString(16).toUpperCase().padStart(2, '0') : ''), rtl: true });
  const parts = [{ text: e.code + '  ', cls: 'r' }, { text: info.title + '\n\n', cls: 'w' }];
  if (info.detail) parts.push({ text: info.detail + '\n\n' });
  if (e.module) parts.push({ text: 'בקר: ', cls: 'y' }, { text: e.module + '\n' });
  if (e.kinds.length) parts.push({ text: 'סוג: ', cls: 'y' }, { text: e.kinds.join(', ') + '\n' });
  if (e.status != null && e.viaUDS) parts.push({ text: 'מצב: ', cls: 'y' }, { text: DTCDatabase.statusText(e.status) + '\n' });
  if (e.failureType) parts.push({ text: 'פירוט: ', cls: 'y' }, { text: (DTCDatabase.failureTypes[e.failureType] || 'סוג ' + e.failureType) + '\n' });
  parts.push({ text: '\n' });
  if (info.causes.length) parts.push({ text: 'סיבות אפשריות, מהנפוצה לפחות נפוצה:\n', cls: 'y' }, { text: info.causes.map((x) => '  ■ ' + x).join('\n') + '\n\n' });
  if (info.checks.length) parts.push({ text: 'מה לבדוק:\n', cls: 'y' }, { text: info.checks.map((x) => '  ■ ' + x).join('\n') + '\n\n' });
  if (info.note) parts.push({ text: 'הערה: ', cls: 'c' }, { text: info.note + '\n\n' });
  parts.push({ text: 'חומרה: ', cls: info.severity === 3 ? 'r' : 'y' }, { text: DTCDatabase.severityText(info.severity) + '\n' });
  if (e.kinds.length === 1 && e.kinds[0] === DTCKind.pending) parts.push({ text: '\nתקלה ממתינה עוד לא אושרה. אם היא תחזור בנסיעה הבאה, היא תהפוך לשמורה ותדליק נורית.\n', cls: 'c' });
  if (e.kinds.includes(DTCKind.permanent)) parts.push({ text: '\nקוד קבוע לא נמחק בפקודת מחיקה. הוא ייעלם לבד אחרי שהמחשב יבדוק את המערכת וימצא שהיא תקינה.\n', cls: 'c' });
  typeOut(body, parts, { speed: 10 });
});

$('btnFull').onclick = () => { if (S.lastReport) dosView({ title: 'FAULT REPORT', text: ReportWriter.text(S.lastReport), rtl: true }); };
$('btnShareRep').onclick = async () => {
  if (!S.lastReport) return;
  await shareText((S.mode === 'demo' ? 'demo fault report ' : 'fault report ') + stamp(new Date(S.lastReport.date)) + '.txt', ReportWriter.text(S.lastReport));
};

$('btnModules').onclick = async () => {
  if (!isReady() || S.busy) return;
  const yes = await ask({ title: 'CHECK MODULES?', text: 'Asks the brakes, airbag and dashboard computers for their codes. On your adapter (a v2.1 clone) this dropped the Bluetooth link on the Mac. If that happens, the bridge reconnects by itself within about 15 seconds.', ok: 'CHECK', cancel: 'NOT NOW' });
  if (!yes) return;
  stopLive();
  S.busy = 'modules'; paint();
  location.hash = 'scan';
  scanLogEl.textContent = '';
  $('scanTitle').textContent = 'MODULES...';
  $('scanAgainBox').classList.add('hidden');
  const mods = await S.engine.scanModules(progress);
  if (S.engine.adapterLost) toast('The adapter stopped answering during the check', 'bad');
  if (!S.lastReport) S.lastReport = (await import('./core.js')).newScanReport();
  S.lastReport.modules = mods;
  await saveFaultReport(S.lastReport);
  S.busy = '';
  $('scanTitle').textContent = 'DONE';
  paintFaults(); paint();
  setTimeout(() => { if (nav.current === 'scan') location.hash = 'faults'; }, 700);
};

$('btnClear').onclick = async () => {
  if (!isReady() || S.busy) return;
  const yes = await ask({
    title: 'CLEAR CODES?',
    text: 'Best with the ignition on and the engine off. It turns the light off and resets the self tests and the snapshot. The last report is already saved. The fault itself is not fixed: if it is real, it comes back.',
    ok: 'CLEAR', danger: true,
  });
  if (!yes) return;
  stopLive();
  S.busy = 'clear'; paint();
  location.hash = 'scan';
  scanLogEl.textContent = '';
  $('scanTitle').textContent = 'CLEARING...';
  $('scanSub').textContent = 'Sending the clear command and checking it worked';
  const ok = await S.engine.clearCodes();
  S.busy = '';
  tlog(ok === true ? 'codes cleared, scanning again' : ok === false ? 'the computer still reports faults after clearing' : 'could not confirm the clear worked', ok ? 'msg' : 'e');
  if (S.lastReport) S.lastReport.modules = []; // module results from before the clear are stale now
  toast(ok === true ? 'Codes cleared. Scanning again...' : ok === false ? 'Still reporting faults after clearing' : 'Could not confirm the clear worked', ok ? 'ok' : 'bad');
  await runScan();
};

// ------------------------------------------------------------------ live data and recording
const LIVE = [
  // pid, label, unit, icon, hint, range check
  [0x05, 'ENGINE TEMP', '°C', 'ic_thermo', 'normal 85 to 100', (v) => (v > 105 ? 'bad' : v < 70 ? 'warn' : '')],
  [0x42, 'ECU VOLTAGE', ' V', 'ic_battery', 'charging is 13.8 to 14.7', (v) => (v < 12.4 || v > 15 ? 'bad' : v < 13.4 ? 'warn' : '')],
  ['FUEL', 'FUEL NOW', '', 'ic_fuel', 'per 100 km, or per hour when stopped', null],
  ['TRIP', 'THIS TRIP', '', 'ic_fuel', 'since you pressed start', null],
  [0x04, 'ENGINE LOAD', '%', 'ic_live', 'how hard it works', null],
  [0x11, 'THROTTLE', '%', 'ic_live', 'pedal opening', null],
  [0x06, 'SHORT TRIM', '%', 'ic_scan', 'mixture now, normal -10 to +10', (v) => (Math.abs(v) > 15 ? 'warn' : '')],
  [0x07, 'LONG TRIM', '%', 'ic_scan', 'learned mixture, normal -5 to +5', (v) => (Math.abs(v) > 10 ? 'bad' : Math.abs(v) > 5 ? 'warn' : '')],
  [0x34, 'FRONT SENSOR', ' λ', 'ic_scan', 'swings around 1.000', null],
  [0x15, 'REAR O2', ' V', 'ic_scan', 'steady 0.6 to 0.8 = good catalyst', null],
  [0x10, 'AIR FLOW', ' g/s', 'ic_live', 'idle 2 to 4 on this engine', null],
  [0x0f, 'INTAKE AIR', '°C', 'ic_thermo', 'air going into the engine', null],
  [0x0e, 'TIMING', '°', 'ic_live', 'spark advance', null],
  [0x0b, 'MANIFOLD', ' kPa', 'ic_live', 'low at idle, high on full throttle', null],
  [0x3c, 'CATALYST TEMP', '°C', 'ic_thermo', 'calculated by the computer', null],
];

function miniHtml(prefix) {
  return LIVE.map(([p, label, , icon, hint]) => `<div class="mini" id="${prefix}${typeof p === 'number' ? p : p.toLowerCase()}">
    <div class="lab"><i class="m" style="--img:url(../assets/${icon}.webp)"></i>${label}</div>
    <div class="val dim">-</div><div class="hint">${hint}</div></div>`).join('');
}
$('minis').innerHTML = miniHtml('lv');
$('recMinis').innerHTML = [[0x05, 'ENGINE TEMP', 'ic_thermo'], ['TRIP', 'THIS TRIP', 'ic_fuel'], [0x0d, 'SPEED', 'ic_live'], [0x0c, 'RPM', 'ic_live']]
  .map(([p, l, icon]) => `<div class="mini" id="rc${typeof p === 'number' ? p : p.toLowerCase()}"><div class="lab"><i class="m" style="--img:url(../assets/${icon}.webp)"></i>${l}</div><div class="val dim">-</div></div>`).join('');

function gaugeSvg(color) {
  const arc = (a0, a1, r) => {
    const p = (a) => [100 + r * Math.cos(a), 100 + r * Math.sin(a)];
    const [x0, y0] = p(a0), [x1, y1] = p(a1);
    return `M${x0.toFixed(1)} ${y0.toFixed(1)} A${r} ${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${x1.toFixed(1)} ${y1.toFixed(1)}`;
  };
  const A0 = Math.PI * 0.75, A1 = Math.PI * 2.25, ticks = 14;
  let t = '';
  for (let i = 0; i <= ticks; i++) {
    const a = A0 + (A1 - A0) * (i / ticks);
    const r1 = 78, r2 = i % 2 ? 70 : 64;
    t += `<line x1="${(100 + r1 * Math.cos(a)).toFixed(1)}" y1="${(100 + r1 * Math.sin(a)).toFixed(1)}" x2="${(100 + r2 * Math.cos(a)).toFixed(1)}" y2="${(100 + r2 * Math.sin(a)).toFixed(1)}" stroke="#efe7d5" stroke-width="${i % 2 ? 2 : 4}" stroke-linecap="round"/>`;
  }
  return `<svg viewBox="0 0 200 175" aria-hidden="true">
    <defs><filter id="rough"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2"/><feDisplacementMap in="SourceGraphic" scale="5"/></filter></defs>
    <path d="${arc(A0, A1, 88)}" fill="none" stroke="#2a1838" stroke-width="16" stroke-linecap="round"/>
    <path class="fillarc" d="${arc(A0, A1, 88)}" fill="none" stroke="${color}" stroke-width="16" stroke-linecap="round" filter="url(#rough)" pathLength="100" stroke-dasharray="0 100"/>
    ${t}
    <g class="needle"><path d="M100 100 L100 30" stroke="${color}" stroke-width="5" stroke-linecap="round"/><circle cx="100" cy="100" r="9" fill="#efe7d5"/></g>
  </svg>`;
}
function setGauge(el, v, max) {
  const f = Math.max(0, Math.min(1, v / max));
  el.querySelector('.needle').style.transform = `rotate(${-135 + 270 * f}deg)`;
  el.querySelector('.fillarc').setAttribute('stroke-dasharray', `${(f * 100).toFixed(1)} 100`);
}
$('gRpm').innerHTML = gaugeSvg('#ff2d8a') + '<div class="v" id="vRpm">-</div><div class="u">RPM</div>';
$('gSpd').innerHTML = gaugeSvg('#d4ff1e') + '<div class="v" id="vSpd">-</div><div class="u">KM/H</div>';

function fmtVal(p, v) {
  const def = PIDs.all.get(p);
  const dec = def ? def.decimals : 0;
  return (dec ? v.toFixed(dec) : String(Math.round(v)));
}
function setMini(el, text, cls = '') {
  if (!el) return;
  const v = el.querySelector('.val');
  const want = 'val ' + cls;
  if (v.className.replace(' tick', '').trim() !== want.trim()) v.className = want;
  setVal(v, text);
}

// fuel bookkeeping during live/recording (same as the Mac app)
const trip = { liters: 0, km: 0, lastT: null, closed: null, inputs: new Map() };
function resetTrip() { trip.liters = 0; trip.km = 0; trip.lastT = null; trip.closed = null; trip.inputs = new Map(); }
function updateFuel(x) {
  for (const [k, v] of x.v) if ([0x10, 0x44, 0x11, 0x0c, 0x0d].includes(k)) trip.inputs.set(k, v);
  if (x.v.has(0x11)) trip.closed = Math.min(trip.closed ?? x.v.get(0x11), x.v.get(0x11));
  const maf = trip.inputs.get(0x10);
  if (maf == null) return null;
  const spd = trip.inputs.get(0x0d);
  const inst = Fuel.instant(maf, trip.inputs.get(0x44), spd, history.calibration);
  if (trip.lastT != null) {
    const dt = x.t - trip.lastT;
    if (dt > 0 && dt < 10) {
      const [lph] = Fuel.litersPerHour(maf, trip.inputs.get(0x44), trip.inputs.get(0x11), trip.closed, trip.inputs.get(0x0c), spd, history.calibration);
      trip.liters += (lph * dt) / 3600;
      trip.km += ((spd ?? 0) * dt) / 3600;
    }
  }
  trip.lastT = x.t;
  return inst;
}
function tripText() {
  return trip.km >= 0.3 ? `${(trip.liters / trip.km * 100).toFixed(1)} L/100 · ${(trip.liters * history.price).toFixed(2)} ₪`
    : `${trip.liters.toFixed(2)} L · ${(trip.liters * history.price).toFixed(2)} ₪`;
}

function paintSample(x, inst) {
  const v = (p) => x.v.get(p);
  if (v(0x0c) != null) { setGauge($('gRpm'), v(0x0c), 7000); $('vRpm').textContent = Math.round(v(0x0c)); setMini($('rc12'), String(Math.round(v(0x0c)))); }
  if (v(0x0d) != null) { setGauge($('gSpd'), v(0x0d), 180); $('vSpd').textContent = Math.round(v(0x0d)); setMini($('rc13'), Math.round(v(0x0d)) + ' km/h'); }
  for (const [p, , unit, , , check] of LIVE) {
    if (typeof p !== 'number') continue;
    const val = x.v.get(p) ?? (p === 0x34 ? x.v.get(0x24) : undefined);
    if (val == null) continue;
    setMini($('lv' + p), fmtVal(p, val) + unit, check ? check(val) : '');
    if (p === 0x05) setMini($('rc5'), fmtVal(p, val) + unit, check(val));
  }
  if (inst) setMini($('lvfuel'), inst.value.toFixed(1) + ' ' + inst.unit);
  if (trip.inputs.has(0x10)) { setMini($('lvtrip'), tripText()); setMini($('rctrip'), tripText()); }
  if (x.adapterVolts != null && !S.engine?.supported.has(0x42)) setMini($('lv66'), x.adapterVolts.toFixed(1) + ' V (adapter)');
}

function stopLive() {
  if (S.live && !S.recording) { S.live = null; tlog('live data stopped'); }
  paint();
}

async function startPolling(record) {
  if (!isReady() || S.busy) return;
  const myToken = {};
  S.live = { token: myToken, record };
  resetTrip();
  const e = () => S.engine;
  const fast = PIDs.fast.filter((p) => e().supported.has(p));
  const slow = PIDs.slow.filter((p) => e().supported.has(p));
  // grey out what the car does not report
  for (const [p] of LIVE) if (typeof p === 'number' && !e().supported.has(p) && !(p === 0x34 && e().supported.has(0x24))) setMini($('lv' + p), p === 0x42 ? 'from adapter' : 'not reported', 'dim');
  const t0 = Date.now();
  let slowIdx = 0, cycle = 0, cycles = 0, tRate = Date.now();
  paint();
  while (S.live && S.live.token === myToken) {
    if (!isReady() || e().adapterLost) {
      if (S.recording && S.mode === 'bridge') { await reconnectDuringRecording(); continue; }
      break;
    }
    const want = [...fast];
    if (slow.length) want.push(slow[slowIdx++ % slow.length]);
    const raw = await e().readMany(want);
    if (!S.live || S.live.token !== myToken) break;
    const tNow = S.mode === 'demo' && S.recording ? S.sim.clock : (Date.now() - t0) / 1000;
    const x = { t: S.recording ? tNow - S.recording.simStart : tNow, v: new Map(), adapterVolts: null };
    for (const [p, d] of raw) { const def = PIDs.all.get(p); if (def) x.v.set(p, def.value(d)); }
    const inst = updateFuel(x);
    cycle += 1;
    if (cycle % 15 === 1) {
      const vr = await e().send('ATRV', 2, true);
      if (vr) { const n = parseFloat(vr.replace(/[^0-9.]/g, '')); if (!Number.isNaN(n)) { x.adapterVolts = n; S.volts = n.toFixed(1) + ' V'; } }
    }
    paintSample(x, inst);
    if (S.recording && x.v.size) recordSample(x);
    cycles += 1;
    if (Date.now() - tRate > 4000) {
      $('liveRate').textContent = `${(cycles / ((Date.now() - tRate) / 1000)).toFixed(1)} updates a second, ${e().chunkSize} values per request`;
      cycles = 0; tRate = Date.now();
    }
    if (!raw.size) await sleep(500);
    if (S.mode === 'demo') await sleep(50);
  }
  if (S.live && S.live.token === myToken) S.live = null;
  paint();
}

$('btnLive').onclick = () => {
  if (S.live && !S.recording) { stopLive(); return; }
  tlog('live data started');
  sfx.connect();
  startPolling(false);
};

// ---- recording
const recFlushEvery = 20;
async function startRecording() {
  if (!isReady() || S.busy || S.recording) return;
  if (S.live) { S.live = null; await sleep(300); }
  const demo = S.mode === 'demo';
  const pids = [...PIDs.fast, ...PIDs.slow].filter((p) => S.engine.supported.has(p));
  const csvName = (demo ? 'demo drive data ' : 'drive data ') + stamp() + '.csv';
  let csvId = null;
  try { csvId = await files.save(demo ? 'demo' : 'raw', csvName, '\uFEFF' + DriveAnalyzer.csvHeader(pids) + '\n'); } catch (_) {}
  if (demo) S.sim.secondsPerCommand = 0.5; // the demo drive runs about ten times faster than real time
  S.recording = { samples: [], pids, csvName, csvId, buf: '', start: Date.now(), simStart: demo ? S.sim.clock : 0, lost: 0 };
  S.lastDrive = null;
  const locked = await wake.on();
  $('recWarn').classList.toggle('hidden', locked);
  $('recWarn').textContent = locked ? '' : 'This browser cannot keep the screen on. Set Auto-Lock to Never while recording, and keep this page in front.';
  tlog(`drive recording started: ${csvName}`, 'msg');
  sfx.stamp();
  paint();
  startPolling(true);
  tickRec();
}
function recordSample(x) {
  const R = S.recording;
  R.samples.push(x);
  R.buf += DriveAnalyzer.csvRow(x, R.pids) + '\n';
  if (R.samples.length % recFlushEvery === 0) flushCsv(R);
}
async function flushCsv(R) {
  if (!R || !R.buf || R.csvId == null) return;
  const more = R.buf; R.buf = '';
  try { await files.append(R.csvId, more); } catch (_) {}
}
function tickRec() {
  const R = S.recording;
  if (!R) return;
  const secs = S.mode === 'demo' && R.samples.length ? R.samples[R.samples.length - 1].t : (Date.now() - R.start) / 1000;
  $('recTime').textContent = `${Math.floor(secs / 60)}:${pad2(Math.floor(secs % 60))}`;
  $('recSub').textContent = `${R.samples.length} samples${S.mode === 'demo' ? ' · demo runs 10x fast' : ''}${R.lost ? ` · link dropped ${R.lost}x` : ''}`;
  $('recbar1').textContent = `RECORDING A DRIVE ${$('recTime').textContent}`;
  setTimeout(tickRec, 500);
}
async function reconnectDuringRecording() {
  const R = S.recording;
  R.lost += 1;
  tlog('the adapter link dropped during the recording, reconnecting...', 'e');
  $('recSub').textContent = 'link dropped, reconnecting...';
  for (let i = 0; i < 40 && S.recording; i++) {
    if (isReady() && !S.engine.adapterLost) { tlog('back, the recording goes on', 'msg'); return; }
    if (!bridge.connected) { try { await bridge.reconnect(); } catch (_) {} }
    if (bridge.deviceReady && S.busy !== 'init') {
      const ok = await initEngine(new ElmLink(bridge));
      if (ok) { tlog('back, the recording goes on', 'msg'); return; }
    }
    await sleep(3000);
  }
}
async function stopRecording() {
  const R = S.recording;
  if (!R) return;
  S.recording = null;
  S.live = null;
  await wake.off();
  if (S.mode === 'demo' && S.sim) S.sim.secondsPerCommand = 0.06;
  await flushCsv(R);
  tlog(`recording stopped: ${R.samples.length} samples`, 'msg');
  S.busy = 'analyze'; paint();
  $('dBusyTxt').textContent = "Analyzing the drive and reading the computer's own tests...";
  await sleep(400); // let the polling loop finish its last request
  let tests = [];
  if (isReady() && S.engine.isCAN) { try { tests = await S.engine.readMode06(); } catch (_) {} }
  const demo = S.mode === 'demo';
  const fuel = Fuel.summarize(R.samples, history.calibration, demo);
  if (fuel.seconds > 60) { history.trips.push(fuel); saveHistory(); }
  const text = DriveAnalyzer.report(R.samples, tests, fuel, history.price);
  const name = (demo ? 'demo drive analysis ' : 'drive analysis ') + stamp(new Date(R.start)) + '.txt';
  try { await files.save(demo ? 'demo' : 'drives', name, text + '\n\nraw data file: ' + R.csvName); } catch (_) {}
  S.lastDrive = { text, name, csvName: R.csvName, csvId: R.csvId, secs: DriveAnalyzer.sections(R.samples, tests), fuel };
  S.busy = '';
  paintDrive();
  sfx.ok();
  paint();
}
$('btnRec').onclick = startRecording;
$('btnStop').onclick = async () => {
  if (!(await ask({ title: 'STOP RECORDING?', text: 'The drive gets analyzed now. Short recordings (under 10 minutes) give weak results.', ok: 'STOP AND ANALYZE' }))) return;
  stopRecording();
};
$('btnNewRec').onclick = () => { S.lastDrive = null; paint(); };

const VERDICT_EN = ['OK', 'NOTE', 'SUSPECT', 'PROBLEM'];
function paintDrive() {
  const D = S.lastDrive;
  if (!D) return;
  const flagged = D.secs.filter((s) => s.verdict >= 2);
  $('dSummary').textContent = flagged.length ? 'לבדוק: ' + flagged.map((s) => s.title).join(', ') : 'לא נמצא בנסיעה הזו שום דבר חשוד.';
  let html = '';
  if (D.fuel && D.fuel.liters > 0) {
    html += `<div class="card sec"><div class="head"><h3>צריכת דלק</h3><span class="verdict v1">FUEL</span></div><ul>${Fuel.report(D.fuel, history.price).map((l) => `<li>${esc(l)}</li>`).join('')}</ul></div>`;
  }
  html += D.secs.map((s) => `<div class="card sec"><div class="head"><h3>${esc(s.title)}</h3><span class="verdict v${s.verdict}">${VERDICT_EN[s.verdict]}</span></div>
    <ul>${s.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></div>`).join('');
  $('dSecs').innerHTML = html;
}
$('btnShareDrive').onclick = async () => { if (S.lastDrive) await shareText(S.lastDrive.name, S.lastDrive.text); };
$('btnShareCsv').onclick = async () => {
  const D = S.lastDrive;
  if (!D || D.csvId == null) { toast('No data file'); return; }
  const f = await files.get(D.csvId);
  if (f) await shareText(D.csvName, f.text, 'text/csv');
};

// ------------------------------------------------------------------ fuel log
function loadHistory() {
  try { return new FuelHistory(JSON.parse(localStorage.getItem('obd-fuel') || '{}')); } catch (_) { return new FuelHistory(); }
}
function saveHistory() {
  try { localStorage.setItem('obd-fuel', JSON.stringify(history)); } catch (_) {}
  files.save('fuel', 'fuel summary.txt', history.report()).catch(() => {});
  paintFuel();
}
function paintFuel() {
  $('fPrice').placeholder = history.price.toFixed(2);
  $('fHist').textContent = history.report();
}
$('btnPrice').onclick = () => {
  const p = parseFloat($('fPrice').value.replace(',', '.'));
  if (!(p > 1 && p < 30)) { $('fMsg').textContent = 'מחיר לא תקין'; sfx.err(); return; }
  history.price = p; $('fPrice').value = '';
  saveHistory();
  $('fMsg').textContent = `המחיר עודכן ל־${p.toFixed(2)} ₪ לליטר`;
  sfx.ok();
};
$('btnFill').onclick = () => {
  const l = parseFloat($('fLiters').value.replace(',', '.'));
  if (!(l > 0.5 && l < 80)) { $('fMsg').textContent = 'כמות לא תקינה'; sfx.err(); return; }
  $('fMsg').textContent = history.addFillUp(l);
  $('fLiters').value = '';
  saveHistory();
  sfx.stamp();
};
$('btnShareFuel').onclick = () => shareText('fuel summary.txt', history.report());

// ------------------------------------------------------------------ reports
let repKind = '';
async function paintReports() {
  let list = [];
  try { list = await files.list(repKind || undefined); } catch (_) {}
  const label = { faults: 'fault report', drives: 'drive analysis', raw: 'raw data', fuel: 'fuel', log: 'log', demo: 'demo' };
  $('repList').innerHTML = list.length ? list.map((f) => {
    const d = new Date(f.date);
    const kb = f.size > 1024 ? (f.size / 1024).toFixed(0) + ' KB' : f.size + ' B';
    return `<div class="rep"><div><div class="nm">${esc(f.name)}</div><div class="meta">${label[f.kind] || f.kind} · ${pad2(d.getDate())}/${pad2(d.getMonth() + 1)} ${pad2(d.getHours())}:${pad2(d.getMinutes())} · ${kb}</div></div>
      <div class="acts"><button data-a="open" data-id="${f.id}">OPEN</button><button data-a="share" data-id="${f.id}">SHARE</button><button class="del" data-a="del" data-id="${f.id}">DELETE</button></div></div>`;
  }).join('') : '<p class="explain">Nothing saved yet.</p>';
}
$('repFilter').addEventListener('click', (e) => {
  const b = e.target.closest('[data-k]');
  if (!b) return;
  repKind = b.dataset.k;
  $('repFilter').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
  paintReports();
});
$('repList').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-a]');
  if (!b) return;
  const f = await files.get(+b.dataset.id);
  if (!f) return;
  if (b.dataset.a === 'open') {
    const csv = f.name.endsWith('.csv');
    let text = f.text;
    if (csv) { const lines = text.split('\n'); text = lines.slice(0, 120).join('\n') + (lines.length > 120 ? `\n... ${lines.length - 120} more lines, share the file to see all` : ''); }
    dosView({ title: f.name, text, rtl: !csv && f.kind !== 'log' });
    if (f.kind === 'log') document.querySelector('.modal .body').style.unicodeBidi = 'plaintext';
  } else if (b.dataset.a === 'share') {
    await shareText(f.name, f.text, f.name.endsWith('.csv') ? 'text/csv' : 'text/plain');
  } else if (b.dataset.a === 'del') {
    if (!(await ask({ title: 'DELETE?', text: f.name + ' is removed from this phone.', ok: 'DELETE', danger: true }))) return;
    await files.del(f.id);
    paintReports();
  }
});

// ------------------------------------------------------------------ tools
$('pinList').value = P.pins;
$('pinList').addEventListener('change', () => { P.pins = $('pinList').value; paint(); });
async function manual(cmd) {
  const c = cmd.trim().toUpperCase();
  if (!c) return;
  if (!S.engine || !(S.mode === 'demo' || bridge.deviceReady)) { toast('No adapter connected', 'bad'); return; }
  if (S.busy) { toast('Busy, try again in a moment'); return; }
  await S.engine.send(c, 10);
}
$('manForm').addEventListener('submit', (e) => { e.preventDefault(); const v = $('manIn').value; $('manIn').value = ''; manual(v); });
$('manQuick').addEventListener('click', (e) => { const b = e.target.closest('[data-c]'); if (b) manual(b.dataset.c); });
$('btnLogCopy').onclick = async () => { toast((await copyText(logLines.join('\n'))) ? 'Copied' : 'Copy failed'); };
$('btnLogSave').onclick = async () => { await flushLog(); await shareText(`tech log ${stamp()}.txt`, logLines.join('\n')); };
$('btnSelf').onclick = async () => {
  try {
    const p = bridge.collectEvents('SELF|', (l) => l === 'SELF|done', 6000);
    await bridge.command('SELFTEST');
    const lines = await p;
    lines.forEach((l) => tlog('bridge: ' + l, /FAIL/.test(l) ? 'e' : 'msg'));
    const bad = lines.some((l) => /FAIL/.test(l));
    toast(bad ? 'Something inside the bridge failed, see the log' : 'Bridge OK', bad ? 'bad' : 'ok');
  } catch (e) { toast(e.message, 'bad'); }
};

// ------------------------------------------------------------------ screen entry
function onEnter(id) {
  if (id === 'faults') paintFaults();
  if (id === 'fuel') paintFuel();
  if (id === 'reports') paintReports();
  if (id === 'tools') toolsOut.scrollTop = toolsOut.scrollHeight;
  if (id === 'drive') paintDrive();
  if (id === 'scan' && !S.busy) {
    $('scanAgainBox').classList.toggle('hidden', !isReady() || !!S.recording);
    if (!scanLogEl.childElementCount) { $('scanTitle').textContent = isReady() ? 'READY' : 'NOT CONNECTED'; $('scanSub').textContent = isReady() ? 'Tap SCAN to read the fault codes' : 'Connect to the car first (GARAGE)'; }
  }
  paint();
}

restoreReport();
nav = router('garage', { onRoute: onEnter });
tlog(`=== start ${VERSION} ===`, 'msg');
paint();
paintFaults();
window.__obd = { S, bridge, files, history: () => history, runScan, startRecording, stopRecording };
