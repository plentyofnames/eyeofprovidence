// The sequencer as the editor holds it (spaces 4-6, seq.js): the project, the arrangements and
// the lines read so far, each with what the BCR32 holds as its baseline. Edits pile up here
// (collect, then Send): Send writes the changed fields (seqChunks), Read reads again and keeps
// the fields edited here, Discard goes back to the baseline. History covers the bytes through
// regions(), keyed past the controller image's 4 KB. The reads and Send take a Device (device.js).

import * as Q from './seq.js';

export const KEY = { PROJ: 0x10000, ARRS: 0x20000, LINE: 0x100000 };
const LINE_KEY_SIZE = Q.LINE_SIZE; // a line's bytes an edit can touch: its settings, and its steps from 0.46
const OWN_ECHO_MS = 2000; // a 37 this soon after the editor's own Send is its echo (at most one a second)
// A line to make again on Send (0.48): the engine its new self has, in a byte no READ fills (past
// the lanes), FF for none. Emptied first, then made as a line made here (a project from a file whose
// track plays another machine there).
export const REMAKE = Q.LINE_SIZE - 1;
// A line put here whole over one the unit holds (putLine, a project opened): 1, else FF. Its steps
// are all the editor's, so where Send lengthens it on the unit they're written over the steps the
// unit repeats there (Region.repeated). Like REMAKE, a byte no READ fills and Send doesn't write.
export const OVER = Q.LINE_SIZE - 2;
const EMPTY_STEPS = new Uint8Array(Q.LINE_SIZE - Q.LANES_AT).fill(0xFF); // what an empty line's steps read
const clearChunk = (r) => ({ off: 0, addr: r.base, data: Uint8Array.of(0) });
// What WRITE c does to a line's steps on the unit, d its baseline: a LENGTH longer than the steps
// it holds (filled, at least the old length) repeats those, counted from the line's start as it
// was (lanes.c line_set_length, SEQ LEN on the unit). {f, n, s0} for Region.repeated, or null.
function seqLen(d, c) {
  if (c.space !== Q.SP.LINES || d?.[Q.L.HAS] !== 1) return null;
  const k = Q.L.LENGTH - c.off;
  if (k < 0 || k >= c.data.length) return null;
  const n = c.data[k];
  if (n < 1 || n > Q.STEPS || n === d[Q.L.LENGTH]) return null;
  return { f: Math.min(Math.max(d[Q.L.FILLED], d[Q.L.LENGTH]), Q.STEPS), n, s0: d[Q.L.START] % Q.STEPS };
}

export class Region {
  // span: the bytes an edit can change, from the start (a line: its head); ctx: the store's {fw}
  constructor(space, size, base = 0, span = size, ctx = { fw: null }) {
    this.space = space;
    this.base = base; // its first byte's address in the space
    this.span = span;
    this.ctx = ctx;
    this.img = new Uint8Array(size).fill(0xFF); // never replaced: History keeps a reference
    this.dev = null; // what the BCR32 holds, as last read (or written)
    this.conn = null; // what it held when the editor connected (as first read or written since)
  }

  get loaded() {
    return !!this.dev;
  }

  // A read of data at off: the BCR32's bytes, except the fields edited here (they differ from
  // what it held before), which stay as changes to send; of a mask (the jacks' levels, the tracks
  // an arrangement sets or mutes) only the bits edited here. A field the unit's firmware doesn't
  // have isn't kept. Returns how many bytes differ from the unit's now.
  fromDevice(off, data) {
    if (!this.dev) this.dev = Uint8Array.from(this.img);
    if (this.made && this.img[Q.L.HAS] === 1 && this.dev[Q.L.HAS] !== 1 && !(off === 0 && data[0] === 1)) {
      // a line made here, still empty on the unit (0.46): what the unit holds noted, the line kept
      this.dev.set(data, off);
      this.conn ??= Uint8Array.from(this.dev);
      return data.length;
    }
    const end = off + data.length;
    const keep = new Uint8Array(data.length); // the bits kept, a byte at a time
    for (let i = off; i < end;) {
      const f = Q.fieldAt(this.space, this.base + i);
      const s = f.start - this.base;
      if (f.kind === 'rw' && Q.fwHas(this.ctx.fw, f.since) && Q.changedRange(this.img, this.dev, s, f.size)) {
        for (let k = Math.max(s, off); k < Math.min(s + f.size, end); k++) keep[k - off] = f.bits ? this.img[k] ^ this.dev[k] : 0xFF;
      }
      i = s + f.size;
    }
    let kept = 0;
    for (let k = 0; k < data.length; k++) {
      this.dev[off + k] = data[k];
      this.img[off + k] = (data[k] & ~keep[k]) | (this.img[off + k] & keep[k]);
      if (this.img[off + k] !== data[k]) kept++;
    }
    this.conn ??= Uint8Array.from(this.dev);
    return kept;
  }

  // A WRITE answered 0: the BCR32 holds these bytes now (a read back says what it took).
  written(off, data) {
    if (!this.dev) return;
    this.conn ??= Uint8Array.from(this.dev);
    this.dev.set(data, off);
  }
  // A WRITE lengthened the line on the unit (seqLen): the steps it held repeat into the new ones
  // there, and so in the baseline. Here they do too where a step wasn't edited (as SEQ LEN on the
  // unit), except in a line put here whole (OVER): its steps are written over them.
  repeated({ f, n, s0 }) {
    const d = this.dev;
    if (f && n > f) {
      const own = this.img[OVER] === 1;
      for (let k = 0; k < Math.min(d[Q.L.LANES], Q.MAX_LANES); k++) {
        const at = (i) => Q.laneAddr(k) + 2 * ((s0 + i) % Q.STEPS);
        for (let i = f; i < n; i++) {
          const a = at(i);
          const b = at(i % f);
          if (!own && this.img[a] === d[a] && this.img[a + 1] === d[a + 1]) this.img.set(d.subarray(b, b + 2), a);
          d.copyWithin(a, b, b + 2);
        }
      }
    }
    d[Q.L.FILLED] = Math.max(f, n);
  }

  chunks() {
    if (!this.dev || !Q.changedRange(this.img, this.dev, 0, this.span)) return [];
    if (this.space === Q.SP.LINES && this.dev[Q.L.HAS] === 1 && Q.fwHas(this.ctx.fw, 48)) {
      // emptied here, or to make again with another engine (0.48): byte 0 alone, the rest goes with it
      if (this.img[Q.L.HAS] === 0) return [clearChunk(this)];
      if (this.img[REMAKE] !== Q.NONE && this.img[REMAKE] !== this.dev[Q.L.ENGINE]) return [clearChunk(this)];
    }
    return Q.seqChunks(this.space, this.img.subarray(0, this.span), this.dev.subarray(0, this.span), { base: this.base, fw: this.ctx.fw });
  }
  // What Send would write here, in bytes
  dirtyBytes() {
    return this.chunks().reduce((n, c) => n + c.data.length, 0);
  }
  changed(off, n = 1) {
    return Q.changedRange(this.img, this.dev, off, n);
  }
  revert() {
    if (this.dev) this.img.set(this.dev);
  }
  // Its writable fields set as `from` holds them; with test, only whether they differ
  writableFrom(from, test = false) {
    for (let i = 0; i < this.span;) {
      const f = Q.fieldAt(this.space, this.base + i);
      const s = f.start - this.base;
      if (f.kind === 'rw' && Q.fwHas(this.ctx.fw, f.since)) {
        if (test && Q.changedRange(this.img, from, s, f.size)) return true;
        if (!test) this.img.set(from.subarray(s, s + f.size), s);
      }
      i = s + f.size;
    }
    return false;
  }
}

export class SeqStore {
  constructor() {
    this.ctx = { fw: null };
    this.proj = new Region(Q.SP.PROJECT, Q.PROJ_SIZE, 0, Q.PROJ_SIZE, this.ctx);
    this.arrs = new Region(Q.SP.ARRS, Q.ARRS_SIZE, 0, Q.ARRS_SIZE, this.ctx);
    this.lines = new Map(); // line index (64 t + n) -> Region, with .heads and .lanes read
    this.tracks = new Map(); // t -> its 64 line heads: 'read', 'stale' (changed on the unit) or 'reread' (a Read)
    this.readOnly = false; // space 4's head isn't the layout this editor knows (seq.js headOk)
    this.ownUntil = 0; // a 37 before then is the echo of the editor's own Send
    this.whole = false; // everything the unit holds read (readEverything) since it connected
  }

  // The firmware of the unit read last, [major, minor]: what it lacks is neither shown nor sent.
  get fw() {
    return this.ctx.fw;
  }
  set fw(v) {
    this.ctx.fw = v;
  }

  get loaded() {
    return this.proj.loaded;
  }

  // A new link: what the unit holds is "as connected" again, as read from now on.
  connected(fw) {
    this.fw = fw;
    this.whole = false;
    for (const r of this.all()) r.conn = null;
  }

  line(t, n) {
    const i = Q.lineIndex(t, n);
    let r = this.lines.get(i);
    if (!r) {
      r = new Region(Q.SP.LINES, Q.LINE_SIZE, Q.LINE_SIZE * i, Q.LINE_SIZE, this.ctx);
      Object.assign(r, { index: i, t, n, head: false, lanes: false, stale: false, lanesStale: false });
      this.lines.set(i, r);
    }
    return r;
  }
  peek(t, n) {
    return Number.isInteger(n) && n >= 0 && n < Q.LINES ? this.lines.get(Q.lineIndex(t, n)) ?? null : null;
  }

  // a track's line heads: 'read', 'stale', 'reread', or null (not read)
  trackState(t) {
    return this.tracks.get(t) ?? null;
  }
  // What was read of the lines is to read again when shown (why: 'stale' or 'reread').
  markLines(why) {
    for (const t of this.tracks.keys()) this.tracks.set(t, why);
    for (const r of this.lines.values()) r.stale = r.lanesStale = true;
  }
  // Track t's lines read are to read again when shown
  staleTrack(t) {
    if (this.tracks.has(t)) this.tracks.set(t, 'stale');
    for (const r of this.lines.values()) if (r.t === t) r.stale = r.lanesStale = true;
  }
  // The tracks whose lines the unit shows otherwise since space 4 was `was`: a machine of another
  // engine (it carries each line over as it loads it: m303 <-> zaq, to and from CC), or to or from
  // off (the engine under it isn't shown)
  static engineMoved(was, now) {
    const out = [];
    for (let t = 0; t < Q.TRACKS; t++) {
      const a = was[Q.trackAddr(t) + Q.T.MACHINE];
      const b = now[Q.trackAddr(t) + Q.T.MACHINE];
      if (a !== b && (a === Q.M.OFF || b === Q.M.OFF || Q.engineOf(a) !== Q.engineOf(b))) out.push(t);
    }
    return out;
  }

  // A line's head, and its steps once they're read (an edit can touch them from 0.46)
  regions() {
    const out = [[KEY.PROJ, this.proj.img], [KEY.ARRS, this.arrs.img]];
    for (const r of this.lines.values()) out.push([KEY.LINE + LINE_KEY_SIZE * r.index, r.img.subarray(0, r.lanes || r.made ? Q.LINE_SIZE : Q.HEAD_SIZE)]);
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
  // Every WRITE Send makes, in its order (the project, the arrangements, the lines): {space, addr, off, data, region}
  chunks() {
    if (this.readOnly) return [];
    return this.all().flatMap((r) => r.chunks().map((c) => ({ ...c, space: r.space, region: r })));
  }
  dirtyBytes() {
    return this.chunks().reduce((n, c) => n + c.data.length, 0);
  }
  revertAll() {
    for (const r of this.all()) r.revert();
  }

  // What waits to be sent, in words: "project, 2 tracks, 1 line, 1 arrangement"
  summary() {
    return SeqStore.describe(this.chunks());
  }
  static describe(chunks) {
    let project = false;
    const tracks = new Set();
    const lines = new Set();
    const arrs = new Set();
    for (const c of chunks) {
      if (c.space === Q.SP.PROJECT) {
        if (c.addr < Q.TRACK_AT) project = true;
        else tracks.add(Math.floor((c.addr - Q.TRACK_AT) / Q.TRACK_SIZE));
      } else if (c.space === Q.SP.ARRS) arrs.add(Math.floor(c.addr / Q.ARR_SIZE));
      else lines.add(Math.floor(c.addr / Q.LINE_SIZE));
    }
    const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    return [project && 'project', tracks.size && pl(tracks.size, 'track'), lines.size && pl(lines.size, 'line'), arrs.size && pl(arrs.size, 'arrangement')].filter(Boolean).join(', ');
  }

  trackDirty(t) {
    if (this.proj.changed(Q.trackAddr(t), Q.TRACK_SIZE)) return true;
    for (const r of this.lines.values()) if (r.t === t && r.chunks().length) return true;
    return false;
  }
  lineDirty(t, n) {
    return !!this.peek(t, n)?.chunks().length;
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

  // What can't be sent goes: the edits of a line the unit holds empty (its settings refuse a
  // WRITE) unless it's made here (0.46), and of an arrangement unused both there and here (a
  // WRITE would make it used).
  tidy() {
    const canMake = Q.fwHas(this.fw, 46);
    for (const r of this.lines.values()) {
      if (r.dev && r.dev[Q.L.HAS] !== 1 && r.changed(0, r.span) && !(canMake && r.img[Q.L.HAS] === 1)) r.revert();
    }
    const a = this.arrs;
    if (!a.dev) return;
    for (let k = 0; k < Q.ARRS; k++) {
      const s = Q.arrAddr(k);
      if (a.img[s] !== 1 && a.dev[s] !== 1) a.img.set(a.dev.subarray(s, s + Q.ARR_SIZE), s);
    }
  }

  // ---- edits that are more than a field (the caller makes each one undo step)

  // An unused arrangement made used as the BCR32 makes one on a WRITE: every track set, the
  // project's tempo, no chains. Send writes all of it.
  useArr(a) {
    const img = this.arrs.img;
    Q.emptyArr(img, a);
    Q.setArr(img, a, 'used', 1);
    Q.setArr(img, a, 'set', 0xFFFF);
    Q.setArr(img, a, 'tempo', Q.readProject(this.proj.img).tempo);
  }
  // An empty line made a line of the track's machine (0.46): its steps at their defaults, to edit;
  // Send makes it on the unit first (byte 0), then writes what was edited.
  makeLine(t, n, machine) {
    const r = this.line(t, n);
    r.img.set(Q.newLine(machine));
    r.made = true;
    r.head = true;
    return r;
  }
  // A line emptied (0.48): as the unit reads an empty one. Send writes byte 0 (the unit deletes it,
  // its saved version too); undone after that, Send makes it again with what it held.
  clearLine(t, n) {
    const r = this.line(t, n);
    if (r.made) r.lanes = true; // its steps known (made here): an undo brings them back
    r.img.set(Q.emptyLine());
    r.made = false;
    return r;
  }
  // Cleared: unused, as the unit reads one, so the undo step holds all of it. Send writes byte 0
  // (the unit deletes it, its saved version too); undone after that, Send writes it whole again.
  clearArr(a) {
    Q.emptyArr(this.arrs.img, a);
  }
  // Back to what the unit held when the editor connected (a line: when first read since): its
  // writable fields, as edits to send.
  asConnected() {
    for (const r of this.all()) if (r.conn) r.writableFrom(r.conn);
    this.tidy();
  }
  differsFromConnected() {
    const back = (r) => r.conn && !(r.space === Q.SP.LINES && r.dev[Q.L.HAS] !== 1); // a line emptied since can't come back
    return this.all().some((r) => back(r) && r.writableFrom(r.conn, true));
  }

  // ---- reads (dev: a Device)

  // The project and the arrangements, whole (19 READs); the lines when shown (read again after
  // this). Returns how many bytes of edits stay to send.
  async readAll(dev, step = () => {}) {
    const proj = await dev.readRange(Q.SP.PROJECT, 0, Q.PROJ_SIZE, step);
    const arrs = await dev.readRange(Q.SP.ARRS, 0, Q.ARRS_SIZE, step);
    this.readOnly = !Q.headOk(proj);
    this.proj.fromDevice(0, proj);
    this.arrs.fromDevice(0, arrs);
    this.markLines('reread');
    this.tidy();
    return this.dirtyBytes();
  }

  // A line's head (a READ of 0x40): whether it holds something, its settings.
  async readHead(dev, t, n) {
    const r = this.line(t, n);
    r.fromDevice(0, await dev.read(Q.lineAddr(t, n), Q.HEAD_SIZE, Q.SP.LINES));
    r.head = true;
    r.stale = false;
    this.tidy();
    return r;
  }
  // A track's 64 line heads (64 READs). stop() says why to stop (as text), or nothing.
  async readHeads(dev, t, { stop = () => null, step = () => {} } = {}) {
    for (let n = 0; n < Q.LINES; n++) {
      const why = stop();
      if (why) throw new Error(why);
      await this.readHead(dev, t, n);
      step(n + 1);
    }
    this.tracks.set(t, 'read');
  }
  // One line's head, and its lanes (up to 15 x 128 bytes) when asked.
  async readLine(dev, t, n, lanes = true) {
    const r = await this.readHead(dev, t, n);
    if (!lanes) return r;
    const hd = Q.readHead(r.dev); // as the unit holds it
    if (!hd.has) r.fromDevice(Q.LANES_AT, EMPTY_STEPS); // empty there: its steps read FF, no READ
    else if (hd.lanes) r.fromDevice(Q.LANES_AT, await dev.readRange(Q.SP.LINES, Q.lineAddr(t, n) + Q.LANES_AT, Q.LANE_SIZE * hd.lanes));
    r.lanes = true;
    r.lanesStale = false;
    return r;
  }

  // Everything the unit holds (0.48 on: the project's line bitmap): the project, the arrangements
  // and each line that holds something, steps and all; a line read before that it holds empty now,
  // its head again. What a project file takes. step(k, n) as it goes. Returns the bytes of edits.
  async readEverything(dev, { stop = () => null, step = () => {} } = {}) {
    if (!this.fw || !Q.fwHas(this.fw, 48)) throw new Error('Projects need Rotary Club 0.48 or later.');
    await this.readAll(dev);
    const held = new Set(Q.heldLines(this.proj.dev));
    const todo = [...new Set([...held, ...[...this.lines.values()].filter((r) => r.dev?.[Q.L.HAS] === 1 || r.img[Q.L.HAS] === 1).map((r) => r.index)])].sort((a, b) => a - b);
    for (let k = 0; k < todo.length; k++) {
      const why = stop();
      if (why) throw new Error(why);
      const i = todo[k];
      await this.readLine(dev, Math.floor(i / Q.LINES), i % Q.LINES, true);
      step(k + 1, todo.length);
    }
    this.tidy();
    this.whole = true;
    return this.dirtyBytes();
  }

  // A project file's sequencer ({project, arrangements, lines: Map index -> 0x800 bytes},
  // projfile.js) made the editor's, as edits to send, once everything is read (readEverything):
  // the project's and the arrangements' fields as the file has them; each of its lines made where
  // the unit holds none, set where it holds one of the same engine, made again where its engine
  // differs (REMAKE); every other line the unit holds emptied. Send writes it all (0.48: emptied
  // lines). prepareProject first, outside the undo step: the step covers the lines it adds.
  prepareProject(seq) {
    for (const i of seq.lines.keys()) {
      const r = this.line(Math.floor(i / Q.LINES), i % Q.LINES);
      if (!r.dev) { // not read: readEverything read every line the unit holds, so it's empty there
        r.dev = Q.emptyLine();
        r.img.set(r.dev);
      }
      if (r.dev[Q.L.HAS] !== 1) r.lanes = true; // an empty line's steps: FF, known
      r.head = true;
    }
  }
  applyProject(seq) {
    this.proj.writableFrom(seq.project);
    this.arrs.writableFrom(seq.arrangements);
    for (const r of this.lines.values()) {
      const from = seq.lines.get(r.index);
      const there = r.dev?.[Q.L.HAS] === 1;
      if (!from) {
        if (there || r.img[Q.L.HAS] === 1) this.clearLine(r.t, r.n);
        continue;
      }
      if (!there) {
        r.img.set(from);
        r.made = true;
      } else if (from[Q.L.ENGINE] !== r.dev[Q.L.ENGINE]) {
        r.img.set(from);
        r.img[REMAKE] = from[Q.L.ENGINE];
      } else {
        r.writableFrom(from);
        r.img[REMAKE] = Q.NONE;
        r.img[OVER] = 1;
      }
    }
    this.tidy();
  }
  // ---- copies from another project (a project file's sequencer, projfile.js)

  // Line `from` (a line of space 6, or null: none) put at track t, line n, as a line of the
  // track's machine here (Q.lineAs): made where the unit holds none, set where it holds one of that
  // engine, made again where it holds one of another (REMAKE); none empties it. Read the line
  // first (readLine), outside the undo step.
  putLine(t, n, from) {
    const r = this.line(t, n);
    const there = r.dev?.[Q.L.HAS] === 1;
    if (!from || from[Q.L.HAS] !== 1) {
      if (there || r.img[Q.L.HAS] === 1) this.clearLine(t, n);
      return r;
    }
    const l = Q.lineAs(from, Q.engineOf(Q.readTrack(this.proj.img, t).machine));
    l[REMAKE] = Q.NONE;
    if (!there) {
      r.img.set(l);
      r.made = true;
    } else if (l[Q.L.ENGINE] !== r.dev[Q.L.ENGINE]) {
      r.img.set(l);
      r.img[REMAKE] = l[Q.L.ENGINE];
    } else {
      r.writableFrom(l);
      r.img[REMAKE] = Q.NONE;
      r.img[OVER] = 1;
    }
    r.head = true;
    return r;
  }
  // Track ts of a project file's sequencer put at track t: its settings (machine, channel,
  // senders, chain...), then its 64 lines as putLine puts them. Its lines here read first; the
  // arrangements stay as they are.
  putTrack(t, seq, ts) {
    const at = Q.trackAddr(t);
    const from = Q.trackAddr(ts);
    for (let off = 0; off < Q.TRACK_SIZE;) {
      const f = Q.fieldAt(Q.SP.PROJECT, at + off);
      const s = f.start - at;
      if (f.kind === 'rw' && Q.fwHas(this.fw, f.since)) this.proj.img.set(seq.project.subarray(from + s, from + s + f.size), at + s);
      off = s + f.size;
    }
    for (let n = 0; n < Q.LINES; n++) this.putLine(t, n, seq.lines.get(Q.lineIndex(ts, n)) ?? null);
  }

  // ---- within this project (seqclip.js): copied as the editor holds it, put as putLine puts a line

  // Of lines ns of track t, those to READ before they're copied, put or emptied: a head not read
  // or changed on the unit since; with lanes, a line holding something whose steps aren't read.
  unknown(t, ns, lanes = true) {
    return ns.filter((n) => {
      const r = this.peek(t, n);
      if (!r?.head || r.stale) return true;
      if (!lanes || r.made || (r.lanes && !r.lanesStale)) return false;
      return r.dev?.[Q.L.HAS] === 1 || r.img[Q.L.HAS] === 1;
    });
  }
  // Lines ns of track t known (unknown's READ; with lanes, an empty line's steps as FF, no READ),
  // so an undo step covers all they hold. Outside the step. dev: none when nothing is to READ.
  async know(dev, t, ns, { lanes = true, stop = () => null, step = () => {} } = {}) {
    const todo = this.unknown(t, ns, lanes);
    if (todo.length && !dev) throw new Error('Not read: connect the BCR32.');
    for (let k = 0; k < todo.length; k++) {
      const why = stop();
      if (why) throw new Error(why);
      await this.readLine(dev, t, todo[k], lanes);
      step(k + 1, todo.length);
    }
    if (lanes) {
      for (const n of ns) {
        const r = this.line(t, n);
        if (r.lanes || r.made) continue;
        r.fromDevice(Q.LANES_AT, EMPTY_STEPS);
        r.lanes = true;
        r.lanesStale = false;
      }
    }
    if (ns.length === Q.LINES && !this.unknown(t, ns, false).length) this.tracks.set(t, 'read');
  }
  // Lines ns of track t as they're held here: each one's bytes, or null (empty)
  takeLines(t, ns) {
    return ns.map((n) => {
      const r = this.peek(t, n);
      return r?.img[Q.L.HAS] === 1 ? Uint8Array.from(r.img) : null;
    });
  }
  // Track t as putTrack takes one: {project, lines (index -> bytes)}
  takeTrack(t) {
    const lines = new Map();
    this.takeLines(t, Array.from({ length: Q.LINES }, (_, n) => n)).forEach((l, n) => l && lines.set(Q.lineIndex(t, n), l));
    return { project: Uint8Array.from(this.proj.img), lines };
  }
  // Lines put at track t from line n on, as putLine puts each (null empties one); those past the
  // track's last line are left out
  putLines(t, n, lines) {
    lines.forEach((l, k) => n + k < Q.LINES && this.putLine(t, n + k, l));
  }
  // Lines ns of track t emptied, those that hold something here
  clearLines(t, ns) {
    for (const n of ns) if (this.peek(t, n)?.img[Q.L.HAS] === 1) this.clearLine(t, n);
  }
  // Lines ns of track t (in a row) moved to track t2 from line n2 on: put there, then emptied
  // where they were, unless one was just put there
  moveLines(t, ns, t2, n2) {
    const lines = this.takeLines(t, ns);
    this.putLines(t2, n2, lines);
    const to = new Set(lines.map((_, k) => n2 + k));
    this.clearLines(t, ns.filter((n) => t !== t2 || !to.has(n)));
  }
  // An arrangement's bytes; put at a (an unused one clears it)
  takeArr(a) {
    return this.arrs.img.slice(Q.arrAddr(a), Q.arrAddr(a) + Q.ARR_SIZE);
  }
  putArr(a, bytes) {
    if (bytes[Q.A.USED] !== 1) this.clearArr(a);
    else this.arrs.img.set(bytes, Q.arrAddr(a));
  }

  // The editor's sequencer as a project file takes it: {project, arrangements, lines} (the lines
  // that hold something here, read whole)
  projectData() {
    const lines = new Map();
    for (const r of this.lines.values()) if (r.img[Q.L.HAS] === 1 && (r.lanes || r.made)) lines.set(r.index, Uint8Array.from(r.img));
    return { project: Uint8Array.from(this.proj.img), arrangements: Uint8Array.from(this.arrs.img), lines };
  }

  // A 37: the unit changed something in spaces 4-6 (an edit there, a recall, a seam, a WRITE).
  // Space 4 first; space 5 only when space 4 shows more than a seam (the lines playing, the tempo
  // and the transpose now). Nothing in either: the lines changed, so those read are stale (read
  // again when shown) and track t's heads are read now, unless it's the echo of the editor's own
  // Send. Every track's line playing, before and after, is stale too (the unit edits the line
  // playing); track t's line n and the one it plays are read now.
  // Returns what it found: 'seam', 'project', 'arrs', 'lines' or ''.
  async refresh(dev, { t = null, n = null, own = performance.now() < this.ownUntil } = {}) {
    if (!this.loaded) return '';
    const was = Uint8Array.from(this.proj.dev);
    this.proj.fromDevice(0, await dev.readRange(Q.SP.PROJECT, 0, Q.PROJ_SIZE));
    const now = this.proj.dev;
    const diff = [];
    for (let a = 0; a < Q.PROJ_SIZE; a++) if (was[a] !== now[a]) diff.push(a);
    const seam = (a) => a === Q.P.TEMPO_NOW || a === Q.P.TEMPO_NOW + 1 || a === Q.P.TRANSPOSE || (a >= Q.TRACK_AT && (a - Q.TRACK_AT) % Q.TRACK_SIZE === Q.T.PLAYING);
    let what = diff.length ? 'project' : '';
    if (diff.length && diff.every(seam)) what = 'seam';
    else {
      const before = Uint8Array.from(this.arrs.dev);
      this.arrs.fromDevice(0, await dev.readRange(Q.SP.ARRS, 0, Q.ARRS_SIZE));
      if (!what && Q.changedRange(before, this.arrs.dev, 0, Q.ARRS_SIZE)) what = 'arrs';
      if (!what && !own) what = 'lines';
    }
    for (let k = 0; k < Q.TRACKS; k++) {
      for (const b of [was, now]) {
        const r = this.peek(k, b[Q.trackAddr(k) + Q.T.PLAYING]);
        if (r) r.stale = r.lanesStale = true;
      }
    }
    if (what === 'lines') {
      this.markLines('stale');
      if (t !== null && this.tracks.has(t)) await this.readHeads(dev, t);
    }
    for (const k of SeqStore.engineMoved(was, now)) this.staleTrack(k); // a machine changed there
    if (t !== null) {
      const playing = now[Q.trackAddr(t) + Q.T.PLAYING];
      for (const k of new Set([n, playing])) if (this.peek(t, k)?.head) await this.readLine(dev, t, k, k === n);
    }
    this.tidy();
    return what;
  }

  // ---- Send

  // The changed fields, a WRITE a chunk (chunks(): the project, the arrangements, the lines),
  // then what was written read back: the project whole (a machine sets its senders too), each
  // arrangement and line written. A WRITE refused (status 1) drops what it carried, a line's
  // edits all (the unit holds it empty), and the rest goes on. Anything else stops it: what was
  // written is read back, then it throws; stop() says why to stop (as text), or nothing.
  // Returns {sent: in words, refused: [names], notTaken: [the fields the unit holds otherwise]}.
  async send(dev, { stop = () => null, step = () => {} } = {}) {
    const done = [];
    const refused = [];
    const dropped = new Set(); // the lines refused
    const was = this.proj.dev && Uint8Array.from(this.proj.dev); // a machine changed: its lines read again
    let err = null;
    const queue = this.chunks();
    const requeue = (r) => { // r's WRITEs again, from what its baseline is now
      for (let k = queue.length - 1; k >= 0; k--) if (queue[k].region === r) queue.splice(k, 1);
      queue.unshift(...r.chunks().map((x) => ({ ...x, space: r.space, region: r })));
    };
    while (queue.length) {
      const c = queue.shift();
      if (dropped.has(c.region)) continue;
      // an empty line made here: this WRITE makes it on the unit (0.46); one emptied (0.48)
      const making = c.space === Q.SP.LINES && c.off === 0 && c.data[0] === 1 && c.region.dev?.[Q.L.HAS] !== 1;
      const emptying = c.space === Q.SP.LINES && c.off === 0 && c.data[0] === 0 && c.region.dev?.[Q.L.HAS] === 1;
      const longer = seqLen(c.region.dev, c); // its steps repeat on the unit
      const why = stop();
      if (why) {
        err = Object.assign(new Error(why), { stopped: true });
        break;
      }
      try {
        await dev.write(c.addr, c.data, c.space);
      } catch (e) {
        if (e.status !== 1) {
          err = e;
          break;
        }
        if (c.space === Q.SP.LINES) {
          c.region.revert();
          dropped.add(c.region);
          refused.push(`track ${c.region.t + 1} ${Q.lineName(c.region.n)}`);
        } else {
          c.region.img.set(c.region.dev.subarray(c.off, c.off + c.data.length), c.off);
          refused.push(...SeqStore.names(c));
        }
        step();
        continue;
      }
      c.region.written(c.off, c.data);
      done.push(c);
      step();
      const r = c.region;
      if (longer) {
        r.repeated(longer);
        requeue(r);
      }
      if (emptying && r.img[Q.L.HAS] === 1) {
        // emptied to be made again (another engine): read as empty, then on as a line made here
        c.remade = true; // not "not taken": it holds something again after
        r.img[REMAKE] = Q.NONE;
        r.made = true;
        try {
          await this.readLine(dev, r.t, r.n, true);
        } catch (e) {
          err = e;
          break;
        }
        requeue(r);
      }
      if (making) {
        // made on the unit: read it as made, then send only what was edited in it
        try {
          await this.readLine(dev, r.t, r.n, true);
          r.made = false;
        } catch (e) {
          err = e;
          break;
        }
        requeue(r);
      }
    }
    if (done.length) this.ownUntil = performance.now() + OWN_ECHO_MS;
    try {
      await this.readBack(dev, done, dropped);
    } catch (e) {
      err ??= e;
    }
    if (was) for (const t of SeqStore.engineMoved(was, this.proj.dev)) this.staleTrack(t);
    for (const r of this.lines.values()) if (r.img[OVER] === 1 && !r.chunks().length) r.img[OVER] = Q.NONE; // sent whole
    if (err) throw err;
    return { sent: SeqStore.describe(done), refused, notTaken: [...new Set(done.filter((c) => !c.remade).flatMap((c) => SeqStore.names(c, true)))] };
  }

  async readBack(dev, done, lines = []) {
    if (done.some((c) => c.region === this.proj)) this.proj.fromDevice(0, await dev.readRange(Q.SP.PROJECT, 0, Q.PROJ_SIZE));
    const arrs = new Set();
    for (const c of done) {
      if (c.region !== this.arrs) continue;
      for (let a = Math.floor(c.off / Q.ARR_SIZE); a * Q.ARR_SIZE < c.off + c.data.length; a++) arrs.add(a);
    }
    for (const a of arrs) this.arrs.fromDevice(Q.arrAddr(a), await dev.read(Q.arrAddr(a), Q.ARR_SIZE, Q.SP.ARRS));
    for (const r of new Set([...done.map((c) => c.region).filter((r) => r.space === Q.SP.LINES), ...lines])) await this.readLine(dev, r.t, r.n, r.lanes);
    this.tidy();
  }

  // The fields a chunk carries, by name ("track 3 machine"); untaken: those the unit holds
  // otherwise now (read back after the WRITE)
  static names(c, untaken = false) {
    const out = [];
    const held = c.region.dev?.subarray(c.off, c.off + c.data.length);
    for (let i = 0; i < c.data.length;) {
      const f = Q.fieldAt(c.space, c.addr + i);
      const s = f.start - c.addr;
      if (f.name && (!untaken || Q.changedRange(c.data, held, s, f.size))) out.push(f.name);
      i = s + f.size;
    }
    return out;
  }
}
