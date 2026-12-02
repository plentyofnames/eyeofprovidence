// The Claude adapter, page side (as Plock's ar-bridge.js): window.EoP, an API for reading and
// editing the sequencer's lines from outside the UI, used by a Claude Code session through the
// MCP server (bcr32-fw/tools/eop_mcp.py) and handy in the browser console. It edits only through
// the editor's own edits (seqops.js), so each call is one undo step you see, collected until
// Send like any other edit. It never sends: writing to the BCR32 stays your Send.
//
// The bridge: with "Claude" on, the page opens a WebSocket to the local MCP server
// (ws://127.0.0.1:8767; localStorage 'eop.bridge.port') and answers its calls {id, method, params}
// with {id, result} or {id, error}. Off by default, and only on a local copy (localhost, a file)
// or the studio page behind a password (studio.html): the public index.html has no Claude button.
//
// Tracks 1-16; lines "T1-1" ... "T4-16" (or 1-64); steps 1-64.

import * as Q from './seq.js';
import * as O from './seqops.js';

export const isLocal = () => location.protocol === 'file:' || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
// the Claude button: a local copy, or the studio page (studio.html: the page behind a password,
// tools/build_studio.py, sets window.EOP_ADAPTER); never the public index.html
export const adapterOn = () => isLocal() || window.EOP_ADAPTER === true;

const DEFAULT_PORT = 8767;
const port = () => {
  try {
    return Number(localStorage.getItem('eop.bridge.port')) || DEFAULT_PORT;
  } catch {
    return DEFAULT_PORT;
  }
};

// ---------------------------------------------------------------- names

function trackOf(x) {
  const t = Number(x);
  if (!Number.isInteger(t) || t < 1 || t > Q.TRACKS) throw new Error(`track ${JSON.stringify(x)}: tracks are 1-16`);
  return t - 1;
}
function lineOf(x) {
  if (Number.isInteger(x) && x >= 1 && x <= Q.LINES) return x - 1;
  const m = /^\s*T([1-4])\s*-\s*(\d{1,2})\s*$/i.exec(String(x));
  if (m && +m[2] >= 1 && +m[2] <= 16) return (+m[1] - 1) * 16 + (+m[2] - 1);
  throw new Error(`line ${JSON.stringify(x)}: lines are "T1-1" … "T4-16" (or 1-64)`);
}
function linesOf(x) {
  if (x === 'all') return Array.from({ length: Q.LINES }, (_, n) => n);
  return (Array.isArray(x) ? x : [x]).map(lineOf);
}

// ---------------------------------------------------------------- the API

// app: {S, edit(fn, {label}) (one undo step), render(), job(label, fn), readHeads(t, j), readLine(t, n), undo(), redo(), seqOk()}
export function installAdapter(app) {
  const { S } = app;
  const track = (t) => Q.readTrack(S.seq.proj.img, t);
  const fw = () => S.seq.fw;
  const editable = () => Q.fwHas(fw(), 46) && !S.seq.readOnly;
  const ready = () => {
    if (!S.seq.loaded) throw new Error('The sequencer isn\'t read yet: connect (or start the demo) and open Sequencer.');
  };
  const lineRead = (t, n) => {
    const r = S.seq.peek(t, n);
    if (!r?.head) throw new Error(`${Q.lineName(n)} of track ${t + 1} isn't read: eop_read it first`);
    if (Q.readHead(r.img).has && !r.lanes) throw new Error(`${Q.lineName(n)} of track ${t + 1}: its steps aren't read: eop_read it first`);
    return r;
  };

  const EoP = {
    status() {
      const info = S.conn?.info;
      const out = {
        unit: info ? `${S.conn.name ?? 'BCR32'}: Rotary Club ${info.fwMajor}.${info.fwMinor}` : 'not connected',
        sequencer: S.seq.loaded, editable: S.seq.loaded && editable(),
        view: S.view === 'seq' ? { track: S.sv.track + 1, line: S.sv.line === null ? null : Q.lineName(S.sv.line) } : null,
        toSend: S.seq.loaded ? S.seq.summary() || 'nothing' : 'nothing',
      };
      if (S.seq.loaded) {
        out.tracks = Array.from({ length: Q.TRACKS }, (_, t) => {
          const tr = track(t);
          return { track: t + 1, machine: O.machineName(tr.machine), playing: Q.lineName(tr.playing), muted: !!tr.muted,
            chain: tr.chain ? `${Q.lineName(tr.chain[0])}–${Q.lineName(tr.chain[1])}` : null,
            linesRead: S.seq.trackState(t) === 'read' };
        });
      }
      if (S.seq.loaded && !editable()) out.note = 'This unit\'s firmware edits no steps (0.46 or later does): read and describe only.';
      return out;
    },

    help() {
      const lanes = {};
      for (const m of Q.MACHINE_ORDER) if (m !== Q.M.OFF) lanes[O.machineName(m)] = O.machineLanes(m).map((l) => l.name);
      return {
        naming: 'Tracks 1-16; lines "T1-1" … "T4-16" (bank T1-T4, key 1-16; or 1-64); steps 1-64 (a line plays its length from its start).',
        steps: 'A number, a list [1,5,9], "1-16", "1,5,9", "1-16/4" (every 4th from 1), "all", "loop" (the steps it plays: its length from its start; the default)',
        lanes,
        values: {
          MUTE: `"muted", "plays", or a trig condition: ${Q.GATE_VALUES.slice(2).join(', ')}`,
          PITCH: '"C3" (= 60), "F#2", "Bb3", or a MIDI number; a Knights Sampler: "+7" / "-12" semitones from the recording\'s speed (-18 … +24)',
          'VELO / GATE / DELAY': 'numbers: velocity 0-127 (0 plays nothing); an M303\'s gate 1-119 ticks; delay -60 … +60 ticks (120 a 16th)',
          'ACCENT / GLIDE (SLIDE) / SKIP': 'true or false',
          LENGTH: `a note value (${Q.NOTE_LENS.join(', ')}), 16ths as a number (1.5 = a dotted 16th), or ticks ("130t")`,
          CHORD: `"maj7", "+5" (an interval), "m7 +8va" / "-8va" (the root an octave up / down too), "no chord"; a voicing after it (0.47): ${Q.VOICINGS.join(', ')} ("maj7 inv 1", "m7 -8va auto"; auto: the inversion moving least from the chord before; open: drop 2; wide: the root and 5th an octave down; PITCH stays the root); Plaits Chords: ${Q.PLAITS_CHORDS.join(', ')}, "M7 inv2", "m7 +1oct"`,
          'CTRL α / β, CC 1-8': '"off", 0-127, "64 glide" (glides to the next step\'s value)',
          'STEP LEN': 'the step\'s length in steps: 0.5, 1, 1.5 … 4',
          RETRIG: 'notes a step (1-8), or {"notes":3,"roll":4,"fade":-2} (a roll over 1-8 steps, fading out -8 … in +8)',
          REC: '"off", or how long it records: a note value, or {"length":"1/16","delay":-3}',
          any: '{"raw": n}: the lane\'s value as the firmware stores it',
        },
        ops: O.OPS,
        rules: [
          'Edits happen in Eye of Providence only, as one undo step a call; the user sends them with Send. Never say the BCR32 changed.',
          'Read a line (eop_read) before describing or editing it; eop_describe it before editing to see what\'s there.',
          '"make": true on eop_apply makes an empty line first (the track\'s machine, 16 steps); Send makes it on the unit.',
          'Each line is a transaction: one failing op leaves that line unchanged unless "atomic": false.',
          'A muted step keeps its values; MUTE "plays" or a condition makes it sound. PITCH steps sound only where MUTE plays.',
        ],
      };
    },

    async read({ track: tx, lines = 'all' } = {}) {
      ready();
      const t = trackOf(tx);
      if (!S.conn || !app.seqOk()) throw new Error('Not connected to a unit with the sequencer: nothing to read from.');
      const ns = linesOf(lines);
      await app.job(`Reading track ${t + 1} for Claude`, async (j) => {
        if (S.seq.trackState(t) !== 'read') await app.readHeads(t, j);
        for (const n of ns) {
          const r = S.seq.peek(t, n);
          if (r && Q.readHead(r.img).has && (!r.lanes || r.lanesStale)) await S.seq.readLine(S.conn.dev, t, n, true);
        }
      });
      app.render();
      return ns.map((n) => {
        const hd = Q.readHead(S.seq.peek(t, n).img);
        return { line: Q.lineName(n), holds: hd.has, length: hd.has ? hd.length : undefined, unsaved: hd.has ? hd.unsaved : undefined };
      });
    },

    describe({ track: tx, line } = {}) {
      ready();
      const t = trackOf(tx);
      const n = lineOf(line);
      const r = lineRead(t, n);
      const tr = track(t);
      return { track: t + 1, line: Q.lineName(n), machine: O.machineName(tr.machine), playing: tr.playing === n,
        toSend: S.seq.lineDirty(t, n), ...O.describeLine(r.img, tr.machine) };
    },

    apply({ track: tx, lines, line, ops, make = false, dryRun = false, atomic = true } = {}) {
      ready();
      if (!editable()) throw new Error('This unit\'s firmware edits no steps: Rotary Club 0.46 or later does.');
      if (!Array.isArray(ops) || !ops.length) throw new Error('"ops": a list of ops (eop_help lists them)');
      const t = trackOf(tx);
      const tr = track(t);
      const ns = linesOf(lines ?? line ?? (S.sv.track === t && S.sv.line !== null ? Q.lineName(S.sv.line) : null));
      const results = [];
      const work = [];
      for (const n of ns) {
        const r = lineRead(t, n);
        const empty = !Q.readHead(r.img).has;
        if (empty && !make) {
          results.push({ line: Q.lineName(n), ok: false, error: 'empty: "make": true makes it first' });
          continue;
        }
        const b = empty ? Q.newLine(tr.machine) : Uint8Array.from(r.img);
        const failed = [];
        let changed = 0;
        ops.forEach((op, i) => {
          const keep = Uint8Array.from(b);
          try {
            changed += O.applyOp(b, op, { machine: tr.machine, fw: fw(), from: (ft, fl) => fromLine(ft, fl, t) });
          } catch (e) {
            b.set(keep);
            failed.push({ op: i, error: e.message });
          }
        });
        const ok = !failed.length;
        results.push({ line: Q.lineName(n), ok, made: empty || undefined, changed, failed: failed.length ? failed : undefined,
          kept: !ok && atomic ? 'nothing (atomic)' : undefined });
        if (ok || !atomic) work.push({ r, b, n, empty });
      }
      if (!dryRun && work.length) {
        app.edit(() => {
          for (const w of work) {
            if (w.empty) S.seq.makeLine(t, w.n, tr.machine);
            w.r.img.set(w.b);
          }
        }, { label: `Claude: ${ops.length} op${ops.length > 1 ? 's' : ''} on ${work.map((w) => Q.lineName(w.n)).join(', ')}` });
        app.render();
      }
      return { track: t + 1, dryRun: dryRun || undefined, results, toSend: S.seq.summary() || 'nothing' };
    },

    show({ track: tx, line, lane, steps } = {}) {
      ready();
      const t = trackOf(tx);
      S.view = 'seq';
      S.sv.tab = 'tracks';
      S.sv.track = t;
      if (line !== undefined) S.sv.line = lineOf(line);
      if (lane !== undefined && S.sv.line !== null) {
        const l = O.laneByName(track(t).machine, lane);
        const st = steps ? O.parseSteps(steps) : [0];
        S.sv.sel = { t, n: S.sv.line, id: l.id, a: Math.min(...st), b: Math.max(...st) };
        S.sv.page = Math.min(...st) >= 32 ? 1 : 0;
      }
      app.render();
      return { shown: { track: t + 1, line: S.sv.line === null ? null : Q.lineName(S.sv.line) } };
    },

    undo() {
      return { undone: app.undo() };
    },
    redo() {
      return { redone: app.redo() };
    },
  };

  // another line's bytes for "copy": read, holding something
  function fromLine(ft, fl, t0) {
    const t = ft === undefined ? t0 : trackOf(ft);
    const r = S.seq.peek(t, lineOf(fl));
    return r?.lanes && Q.readHead(r.img).has ? r.img : null;
  }

  window.EoP = EoP;
  return EoP;
}

// ---------------------------------------------------------------- the bridge

// The Claude button's link: off, 'wait' (no server yet), 'on'. onChange(state) redraws the button.
export function makeBridge(EoP, onChange) {
  let ws = null;
  let want = false;
  let timer = 0;
  let state = 'off';
  const setState = (s) => {
    state = s;
    onChange?.(s);
  };
  function open() {
    if (!want) return;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port()}`);
    } catch {
      retry();
      return;
    }
    ws.onopen = () => setState('on');
    ws.onclose = () => {
      ws = null;
      if (want) {
        setState('wait');
        retry();
      }
    };
    ws.onerror = () => {};
    ws.onmessage = async (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      const f = EoP[msg.method];
      let reply;
      try {
        if (typeof f !== 'function') throw new Error(`no method ${msg.method}`);
        reply = { id: msg.id, result: (await f(msg.params || {})) ?? null };
      } catch (e) {
        reply = { id: msg.id, error: e.message || String(e) };
      }
      ws?.send(JSON.stringify(reply));
    };
  }
  function retry() {
    clearTimeout(timer);
    timer = setTimeout(open, 3000);
  }
  return {
    get state() {
      return state;
    },
    toggle() {
      want = !want;
      clearTimeout(timer);
      if (want) {
        setState('wait');
        open();
      } else {
        ws?.close();
        ws = null;
        setState('off');
      }
    },
  };
}
