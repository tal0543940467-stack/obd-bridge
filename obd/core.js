// core.js - OBD engine, ported from the Mac app's Core.swift (+ Mode06 from Analysis.swift).
// Pure logic: works in the browser and in Node (for tests). Bytes are plain numbers 0..255.

const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// =====================================================================
// Parsing helpers
// =====================================================================
export const OBDParse = {
  isFramePrefix(p) {
    const t = p.trim();
    return t.length > 0 && t.length <= 2 && /^[0-9A-Fa-f]+$/.test(t);
  },

  /** Bytes of one response line. Skips frame prefixes, odd-length ISO-TP length line and non-hex words. */
  lineBytes(lineIn) {
    let line = lineIn;
    const c = line.indexOf(':');
    if (c >= 0 && OBDParse.isFramePrefix(line.slice(0, c))) line = line.slice(c + 1);
    const out = [];
    for (const tok of line.split(' ')) {
      if (!tok || tok.length % 2 !== 0 || !/^[0-9A-Fa-f]+$/.test(tok)) continue;
      for (let i = 0; i < tok.length; i += 2) out.push(parseInt(tok.slice(i, i + 2), 16));
    }
    return out;
  },

  hexBytes(s) {
    return s.split('\n').filter((l) => l.length).flatMap((l) => OBDParse.lineBytes(l));
  },

  indexOf(a, b, arr) {
    if (arr.length < 2) return null;
    for (let i = 0; i < arr.length - 1; i++) if (arr[i] === a && arr[i + 1] === b) return i;
    return null;
  },

  isMultiFrame(s) {
    return s.split('\n').some((l) => {
      const c = l.indexOf(':');
      return c >= 0 && OBDParse.isFramePrefix(l.slice(0, c));
    });
  },

  noData(s) {
    if (s == null) return true;
    const u = s.toUpperCase();
    return u.includes('NO DATA') || u.includes('UNABLE TO CONNECT') || u.includes('CAN ERROR') ||
      u.includes('BUS ERROR') || u.includes('STOPPED') || u.trim() === '?';
  },

  decodeDTC(a, b) {
    const letters = ['P', 'C', 'B', 'U'];
    return letters[a >> 6] + String((a >> 4) & 0x3) + (a & 0x0f).toString(16).toUpperCase() + hex2(b);
  },

  /** Generic OBD mode 03 / 07 / 0A response -> list of codes. */
  parseOBDCodes(s, mode, isCAN) {
    if (OBDParse.noData(s)) return [];
    const codes = [];
    const take = (a) => {
      let k = 0;
      while (k + 1 < a.length) {
        const x = a[k], y = a[k + 1];
        k += 2;
        if (x === 0 && y === 0) continue;
        codes.push(OBDParse.decodeDTC(x, y));
      }
    };
    if (OBDParse.isMultiFrame(s)) {
      const all = OBDParse.hexBytes(s);
      const i = all.indexOf(mode);
      if (i >= 0 && i + 1 < all.length) {
        const count = all[i + 1];
        take(all.slice(i + 2, i + 2 + count * 2));
      }
    } else {
      for (const l of s.split('\n')) {
        if (!l.length) continue;
        const lb = OBDParse.lineBytes(l);
        const i = lb.indexOf(mode);
        if (i < 0) continue;
        if (isCAN) {
          if (i + 1 >= lb.length) continue;
          const count = lb[i + 1];
          take(lb.slice(i + 2, i + 2 + count * 2));
        } else {
          take(lb.slice(i + 1));
        }
      }
    }
    return [...new Set(codes)];
  },

  /** UDS 19 02 -> 59 02 mask [DTC(3) status]... */
  parseUDS(s) {
    const b = OBDParse.hexBytes(s);
    const i = OBDParse.indexOf(0x59, 0x02, b);
    if (i == null) return null;
    const out = [];
    let k = i + 3;
    while (k + 3 < b.length) {
      out.push({ code: OBDParse.decodeDTC(b[k], b[k + 1]), failureType: b[k + 2], status: b[k + 3] });
      k += 4;
    }
    return out.filter((d) => !(d.code === 'P0000' && d.failureType === 0));
  },

  /** KWP2000 18 -> 58 N [DTC(2) status]... */
  parseKWP(s) {
    const b = OBDParse.hexBytes(s);
    const i = b.indexOf(0x58);
    if (i < 0 || i + 1 >= b.length) return null;
    const n = b[i + 1];
    const out = [];
    let k = i + 2;
    while (k + 2 < b.length && out.length < n) {
      out.push({ code: OBDParse.decodeDTC(b[k], b[k + 1]), failureType: null, status: b[k + 2] });
      k += 3;
    }
    return out;
  },

  /** Negative response code for a service, if present (7F sid nrc). */
  negative(s, service) {
    const b = OBDParse.hexBytes(s);
    const i = OBDParse.indexOf(0x7f, service, b);
    if (i == null || i + 2 >= b.length) return null;
    const nrc = b[i + 2];
    if (nrc === 0x78 && b.includes(service | 0x40)) return null;
    return nrc;
  },

  /** Reply to "01 0C 0D 34..." -> Map pid -> data bytes. */
  parseMultiPID(s, defs) {
    const b = OBDParse.hexBytes(s);
    const start = b.indexOf(0x41);
    const out = new Map();
    if (start < 0) return out;
    let k = start + 1;
    while (k < b.length) {
      const pid = b[k];
      const def = defs.get(pid);
      if (!def || !(k + 1 + def.bytes <= b.length)) break;
      out.set(pid, b.slice(k + 1, k + 1 + def.bytes));
      k += 1 + def.bytes;
      if (k < b.length && b[k] === 0x41) k += 1;
    }
    return out;
  },

  /** Data bytes of a mode 01 / 02 reply for one PID. */
  pidData(s, mode, pid, count) {
    const b = OBDParse.hexBytes(s);
    const i = OBDParse.indexOf(mode | 0x40, pid, b);
    if (i == null) return null;
    const start = i + 2 + (mode === 0x02 ? 1 : 0);
    if (start + count > b.length) return null;
    return b.slice(start, start + count);
  },
};

// =====================================================================
// PID definitions
// =====================================================================
const w = (d) => (d[0] << 8) + d[1];
const pct = (a) => (a * 100) / 255;
const trim = (a) => ((a - 128) * 100) / 128;

function fmtNum(v, decimals, signed) {
  const s = v.toFixed(decimals);
  const neg0 = /^-0(\.0*)?$/.test(s);
  if (signed) return (v >= 0 || neg0 ? '+' : '') + (neg0 ? s.slice(1) : s);
  return neg0 ? s.slice(1) : s;
}

function P(pid, title, bytes, opts, value, text) {
  const def = { pid, title, bytes, unit: '', decimals: 0, signed: false, ...opts, value, text };
  def.format = (d) => (def.text ? def.text(d) : fmtNum(def.value(d), def.decimals, def.signed) + def.unit);
  return def;
}

export const fuelStatus = {
  1: 'לולאה פתוחה, מנוע עדיין קר',
  2: 'לולאה סגורה, עובד לפי חיישן החמצן (מצב תקין)',
  4: 'לולאה פתוחה בגלל עומס או האטה',
  8: 'לולאה פתוחה בגלל תקלה במערכת',
  16: 'לולאה סגורה אבל עם תקלה בחיישן חמצן',
};

const pidList = [
  P(0x03, 'מצב מערכת הדלק', 2, {}, (d) => d[0], (d) => fuelStatus[d[0]] ?? 'קוד ' + hex2(d[0])),
  P(0x04, 'עומס מנוע', 1, { unit: '%' }, (d) => pct(d[0])),
  P(0x05, 'טמפרטורת מנוע', 1, { unit: '°C' }, (d) => d[0] - 40),
  P(0x06, 'תיקון דלק קצר טווח', 1, { unit: '%', decimals: 1, signed: true }, (d) => trim(d[0])),
  P(0x07, 'תיקון דלק ארוך טווח', 1, { unit: '%', decimals: 1, signed: true }, (d) => trim(d[0])),
  P(0x0b, 'לחץ בסעפת יניקה', 1, { unit: ' kPa' }, (d) => d[0]),
  P(0x0c, 'סיבובי מנוע', 2, { unit: ' rpm' }, (d) => Math.floor(w(d) / 4)),
  P(0x0d, 'מהירות', 1, { unit: ' קמ"ש' }, (d) => d[0]),
  P(0x0e, 'תזמון הצתה', 1, { unit: '°', decimals: 1 }, (d) => d[0] / 2 - 64),
  P(0x0f, 'טמפרטורת אוויר יניקה', 1, { unit: '°C' }, (d) => d[0] - 40),
  P(0x10, 'זרימת אוויר', 2, { unit: ' g/s', decimals: 2 }, (d) => w(d) / 100),
  P(0x11, 'מצערת', 1, { unit: '%' }, (d) => pct(d[0])),
  P(0x14, 'חיישן חמצן קדמי', 2, { unit: ' V', decimals: 3 }, (d) => d[0] / 200),
  P(0x15, 'חיישן חמצן אחורי', 2, { unit: ' V', decimals: 3 }, (d) => d[0] / 200),
  P(0x1f, 'זמן מאז התנעה', 2, { unit: ' שניות' }, (d) => w(d)),
  P(0x21, 'מרחק עם נורית תקלה דולקת', 2, { unit: ' ק"מ' }, (d) => w(d)),
  P(0x24, 'חיישן אוויר דלק קדמי', 4, { unit: ' λ', decimals: 3 }, (d) => (w(d) * 2) / 65536),
  P(0x2c, 'פתיחת שסתום החזרת גזים', 1, { unit: '%' }, (d) => pct(d[0])),
  P(0x2e, 'פתיחת שסתום טיהור אדי דלק', 1, { unit: '%' }, (d) => pct(d[0])),
  P(0x2f, 'מפלס דלק', 1, { unit: '%' }, (d) => pct(d[0])),
  P(0x30, 'חימומי מנוע מאז מחיקת קודים', 1, {}, (d) => d[0]),
  P(0x31, 'מרחק מאז מחיקת קודים', 2, { unit: ' ק"מ' }, (d) => w(d)),
  P(0x33, 'לחץ ברומטרי', 1, { unit: ' kPa' }, (d) => d[0]),
  P(0x34, 'חיישן אוויר דלק קדמי', 4, { unit: ' λ', decimals: 3 }, (d) => (w(d) * 2) / 65536),
  P(0x3c, 'טמפרטורת ממיר קטליטי', 2, { unit: '°C' }, (d) => w(d) / 10 - 40),
  P(0x42, 'מתח מחשב מנוע', 2, { unit: ' V', decimals: 2 }, (d) => w(d) / 1000),
  P(0x43, 'עומס מוחלט', 2, { unit: '%' }, (d) => (w(d) * 100) / 255),
  P(0x44, 'יחס תערובת מבוקש', 2, { unit: ' λ', decimals: 3 }, (d) => (w(d) * 2) / 65536),
  P(0x45, 'מצערת יחסית', 1, { unit: '%' }, (d) => pct(d[0])),
  P(0x46, 'טמפרטורה חיצונית', 1, { unit: '°C' }, (d) => d[0] - 40),
  P(0x49, 'דוושת גז', 1, { unit: '%' }, (d) => pct(d[0])),
  P(0x4c, 'פתיחת מצערת מבוקשת', 1, { unit: '%' }, (d) => pct(d[0])),
  P(0x4d, 'זמן עם נורית תקלה דולקת', 2, { unit: ' דקות' }, (d) => w(d)),
  P(0x4e, 'זמן מאז מחיקת קודים', 2, { unit: ' דקות' }, (d) => w(d)),
];

export const PIDs = {
  all: new Map(pidList.map((d) => [d.pid, d])),
  fast: [0x0c, 0x0d, 0x10, 0x34, 0x24, 0x15, 0x14, 0x11, 0x04, 0x44],
  slow: [0x05, 0x06, 0x07, 0x0f, 0x0b, 0x0e, 0x42, 0x3c, 0x43, 0x2e, 0x49],
  live: [0x0c, 0x0d, 0x05, 0x0f, 0x04, 0x11, 0x06, 0x07, 0x0b, 0x10, 0x0e, 0x42, 0x34, 0x15, 0x3c],
  freezeFrame: [0x03, 0x04, 0x05, 0x06, 0x07, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11],
  counters: [0x21, 0x4d, 0x31, 0x4e, 0x30],
  protocols: {
    1: 'SAE J1850 PWM', 2: 'SAE J1850 VPW', 3: 'ISO 9141-2', 4: 'ISO 14230-4 KWP (5 baud)',
    5: 'ISO 14230-4 KWP (fast)', 6: 'ISO 15765-4 CAN (11 bit, 500 kbaud)', 7: 'ISO 15765-4 CAN (29 bit, 500 kbaud)',
    8: 'ISO 15765-4 CAN (11 bit, 250 kbaud)', 9: 'ISO 15765-4 CAN (29 bit, 250 kbaud)',
  },
};

// =====================================================================
// Mode 06 (on-board monitor test results)
// =====================================================================
export class Mode06Result {
  constructor(mid, tid, scaling, raw, rawMin, rawMax) {
    Object.assign(this, { mid, tid, scaling, raw, rawMin, rawMax });
  }
  get value() { return Mode06.scale(this.raw, this.scaling)[0]; }
  get min() { return Mode06.scale(this.rawMin, this.scaling)[0]; }
  get max() { return Mode06.scale(this.rawMax, this.scaling)[0]; }
  get unit() { return Mode06.scale(0, this.scaling)[1]; }
  get passed() { return this.raw >= this.rawMin && this.raw <= this.rawMax; }
  get notRun() { return this.raw === 0 && this.rawMin === 0 && this.rawMax === 0; }
  get name() { return Mode06.midName(this.mid); }
  get testName() { return Mode06.tidName(this.mid, this.tid); }
  get margin() {
    const span = this.rawMax - this.rawMin;
    if (!(span > 0)) return null;
    const toMax = this.rawMax - this.raw, toMin = this.raw - this.rawMin;
    const lowerOpen = this.rawMin === 0;
    const upperOpen = this.rawMax === 0xffff || (this.scaling >= 0x80 && this.rawMax === 0x7fff);
    if (lowerOpen && !upperOpen) return this.rawMax === 0 ? null : toMax / this.rawMax;
    if (upperOpen && !lowerOpen) return this.rawMin === 0 ? null : toMin / this.rawMin;
    return Math.min(toMax, toMin) / (span / 2);
  }
  toJSON() { return { mid: this.mid, tid: this.tid, scaling: this.scaling, raw: this.raw, rawMin: this.rawMin, rawMax: this.rawMax }; }
  static from(o) { return new Mode06Result(o.mid, o.tid, o.scaling, o.raw, o.rawMin, o.rawMax); }
}

function swiftNum(v, fmt) {
  // %.Nf with Swift's rounding (half away from zero is close enough here)
  return v.toFixed(fmt);
}

export const Mode06 = {
  parse(s, mid) {
    const b = OBDParse.hexBytes(s);
    const start = OBDParse.indexOf(0x46, mid, b);
    if (start == null) return [];
    const out = [];
    let k = start + 1;
    while (k + 9 <= b.length) {
      if (b[k] !== mid) break;
      const tid = b[k + 1], sid = b[k + 2];
      const wv = (i) => (b[k + i] << 8) | b[k + i + 1];
      const sw = (i) => { const v = wv(i); return v >= 0x8000 ? v - 0x10000 : v; };
      const signed = sid >= 0x80;
      out.push(new Mode06Result(mid, tid, sid, signed ? sw(3) : wv(3), signed ? sw(5) : wv(5), signed ? sw(7) : wv(7)));
      k += 9;
    }
    return out;
  },

  scale(raw, sid) {
    const r = raw;
    switch (sid & 0x7f) {
      case 0x01: return [r, ''];
      case 0x02: return [r * 0.1, ''];
      case 0x03: return [r * 0.01, ''];
      case 0x04: return [r * 0.001, ''];
      case 0x05: return [r * 0.0000305, ''];
      case 0x06: return [r * 0.000305, ''];
      case 0x07: return [r * 0.25, ' rpm'];
      case 0x08: return [r * 0.01, ' קמ"ש'];
      case 0x09: return [r, ' קמ"ש'];
      case 0x0a: return [r * 0.122, ' mV'];
      case 0x0b: return [r * 0.001, ' V'];
      case 0x0c: return [r * 0.01, ' V'];
      case 0x0d: return [r * 0.00390625, ' mA'];
      case 0x0e: return [r * 0.001, ' A'];
      case 0x0f: return [r * 0.01, ' A'];
      case 0x10: return [r, ' ms'];
      case 0x11: return [r * 0.1, ' s'];
      case 0x12: return [r, ' s'];
      case 0x13: return [r * 0.001, ' Ω'];
      case 0x14: return [r, ' Ω'];
      case 0x15: return [r, ' kΩ'];
      case 0x16: return [r * 0.1 - 40, '°C'];
      case 0x17: return [r * 0.01, ' kPa'];
      case 0x18: return [r * 0.0117, ' kPa'];
      case 0x19: return [r * 0.079, ' kPa'];
      case 0x1a: return [r, ' kPa'];
      case 0x1b: return [r * 10, ' kPa'];
      case 0x1c: return [r * 0.01, '°'];
      case 0x1d: return [r * 0.5, '°'];
      case 0x1e: return [r * 0.0000305, ' λ'];
      case 0x1f: return [r * 0.05, ''];
      case 0x20: return [r * 0.0039062, ''];
      case 0x21: return [r, ' mHz'];
      case 0x22: return [r, ' Hz'];
      case 0x23: return [r, ' kHz'];
      case 0x24: return [r, ''];
      case 0x25: return [r, ' ק"מ'];
      case 0x26: return [r * 0.1, ' mV/ms'];
      case 0x27: return [r * 0.01, ' g/s'];
      case 0x28: return [r, ' g/s'];
      case 0x2b: return [r, ''];
      case 0x2f: return [r * 0.01, '%'];
      case 0x30: return [r * 0.001526, '%'];
      case 0x34: return [r, ' דקות'];
      default: return [r, ''];
    }
  },

  midName(mid) {
    const o2 = ['', 'קדמי, בנק 1', 'אחורי, בנק 1', 'שלישי, בנק 1', 'רביעי, בנק 1',
      'קדמי, בנק 2', 'אחורי, בנק 2', 'שלישי, בנק 2', 'רביעי, בנק 2'];
    if (mid >= 0x01 && mid <= 0x08) return 'חיישן חמצן ' + o2[mid];
    switch (mid) {
      case 0x21: return 'ממיר קטליטי, בנק 1';
      case 0x22: return 'ממיר קטליטי, בנק 2';
      case 0x31: return 'מערכת החזרת גזי פליטה';
      case 0x35: return 'תזמון משתנה, בנק 1';
      case 0x36: return 'תזמון משתנה, בנק 2';
      case 0x39: return 'מערכת אדי דלק, דליפה גדולה';
      case 0x3a: return 'מערכת אדי דלק, דליפה בינונית';
      case 0x3b: return 'מערכת אדי דלק, דליפה קטנה';
      case 0x3c: return 'מערכת אדי דלק, דליפה קטנה מאוד';
      case 0x3d: return 'זרימת טיהור אדי דלק';
      case 0x61: return 'ממיר קטליטי מחומם, בנק 1';
      case 0x71: return 'אוויר משני';
      case 0x81: return 'מערכת הדלק, בנק 1';
      case 0x82: return 'מערכת הדלק, בנק 2';
      case 0xa1: return 'החטאות הצתה, כללי';
    }
    if (mid >= 0x41 && mid <= 0x48) return 'חימום חיישן חמצן ' + o2[mid - 0x40];
    if (mid >= 0xa2 && mid <= 0xad) return 'החטאות הצתה, צילינדר ' + (mid - 0xa1);
    return 'בדיקה ' + hex2(mid);
  },

  tidName(mid, tid) {
    if (mid >= 0xa1 && mid <= 0xad) {
      if (tid === 0x0b) return 'ממוצע עשר נסיעות אחרונות';
      if (tid === 0x0c) return 'בנסיעה האחרונה או הנוכחית';
    }
    if (mid >= 0x01 && mid <= 0x08) {
      const n = { 1: 'סף מתח עשיר לדלל', 2: 'סף מתח דלל לעשיר', 3: 'מתח נמוך למעבר', 4: 'מתח גבוה למעבר',
        5: 'זמן מעבר עשיר לדלל', 6: 'זמן מעבר דלל לעשיר', 7: 'מתח מינימלי', 8: 'מתח מקסימלי', 9: 'זמן בין מעברים' }[tid];
      if (n) return n;
    }
    return tid >= 0x80 ? 'בדיקת יצרן ' + hex2(tid) : 'בדיקה ' + hex2(tid);
  },

  number(v, unit) {
    const a = Math.abs(v);
    if (v === Math.round(v) && a < 100000) return v.toFixed(0) + unit;
    const d = a >= 100 ? 0 : a >= 10 ? 1 : a >= 1 ? 2 : 3;
    return swiftNum(v, d) + unit;
  },

  catalystComment(t) {
    if (t.notRun) {
      return ['המחשב עוד לא בדק את הממיר מאז שמחקו את הקודים. הבדיקה רצה מעצמה כשהמנוע חם ונוסעים כמה דקות במהירות יציבה. אחרי שהיא תרוץ, נדע אם הממיר עובר או נכשל.'];
    }
    if (!t.passed) {
      return [`הממיר נכשל בבדיקה של המחשב עצמו: ${Mode06.number(t.value, t.unit)} כשהגבול ${Mode06.number(t.max, t.unit)}. זה מה שהדליק את הנורית.`];
    }
    const m = t.margin;
    if (m != null && m < 0.15) return ['הממיר עבר את הבדיקה האחרונה, אבל קרוב מאוד לגבול. סביר שהנורית תחזור.'];
    return ['הממיר עבר את הבדיקה האחרונה של המחשב.'];
  },

  report(tests) {
    if (!tests.length) return [];
    const o = [];
    const ran = tests.filter((t) => !t.notRun);
    const failed = ran.filter((t) => !t.passed);
    const waiting = tests.length - ran.length;
    if (!ran.length) {
      o.push('המחשב עוד לא הריץ אף בדיקה מאז שמחקו את הקודים. הן ירוצו מעצמן אחרי כמה נסיעות רגילות.');
    } else {
      o.push(!failed.length ? `כל ${ran.length} הבדיקות שרצו עברו.` : `${failed.length} מתוך ${ran.length} בדיקות נכשלו.`);
      if (waiting > 0) o.push(`${waiting} בדיקות עוד לא רצו מאז שמחקו את הקודים.`);
    }
    const groups = new Map();
    for (const t of tests) { if (!groups.has(t.mid)) groups.set(t.mid, []); groups.get(t.mid).push(t); }
    for (const mid of [...groups.keys()].sort((a, b) => a - b)) {
      o.push(`   ${Mode06.midName(mid)}:`);
      for (const t of groups.get(mid)) {
        if (t.notRun) { o.push(`     … ${t.testName}: עוד לא בוצעה`); continue; }
        const saturated = t.scaling < 0x80 && t.raw === 0xffff;
        let line = `     ${t.passed ? '✓' : '✗'} ${t.testName}: ` +
          (saturated ? 'בתקרת הסקאלה (המחשב רשם ערך מרבי, לא מספר מדויק)' : Mode06.number(t.value, t.unit));
        const openTop = t.rawMax === 0xffff || (t.scaling >= 0x80 && t.rawMax === 0x7fff);
        const openBottom = t.rawMin === 0 || (t.scaling >= 0x80 && t.rawMin === -0x8000);
        if (!openTop && !openBottom) line += `  (מותר ${Mode06.number(t.min, t.unit)} עד ${Mode06.number(t.max, t.unit)})`;
        else if (!openTop) line += `  (גבול עליון ${Mode06.number(t.max, t.unit)})`;
        else if (!openBottom) line += `  (גבול תחתון ${Mode06.number(t.min, t.unit)})`;
        const m = t.margin;
        if (m != null && t.passed && m < 0.15 && ((mid >= 0x21 && mid <= 0x22) || (mid >= 0x01 && mid <= 0x08))) line += '  קרוב לגבול';
        o.push(line);
      }
    }
    const mis = tests.filter((t) => t.mid >= 0xa2 && t.mid <= 0xad && t.tid === 0x0c && !t.notRun);
    if (mis.length) {
      const parts = [...mis].sort((a, b) => a.mid - b.mid).map((t) => `צילינדר ${t.mid - 0xa1}: ${Math.trunc(t.value)}`);
      o.push('   החטאות בנסיעה האחרונה: ' + parts.join(', '));
      const worst = mis.reduce((a, b) => (b.value > a.value ? b : a));
      const others = mis.filter((t) => t.mid !== worst.mid).map((t) => t.value);
      const avgOthers = others.length ? others.reduce((a, b) => a + b, 0) / others.length : 0;
      if (worst.value >= 20 && worst.value >= 3 * Math.max(avgOthers, 1)) {
        o.push(`   צילינדר ${worst.mid - 0xa1} בולט עם הכי הרבה החטאות. כדאי לבדוק את המצת והסליל שלו.`);
      }
    }
    return o;
  },
};

// =====================================================================
// Results
// =====================================================================
export const DTCKind = { stored: 'שמורה', pending: 'ממתינה', permanent: 'קבועה' };

export function newScanReport() {
  return {
    date: new Date(), vin: null, protocolName: '', milOn: null, reportedCount: null, readiness: [], counters: [],
    stored: [], pending: [], permanent: [], freezeFrameDTC: null, freezeFrame: [], modules: [], tests: [], warnings: [],
  };
}

/** All codes merged, with every place they were seen. */
export function allEntries(r) {
  const order = [];
  const kinds = new Map(), mods = new Map(), ftb = new Map(), st = new Map();
  const uds = new Set();
  const add = (c, k, m) => {
    if (!kinds.has(c)) { order.push(c); kinds.set(c, []); }
    if (k && !kinds.get(c).includes(k)) kinds.get(c).push(k);
    if (!mods.has(c)) mods.set(c, m);
  };
  const pcm = 'מחשב מנוע ותיבת הילוכים';
  for (const c of r.stored) add(c, DTCKind.stored, pcm);
  for (const c of r.pending) add(c, DTCKind.pending, pcm);
  for (const c of r.permanent) add(c, DTCKind.permanent, pcm);
  for (const m of r.modules) {
    for (const d of m.dtcs) {
      add(d.code, null, m.name);
      if (m.method === 'UDS') {
        uds.add(d.code);
        if (d.failureType != null) ftb.set(d.code, d.failureType);
        st.set(d.code, d.status);
      }
      if (mods.get(d.code) !== m.name && kinds.get(d.code).length === 0) mods.set(d.code, m.name);
    }
  }
  return order.map((c) => ({
    code: c, failureType: ftb.has(c) ? ftb.get(c) : null, status: st.has(c) ? st.get(c) : null,
    module: mods.get(c) ?? '', kinds: kinds.get(c) ?? [], viaUDS: uds.has(c),
  }));
}

// =====================================================================
// Engine (talks to the car through any transport with exchange(cmd, timeoutSec))
// =====================================================================
export class ScanError extends Error {}

export class OBDEngine {
  static mazdaModules = [
    { name: 'מחשב מנוע ותיבת הילוכים', request: '7E0', response: '7E8' },
    { name: 'מערכת בלמים ובקרת יציבות', request: '760', response: '768' },
    { name: 'כריות אוויר', request: '737', response: '73F' },
    { name: 'לוח שעונים', request: '720', response: '728' },
  ];

  constructor(transport) {
    this.transport = transport;
    this.log = () => {};
    this.isCAN = false;
    this.protocolName = '';
    this.supported = new Set();
    this.multiPIDWorks = null;
    this.consecutiveNoAnswer = 0;
    this.retryDelay = 1.5;
    this.lock = Promise.resolve();
    this.chunkSize = 3;
    this.bestChunk = 1;
    this.silentStrikes = 0;
    this.goodSinceShrink = 0;
  }

  get adapterLost() { return this.consecutiveNoAnswer >= 3; }

  send(cmd, timeout = 4, quiet = false) {
    const job = this.lock.then(async () => {
      if (!quiet) this.log('שולח: ' + cmd);
      const r = await this.transport.exchange(cmd, timeout);
      if (r == null) this.consecutiveNoAnswer += 1; else this.consecutiveNoAnswer = 0;
      if (!quiet) this.log('תשובה: ' + (r == null ? 'אין תשובה' : r.replaceAll('\n', ' | ')));
      return r;
    });
    this.lock = job.catch(() => {});
    return job;
  }

  async initialize() {
    const res = { adapterID: null, voltage: null, carConnected: false, protocolName: '', isCAN: false };
    this.consecutiveNoAnswer = 0;
    await this.send('ATZ', 6);
    await sleep(300);
    for (const c of ['ATE0', 'ATL0', 'ATS1', 'ATH0', 'ATAT1', 'ATSP0']) await this.send(c);
    res.adapterID = await this.send('ATI');
    res.voltage = await this.send('ATRV');
    if (res.adapterID == null) return res;

    const r = (await this.send('0100', 20)) ?? '';
    if (OBDParse.indexOf(0x41, 0x00, OBDParse.hexBytes(r)) == null) return res;
    res.carConnected = true;
    this.supported = new Set();
    this.addSupported(r, 0x00);
    let base = 0x20;
    while (this.supported.has(base) && base < 0xc0) {
      const r2 = (await this.send('01' + hex2(base), 5)) ?? '';
      this.addSupported(r2, base);
      base = (base + 0x20) & 0xff;
    }
    const dpn = ((await this.send('ATDPN')) ?? '').toUpperCase();
    const num = dpn.replaceAll('A', '').trim().slice(0, 1);
    this.isCAN = ['6', '7', '8', '9'].includes(num);
    this.protocolName = PIDs.protocols[num] ?? ((await this.send('ATDP')) ?? '');
    res.protocolName = this.protocolName;
    res.isCAN = this.isCAN;
    this.log('פרמטרים נתמכים: ' + [...this.supported].sort((a, b) => a - b).map(hex2).join(' '));
    return res;
  }

  addSupported(r, base) {
    const d = OBDParse.pidData(r, 0x01, base, 4);
    if (!d) return;
    d.forEach((byte, i) => {
      for (let bit = 0; bit < 8; bit++) if (byte & (0x80 >> bit)) this.supported.add((base + i * 8 + bit + 1) & 0xff);
    });
  }

  /** Throws when the car's computer does not answer, so a silent car is never reported as "no faults". */
  async scan(progress = () => {}) {
    const rep = newScanReport();
    rep.protocolName = this.protocolName;

    progress(0.05, 'בודק את נורית בדיקת המנוע');
    const r01 = await this.send('0101');
    const d = r01 == null ? null : OBDParse.pidData(r01, 0x01, 0x01, 4);
    if (!d) throw new ScanError('noAnswer');
    rep.milOn = (d[0] & 0x80) !== 0;
    rep.reportedCount = d[0] & 0x7f;
    rep.readiness = OBDEngine.readiness(d);

    progress(0.15, 'קורא מספר שלדה');
    const v = await this.send('0902', 6);
    if (v != null && !OBDParse.noData(v)) {
      const b = OBDParse.hexBytes(v);
      const i = OBDParse.indexOf(0x49, 0x02, b);
      if (i != null) {
        const chars = b.slice(i + 3).filter((x) => x >= 0x30 && x <= 0x5a);
        const s = String.fromCharCode(...chars);
        if (s.length >= 11) rep.vin = s;
      }
    }

    progress(0.25, 'קורא מונים');
    for (const p of PIDs.counters) {
      if (!this.supported.has(p)) continue;
      const def = PIDs.all.get(p);
      const r = await this.send('01' + hex2(p));
      const dd = r == null ? null : OBDParse.pidData(r, 0x01, p, def.bytes);
      if (dd) rep.counters.push([def.title, def.format(dd)]);
    }

    progress(0.4, 'קורא קודי תקלה');
    const r03 = await this.send('03', 10);
    if (r03 == null) throw new ScanError('noAnswer');
    rep.stored = OBDParse.parseOBDCodes(r03, 0x43, this.isCAN);
    progress(0.5, 'קורא תקלות ממתינות');
    rep.pending = OBDParse.parseOBDCodes((await this.send('07', 10)) ?? '', 0x47, this.isCAN);
    if (this.isCAN) rep.permanent = OBDParse.parseOBDCodes((await this.send('0A', 10)) ?? '', 0x4a, this.isCAN);
    if (rep.reportedCount > 0 && !rep.stored.length) {
      rep.warnings.push(`המחשב מדווח על ${rep.reportedCount} תקלות אבל לא שלח את הקודים. כדאי לסרוק שוב.`);
    }

    progress(0.6, 'קורא תמונת מצב של התקלה');
    const rf = await this.send('020200', 5);
    const fd = rf == null ? null : OBDParse.pidData(rf, 0x02, 0x02, 2);
    if (fd && !(fd[0] === 0 && fd[1] === 0)) {
      rep.freezeFrameDTC = OBDParse.decodeDTC(fd[0], fd[1]);
      for (const p of PIDs.freezeFrame) {
        const def = PIDs.all.get(p);
        const r2 = await this.send('02' + hex2(p) + '00', 4);
        const d2 = r2 == null ? null : OBDParse.pidData(r2, 0x02, p, def.bytes);
        if (d2) rep.freezeFrame.push([def.title, def.format(d2)]);
      }
    }

    if (this.isCAN) {
      progress(0.75, 'קורא את הבדיקות העצמיות של המחשב');
      rep.tests = await this.readMode06();
    }
    progress(1, 'הסריקה הסתיימה');
    return rep;
  }

  static readiness(d) {
    const out = [];
    const b = d[1], c = d[2], dd = d[3];
    const common = [['זיהוי החטאות הצתה', 0], ['מערכת הדלק', 1], ['רכיבים כלליים', 2]];
    for (const [n, bit] of common) if (b & (1 << bit)) out.push({ name: n, complete: (b & (1 << (bit + 4))) === 0 });
    if ((b & 0x08) === 0) {
      const names = ['ממיר קטליטי', 'ממיר קטליטי מחומם', 'מערכת אדי דלק', 'אוויר משני',
        'גז מזגן', 'חיישני חמצן', 'חימום חיישני חמצן', 'החזרת גזי פליטה'];
      names.forEach((n, bit) => { if (c & (1 << bit)) out.push({ name: n, complete: (dd & (1 << bit)) === 0 }); });
    }
    return out;
  }

  async readMode06() {
    let mids = [];
    let base = 0x00;
    for (;;) {
      const r = await this.send('06' + hex2(base), 5);
      const d = r == null ? null : OBDParse.pidData(r, 0x06, base, 4);
      if (!d) break;
      d.forEach((byte, i) => {
        for (let bit = 0; bit < 8; bit++) if (byte & (0x80 >> bit)) mids.push((base + i * 8 + bit + 1) & 0xff);
      });
      const next = (base + 0x20) & 0xff;
      if (!mids.includes(next) || next >= 0xe0) break;
      base = next;
    }
    mids = mids.filter((m) => m % 0x20 !== 0);
    const out = [];
    for (const mid of mids) {
      const r = await this.send('06' + hex2(mid), 5);
      if (r == null) continue;
      out.push(...Mode06.parse(r, mid));
    }
    return out;
  }

  async scanModules(progress = () => {}) {
    if (!this.isCAN) return [];
    const out = [];
    const list = OBDEngine.mazdaModules;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      progress(i / list.length, 'בודק: ' + m.name);
      if (this.adapterLost) {
        out.push({ name: m.name, address: m.request, state: 'skipped', method: '-', dtcs: [], note: 'לא נבדק: המתאם הפסיק לענות' });
        continue;
      }
      out.push(await this.scanModule(m));
    }
    await this.send('ATSH 7DF');
    await this.send('ATCF 7E8');
    await this.send('ATCM 7F8');
    progress(1, 'הבדיקה הסתיימה');
    return out;
  }

  async scanModule(m) {
    const base = { name: m.name, address: m.request };
    await this.send('ATSH ' + m.request);
    await this.send('ATCF ' + m.response);
    await this.send('ATCM 7FF');
    const r = await this.send('1902FF', 3);
    if (r != null) {
      const list = OBDParse.parseUDS(r);
      if (list) return { ...base, state: 'answered', method: 'UDS', dtcs: list, note: '' };
    }
    if (r == null) return { ...base, state: 'noAnswer', method: '-', dtcs: [], note: 'המתאם לא החזיר תשובה' };
    if (OBDParse.noData(r)) return { ...base, state: 'noAnswer', method: '-', dtcs: [], note: 'הבקר לא ענה. ייתכן שהוא על רשת שהמתאם לא מגיע אליה' };
    const k = (await this.send('1800FF00', 3)) ?? '';
    const kl = OBDParse.parseKWP(k);
    if (kl) return { ...base, state: 'answered', method: 'KWP', dtcs: kl, note: '' };
    const nrc = OBDParse.negative(k, 0x18) ?? OBDParse.negative(r, 0x19);
    return { ...base, state: 'unreadable', method: '-', dtcs: [],
      note: nrc != null ? `הבקר ענה אבל סירב לבקשה (קוד ${hex2(nrc)})` : 'הבקר ענה בפורמט לא מוכר' };
  }

  /** true / false, or null when it could not be confirmed either way. */
  async clearCodes() {
    const r = (await this.send('04', 10)) ?? '';
    if (OBDParse.hexBytes(r).includes(0x44)) return true;
    for (let i = 0; i < 12; i++) {
      await sleep(this.retryDelay * 1000);
      const r1 = await this.send('0101');
      const d = r1 == null ? null : OBDParse.pidData(r1, 0x01, 0x01, 4);
      if (d) return (d[0] & 0x7f) === 0;
    }
    return null;
  }

  liveSupported() { return PIDs.live.filter((p) => this.supported.has(p)); }

  async readLive(pid) {
    const def = PIDs.all.get(pid);
    const d = await this.readRaw(pid);
    return def && d ? def.format(d) : null;
  }

  async readRaw(pid, quiet = true) {
    const def = PIDs.all.get(pid);
    if (!def) return null;
    const r = await this.send('01' + hex2(pid), 2, quiet);
    return r == null ? null : OBDParse.pidData(r, 0x01, pid, def.bytes);
  }

  regrow() {
    if (this.chunkSize >= this.bestChunk) return;
    this.goodSinceShrink += 1;
    if (this.goodSinceShrink >= 150) {
      this.chunkSize += 1;
      this.goodSinceShrink = 0;
      this.log(`מנסה שוב ${this.chunkSize} פרמטרים בבקשה`);
    }
  }

  /** Several PIDs per request; shrinks when the ECU stays silent; falls back to one by one. */
  async readMany(pids) {
    const list = pids.filter((p) => this.supported.has(p) && PIDs.all.has(p));
    let out = new Map();
    if (this.isCAN && this.multiPIDWorks !== false && list.length > 1) {
      let i = 0;
      while (i < list.length) {
        const size = Math.min(this.chunkSize, list.length - i);
        const chunk = list.slice(i, i + size);
        if (size === 1) {
          const d = await this.readRaw(chunk[0]);
          if (d) { out.set(chunk[0], d); this.regrow(); }
          i += 1;
          continue;
        }
        const cmd = '01' + chunk.map(hex2).join('');
        const r = await this.send(cmd, 1.2, true);
        const got = r == null ? new Map() : OBDParse.parseMultiPID(r, PIDs.all);
        if (!got.size) {
          this.silentStrikes += 1;
          if (this.silentStrikes < 2 && this.multiPIDWorks === true) { i += size; continue; }
          this.silentStrikes = 0;
          this.goodSinceShrink = 0;
          if (this.chunkSize > 1) {
            this.chunkSize = Math.max(1, size - 1);
            this.log(`המחשב לא ענה לבקשה של ${size} פרמטרים יחד. מקטין ל־${this.chunkSize}`);
            if (this.chunkSize === 1 && this.multiPIDWorks == null) {
              this.multiPIDWorks = false;
              this.log('המחשב לא תומך בקריאה מרובה, עובר לקריאה אחת אחת');
            }
            continue;
          }
          i += size;
          continue;
        }
        if (this.multiPIDWorks == null) {
          this.multiPIDWorks = true;
          this.log(`קריאה מרובה עובדת, ${size} פרמטרים בבקשה`);
        }
        for (const [k, v] of got) if (!out.has(k)) out.set(k, v);
        this.silentStrikes = 0;
        this.bestChunk = Math.max(this.bestChunk, size);
        this.regrow();
        i += size;
      }
      if (this.multiPIDWorks === true) return out;
      out = new Map();
    }
    for (const p of list) {
      const d = await this.readRaw(p);
      if (d) out.set(p, d);
    }
    return out;
  }
}
