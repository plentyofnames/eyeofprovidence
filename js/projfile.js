// A project file (Name.rcproj): what the BCR32 holds as Rotary Club 0.48 reads it, the controller's
// 4 pages and the sequencer, as JSON with each image in base64. Either part may be left out.
//
//   { "rotaryClub": "project", "version": 1, "name": "…", "saved": "2026-12-02T21:10:00Z",
//     "firmware": "0.48",
//     "pages": <4096 bytes: the controller space>,
//     "sequencer": { "project": <768 bytes: space 4>, "arrangements": <4096 bytes: space 5>,
//                    "lines": { "<64·t + n>": <a line of space 6, its head and its lanes> } } }
//
// A line is kept up to its last lane (0x40 + 128 per lane); what's past it reads FF. Only lines
// that hold something are in it. The read-only bytes are kept as read; nothing uses them.

import * as Q from './seq.js';
import { SIZE as PAGES_SIZE } from './model.js';

export const EXT = '.rcproj';
export const KIND = 'project';
export const VERSION = 1;

const b64 = (b) => {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
const bytes = (s, what) => {
  if (typeof s !== 'string') throw new Error(`${what}: missing`);
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    throw new Error(`${what}: not base64`);
  }
};

// A line's bytes as kept: up to its last lane
export function trimLine(l) {
  const n = Math.min(l[Q.L.LANES], Q.MAX_LANES);
  return l.subarray(0, Q.LANES_AT + n * Q.LANE_SIZE);
}

// {name, fw: [major, minor], pages: Uint8Array | null, seq: {project, arrangements, lines: Map} | null}
// -> the file's text
export function encode({ name, fw = null, pages = null, seq = null, saved = new Date() }) {
  const o = { rotaryClub: KIND, version: VERSION, name, saved: saved.toISOString() };
  if (fw) o.firmware = `${fw[0]}.${fw[1]}`;
  if (pages) o.pages = b64(pages);
  if (seq) {
    const lines = {};
    for (const [i, l] of [...seq.lines].sort((a, b) => a[0] - b[0])) if (l[Q.L.HAS] === 1) lines[i] = b64(trimLine(l));
    o.sequencer = { project: b64(seq.project), arrangements: b64(seq.arrangements), lines };
  }
  return JSON.stringify(o, null, 1) + '\n';
}

// The file's text -> {name, saved, fw, pages, seq} as encode takes them (a line padded to its
// 0x800 bytes with FF). Throws with what's wrong.
export function decode(text) {
  let o;
  try {
    o = JSON.parse(text);
  } catch {
    throw new Error('not a project file (not JSON)');
  }
  if (!o || o.rotaryClub !== KIND) throw new Error('not a Rotary Club project');
  if (!(o.version <= VERSION)) throw new Error(`a newer project file (version ${o.version})`);
  const out = { name: String(o.name ?? ''), saved: o.saved ? new Date(o.saved) : null, fw: null, pages: null, seq: null };
  const fw = /^(\d+)\.(\d+)$/.exec(o.firmware ?? '');
  if (fw) out.fw = [Number(fw[1]), Number(fw[2])];
  if (o.pages != null) {
    out.pages = bytes(o.pages, 'pages');
    if (out.pages.length !== PAGES_SIZE) throw new Error(`pages: ${out.pages.length} bytes, not ${PAGES_SIZE}`);
  }
  if (o.sequencer != null) {
    const sq = o.sequencer;
    const project = bytes(sq.project, 'project');
    if (project.length !== Q.PROJ_SIZE || !Q.headOk(project)) throw new Error('sequencer: a project layout this editor doesn\'t know');
    const arrangements = bytes(sq.arrangements, 'arrangements');
    if (arrangements.length !== Q.ARRS_SIZE) throw new Error(`arrangements: ${arrangements.length} bytes, not ${Q.ARRS_SIZE}`);
    const lines = new Map();
    for (const [k, s] of Object.entries(sq.lines ?? {})) {
      const i = Number(k);
      if (!Number.isInteger(i) || i < 0 || i >= Q.TRACKS * Q.LINES) throw new Error(`line ${k}: no such line`);
      const b = bytes(s, `line ${k}`);
      if (b.length < Q.LANES_AT || b.length > Q.LANES_END || b[Q.L.HAS] !== 1) throw new Error(`line ${k}: not a line`);
      const l = new Uint8Array(Q.LINE_SIZE).fill(0xFF);
      l.set(b);
      lines.set(i, l);
    }
    out.seq = { project, arrangements, lines };
  }
  if (!out.pages && !out.seq) throw new Error('an empty project file');
  return out;
}

// What a project holds, in a few words: "pages · 4 tracks · 12 lines · 3 arrangements"
export function summary(p) {
  const parts = [];
  if (p.pages) parts.push('pages');
  if (p.seq) {
    const tracks = Array.from({ length: Q.TRACKS }, (_, t) => Q.readTrack(p.seq.project, t)).filter((tr) => tr.machine !== Q.M.OFF).length;
    let arrs = 0;
    for (let a = 0; a < Q.ARRS; a++) if (p.seq.arrangements[Q.arrAddr(a)] === 1) arrs++;
    const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    parts.push(pl(tracks, 'track'), pl(p.seq.lines.size, 'line'), pl(arrs, 'arrangement'));
  }
  return parts.join(' · ');
}

// A name as a file name: what a Mac or Windows refuses taken out
export function fileName(name) {
  const base = String(name).replace(/[\\/:*?"<>|\x00-\x1F]/g, '').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 80);
  return (base || 'Untitled') + EXT;
}
export const nameOf = (file) => file.replace(/\.rcproj$/i, '');
