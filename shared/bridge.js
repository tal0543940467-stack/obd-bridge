// bridge.js - connection layer for the ESP32 Bluetooth bridge over Web Bluetooth.
// Phone <-BLE-> ESP32 <-classic Bluetooth SPP-> serial device (ELM327, HC-05, ...).
// Data service: Nordic UART. Control service: text commands and events, one per line.

export const UUID = {
  NUS: '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
  NUS_RX: '6e400002-b5a3-f393-e0a9-e50e24dcca9e',
  NUS_TX: '6e400003-b5a3-f393-e0a9-e50e24dcca9e',
  CTRL: '7d1e0001-5f3a-4c2b-9b8e-2a6c4f1d0e01',
  CMD: '7d1e0002-5f3a-4c2b-9b8e-2a6c4f1d0e01',
  EVT: '7d1e0003-5f3a-4c2b-9b8e-2a6c4f1d0e01',
};

const CHUNK = 20; // safe write size before MTU is known
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseState(line) {
  // STATE|<state>|<saved mac or ->|<saved name or ->|demo=<0/1>
  const p = line.split('|');
  return {
    state: p[1] || 'IDLE',
    mac: p[2] && p[2] !== '-' ? p[2] : '',
    name: p[3] && p[3] !== '-' ? p[3] : '',
    demo: (p[4] || '') === 'demo=1',
  };
}

/** Turn the beacio extension's setup errors into steps the person can follow.
 *  A plain NotFoundError (chooser cancelled) is passed through so the apps can stay quiet about it. */
export function friendlyError(e) {
  const msg = String(e && e.message || e);
  let text = null;
  if (msg === 'User has not enabled Web Bluetooth for this origin.') {
    text = 'Bluetooth is not allowed on this site yet. In Safari tap the page menu next to the address, choose beacio, turn on Enable Web Bluetooth, then tap CONNECT again.';
  } else if (msg === 'Reload this page and try again.' || msg === 'Beacio activation timed out') {
    text = 'The Bluetooth extension needs a fresh start. Reload this page, then tap CONNECT again.';
  } else if (e && (e.name === 'SecurityError' || e.name === 'NotAllowedError')) {
    text = 'Bluetooth was blocked. Check that Bluetooth is on and that beacio is allowed for this site, then try again.';
  }
  if (!text) return e;
  const out = new Error(text);
  out.name = 'BridgeSetupError';
  return out;
}

export class Bridge extends EventTarget {
  constructor() {
    super();
    this.device = null;
    this.chRx = null;
    this.chCmd = null;
    this.enc = new TextEncoder();
    this.dec = new TextDecoder();
    this.waiters = [];
    this.dataBuf = '';
    this.dataWaiters = [];
    this.writeQueue = Promise.resolve();
    this.last = { state: 'IDLE', mac: '', name: '', demo: false };
    this.linked = false;
  }

  static supported() {
    return !!(typeof navigator !== 'undefined' && navigator.bluetooth && navigator.bluetooth.requestDevice);
  }

  get connected() {
    return this.linked && !!(this.device && this.device.gatt && this.device.gatt.connected && this.chCmd);
  }

  /** The serial device on the far side can take data (real link or firmware demo). */
  get deviceReady() {
    return this.connected && (this.last.state === 'CONNECTED' || this.last.demo);
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  async connect() {
    if (!Bridge.supported()) throw new Error('This browser has no Web Bluetooth. Open the page in Safari with the beacio extension turned on.');
    try {
      this.device = await navigator.bluetooth.requestDevice({
        filters: [{ services: [UUID.NUS] }, { namePrefix: 'OBD Bridge' }],
        optionalServices: [UUID.NUS, UUID.CTRL],
      });
    } catch (e) {
      throw friendlyError(e);
    }
    if (!this.device._bridgeHooked) {
      this.device.addEventListener('gattserverdisconnected', () => this.onGattDisconnected());
      this.device._bridgeHooked = true;
    }
    return this.attach();
  }

  /** Re-open GATT on the device picked before (no chooser). */
  async reconnect() {
    if (!this.device) return this.connect();
    return this.attach();
  }

  async attach() {
    try { return await this.attachInner(); } catch (e) { throw friendlyError(e); }
  }

  async attachInner() {
    this.emit('log', 'bridge picked: ' + (this.device.name || 'no name'));
    const server = await this.device.gatt.connect();
    const nus = await server.getPrimaryService(UUID.NUS);
    this.chRx = await nus.getCharacteristic(UUID.NUS_RX);
    const chTx = await nus.getCharacteristic(UUID.NUS_TX);
    await chTx.startNotifications();
    if (!chTx._bridgeHooked) {
      chTx.addEventListener('characteristicvaluechanged', (e) => this.onData(e.target.value));
      chTx._bridgeHooked = true;
    }
    const ctrl = await server.getPrimaryService(UUID.CTRL);
    this.chCmd = await ctrl.getCharacteristic(UUID.CMD);
    const chEvt = await ctrl.getCharacteristic(UUID.EVT);
    await chEvt.startNotifications();
    if (!chEvt._bridgeHooked) {
      chEvt.addEventListener('characteristicvaluechanged', (e) => this.onEvent(this.dec.decode(e.target.value)));
      chEvt._bridgeHooked = true;
    }
    this.linked = true;
    try {
      const v = await chEvt.readValue();
      const line = this.dec.decode(v);
      if (line.startsWith('STATE|')) this.onEvent(line);
    } catch (_) { /* read is optional */ }
    this.emit('connected');
    // Ask for a fresh state; the firmware also sends one by itself shortly after a phone connects.
    this.command('STATUS').catch(() => {});
    return this.device.name || 'OBD Bridge';
  }

  disconnect() {
    if (this.device && this.device.gatt.connected) this.device.gatt.disconnect();
    else this.onGattDisconnected();
  }

  onGattDisconnected() {
    const was = this.linked;
    this.linked = false;
    this.chRx = this.chCmd = null;
    this.waiters.forEach((w) => { clearTimeout(w.timer); w.reject(new Error('bridge link lost')); });
    this.waiters = [];
    this.dataWaiters.forEach((w) => { clearTimeout(w.timer); w.reject(new Error('bridge link lost')); });
    this.dataWaiters = [];
    this.writeQueue = Promise.resolve();
    if (was) this.emit('disconnected');
  }

  onEvent(line) {
    line = line.replace(/\0+$/, '').trim();
    if (!line) return;
    if (line.startsWith('STATE|')) {
      this.last = parseState(line);
      this.emit('state', this.last);
    }
    this.emit('event', line);
    for (const w of [...this.waiters]) {
      if (!w.match(line)) continue;
      if (w.collect) {
        w.lines.push(line);
        if (w.done(line)) { this.waiters.splice(this.waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(w.lines); }
      } else {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        clearTimeout(w.timer);
        w.resolve(line);
      }
    }
  }

  onData(dataView) {
    const bytes = new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength).slice();
    this.emit('raw', bytes);
    const text = this.dec.decode(bytes, { stream: true });
    this.dataBuf += text;
    if (this.dataBuf.length > 20000) this.dataBuf = this.dataBuf.slice(-10000);
    this.emit('data', text);
    for (const w of [...this.dataWaiters]) {
      const idx = this.dataBuf.indexOf(w.until);
      if (idx >= 0) {
        const chunk = this.dataBuf.slice(0, idx + w.until.length);
        this.dataBuf = this.dataBuf.slice(idx + w.until.length);
        this.dataWaiters.splice(this.dataWaiters.indexOf(w), 1);
        clearTimeout(w.timer);
        w.resolve(chunk);
      }
    }
  }

  // Serialize all writes: Web Bluetooth rejects overlapping GATT operations.
  write(which, bytes) {
    const job = this.writeQueue.then(async () => {
      const ch = which === 'cmd' ? this.chCmd : this.chRx;
      if (!ch || !this.linked) throw new Error('not connected to the bridge');
      for (let i = 0; i < bytes.length; i += CHUNK) {
        const part = bytes.slice(i, i + CHUNK);
        if (ch.properties && ch.properties.writeWithoutResponse && ch.writeValueWithoutResponse) await ch.writeValueWithoutResponse(part);
        else await ch.writeValue(part);
      }
    });
    this.writeQueue = job.catch(() => {});
    return job;
  }

  command(text) {
    this.emit('sent-cmd', text);
    return this.write('cmd', this.enc.encode(text + '\n'));
  }

  send(data) {
    const bytes = typeof data === 'string' ? this.enc.encode(data) : data;
    return this.write('data', bytes);
  }

  waitEvent(match, timeoutMs = 5000) {
    const fn = typeof match === 'string' ? (l) => l.startsWith(match) : match;
    return new Promise((resolve, reject) => {
      const w = { match: fn, resolve, reject };
      w.timer = setTimeout(() => {
        const k = this.waiters.indexOf(w);
        if (k >= 0) this.waiters.splice(k, 1);
        reject(new Error('the bridge did not answer in time'));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  /** Resolves with the state once pred(state) is true (checks the current state first). */
  waitState(pred, timeoutMs = 20000) {
    if (pred(this.last)) return Promise.resolve(this.last);
    return this.waitEvent((l) => l.startsWith('STATE|') && pred(parseState(l)), timeoutMs).then(parseState);
  }

  collectEvents(prefix, done, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const w = { collect: true, lines: [], match: (l) => l.startsWith(prefix), done, resolve, reject };
      w.timer = setTimeout(() => {
        const k = this.waiters.indexOf(w);
        if (k >= 0) this.waiters.splice(k, 1);
        reject(new Error('the bridge did not finish answering in time'));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  async request(cmd, match, timeoutMs = 5000) {
    const p = this.waitEvent(match, timeoutMs);
    p.catch(() => {});
    await this.command(cmd);
    return p;
  }

  /** Classic Bluetooth scan through the bridge. onDev({mac, rssi, name}) for each device. Resolves with the list. */
  async scan(onDev = () => {}) {
    const list = [];
    const onEv = (e) => {
      const l = e.detail;
      if (!l.startsWith('DEV|')) return;
      const [, mac, rssi, name] = l.split('|');
      const d = { mac, rssi: +rssi || -99, name: name && name !== '-' ? name : '' };
      list.push(d);
      onDev(d);
    };
    this.addEventListener('event', onEv);
    try {
      await this.request('SCAN', 'SCAN_DONE|', 30000);
      return list;
    } finally {
      this.removeEventListener('event', onEv);
    }
  }

  /** One connect attempt with one PIN: resolves { r: 'ok' | 'pin' (rejected) | 'fail', err }. */
  async connectOnce(mac, pin) {
    let auth = null, err = '';
    const onEv = (e) => {
      const l = e.detail;
      if (l === 'AUTH|OK') auth = true;
      if (l === 'AUTH|FAIL') auth = false;
      if (l.startsWith('ERR|')) err = l.slice(4);
    };
    this.addEventListener('event', onEv);
    try {
      // The bridge answers CONNECTING, then CONNECTED or FAILED. It is busy for up to ~10 s meanwhile.
      const end = this.waitEvent((l) => l.startsWith('STATE|CONNECTED') || l.startsWith('STATE|FAILED'), 40000);
      end.catch(() => {});
      await this.command(`CONNECT|${mac}|${pin}`);
      const line = await end;
      if (line.startsWith('STATE|CONNECTED')) return { r: 'ok' };
      return { r: auth === false || /PIN/i.test(err) ? 'pin' : 'fail', err };
    } catch (e) {
      return { r: 'fail', err: e.message };
    } finally {
      this.removeEventListener('event', onEv);
    }
  }

  /** Try the PINs in order until one works. log(text, kind) reports each step. */
  async connectDevice(mac, pins, log = () => {}) {
    const name = this.last.mac === mac && this.last.name ? this.last.name : mac;
    for (const pin of pins) {
      log(`connecting to ${name} with PIN ${pin}...`, 'y');
      const t0 = Date.now();
      const res = await this.connectOnce(mac, pin);
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      if (res.r === 'ok') { log(`connected in ${secs} s. Saved: the bridge reconnects by itself from now on.`, 'g'); return { ok: true, pin }; }
      if (res.r === 'pin') { log(`PIN ${pin} rejected (${secs} s)`, 'r'); continue; }
      log(`failed after ${secs} s: ${res.err || 'no answer'}`, 'r');
      log('Check that it is powered, close, and not connected to another phone.', '');
      return { ok: false, err: res.err };
    }
    return { ok: false, err: 'every PIN was rejected' };
  }

  /** Send a line to the serial device and wait until 'until' arrives (ELM327 ends with '>'). */
  async query(line, { until = '>', timeoutMs = 4000, eol = '\r' } = {}) {
    this.dataBuf = '';
    const p = new Promise((resolve, reject) => {
      const w = { until, resolve, reject };
      w.timer = setTimeout(() => {
        const k = this.dataWaiters.indexOf(w);
        if (k >= 0) this.dataWaiters.splice(k, 1);
        reject(new Error('the device did not answer in time'));
      }, timeoutMs);
      this.dataWaiters.push(w);
    });
    p.catch(() => {});
    await this.send(line + eol);
    return p;
  }
}

/** Clean an ELM327 answer the same way the Mac app does: no prompt, no blank lines. */
export function cleanElm(raw) {
  return raw.replace(/>/g, '').split(/[\r\n]/).map((l) => l.replace(/[\x00-\x1f\x7f]/g, '').trim()).filter(Boolean).join('\n');
}

/** ELM327 transport for OBDEngine over the bridge: exchange(cmd, timeoutSeconds) -> text or null. */
export class ElmLink {
  constructor(bridge, { onLog = () => {} } = {}) {
    this.bridge = bridge;
    this.onLog = onLog;
    this.dropMs = 1200;
  }

  async exchange(cmd, timeout) {
    if (!this.bridge.deviceReady) return null;
    try {
      const raw = await this.bridge.query(cmd, { until: '>', timeoutMs: Math.round(timeout * 1000), eol: '\r' });
      return cleanElm(raw);
    } catch (e) {
      // A late answer would be taken for the next command's answer. Let it arrive, then drop it.
      if (this.bridge.connected) {
        await sleep(this.dropMs);
        this.bridge.dataBuf = '';
      }
      return null;
    }
  }
}
