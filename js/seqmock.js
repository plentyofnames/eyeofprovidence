// The demo BCR32's sequencer as spaces 4-6 (0.39 on), on byte images: what READ gives and what a
// WRITE takes, by the firmware's rules (fw/surface/seqspace.c): a field taken only when the WRITE
// covers it whole, a read-only field or a value out of range ignored; a CTRL sender's type and CC,
// a TIMBRE CC and trim, a chain's first and last each taken as a pair; a write to an unused
// arrangement makes it used, byte 0 written 0 clears it; a line's lanes and an empty line's
// settings refuse a WRITE (status 1). From 0.46: a line's lanes read in their fixed order (seq.js
// NOTE_VIEW, CC_VIEW), its steps take a WRITE (each in its lane's range, all or nothing), byte 0
// written 1 makes an empty line one of its track's machine. What its firmware (fw) lacks reads FF and a WRITE there is
// ignored, a machine it lacks too. A WRITE that changes something counts as a change (37). Plus
// the "hardware": recalling an arrangement, a track going on to its next line.

import * as Q from './seq.js';

const NONE = Q.NONE;

export function freshProject() {
  const b = new Uint8Array(Q.PROJ_SIZE).fill(0xFF);
  b.set([1, Q.TRACKS, Q.TRACK_SIZE, Q.ARRS, Q.LINES], 0);
  Q.put16(b, Q.P.TEMPO, 12000);
  b.set([0, 0, 0, 0, 0, 9], Q.P.SHUFFLE); // shuffle, sync, clock in, PC in, PC out, PC channel 10
  Q.setProjectTiming(b, 0, 0); // 0.51: Shuffle 0 %
  Q.put16(b, Q.P.SCALE, 0x0FFF);
  b.set([0, 0, 16, NONE], Q.P.ROOT); // root, reset, change, the arrangement recalled last
  Q.put16(b, Q.P.TEMPO_NOW, 12000);
  b[Q.P.LEVELS] = 0;
  b.set([0, 0, 0], Q.P.CLOCK_OUT); // 0.40: clock out off, transpose off, none now
  for (let j = 0; j < 8; j++) b.set([NONE, 0], Q.jackAddr(j));
  // a fresh unit's tracks: track n on channel n, off, USB, CC 74 and 71, chord CC 20, TIMBRE CC 21, 1 s
  for (let t = 0; t < Q.TRACKS; t++) {
    b.set([Q.M.OFF, t, 0, 1, 74, 1, 71, 0, 20, 0, 21, 0, 2, 0, NONE, NONE, 0], Q.trackAddr(t));
    for (let k = 0; k < 6; k++) b.set([1, 16 + k], Q.trackAddr(t) + Q.T.CC_SENDERS + 2 * k); // 0.41: CC 3-8 send CC 16-21
  }
  return b;
}
export function freshArrs() {
  const b = new Uint8Array(Q.ARRS_SIZE);
  for (let a = 0; a < Q.ARRS; a++) Q.emptyArr(b, a);
  return b;
}

const covers = (addr, len, off, size = 1) => off >= addr && off + size <= addr + len;
const chainOk = (lo, hi) => (lo === NONE && hi === NONE) || (lo < hi && hi < Q.LINES);

export class SeqUnit {
  // fw: its firmware, [0, 39] on (MockBcr32 sets its own)
  constructor({ fw = [0, 41], proj = freshProject(), arrs = freshArrs(), lines = new Map() } = {}) {
    this.fw = fw;
    this.proj = proj;
    this.arrs = arrs;
    this.lines = lines; // line index -> 0x800 bytes, for the lines that hold something
    this.counter = 0;
    this.arrUnsaved = false;
    this.saveError = 0; // a test: the flash error SAVE answers
    this.onChange = null; // the mock: 37 counter to the host
  }

  has(since) {
    return Q.fwHas(this.fw, since);
  }

  // ---- READ
  read(space, addr, len) {
    const size = Q.SIZE[space];
    if (!size || addr >= size || len > size - addr) return null;
    if (space === Q.SP.PROJECT) {
      const out = this.proj.slice(addr, addr + len);
      for (let k = 0; k < len; k++) {
        const a = addr + k;
        if (a === Q.P.UNSAVED) out[k] = this.anyUnsaved() ? 1 : 0; // 0.48
        else if (a >= Q.P.HELD && a < Q.P.HELD + 8 * Q.TRACKS) {
          const t = (a - Q.P.HELD) >> 3;
          let bits = 0;
          for (let n = 0; n < 8; n++) if (this.lines.has(Q.lineIndex(t, 8 * ((a - Q.P.HELD) & 7) + n))) bits |= 1 << n;
          out[k] = bits;
        }
      }
      for (let k = 0; k < len; k++) if (!this.has(Q.fieldAt(space, addr + k).since)) out[k] = NONE; // not in its firmware
      return out;
    }
    if (space === Q.SP.ARRS) return this.arrs.slice(addr, addr + len);
    const out = new Uint8Array(len);
    let at = -1;
    let l = null;
    for (let k = 0; k < len; k++) {
      const a = addr + k;
      if (Math.floor(a / Q.LINE_SIZE) !== at) l = this.lineBytes((at = Math.floor(a / Q.LINE_SIZE)));
      out[k] = l[a % Q.LINE_SIZE];
      if (a % Q.LINE_SIZE >= Q.L.TIMING && a % Q.LINE_SIZE < Q.L.AMOUNT + 2 && !this.has(51)) out[k] = NONE; // before 0.51: FF
    }
    return out;
  }
  // A line as the unit shows it (0.46 on): in view, and carried over to its track's engine as the
  // unit loads it (project.c fetch: m303 <-> zaq, to and from CC, Q.lineAs); the one stored stays
  // as it is until written (an edit saves it as loaded). A track off keeps the engine under it.
  lineBytes(i) {
    const l = this.lines.get(i);
    if (!l) return this._empty ??= Q.emptyLine();
    if (this.has(46) && !l.viewed) this.lines.set(i, SeqUnit.inView(l));
    const v = this.lines.get(i);
    const m = this.proj[Q.trackAddr(Math.floor(i / Q.LINES)) + Q.T.MACHINE];
    if (!this.has(46) || m === Q.M.OFF || v[Q.L.ENGINE] === Q.engineOf(m)) return v;
    const c = Q.lineAs(v, Q.engineOf(m));
    c.viewed = true;
    return c;
  }
  // A line as 0.46 reads it: its lanes in the fixed order of its kind, each at its default when
  // the line doesn't hold it
  static inView(l) {
    const view = l[Q.L.ENGINE] === Q.ENGINE.CC ? Q.CC_VIEW : Q.NOTE_VIEW;
    const b = Uint8Array.from(l);
    b.fill(0xFF, Q.LANES_AT);
    b.fill(0, Q.L.IDS, Q.L.IDS + Q.MAX_LANES);
    b[Q.L.LANES] = view.length;
    view.forEach((id, k) => {
      b[Q.L.IDS + k] = id;
      const from = Q.laneOf(l, id);
      for (let i = 0; i < Q.STEPS; i++) Q.setStep(b, k, i, from >= 0 ? Q.stepAt(l, from, i) : Q.laneDefault(id));
    });
    b.viewed = true;
    return b;
  }

  // ---- WRITE: the status (0 taken, 1 bad range or a part that can't be written)
  write(space, addr, data) {
    const size = Q.SIZE[space];
    const len = data.length;
    if (!size || !len || addr >= size || len > size - addr) return 1;
    const before = [Uint8Array.from(this.proj), Uint8Array.from(this.arrs)];
    let line = null;
    if (space === Q.SP.LINES) {
      const i = Math.floor(addr / Q.LINE_SIZE);
      const at = i * Q.LINE_SIZE;
      if (addr + len > at + Q.LINE_SIZE) return 1; // another line
      if (this.has(48) && addr === at && data[0] === 0) {
        // 0.48: emptied, its saved version too; the rest of the WRITE goes with it
        if (this.lines.delete(i)) this.changed();
        return 0;
      }
      if (this.has(46) && addr === at && data[0] === 1 && !this.lines.has(i)) {
        // 0.46: an empty slot made a line of its track's machine
        const made = Q.newLine(this.proj[Q.trackAddr(Math.floor(i / Q.LINES)) + Q.T.MACHINE]);
        made.viewed = true;
        this.lines.set(i, made);
        this.changed();
      }
      const l = this.has(46) && this.lines.has(i) ? this.lineBytes(i) : this.lines.get(i);
      if (!l || (!this.has(46) && addr + len > at + Q.LANES_AT)) return 1; // an empty one; before 0.46 the lanes
      if (this.lines.get(i) !== l) this.lines.set(i, l); // carried over: written, it's kept so
      line = [l, Uint8Array.from(l)];
      this._writeLine(l, addr - at, data);
      if (addr + len > at + Q.LANES_AT && !this._writeSteps(l, addr - at, data)) return 1;
    } else if (space === Q.SP.PROJECT) this._writeProject(addr, data);
    else {
      for (let a = Math.floor(addr / Q.ARR_SIZE); a < Q.ARRS && a * Q.ARR_SIZE < addr + len; a++) this._writeArr(a, addr, data);
    }
    const differs = (a, b) => a.some((x, k) => x !== b[k]);
    if (differs(this.arrs, before[1])) this.arrUnsaved = true;
    if (differs(this.proj, before[0]) || differs(this.arrs, before[1]) || (line && differs(line[0], line[1]))) this.changed();
    return 0;
  }

  // 0.48: a line or an arrangement not saved (project byte 0x24)
  anyUnsaved() {
    return this.arrUnsaved || [...this.lines.values()].some((l) => l[Q.L.UNSAVED] === 1);
  }
  // 0.48: SAVE, as on the unit: what isn't saved, saved (0 or the flash error)
  save() {
    if (this.saveError) return this.saveError;
    for (const l of this.lines.values()) l[Q.L.UNSAVED] = 0;
    this.arrUnsaved = false;
    this.saves = (this.saves ?? 0) + 1;
    this.onSave?.(); // 0.49: the projects keep it as saved
    return 0;
  }

  changed() {
    this.counter = (this.counter + 1) & 0x7F;
    this.onChange?.(this.counter);
  }

  _writeProject(addr, src) {
    const len = src.length;
    const p = this.proj;
    const at = (off) => src[off - addr];
    const u16at = (off) => at(off) | (at(off + 1) << 8);
    const byte = (off, ok) => {
      if (covers(addr, len, off) && this.has(Q.fieldAt(Q.SP.PROJECT, off).since) && ok(at(off))) p[off] = at(off);
    };
    if (covers(addr, len, Q.P.TEMPO, 2)) {
      const v = u16at(Q.P.TEMPO);
      if (v >= 3000 && v <= 30000) Q.put16(p, Q.P.TEMPO, v);
    }
    if (this.has(51)) {
      // 0.51 (seqspace.c timing_in): the shuffle byte as a Shuffle, then the shape (the amount kept
      // within it), then the amount if within the shape
      const was = Q.readProject(p);
      let shape = was.timing;
      let amount = was.amount;
      if (covers(addr, len, Q.P.SHUFFLE) && at(Q.P.SHUFFLE) <= 25) [shape, amount] = [0, Q.legacyAmount(at(Q.P.SHUFFLE))];
      if (covers(addr, len, Q.P.TIMING) && at(Q.P.TIMING) < Q.TIMINGS.length) [shape, amount] = [at(Q.P.TIMING), Math.min(amount, Q.timingMax(at(Q.P.TIMING)))];
      if (covers(addr, len, Q.P.AMOUNT, 2) && u16at(Q.P.AMOUNT) <= Q.timingMax(shape)) amount = u16at(Q.P.AMOUNT);
      Q.setProjectTiming(p, shape, amount);
    } else byte(Q.P.SHUFFLE, (v) => v <= 25);
    byte(Q.P.SYNC, (v) => v < 3);
    byte(Q.P.CLOCK_IN, (v) => v < 2);
    byte(Q.P.PC_IN, (v) => v < 3);
    byte(Q.P.PC_OUT, (v) => v < 4);
    byte(Q.P.PC_CH, (v) => v < 16);
    if (covers(addr, len, Q.P.SCALE, 2)) {
      const v = u16at(Q.P.SCALE);
      if (v < 0x1000 && v & 1) Q.put16(p, Q.P.SCALE, v);
    }
    byte(Q.P.ROOT, (v) => v < 12);
    byte(Q.P.RESET, (v) => v <= 64);
    byte(Q.P.CHANGE, (v) => v >= 1 && v <= 64);
    byte(Q.P.LEVELS, () => true);
    byte(Q.P.CLOCK_OUT, (v) => v <= 7);
    byte(Q.P.TRANSPOSE_CH, (v) => v <= 16);
    if (!p[Q.P.TRANSPOSE_CH]) p[Q.P.TRANSPOSE] = 0; // off: none
    for (let j = 0; j < 8; j++) {
      const off = Q.jackAddr(j);
      if (!covers(addr, len, off, 2)) continue;
      const t = at(off);
      const k = at(off + 1);
      if (t === NONE) p.set([NONE, 0], off);
      else if (t < Q.TRACKS && k > 0 && k < (j < 4 ? Q.CV_KINDS.length : Q.GATE_KINDS.length)) p.set([t, k], off);
    }
    for (let t = 0; t < Q.TRACKS; t++) {
      const r = Q.trackAddr(t);
      if (addr < r + Q.TRACK_SIZE && addr + len > r) this._writeTrack(r, addr, src);
    }
    this._tempoNow();
  }

  _writeTrack(r, addr, src) {
    const len = src.length;
    const p = this.proj;
    const has = (k) => covers(addr, len, r + k) && this.has(Q.fieldAt(Q.SP.PROJECT, r + k).since);
    const v = (k) => src[r + k - addr];
    if (has(Q.T.MACHINE) && Q.machinesFor(this.fw).includes(v(Q.T.MACHINE)) && v(Q.T.MACHINE) !== p[r]) {
      p[r] = v(Q.T.MACHINE);
      // a rack synth: a sender that is on and not one of its controls is its own at first (project_set_machine)
      const own = Q.controls(p[r]);
      for (let w = 0; own.length >= 2 && w < 2; w++) {
        const ty = r + Q.T.A_TYPE + 2 * w;
        if (p[ty] !== 0 && Q.controlIndex(p[r], p[ty], p[ty + 1]) < 0) p.set(own[w].slice(0, 2), ty);
      }
    }
    if (has(Q.T.CHANNEL) && v(Q.T.CHANNEL) < 16) p[r + Q.T.CHANNEL] = v(Q.T.CHANNEL);
    if (has(Q.T.OUTPUT) && v(Q.T.OUTPUT) < 4) p[r + Q.T.OUTPUT] = v(Q.T.OUTPUT);
    const pair = (o, ok) => { // a type and a CC (or a CC and a trim), a byte written alone with the other as it is
      const a = has(o) ? v(o) : p[r + o];
      const b = has(o + 1) ? v(o + 1) : p[r + o + 1];
      if ((has(o) || has(o + 1)) && ok(a, b)) p.set([a, b], r + o);
    };
    const sender = (type, num) => type < 5 && num < 128;
    pair(Q.T.A_TYPE, sender);
    pair(Q.T.B_TYPE, sender);
    if (has(Q.T.MUTED) && v(Q.T.MUTED) <= 1) p[r + Q.T.MUTED] = v(Q.T.MUTED);
    if (has(Q.T.CHORD_CC) && v(Q.T.CHORD_CC) < 128) p[r + Q.T.CHORD_CC] = v(Q.T.CHORD_CC);
    const trimOk = (x) => Q.s8(x) >= -20 && Q.s8(x) <= 20;
    if (has(Q.T.CHORD_TRIM) && trimOk(v(Q.T.CHORD_TRIM))) p[r + Q.T.CHORD_TRIM] = v(Q.T.CHORD_TRIM);
    pair(Q.T.TIMBRE_CC, (cc, tr) => cc <= 128 && trimOk(tr));
    if (has(Q.T.WINDOW) && v(Q.T.WINDOW) < 4) p[r + Q.T.WINDOW] = v(Q.T.WINDOW);
    if (has(Q.T.FOLLOWS) && v(Q.T.FOLLOWS) <= 1) p[r + Q.T.FOLLOWS] = v(Q.T.FOLLOWS);
    for (let k = 0; k < 6; k++) pair(Q.T.CC_SENDERS + 2 * k, sender); // 0.41: a CC machine's CC 3-8
    {
      const lo = has(Q.T.CHAIN) ? v(Q.T.CHAIN) : p[r + Q.T.CHAIN];
      const hi = has(Q.T.CHAIN + 1) ? v(Q.T.CHAIN + 1) : p[r + Q.T.CHAIN + 1];
      if ((has(Q.T.CHAIN) || has(Q.T.CHAIN + 1)) && chainOk(lo, hi)) p.set([lo, hi], r + Q.T.CHAIN);
    }
  }

  _writeArr(a, addr, src) {
    const len = src.length;
    const r = Q.arrAddr(a);
    const b = this.arrs;
    const used = b[r] === 1;
    if (!used && (addr >= r + Q.ARR_USED || addr + len <= r)) return; // only its spare bytes
    const ar = b.slice(r, r + Q.ARR_SIZE);
    if (!used) { // written: used, unless byte 0 says not; every track set, the project's tempo
      ar.fill(0, 0, Q.ARR_USED);
      ar.fill(NONE, Q.A.CHAIN_LO, Q.ARR_USED);
      ar[Q.A.USED] = 1;
      Q.put16(ar, Q.A.SET, 0xFFFF);
      Q.put16(ar, Q.A.TEMPO, Q.u16(this.proj, Q.P.TEMPO));
    }
    const has = (k, n = 1) => covers(addr, len, r + k, n);
    const v = (k) => src[r + k - addr];
    if (has(Q.A.USED) && v(Q.A.USED) <= 1) ar[Q.A.USED] = v(Q.A.USED);
    if (has(Q.A.OWN_TEMPO) && v(Q.A.OWN_TEMPO) <= 1) ar[Q.A.OWN_TEMPO] = v(Q.A.OWN_TEMPO);
    if (has(Q.A.TEMPO, 2)) {
      const bpm = v(Q.A.TEMPO) | (v(Q.A.TEMPO + 1) << 8);
      if (bpm >= 3000 && bpm <= 30000) Q.put16(ar, Q.A.TEMPO, bpm);
    }
    if (has(Q.A.SET, 2)) ar.set([v(Q.A.SET), v(Q.A.SET + 1)], Q.A.SET);
    if (has(Q.A.MUTES, 2)) ar.set([v(Q.A.MUTES), v(Q.A.MUTES + 1)], Q.A.MUTES);
    for (let t = 0; t < Q.TRACKS; t++) {
      if (has(Q.A.LINE + t) && v(Q.A.LINE + t) < Q.LINES) ar[Q.A.LINE + t] = v(Q.A.LINE + t);
      const hl = has(Q.A.CHAIN_LO + t);
      const hh = has(Q.A.CHAIN_HI + t);
      const lo = hl ? v(Q.A.CHAIN_LO + t) : ar[Q.A.CHAIN_LO + t];
      const hi = hh ? v(Q.A.CHAIN_HI + t) : ar[Q.A.CHAIN_HI + t];
      if ((hl || hh) && chainOk(lo, hi)) {
        ar[Q.A.CHAIN_LO + t] = lo;
        ar[Q.A.CHAIN_HI + t] = hi;
      }
    }
    if (ar[Q.A.USED] && Q.u16(ar, Q.A.TEMPO) < 3000) {
      ar[Q.A.OWN_TEMPO] = 0;
      Q.put16(ar, Q.A.TEMPO, Q.u16(this.proj, Q.P.TEMPO));
    }
    if (!ar[Q.A.USED]) {
      if (used) {
        Q.emptyArr(b, a);
        if (this.proj[Q.P.ARR_LAST] === a) this.proj[Q.P.ARR_LAST] = NONE;
      }
    } else b.set(ar, r);
    this._tempoNow();
  }

  _writeLine(l, off, src) {
    const before = l.slice(0, Q.L.LANES);
    const beforeTiming = l.slice(Q.L.TIMING, Q.L.AMOUNT + 2);
    const has = (k) => off <= k && k < off + src.length;
    const v = (k) => src[k - off];
    if (has(Q.L.LENGTH) && v(Q.L.LENGTH) >= 1 && v(Q.L.LENGTH) <= 64 && v(Q.L.LENGTH) !== l[Q.L.LENGTH]) this._setLength(l, v(Q.L.LENGTH));
    if (has(Q.L.START) && v(Q.L.START) < 64) l[Q.L.START] = v(Q.L.START);
    const offset = has(Q.L.OFFSET) ? v(Q.L.OFFSET) : l[Q.L.OFFSET];
    l[Q.L.OFFSET] = offset < l[Q.L.LENGTH] ? offset : 0;
    if (has(Q.L.STEP) && v(Q.L.STEP) < 10) l[Q.L.STEP] = v(Q.L.STEP);
    if (has(Q.L.DIRECTION) && v(Q.L.DIRECTION) < 5) l[Q.L.DIRECTION] = v(Q.L.DIRECTION);
    if (this.has(51)) {
      // 0.51 (seqspace.c settings_in): the shuffle byte, then the timing (FF the project's), then
      // its own timing's amount
      let { timing, amount } = Q.readHead(l);
      if (has(Q.L.SHUFFLE) && v(Q.L.SHUFFLE) <= 26) [timing, amount] = v(Q.L.SHUFFLE) ? [0, Q.legacyAmount(v(Q.L.SHUFFLE) - 1)] : [NONE, 0];
      if (has(Q.L.TIMING) && (v(Q.L.TIMING) < Q.TIMINGS.length || v(Q.L.TIMING) === NONE)) {
        timing = v(Q.L.TIMING);
        amount = timing === NONE ? 0 : Math.min(amount, Q.timingMax(timing));
      }
      if (has(Q.L.AMOUNT) && has(Q.L.AMOUNT + 1) && timing !== NONE) {
        const a = v(Q.L.AMOUNT) | (v(Q.L.AMOUNT + 1) << 8);
        if (a <= Q.timingMax(timing)) amount = a;
      }
      Q.setLineTiming(l, timing, amount);
    } else if (has(Q.L.SHUFFLE) && v(Q.L.SHUFFLE) <= 26) l[Q.L.SHUFFLE] = v(Q.L.SHUFFLE);
    if (has(Q.L.ROOT) && (v(Q.L.ROOT) < 12 || v(Q.L.ROOT) === NONE)) l[Q.L.ROOT] = v(Q.L.ROOT);
    if (has(Q.L.SCALE) && has(Q.L.SCALE + 1)) {
      const sc = v(Q.L.SCALE) | (v(Q.L.SCALE + 1) << 8);
      if (sc < 0x1000) Q.put16(l, Q.L.SCALE, sc);
    }
    if (l.slice(0, Q.L.LANES).some((x, k) => x !== before[k]) || l.slice(Q.L.TIMING, Q.L.AMOUNT + 2).some((x, k) => x !== beforeTiming[k])) l[Q.L.UNSAVED] = 1;
  }

  // 0.46: the steps a WRITE covers, all or nothing (seqspace.c lanes_onto); false: refused
  _writeSteps(l, off, src) {
    const view = l[Q.L.ENGINE] === Q.ENGINE.CC ? Q.CC_VIEW : Q.NOTE_VIEW;
    const from = Math.max(off, Q.LANES_AT);
    const to = Math.min(off + src.length, Q.LANES_END);
    if (to <= from) return true;
    if (to > Q.LANES_AT + view.length * Q.LANE_SIZE) return false;
    const next = new Map(); // k*64+i -> value
    for (let a = from - ((from - Q.LANES_AT) % 2); a < to; a += 2) {
      const k = Math.floor((a - Q.LANES_AT) / Q.LANE_SIZE);
      const i = ((a - Q.LANES_AT) % Q.LANE_SIZE) / 2;
      let v = Q.u16(l, a);
      if (a >= off && a < off + src.length) v = (v & 0xFF00) | src[a - off];
      if (a + 1 >= off && a + 1 < off + src.length) v = (v & 0x00FF) | (src[a + 1 - off] << 8);
      v = Q.s16(v);
      if (!Q.laneValueOk(view[k], v, this.fw)) return false;
      next.set(k * Q.STEPS + i, v);
    }
    let last = 0;
    const s0 = l[Q.L.START] % Q.STEPS;
    for (const [ki, v] of next) {
      const k = Math.floor(ki / Q.STEPS);
      const i = ki % Q.STEPS;
      Q.setStep(l, k, i, v);
      last = Math.max(last, ((i + Q.STEPS - s0) % Q.STEPS) + 1);
    }
    if (next.size) {
      l[Q.L.FILLED] = Math.max(l[Q.L.FILLED], l[Q.L.LENGTH], last);
      l[Q.L.UNSAVED] = 1;
    }
    return true;
  }

  // A line's length as SEQ LEN sets it (lanes.c line_set_length): the steps past it kept; longer
  // than the steps that hold something (filled, at least the old length), those repeat, counted
  // from the line's start. Filled: as far as the steps hold something now.
  _setLength(l, n) {
    let f = Math.min(Math.max(l[Q.L.FILLED], l[Q.L.LENGTH]), Q.STEPS);
    if (f && n > f) {
      const s0 = l[Q.L.START] % Q.STEPS;
      for (let k = 0; k < Math.min(l[Q.L.LANES], Q.MAX_LANES); k++) {
        const at = (i) => Q.laneAddr(k) + 2 * ((s0 + i) % Q.STEPS);
        for (let i = f; i < n; i++) l.copyWithin(at(i), at(i % f), at(i % f) + 2);
      }
      f = n;
    }
    l[Q.L.LENGTH] = n;
    l[Q.L.FILLED] = Math.max(f, n);
  }

  // the tempo playing: the own tempo of the arrangement recalled last, else the project's
  _tempoNow() {
    const a = this.proj[Q.P.ARR_LAST];
    const r = Q.arrAddr(a);
    const own = a < Q.ARRS && this.arrs[r] === 1 && this.arrs[r + Q.A.OWN_TEMPO] === 1;
    Q.put16(this.proj, Q.P.TEMPO_NOW, own ? Q.u16(this.arrs, r + Q.A.TEMPO) : Q.u16(this.proj, Q.P.TEMPO));
  }

  // ---- the "hardware"

  // An arrangement recalled on the unit: each track it sets takes its line, mute and chain.
  recall(a) {
    const ar = Q.readArr(this.arrs, a);
    if (!ar.used) return false;
    this.proj[Q.P.ARR_LAST] = a;
    ar.tracks.forEach((x, t) => {
      if (!x.sets) return;
      const r = Q.trackAddr(t);
      this.proj[r + Q.T.PLAYING] = x.line;
      this.proj[r + Q.T.MUTED] = x.muted ? 1 : 0;
      this.proj.set(x.chain ?? [NONE, NONE], r + Q.T.CHAIN);
    });
    this._tempoNow();
    this.changed();
    return true;
  }

  // A track goes on to its next line that holds something (in its chain, if it has one), as at a seam.
  nextLine(t) {
    const r = Q.trackAddr(t);
    const tr = Q.readTrack(this.proj, t);
    const [lo, hi] = tr.chain ?? [0, Q.LINES - 1];
    for (let k = 1; k <= hi - lo + 1; k++) {
      const n = lo + ((tr.playing - lo + k) % (hi - lo + 1));
      if (this.lines.has(Q.lineIndex(t, n))) {
        this.proj[r + Q.T.PLAYING] = n;
        this.changed();
        return n;
      }
    }
    return tr.playing;
  }

  // ---- kept in the browser (the demo): base64 of each image
  toJSON() {
    const b64 = (b) => btoa(String.fromCharCode(...b));
    return { proj: b64(this.proj), arrs: b64(this.arrs), lines: Object.fromEntries([...this.lines].map(([i, b]) => [i, b64(b)])) };
  }
  static fromJSON(o, fw) {
    const bytes = (s, n) => {
      const b = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
      if (b.length !== n) throw new Error('bad size');
      return b;
    };
    return new SeqUnit({
      fw, proj: bytes(o.proj, Q.PROJ_SIZE), arrs: bytes(o.arrs, Q.ARRS_SIZE),
      lines: new Map(Object.entries(o.lines || {}).map(([i, s]) => [Number(i), bytes(s, Q.LINE_SIZE)])),
    });
  }
}

// ---- 0.49: the unit's projects

// Room as the unit has it: 46 sectors of 4080 bytes for records; the controller's image takes 4160
export const ROOM = 46 * 4080;
const CTL_BYTES = 4 * (16 + 1024);
// About the bytes a project's records take on the unit (16 a record's head): the setup, each
// arrangement used, each line up to its lanes
export function bytesOf(u) {
  let n = 16 + 537;
  for (let a = 0; a < Q.ARRS; a++) if (u.arrs[Q.arrAddr(a)] === 1) n += 16 + Q.ARR_USED;
  for (const l of u.lines.values()) n += 16 + Q.LANES_AT + Math.min(l[Q.L.LANES], Q.MAX_LANES) * Q.LANE_SIZE;
  return n;
}
const okName = (b) => {
  let k = 0;
  while (k < 16 && b[k]) {
    if (b[k] < 0x20 || b[k] > 0x7E) return null;
    k++;
  }
  for (let j = k; j < 16; j++) if (b[j]) return null; // a character after the end
  return k && b[0] !== 0x20 ? String.fromCharCode(...b.subarray(0, k)) : null;
};

// 16 slots by name, one of them playing: `live` (the SeqUnit spaces 4-6 answer from) is its working
// version, slots[num].unit its saved one; the others as saved. 50, space 7 and the view spaces by
// the firmware's rules (fw/surface/project.c, seqspace.c): a view reads and writes a project's
// saved version, the one playing's view is the live one.
export class SeqProjects {
  constructor(live, { slots = null, num = 0 } = {}) {
    this.live = live;
    this.num = num;
    this.slots = slots ?? Array.from({ length: 16 }, () => null); // {name, unit}
    if (!this.slots[num]) this.slots[num] = { name: `Project ${num + 1}`, unit: SeqProjects.clone(live) };
    this.running = false; // a test: the unit playing
    this.onUpdate = null; // the mock: kept in the browser
    live.onSave = () => (this.slots[this.num].unit = SeqProjects.clone(live));
  }

  // a project's records as saved: what isn't saved counts as saved
  static clone(u) {
    const lines = new Map([...u.lines].map(([i, l]) => {
      const b = Uint8Array.from(l);
      b[Q.L.UNSAVED] = 0;
      return [i, b];
    }));
    return new SeqUnit({ fw: u.fw, proj: Uint8Array.from(u.proj), arrs: Uint8Array.from(u.arrs), lines });
  }
  // the live one made project u's, as a load does
  _become(u) {
    const c = SeqProjects.clone(u);
    Object.assign(this.live, { proj: c.proj, arrs: c.arrs, lines: c.lines, arrUnsaved: false });
    this.live.changed();
  }
  names() {
    return this.slots.map((s) => s?.name).filter(Boolean);
  }
  bytes(n) {
    const s = this.slots[n];
    if (!s) return 0;
    return n === this.num && this.live.anyUnsaved() ? bytesOf(s.unit) + bytesOf(this.live) : bytesOf(s.unit);
  }
  free() {
    let used = CTL_BYTES;
    for (let n = 0; n < 16; n++) used += this.bytes(n);
    return Math.max(0, ROOM - used);
  }
  _fits(src, to) {
    return bytesOf(src) <= this.free() + this.bytes(to);
  }

  // ---- space 7
  readUnit(addr, len) {
    if (addr + len > UNIT_LEN) return null;
    const b = new Uint8Array(UNIT_LEN).fill(0xFF);
    const put = (a, v, n) => {
      for (let k = 0; k < n; k++) b[a + k] = Math.floor(v / 256 ** k) & 0xFF;
    };
    b.set([1, 16, this.num, this.live.anyUnsaved() ? 1 : 0, this.running ? 1 : 0, 32, 16], 0);
    put(8, this.free(), 4);
    put(12, ROOM, 4);
    for (let n = 0; n < 16; n++) {
      const at = 0x20 + 32 * n;
      const s = this.slots[n];
      b.fill(0, at, at + 32);
      b[at] = s ? 1 : 0;
      put(at + 1, this.bytes(n), 3);
      if (s) for (let k = 0; k < s.name.length; k++) b[at + 16 + k] = s.name.charCodeAt(k);
    }
    return b.slice(addr, addr + len);
  }
  // a name written: renamed, or an empty project made (status 1: a name the unit refuses)
  writeUnit(addr, data) {
    if (addr + data.length > UNIT_LEN) return 1;
    let st = 0;
    for (let n = 0; n < 16; n++) {
      const at = 0x20 + 32 * n + 16;
      if (addr >= at + 16 || addr + data.length <= at) continue;
      const cur = this.readUnit(at, 16);
      for (let k = 0; k < 16; k++) if (at + k >= addr && at + k < addr + data.length) cur[k] = data[at + k - addr];
      const name = okName(cur);
      if (!name) {
        st = 1;
        continue;
      }
      if (this.slots[n]) this.slots[n].name = name;
      else this.slots[n] = { name, unit: new SeqUnit({ fw: this.live.fw }) };
    }
    this.onUpdate?.();
    return st;
  }

  // ---- the view spaces: project n's 4-6 (the one playing: live), or null when it isn't there
  view(n) {
    return n === this.num ? this.live : this.slots[n]?.unit ?? null;
  }
  viewWrite(n, space, addr, data) {
    const u = this.view(n);
    if (!u) return 1;
    const st = u.write(space, addr, data);
    if (u !== this.live) {
      for (const l of u.lines.values()) l[Q.L.UNSAVED] = 0; // written as saved
      u.arrUnsaved = false;
      this.onUpdate?.();
    }
    return st;
  }

  // ---- 50: {status, n}
  op(op, n, arg) {
    const there = (k) => k < 16 && !!this.slots[k];
    const done = (k) => (this.onUpdate?.(), { status: 0, n: k });
    const no = (status, k = n) => ({ status, n: k });
    switch (op) {
      case 1: { // LOAD n, arg 0 ask, 1 save first, 2 lose the edits
        if (!there(n) || arg > 2) return no(3);
        if (this.running) return no(2);
        if (arg === 0 && this.live.anyUnsaved()) return no(1);
        if (arg === 1 && this.live.save()) return no(5);
        this.num = n;
        this._become(this.slots[n].unit);
        return done(n);
      }
      case 2: { // SAVE AS n (7F: the first free)
        if (n === 0x7F) n = this.slots.findIndex((s) => !s);
        if (n < 0) return no(4, 0x7F);
        if (n >= 16) return no(3);
        if (n === this.num) return this.live.save() ? no(5) : done(n);
        if (!this._fits(this.live, n)) return no(4);
        const name = this.slots[n]?.name ?? newName(this.names(), this.slots[this.num].name);
        this.slots[n] = { name, unit: SeqProjects.clone(this.live) };
        this.num = n;
        this.live.save(); // nothing unsaved: it's what n holds
        return done(n);
      }
      case 3: // DELETE n: never the one playing
        if (!there(n) || n === this.num) return no(3);
        this.slots[n] = null;
        return done(n);
      case 4: { // COPY n over arg
        if (!there(n) || arg >= 16 || arg === n || arg === this.num) return no(3, arg);
        const src = n === this.num ? this.live : this.slots[n].unit;
        if (!this._fits(src, arg)) return no(4, arg);
        const name = this.slots[arg]?.name ?? newName(this.names(), this.slots[n].name);
        this.slots[arg] = { name, unit: SeqProjects.clone(src) };
        return done(arg);
      }
      default:
        return no(6);
    }
  }

  // ---- kept in the browser (the demo)
  toJSON() {
    return { num: this.num, slots: this.slots.map((s) => (s ? { name: s.name, unit: s.unit.toJSON() } : null)) };
  }
  static fromJSON(o, live) {
    if (!o || !Array.isArray(o.slots) || o.slots.length !== 16 || !(o.num >= 0 && o.num < 16)) throw new Error('bad projects');
    const slots = o.slots.map((s) => (s ? { name: String(s.name).slice(0, 16), unit: SeqUnit.fromJSON(s.unit, live.fw) } : null));
    return new SeqProjects(live, { slots, num: o.num });
  }
}

const UNIT_LEN = 0x20 + 32 * 16;
// the unit's rule for a new name (fw/surface/project.c project_new_name): "Song" -> "Song 2"
export function newName(names, from) {
  const stem = String(from || 'Project').replace(/ \d+$/, '');
  for (let k = 2; ; k++) {
    const tail = ` ${k}`;
    const n = stem.slice(0, 16 - tail.length).trimEnd() + tail;
    if (!names.includes(n)) return n;
  }
}
