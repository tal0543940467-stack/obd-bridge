// analysis.js - drive analysis and fuel tracking, ported from the Mac app's Analysis.swift.
// A sample is { t: seconds, v: Map(pid -> value), adapterVolts: number|null }.
import { PIDs, Mode06 } from './core.js';

export const Verdict = { ok: 0, note: 1, warn: 2, bad: 3 };
export const verdictMark = ['תקין', 'לשים לב', 'חשוד', 'בעיה'];

const T = Math.trunc;
const f = (v, d = 1) => v.toFixed(d);

export const DriveAnalyzer = {
  series(s, pid) {
    const out = [];
    for (const x of s) if (x.v.has(pid)) out.push([x.t, x.v.get(pid)]);
    return out;
  },

  carried(s, pid) {
    let last = null;
    return s.map((x) => { if (x.v.has(pid)) last = x.v.get(pid); return last; });
  },

  mean(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0; },
  std(a) {
    if (a.length <= 1) return 0;
    const m = DriveAnalyzer.mean(a);
    return Math.sqrt(a.map((x) => (x - m) * (x - m)).reduce((x, y) => x + y, 0) / (a.length - 1));
  },

  crossings(a, level, hyst) {
    let state = null, n = 0;
    for (const v of a) {
      const s = v > level + hyst ? 1 : v < level - hyst ? -1 : null;
      if (s != null) { if (state != null && state !== s) n += 1; state = s; }
    }
    return n;
  },

  percentile(a, p) {
    if (!a.length) return 0;
    const b = [...a].sort((x, y) => x - y);
    return b[Math.min(b.length - 1, Math.max(0, T((b.length - 1) * p)))];
  },

  analyze(s) {
    const A = DriveAnalyzer;
    if (s.length < 10) return [{ title: 'הקלטה קצרה מדי', verdict: Verdict.note, lines: ['צריך לפחות כמה דקות נסיעה כדי לנתח.'] }];
    const out = [];
    const ect = A.carried(s, 0x05), spd = A.carried(s, 0x0d), rpm = A.carried(s, 0x0c);
    const thr = A.carried(s, 0x11), load = A.carried(s, 0x04);

    // ---------- Summary ----------
    const dur = s[s.length - 1].t - s[0].t;
    let dist = 0;
    for (let i = 1; i < s.length; i++) if (spd[i] != null) dist += (spd[i] / 3600) * (s[i].t - s[i - 1].t);
    const sv = spd.filter((x) => x != null), rv = rpm.filter((x) => x != null);
    const maxSpd = sv.length ? Math.max(...sv) : 0;
    const maxRpm = rv.length ? Math.max(...rv) : 0;
    let idleCount = 0;
    for (let i = 0; i < s.length; i++) if ((spd[i] ?? 1) === 0 && (rpm[i] ?? 0) > 300) idleCount += 1;
    out.push({ title: 'סיכום הנסיעה', verdict: Verdict.ok, lines: [
      `משך: ${T(dur / 60)} דקות ו${T(dur) % 60} שניות, מרחק משוער: ${f(dist)} ק"מ`,
      `מהירות מרבית: ${T(maxSpd)} קמ"ש, סיבובים מרביים: ${T(maxRpm)}`,
      `דגימות: ${s.length}, בערך ${f(s.length / Math.max(dur, 1), 1)} בשנייה`,
      `זמן בסרק: בערך ${T((idleCount / s.length) * dur / 60)} דקות`,
    ] });

    // ---------- Engine temperature / thermostat ----------
    const ectS = A.series(s, 0x05);
    if (ectS.length >= 5) {
      const sec = { title: 'טמפרטורת מנוע ותרמוסטט', verdict: Verdict.ok, lines: [] };
      const start = ectS[0][1], maxT = Math.max(...ectS.map((p) => p[1]));
      sec.lines.push(`בהתחלה: ${T(start)}°C, מרבית: ${T(maxT)}°C`);
      const warm = ectS.find((p) => p[1] >= 80);
      if (warm) {
        const mins = (warm[0] - ectS[0][0]) / 60;
        if (start < 50) sec.lines.push(`זמן חימום עד שמונים מעלות: ${f(mins)} דקות`);
        const after = ectS.filter((p) => p[0] > warm[0] + 120);
        const cruise = after.filter((p) => {
          let i = s.findIndex((x) => x.t >= p[0]);
          if (i < 0) i = 0;
          return (spd[i] ?? 0) > 50;
        }).map((p) => p[1]);
        if (cruise.length) {
          const m = A.mean(cruise), lo = Math.min(...cruise);
          sec.lines.push(`בנסיעה מהירה אחרי החימום: ממוצע ${T(m)}°C, הכי נמוך ${T(lo)}°C`);
          if (lo < 75) {
            sec.verdict = Verdict.warn;
            sec.lines.push('הטמפרטורה יורדת בנסיעה מהירה. זה הסימן הקלאסי לתרמוסטט שנתקע פתוח.');
          }
        }
        if (start < 40 && mins > 15) {
          sec.verdict = Math.max(sec.verdict, Verdict.warn);
          sec.lines.push('החימום איטי מאוד. גם זה מתאים לתרמוסטט פתוח.');
        }
      } else if (start < 70 && dur > 600) {
        sec.verdict = Verdict.warn;
        sec.lines.push(`המנוע לא הגיע לשמונים מעלות גם אחרי ${T(dur / 60)} דקות. חשד חזק לתרמוסטט פתוח.`);
      } else {
        sec.lines.push('המנוע לא הגיע לטמפרטורת עבודה בהקלטה הזו.');
      }
      if (maxT >= 108) {
        sec.verdict = Verdict.bad;
        sec.lines.push('הטמפרטורה עברה מאה ושמונה מעלות. זה חם מדי: לבדוק מפלס נוזל קירור, מאוורר ומשאבת מים.');
      }
      out.push(sec);
    }

    // ---------- Fuel trims ----------
    const st = A.carried(s, 0x06), lt = A.carried(s, 0x07);
    const idleT = [], cruiseT = [];
    for (let i = 0; i < s.length; i++) {
      const a = st[i], b = lt[i], e = ect[i], v = spd[i], r = rpm[i];
      if (a == null || b == null || e == null || !(e >= 70) || v == null || r == null) continue;
      if (v === 0 && r < 1100 && r > 400) idleT.push(a + b);
      const l = load[i];
      if (v > 40 && l != null && l > 15 && l < 70) cruiseT.push(a + b);
    }
    if (idleT.length + cruiseT.length >= 5) {
      const sec = { title: 'תיקוני דלק (האם המנוע מקבל תערובת נכונה)', verdict: Verdict.ok, lines: [] };
      const mi = A.mean(idleT), mc = A.mean(cruiseT);
      if (idleT.length) sec.lines.push(`בסרק: ${f(mi, 1)}%`);
      if (cruiseT.length) sec.lines.push(`בנסיעה: ${f(mc, 1)}%`);
      sec.lines.push('טווח תקין: בערך בין מינוס חמישה לפלוס חמישה. חיובי אומר שהמחשב מוסיף דלק.');
      if (idleT.length && mi > 10 && (!cruiseT.length || mc < mi - 6)) {
        sec.verdict = Verdict.warn;
        sec.lines.push('דליל בסרק ומשתפר בנסיעה. זה הסימן לדליפת ואקום: צינור סדוק, אטם סעפת או שסתום אוורור בית הארכובה.');
      } else if ((idleT.length && mi > 10) || (cruiseT.length && mc > 10)) {
        sec.verdict = Verdict.warn;
        sec.lines.push('דליל גם בנסיעה. מתאים לחיישן זרימת אוויר מלוכלך שמודד פחות, או לאספקת דלק חלשה.');
      } else if ((idleT.length && mi < -10) || (cruiseT.length && mc < -10)) {
        sec.verdict = Verdict.warn;
        sec.lines.push('עשיר מדי. מתאים למזרק דולף, לחץ דלק גבוה או שסתום טיהור אדי דלק תקוע.');
      } else if (Math.abs(mi) > 6 || Math.abs(mc) > 6) {
        sec.verdict = Verdict.note;
        sec.lines.push('קצת מחוץ לטווח, לא חריג.');
      }
      out.push(sec);
    }

    // ---------- Catalyst / oxygen sensors ----------
    out.push(...A.catalyst(s, ect, spd));

    // ---------- Transmission ----------
    const tr = A.transmission(s, spd, rpm, thr);
    if (tr) out.push(tr);

    // ---------- Idle ----------
    const stopStd = [], stopMed = [], idleMaf = [];
    const maf = A.carried(s, 0x10);
    let run = [];
    const closeRun = () => {
      if (run.length >= 12) {
        const core = run.slice(4, run.length - 4).map((k) => rpm[k]).filter((x) => x != null);
        if (core.length >= 5) { stopStd.push(A.std(core)); stopMed.push(A.percentile(core, 0.5)); }
        for (const k of run) if (maf[k] != null) idleMaf.push(maf[k]);
      }
      run = [];
    };
    for (let i = 0; i < s.length; i++) {
      if ((spd[i] ?? 1) === 0 && (rpm[i] ?? 0) > 300 && (ect[i] ?? 0) >= 75) run.push(i); else closeRun();
    }
    closeRun();
    if (stopStd.length) {
      const sec = { title: 'סרק', verdict: Verdict.ok, lines: [] };
      const typical = A.percentile(stopStd, 0.5);
      const lo = Math.min(...stopMed), hi = Math.max(...stopMed);
      if (hi - lo > 80) sec.lines.push(`סרק: בערך ${T(lo)} סל"ד בהילוך נסיעה בעמידה, ובערך ${T(hi)} בחניה או בניוטרל. שתי הרמות תקינות.`);
      else sec.lines.push(`סיבובי סרק: בערך ${T(A.percentile(stopMed, 0.5))} סל"ד`);
      sec.lines.push(`תנודה בכל עצירה: בערך ${T(typical)} סל"ד (${stopStd.length} עצירות)`);
      if (typical > 60) {
        sec.verdict = Verdict.warn;
        sec.lines.push('הסרק לא יציב. מתאים להחטאות, גוף מצערת מלוכלך או דליפת ואקום.');
      } else sec.lines.push('הסרק יציב.');
      if (idleMaf.length) {
        const m = A.mean(idleMaf);
        sec.lines.push(`זרימת אוויר בסרק: ${f(m, 2)} גרם לשנייה`);
        if (m < 1.3 || m > 4.8) {
          sec.verdict = Math.max(sec.verdict, Verdict.note);
          sec.lines.push('זרימת האוויר בסרק מחוץ לטווח הרגיל. ייתכן שחיישן זרימת האוויר מלוכלך.');
        }
      }
      out.push(sec);
    }

    // ---------- Charging ----------
    const volts = A.series(s, 0x42).map((p) => p[1]).concat(s.map((x) => x.adapterVolts).filter((x) => x != null));
    const runningV = volts.filter((x) => x > 11);
    if (runningV.length >= 5) {
      const sec = { title: 'טעינה ומצבר', verdict: Verdict.ok, lines: [] };
      const m = A.mean(runningV), lo = Math.min(...runningV);
      sec.lines.push(`מתח עם מנוע פועל: ממוצע ${f(m, 2)} וולט, הכי נמוך ${f(lo, 2)}`);
      if (m < 13.2) { sec.verdict = Verdict.warn; sec.lines.push('הטעינה נמוכה. לבדוק אלטרנטור, רצועה וחיבורי מצבר.'); }
      else if (m > 15.0) { sec.verdict = Verdict.warn; sec.lines.push('הטעינה גבוהה מדי. חשד לווסת מתח באלטרנטור.'); }
      else sec.lines.push('האלטרנטור טוען כמו שצריך.');
      out.push(sec);
    }
    return out;
  },

  /** Samples during or just after deceleration fuel cut (rear sensor drops to zero there by design). */
  fuelCutMask(s) {
    const A = DriveAnalyzer;
    const thr = A.carried(s, 0x11), rpm = A.carried(s, 0x0c), spd = A.carried(s, 0x0d);
    const tv = s.filter((x) => x.v.has(0x11)).map((x) => x.v.get(0x11));
    const closed = tv.length ? Math.min(...tv) : 0;
    const out = new Array(s.length).fill(false);
    let lastCut = -1e9;
    for (let i = 0; i < s.length; i++) {
      const x = s[i].v;
      const cut = ((thr[i] ?? 100) <= closed + 1.0 && (rpm[i] ?? 0) > 1100 && (spd[i] ?? 0) > 10) ||
        (x.get(0x34) ?? x.get(0x24) ?? 1) > 1.15 || (x.get(0x44) ?? 1) > 1.05;
      if (cut) lastCut = s[i].t;
      out[i] = s[i].t - lastCut < 8;
    }
    return out;
  },

  catalyst(s, ect, spd) {
    const A = DriveAnalyzer;
    const frontPID = s.some((x) => x.v.has(0x34)) ? 0x34 : s.some((x) => x.v.has(0x24)) ? 0x24 : 0x14;
    const wide = frontPID !== 0x14;
    const thr = A.carried(s, 0x11);
    const tv = s.filter((x) => x.v.has(0x11)).map((x) => x.v.get(0x11));
    const closed = tv.length ? Math.min(...tv) : 0;
    const cutMask = A.fuelCutMask(s);
    const front0 = A.carried(s, frontPID);
    const front = [], rear = [], rearAll = [];
    let steadySeconds = 0;
    s.forEach((x, i) => {
      if (x.v.has(0x15)) rearAll.push(x.v.get(0x15));
      const e = ect[i], v = spd[i];
      if (cutMask[i] || e == null || !(e >= 80) || v == null || !(v > 40) || !((thr[i] ?? 0) > closed + 2)) return;
      if (wide && front0[i] != null && !(front0[i] >= 0.95 && front0[i] <= 1.05)) return;
      if (x.v.has(frontPID)) front.push(x.v.get(frontPID));
      if (x.v.has(0x15)) rear.push(x.v.get(0x15));
      if (i > 0) steadySeconds += Math.min(2, x.t - s[i - 1].t);
    });
    if (rear.length < 40) {
      if (!rearAll.length) return [];
      return [{ title: 'ממיר קטליטי וחיישני חמצן', verdict: Verdict.note,
        lines: ['לא היו מספיק דקות של נסיעה יציבה עם מנוע חם כדי לבדוק את הממיר. צריך כמה דקות רצופות מעל ארבעים קמ"ש עם רגל על הגז.'] }];
    }
    const minutes = Math.max(steadySeconds / 60, 0.1);
    const rearMean = A.mean(rear);
    const p10 = A.percentile(rear, 0.1), p90 = A.percentile(rear, 0.9);
    const spread = p90 - p10;
    const rearX = A.crossings(rear, 0.45, 0.08);
    const frontX = wide ? A.crossings(front, 1.0, 0.01) : A.crossings(front, 0.45, 0.08);
    const rate = rear.length / Math.max(steadySeconds, 1);
    const ratio = frontX > 0 && rate >= 1.5 ? rearX / frontX : null;
    const lowShare = rear.filter((x) => x < 0.3).length / rear.length;

    const sec = { title: 'ממיר קטליטי וחיישני חמצן', verdict: Verdict.ok, lines: [] };
    sec.lines.push(`נבדק על ${f(minutes)} דקות של נסיעה יציבה עם מנוע חם, בלי רגעי גלישה (שבהם המחשב מנתק דלק והחיישן האחורי יורד לאפס בכוונה)`);
    if (front.length) {
      sec.lines.push(wide
        ? `חיישן קדמי: ממוצע λ ${f(A.mean(front), 3)}, ${f(frontX / minutes)} מעברים בדקה. המחשב שומר על תערובת מדויקת.`
        : `חיישן קדמי: ${f(frontX / minutes)} מעברים בדקה`);
    }
    sec.lines.push(`חיישן אחורי: ממוצע ${f(rearMean, 2)} וולט, ברוב הזמן בין ${f(p10, 2)} ל־${f(p90, 2)}, ${f(rearX / minutes)} מעברים בדקה`);
    if (ratio != null) sec.lines.push(`יחס מעברים אחורי לקדמי: ${f(ratio, 2)}. ממיר טוב בערך מתחת לשלוש עשיריות, ממיר גמור מעל שבע עשיריות.`);

    if (spread < 0.02 && (rearMean < 0.1 || Math.abs(rearMean - 0.45) < 0.03)) {
      sec.verdict = Verdict.bad;
      sec.lines.push('החיישן האחורי כמעט לא זז בכלל. זה נראה כמו חיישן אחורי מת או חיווט מנותק, לא בהכרח ממיר.');
    } else if (rearMean < 0.3 && spread < 0.15) {
      sec.verdict = Verdict.warn;
      sec.lines.push('החיישן האחורי רואה תערובת דלילה כל הזמן. מתאים לדליפת פליטה לפני החיישן האחורי, או חיישן אחורי עצל.');
    } else if ((ratio ?? 0) > 0.7 || spread > 0.5 || lowShare > 0.25) {
      sec.verdict = Verdict.bad;
      sec.lines.push('החיישן האחורי קופץ כמעט כמו הקדמי. הממיר כבר לא אוגר חמצן: ממיר שחוק.');
    } else if ((ratio ?? 0) > 0.3 || spread > 0.25 || lowShare > 0.08) {
      sec.verdict = Verdict.warn;
      sec.lines.push('ברוב הזמן החיישן האחורי יציב, כמו שצריך, אבל יש בו יותר תנודות מממיר חדש. הממיר עובד, אבל בגבול. זה מתאים לממיר שמתחיל להתבלות.');
    } else {
      sec.lines.push('החיישן האחורי יציב, בדיוק כמו שצריך מאחורי ממיר עובד.');
    }
    if (minutes < 5 && sec.verdict === Verdict.bad) {
      sec.verdict = Verdict.warn;
      let k = -1;
      sec.lines.forEach((l, i) => { if (l.includes('ממיר שחוק')) k = i; });
      if (k >= 0) sec.lines.splice(k, 1);
      sec.lines.push('החיישן האחורי קפץ הרבה בקטע הזה, וזה סימן שהממיר אוגר פחות חמצן משצריך. אבל זה נבדק על פחות מחמש דקות, אז זה סימן לעקוב אחריו ולא הכרעה.');
    }
    if (rate < 1.5) sec.lines.push('ההקלטה הייתה איטית (פחות משתי דגימות בשנייה), ולכן יחס המעברים לא חושב.');
    sec.lines.push('הבדיקה של המחשב עצמו מכריעה יותר. היא מופיעה בבדיקות העצמיות בסוף הדוח.');
    return [sec];
  },

  transmission(s, spd, rpm, thr) {
    const A = DriveAnalyzer;
    const tv = s.filter((x) => x.v.has(0x11)).map((x) => x.v.get(0x11));
    const closed = tv.length ? Math.min(...tv) : 0;
    const sec = { title: 'תיבת הילוכים', verdict: Verdict.ok, lines: [] };
    const cruise = [];
    for (let i = 0; i < s.length; i++) {
      const v = spd[i], r = rpm[i], t = thr[i];
      if (v == null || v < 80 || v > 110 || r == null || t == null || !(t > closed + 2)) continue;
      cruise.push(r / v);
    }
    if (cruise.length >= 30) {
      const med = A.percentile(cruise, 0.5), lo = A.percentile(cruise, 0.25), hi = A.percentile(cruise, 0.75);
      sec.lines.push(`בשיוט בשמונים עד מאה ועשר: ${f(med, 1)} סל"ד לכל קמ"ש, משתנה רק בין ${f(lo, 1)} ל־${f(hi, 1)}`);
      if (hi - lo < 1.0) sec.lines.push('היחס כמעט קבוע: ההילוך העליון מחזיק ומצמד הממיר ננעל. אין סימן להחלקה בכביש.');
      else if (hi - lo > 2.5) { sec.verdict = Verdict.warn; sec.lines.push('היחס משתנה הרבה בשיוט יציב. מתאים למצמד ממיר שלא ננעל או מחליק.'); }
    } else {
      sec.lines.push('לא היה מספיק שיוט יציב בשמונים עד מאה ועשר כדי לבדוק את נעילת הממיר.');
    }
    const steadyBefore = (i, t0) => {
      let k = i - 1, seen = 0;
      while (k >= 0 && s[i].t - s[k].t <= 2.0) {
        const tk = thr[k];
        if (tk == null || !(Math.abs(tk - t0) < 3)) return false;
        seen += 1; k -= 1;
      }
      return seen >= 2;
    };
    const flares = [];
    let i = 0;
    while (i < s.length) {
      let hit = null;
      const r0 = rpm[i], v0 = spd[i], t0 = thr[i];
      if (r0 != null && v0 != null && v0 > 40 && t0 != null && t0 > closed + 3 && steadyBefore(i, t0)) {
        let j = i + 1;
        while (j < s.length && s[j].t - s[i].t <= 1.5) {
          const tj = thr[j];
          if (tj == null || !(Math.abs(tj - t0) < 3)) break;
          const r1 = rpm[j], v1 = spd[j];
          if (r1 != null && v1 != null && r1 - r0 > 450 && v1 - v0 > -0.5 && v1 - v0 < 3) {
            let k = j + 1, settles = false;
            while (k < s.length && s[k].t - s[j].t <= 3) {
              const r2 = rpm[k];
              if (r2 != null && r1 - r2 > 300) { settles = true; break; }
              k += 1;
            }
            if (settles) hit = j;
            break;
          }
          j += 1;
        }
      }
      if (hit != null) { flares.push(s[hit].t); i = hit + 3; } else i += 1;
    }
    if (!flares.length) {
      sec.lines.push('לא זוהו קפיצות סיבובים בזמן שהגז מוחזק קבוע. אין סימן להחלקה בהעברות.');
      sec.lines.push('קפיצת סיבובים קצרה כשלוחצים על הגז בנסיעה איטית היא תקינה בתיבה אוטומטית, ולא נספרת.');
    } else {
      sec.verdict = flares.length >= 3 ? Verdict.warn : Verdict.note;
      const times = flares.slice(0, 6).map((t) => `דקה ${T(t / 60)}:${String(T(t) % 60).padStart(2, '0')}`).join(', ');
      sec.lines.push(`זוהו ${flares.length} קפיצות סיבובים בזמן שהגז היה קבוע מעל ארבעים קמ"ש (${times}).`);
      sec.lines.push(flares.length >= 3
        ? 'כמה קפיצות כאלה מתאימות להחלקה. לבדוק מפלס ומצב שמן התיבה.'
        : 'קפיצה בודדת יכולה לנבוע מעלייה או משינוי בכביש. לא בהכרח תקלה.');
    }
    return sec;
  },

  /** Sections plus the ECU catalyst monitor override (used by report and by the app screen). */
  sections(s, tests = []) {
    const secs = DriveAnalyzer.analyze(s);
    const catTests = tests.filter((t) => t.mid >= 0x21 && t.mid <= 0x24 && !t.notRun);
    const k = secs.findIndex((x) => x.title.includes('ממיר'));
    if (catTests.length && k >= 0) {
      const bad = catTests.find((t) => !t.passed);
      if (bad) {
        secs[k].verdict = Verdict.bad;
        const pct = bad.min > 0 ? Math.round((bad.value / bad.min) * 100) : 0;
        secs[k].lines.unshift(`מחשב המנוע בדק את הממיר בעצמו והממיר נכשל: הוא הגיע בערך ל־${pct}% מהמינימום הנדרש. אם זה יחזור בנסיעה הבאה תידלק נורת בדיקת מנוע עם קוד P0420.`);
      } else {
        secs[k].verdict = Math.min(secs[k].verdict, Verdict.note);
        secs[k].lines.unshift('מחשב המנוע בדק את הממיר בעצמו והממיר עבר. זה גובר על ההערכה מההקלטה.');
      }
    }
    return secs;
  },

  report(s, tests = [], fuel = null, price = 7.61) {
    const o = ['דוח ניתוח נסיעה', ''];
    const secs = DriveAnalyzer.sections(s, tests);
    const flagged = secs.filter((x) => x.verdict >= Verdict.warn);
    o.push(!flagged.length ? 'סיכום: לא נמצא בנסיעה הזו שום דבר חשוד.' : 'סיכום: לבדוק: ' + flagged.map((x) => x.title).join(', ') + '.');
    if (fuel && fuel.liters > 0) {
      o.push('', 'צריכת דלק');
      for (const l of Fuel.report(fuel, price)) o.push('   ' + l);
    }
    for (const sec of secs) {
      o.push('', `${sec.title}  [${verdictMark[sec.verdict]}]`);
      for (const l of sec.lines) o.push('   ' + l);
    }
    if (tests.length) {
      o.push('', 'בדיקות עצמיות של המחשב');
      o.push(...Mode06.report(tests));
    }
    return o.join('\n');
  },

  csvHeader(pids) {
    return 'זמן,' + pids.map((p) => (PIDs.all.get(p)?.title.replaceAll(',', ' ') ?? p.toString(16).toUpperCase().padStart(2, '0'))).join(',') + ',מתח במתאם';
  },

  csvRow(x, pids) {
    return x.t.toFixed(2) + ',' + pids.map((p) => (x.v.has(p) ? x.v.get(p).toFixed(3) : '')).join(',') + ',' +
      (x.adapterVolts != null ? x.adapterVolts.toFixed(2) : '');
  },

  /** Inverse of csvHeader/csvRow (the Mac app's raw recordings load too). */
  loadCSV(text) {
    const lines = text.split(/\r?\n/).filter((l) => l.length);
    if (!lines.length) return [];
    const header = lines.shift().replace(/^\uFEFF/, '').split(',');
    const byTitle = new Map();
    for (const [pid, d] of PIDs.all) byTitle.set(d.title.replaceAll(',', ' '), pid);
    const cols = header.map((h) => byTitle.get(h));
    const out = [];
    for (const line of lines) {
      const fds = line.split(',');
      const t = Number(fds[0]);
      if (fds[0] === '' || Number.isNaN(t)) continue;
      const smp = { t, v: new Map(), adapterVolts: null };
      cols.forEach((c, i) => {
        if (i > 0 && i < fds.length && c != null && fds[i] !== '' && !Number.isNaN(Number(fds[i]))) smp.v.set(c, Number(fds[i]));
      });
      if (header[header.length - 1] === 'מתח במתאם') {
        const last = fds[fds.length - 1];
        if (last !== '' && !Number.isNaN(Number(last))) smp.adapterVolts = Number(last);
      }
      out.push(smp);
    }
    return out;
  },
};

// =====================================================================
// Fuel consumption. Fuel mass = air mass / (14.7 x commanded lambda). Gasoline about 745 g per liter.
// =====================================================================
export function newFuelSummary() {
  return { date: new Date().toISOString(), seconds: 0, km: 0, liters: 0, idleLiters: 0, idleSeconds: 0,
    cityLiters: 0, cityKm: 0, roadLiters: 0, roadKm: 0, cutSeconds: 0, demo: false };
}
export const per100 = (x) => (x.km >= 0.5 ? (x.liters / x.km) * 100 : null);
export const cityPer100 = (x) => (x.cityKm >= 0.5 ? ((x.cityLiters + x.idleLiters) / x.cityKm) * 100 : null);
export const roadPer100 = (x) => (x.roadKm >= 0.5 ? (x.roadLiters / x.roadKm) * 100 : null);

export const Fuel = {
  stoich: 14.7,
  gramsPerLiter: 745.0,

  litersPerHour(maf, lambda, throttle, closedThrottle, rpm, speed, calibration) {
    if (lambda != null && lambda >= 1.5) return [0, true];
    if (throttle != null && closedThrottle != null && throttle <= closedThrottle + 1.0 && rpm != null && rpm > 1300 && speed != null && speed > 20) return [0, true];
    const lam = Math.min(Math.max(lambda ?? 1.0, 0.7), 1.4);
    const gramsPerSecond = maf / (Fuel.stoich * lam);
    return [(gramsPerSecond / Fuel.gramsPerLiter) * 3600 * calibration, false];
  },

  summarize(s, calibration, demo = false) {
    const fs = newFuelSummary();
    fs.demo = demo;
    if (s.length < 2) return fs;
    const A = DriveAnalyzer;
    const maf = A.carried(s, 0x10), lam = A.carried(s, 0x44), thr = A.carried(s, 0x11), rpm = A.carried(s, 0x0c), spd = A.carried(s, 0x0d);
    const tv = s.filter((x) => x.v.has(0x11)).map((x) => x.v.get(0x11));
    const closed = tv.length ? Math.min(...tv) : null;
    for (let i = 1; i < s.length; i++) {
      const dt = s[i].t - s[i - 1].t;
      const m = maf[i];
      if (!(dt > 0) || !(dt < 10) || m == null) continue;
      const [lph, cut] = Fuel.litersPerHour(m, lam[i], thr[i], closed, rpm[i], spd[i], calibration);
      const liters = (lph * dt) / 3600;
      const v = spd[i] ?? 0;
      const km = (v * dt) / 3600;
      fs.seconds += dt; fs.liters += liters; fs.km += km;
      if (cut) fs.cutSeconds += dt;
      if (v < 2) { fs.idleLiters += liters; fs.idleSeconds += dt; }
      else if (v < 60) { fs.cityLiters += liters; fs.cityKm += km; }
      else { fs.roadLiters += liters; fs.roadKm += km; }
    }
    return fs;
  },

  /** Instant reading for the live tile: [number, unit text]. */
  instant(maf, lambda, speed, calibration) {
    const [lph] = Fuel.litersPerHour(maf, lambda, null, null, null, speed, calibration);
    if (speed != null && speed >= 5) return { value: (lph / speed) * 100, unit: 'L/100' };
    return { value: lph, unit: 'L/h' };
  },

  f1: (v) => v.toFixed(1),
  money: (v) => v.toFixed(2) + ' ₪',

  report(fs, price) {
    const o = [];
    const money = Fuel.money, f1 = Fuel.f1;
    o.push(`דלק שנשרף: ${fs.liters.toFixed(2)} ליטר, שזה בערך ${money(fs.liters * price)}`);
    const p = per100(fs);
    if (p != null) o.push(`צריכה ממוצעת: ${f1(p)} ליטר למאה ק"מ (${f1(100 / p)} ק"מ לליטר)`);
    const c = cityPer100(fs);
    if (c != null) o.push(`בעיר כולל עמידה: ${f1(c)} ליטר למאה`);
    const r = roadPer100(fs);
    if (r != null) o.push(`בכביש פתוח, מעל שישים קמ"ש: ${f1(r)} ליטר למאה`);
    if (fs.idleSeconds > 30) {
      const share = fs.liters > 0 ? (fs.idleLiters / fs.liters) * 100 : 0;
      o.push(`עמידה במקום (פקקים ורמזורים): ${T(fs.idleSeconds / 60)} דקות, ${fs.idleLiters.toFixed(2)} ליטר, ${money(fs.idleLiters * price)}, ${T(share)}% מכל הדלק`);
      if (fs.idleSeconds > 0) o.push(`   בעמידה המנוע שורף בערך ${((fs.idleLiters / fs.idleSeconds) * 3600).toFixed(2)} ליטר לשעה`);
    }
    if (fs.cutSeconds > 5) o.push(`זמן שבו המנוע לא הזריק בכלל (גלישה בלי גז): ${T(fs.cutSeconds)} שניות. גלישה ארוכה היא הדלק הכי זול שיש.`);
    o.push('ערכי היצרן לדגם: בעיר בערך שמונה עד תשעה ליטר למאה, בין עירוני בערך חמישה וחצי.');
    if (c != null && c > 11) o.push('הצריכה בעיר גבוהה בבירור מערכי היצרן. שווה לבדוק תרמוסטט, לחץ אוויר בצמיגים, מסנן אוויר ובלמים שנתפסים.');
    o.push('החישוב מבוסס על זרימת האוויר. בלי כיול הוא יכול לסטות בכמה אחוזים. אחרי כמה תדלוקים שתרשום, הוא מכייל את עצמו לפי מה שנכנס בפועל לתא.');
    return o;
  },
};

// =====================================================================
// Trip history and fill-ups (JSON compatible with the Mac app's file, dates as ISO strings)
// =====================================================================
const swiftRef = Date.UTC(2001, 0, 1); // Swift JSONEncoder default: seconds since 2001-01-01
function toMs(d) {
  if (typeof d === 'number') return swiftRef + d * 1000;
  return new Date(d).getTime();
}

export class FuelHistory {
  constructor(o = {}) {
    this.trips = (o.trips ?? []).map((t) => ({ ...newFuelSummary(), ...t, date: new Date(toMs(t.date)).toISOString() }));
    this.fillUps = (o.fillUps ?? []).map((x) => ({ ...x, date: new Date(toMs(x.date)).toISOString() }));
    this.calibration = o.calibration ?? 1.0;
    this.price = o.price ?? 7.61;
  }

  get sinceLastFill() {
    const from = this.fillUps.length ? toMs(this.fillUps[this.fillUps.length - 1].date) : -Infinity;
    return this.trips.filter((t) => !t.demo && toMs(t.date) > from).reduce((a, t) => a + t.liters, 0);
  }

  addFillUp(liters, now = new Date()) {
    const est = this.sinceLastFill;
    this.fillUps.push({ date: now.toISOString(), liters, estimated: est });
    if (!(this.fillUps.length >= 2 && est > 3)) {
      return this.fillUps.length < 2
        ? 'נרשם. מהתדלוק הבא האפליקציה תשווה בין מה שהיא חישבה למה שנכנס בפועל לתא, ותכייל את עצמה.'
        : 'נרשם. נסעת מעט מדי עם הקלטה מאז התדלוק הקודם כדי לכייל.';
    }
    const ratio = liters / est;
    if (!(ratio > 0.5 && ratio < 2.0)) {
      return `נרשם, אבל ההפרש גדול מדי כדי לכייל לפיו (${T(ratio * 100)}%). כנראה היו נסיעות בלי הקלטה. הכיול לא השתנה.`;
    }
    const old = this.calibration;
    this.calibration = old * (0.5 + 0.5 * ratio);
    return `כיול עודכן: האפליקציה חישבה ${est.toFixed(1)} ליטר ונכנסו ${liters.toFixed(1)}. מקדם התיקון עכשיו ${this.calibration.toFixed(3)}.`;
  }

  report() {
    const real = this.trips.filter((t) => !t.demo);
    const o = ['מעקב צריכת דלק', ''];
    if (!real.length) return o.concat(['עוד אין נסיעות. כל הקלטת נסיעה נרשמת כאן אוטומטית.']).join('\n');
    const sum = (k) => real.reduce((a, t) => a + t[k], 0);
    const km = sum('km'), liters = sum('liters'), idleL = sum('idleLiters'), idleS = sum('idleSeconds');
    o.push(`סך הכול: ${real.length} נסיעות, ${Fuel.f1(km)} ק"מ, ${liters.toFixed(1)} ליטר, ${Fuel.money(liters * this.price)}`);
    if (km > 1) o.push(`ממוצע כולל: ${Fuel.f1((liters / km) * 100)} ליטר למאה, ${Fuel.money((liters * this.price) / km)} לכל ק"מ`);
    o.push(`בעמידה בפקקים: ${T(idleS / 60)} דקות, ${idleL.toFixed(1)} ליטר, ${Fuel.money(idleL * this.price)}`);
    o.push(`מחיר ליטר בחישוב: ${Fuel.money(this.price)}, מקדם כיול: ${this.calibration.toFixed(3)}`);
    if (this.fillUps.length >= 1) o.push(`מאז התדלוק האחרון: בערך ${this.sinceLastFill.toFixed(1)} ליטר לפי ההקלטות`);
    o.push('', 'נסיעות אחרונות:');
    const pad = (n) => String(n).padStart(2, '0');
    for (const t of real.slice(-15).reverse()) {
      const d = new Date(toMs(t.date));
      const p = per100(t);
      o.push(`   ${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}  ${Fuel.f1(t.km)} ק"מ  ${T(t.seconds / 60)} דק׳  ${p != null ? Fuel.f1(p) : '-'} ל׳/100  ${Fuel.money(t.liters * this.price)}  עמידה ${T(t.idleSeconds / 60)} דק׳`);
    }
    if (real.length >= 4) {
      const recent = real.slice(-3).map(per100).filter((x) => x != null);
      const older = real.slice(0, -3).map(per100).filter((x) => x != null);
      if (recent.length && older.length) {
        const a = recent.reduce((x, y) => x + y, 0) / recent.length, b = older.reduce((x, y) => x + y, 0) / older.length;
        if (a > b * 1.15) o.push('', `שים לב: שלוש הנסיעות האחרונות צרכו בערך ${T((a / b - 1) * 100)}% יותר מהממוצע הקודם. אם הנסיעות דומות, זה יכול להיות סימן לבעיה מתפתחת.`);
      }
    }
    return o.join('\n');
  }

  toJSON() { return { trips: this.trips, fillUps: this.fillUps, calibration: this.calibration, price: this.price }; }
}
