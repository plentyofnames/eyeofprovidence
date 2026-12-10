// A line's steps by name (firmware 0.46: space 6's lanes in their fixed order): which lanes a
// machine's steps have, as the unit's lane keys; values to and from words; edit ops on a line's
// bytes; a readable view of a line. The grid's edits and the Claude adapter (eopbridge.js) both
// go through here, so they agree on names and rules. Pure: no store, no UI.

import * as Q from './seq.js';
import { noteName } from './model.js';

const L = Q.LANE;
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLATS = { DB: 1, EB: 3, GB: 6, AB: 8, BB: 10 };
const KNIGHTS_LOW = 42; // a Knights Sampler's pitch: -18 ... +24 semitones from 60 (knights.h)
const KNIGHTS_HIGH = 84;
const DELAY_MAX = 60; // SEQ_AHEAD: half a 16th either way, as the panel keeps it

// ---------------------------------------------------------------- the lanes a machine has

// {id, key, name}: the lanes a machine's steps have, in the order of the unit's keys (the push
// alone on PITCH is the glide, an M303's slide, listed after LENGTH)
export function machineLanes(machine) {
  if (machine === Q.M.CC) {
    return [[24, 1, 'CC 3'], [25, 2, 'CC 4'], [1, 3, 'MUTE'], [4, 4, 'DELAY'], [26, 5, 'CC 5'], [21, 6, 'CC 1'], [22, 7, 'CC 2'],
      [27, 8, 'CC 6'], [28, 9, 'CC 7'], [5, 10, 'SKIP'], [9, 14, 'STEP LEN'], [29, 15, 'CC 8']].map(([id, key, name]) => ({ id, key, name }));
  }
  const m303 = machine === Q.M.M303 || machine === Q.M.TD3;
  const knights = machine === Q.M.KNIGHTS;
  const out = [[L.PITCH, 1, 'PITCH'], m303 ? [L.ACCENT, 2, 'ACCENT'] : [L.VELO, 2, 'VELO'], [L.MUTE, 3, 'MUTE'], [L.DELAY, 4, 'DELAY'],
    m303 ? [L.GATE, 5, 'GATE'] : [L.NOTE_LEN, 5, 'LENGTH']];
  if (!knights) out.push([L.SLIDE, 1, m303 ? 'SLIDE' : 'GLIDE']);
  out.push([L.CTRL_A, 6, 'CTRL α'], [L.CTRL_B, 7, 'CTRL β']);
  if (knights) out.push([L.REC, 8, 'REC']);
  if (!m303 && !knights) out.push([L.CHORD, 9, 'CHORD']);
  out.push([L.SKIP, 10, 'SKIP'], [L.STEP_LEN, 14, 'STEP LEN'], [L.RETRIG, 15, 'RETRIG']);
  return out.map(([id, key, name]) => ({ id, key, name }));
}

const ALIASES = {
  PITCH: 'PITCH', NOTE: 'PITCH', VEL: 'VEL', VELO: 'VEL', VELOCITY: 'VEL', ACCENT: 'ACCENT', ACC: 'ACCENT', MUTE: 'MUTE', TRIG: 'MUTE',
  CONDITION: 'MUTE', COND: 'MUTE', GATE: 'GATE', DELAY: 'DELAY', MICRO: 'DELAY', MICROTIMING: 'DELAY', NUDGE: 'DELAY',
  LEN: 'LENGTH', LENGTH: 'LENGTH', NOTELENGTH: 'LENGTH', SLIDE: 'GLIDE', GLIDE: 'GLIDE', TIE: 'GLIDE',
  CTRLA: 'CTRLA', ALPHA: 'CTRLA', CTRLB: 'CTRLB', BETA: 'CTRLB',
  REC: 'REC', RECORD: 'REC', CHORD: 'CHORD', SKIP: 'SKIP', STEPLEN: 'STEPLEN', STEPLENGTH: 'STEPLEN', DIV: 'STEPLEN',
  RETRIG: 'RETRIG', RATCHET: 'RETRIG', ROLL: 'RETRIG', RETRIGS: 'RETRIG',
  CC1: 'CC1', CC2: 'CC2', CC3: 'CC3', CC4: 'CC4', CC5: 'CC5', CC6: 'CC6', CC7: 'CC7', CC8: 'CC8',
};
// A lane of this machine by name ("PITCH", "vel", "CTRL α", "cc 3", a lane id): {id, key, name}
export function laneByName(machine, name) {
  const lanes = machineLanes(machine);
  if (Number.isInteger(name)) {
    const l = lanes.find((x) => x.id === name);
    if (l) return l;
    throw new Error(`no lane ${name} on ${machineName(machine)}`);
  }
  // CTRL α / β: the Greek letters upper-cased are Α (U+0391) and Β (U+0392)
  const k = ALIASES[String(name).toUpperCase().replace(/[\s_-]+/g, '').replace(/[Αα]/g, 'A').replace(/[Ββ]/g, 'B')];
  const m303 = machine === Q.M.M303 || machine === Q.M.TD3;
  const id = {
    PITCH: L.PITCH, VEL: m303 ? L.ACCENT : L.VELO, ACCENT: m303 ? L.ACCENT : null, MUTE: L.MUTE, GATE: m303 ? L.GATE : null, DELAY: L.DELAY,
    LENGTH: m303 ? L.GATE : L.NOTE_LEN, GLIDE: L.SLIDE, CTRLA: L.CTRL_A, CTRLB: L.CTRL_B, REC: L.REC, CHORD: L.CHORD, SKIP: L.SKIP,
    STEPLEN: L.STEP_LEN, RETRIG: L.RETRIG, CC1: L.CTRL_A, CC2: L.CTRL_B, CC3: 24, CC4: 25, CC5: 26, CC6: 27, CC7: 28, CC8: 29,
  }[k];
  const l = lanes.find((x) => x.id === id);
  if (!l) throw new Error(`no lane "${name}" on ${machineName(machine)}: it has ${lanes.map((x) => x.name).join(', ')}`);
  return l;
}
export const machineName = (m) => Q.MACHINES[m] ?? `machine ${m}`;

// ---------------------------------------------------------------- steps

// 1-based step numbers from: a number, a list, "1-16", "1,5,9", "1-16/4" (every 4th), "all",
// "loop" (the line's playing steps, from its start); 0-based indices out
export function parseSteps(x, head = null) {
  if (x === undefined || x === null || x === 'loop') {
    if (!head) return range(0, Q.STEPS);
    return range(0, head.length).map((i) => (head.start + i) % Q.STEPS);
  }
  if (x === 'all') return range(0, Q.STEPS);
  const out = [];
  const one = (v) => {
    if (Number.isInteger(v)) {
      if (v < 1 || v > Q.STEPS) throw new Error(`step ${v}: steps are 1-64`);
      out.push(v - 1);
      return;
    }
    for (const part of String(v).split(',')) {
      const m = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*(?:\/\s*(\d+))?\s*$/.exec(part);
      if (!m) throw new Error(`steps "${part}": use 5, "1-16", "1,5,9", "1-16/4", "all" or "loop"`);
      const a = +m[1];
      const b = m[2] ? +m[2] : a;
      const every = m[3] ? +m[3] : 1;
      if (a < 1 || b > Q.STEPS || b < a || every < 1) throw new Error(`steps "${part}": steps are 1-64`);
      for (let s = a; s <= b; s += every) out.push(s - 1);
    }
  };
  (Array.isArray(x) ? x : [x]).forEach(one);
  return [...new Set(out)];
}
const range = (a, b) => Array.from({ length: b - a }, (_, k) => a + k);

// ---------------------------------------------------------------- values in words

const isCC = (id) => id === L.CTRL_A || id === L.CTRL_B || (id >= 24 && id <= 29);
const zaqLenValue = (ticks) => {
  const named = [20, 40, 60, 80, 120, 160, 240, 320, 480, 640, 960, 1280, 1920, 2560, 3840, 7680].indexOf(ticks);
  if (named >= 0) return named;
  const n = Math.max(1, Math.min(768, Math.round(ticks / 10)));
  const again = [20, 40, 60, 80, 120, 160, 240, 320, 480, 640, 960, 1280, 1920, 2560, 3840, 7680].indexOf(n * 10);
  return again >= 0 ? again : 16 + n;
};

// A step's value as words (what describe shows and apply takes back)
export function formatValue(id, v, machine) {
  const knights = machine === Q.M.KNIGHTS;
  switch (id) {
    case L.MUTE: return Q.GATE_VALUES[v] ?? v;
    case L.PITCH: return knights ? (v - 60 >= 0 ? `+${v - 60}` : String(v - 60)) : noteName(v);
    case L.ACCENT: case L.SLIDE: case L.SKIP: return !!v;
    case L.NOTE_LEN: return Q.noteLenLabel(v);
    case L.CHORD: return machine === Q.M.PLAITS ? Q.plaitsLabel(v) : v ? Q.chordLabel(v) : 'no chord';
    case L.STEP_LEN: return v ? v / 2 : 1;
    case L.RETRIG: {
      const r = Q.retrigParts(v);
      return r.steps === 1 && !r.fade ? r.notes : { notes: r.notes, roll: r.steps, fade: r.fade };
    }
    case L.REC: {
      const r = Q.recParts(v);
      return r.len < 0 ? 'off' : r.delay ? { length: Q.NOTE_LENS[r.len], delay: r.delay } : Q.NOTE_LENS[r.len];
    }
    default:
      if (isCC(id)) return (v & 0xFF) >= 128 ? 'off' : v >= 256 ? `${v & 0xFF} glide` : v & 0xFF;
      return v;
  }
}

const bad = (id, x, how) => new Error(`${laneLabel(id)} ${JSON.stringify(x)}: ${how}`);
const laneLabel = (id) => Q.laneName(id);
const bool = (id, x) => {
  if (typeof x === 'boolean') return x ? 1 : 0;
  if (x === 0 || x === 1) return x;
  const s = String(x).toLowerCase();
  if (['on', 'yes', 'true'].includes(s)) return 1;
  if (['off', 'no', 'false'].includes(s)) return 0;
  throw bad(id, x, 'true or false');
};

// Words (or a number in the lane's own unit, or {raw: n}) to the lane's value; throws with a reason
export function parseValue(id, x, machine, fw) {
  const v = parseRaw(id, x, machine);
  if (!Q.laneValueOk(id, v, fw)) throw bad(id, x, `out of range`);
  if (id === L.CHORD && machine !== Q.M.PLAITS && Q.chordParts(v).voicing && !Q.fwHas(fw, Q.VOICINGS_SINCE)) {
    throw bad(id, x, `voicings need Rotary Club 0.${Q.VOICINGS_SINCE}`);
  }
  if (id === L.DELAY && Math.abs(v) > DELAY_MAX) throw bad(id, x, `delay is -${DELAY_MAX} … +${DELAY_MAX} ticks (120 a 16th)`);
  if (id === L.PITCH && machine === Q.M.KNIGHTS && (v < KNIGHTS_LOW || v > KNIGHTS_HIGH)) throw bad(id, x, 'a Knights Sampler plays -18 … +24 semitones');
  return v;
}
function parseRaw(id, x, machine) {
  if (x && typeof x === 'object' && 'raw' in x) return Math.round(Number(x.raw));
  if (x === null || x === undefined || x === 'default') return Q.laneDefault(id);
  const s = typeof x === 'string' ? x.trim() : '';
  switch (id) {
    case L.MUTE: {
      if (typeof x === 'boolean') return x ? 1 : 0;
      if (Number.isInteger(x)) return x;
      const want = s.toLowerCase().replace(/^!\s*/, 'not ').replace(/\s+/g, ' ').replace(/^(\d+)$/, '$1%').replace(/^on$/, 'plays').replace(/^off$/, 'muted');
      const i = Q.GATE_VALUES.findIndex((g) => g.toLowerCase() === want);
      if (i < 0) throw bad(id, x, `muted, plays, or a condition: ${Q.GATE_VALUES.slice(2).join(', ')}`);
      return i;
    }
    case L.PITCH: {
      if (Number.isInteger(x)) return x;
      if (machine === Q.M.KNIGHTS && /^[+-]?\d+$/.test(s)) return 60 + Number(s);
      const m = /^([A-Ga-g])([#b]?)(-?\d)$/.exec(s);
      if (!m) throw bad(id, x, 'a note, "C3" (60), "F#2", "Bb3", or a MIDI number');
      const pc = m[2] === 'b' ? FLATS[(m[1] + 'B').toUpperCase()] ?? (NOTE_NAMES.indexOf(m[1].toUpperCase()) + 11) % 12 : NOTE_NAMES.indexOf(m[1].toUpperCase() + m[2]);
      return 12 * (Number(m[3]) + 2) + pc;
    }
    case L.ACCENT: case L.SLIDE: case L.SKIP: return bool(id, x);
    case L.VELO: case L.GATE: case L.DELAY:
      if (typeof x === 'number') return Math.round(x);
      if (/^[+-]?\d+$/.test(s)) return Number(s);
      throw bad(id, x, 'a number');
    case L.NOTE_LEN: {
      if (typeof x === 'number') return zaqLenValue(Math.round(x * 120)); // in 16ths
      const named = Q.NOTE_LENS.findIndex((n) => n.toLowerCase() === s.toLowerCase());
      if (named >= 0) return named;
      const t = /^(\d+)\s*(t|ticks?)$/i.exec(s);
      if (t) return zaqLenValue(Number(t[1]));
      if (/^\d+(\.\d+)?$/.test(s)) return zaqLenValue(Math.round(Number(s) * 120));
      throw bad(id, x, `a note value (${Q.NOTE_LENS.join(', ')}), 16ths as a number (1.5), or ticks ("130t", 120 a 16th)`);
    }
    case L.CHORD: return parseChord(x, machine);
    case L.STEP_LEN: {
      const steps = typeof x === 'number' ? x : Number(s.replace('½', '.5'));
      const h = Math.round(steps * 2);
      if (!(h >= 1 && h <= 8)) throw bad(id, x, 'its length in steps, ½ … 4 (by halves)');
      return h === 2 ? 0 : h;
    }
    case L.RETRIG: {
      const o = typeof x === 'object' ? x : { notes: typeof x === 'number' ? x : Number(s.replace(/^x/i, '')) };
      const notes = o.notes ?? 1;
      const roll = o.roll ?? 1;
      const fade = o.fade ?? 0;
      const l = Q.ROLL_STEPS.indexOf(roll);
      if (!(Number.isInteger(notes) && notes >= 1 && notes <= 8)) throw bad(id, x, 'notes 1-8');
      if (l < 0) throw bad(id, x, 'roll 1-8 steps');
      if (!(Number.isInteger(fade) && fade >= -8 && fade <= 8)) throw bad(id, x, 'fade -8 (out) … +8 (in)');
      return notes <= 1 && l === 0 && !fade ? 0 : notes + 16 * l + 256 * fade;
    }
    case L.REC: {
      if (s.toLowerCase() === 'off' || x === false) return 0;
      const o = typeof x === 'object' ? x : { length: s };
      const len = Q.NOTE_LENS.findIndex((n) => n.toLowerCase() === String(o.length).toLowerCase());
      const delay = o.delay ?? 0;
      if (len < 0) throw bad(id, x, `off, or how long it records: ${Q.NOTE_LENS.join(', ')}`);
      if (!(Number.isInteger(delay) && Math.abs(delay) <= DELAY_MAX)) throw bad(id, x, `delay -${DELAY_MAX} … +${DELAY_MAX} ticks`);
      return len + 1 + 32 * delay;
    }
    default:
      if (isCC(id)) {
        if (typeof x === 'number') return Math.round(x);
        if (s.toLowerCase() === 'off') return 128;
        const m = /^(\d+)\s*(glide)?$/i.exec(s);
        if (m && Number(m[1]) <= 127) return Number(m[1]) + (m[2] ? 256 : 0);
        if (typeof x === 'object' && Number.isInteger(x.value)) return x.value + (x.glide ? 256 : 0);
        throw bad(id, x, 'off, 0-127, or "64 glide" (glides to the next step\'s)');
      }
      if (typeof x === 'number') return Math.round(x);
      throw bad(id, x, 'a number');
  }
}
function parseChord(x, machine) {
  if (typeof x === 'number') return Math.round(x);
  const s = String(x).trim();
  if (machine === Q.M.PLAITS) {
    const m = /^(\S+)(?:\s+inv\s*(\d+))?(?:\s*\+\s*(\d)\s*(?:oct)?)?$/i.exec(s);
    // M7 and m7 differ by case: the exact name first
    const exact = m ? Q.PLAITS_CHORDS.indexOf(m[1]) : -1;
    const chord = exact >= 0 ? exact : m ? Q.PLAITS_CHORDS.findIndex((c) => c.toLowerCase() === m[1].toLowerCase()) : -1;
    if (chord < 0) throw bad(L.CHORD, x, `one of Plaits' chords (${Q.PLAITS_CHORDS.join(', ')}), "M7 inv2", "m7 +1oct"`);
    const step = Number(m[3] ?? 0) * 4 + Number(m[2] ?? 0);
    if (step > 19) throw bad(L.CHORD, x, 'inversion steps 0-19 (inv 0-3, then +1 … +4 oct)');
    return chord + 32 * step;
  }
  if (/^(off|none|no chord)$/i.test(s)) return 0;
  // the chord, then "+8va" / "-8va" and a voicing (0.47) in either order: "maj7 -8va inv 1"
  let rest = s, oct = 0, voicing = 0, m2;
  for (let k = 0; k < 2; k++) {
    if ((m2 = /\s+([+-])8va$/i.exec(rest))) {
      oct = m2[1] === '-' ? 1 : 2;
      rest = rest.slice(0, m2.index);
    } else if ((m2 = /\s+(close|auto|inv\s*([1-3])|open|drop\s*2\s*(?:&|and|\+)\s*4|drop\s*2|wide)$/i.exec(rest))) {
      const w = m2[1].toLowerCase();
      voicing = m2[2] ? 1 + Number(m2[2]) : w.startsWith('drop') ? (/4$/.test(w) ? 6 : 5) : Q.VOICINGS.indexOf(w);
      rest = rest.slice(0, m2.index);
    }
  }
  // +M3 and +m3 differ by case: the exact name first
  const exact = Q.CHORDS.indexOf(rest);
  const type = exact >= 0 ? exact : Q.CHORDS.findIndex((c) => c.toLowerCase() === rest.toLowerCase());
  if (type < 0) throw bad(L.CHORD, x, `a chord or interval: ${Q.CHORDS.slice(1).join(', ')}; "+8va" / "-8va" adds the root an octave above or below; a voicing: ${Q.VOICINGS.join(', ')}`);
  return Q.chordValue(type, oct, type ? voicing : 0);
}

// A notch of a step's value, as a knob turns it (dir +1 / -1): numbers by 1, lists to the next,
// toggles on or off; within the lane's range
export function nudgeValue(id, v, dir, machine) {
  const clampTo = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  switch (id) {
    case L.PITCH: return machine === Q.M.KNIGHTS ? clampTo(v + dir, KNIGHTS_LOW, KNIGHTS_HIGH) : clampTo(v + dir, 0, 127);
    case L.VELO: return clampTo(v + dir, 0, 127);
    case L.GATE: return clampTo(v + dir, 1, 119);
    case L.DELAY: return clampTo(v + dir, -DELAY_MAX, DELAY_MAX);
    case L.MUTE: return clampTo(v + dir, 0, Q.GATE_VALUES.length - 1);
    case L.ACCENT: case L.SLIDE: case L.SKIP: return dir > 0 ? 1 : 0;
    case L.NOTE_LEN: {
      const t = Q.noteLenTicks(v);
      const named = [20, 40, 60, 80, 120, 160, 240, 320, 480, 640, 960, 1280, 1920, 2560, 3840, 7680];
      const next = dir > 0 ? named.findIndex((x) => x > t) : named.findLastIndex((x) => x < t);
      return next < 0 ? v : next;
    }
    case L.CHORD: {
      const n = machine === Q.M.PLAITS ? Q.PLAITS_CHORDS.length : Q.CHORDS.length;
      const type = (v % 32) % n;
      return v - type + clampTo(type + dir, 0, n - 1);
    }
    case L.STEP_LEN: {
      const h = v || 2;
      const to = clampTo(h + dir, 1, 8);
      return to === 2 ? 0 : to;
    }
    case L.RETRIG: {
      const r = Q.retrigParts(v);
      return parseValue(L.RETRIG, { notes: clampTo(r.notes + dir, 1, 8), roll: r.steps, fade: r.fade }, machine);
    }
    case L.REC: {
      const r = Q.recParts(v);
      const len = clampTo(r.len + dir, -1, Q.NOTE_LENS.length - 1);
      return len < 0 ? 0 : len + 1 + 32 * r.delay;
    }
    default:
      if (isCC(id)) {
        const base = v & 0xFF;
        const glide = v & 256;
        if (base >= 128) return dir > 0 ? 0 : v;
        if (base + dir < 0) return 128;
        return clampTo(base + dir, 0, 127) | glide;
      }
      return v + dir;
  }
}

// ---------------------------------------------------------------- reading a line

// A line in words: its settings, and each step of its loop with what differs from the defaults
// (MUTE and PITCH always on a step that plays)
export function describeLine(b, machine) {
  const hd = Q.readHead(b);
  if (!hd.has) return { holds: false };
  const lanes = machineLanes(machine).filter((l) => Q.laneOf(b, l.id) >= 0);
  const defaults = Object.fromEntries(lanes.map((l) => [l.name, formatValue(l.id, Q.laneDefault(l.id), machine)]));
  const steps = parseSteps('loop', hd).map((i) => {
    const o = { step: i + 1 };
    for (const l of lanes) {
      const v = Q.stepAt(b, Q.laneOf(b, l.id), i);
      const plays = Q.stepAt(b, Q.laneOf(b, L.MUTE), i) !== 0;
      if (v !== Q.laneDefault(l.id) || (plays && (l.id === L.MUTE || l.id === L.PITCH))) o[l.name] = formatValue(l.id, v, machine);
    }
    return o;
  });
  return {
    holds: true, unsaved: hd.unsaved, length: hd.length, start: hd.start + 1, offset: hd.offset,
    step: Q.STEP_NAMES[hd.step], direction: Q.DIRECTIONS[hd.direction],
    timing: hd.timing === Q.NONE ? "project's" : Q.timingName(hd.timing, hd.amount), root: hd.root === Q.NONE ? "project's" : Q.ROOTS[hd.root],
    scale: hd.scale ? Q.scaleName(hd.scale) : "project's", lanes: lanes.map((l) => l.name), defaults, steps,
  };
}

// ---------------------------------------------------------------- edit ops

// A timing as words: "project's", or a shape and an amount: "Trip A 55.6 %" (50 + 50 x its 16ths, as
// shown), "Trip A 1/9" (of a 16th), "Trip A s3" (the Stolperbeats setting); [shape or NONE, amount]
export function parseTiming(x) {
  const str = String(x).trim();
  if (/project/i.test(str)) return [Q.NONE, 0];
  const shape = Q.TIMINGS.map((t, k) => [t.name, k]).sort((a, b) => b[0].length - a[0].length).find(([nm]) => str.toLowerCase().startsWith(nm.toLowerCase()))?.[1]
    ?? (/^shake\b/i.test(str) ? 0 : undefined);
  const why = `timing ${JSON.stringify(x)}: "project's", or ${Q.TIMINGS.map((t) => t.name).join(', ')} and an amount ("56 %", "1/9", "s3")`;
  if (shape === undefined) throw new Error(why);
  const rest = str.replace(/^\S+(\s+[A-E](?=\s|$))?/i, '').trim();
  const t = Q.TIMINGS[shape];
  let a;
  if (rest === '') a = 0;
  else if (/^s\d$/i.test(rest)) {
    a = t.stops.find(([, n]) => n === Number(rest.slice(1)))?.[0];
    if (a === undefined) throw new Error(`${t.name} has no Stolperbeats setting ${rest}: ${t.stops.map(([, n]) => 's' + n).join(', ')}`);
  } else if (/^\d+\s*\/\s*\d+$/.test(rest)) {
    const [n, d] = rest.split('/').map(Number);
    a = d ? Math.floor((Q.TIMING_UNIT * n) / d) : NaN;
  } else if (/^\d+(\.\d+)?\s*%$/.test(rest)) {
    const pc = Number(rest.replace('%', ''));
    a = t.stops.find(([v]) => Q.timingPct(v) === Q.timingPct(Math.round((pc - 50) * Q.TIMING_PCT)))?.[0] ?? Math.round((pc - 50) * Q.TIMING_PCT);
  } else throw new Error(why);
  if (!(a >= 0 && a <= Q.timingMax(shape))) throw new Error(`${t.name}: 50-${t.max} %`);
  return [shape, a];
}

// What apply takes, for help texts and the adapter
export const OPS = {
  set: '{"op":"set","lane":"PITCH","steps":"1-16/4","value":"C3"}: a value on steps',
  clear: '{"op":"clear","lane":"VELO","steps":"loop"}: back to the lane\'s default ("lane":"all": every lane)',
  transpose: '{"op":"transpose","by":12,"steps":"loop"}: PITCH up or down in semitones',
  shift: '{"op":"shift","by":1,"lanes":["PITCH","MUTE"]}: the loop\'s steps one later (by -1: earlier), round the loop; lanes omitted: all',
  copy: '{"op":"copy","from":{"track":1,"line":"T1-2"},"steps":"1-16"}: another line\'s steps (same kind of line), each lane',
  line: '{"op":"line","length":32,"step":"1/16","direction":"forward","timing":"Trip A 1/9","root":"C","scale":"minor","start":1,"offset":0}: its settings; '
    + `timing: "project's", or one of ${Q.TIMINGS.map((t) => t.name).join(', ')} with an amount as the Rytm's swing, 50 + 50 x its 16ths ("Push 56 %", 50 % none), a fraction of a 16th ("1/9") or the Stolperbeats setting ("s3")`,
};

// One op onto line bytes b (a line made, its lanes read); ctx {machine, fw, from(track, line) ->
// bytes of another line or null}. Returns how many values changed; throws with a reason.
export function applyOp(b, op, ctx) {
  const machine = ctx.machine;
  const hd = Q.readHead(b);
  if (!hd.has) throw new Error('the line holds nothing: make it first ("make": true)');
  const steps = () => parseSteps(op.steps, hd);
  let n = 0;
  const put = (id, i, v) => {
    const k = Q.laneOf(b, id);
    if (k < 0) throw new Error(`the line has no ${Q.laneName(id)} lane`);
    if (Q.stepAt(b, k, i) !== v) {
      Q.setStep(b, k, i, v);
      n++;
    }
  };
  switch (op.op) {
    case 'set': {
      const l = laneByName(machine, op.lane);
      const v = parseValue(l.id, op.value, machine, ctx.fw);
      for (const i of steps()) put(l.id, i, v);
      return n;
    }
    case 'clear': {
      const lanes = op.lane === 'all' || !op.lane ? machineLanes(machine) : [laneByName(machine, op.lane)];
      for (const l of lanes) for (const i of steps()) put(l.id, i, Q.laneDefault(l.id));
      return n;
    }
    case 'transpose': {
      const by = Math.round(Number(op.by));
      if (!by) throw new Error('transpose: "by" semitones, not 0');
      const k = Q.laneOf(b, L.PITCH);
      const lo = machine === Q.M.KNIGHTS ? KNIGHTS_LOW : 0;
      const hi = machine === Q.M.KNIGHTS ? KNIGHTS_HIGH : 127;
      for (const i of steps()) put(L.PITCH, i, Math.max(lo, Math.min(hi, Q.stepAt(b, k, i) + by)));
      return n;
    }
    case 'shift': {
      const by = Math.round(Number(op.by));
      if (!by) throw new Error('shift: "by" steps, not 0');
      const lanes = op.lanes ? op.lanes.map((x) => laneByName(machine, x)) : machineLanes(machine);
      const loop = parseSteps('loop', hd);
      for (const l of lanes) {
        const k = Q.laneOf(b, l.id);
        const was = loop.map((i) => Q.stepAt(b, k, i));
        loop.forEach((i, j) => put(l.id, i, was[(((j - by) % loop.length) + loop.length) % loop.length]));
      }
      return n;
    }
    case 'copy': {
      const src = ctx.from?.(op.from?.track, op.from?.line);
      if (!src) throw new Error('copy: "from" a line that holds something and is read ({"track":1,"line":"T1-2"})');
      if ((src[Q.L.ENGINE] === Q.ENGINE.CC) !== (b[Q.L.ENGINE] === Q.ENGINE.CC) && b[Q.L.ENGINE] !== undefined) throw new Error('copy: a CC line and a note line don\'t mix');
      for (const l of machineLanes(machine)) {
        const ks = Q.laneOf(src, l.id);
        if (ks < 0) continue;
        for (const i of steps()) put(l.id, i, Q.stepAt(src, ks, i));
      }
      return n;
    }
    case 'line': {
      const before = b.slice(0, Q.HEAD_SIZE);
      const pick = (list, x, what) => {
        if (Number.isInteger(x)) return x;
        const i = list.findIndex((v) => v.toLowerCase() === String(x).toLowerCase());
        if (i < 0) throw new Error(`${what} ${JSON.stringify(x)}: ${list.join(', ')}`);
        return i;
      };
      if ('length' in op) Q.setLine(b, 'length', op.length);
      if ('start' in op) Q.setLine(b, 'start', op.start - 1);
      if ('offset' in op) Q.setLine(b, 'offset', op.offset);
      if ('step' in op) Q.setLine(b, 'step', pick(Q.STEP_NAMES, op.step, 'step'));
      if ('direction' in op) Q.setLine(b, 'direction', pick(Q.DIRECTIONS, op.direction, 'direction'));
      if ('shuffle' in op) {
        // up to 0.50: 50-75 % of an 8th
        const x = op.shuffle;
        const pc = typeof x === 'number' ? x : /project/i.test(String(x)) ? 0 : Number(String(x).replace('%', ''));
        if (pc !== 0 && !(pc >= 50 && pc <= 75)) throw new Error(`shuffle ${JSON.stringify(x)}: "project's" or 50-75 %`);
        Q.setLine(b, 'shuffle', pc ? pc - 49 : 0);
      }
      if ('timing' in op) {
        const [shape, amount] = parseTiming(op.timing);
        Q.setLineTiming(b, shape, amount);
      }
      if ('root' in op) Q.setLine(b, 'root', /project/i.test(String(op.root)) ? Q.NONE : pick(Q.ROOTS, op.root, 'root'));
      if ('scale' in op) {
        const sc = /project/i.test(String(op.scale)) ? 0 : Q.SCALES.find((x) => x.name.toLowerCase() === String(op.scale).toLowerCase())?.mask;
        if (sc === undefined) throw new Error(`scale ${JSON.stringify(op.scale)}: "project's" or ${Q.SCALES.map((x) => x.name).join(', ')}`);
        Q.setLine(b, 'scale', sc);
      }
      for (let a = 0; a < Q.HEAD_SIZE; a++) if (b[a] !== before[a]) n++;
      return n;
    }
    default:
      throw new Error(`unknown op ${JSON.stringify(op.op)}: ${Object.keys(OPS).join(', ')}`);
  }
}
