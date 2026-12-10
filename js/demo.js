// Demo data, generated here so no device data ships with the editor:
//  - fakeNightShiftEc4(): an EC4 EEPROM with setup 15 as Night Shift writes it (setup.js): three
//    FH-2 pages (VOI1, LFO1, CLK) with the sync header and tables A, B, C, groups 4-16 blank.
//  - demoImage(): a BCR32 controller image: those pages imported, plus other knobs (a TD-3, a
//    Rytm) and keys, and an empty page 4.

import * as E from './ec4/model.js';
import * as M from './model.js';
import { applyImport, EC4, EC4_SETUP } from './import.js';
import * as Q from './seq.js';
import { SeqUnit, freshProject, freshArrs } from './seqmock.js';

const CH = 15; // Night Shift's pages channel: 16
const DEAD = { type: E.T.CCR1, channel: CH, number: 119, mode: 3, scale: 0, lower: 0, upper: 127, name: '    ' };
const PUSH_OFF = { type: E.PT.OFF, channel: 0, mode: 0, number: 0, display: 0, lower: 0, upper: 0 };

// knob: [name, kind, cc, sync] with kind 'u7' (CCAb), 'u14' (CCAh), 'rel' (CCR1); sync: [a, b0, b1, c]
const PAGES = [
  {
    name: 'VOI1',
    knobs: [
      ['ATK', 'u7', 20, [0x1000 | 0x140, 0xFF, 0xFF, 0x01]], ['DEC', 'u7', 21, [0x1000 | 0x141, 0xFF, 0xFF, 0x01]],
      ['SUS', 'u7', 22, [0x1000 | 0x142, 0xFF, 0xFF, 0x0C]], ['REL', 'u7', 23, [0x1000 | 0x143, 0xFF, 0xFF, 0x01]],
      ['ARP', 'u7', 24, [0x1000 | 0x150, 0xFF, 0xFF, 0x20]], ['ARNG', 'u7', 25, [0x2000 | 0x151, 0x03, 0x01, 0x05]],
      ['LTCH', 'u7', 26, [0x2000 | 0x152, 0x02, 0x00, 0x03]], ['GLID', 'u7', 27, [0x1000 | 0x153, 0xFF, 0xFF, 0x02]],
      ['LEVL', 'u14', 1, [0x0000 | 0x024, 0xFF, 0xFF, 0x18]], ['TRNS', 'u7', 28, [0x1000 | 0x154, 0xFF, 0xFF, 0x08]],
    ],
    pushes: { 4: 90, 5: 91 }, // arp add, arp remove: CC while held
  },
  {
    name: 'LFO1',
    knobs: [
      ['RATE', 'u14', 2, [0x0000 | 0x0A4, 0xFF, 0xFF, 0x1E]], ['DPTH', 'u14', 3, [0x0000 | 0x0A6, 0xFF, 0xFF, 0x1D]],
      ['SINE', 'u7', 30, [0x1000 | 0x0B0, 0xFF, 0xFF, 0x0C]], ['SAW', 'u7', 31, [0x1000 | 0x0B1, 0xFF, 0xFF, 0x0B]],
      ['PHAS', 'u7', 33, [0x1000 | 0x0B2, 0xFF, 0xFF, 0x06]], ['SYNC', 'u7', 34, [0x1000 | 0x0B3, 0xFF, 0xFF, 0x10]],
      ['MULT', 'u7', 35, [0x1000 | 0x0B4, 0xFF, 0xFF, 0x04]], ['NUDG', 'rel', 36, null],
    ],
    pushes: {},
  },
  {
    name: 'CLK',
    knobs: [
      ['TEMP', 'u7', 40, [0x3000 | 0x010, 60, 0, 0x07]], ['SWNG', 'u7', 41, [0x1000 | 0x014, 0xFF, 0xFF, 0x02]],
      ['STYP', 'u7', 42, [0x2000 | 0x015, 0x03, 0x00, 0x21]], ['PULS', 'u7', 43, [0x2000 | 0x200, 0x21, 0x00, 0x01]],
      ['STEP', 'u7', 44, [0x2000 | 0x201, 0x61, 0x00, 0x01]],
    ],
    pushes: { 0: 95, 1: 96 }, // tempo -0.1, +0.1
  },
];

function setCell(img, g, i, e, p) {
  const s = EC4_SETUP;
  for (const f of ['type', 'scale', 'channel', 'number', 'mode', 'lower', 'upper', 'name']) E.setEncoder(img, s, g, i, f, e[f]);
  E.setEncoder(img, s, g, i, 'numberHigh', 0);
  if (i < 15) E.setEncoder(img, s, g, i, 'link', 0);
  for (const f of ['type', 'channel', 'mode', 'number', 'display', 'lower', 'upper']) E.setPush(img, s, g, i, f, p[f]);
  if (i < 15) E.setPush(img, s, g, i, 'link', 0);
}

export function fakeNightShiftEc4() {
  const img = new Uint8Array(E.SIZE).fill(0xFF);
  const s = EC4_SETUP;
  E.writeName(img, E.setupNameAddr(s), 'FH-2');
  img.set([0x46, 0x48, 0x32, 2, s, 8, 1, 16], EC4.SYNC_HEADER); // format 2, setup 15, dump 8, USB, PC ch 16
  for (let g = 0; g < 16; g++) {
    const page = PAGES[g];
    E.writeName(img, E.groupNameAddr(s, g), page ? page.name : '    ');
    for (let i = 0; i < 16; i++) {
      const k = page?.knobs[i];
      let e = DEAD;
      if (k) {
        const [name, kind, cc] = k;
        e = kind === 'u14' ? { type: E.T.CCAH, channel: CH, number: cc, mode: 5, scale: 3, lower: 0, upper: E.HIRES_MAX, name }
          : kind === 'rel' ? { type: E.T.CCR1, channel: CH, number: cc, mode: 4, scale: 1, lower: 0, upper: 127, name }
          : { type: E.T.CCAB, channel: CH, number: cc, mode: 4, scale: name === 'LTCH' ? 7 : 1, lower: 0, upper: 127, name };
      }
      const pcc = page?.pushes[i];
      const p = pcc ? { type: E.PT.CC, channel: CH, mode: 0, number: pcc, display: 1, lower: 0, upper: 127 } : PUSH_OFF;
      setCell(img, g, i, e, p);
      const sy = k?.[3];
      img.set(sy ? [sy[0] >> 8, sy[0] & 0xFF] : [0xFF, 0xFF], EC4.TA + 32 * g + 2 * i);
      img.set(sy ? [sy[1], sy[2]] : [0xFF, 0xFF], EC4.TB + 32 * g + 2 * i);
      img[EC4.TC + 16 * g + i] = sy ? sy[3] : 0xFF;
    }
  }
  return img;
}

// knobs: [name, cc] in a row of the right half (columns 5-8) or a whole row
function knob(img, p, c, name, { type = M.T.CCAB, channel = 0, cc = 0, scale = 1, mode = 4 } = {}) {
  M.setEncoder(img, p, c, 'type', type);
  for (const [f, v] of [['channel', channel], ['number', cc], ['scale', scale], ['mode', mode], ['lower', 0], ['upper', type === M.T.CCAH ? M.HIRES_MAX : 127], ['link', 0], ['numberHigh', 0]]) {
    M.setEncoder(img, p, c, f, v);
  }
  M.setName(img, p, c, name);
  M.setPush(img, p, c, 'type', M.PT.OFF);
}

export function demoImage() {
  const img = M.blankImage();
  M.ensureHeader(img);
  applyImport(img, { img: fakeNightShiftEc4(), hasTables: true, hasTableC: true }, [0, 1, 2]);
  // page 2, right half: a TD-3 on channel 2
  const td3 = [['CUT', 74], ['RES', 71], ['ENV', 12], ['DEC', 75], ['ACC', 16], ['TUNE', 104], ['DIST', 17], ['VOL', 7]];
  td3.forEach(([n, cc], k) => knob(img, 1, (k >> 2) * 8 + 4 + (k & 3), n, { channel: 1, cc }));
  // page 3: a Rytm, track levels on channels 1-8, then filter and decay
  M.writeName(img, M.pageNameAddr(2), 'RYTM');
  for (let t = 0; t < 8; t++) {
    knob(img, 2, t, `LV${t + 1}`, { channel: t, cc: 95 });
    knob(img, 2, 8 + t, `FLT${t + 1}`, { channel: t, cc: 74 });
    knob(img, 2, 16 + t, `DEC${t + 1}`, { channel: t, cc: 80 });
  }
  knob(img, 2, 24, 'PERF', { channel: 9, cc: 35 });
  knob(img, 2, 25, 'SCNE', { channel: 9, cc: 92, type: M.T.CCR1 });
  // page 3's keys play the Rytm's pads (notes 36-47 on channel 10), toggles on 13-14
  for (let j = 0; j < 12; j++) {
    const c = M.keyCell(j);
    M.setPush(img, 2, c, 'type', M.PT.NOTE);
    M.setPush(img, 2, c, 'channel', 9);
    M.setPush(img, 2, c, 'number', 36 + j);
    M.setName(img, 2, c, `PD${j + 1}`);
  }
  for (const [j, cc, n] of [[12, 110, 'MUTE'], [13, 111, 'FILL']]) {
    const c = M.keyCell(j);
    M.setPush(img, 2, c, 'type', M.PT.CC);
    M.setPush(img, 2, c, 'channel', 9);
    M.setPush(img, 2, c, 'number', cc);
    M.setPush(img, 2, c, 'mode', 1);
    M.setName(img, 2, c, n);
  }
  M.setOutputs(img, 2, 2); // the Rytm on DIN OUT A only
  // keys 15-16 of pages 1-3: the previous and next page
  for (let p = 0; p < 3; p++) {
    for (const [j, to] of [[14, (p + 3) % 4], [15, (p + 1) % 4]]) {
      const c = M.keyCell(j);
      M.setPush(img, p, c, 'type', M.PT.GRP);
      M.setPush(img, p, c, 'channel', to);
      M.setName(img, p, c, `PG${to + 1}`);
    }
  }
  return img;
}

// ---------------------------------------------------------------- the demo's sequencer (spaces 4-6)

// A small project for the demo BCR32 (0.41): an M303 acid line with slides and accents on track 1
// (three lines, a chain over the first two), a Generic chord line on track 2, a Knights Sampler on
// track 3 recording on its first step, Plaits Chords on track 4 (muted), a CC machine on track 5
// (0.41 on: left off for an older fw), tracks 6-16 off as a fresh unit has them; three
// arrangements; the jacks on tracks 1 and 3.
export function demoSequencer(fw = [0, 41]) {
  const cc = Q.fwHas(fw, 41);
  const p = freshProject();
  Q.setProject(p, 'tempo', 12400);
  Q.setProject(p, 'shuffle', 4);
  Q.setProject(p, 'pcIn', 2);
  Q.setProject(p, 'pcCh', 9);
  Q.setProject(p, 'scale', Q.SCALES[2].mask); // minor
  Q.setProject(p, 'root', 9); // A
  Q.setProject(p, 'reset', 64);
  Q.setJack(p, 0, 0, 1); // CV 1: track 1's pitch, 0-10 V
  Q.setJack(p, 1, 0, 4); // CV 2: its CTRL α
  Q.setJack(p, 2, 2, 3); // CV 3: track 3's velocity gate
  Q.setJack(p, 4, 0, 1); // Gate 1: track 1's gate
  Q.setJack(p, 5, 0, 4); // Gate 2: its slide
  Q.setJack(p, 6, 2, 3); // Gate 3: track 3's record
  Q.setJackHigh(p, 0, true);
  const track = (t, fields) => Object.entries(fields).forEach(([k, v]) => Q.setTrack(p, t, k, v));
  track(0, { machine: Q.M.M303, chain: [0, 1] });
  track(1, { machine: Q.M.GENERIC, output: 1, aType: 1, aCc: 1, bType: 0 });
  track(2, { machine: Q.M.KNIGHTS, aCc: 16, bCc: 17 });
  track(3, { machine: Q.M.PLAITS, aType: 0, bType: 0, chordTrim: -2, timbreTrim: 3, muted: 1 });
  if (cc) {
    track(4, { machine: Q.M.CC, channel: 5, aType: 1, aCc: 74, bType: 1, bCc: 71 });
    Q.setCcSender(p, 4, 4, 4, 0); // its CC 5: pitch bend
  }

  const L = Q.LANE;
  const lines = new Map();
  const put = (t, n, set, lanes) => lines.set(Q.lineIndex(t, n), Q.makeLine(set, lanes));
  const on = (steps, n = 16) => Array.from({ length: n }, (_, i) => (steps.includes(i) ? 1 : 0));
  // track 1, the M303: A minor, slides into the next note, accents on the downbeats
  const acid = [45, 45, 57, 45, 48, 45, 55, 52, 45, 57, 45, 50, 52, 45, 60, 55];
  const plays = acid.map((_, i) => (i === 3 || i === 9 ? 0 : 1));
  const accent = on([0, 4, 7, 8, 12, 14]);
  const slide = on([1, 5, 10, 13]);
  const gate = acid.map((_, i) => (slide[i] ? 119 : i % 4 === 2 ? 40 : 70));
  const cutoff = acid.map((_, i) => 40 + 5 * i + (i === 7 ? 256 : 0)); // step 8 glides
  put(0, 0, { engine: 0 }, [[L.MUTE, plays], [L.GATE, gate], [L.PITCH, acid], [L.ACCENT, accent], [L.SLIDE, slide], [L.CTRL_A, cutoff]]);
  put(0, 1, { engine: 0, unsaved: 1 }, [[L.MUTE, plays.map((x, i) => (i === 3 ? 1 : x))], [L.GATE, gate], [L.PITCH, acid.map((x, i) => (i >= 8 ? x + 5 : x))],
    [L.ACCENT, accent.map((x, i) => (i === 2 ? 1 : x))], [L.SLIDE, on([1, 6, 10, 11])], [L.CTRL_A, cutoff]]);
  const long = [...acid, ...acid.map((x, i) => (i % 2 ? x + 12 : x))];
  put(0, 2, { engine: 0, length: 32, direction: 4 }, [[L.MUTE, [...plays, ...plays]], [L.GATE, [...gate, ...gate]], [L.PITCH, long],
    [L.ACCENT, [...accent, ...accent.map((x) => 1 - x)]], [L.SLIDE, [...slide, ...on([3, 7, 11, 15])]]]);
  // track 2, Generic: four chords a bar, a stab line on T1-2
  const chordAt = { 0: [57, 7, 96], 4: [53, 11, 80], 8: [60, 2, 90], 12: [55, 9 + 64, 100] }; // Am7, Fmaj7, C, G7 +8va
  const at = (k, d) => Array.from({ length: 16 }, (_, i) => (chordAt[i] ? chordAt[i][k] : d));
  put(1, 0, { engine: 1 }, [[L.MUTE, on([0, 4, 8, 12])], [L.NOTE_LEN, at(0, 2).map((_, i) => (chordAt[i] ? 8 : 2))], [L.PITCH, at(0, 60)], [L.VELO, at(2, 100)], [L.CHORD, at(1, 0)]]);
  put(1, 1, { engine: 1, length: 8, ...(Q.fwHas(fw, 51) ? { timing: 2, amount: 1400 } : { shuffle: 9 }) }, [[L.MUTE, on([1, 3, 6], 8)], [L.NOTE_LEN, new Array(8).fill(4)], [L.PITCH, [57, 57, 57, 60, 57, 57, 64, 57]], [L.VELO, new Array(8).fill(110)], [L.CHORD, new Array(8).fill(1)]]);
  // track 3, the Knights Sampler: records a bar on step 1, plays slices of it
  const kn = { 0: [60, 100, 0], 3: [67, 80, 32], 6: [55, 90, 64], 8: [72, 127, 96], 11: [60, 70, 48 + 256], 14: [63, 100, 112] };
  const k3 = (k, d) => Array.from({ length: 16 }, (_, i) => (kn[i] ? kn[i][k] : d));
  put(2, 0, { engine: 1 }, [[L.MUTE, on(Object.keys(kn).map(Number))], [L.NOTE_LEN, new Array(16).fill(4)], [L.PITCH, k3(0, 60)], [L.VELO, k3(1, 100)],
    [L.REC, on([0]).map((x) => (x ? 12 + 1 : 0))], [L.CTRL_A, k3(2, 128)], [L.DELAY, on([0]).map((x) => (x ? -3 : 0))]]);
  // track 4, Plaits Chords: m, m7 inv1, M7, M inv2
  const pc = { 0: [57, 3], 4: [57, 4 + 32], 8: [53, 9], 12: [55, 10 + 64] };
  const p4 = (k, d) => Array.from({ length: 16 }, (_, i) => (pc[i] ? pc[i][k] : d));
  put(3, 0, { engine: 1 }, [[L.MUTE, on([0, 4, 8, 12])], [L.NOTE_LEN, new Array(16).fill(8)], [L.PITCH, p4(0, 60)], [L.CHORD, p4(1, 0)]]);
  // track 5, the CC machine: a filter sweep that glides, resonance on the beats, a bend now and then
  const sweep = Array.from({ length: 16 }, (_, i) => 20 + 6 * i + (i % 4 === 3 ? 256 : 0));
  const reso = Array.from({ length: 16 }, (_, i) => (i % 4 === 0 ? 100 : 128));
  const bend = Array.from({ length: 16 }, (_, i) => (i === 6 ? 96 : i === 7 ? 64 : 128));
  if (cc) put(4, 0, { engine: 2 }, [[L.MUTE, new Array(16).fill(1)], [L.CTRL_A, sweep], [L.CTRL_B, reso], [26, bend], [L.DELAY, new Array(16).fill(0)]]);

  const arrs = freshArrs();
  const arr = (a, f, parts) => {
    Q.setArr(arrs, a, 'used', 1);
    Q.setArr(arrs, a, 'ownTempo', f.tempo ? 1 : 0);
    Q.setArr(arrs, a, 'tempo', f.tempo ?? 12400);
    Q.setArr(arrs, a, 'set', 0);
    Q.setArr(arrs, a, 'mutes', 0);
    parts.forEach((x, t) => x && Q.setArrTrack(arrs, a, t, { sets: 1, ...x }));
  };
  arr(0, {}, [{ line: 0, chain: [0, 1] }, { line: 0 }, { line: 0 }, { line: 0, muted: 1 }]);
  arr(1, { tempo: 12800 }, [{ line: 2 }, { line: 1 }, { line: 0, muted: 1 }]);
  arr(2, {}, [{ line: 1 }]);
  p[Q.P.ARR_LAST] = 0;
  const unit = new SeqUnit({ fw, proj: p, arrs, lines });
  unit._tempoNow();
  return unit;
}
