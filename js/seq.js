// The sequencer as Rotary Club's spaces 4-6 (0.39 on; docs/controller-protocol.md, "The
// sequencer"): space 4 the project (head, globals, jacks, 16 tracks of 32 bytes at 0x100), space 5
// the 64 arrangements of 64 bytes, space 6 the lines (0x800 bytes each at 0x800 x (64 t + n)).
// Two-byte numbers are little-endian. Names and value lists as the unit's (fw/surface/panel.c,
// fw/engines/zaq.c, fw/core/lanes.h, fw/surface/project.h).

import { noteName } from './model.js';
import { MAX_CHUNK } from './proto.js';

export const SP = { PROJECT: 4, ARRS: 5, LINES: 6 };
export const MIN_FW = [0, 39];
export const seqSupported = (info) => !!info && (info.fwMajor > MIN_FW[0] || (info.fwMajor === MIN_FW[0] && info.fwMinor >= MIN_FW[1]));
// What a field or a value needs: `since`, the minor version of 0.x that has it (0.40 adds clock
// out, the transpose, a track's follows; 0.41 the CC machine and its CC 3-8). fw [major, minor];
// none known: all of it.
export const fwHas = (fw, since) => !fw || !since || fw[0] > 0 || fw[1] >= since;

export const TRACKS = 16;
export const LINES = 64; // a track's lines: T1-1 ... T4-16
export const ARRS = 64;
export const STEPS = 64;
export const MAX_LANES = 15;
export const PROJ_SIZE = 0x300;
export const TRACK_AT = 0x100;
export const TRACK_SIZE = 32;
export const ARR_SIZE = 64;
export const ARR_USED = 56; // an arrangement's bytes that hold something (56-63: FF)
export const ARRS_SIZE = ARRS * ARR_SIZE;
export const LINE_SIZE = 0x800;
export const HEAD_SIZE = 0x40; // a line's head: settings and lane ids
export const LANES_AT = 0x40;
export const LANE_SIZE = 2 * STEPS;
export const LANES_END = LANES_AT + MAX_LANES * LANE_SIZE; // 0x7C0: FF after
export const SIZE = { 4: PROJ_SIZE, 5: ARRS_SIZE, 6: TRACKS * LINES * LINE_SIZE };
export const NONE = 0xFF;

export const P = { TEMPO: 0x10, SHUFFLE: 0x12, SYNC: 0x13, CLOCK_IN: 0x14, PC_IN: 0x15, PC_OUT: 0x16, PC_CH: 0x17, SCALE: 0x18, ROOT: 0x1A, RESET: 0x1B, CHANGE: 0x1C, ARR_LAST: 0x1D, TEMPO_NOW: 0x1E, LEVELS: 0x20, CLOCK_OUT: 0x21, TRANSPOSE_CH: 0x22, TRANSPOSE: 0x23, UNSAVED: 0x24, TIMING: 0x25, AMOUNT: 0x26, JACKS: 0x30, HELD: 0x40 };
export const T = { MACHINE: 0, CHANNEL: 1, OUTPUT: 2, A_TYPE: 3, A_CC: 4, B_TYPE: 5, B_CC: 6, MUTED: 7, CHORD_CC: 8, CHORD_TRIM: 9, TIMBRE_CC: 10, TIMBRE_TRIM: 11, WINDOW: 12, PLAYING: 13, CHAIN: 14, FOLLOWS: 16, CC_SENDERS: 17 };
export const A = { USED: 0, OWN_TEMPO: 1, TEMPO: 2, SET: 4, MUTES: 6, LINE: 8, CHAIN_LO: 24, CHAIN_HI: 40 };
export const L = { HAS: 0, UNSAVED: 1, ENGINE: 2, LENGTH: 3, START: 4, OFFSET: 5, STEP: 6, DIRECTION: 7, SHUFFLE: 8, ROOT: 9, SCALE: 10, LANES: 12, FILLED: 13, IDS: 0x10, TIMING: 0x20, AMOUNT: 0x22 };

export const trackAddr = (t) => TRACK_AT + TRACK_SIZE * t;
export const jackAddr = (j) => P.JACKS + 2 * j; // j 0-3: CV 1-4, 4-7: Gate 1-4
export const JACK_NAMES = ['CV 1', 'CV 2', 'CV 3', 'CV 4', 'Gate 1', 'Gate 2', 'Gate 3', 'Gate 4'];
export const arrAddr = (a) => ARR_SIZE * a;
export const lineIndex = (t, n) => LINES * t + n;
export const lineAddr = (t, n) => LINE_SIZE * lineIndex(t, n);
export const laneAddr = (k) => LANES_AT + LANE_SIZE * k;
// T1-1 ... T4-16, as the unit names a line after the key that holds it
export const lineName = (n) => (n === NONE || n === undefined ? 'none' : `T${(n >> 4) + 1}-${(n & 15) + 1}`);
export const arrName = (a) => (a === NONE ? 'none' : `arr ${a + 1}`);
// The head of space 4 this editor reads: version 1, 16 tracks of 32 bytes, 64 arrangements, 64
// lines a track. Another layout is read-only here.
export const headOk = (b) => b[0] === 1 && b[1] === TRACKS && b[2] === TRACK_SIZE && b[3] === ARRS && b[4] === LINES;

// ---------------------------------------------------------------- bytes

export const u16 = (b, a) => b[a] | (b[a + 1] << 8);
export function put16(b, a, v) {
  b[a] = v & 0xFF;
  b[a + 1] = (v >> 8) & 0xFF;
}
export const s8 = (v) => (v > 127 ? v - 256 : v);
export const s16 = (v) => (v > 32767 ? v - 65536 : v);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(v) || 0)));

// ---------------------------------------------------------------- the fields, byte by byte

// Each byte's field: {start, size, kind, since, bits, name} with kind 'rw' (a host may write it),
// 'ro' (read-only: ignored in a WRITE), 'res' (reserved, FF) or 'lane' (a line's steps: a WRITE
// there is refused); since, the firmware it needs (fwHas: an older one reads FF there and ignores
// a WRITE); bits, a mask of one bit a jack or a track (a Read keeps the bits edited here, not the
// whole field). A WRITE takes a field only when it covers it whole, so Send never splits one.
function table(size, entries, fill = 'res') {
  const t = new Array(size);
  for (let a = 0; a < size; a++) t[a] = { start: a, size: 1, kind: fill };
  for (const [off, n, kind, name, more] of entries) for (let k = 0; k < n; k++) t[off + k] = { start: off, size: n, kind, name, ...more };
  return t;
}
const PROJ_TABLE = table(TRACK_AT, [
  [0, 5, 'ro'],
  [P.TEMPO, 2, 'rw', 'tempo'], [P.SHUFFLE, 1, 'rw', 'shuffle'], [P.SYNC, 1, 'rw', 'sync'], [P.CLOCK_IN, 1, 'rw', 'clock in'],
  [P.PC_IN, 1, 'rw', 'PC in'], [P.PC_OUT, 1, 'rw', 'PC out'], [P.PC_CH, 1, 'rw', 'PC channel'],
  [P.SCALE, 2, 'rw', 'scale'], [P.ROOT, 1, 'rw', 'root'], [P.RESET, 1, 'rw', 'reset'], [P.CHANGE, 1, 'rw', 'change'],
  [P.ARR_LAST, 1, 'ro'], [P.TEMPO_NOW, 2, 'ro'], [P.LEVELS, 1, 'rw', 'levels', { bits: true }],
  [P.CLOCK_OUT, 1, 'rw', 'clock out', { since: 40 }], [P.TRANSPOSE_CH, 1, 'rw', 'transpose', { since: 40 }], [P.TRANSPOSE, 1, 'ro', '', { since: 40 }],
  ...Array.from({ length: 8 }, (_, j) => [jackAddr(j), 2, 'rw', JACK_NAMES[j]]), // a jack's track and kind go together
  [P.UNSAVED, 1, 'ro', '', { since: 48 }], // 0.48: a line or an arrangement not saved
  [P.TIMING, 3, 'rw', 'timing', { since: 51 }], // 0.51: the timing and its amount go together
  ...Array.from({ length: TRACKS * 8 }, (_, k) => [P.HELD + k, 1, 'ro', '', { since: 48 }]), // 0.48: the lines holding something
]);
const TRACK_TABLE = table(TRACK_SIZE, [
  [T.MACHINE, 1, 'rw', 'machine'], [T.CHANNEL, 1, 'rw', 'channel'], [T.OUTPUT, 1, 'rw', 'output'],
  [T.A_TYPE, 2, 'rw', 'CTRL α'], [T.B_TYPE, 2, 'rw', 'CTRL β'], // a sender's type and CC, a pair
  [T.MUTED, 1, 'rw', 'muted'], [T.CHORD_CC, 1, 'rw', 'chord CC'], [T.CHORD_TRIM, 1, 'rw', 'chord trim'],
  [T.TIMBRE_CC, 2, 'rw', 'TIMBRE'], [T.WINDOW, 1, 'rw', 'TIME'], // TIMBRE's CC and trim, a pair
  [T.PLAYING, 1, 'ro'], [T.CHAIN, 2, 'rw', 'chain'], // the chain's first and last go together
  [T.FOLLOWS, 1, 'rw', 'follows', { since: 40 }], // it follows the keyboard's transpose
  ...Array.from({ length: 6 }, (_, k) => [T.CC_SENDERS + 2 * k, 2, 'rw', `CC ${k + 3}`, { since: 41 }]), // a CC machine's CC 3-8, a type and a CC each
]);
const ARR_TABLE = table(ARR_SIZE, [
  [A.USED, 1, 'rw', 'used'], [A.OWN_TEMPO, 1, 'rw', 'own tempo'], [A.TEMPO, 2, 'rw', 'tempo'],
  [A.SET, 2, 'rw', 'sets', { bits: true }], [A.MUTES, 2, 'rw', 'mutes', { bits: true }],
  ...Array.from({ length: TRACKS }, (_, t) => [A.LINE + t, 1, 'rw', `track ${t + 1} line`]),
  ...Array.from({ length: 2 * TRACKS }, (_, k) => [A.CHAIN_LO + k, 1, 'rw', `track ${(k % TRACKS) + 1} chain`]),
]);
const LINE_TABLE = table(HEAD_SIZE, [
  [L.HAS, 1, 'rw', 'line made', { since: 46 }], [L.UNSAVED, 1, 'ro'], [L.ENGINE, 1, 'ro'], // 0.46: 1 makes an empty line
  ...[[L.LENGTH, 'length'], [L.START, 'start'], [L.OFFSET, 'offset'], [L.STEP, 'step'], [L.DIRECTION, 'direction'], [L.SHUFFLE, 'shuffle'], [L.ROOT, 'root']].map(([o, name]) => [o, 1, 'rw', name]),
  [L.SCALE, 2, 'rw', 'scale'], [L.LANES, 1, 'ro'], [L.FILLED, 1, 'ro'],
  ...Array.from({ length: MAX_LANES }, (_, k) => [L.IDS + k, 1, 'ro']),
  [L.TIMING, 4, 'rw', 'timing', { since: 51 }], // 0.51: the timing (FF the project's), FF, the amount
]);

// The field at addr of a space: {start, size, kind, since, bits, name} (start in the space; the
// name says where: "track 3 machine", "arr 2 tempo", "T1-2 length" of a line's track).
export function fieldAt(space, addr) {
  let base;
  let f;
  let where = '';
  if (space === SP.PROJECT) {
    if (addr >= TRACK_AT && addr < TRACK_AT + TRACKS * TRACK_SIZE) {
      base = addr - ((addr - TRACK_AT) % TRACK_SIZE);
      f = TRACK_TABLE[addr - base];
      where = `track ${(base - TRACK_AT) / TRACK_SIZE + 1} `;
    } else {
      base = 0;
      f = addr < TRACK_AT ? PROJ_TABLE[addr] : { start: addr, size: 1, kind: 'res' };
    }
  } else if (space === SP.ARRS) {
    base = addr - (addr % ARR_SIZE);
    f = ARR_TABLE[addr - base];
    where = `${arrName(base / ARR_SIZE)} `;
  } else if (space === SP.LINES) {
    base = addr - (addr % LINE_SIZE);
    const o = addr - base;
    // 0.46: a step is a field of two bytes (a WRITE takes it whole); the lanes in their fixed order
    f = o < HEAD_SIZE ? LINE_TABLE[o]
      : o < LANES_END ? { start: o - ((o - LANES_AT) % 2), size: 2, kind: 'rw', since: 46, name: 'steps' }
      : { start: o, size: 1, kind: 'res' };
    const i = base / LINE_SIZE;
    where = `track ${Math.floor(i / LINES) + 1} ${lineName(i % LINES)} `;
  } else return { start: addr, size: 1, kind: 'res', since: undefined, bits: false, name: '' };
  return { start: base + f.start, size: f.size, kind: f.kind, since: f.since, bits: !!f.bits, name: f.name ? where + f.name : '' };
}
// A host may write it (to a unit of firmware fw, when given)
export function writable(space, addr, fw = null) {
  const f = fieldAt(space, addr);
  return f.kind === 'rw' && fwHas(fw, f.since);
}

// Fields the firmware takes as a pair from one WRITE that aren't next to each other: an
// arrangement's chain for a track (its first line at 24 + t, its last at 40 + t). With both
// changed they must go in one message (one alone is checked against the other's old value).
function partner(space, start) {
  if (space !== SP.ARRS) return null;
  const o = start % ARR_SIZE;
  if (o >= A.CHAIN_LO && o < A.CHAIN_LO + TRACKS) return start + 16;
  return null;
}

// The WRITEs that turn `dev` into `img` (a region of a space starting at `base`): only the changed
// fields, writable ones (on firmware fw), whole; runs of adjacent changed fields joined, at most
// `max` bytes a message and never split inside a field. An arrangement's chain whose first and
// last both changed goes in one message, with the bytes between them as the editor has them.
// An arrangement goes whole when its used byte changes: cleared here (1 -> 0), byte 0 alone (the
// unit clears it, whatever else it holds); made used (0 -> 1), its 56 bytes in one WRITE (any
// WRITE makes it used, every track set, so all of it goes). One unused here sends nothing else.
export function seqChunks(space, img, dev, { base = 0, max = MAX_CHUNK, fw = null } = {}) {
  const whole = [];
  if (space === SP.ARRS && dev) {
    img = Uint8Array.from(img); // those arrangements' fields left out below
    for (let s = (ARR_SIZE - (base % ARR_SIZE)) % ARR_SIZE; s + ARR_USED <= img.length; s += ARR_SIZE) {
      const now = img[s + A.USED] === 1;
      const was = dev[s + A.USED] === 1;
      if (now && was) continue;
      if (now) whole.push({ off: s, addr: base + s, data: img.slice(s, s + ARR_USED) });
      else if (was) whole.push({ off: s, addr: base + s, data: img.slice(s, s + 1) });
      img.set(dev.subarray(s, s + ARR_USED), s);
    }
  }
  const fields = [];
  for (let i = 0; i < img.length;) {
    const f = fieldAt(space, base + i);
    const s = f.start - base;
    const n = Math.min(f.size, img.length - s);
    if (f.kind === 'rw' && fwHas(fw, f.since) && changedRange(img, dev, s, n)) fields.push({ s, n });
    i = s + n;
  }
  // linked pairs: the stretch from the first to the second becomes one run
  const spans = [];
  if (space === SP.ARRS) {
    const at = new Set(fields.map((f) => f.s));
    for (const f of fields) {
      const p = partner(space, base + f.s);
      if (p !== null && at.has(p - base)) spans.push([f.s, p - base + 1]);
    }
  }
  const runs = [];
  for (const f of fields) {
    const last = runs[runs.length - 1];
    if (last && last.end === f.s) {
      last.end = f.s + f.n;
      last.fields.push(f);
    } else runs.push({ start: f.s, end: f.s + f.n, fields: [f] });
  }
  for (const [s, e] of spans) {
    // every run inside [s, e) joins the first; the bytes between come along as fields
    const inside = runs.filter((r) => r.end > s && r.start < e);
    if (inside.length < 2) continue;
    const lo = Math.min(...inside.map((r) => r.start));
    const hi = Math.max(...inside.map((r) => r.end));
    const merged = { start: lo, end: hi, fields: [] };
    for (let i = lo; i < hi;) {
      const f = fieldAt(space, base + i);
      merged.fields.push({ s: f.start - base, n: f.size });
      i = f.start - base + f.size;
    }
    runs.splice(runs.indexOf(inside[0]), inside.length, merged);
  }
  const out = [];
  for (const r of runs) {
    let s = r.start;
    let e = s;
    for (const f of r.fields) {
      if (f.s + f.n - s > max) {
        out.push({ off: s, addr: base + s, data: img.slice(s, e) });
        s = f.s;
      }
      e = f.s + f.n;
    }
    out.push({ off: s, addr: base + s, data: img.slice(s, e) });
  }
  return whole.length ? [...out, ...whole].sort((a, b) => a.addr - b.addr) : out;
}

export function changedRange(img, dev, s, n) {
  if (!dev) return false;
  for (let k = 0; k < n; k++) if (img[s + k] !== dev[s + k]) return true;
  return false;
}

// Bytes of changed writable fields (without linked pairs' gaps).
export function changedBytes(space, img, dev, base = 0, fw = null) {
  if (!dev) return 0;
  let n = 0;
  for (let i = 0; i < img.length;) {
    const f = fieldAt(space, base + i);
    const s = f.start - base;
    if (f.kind === 'rw' && fwHas(fw, f.since) && changedRange(img, dev, s, f.size)) n += f.size;
    i = s + f.size;
  }
  return n;
}

// ---------------------------------------------------------------- names and value lists

export const MACHINES = ['M303', 'TD-3', 'Generic', 'Plaits Chords', 'off', 'TX81Z', 'Proteus 2000', 'Knights Sampler', 'CC machine'];
export const MACHINE_SHORT = ['M303', 'TD-3', 'Generic', 'Plaits Ch.', 'off', 'TX81Z', 'Proteus 2K', 'Knights', 'CC']; // as the unit's display (panel.c)
export const MACHINE_ORDER = [4, 2, 0, 3, 1, 5, 6, 7, 8]; // as the MODE knob runs
export const M = { M303: 0, TD3: 1, GENERIC: 2, PLAITS: 3, OFF: 4, TX81Z: 5, P2K: 6, KNIGHTS: 7, CC: 8 };
const MACHINE_SINCE = { [M.CC]: 41 };
// The machines a unit of firmware fw has, in the MODE knob's order
export const machinesFor = (fw) => MACHINE_ORDER.filter((m) => fwHas(fw, MACHINE_SINCE[m]));
export const OUTPUTS = ['USB', 'DIN A', 'DIN B', 'none (jacks)'];
export const SENDERS = ['off', 'CC', 'Prog change', 'Aftertouch', 'Pitch bend'];
export const SYNCS = ['auto', 'internal', 'external'];
export const CLOCK_INS = ['USB', 'DIN'];
// the clock out (0.40): its outputs, bit 0 USB, 1 DIN A, 2 DIN B
export const CLOCK_OUTS = [[0, 'off'], [1, 'USB'], [2, 'DIN A'], [4, 'DIN B'], [6, 'DIN A+B'], [7, 'all']];
// a retrig lane value (0.40): n notes a step, a roll over the l-th length, its fade f (-8 out .. +8 in);
// rolls of 5 and 7 steps after the others (0.45, seq.c seq_roll_steps)
export const ROLL_STEPS = [1, 2, 3, 4, 6, 8, 5, 7];
export function retrigParts(v) {
  const r = ((v % 256) + 256) % 256;
  const f = Math.max(-8, Math.min(8, (v - r) / 256));
  const n = r & 15;
  return { notes: n >= 2 && n <= 8 ? n : 1, steps: ROLL_STEPS[Math.min(ROLL_STEPS.length - 1, r >> 4)], fade: f };
}
export const PC_INS = ['off', 'USB', 'DIN'];
export const PC_OUTS = ['off', 'USB', 'DIN A', 'DIN B'];
export const ROOTS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const B = (...ns) => ns.reduce((m, n) => m | (1 << n), 0);
export const SCALES = [ // panel.c s_scales: bit 0 = the root
  ['chromatic', 0x0FFF], ['major', B(0, 2, 4, 5, 7, 9, 11)], ['minor', B(0, 2, 3, 5, 7, 8, 10)],
  ['harm minor', B(0, 2, 3, 5, 7, 8, 11)], ['mel minor', B(0, 2, 3, 5, 7, 9, 11)], ['dorian', B(0, 2, 3, 5, 7, 9, 10)],
  ['phrygian', B(0, 1, 3, 5, 7, 8, 10)], ['lydian', B(0, 2, 4, 6, 7, 9, 11)], ['mixolydian', B(0, 2, 4, 5, 7, 9, 10)],
  ['locrian', B(0, 1, 3, 5, 6, 8, 10)], ['maj pent', B(0, 2, 4, 7, 9)], ['min pent', B(0, 3, 5, 7, 10)],
  ['blues', B(0, 3, 5, 6, 7, 10)], ['whole tone', B(0, 2, 4, 6, 8, 10)],
].map(([name, mask]) => ({ name, mask }));
export const scaleName = (mask) => SCALES.find((s) => s.mask === mask)?.name ?? `0x${mask.toString(16).toUpperCase().padStart(3, '0')}`;
export const STEP_NAMES = ['1/16', '1/32t', '1/32', '1/16t', '1/8t', '1/8', '1/4t', '1/4', '1/2', 'a bar'];
export const DIRECTIONS = ['forward', 'backward', 'pendulum', 'random', 'ping-pong'];
export const WINDOWS = ['250 ms', '500 ms', '1 s', '2 s'];
export const CV_KINDS = ['–', 'pitch', 'velocity', 'velocity gate', 'CTRL α', 'CTRL β'];
// A CV's kinds for a track of this machine: a CC machine's CTRL α and β are its CC 1 and 2
export const cvKinds = (machine) => (machine === M.CC ? [...CV_KINDS.slice(0, 4), 'CC 1', 'CC 2'] : CV_KINDS);
export const GATE_KINDS = ['–', 'gate', 'trigger', 'accent', 'slide'];
export const NOTE_LENS = ['1/96', '1/32t', '1/32', '1/16t', '1/16', '1/8t', '1/8', '1/4t', '1/4', '1/2t', '1/2', '1 bar t', '1 bar', '2 bars t', '2 bars', '4 bars'];
const NOTE_LEN_TICKS = [20, 40, 60, 80, 120, 160, 240, 320, 480, 640, 960, 1280, 1920, 2560, 3840, 7680];
// a note length lane value (zaq.h): 0-15 a note value, 16 + n a fine length of n x 10 ticks (0.45),
// shown in 16ths as the BCR32 does: "1.08", "17.3"
export const noteLenTicks = (v) => (v >= 0 && v < 16 ? NOTE_LEN_TICKS[v] : v > 16 && v <= 784 ? (v - 16) * 10 : 60);
export function noteLenLabel(v) {
  if (v >= 0 && v < 16) return NOTE_LENS[v];
  const t = noteLenTicks(v);
  if (t < 1200) {
    const c = Math.floor((t * 100 + 60) / 120);
    return `${Math.floor(c / 100)}.${String(c % 100).padStart(2, '0')}`;
  }
  const d = Math.floor((t * 10 + 60) / 120);
  return `${Math.floor(d / 10)}.${d % 10}`;
}
export const CHORDS = ['no chord', 'min', 'maj', 'dim', 'aug', 'dim7', 'm7b5', 'm7', 'mMaj7', '7', '6', 'maj7', 'maj7#5',
  '+m2', '+M2', '+m3', '+M3', '+4', '+b5', '+5', '+m6', '+M6', '+m7', '+M7'];
export const PLAITS_CHORDS = ['OCT', '5', 'sus4', 'm', 'm7', 'm9', 'm11', '69', 'M9', 'M7', 'M'];
export const GATE_VALUES = ['muted', 'plays', '1:2', '2:2', '1:3', '2:3', '3:3', '1:4', '2:4', '3:4', '4:4',
  '90%', '75%', '50%', '25%', '10%', 'FILL', 'not FILL', '1st', 'not 1st', 'PRE', 'not PRE', 'NEI', 'not NEI'];
export const ENGINES = ['m303', 'zaq', 'cc'];

// What a machine names its senders' controls (project.c): {type, cc} -> name
const CTL_NAMES = {
  5: [[1, 2, 'Breath'], [1, 1, 'Mod wheel'], [1, 4, 'Foot'], [1, 5, 'Porta time'], [1, 7, 'Volume'], [1, 10, 'Pan'], [4, 0, 'Pitch bend']],
  6: [[1, 21, 'Tone'], [1, 22, 'Presence'], [1, 23, 'Shape'], [1, 24, 'Image'], [1, 25, 'Attack'], [1, 26, 'Decay/Rel'], [1, 27, 'Movement'],
    [1, 28, 'LFO rate'], [1, 80, 'Dynamic 1'], [1, 81, 'Dynamic 2'], [1, 91, 'FX A'], [1, 93, 'FX B'], [1, 1, 'Mod wheel'], [1, 4, 'Pedal'],
    [1, 7, 'Volume'], [1, 10, 'Pan'], [3, 0, 'Pressure'], [4, 0, 'Pitch bend']],
  7: [[1, 16, 'Start'], [1, 17, 'Decay'], [1, 18, 'Feedback']],
};
// A machine's controls, [type, cc, name] each (project_controls); the first two go on CTRL α / β
// when it's chosen, unless a sender is off or already one of them (project_set_machine)
export const controls = (machine) => CTL_NAMES[machine] ?? [];
export const controlIndex = (machine, type, cc) => controls(machine).findIndex(([t, n]) => t === type && (t !== 1 || n === cc));
export function controlName(machine, type, cc) {
  const i = controlIndex(machine, type, cc);
  return i < 0 ? '' : controls(machine)[i][2];
}
export const isM303Engine = (machine) => machine === M.M303 || machine === M.TD3;

// ---------------------------------------------------------------- timings (0.51, fw/core/timing.c)

// The Stolperbeats timings: step k of 4 (Clave: 8) from the bar moves factor[k] x amount 16ths. An
// amount is in TIMING_UNIT parts of a 16th, shown as the Rytm's swing (Plock): 50 + 50 x its 16ths,
// % (a whole % = 252 parts, the old shuffle's step); max, the last whole % shown before two steps
// meet; stops, the Stolperbeats settings [amount, their Shuffle n] the knob stops on. Shuffle is their shake.
export const TIMING_UNIT = 12600;
export const TIMING_PCT = 252;
const fr = (n, d) => Math.floor((TIMING_UNIT * n) / d);
export const TIMINGS = [
  { name: 'Shuffle', sb: 'shake', f: [0, 1, 0, 1], max: 99, stops: [[fr(1, 7), 2], [fr(1, 6), 5], [fr(1, 5), 4], [fr(2, 9), 3], [fr(1, 4), 6], [fr(1, 3), 7]] },
  { name: 'Push', sb: 'push', f: [0, 1, 1, 1], max: 99, stops: [[fr(1, 9), 3], [fr(1, 7), 2], [fr(1, 6), 5], [fr(1, 5), 4], [fr(2, 9), 7], [fr(1, 4), 6]] },
  { name: 'Trip A', sb: 'trip', f: [0, -1, 2, 1], max: 99, stops: [[fr(1, 9), 3], [fr(1, 5), 4], [fr(1, 3), 5]] },
  { name: 'Trip B', sb: 'trip', f: [0, -1, 1, 1], max: 99, stops: [[fr(1, 2), 6]] },
  { name: 'Trip C', sb: 'trip', f: [0, 1, 2, 3], max: 66, stops: [[fr(1, 7), 2]] },
  { name: 'Trip D', sb: 'trip', f: [0, -5, 6, 5], max: 59, stops: [[fr(1, 9), 7]] },
  { name: 'Clave A', sb: 'clave', f: [0, 1, 2, 0, 1, 2, 0, 1], max: 74, stops: [[fr(1, 7), 2], [fr(1, 5), 4]] },
  { name: 'Clave B', sb: 'clave', f: [0, 1, 4, 0, 1, 4, 0, 1], max: 62, stops: [[fr(1, 9), 3]] },
  { name: 'Clave C', sb: 'clave', f: [0, 2, 3, 0, 2, 3, 0, 2], max: 66, stops: [[fr(1, 6), 5]] },
  { name: 'Clave D', sb: 'clave', f: [0, 1, 4, 0, 1, 4, 0, 0], max: 62, stops: [[fr(1, 8), 6]] },
  { name: 'Clave E', sb: 'clave', f: [0, 2, 5, 0, 1, 5, 0, 1], max: 59, stops: [[fr(1, 9), 7]] },
];
export const timingMax = (shape) => (TIMINGS[shape] ? (TIMINGS[shape].max - 50) * TIMING_PCT : 0);
// "58 %", "57.1 %" (timing.c timing_pct: to a tenth, half up)
export function timingPct(a) {
  const tenths = 500 + Math.floor((a * 10 + TIMING_PCT / 2) / TIMING_PCT);
  return tenths % 10 ? `${Math.floor(tenths / 10)}.${tenths % 10} %` : `${tenths / 10} %`;
}
// the Stolperbeats setting an amount is (their Shuffle n), or 0
export const timingStop = (shape, a) => TIMINGS[shape]?.stops.find(([x]) => x === a)?.[1] ?? 0;
// "Trip A 55.6 % (s3)"
export const timingName = (shape, a) => (TIMINGS[shape] ? `${TIMINGS[shape].name} ${timingPct(a)}${timingStop(shape, a) ? ` (s${timingStop(shape, a)})` : ''}` : '?');
// the amounts the panel's knob goes through: every whole %, and the stops between, up to the most
export function timingSteps(shape) {
  const t = TIMINGS[shape];
  if (!t) return [0];
  const out = new Set(Array.from({ length: t.max - 50 + 1 }, (_, k) => k * TIMING_PCT));
  for (const [x] of t.stops) out.add(x);
  return [...out].sort((a, b) => a - b);
}
// the shuffle byte up to 0.50: 0-25, Shuffle at 50 + k % as it showed (k x 2.4 ticks); -1: not one
export function timingToLegacy(shape, a) {
  if (shape !== 0 || a % TIMING_PCT !== 0 || a > 25 * TIMING_PCT) return -1;
  return a / TIMING_PCT;
}
export const legacyAmount = (k) => TIMING_PCT * k;

// ---------------------------------------------------------------- space 4: the project

export function readProject(b) {
  return {
    version: b[0], tracks: b[1], trackBytes: b[2], arrs: b[3], lines: b[4],
    tempo: u16(b, P.TEMPO), shuffle: b[P.SHUFFLE], sync: b[P.SYNC], clockIn: b[P.CLOCK_IN], pcIn: b[P.PC_IN], pcOut: b[P.PC_OUT],
    pcCh: b[P.PC_CH], scale: u16(b, P.SCALE), root: b[P.ROOT], reset: b[P.RESET], change: b[P.CHANGE],
    arrLast: b[P.ARR_LAST], tempoNow: u16(b, P.TEMPO_NOW), levels: b[P.LEVELS],
    // 0.40 (FF before: not shown)
    clockOut: b[P.CLOCK_OUT], transposeCh: b[P.TRANSPOSE_CH], transpose: s8(b[P.TRANSPOSE]),
    jacks: Array.from({ length: 8 }, (_, j) => readJack(b, j)),
    // 0.51: the timing (before: the shuffle byte, a Shuffle)
    timing: b[P.TIMING] < TIMINGS.length ? b[P.TIMING] : 0,
    amount: b[P.TIMING] < TIMINGS.length ? Math.min(u16(b, P.AMOUNT), timingMax(b[P.TIMING])) : b[P.SHUFFLE] <= 25 ? legacyAmount(b[P.SHUFFLE]) : 0,
  };
}
// The project's timing: the shape, its amount within it; the shuffle byte with it (FF: not a shuffle)
export function setProjectTiming(b, shape, a) {
  shape = clamp(shape, 0, TIMINGS.length - 1);
  a = clamp(a, 0, timingMax(shape));
  b[P.TIMING] = shape;
  put16(b, P.AMOUNT, a);
  const k = timingToLegacy(shape, a);
  b[P.SHUFFLE] = k < 0 ? NONE : k;
}
// 0.48: the lines that hold something, from the project's bitmap (8 bytes a track, line n bit n % 8
// of byte n / 8): line indices 64·t + n
export function heldLines(b) {
  const out = [];
  for (let t = 0; t < TRACKS; t++) {
    for (let n = 0; n < LINES; n++) if ((b[P.HELD + 8 * t + (n >> 3)] >> (n & 7)) & 1) out.push(lineIndex(t, n));
  }
  return out;
}
export const readJack = (b, j) => ({ track: b[jackAddr(j)], kind: b[jackAddr(j) + 1] });

// The project's fields by name: [offset, size, min, max]
const PROJ_FIELDS = {
  tempo: [P.TEMPO, 2, 3000, 30000], shuffle: [P.SHUFFLE, 1, 0, 25], sync: [P.SYNC, 1, 0, 2], clockIn: [P.CLOCK_IN, 1, 0, 1],
  pcIn: [P.PC_IN, 1, 0, 2], pcOut: [P.PC_OUT, 1, 0, 3], pcCh: [P.PC_CH, 1, 0, 15], scale: [P.SCALE, 2, 1, 0x0FFF],
  root: [P.ROOT, 1, 0, 11], reset: [P.RESET, 1, 0, 64], change: [P.CHANGE, 1, 1, 64], levels: [P.LEVELS, 1, 0, 255],
  clockOut: [P.CLOCK_OUT, 1, 0, 7], transposeCh: [P.TRANSPOSE_CH, 1, 0, 16],
};
export function setProject(b, name, v) {
  if (name === 'shuffle') return setProjectTiming(b, 0, legacyAmount(clamp(v, 0, 25))); // the byte up to 0.50
  if (name === 'timing') return setProjectTiming(b, v, readProject(b).amount);
  if (name === 'amount') return setProjectTiming(b, readProject(b).timing, v);
  const f = PROJ_FIELDS[name];
  if (!f) throw new Error('no project field ' + name);
  v = clamp(v, f[2], f[3]);
  if (name === 'scale') v |= 1; // bit 0, the root, is always in the scale
  if (f[1] === 2) put16(b, f[0], v);
  else b[f[0]] = v;
}
// A jack's source: a track (NONE: none) and its kind (1-5 on a CV, 1-4 on a gate)
export function setJack(b, j, track, kind) {
  const max = j < 4 ? CV_KINDS.length - 1 : GATE_KINDS.length - 1;
  if (track === NONE || track === undefined) {
    b[jackAddr(j)] = NONE;
    b[jackAddr(j) + 1] = 0;
    return;
  }
  b[jackAddr(j)] = clamp(track, 0, TRACKS - 1);
  b[jackAddr(j) + 1] = clamp(kind || 1, 1, max);
}
// Bits 0-3: CV 1-4 at 0-10 V; bits 4-7: Gate 1-4 at 10 V
export const jackHigh = (b, j) => !!((b[P.LEVELS] >> j) & 1);
export function setJackHigh(b, j, on) {
  b[P.LEVELS] = on ? b[P.LEVELS] | (1 << j) : b[P.LEVELS] & ~(1 << j);
}

// ---------------------------------------------------------------- space 4: a track

export function readTrack(b, t) {
  const r = trackAddr(t);
  const lo = b[r + T.CHAIN];
  const hi = b[r + T.CHAIN + 1];
  return {
    machine: b[r + T.MACHINE], channel: b[r + T.CHANNEL], output: b[r + T.OUTPUT],
    aType: b[r + T.A_TYPE], aCc: b[r + T.A_CC], bType: b[r + T.B_TYPE], bCc: b[r + T.B_CC], muted: b[r + T.MUTED],
    chordCc: b[r + T.CHORD_CC], chordTrim: s8(b[r + T.CHORD_TRIM]), timbreCc: b[r + T.TIMBRE_CC], timbreTrim: s8(b[r + T.TIMBRE_TRIM]),
    window: b[r + T.WINDOW], playing: b[r + T.PLAYING], chain: lo === NONE || hi === NONE ? null : [lo, hi],
    follows: b[r + T.FOLLOWS], // 0.40 (FF before: not shown)
    // a CC machine's CC 3-8 (0.41): what each sends
    ccSenders: Array.from({ length: 6 }, (_, k) => ({ type: b[r + T.CC_SENDERS + 2 * k], cc: b[r + T.CC_SENDERS + 2 * k + 1] })),
  };
}
// [offset, min, max]; trims are signed bytes
const TRACK_FIELDS = {
  machine: [T.MACHINE, 0, 8], channel: [T.CHANNEL, 0, 15], output: [T.OUTPUT, 0, 3],
  aType: [T.A_TYPE, 0, 4], aCc: [T.A_CC, 0, 127], bType: [T.B_TYPE, 0, 4], bCc: [T.B_CC, 0, 127], muted: [T.MUTED, 0, 1],
  chordCc: [T.CHORD_CC, 0, 127], chordTrim: [T.CHORD_TRIM, -20, 20], timbreCc: [T.TIMBRE_CC, 0, 128], timbreTrim: [T.TIMBRE_TRIM, -20, 20],
  window: [T.WINDOW, 0, 3], follows: [T.FOLLOWS, 0, 1],
};
// A CC machine's CC k's sender (k 2-7; 0 and 1 are CTRL alpha and beta's: setTrack aType ...)
export function setCcSender(b, t, k, type, cc) {
  const at = trackAddr(t) + T.CC_SENDERS + 2 * (k - 2);
  b[at] = clamp(type, 0, 4);
  b[at + 1] = clamp(cc, 0, 127);
}
export function setTrack(b, t, name, v) {
  const r = trackAddr(t);
  if (name === 'chain') return setChain(b, r + T.CHAIN, r + T.CHAIN + 1, v);
  const f = TRACK_FIELDS[name];
  if (!f) throw new Error('no track field ' + name);
  b[r + f[0]] = clamp(v, f[1], f[2]) & 0xFF;
}
// A chain: [first, last] with first < last (the firmware's rule), or null for none
function setChain(b, at, at2, v) {
  if (!v) {
    b[at] = NONE;
    b[at2] = NONE;
    return;
  }
  let [lo, hi] = v.map((x) => clamp(x, 0, LINES - 1));
  if (lo > hi) [lo, hi] = [hi, lo];
  if (lo === hi) hi < LINES - 1 ? hi++ : lo--;
  b[at] = lo;
  b[at2] = hi;
}

// ---------------------------------------------------------------- space 5: an arrangement

// Unused, as the unit reads one: 0, its chains FF (and its spare bytes FF)
export function emptyArr(b, a) {
  const r = arrAddr(a);
  b.fill(0, r, r + A.CHAIN_LO);
  b.fill(NONE, r + A.CHAIN_LO, r + ARR_SIZE);
}

export function readArr(b, a) {
  const r = arrAddr(a);
  const tracks = Array.from({ length: TRACKS }, (_, t) => {
    const lo = b[r + A.CHAIN_LO + t];
    const hi = b[r + A.CHAIN_HI + t];
    return {
      sets: !!((u16(b, r + A.SET) >> t) & 1), muted: !!((u16(b, r + A.MUTES) >> t) & 1),
      line: b[r + A.LINE + t], chain: lo === NONE || hi === NONE ? null : [lo, hi],
    };
  });
  return { used: b[r + A.USED] === 1, ownTempo: b[r + A.OWN_TEMPO] === 1, tempo: u16(b, r + A.TEMPO), set: u16(b, r + A.SET), mutes: u16(b, r + A.MUTES), tracks };
}
export function setArr(b, a, name, v) {
  const r = arrAddr(a);
  switch (name) {
    case 'used': b[r + A.USED] = v ? 1 : 0; break;
    case 'ownTempo': b[r + A.OWN_TEMPO] = v ? 1 : 0; break;
    case 'tempo': put16(b, r + A.TEMPO, clamp(v, 3000, 30000)); break;
    case 'set': put16(b, r + A.SET, v & 0xFFFF); break;
    case 'mutes': put16(b, r + A.MUTES, v & 0xFFFF); break;
    default: throw new Error('no arrangement field ' + name);
  }
}
// One track's part of an arrangement: {sets, muted, line, chain}
export function setArrTrack(b, a, t, part) {
  const r = arrAddr(a);
  const bit = 1 << t;
  if ('sets' in part) put16(b, r + A.SET, part.sets ? u16(b, r + A.SET) | bit : u16(b, r + A.SET) & ~bit);
  if ('muted' in part) put16(b, r + A.MUTES, part.muted ? u16(b, r + A.MUTES) | bit : u16(b, r + A.MUTES) & ~bit);
  if ('line' in part) b[r + A.LINE + t] = clamp(part.line, 0, LINES - 1);
  if ('chain' in part) setChain(b, r + A.CHAIN_LO + t, r + A.CHAIN_HI + t, part.chain);
}

// ---------------------------------------------------------------- space 6: a line

export function readHead(b) {
  return {
    has: b[L.HAS] === 1, unsaved: b[L.UNSAVED] === 1, engine: b[L.ENGINE], length: b[L.LENGTH], start: b[L.START], offset: b[L.OFFSET],
    step: b[L.STEP], direction: b[L.DIRECTION], shuffle: b[L.SHUFFLE], root: b[L.ROOT], scale: u16(b, L.SCALE),
    lanes: Math.min(b[L.LANES], MAX_LANES), filled: b[L.FILLED],
    ids: Array.from({ length: Math.min(b[L.LANES], MAX_LANES) }, (_, k) => b[L.IDS + k]),
    ...lineTiming(b),
  };
}
// A line's timing {timing, amount}: NONE the project's. 0.51 says it at 0x20; before, the shuffle byte
function lineTiming(b) {
  if (b[L.TIMING] < TIMINGS.length) return { timing: b[L.TIMING], amount: Math.min(u16(b, L.AMOUNT), timingMax(b[L.TIMING])) };
  if (b[L.TIMING] === NONE && b[L.SHUFFLE] >= 1 && b[L.SHUFFLE] <= 26 && b[L.AMOUNT] === NONE) return { timing: 0, amount: legacyAmount(b[L.SHUFFLE] - 1) };
  return { timing: NONE, amount: 0 };
}
// A line's own timing (shape NONE: the project's), the shuffle byte with it (FF: not a shuffle)
export function setLineTiming(b, shape, a = 0) {
  if (shape === NONE || shape === null || shape === undefined) {
    b.set([NONE, NONE, 0, 0], L.TIMING);
    b[L.SHUFFLE] = 0;
    return;
  }
  shape = clamp(shape, 0, TIMINGS.length - 1);
  a = clamp(a, 0, timingMax(shape));
  b.set([shape, NONE], L.TIMING);
  put16(b, L.AMOUNT, a);
  const k = timingToLegacy(shape, a);
  b[L.SHUFFLE] = k < 0 ? NONE : 1 + k;
}
const LINE_FIELDS = { length: [L.LENGTH, 1, 64], start: [L.START, 0, 63], offset: [L.OFFSET, 0, 63], step: [L.STEP, 0, 9], direction: [L.DIRECTION, 0, 4] };
export function setLine(b, name, v) {
  if (name === 'shuffle') return setLineTiming(b, v ? 0 : NONE, legacyAmount(clamp(v, 1, 26) - 1)); // the byte up to 0.50
  if (name === 'timing') return setLineTiming(b, v, readHead(b).amount);
  if (name === 'amount') return readHead(b).timing === NONE ? undefined : setLineTiming(b, readHead(b).timing, v);
  if (name === 'root') {
    b[L.ROOT] = v === NONE || v === null ? NONE : clamp(v, 0, 11);
    return;
  }
  if (name === 'scale') {
    put16(b, L.SCALE, v ? clamp(v, 1, 0x0FFF) | 1 : 0);
    return;
  }
  const f = LINE_FIELDS[name];
  if (!f) throw new Error('no line field ' + name);
  b[f[0]] = clamp(v, f[1], f[2]);
  // offset 0 ... length - 1, as the firmware keeps it
  if (b[L.OFFSET] >= b[L.LENGTH]) b[L.OFFSET] = name === 'offset' ? b[L.LENGTH] - 1 : 0;
}
// lane k's 64 values, signed
export function readLane(b, k) {
  return Int16Array.from({ length: STEPS }, (_, i) => s16(u16(b, laneAddr(k) + 2 * i)));
}
// the lane whose id is `id`: its place k in the line, or -1
export function laneOf(b, id) {
  const n = Math.min(b[L.LANES], MAX_LANES);
  for (let k = 0; k < n; k++) if (b[L.IDS + k] === id) return k;
  return -1;
}
export const stepAt = (b, k, i) => s16(u16(b, laneAddr(k) + 2 * i));
export function setStep(b, k, i, v) {
  put16(b, laneAddr(k) + 2 * i, v & 0xFFFF);
}

// ---------------------------------------------------------------- 0.46: the lanes in a fixed order, a line made

// Space 6 reads a line's lanes in a fixed order for its kind (firmware 0.46, seqspace.c), each
// whether the line holds it or not (then at its default): a note line's 15, a CC line's 12.
export const NOTE_VIEW = [1, 16, 18, 19, 2, 21, 22, 4, 5, 9, 8, 17, 3, 20, 23];
export const CC_VIEW = [1, 4, 5, 9, 21, 22, 24, 25, 26, 27, 28, 29];
export const ENGINE = { M303: 0, ZAQ: 1, CC: 2 };
export const engineOf = (machine) => (machine === M.CC ? ENGINE.CC : machine === M.M303 || machine === M.TD3 ? ENGINE.M303 : ENGINE.ZAQ);
// Each lane's range and resting value (lanes.c s_lanes): [min, max, default]
export const LANE_DESC = {
  1: [0, 23, 0], 2: [1, 119, 70], 3: [0, 784, 2], 4: [-127, 127, 0], 5: [0, 1, 0], 8: [-2048, 2168, 0], 9: [0, 8, 0],
  16: [0, 127, 60], 17: [0, 127, 100], 18: [0, 1, 0], 19: [0, 1, 0], 20: [0, 671, 0], 21: [0, 383, 128], 22: [0, 383, 128],
  23: [-1920, 1936, 0], 24: [0, 383, 128], 25: [0, 383, 128], 26: [0, 383, 128], 27: [0, 383, 128], 28: [0, 383, 128], 29: [0, 383, 128],
};
export const laneDefault = (id) => LANE_DESC[id]?.[2] ?? 0;
// A value the firmware takes for this lane (seqspace.c lane_value_ok); fw [major, minor] if known
export function laneValueOk(id, v, fw) {
  const d = LANE_DESC[id];
  if (!d || !Number.isInteger(v) || v < d[0] || v > d[1]) return false;
  if (id === LANE.CHORD && v > 639 && !fwHas(fw, VOICINGS_SINCE)) return false; // 671 from 0.47
  if ((id === 21 || id === 22 || (id >= 24 && id <= 29)) && (v & 0xFF) > 128) return false;
  if (id === LANE.NOTE_LEN && v === 16) return false;
  return true;
}
// An empty slot made a line, as firmware 0.46 makes one (byte 0 = 1): empty steps, the lanes of
// the track's machine at their defaults, 16 steps, unsaved
export function newLine(machine) {
  const engine = engineOf(machine);
  const view = engine === ENGINE.CC ? CC_VIEW : NOTE_VIEW;
  return makeLine({ engine, unsaved: 1, filled: 0 }, view.map((id) => [id, []]));
}
// A line as a line of `engine` (ENGINE) holds it, as the unit carries one over to another engine
// when it loads it (project.c carry_over_to), in space 6's order for its kind (a WRITE's lanes go
// by place, NOTE_VIEW or CC_VIEW): its settings as they are; each lane with the steps of the lane
// of the same id, or at its default; then, between the m303 and the zaq, each step's feel worked
// out where the other engine's lanes are at their defaults (0.21, zaq.c): m303 -> zaq an accent
// velocity 127, a slide a note into the next step, the gate the nearest note length; zaq -> m303
// a velocity past 100 an accent, a note longer than its step a slide, a shorter one the gate. A CC
// line onto a note track counts as an m303 line; a note line onto a CC track keeps what it has.
export function lineAs(b, engine) {
  const hd = readHead(b);
  const view = engine === ENGINE.CC ? CC_VIEW : NOTE_VIEW;
  const lanes = new Map(view.map((id) => {
    const k = laneOf(b, id);
    return [id, k < 0 ? Array.from({ length: STEPS }, () => LANE_DEFAULT[id] ?? 0) : Array.from(readLane(b, k))];
  }));
  const from = hd.engine === ENGINE.CC ? ENGINE.M303 : hd.engine;
  if (engine !== ENGINE.CC && from !== engine) carryOver(lanes, engine, hd.step);
  return makeLine({ ...hd, engine, unsaved: hd.unsaved ? 1 : 0 }, view.map((id) => [id, lanes.get(id)]));
}

// ---- the m303 <-> zaq carry-over (zaq.c zaq_from_m303, zaq_to_m303), on lanes by id

const DIVIDER_TICKS = [120, 40, 60, 80, 160, 240, 320, 480, 960, 1920]; // seq.c seq_divider_ticks, a line's step
const ZAQ_VEL = 100;
const ZAQ_LEN = 2; // a 32nd
const M303_GATE = 70;
const M303_GATE_MAX = 119;
const M303_OVERLAP = 20;
// a step's length in ticks: the line's step, times its STEP LEN in half steps (0: a whole one)
const stepTicks = (step, halves) => (DIVIDER_TICKS[step < DIVIDER_TICKS.length ? step : 0] * (halves >= 1 && halves <= 8 ? halves : 2)) / 2;
const lenNearest = (ticks) => NOTE_LEN_TICKS.reduce((best, x, k) => (Math.abs(x - ticks) < Math.abs(NOTE_LEN_TICKS[best] - ticks) ? k : best), 0); // the shorter on a tie
function lenAtLeast(ticks) { // four bars at most
  const k = NOTE_LEN_TICKS.findIndex((x) => x >= ticks);
  return k < 0 ? NOTE_LEN_TICKS.length - 1 : k;
}
function carryOver(lanes, engine, step) {
  const L = LANE;
  const acc = lanes.get(L.ACCENT);
  const sl = lanes.get(L.SLIDE);
  const gt = lanes.get(L.GATE);
  const vel = lanes.get(L.VELO);
  const nl = lanes.get(L.NOTE_LEN);
  const ch = lanes.get(L.CHORD);
  const sh = lanes.get(L.STEP_LEN);
  for (let i = 0; i < STEPS; i++) {
    const st = stepTicks(step, sh[i]);
    if (engine === ENGINE.ZAQ) {
      if (vel[i] !== ZAQ_VEL || nl[i] !== ZAQ_LEN || ch[i] !== 0) continue; // the zaq's own values: kept
      vel[i] = acc[i] ? 127 : ZAQ_VEL;
      nl[i] = sl[i] ? lenAtLeast(st + M303_OVERLAP) : lenNearest(Math.floor(((gt[i] > 0 ? gt[i] : 1) * st) / 120));
    } else {
      if (acc[i] || sl[i] || gt[i] !== M303_GATE) continue; // the m303's own values: kept
      const len = noteLenTicks(nl[i]);
      acc[i] = vel[i] > ZAQ_VEL ? 1 : 0;
      if (len > st) sl[i] = 1;
      else if (nl[i] !== ZAQ_LEN) gt[i] = Math.min(M303_GATE_MAX, Math.max(1, Math.floor((len * 120) / (st || 1))));
    }
  }
}
export const inLoop = (h, i) => (i - h.start + STEPS) % STEPS < h.length;

// ---------------------------------------------------------------- lanes, decoded for the grid

export const LANE = { MUTE: 1, GATE: 2, NOTE_LEN: 3, DELAY: 4, SKIP: 5, RETRIG: 8, STEP_LEN: 9, PITCH: 16, VELO: 17, ACCENT: 18, SLIDE: 19, CHORD: 20, CTRL_A: 21, CTRL_B: 22, REC: 23, CC3: 24, CC4: 25, CC5: 26, CC6: 27, CC7: 28, CC8: 29 };
const LANE_NAMES = { 1: 'MUTE', 2: 'LENGTH', 3: 'LENGTH', 4: 'DELAY', 5: 'SKIP', 8: 'RETRIG', 9: 'STEP LEN', 16: 'PITCH', 17: 'VELO', 18: 'ACCENT', 19: 'SLIDE', 20: 'CHORD', 21: 'CTRL α', 22: 'CTRL β', 23: 'REC',
  24: 'CC 3', 25: 'CC 4', 26: 'CC 5', 27: 'CC 6', 28: 'CC 7', 29: 'CC 8' };
export const laneKnown = (id) => id in LANE_NAMES;
export function laneName(id, ctx = {}) {
  if (id === LANE.SLIDE && ctx.engine === 1) return 'GLIDE';
  if ((id === LANE.CTRL_A || id === LANE.CTRL_B) && ctx.machine === M.CC) return id === LANE.CTRL_A ? 'CC 1' : 'CC 2'; // 0.41
  return LANE_NAMES[id] ?? `lane ${id}`;
}

const signed = (v) => (v > 0 ? `+${v}` : String(v));
const HALVES = ['', '½', '1', '1½', '2', '2½', '3', '3½', '4'];

export function plaitsLabel(v) {
  const k = v <= 0 ? 0 : v % 32;
  const chord = PLAITS_CHORDS[Math.min(k, PLAITS_CHORDS.length - 1)];
  const i = Math.min(v <= 0 ? 0 : Math.floor(v / 32), 19);
  const inv = i % 4;
  const oct = Math.floor(i / 4);
  return chord + (inv ? ` inv${inv}` : '') + (oct ? (inv ? `+${oct}` : ` +${oct}oct`) : '');
}
// A zaq chord's voicing (0.47, zaq.c): type + 32 x (oct + 3 x voicing); a Plaits' its own
export const VOICINGS = ['close', 'auto', 'inv 1', 'inv 2', 'inv 3', 'open', 'wide'];
export const VOICINGS_SINCE = 47;
export function chordParts(v) {
  const x = v > 0 ? v : 0;
  const k = Math.floor(x / 32);
  const voicing = Math.floor(k / 3);
  return { type: (x % 32) % CHORDS.length, oct: k % 3, voicing: voicing < VOICINGS.length ? voicing : 0 };
}
export const chordValue = (type, oct = 0, voicing = 0) => type + 32 * (oct + 3 * voicing);
export function chordLabel(v) {
  const { type, oct, voicing } = chordParts(v);
  return CHORDS[type] + (oct === 1 ? ' -8va' : oct === 2 ? ' +8va' : '') + (type && voicing ? ` ${VOICINGS[voicing]}` : '');
}
// a Knights Sampler's REC: its note length + 1 (0 none) + 32 x its own delay (knights.c)
export function recParts(v) {
  const k = v & 31;
  return { len: k >= 1 && k <= NOTE_LENS.length ? k - 1 : -1, delay: (v - k) / 32 };
}

// A step's value in a lane: {t: short text, title, dim (the lane's resting value), glide}.
// ctx: {machine, engine}
export function laneCell(id, v, ctx = {}) {
  const knights = ctx.machine === M.KNIGHTS;
  const plaits = ctx.machine === M.PLAITS;
  switch (id) {
    case LANE.MUTE: return { t: v === 0 ? '·' : v === 1 ? '●' : GATE_VALUES[v] ?? String(v), title: GATE_VALUES[v] ?? String(v), dim: v === 0 };
    case LANE.GATE: return { t: String(v), title: `${v} ticks`, dim: v === 70 };
    case LANE.NOTE_LEN: {
      const t = noteLenLabel(v);
      return { t, title: v >= 0 && v < 16 ? t : `${t} 16ths (${noteLenTicks(v)} ticks)`, dim: v === 2 };
    }
    case LANE.DELAY: return { t: v ? signed(v) : '', title: `${signed(v)} ticks (120 a 16th)`, dim: !v };
    case LANE.SKIP: return { t: v ? 'skip' : '', title: v ? 'skipped' : 'plays', dim: !v };
    case LANE.RETRIG: {
      // 0.40: notes a step, a roll's length, its fade
      const r = retrigParts(v);
      if (r.notes === 1 && r.steps === 1 && !r.fade) return { t: '', title: 'one', dim: true };
      const t = `×${r.notes}` + (r.steps > 1 ? ` ${r.steps}st` : '') + (r.fade ? (r.fade > 0 ? ` ↗${r.fade}` : ` ↘${-r.fade}`) : '');
      const title = `${r.notes} a step` + (r.steps > 1 ? `, a roll over ${r.steps} steps` : '') +
        (r.fade ? `, fading ${r.fade > 0 ? 'in' : 'out'} ${Math.abs(r.fade)}` : '');
      return { t, title, dim: false };
    }
    case LANE.STEP_LEN: return { t: HALVES[v] ?? String(v), title: v ? `${HALVES[v] ?? v} step` : 'a whole step', dim: !v };
    case LANE.PITCH: {
      const t = knights ? (v - 60 > 0 ? `+${v - 60}` : String(v - 60)) : v >= 0 && v < 128 ? noteName(v) : String(v);
      return { t, title: knights ? `${t} semitones (${noteName(v)})` : `${t} (${v})`, dim: false };
    }
    case LANE.VELO: return { t: String(v), title: `velocity ${v}`, dim: v === 100 };
    case LANE.ACCENT: return { t: v ? '●' : '', title: v ? 'accent' : 'no accent', dim: !v };
    case LANE.SLIDE: return { t: v ? '⌒' : '', title: v ? (ctx.engine === 1 ? 'glides into the next' : 'slides into the next') : '', dim: !v, glide: !!v };
    case LANE.CHORD: {
      const t = plaits ? plaitsLabel(v) : v ? chordLabel(v) : '';
      return { t, title: t || 'no chord', dim: !v };
    }
    case 24: case 25: case 26: case 27: case 28: case 29: // a CC machine's CC 3-8 (0.41), as CTRL's
    case LANE.CTRL_A:
    case LANE.CTRL_B: {
      const glide = v >= 256;
      const base = v & 0xFF;
      if (base >= 128) return { t: '', title: 'off', dim: true };
      return { t: String(base) + (glide ? '↗' : ''), title: `${base}${glide ? ', glides to the next' : ''}`, dim: false, glide };
    }
    case LANE.REC: {
      if (!v) return { t: '', title: 'no record', dim: true };
      const r = recParts(v);
      if (r.len < 0) return { t: '', title: 'no record', dim: true };
      return { t: NOTE_LENS[r.len] + (r.delay ? signed(r.delay) : ''), title: `records ${NOTE_LENS[r.len]}${r.delay ? `, delay ${signed(r.delay)} ticks` : ''}`, dim: false };
    }
    default: return { t: String(v), title: String(v), dim: false };
  }
}

// ---------------------------------------------------------------- building lines (the demo, the mock, tests)

// An empty line as the firmware reads one: nothing held, default settings, no lanes.
export function emptyLine(unsaved = 0) {
  const b = new Uint8Array(LINE_SIZE).fill(0xFF);
  b.set([0, unsaved, 0, 16, 0, 0, 0, 0, 0, NONE, 0, 0, 0, 0], 0);
  b.fill(0, L.IDS, L.IDS + MAX_LANES);
  setLineTiming(b, NONE); // 0.51
  return b;
}
// Each lane's resting value (lanes.c): what a step holds that was never set.
export const LANE_DEFAULT = { 1: 0, 2: 70, 3: 2, 16: 60, 17: 100, 21: 128, 22: 128, 24: 128, 25: 128, 26: 128, 27: 128, 28: 128, 29: 128 };
// A line holding lanes: settings {engine, length, start, offset, step, direction, timing and amount
// (or shuffle, the byte up to 0.50), root, scale, unsaved, filled}, lanes [[id, values]] (up to 64
// values each; missing steps at the lane's default).
export function makeLine(set, lanes) {
  const b = new Uint8Array(LINE_SIZE).fill(0xFF);
  const length = set.length ?? 16;
  b.set([1, set.unsaved ? 1 : 0, set.engine ?? 0, length, set.start ?? 0, set.offset ?? 0, set.step ?? 0, set.direction ?? 0, set.shuffle ?? 0, set.root ?? NONE], 0);
  put16(b, L.SCALE, set.scale ?? 0);
  if (set.timing !== undefined) setLineTiming(b, set.timing, set.amount ?? 0);
  else setLine(b, 'shuffle', set.shuffle ?? 0);
  b[L.LANES] = lanes.length;
  b[L.FILLED] = set.filled ?? length;
  b.fill(0, L.IDS, L.IDS + MAX_LANES);
  lanes.slice(0, MAX_LANES).forEach(([id, values], k) => {
    b[L.IDS + k] = id;
    for (let i = 0; i < STEPS; i++) put16(b, laneAddr(k) + 2 * i, (values[i] ?? LANE_DEFAULT[id] ?? 0) & 0xFFFF);
  });
  return b;
}
