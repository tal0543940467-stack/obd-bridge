// sim.js - ELM327 + Mazda2 DE 2010 simulator, ported from the Mac app's Sim.swift.
// Modelled on the real log from Tal's car: ELM327 v2.1 clone, CAN 11/500, wideband front sensor (PID 34),
// narrowband rear sensor (PID 15).
import { sleep } from './core.js';

const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');
const hex3 = (n) => n.toString(16).toUpperCase().padStart(3, '0');

export function encodeDTC(code) {
  const letter = { P: 0, C: 1, B: 2, U: 3 }[code[0]] ?? 0;
  const d1 = parseInt(code[1], 16) || 0;
  const d2 = parseInt(code[2], 16) || 0;
  const lo = parseInt(code.slice(3, 5), 16) || 0;
  return [((letter << 6) | (d1 << 4) | d2) & 0xff, lo];
}

export class Mazda2Simulator {
  constructor() {
    // car state
    this.stored = ['P0715', 'P0420'];
    this.pending = ['P0171'];
    this.permanent = ['P0420'];
    this.freezeFrameCode = 'P0715';
    this.abs = [['C1148', 0x00, 0x08]];
    this.clusterKWP = [['U0121', 0x60]];
    this.vin = 'JMZDE14Y200123456';
    this.engineRunning = true;
    this.catalystWear = 0.8;
    this.slipping = false;
    this.thermostatOpen = false;
    this.vacuumLeak = false;
    this.modulesAnswer = true;
    this.multiPID = true;
    this.maxPIDsPerRequest = 3;
    this.dropMulti = 0;
    this.slowClear = true;
    this.catalystTestValue = 0x0340;
    // ELM state
    this.echo = true; this.spaces = true; this.header = '7DF'; this.filter = '7E8'; this.searched = false;
    this.forceNoSpaces = false;
    this.latency = 0;
    this.secondsPerCommand = 0.06;
    this.realTime = false;        // demo in the app: clock follows real time
    this.clock = 0;
    this.quietCommands = 0;
    this.tick = 0;
    this.t0 = Date.now();
    this.supportedPIDs = new Set([0x01, 0x03, 0x04, 0x05, 0x06, 0x07, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11,
      0x13, 0x15, 0x1c, 0x1f, 0x20, 0x21, 0x2c, 0x2e, 0x30, 0x31, 0x34, 0x3c, 0x40,
      0x41, 0x42, 0x43, 0x44, 0x45, 0x47, 0x49, 0x4a, 0x4c, 0x4d, 0x4e]);
  }

  async exchange(cmdIn, timeout) {
    if (this.latency > 0) await sleep(this.latency * 1000);
    this.tick += 1;
    this.clock = this.realTime ? (Date.now() - this.t0) / 1000 : this.clock + this.secondsPerCommand;
    const cmd = cmdIn.toUpperCase().replaceAll(' ', '');
    if (cmd.startsWith('01') && cmd.length > 2 + 2 * this.maxPIDsPerRequest && this.header === '7DF') return null;
    if (this.dropMulti > 0 && cmd.startsWith('01') && cmd.length > 4) { this.dropMulti -= 1; return null; }
    const lines = [];
    if (this.echo) lines.push(cmdIn);
    lines.push(...this.respond(cmd));
    return lines.join('\n');
  }

  fmt(bytes) {
    const sp = this.spaces && !this.forceNoSpaces;
    return bytes.map(hex2).join(sp ? ' ' : '');
  }

  frames(payload) {
    if (payload.length <= 7) return [this.fmt(payload)];
    const out = [hex3(payload.length)];
    let idx = 0, n = 0;
    while (idx < payload.length) {
      const take = n === 0 ? 6 : 7;
      out.push((n % 16).toString(16).toUpperCase() + ': ' + this.fmt(payload.slice(idx, idx + take)));
      idx += take; n += 1;
    }
    return out;
  }

  respond(cmd) {
    if (cmd.startsWith('AT')) return this.atCommand(cmd.slice(2));
    const req = cmd.length && cmd.length % 2 === 0 ? this.hexToBytes(cmd) : null;
    if (!req) return ['?'];
    const out = [];
    if (!this.searched) { this.searched = true; out.push('SEARCHING...'); }
    if (this.quietCommands > 0) { this.quietCommands -= 1; return [...out, 'NO DATA']; }
    switch (this.header) {
      case '7DF': case '7E0': {
        const p = this.obd(req);
        if (p) out.push(...this.frames(p)); else out.push('NO DATA');
        break;
      }
      case '760': {
        if (!this.modulesAnswer) return [...out, 'NO DATA'];
        if (req[0] === 0x19) {
          let p = [0x59, 0x02, 0xff];
          for (const [c, f, s] of this.abs) { const [a, b] = encodeDTC(c); p = p.concat([a, b, f, s]); }
          out.push(...this.frames(p));
        } else out.push('NO DATA');
        break;
      }
      case '720': {
        if (!this.modulesAnswer) return [...out, 'NO DATA'];
        if (req[0] === 0x19) out.push(this.fmt([0x7f, 0x19, 0x11]));
        else if (req[0] === 0x18) {
          let p = [0x58, this.clusterKWP.length];
          for (const [c, s] of this.clusterKWP) { const [a, b] = encodeDTC(c); p = p.concat([a, b, s]); }
          out.push(...this.frames(p));
        } else out.push('NO DATA');
        break;
      }
      default: out.push('NO DATA');
    }
    return out;
  }

  atCommand(c) {
    switch (c) {
      case 'Z': this.echo = true; this.spaces = true; this.header = '7DF'; this.filter = '7E8'; this.searched = false; return ['', 'ELM327 v2.1'];
      case 'E0': this.echo = false; return ['OK'];
      case 'E1': this.echo = true; return ['OK'];
      case 'S0': this.spaces = false; return ['OK'];
      case 'S1': this.spaces = true; return ['OK'];
      case 'H0': case 'H1': case 'L0': case 'L1': case 'AT1': case 'AT2': case 'SP0': case 'CRA': case 'D': return ['OK'];
      case 'I': return ['ELM327 v2.1'];
      case 'RV': return [this.engineRunning ? '14.1V' : '12.4V'];
      case 'DPN': return ['A6'];
      case 'DP': return ['AUTO,'];
      default:
        if (c.startsWith('SH')) { this.header = c.slice(2); return ['OK']; }
        if (c.startsWith('CF')) { this.filter = c.slice(2); return ['OK']; }
        if (c.startsWith('CM') || c.startsWith('CRA')) return ['OK'];
        return ['?'];
    }
  }

  hexToBytes(s) {
    const out = [];
    for (let i = 0; i < s.length; i += 2) {
      const t = s.slice(i, i + 2);
      if (!/^[0-9A-F]{2}$/.test(t)) return null;
      out.push(parseInt(t, 16));
    }
    return out;
  }

  bitmap(base) {
    let v = 0;
    for (let i = 1; i <= 32; i++) if (this.supportedPIDs.has((base + i) & 0xff)) v |= 1 << (32 - i);
    v >>>= 0;
    return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  }

  /** Speed profile: idle 60s, city, highway, city, idle. Repeats every 900 s. */
  state(t) {
    const p = t % 900;
    let speed;
    if (p < 60) speed = 0;
    else if (p < 240) speed = 25 + 20 * Math.sin((p - 60) / 20);
    else if (p < 300) speed = 45 + (p - 240);
    else if (p < 600) speed = 100 + 5 * Math.sin(p / 30);
    else if (p < 780) speed = 35 + 15 * Math.sin((p - 600) / 15);
    else speed = 0;
    speed = Math.max(0, speed);
    const ratios = [0, 105, 56, 37.3, 27.0];
    const gear = speed < 1 ? 0 : speed < 20 ? 1 : speed < 38 ? 2 : speed < 62 ? 3 : 4;
    let rpm = gear === 0 ? 730 + 15 * Math.sin(t * 2) : Math.max(900, speed * ratios[gear] * (gear >= 3 ? 1.0 : 1.08));
    if (this.slipping && gear === 3 && Math.trunc(t) % 40 === 0) rpm += 700;
    const throttle = gear === 0 ? 0 : Math.min(60, 8 + speed / 6 + (p >= 240 && p < 300 ? 25 : 0));
    const load = gear === 0 ? 22 : Math.min(90, 20 + throttle);
    const warm = this.thermostatOpen ? Math.min(72, 30 + t / 8) : Math.min(90, 30 + t / 6);
    const ect = this.thermostatOpen && speed > 60 ? warm - 8 : warm;
    const lambda = 1.0 + 0.025 * Math.sin(t * 2 * Math.PI * 0.9);
    const follow = lambda < 1 ? 0.8 : 0.1;
    const rear = (1 - this.catalystWear) * (0.65 + 0.015 * Math.sin(t / 7)) + this.catalystWear * follow;
    let stft = 1.5 * Math.sin(t * 1.3), ltft = 2.3;
    if (this.vacuumLeak && gear === 0) ltft = 14;
    const maf = gear === 0 ? 2.7 : (rpm * load) / 100 * 0.014;
    if (ect < 70) stft = 0;
    return { speed, rpm, throttle, load, ect, gear, lambda, rear, stft, ltft, maf };
  }

  pidValue(pid) {
    const s = this.state(this.clock);
    const w = (v) => { const i = Math.trunc(Math.max(0, Math.min(65535, v))); return [i >> 8, i & 0xff]; };
    const b = (v) => Math.max(0, Math.min(255, Math.round(v)));
    switch (pid) {
      case 0x00: case 0x20: case 0x40: return this.bitmap(pid);
      case 0x01: return [(this.stored.length ? 0x80 : 0) | this.stored.length, 0x07, 0x61, this.stored.length ? 0x00 : 0x61];
      case 0x03: return [s.ect < 70 ? 0x01 : 0x02, 0x00];
      case 0x04: return [b(s.load * 2.55)];
      case 0x05: return [b(s.ect + 40)];
      case 0x06: return [b(s.stft * 1.28 + 128)];
      case 0x07: return [b(s.ltft * 1.28 + 128)];
      case 0x0b: return [b(30 + s.load * 0.7)];
      case 0x0c: return w(s.rpm * 4);
      case 0x0d: return [b(s.speed)];
      case 0x0e: return [b((12 + 64) * 2)];
      case 0x0f: return [b(24 + 40)];
      case 0x10: return w(s.maf * 100);
      case 0x11: return [b(s.throttle * 2.55)];
      case 0x13: return [0x03];
      case 0x15: return [b(s.rear * 200), 0xff];
      case 0x1c: return [0x06];
      case 0x1f: return w(this.clock);
      case 0x21: return [0x00, 0x0d];
      case 0x2c: return [0x00];
      case 0x2e: return [0x20];
      case 0x30: return [0xff];
      case 0x31: return [0x44, 0x98];
      case 0x34: return w(s.lambda * 32768).concat(w((0.02 + 128) * 256));
      case 0x3c: return w((520 + 40) * 10);
      case 0x41: return [0x00, 0x07, 0x61, 0x61];
      case 0x42: return w(14.12 * 1000);
      case 0x43: return w(s.load * 2.55);
      case 0x44: return w(32768);
      case 0x45: case 0x47: case 0x49: case 0x4a: case 0x4c: return [b(s.throttle * 2.55)];
      case 0x4d: return [0x00, 0x5a];
      case 0x4e: return [0x0b, 0xb8];
      default: return null;
    }
  }

  codesPayload(mode, list) {
    let p = [mode, list.length];
    for (const c of list) p = p.concat(encodeDTC(c));
    return p;
  }

  mode06(mid) {
    const rec = (m, tid, sid, v, lo, hi) => [m, tid, sid, v >> 8, v & 0xff, lo >> 8, lo & 0xff, hi >> 8, hi & 0xff];
    switch (mid) {
      case 0x00: return [0x46, 0x00, 0xc0, 0x00, 0x00, 0x01];
      case 0x20: return [0x46, 0x20, 0x80, 0x00, 0x00, 0x01];
      case 0x40: return [0x46, 0x40, 0x00, 0x00, 0x00, 0x01];
      case 0x60: return [0x46, 0x60, 0x00, 0x00, 0x00, 0x01];
      case 0x80: return [0x46, 0x80, 0x00, 0x00, 0x00, 0x01];
      case 0xa0: return [0x46, 0xa0, 0xf0, 0x00, 0x00, 0x00];
      case 0x01: return [0x46, ...rec(0x01, 0x05, 0x10, 70, 0, 400), ...rec(0x01, 0x06, 0x10, 65, 0, 400)];
      case 0x02: return [0x46, ...rec(0x02, 0x07, 0x0a, 820, 0, 3500)];
      case 0x21: return [0x46, ...rec(0x21, 0x80, 0x01, this.catalystTestValue, 0, 0x0300)];
      case 0xa1: return [0x46, ...rec(0xa1, 0x0b, 0x24, 0, 0, 0xffff)];
      case 0xa2: case 0xa3: case 0xa4:
        return [0x46, ...rec(mid, 0x0b, 0x24, 0, 0, 0xffff), ...rec(mid, 0x0c, 0x24, mid === 0xa3 ? 40 : 2, 0, 0xffff)];
      default: return null;
    }
  }

  obd(req) {
    switch (req[0]) {
      case 0x01: {
        if (req.length < 2) return null;
        if (req.length > 2) {
          if (!this.multiPID) return null;
          let p = [0x41];
          for (const pid of req.slice(1)) {
            if (!this.supportedPIDs.has(pid)) continue;
            const v = this.pidValue(pid);
            if (v) p = p.concat([pid], v);
          }
          return p.length > 1 ? p : null;
        }
        if (![0x00, 0x20, 0x40].includes(req[1]) && !this.supportedPIDs.has(req[1])) return null;
        const v = this.pidValue(req[1]);
        return v ? [0x41, req[1], ...v] : null;
      }
      case 0x02: {
        if (req.length < 3 || !this.freezeFrameCode) return null;
        if (req[1] === 0x02) { const [a, b] = encodeDTC(this.freezeFrameCode); return [0x42, 0x02, req[2], a, b]; }
        const ff = { 0x03: [0x02, 0x00], 0x04: [0x9a], 0x05: [91 + 40], 0x06: [0x7e], 0x07: [0x86], 0x0b: [0x55],
          0x0c: [0x2e, 0xe0], 0x0d: [62], 0x0e: [0x90], 0x0f: [34 + 40], 0x10: [0x05, 0x14], 0x11: [0x4c] };
        const v = ff[req[1]];
        return v ? [0x42, req[1], req[2], ...v] : null;
      }
      case 0x03: return this.codesPayload(0x43, this.stored);
      case 0x07: return this.codesPayload(0x47, this.pending);
      case 0x0a: return this.permanent.length ? this.codesPayload(0x4a, this.permanent) : null;
      case 0x04:
        this.stored = []; this.pending = []; this.freezeFrameCode = null;
        if (this.slowClear) { this.quietCommands = 5; return [0x7f, 0x04, 0x78]; }
        return [0x44];
      case 0x06: return req.length >= 2 ? this.mode06(req[1]) : null;
      case 0x09:
        if (req.length < 2 || req[1] !== 0x02) return null;
        return [0x49, 0x02, 0x01, ...[...this.vin].map((c) => c.charCodeAt(0))];
      case 0x19: {
        if (!this.modulesAnswer) return null;
        let p = [0x59, 0x02, 0xff];
        for (const c of this.stored) {
          const [a, b] = encodeDTC(c);
          p = p.concat([a, b, 0x00, c === this.freezeFrameCode ? 0xaf : 0x28]);
        }
        return p;
      }
      default: return null;
    }
  }
}
