// bridge.js - shared connection layer for the OBD Bridge (ESP32) over Web Bluetooth.
// Used by the test console now, and later by the Bluetooth app and the OBD app.

export const UUID = {
  NUS: '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
  NUS_RX: '6e400002-b5a3-f393-e0a9-e50e24dcca9e',
  NUS_TX: '6e400003-b5a3-f393-e0a9-e50e24dcca9e',
  CTRL: '7d1e0001-5f3a-4c2b-9b8e-2a6c4f1d0e01',
  CMD: '7d1e0002-5f3a-4c2b-9b8e-2a6c4f1d0e01',
  EVT: '7d1e0003-5f3a-4c2b-9b8e-2a6c4f1d0e01',
};

const CHUNK = 20; // safe write size before MTU is known

export function parseState(line) {
  // STATE|<state>|<mac or ->|<name or ->|demo=<0/1>
  const p = line.split('|');
  return {
    state: p[1] || 'IDLE',
    mac: p[2] && p[2] !== '-' ? p[2] : '',
    name: p[3] && p[3] !== '-' ? p[3] : '',
    demo: (p[4] || '') === 'demo=1',
  };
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
  }

  static supported() {
    return !!(navigator.bluetooth && navigator.bluetooth.requestDevice);
  }

  get connected() {
    return !!(this.device && this.device.gatt && this.device.gatt.connected && this.chCmd);
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  async connect() {
    if (!Bridge.supported()) throw new Error('הדפדפן לא תומך בבלוטות\'');
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [UUID.NUS] }, { namePrefix: 'OBD Bridge' }],
      optionalServices: [UUID.NUS, UUID.CTRL],
    });
    this.device.addEventListener('gattserverdisconnected', () => this.onGattDisconnected());
    this.emit('log', 'נבחר: ' + (this.device.name || 'ללא שם'));

    const server = await this.device.gatt.connect();
    const nus = await server.getPrimaryService(UUID.NUS);
    this.chRx = await nus.getCharacteristic(UUID.NUS_RX);
    const chTx = await nus.getCharacteristic(UUID.NUS_TX);
    await chTx.startNotifications();
    chTx.addEventListener('characteristicvaluechanged', (e) => this.onData(e.target.value));

    const ctrl = await server.getPrimaryService(UUID.CTRL);
    this.chCmd = await ctrl.getCharacteristic(UUID.CMD);
    const chEvt = await ctrl.getCharacteristic(UUID.EVT);
    await chEvt.startNotifications();
    chEvt.addEventListener('characteristicvaluechanged', (e) => this.onEvent(this.dec.decode(e.target.value)));

    try {
      const v = await chEvt.readValue();
      const line = this.dec.decode(v);
      if (line.startsWith('STATE|')) this.onEvent(line);
    } catch (_) { /* read is optional */ }

    this.emit('connected');
    return this.device.name || 'OBD Bridge';
  }

  disconnect() {
    if (this.device && this.device.gatt.connected) this.device.gatt.disconnect();
  }

  onGattDisconnected() {
    this.chRx = this.chCmd = null;
    this.waiters.forEach((w) => w.reject(new Error('החיבור לבקר נותק')));
    this.waiters = [];
    this.dataWaiters.forEach((w) => w.reject(new Error('החיבור לבקר נותק')));
    this.dataWaiters = [];
    this.emit('disconnected');
  }

  onEvent(line) {
    line = line.replace(/\0+$/, '');
    if (line.startsWith('STATE|')) {
      this.last = parseState(line);
      this.emit('state', this.last);
    }
    this.emit('event', line);
    for (const w of [...this.waiters]) {
      if (w.match(line)) {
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
  }

  onData(dataView) {
    const text = this.dec.decode(dataView, { stream: true });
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
  write(ch, bytes) {
    const job = this.writeQueue.then(async () => {
      if (!ch) throw new Error('לא מחובר לבקר');
      for (let i = 0; i < bytes.length; i += CHUNK) {
        const part = bytes.slice(i, i + CHUNK);
        if (ch.properties && ch.properties.writeWithoutResponse && ch.writeValueWithoutResponse) {
          await ch.writeValueWithoutResponse(part);
        } else {
          await ch.writeValue(part);
        }
      }
    });
    this.writeQueue = job.catch(() => {});
    return job;
  }

  command(text) {
    this.emit('sent-cmd', text);
    return this.write(this.chCmd, this.enc.encode(text + '\n'));
  }

  send(data) {
    const bytes = typeof data === 'string' ? this.enc.encode(data) : data;
    return this.write(this.chRx, bytes);
  }

  // Wait for one event line that matches.
  waitEvent(match, timeoutMs = 5000) {
    const fn = typeof match === 'string' ? (l) => l.startsWith(match) : match;
    return new Promise((resolve, reject) => {
      const w = { match: fn, resolve, reject };
      w.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        reject(new Error('לא התקבלה תשובה מהבקר בזמן'));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  // Collect event lines with a prefix until one satisfies done().
  collectEvents(prefix, done, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const w = { collect: true, lines: [], match: (l) => l.startsWith(prefix), done, resolve, reject };
      w.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        reject(new Error('לא התקבלה תשובה מלאה מהבקר בזמן'));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  async request(cmd, match, timeoutMs = 5000) {
    const p = this.waitEvent(match, timeoutMs);
    await this.command(cmd);
    return p;
  }

  // Send a line to the serial device and wait until the 'until' text arrives (ELM327 uses '>').
  async query(line, { until = '>', timeoutMs = 4000, eol = '\r' } = {}) {
    this.dataBuf = '';
    const p = new Promise((resolve, reject) => {
      const w = { until, resolve, reject };
      w.timer = setTimeout(() => {
        this.dataWaiters.splice(this.dataWaiters.indexOf(w), 1);
        reject(new Error('המכשיר לא ענה בזמן'));
      }, timeoutMs);
      this.dataWaiters.push(w);
    });
    await this.send(line + eol);
    return p;
  }
}
