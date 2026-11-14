// The sequencer as the editor holds it (spaces 4-6, seq.js): the project, the arrangements and
// the lines read so far, each with what the BCR32 holds as its baseline. Edits pile up here
// (collect, then Send): Send writes the changed fields (seqChunks), Read reads again and keeps
// the fields edited here, Discard goes back to the baseline. History covers the bytes through
// regions(), keyed past the controller image's 4 KB.

import * as Q from './seq.js';

export const KEY = { PROJ: 0x10000, ARRS: 0x20000, LINE: 0x100000 };
const LINE_KEY_SIZE = 16; // a line's bytes an edit can touch: its settings, in the head's first 16

export class Region {
  // span: the bytes an edit can change, from the start (a line: its head)
  constructor(space, size, base = 0, span = size) {
    this.space = space;
    this.base = base; // its first byte's address in the space
    this.span = span;
    this.img = new Uint8Array(size).fill(0xFF); // never replaced: History keeps a reference
    this.dev = null; // what the BCR32 holds, as last read (or written)
  }

  get loaded() {
    return !!this.dev;
  }

  // A read of data at off: the BCR32's bytes, except the fields edited here (they differ from
  // what it held before), which stay as changes to send. Returns how many bytes were kept.
  fromDevice(off, data) {
    if (!this.dev) this.dev = Uint8Array.from(this.img);
    const end = off + data.length;
    const keep = new Uint8Array(data.length);
    for (let i = off; i < end;) {
      const f = Q.fieldAt(this.space, this.base + i);
      const s = f.start - this.base;
      const edited = f.kind === 'rw' && Q.changedRange(this.img, this.dev, s, f.size);
      for (let k = Math.max(s, off); k < Math.min(s + f.size, end); k++) keep[k - off] = edited ? 1 : 0;
      i = s + f.size;
    }
    let kept = 0;
    for (let k = 0; k < data.length; k++) {
      this.dev[off + k] = data[k];
      if (keep[k]) kept += this.img[off + k] !== data[k] ? 1 : 0;
      else this.img[off + k] = data[k];
    }
    return kept;
  }

  // A WRITE answered 0: the BCR32 holds these bytes now (a read back says what it took).
  written(off, data) {
    this.dev?.set(data, off);
  }

  chunks() {
    return this.dev ? Q.seqChunks(this.space, this.img.subarray(0, this.span), this.dev.subarray(0, this.span), { base: this.base }) : [];
  }
  dirtyBytes() {
    return this.dev ? Q.changedBytes(this.space, this.img.subarray(0, this.span), this.dev.subarray(0, this.span), this.base) : 0;
  }
  changed(off, n = 1) {
    return Q.changedRange(this.img, this.dev, off, n);
  }
  revert() {
    if (this.dev) this.img.set(this.dev);
  }
}

export class SeqStore {
  constructor() {
    this.proj = new Region(Q.SP.PROJECT, Q.PROJ_SIZE);
    this.arrs = new Region(Q.SP.ARRS, Q.ARRS_SIZE);
    this.lines = new Map(); // line index (64 t + n) -> Region, with .heads and .lanes read
    this.tracks = new Map(); // t -> 'read' | 'stale': its 64 line heads
  }

  get loaded() {
    return this.proj.loaded;
  }

  line(t, n) {
    const i = Q.lineIndex(t, n);
    let r = this.lines.get(i);
    if (!r) {
      r = new Region(Q.SP.LINES, Q.LINE_SIZE, Q.LINE_SIZE * i, Q.HEAD_SIZE);
      Object.assign(r, { index: i, t, n, head: false, lanes: false, stale: false, lanesStale: false });
      this.lines.set(i, r);
    }
    return r;
  }
  peek(t, n) {
    return this.lines.get(Q.lineIndex(t, n)) ?? null;
  }

  // a track's line heads: read, stale (the unit changed something since), or not read
  trackState(t) {
    return this.tracks.get(t) ?? null;
  }
  // The unit changed something (a 37, a Read): what was read is to read again when shown.
  staleAll() {
    for (const t of this.tracks.keys()) this.tracks.set(t, 'stale');
    for (const r of this.lines.values()) r.stale = r.lanesStale = true;
  }

  regions() {
    const out = [[KEY.PROJ, this.proj.img], [KEY.ARRS, this.arrs.img]];
    for (const r of this.lines.values()) out.push([KEY.LINE + LINE_KEY_SIZE * r.index, r.img.subarray(0, LINE_KEY_SIZE)]);
    return out;
  }
  // Where a history key points: {space, off} and for a line {t, n}
  static locate(key) {
    if (key >= KEY.LINE) {
      const i = Math.floor((key - KEY.LINE) / LINE_KEY_SIZE);
      return { space: Q.SP.LINES, off: (key - KEY.LINE) % LINE_KEY_SIZE, t: Math.floor(i / Q.LINES), n: i % Q.LINES };
    }
    if (key >= KEY.ARRS) return { space: Q.SP.ARRS, off: key - KEY.ARRS, a: Math.floor((key - KEY.ARRS) / Q.ARR_SIZE) };
    if (key >= KEY.PROJ) {
      const off = key - KEY.PROJ;
      return { space: Q.SP.PROJECT, off, t: off >= Q.TRACK_AT ? Math.floor((off - Q.TRACK_AT) / Q.TRACK_SIZE) : undefined };
    }
    return null;
  }

  all() {
    return [this.proj, this.arrs, ...[...this.lines.values()].sort((a, b) => a.index - b.index)];
  }
  // Every WRITE Send makes: {space, addr, off, data, region}
  chunks() {
    return this.all().flatMap((r) => r.chunks().map((c) => ({ ...c, space: r.space, region: r })));
  }
  dirtyBytes() {
    return this.all().reduce((n, r) => n + r.dirtyBytes(), 0);
  }
  revertAll() {
    for (const r of this.all()) r.revert();
  }

  // What waits to be sent, in words: "tempo, 2 tracks, 1 line, 1 arrangement"
  summary() {
    const p = this.proj;
    let project = false;
    const tracks = new Set();
    for (let off = 0; off < Q.TRACK_AT; off++) if (Q.writable(Q.SP.PROJECT, off) && p.changed(off)) project = true;
    for (let t = 0; t < Q.TRACKS; t++) if (p.changed(Q.trackAddr(t), Q.TRACK_SIZE)) tracks.add(t);
    let arrs = 0;
    for (let a = 0; a < Q.ARRS; a++) if (this.arrs.changed(Q.arrAddr(a), Q.ARR_SIZE)) arrs++;
    let lines = 0;
    for (const r of this.lines.values()) if (r.changed(0, Q.HEAD_SIZE)) lines++;
    const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    return [project && 'project', tracks.size && pl(tracks.size, 'track'), lines && pl(lines, 'line'), arrs && pl(arrs, 'arrangement')].filter(Boolean).join(', ');
  }

  trackDirty(t) {
    if (this.proj.changed(Q.trackAddr(t), Q.TRACK_SIZE)) return true;
    for (const r of this.lines.values()) if (r.t === t && r.changed(0, Q.HEAD_SIZE)) return true;
    return false;
  }
  projectDirty() {
    for (let off = 0; off < Q.TRACK_AT; off++) if (Q.writable(Q.SP.PROJECT, off) && this.proj.changed(off)) return true;
    return false;
  }
  tracksDirty() {
    for (let t = 0; t < Q.TRACKS; t++) if (this.trackDirty(t)) return true;
    return false;
  }
  arrDirty(a) {
    return this.arrs.changed(Q.arrAddr(a), Q.ARR_SIZE);
  }
}
