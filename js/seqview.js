// The sequencer view (spaces 4-6, 0.39 on): the project with its jacks, the tracks with their
// lines (settings editable, steps shown), the arrangements. Built by app.js into #main; every
// change goes through ctx.edit (one undo step, collected until Send).
//
// ctx: {S, edit(fn, {key, label}), render(), need(t, n), retry() (a read cancelled or failed),
//       ui: {numField, selectField, check}, note: null or the reason it can't show (firmware, offline),
//       clip: seqclip.js's copy, paste, move and delete}
// What the unit's firmware lacks (S.seq.fw, seq.js fwHas) isn't shown. From 0.46 a line's steps
// are edited too (seqops.js): a cell picks a step of a lane, the bar above the grid sets it. Lines
// are picked one, or a run with shift (S.sv.lsel: its anchor), to copy, paste, move or delete.

import { h } from './dom.js';
import * as Q from './seq.js';
import * as O from './seqops.js';
import { lineNames } from './seqclip.js';

const range = (a, b) => Array.from({ length: b - a }, (_, k) => a + k);
const bpm = (v) => (v / 100).toFixed(2);
// a timing's amounts as the panel's knob has them: every whole %, the Stolperbeats settings between
// (their Shuffle n), and one set otherwise (from a host)
function amountOpts(shape, now) {
  const steps = Q.timingSteps(shape);
  if (!steps.includes(now)) steps.push(now);
  return steps.sort((a, b) => a - b).map((a) => ({ value: a, label: Q.timingPct(a) + (Q.timingStop(shape, a) ? ` · s${Q.timingStop(shape, a)}` : '') }));
}
const timingOpts = () => Q.TIMINGS.map((t, k) => ({ value: k, label: t.name }));
const opts = (labels, from = 0) => labels.map((label, k) => ({ value: k + from, label }));

let ctx;
let ui;
let S;
const has = (since) => Q.fwHas(S.seq.fw, since);
const paused = (key) => S.seqPaused?.key === key;
// copy, paste, move and delete of lines and tracks (ctx.clip): 0.48 (lines emptied, made again)
const canClip = () => !!ctx.clip && has(48) && !S.seq.readOnly;
const busy = () => !!S.job;

export function seqView(c) {
  ctx = c;
  ui = c.ui;
  S = c.S;
  const sv = S.sv;
  const seq = S.seq;
  if (c.note) return [h('div', { class: 'sq-note' }, c.note.text, ' ', c.note.actions)];
  if (!seq.loaded) return [h('div', { class: 'reading' }, 'Reading the sequencer…')];
  const p = Q.readProject(seq.proj.img);
  const tabs = [['project', 'Project', seq.projectDirty()], ['tracks', 'Tracks', seq.tracksDirty()], ['arrs', 'Arrangements', range(0, Q.ARRS).some((a) => seq.arrDirty(a))]];
  const bar = h('div', { class: 'sq-bar' },
    h('div', { class: 'tabs pages sq-tabs' }, tabs.map(([k, label, dirty]) =>
      h('button', { class: (sv.tab === k ? 'on' : '') + (dirty ? ' dirty' : ''), onclick: () => ((sv.tab = k), (sv.ask = null), ctx.render()) }, h('b', {}, label)))),
    seq.readOnly ? h('span', { class: 'sq-now', title: `Its layout: version ${p.version}, ${p.tracks} tracks of ${p.trackBytes} bytes, ${p.arrs} arrangements, ${p.lines} lines. This editor knows version 1, 16 of 32, 64, 64.` }, 'read-only') : null,
    h('span', { class: 'sq-now', title: 'On the BCR32: the arrangement recalled last, the tempo playing' },
      `${Q.arrName(p.arrLast)} · ${bpm(p.tempoNow)} BPM`));
  const body = sv.tab === 'project' ? projectTab(p) : sv.tab === 'arrs' ? arrsTab(p) : tracksTab(p);
  return [bar, body];
}

// ⌘C, ⌘V, ⌫ and Escape in the view (app.js passes them on): the steps picked in the grid while
// it has the focus, else the lines picked, or the arrangement shown. True: taken.
export function seqKey(kind) {
  if (!ctx || !S.seq.loaded || ctx.note) return false;
  const sv = S.sv;
  if (kind === 'escape') {
    if (!sv.ask) return false;
    sv.ask = null;
    ctx.render();
    return true;
  }
  if (busy()) return kind !== 'delete';
  if (sv.tab === 'arrs') {
    if (kind === 'copy' && Q.readArr(S.seq.arrs.img, sv.arr).used) ctx.clip.copyArr(sv.arr);
    else if (kind === 'paste' && S.clip?.arr) ctx.clip.pasteArr(sv.arr);
    else return false;
    return true;
  }
  if (sv.tab !== 'tracks') return false;
  const t = sv.track;
  if (document.activeElement?.closest?.('.sq-grid-wrap')) {
    const n = sv.line;
    const r = S.seq.peek(t, n);
    if (!r?.lanes || kind === 'delete' || !has(46) || S.seq.readOnly) return false;
    const lanes = O.machineLanes(Q.readTrack(S.seq.proj.img, t).machine).filter((l) => Q.laneOf(r.img, l.id) >= 0);
    const sel = selOf(t, n, lanes);
    if (!sel) return false;
    if (kind === 'copy') ctx.clip.copySteps(t, n, sel.id, sel.steps, lanes.find((l) => l.id === sel.id)?.name ?? '');
    else if (S.clip?.steps) ctx.clip.pasteSteps(t, n, sel.steps[0]);
    else return false;
    queueMicrotask(() => document.querySelector('.sq-grid-wrap')?.focus({ preventScroll: true }));
    return true;
  }
  if (!canClip()) return false;
  const picked = lineSel(t);
  if (kind === 'copy') ctx.clip.copyLines(t, picked);
  else if (kind === 'paste' && S.clip?.lines) ctx.clip.pasteLines(t, picked[0]);
  else if (kind === 'delete') ctx.clip.deleteLines(t, picked);
  else return false;
  return true;
}

// ---------------------------------------------------------------- shared bits

function srow(label, control, { dirty = false, enabled = true, hint, title } = {}) {
  return h('div', { class: 'row' + (enabled ? '' : ' disabled') + (dirty ? ' dirty' : ''), title },
    h('label', {}, label),
    h('div', { class: 'ctl' }, control, hint ? h('span', { class: 'hint' }, hint) : null));
}
function box(title, children, { cls = '', extra = null } = {}) {
  return h('section', { class: 'sq-box ' + cls }, h('h3', {}, h('span', {}, title), extra), children);
}
const bpmField = (key, value, onCommit, disabled) => ui.numField(key, value, 3000, 30000, onCommit, disabled, 100); // BPM x 100
// A chain with its first (end 0) or last (end 1) line picked as v: first before last, or none
function chainWith(chain, end, v) {
  if (v === Q.NONE) return null;
  const [lo, hi] = chain ?? [Q.NONE, Q.NONE];
  return end ? [lo === Q.NONE || lo >= v ? Math.max(v - 1, 0) : lo, v] : [v, hi === Q.NONE || hi <= v ? Math.min(v + 1, Q.LINES - 1) : hi];
}
// What a read cancelled or failed left: not read, and a button to read it
const notRead = (text) => h('p', { class: 'hint' }, text, ' ', h('button', { class: 'small', onclick: () => ctx.retry() }, 'Read'));
const trackLabel = (t) => `${t + 1} ${Q.MACHINE_SHORT[Q.readTrack(S.seq.proj.img, t).machine] ?? '?'}`;
const lineOptions = (none = false) => [...(none ? [{ value: Q.NONE, label: 'none' }] : []), ...range(0, Q.LINES).map((n) => ({ value: n, label: Q.lineName(n) }))];
// A question before a paste, move or delete (seqclip.js ask): its row in the box it came from
function askRow(box, key) {
  const x = S.sv.ask;
  if (!x || x.box !== box || x.key !== key) return null;
  return h('div', { class: 'sq-ask' }, h('span', {}, x.text),
    h('button', { class: 'small danger', disabled: busy(), onclick: () => ((S.sv.ask = null), x.go()) }, x.button),
    h('button', { class: 'small', onclick: () => ((S.sv.ask = null), ctx.render()) }, 'Cancel'));
}
const tools = (...items) => h('div', { class: 'sq-tools' }, items);

// ---------------------------------------------------------------- project

function projectTab(p) {
  const r = S.seq.proj;
  const img = r.img;
  const set = (name, label) => (v) => ctx.edit(() => Q.setProject(img, name, v), { key: 'p' + name, label });
  const ch = (off, n = 1) => r.changed(off, n);
  const scaleOpts = Q.SCALES.map((s) => ({ value: s.mask, label: s.name }));
  if (!Q.SCALES.some((s) => s.mask === p.scale)) scaleOpts.push({ value: p.scale, label: Q.scaleName(p.scale) });
  const proj = box('Project', h('div', { class: 'fields' },
    srow('Tempo', bpmField('ptempo', p.tempo, set('tempo', 'project tempo')), { dirty: ch(Q.P.TEMPO, 2), hint: 'BPM' }),
    ...(has(51) ? [
      srow('Timing', ui.selectField('ptiming', timingOpts(), p.timing, set('timing', 'timing')), { dirty: ch(Q.P.TIMING, 3), title: 'The Stolperbeats timings; a line\'s own wins' }),
      srow('Amount', ui.selectField('pamount', amountOpts(p.timing, p.amount), p.amount, set('amount', 'timing amount')),
        { dirty: ch(Q.P.TIMING, 3), title: '50 % straight, as the Rytm\'s swing; s: the Stolperbeats setting (their Shuffle n)' }),
    ] : [srow('Shuffle', ui.selectField('pshuffle', range(0, 26).map((v) => ({ value: v, label: `${50 + v} %` })), p.shuffle, set('shuffle', 'shuffle')), { dirty: ch(Q.P.SHUFFLE) })]),
    srow('Sync', ui.selectField('psync', opts(Q.SYNCS), p.sync, set('sync', 'sync')), { dirty: ch(Q.P.SYNC) }),
    srow('Clock in', ui.selectField('pclock', opts(Q.CLOCK_INS), p.clockIn, set('clockIn', 'clock in')), { dirty: ch(Q.P.CLOCK_IN) }),
    has(40) ? srow('Clock out', ui.selectField('pclockout', Q.CLOCK_OUTS.map(([value, label]) => ({ value, label })), p.clockOut, set('clockOut', 'clock out')),
      { dirty: ch(Q.P.CLOCK_OUT), title: 'MIDI clock, Start and Stop' }) : null,
    srow('PC in', ui.selectField('ppcin', opts(Q.PC_INS), p.pcIn, set('pcIn', 'PC in')), { dirty: ch(Q.P.PC_IN) }),
    srow('PC out', ui.selectField('ppcout', opts(Q.PC_OUTS), p.pcOut, set('pcOut', 'PC out')), { dirty: ch(Q.P.PC_OUT) }),
    srow('PC channel', ui.selectField('ppcch', range(0, 16).map((v) => ({ value: v, label: String(v + 1) })), p.pcCh, set('pcCh', 'PC channel')), { dirty: ch(Q.P.PC_CH) }),
    has(40) ? srow('Transpose', ui.selectField('ptrch', [{ value: 0, label: 'off' }, ...range(1, 17).map((v) => ({ value: v, label: `ch ${v}` }))], p.transposeCh,
      set('transposeCh', 'transpose channel')), { dirty: ch(Q.P.TRANSPOSE_CH), title: 'Notes on this channel transpose the tracks that follow (C3: none)' }) : null,
    srow('Scale', ui.selectField('pscale', scaleOpts, p.scale, set('scale', 'scale')), { dirty: ch(Q.P.SCALE, 2), title: 'The default for lines without their own' }),
    srow('Root', ui.selectField('proot', opts(Q.ROOTS), p.root, set('root', 'root')), { dirty: ch(Q.P.ROOT) }),
    srow('Reset', ui.selectField('preset', [{ value: 0, label: 'off' }, ...range(1, 65).map((v) => ({ value: v, label: `${v} steps` }))], p.reset, set('reset', 'reset')),
      { dirty: ch(Q.P.RESET), title: 'Every track back to its start every n 16ths' }),
    srow('Change', ui.selectField('pchange', range(1, 65).map((v) => ({ value: v, label: `${v} steps` })), p.change, set('change', 'change')),
      { dirty: ch(Q.P.CHANGE), enabled: !p.reset, title: 'The seam while the reset is off' }),
    srow('Recalled', h('span', { class: 'ro' }, Q.arrName(p.arrLast)), { title: 'The arrangement recalled last (read-only)' }),
    srow('Playing', h('span', { class: 'ro' }, `${bpm(p.tempoNow)} BPM`), { title: 'The tempo playing (read-only)' }),
    has(40) ? srow('Transposed', h('span', { class: 'ro' }, p.transpose > 0 ? `+${p.transpose}` : String(p.transpose)), { title: 'The keyboard\'s transpose now (read-only)' }) : null));
  return h('div', { class: 'sq-cols' }, proj, jacksBox(p));
}

function jacksBox(p) {
  const r = S.seq.proj;
  const img = r.img;
  const tracks = [{ value: Q.NONE, label: 'none' }, ...range(0, Q.TRACKS).map((t) => ({ value: t, label: `Track ${trackLabel(t)}` }))];
  const rows = range(0, 8).map((j) => {
    const jk = p.jacks[j];
    const cv = j < 4;
    const none = jk.track === Q.NONE;
    const kinds = opts(cv ? Q.cvKinds(none ? null : Q.readTrack(img, jk.track).machine) : Q.GATE_KINDS).slice(1);
    if (!cv && !none && Q.readTrack(img, jk.track).machine === Q.M.KNIGHTS) kinds[2].label = 'record'; // its accent gate is the record
    const setJ = (track, kind) => ctx.edit(() => Q.setJack(img, j, track, kind), { label: Q.JACK_NAMES[j] });
    const high = Q.jackHigh(img, j);
    const levelDirty = !!r.dev && ((img[Q.P.LEVELS] ^ r.dev[Q.P.LEVELS]) >> j) & 1;
    return srow(Q.JACK_NAMES[j], [
      ui.selectField(`jt${j}`, tracks, jk.track, (t) => setJ(t, jk.kind || 1)),
      ui.selectField(`jk${j}`, none ? [{ value: 0, label: '–' }] : kinds, none ? 0 : jk.kind, (k) => setJ(jk.track, k), none),
      ui.check(`jl${j}`, high, true, cv ? '0–10 V' : '10 V', (on) => ctx.edit(() => Q.setJackHigh(img, j, on), { label: `${Q.JACK_NAMES[j]} level` })),
    ], { dirty: r.changed(Q.jackAddr(j), 2) || !!levelDirty });
  });
  return box('Jacks', h('div', { class: 'fields jacks' }, rows));
}

// ---------------------------------------------------------------- tracks and lines

function tracksTab(p) {
  const sv = S.sv;
  const seq = S.seq;
  const t = sv.track;
  const tr = Q.readTrack(seq.proj.img, t);
  if (sv.line === null || sv.line === undefined) sv.line = tr.playing < Q.LINES ? tr.playing : 0;
  ctx.need(t, sv.line);
  const strip = h('div', { class: 'sq-strip' }, range(0, Q.TRACKS).map((k) => {
    const x = Q.readTrack(seq.proj.img, k);
    return h('button', {
      class: 'sq-trk' + (k === t ? ' on' : '') + (x.machine === Q.M.OFF ? ' off' : '') + (x.muted ? ' muted' : '') + (seq.trackDirty(k) ? ' dirty' : ''),
      title: `Track ${k + 1}: ${Q.MACHINES[x.machine] ?? '?'}, ch ${x.channel + 1}${x.muted ? ', muted' : ''}, playing ${Q.lineName(x.playing)}`,
      onclick: () => {
        sv.track = k;
        sv.line = x.playing < Q.LINES ? x.playing : 0;
        sv.lsel = null;
        sv.ask = null;
        ctx.render();
      },
    }, h('b', {}, k + 1), h('span', {}, Q.MACHINE_SHORT[x.machine] ?? '?'), h('small', {}, x.muted ? 'muted' : Q.lineName(x.playing)));
  }));
  return [strip, h('div', { class: 'sq-cols' }, trackBox(t, tr), linesBox(t, tr), lineBox(t, sv.line, tr)), stepsBox(t, sv.line, tr)];
}

function trackBox(t, tr) {
  const r = S.seq.proj;
  const img = r.img;
  const base = Q.trackAddr(t);
  const ch = (k, n = 1) => r.changed(base + k, n);
  const set = (name) => (v) => ctx.edit(() => Q.setTrack(img, t, name, v), { key: `t${t}${name}`, label: `track ${t + 1} ${name}` });
  const sender = (w) => {
    const type = w ? tr.bType : tr.aType;
    const cc = w ? tr.bCc : tr.aCc;
    const name = Q.controlName(tr.machine, type, cc);
    return srow(tr.machine === Q.M.CC ? `CC ${w + 1}` : w ? 'CTRL β' : 'CTRL α', [
      ui.selectField(`ts${w}`, opts(Q.SENDERS), type, set(w ? 'bType' : 'aType')),
      type === 1 ? ui.numField(`tc${w}`, cc, 0, 127, set(w ? 'bCc' : 'aCc')) : null,
      name ? h('span', { class: 'hint' }, name) : null,
    ], { dirty: ch(w ? Q.T.B_TYPE : Q.T.A_TYPE, 2) });
  };
  const machines = Q.machinesFor(S.seq.fw).map((m) => ({ value: m, label: Q.MACHINES[m] }));
  if (!machines.some((o) => o.value === tr.machine)) machines.push({ value: tr.machine, label: Q.MACHINES[tr.machine] ?? `machine ${tr.machine}`, disabled: true });
  const rows = [
    srow('Machine', ui.selectField('tmach', machines, tr.machine, set('machine')), { dirty: ch(Q.T.MACHINE) }),
    srow('Channel', ui.selectField('tch', range(0, 16).map((v) => ({ value: v, label: String(v + 1) })), tr.channel, set('channel')), { dirty: ch(Q.T.CHANNEL) }),
    srow('Output', ui.selectField('tout', opts(Q.OUTPUTS), tr.output, set('output')), { dirty: ch(Q.T.OUTPUT) }),
    sender(0), sender(1),
    srow('Muted', ui.check('tmute', tr.muted, true, '', set('muted')), { dirty: ch(Q.T.MUTED) }),
    has(40) ? srow('Transpose', ui.check('tfollows', tr.follows, true, 'follows', set('follows')), { dirty: ch(Q.T.FOLLOWS), title: 'It follows the keyboard\'s transpose' }) : null,
  ];
  if (tr.machine === Q.M.PLAITS) {
    rows.push(
      srow('Chord CC', ui.numField('tccc', tr.chordCc, 0, 127, set('chordCc')), { dirty: ch(Q.T.CHORD_CC) }),
      srow('Chord trim', ui.numField('tctrim', tr.chordTrim, -20, 20, set('chordTrim')), { dirty: ch(Q.T.CHORD_TRIM), hint: '±20' }),
      srow('TIMBRE CC', ui.selectField('ttcc', [{ value: 128, label: 'none' }, ...range(0, 128).map((v) => ({ value: v, label: String(v) }))], tr.timbreCc, set('timbreCc')), { dirty: ch(Q.T.TIMBRE_CC) }),
      srow('TIMBRE trim', ui.numField('tttrim', tr.timbreTrim, -20, 20, set('timbreTrim'), tr.timbreCc === 128), { dirty: ch(Q.T.TIMBRE_TRIM), enabled: tr.timbreCc !== 128, hint: '±20' }));
  }
  if (tr.machine === Q.M.KNIGHTS) rows.push(srow('TIME', ui.selectField('twin', opts(Q.WINDOWS), tr.window, set('window')), { dirty: ch(Q.T.WINDOW), title: 'The Typhoon\'s TIME window' }));
  if (tr.machine === Q.M.CC) {
    // a CC machine's CC 3-8 (0.41): what each sends
    tr.ccSenders.forEach((x, j) => {
      const k = j + 2;
      const put = (type, cc) => ctx.edit(() => Q.setCcSender(img, t, k, type, cc), { key: `t${t}cc${k}`, label: `track ${t + 1} CC ${k + 1}` });
      rows.push(srow(`CC ${k + 1}`, [
        ui.selectField(`tcs${k}`, opts(Q.SENDERS), x.type, (v) => put(v, x.cc)),
        x.type === 1 ? ui.numField(`tcn${k}`, x.cc, 0, 127, (v) => put(x.type, v)) : null,
      ], { dirty: ch(Q.T.CC_SENDERS + 2 * j, 2) }));
    });
  }
  rows.push(srow('Playing', h('span', { class: 'ro' }, Q.lineName(tr.playing)), { title: 'Read-only' }));
  rows.push(chainRow('tchain', tr.chain, (v) => set('chain')(v), ch(Q.T.CHAIN, 2)));
  const c = S.clip?.track;
  const bar = canClip() ? tools(
    h('button', { class: 'small', disabled: busy(), title: 'Its settings and its 64 lines', onclick: () => ctx.clip.copyTrack(t) }, 'Copy'),
    h('button', { class: 'small', disabled: busy() || !c, title: c ? `Track ${c.t + 1} copied: its settings and lines here` : 'Nothing copied',
      onclick: () => ctx.clip.pasteTrack(t) }, 'Paste'),
    h('button', { class: 'small danger-outline', disabled: busy(), title: 'Empties its 64 lines; Send deletes them on the BCR32', onclick: () => ctx.clip.deleteLines(t, range(0, Q.LINES)) }, 'Delete lines'),
    c ? h('span', { class: 'hint' }, `track ${c.t + 1} copied`) : null) : null;
  return box(`Track ${t + 1}`, [h('div', { class: 'fields' }, rows), bar, askRow('track', `track${t}`)]);
}

// A chain: first and last line (first before last), or none
function chainRow(key, chain, onSet, dirty, enabled = true) {
  const [lo, hi] = chain ?? [Q.NONE, Q.NONE];
  return srow('Chain', [
    ui.selectField(key + 'a', lineOptions(true), lo, (v) => onSet(chainWith(chain, 0, v)), !enabled),
    h('span', { class: 'hint' }, '–'),
    ui.selectField(key + 'b', lineOptions(true), hi, (v) => onSet(chainWith(chain, 1, v)), !enabled),
  ], { dirty, enabled, title: 'Lines first to last, each once through, then the first again' });
}

// The lines picked on track t: the one shown, or the run from the anchor to it (shift-click)
function lineSel(t) {
  const x = S.sv.lsel;
  const n = S.sv.line ?? 0;
  if (!x || x.t !== t || x.a === n) return [n];
  return range(Math.min(x.a, n), Math.max(x.a, n) + 1);
}
function pickLine(t, n, extend) {
  const x = S.sv.lsel;
  S.sv.lsel = { t, a: extend ? (x?.t === t ? x.a : S.sv.line ?? n) : n };
  S.sv.line = n;
  S.sv.ask = null;
  ctx.render();
}

function linesBox(t, tr) {
  const seq = S.seq;
  const state = seq.trackState(t);
  const picked = lineSel(t);
  const cells = range(0, 4).map((bank) => h('div', { class: 'sq-prow' },
    h('span', { class: 'sq-plabel' }, `T${bank + 1}`),
    range(0, 16).map((k) => {
      const n = bank * 16 + k;
      const r = seq.peek(t, n);
      const head = r?.head ? Q.readHead(r.img) : null;
      const inChain = tr.chain && n >= tr.chain[0] && n <= tr.chain[1];
      const cls = 'sq-cell' + (n === S.sv.line ? ' sel' : picked.length > 1 && picked.includes(n) ? ' rng' : '') + (!head ? ' unknown' : head.has ? ' has' : '') + (head?.unsaved ? ' unsaved' : '')
        + (n === tr.playing ? ' playing' : '') + (inChain ? ' chain' : '') + (S.seq.lineDirty(t, n) ? ' dirty' : '');
      const what = !head ? 'not read' : head.has ? `${head.length} steps${head.unsaved ? ', unsaved' : ''}` : 'empty';
      return h('button', { class: cls, title: `${Q.lineName(n)}: ${what}${n === tr.playing ? ', playing' : ''}${inChain ? ', in the chain' : ''}`,
        onclick: (ev) => pickLine(t, n, ev.shiftKey) }, k + 1);
    })));
  const legend = h('div', { class: 'sq-legend' },
    h('span', { class: 'sq-cell has' }, ''), 'holds',
    h('span', { class: 'sq-cell has playing' }, ''), 'playing',
    h('span', { class: 'sq-cell has unsaved' }, ''), 'unsaved',
    h('span', { class: 'sq-cell' }, ''), 'empty');
  let bar = null;
  if (canClip()) {
    const c = S.clip?.lines;
    const at = picked[0];
    const held = picked.some((n) => {
      const r = seq.peek(t, n);
      return !r?.head || r.img[Q.L.HAS] === 1;
    });
    const from = c ? `${lineNames(c.ns)}${c.t !== t ? ` of track ${c.t + 1}` : ''}` : '';
    bar = tools(
      h('button', { class: 'small', disabled: busy(), title: `${lineNames(picked)} (⌘C); shift-click picks a run`, onclick: () => ctx.clip.copyLines(t, picked) }, 'Copy'),
      h('button', { class: 'small', disabled: busy() || !c, title: c ? `${from} from ${Q.lineName(at)} on (⌘V)` : 'Nothing copied', onclick: () => ctx.clip.pasteLines(t, at) }, 'Paste'),
      h('button', { class: 'small', disabled: busy() || !c || (c.t === t && c.ns[0] === at), title: c ? `${from} to ${Q.lineName(at)} on, emptied where they were` : 'Nothing copied',
        onclick: () => ctx.clip.moveLines(t, at) }, 'Move here'),
      h('button', { class: 'small danger-outline', disabled: busy() || !held, title: `${lineNames(picked)} (⌫): Send deletes ${picked.length > 1 ? 'them' : 'it'} on the BCR32`,
        onclick: () => ctx.clip.deleteLines(t, picked) }, 'Delete'),
      h('span', { class: 'hint' }, [picked.length > 1 ? lineNames(picked) : '', from ? `${from} copied` : ''].filter(Boolean).join(' · ')));
  }
  return box('Lines', [h('div', { class: 'sq-picker' }, cells), bar, askRow('lines', `lines${t}`), legend], {
    cls: 'lines',
    extra: state === 'stale' ? h('span', { class: 'hint' }, ' · changed on the unit') : !state && !paused(`${t}/h`) ? h('span', { class: 'hint' }, ' · not read') : null,
  });
}

function lineBox(t, n, tr) {
  const r = S.seq.peek(t, n);
  const title = `Line ${Q.lineName(n)}`;
  if (!r?.head) return box(title, paused(`${t}/h`) ? notRead('Not read.') : h('p', { class: 'hint' }, S.conn?.info ? 'Reading…' : 'Not read.'), { cls: 'line' });
  const img = r.img;
  const hd = Q.readHead(img);
  const p = Q.readProject(S.seq.proj.img);
  const set = (name) => (v) => ctx.edit(() => Q.setLine(img, name, v), { key: `l${r.index}${name}`, label: `${Q.lineName(n)} ${name}` });
  const ch = (k, n2 = 1) => r.changed(k, n2);
  const off = !hd.has; // an empty line's settings can't be written
  const flags = [hd.has ? null : 'empty', hd.unsaved ? 'unsaved' : null, n === tr.playing ? 'playing' : null, hd.has ? Q.ENGINES[hd.engine] : null].filter(Boolean).join(' · ');
  const scaleOpts = [{ value: 0, label: `project's (${Q.scaleName(p.scale)})` }, ...Q.SCALES.map((s) => ({ value: s.mask, label: s.name }))];
  if (hd.scale && !Q.SCALES.some((s) => s.mask === hd.scale)) scaleOpts.push({ value: hd.scale, label: Q.scaleName(hd.scale) });
  const rows = [
    srow('Length', ui.numField('llen', hd.length, 1, 64, set('length'), off), { dirty: ch(Q.L.LENGTH), enabled: !off, hint: 'steps' }),
    srow('Start', ui.selectField('lstart', range(0, 64).map((v) => ({ value: v, label: `step ${v + 1}` })), hd.start, set('start'), off), { dirty: ch(Q.L.START), enabled: !off }),
    srow('Offset', ui.numField('loff', hd.offset, 0, Math.max(0, hd.length - 1), set('offset'), off), { dirty: ch(Q.L.OFFSET), enabled: !off, hint: `0–${Math.max(0, hd.length - 1)}` }),
    srow('Step', ui.selectField('lstep', opts(Q.STEP_NAMES), hd.step, set('step'), off), { dirty: ch(Q.L.STEP), enabled: !off }),
    srow('Direction', ui.selectField('ldir', opts(Q.DIRECTIONS), hd.direction, set('direction'), off), { dirty: ch(Q.L.DIRECTION), enabled: !off }),
    ...(has(51) ? lineTimingRows(img, n, r, hd, p, off) : [srow('Shuffle', ui.selectField('lshuf', [{ value: 0, label: `project's (${50 + p.shuffle} %)` }, ...range(1, 27).map((v) => ({ value: v, label: `${49 + v} %` }))], hd.shuffle, set('shuffle'), off),
      { dirty: ch(Q.L.SHUFFLE), enabled: !off })]),
    srow('Root', ui.selectField('lroot', [{ value: Q.NONE, label: `project's (${Q.ROOTS[p.root] ?? '?'})` }, ...opts(Q.ROOTS)], hd.root, set('root'), off), { dirty: ch(Q.L.ROOT), enabled: !off }),
    srow('Scale', ui.selectField('lscale', scaleOpts, hd.scale, set('scale'), off), { dirty: ch(Q.L.SCALE, 2), enabled: !off }),
  ];
  const make = off && has(46) && !S.seq.readOnly
    ? h('button', { class: 'small', title: 'An empty line of this track\'s machine, to edit here; Send makes it on the BCR32',
      onclick: () => ctx.edit(() => S.seq.makeLine(t, n, tr.machine), { label: `make ${Q.lineName(n)}` }) }, 'Make line')
    : null;
  return box(title, [make, h('div', { class: 'fields' }, rows)], { cls: 'line', extra: flags ? h('span', { class: 'hint' }, ' · ' + flags) : null });
}

// 0.51: a line's timing (the project's, or its own: leaving the project's takes its amount) and amount
function lineTimingRows(img, n, r, hd, p, off) {
  const own = hd.timing !== Q.NONE;
  const edit = (fn, what) => ctx.edit(fn, { key: `l${r.index}${what}`, label: `${Q.lineName(n)} ${what}` });
  const dirty = r.changed(Q.L.TIMING, 4);
  return [
    srow('Timing', ui.selectField('ltiming', [{ value: Q.NONE, label: `project's (${Q.timingName(p.timing, p.amount)})` }, ...timingOpts()], hd.timing,
      (v) => edit(() => Q.setLineTiming(img, v, own ? hd.amount : p.amount), 'timing'), off), { dirty, enabled: !off }),
    srow('Amount', ui.selectField('lamount', amountOpts(own ? hd.timing : p.timing, own ? hd.amount : p.amount), own ? hd.amount : p.amount,
      (v) => edit(() => Q.setLineTiming(img, hd.timing, v), 'timing amount'), off || !own), { dirty, enabled: !off && own }),
  ];
}

function stepsBox(t, n, tr) {
  const sv = S.sv;
  const r = S.seq.peek(t, n);
  if (!r?.head) return null;
  const hd = Q.readHead(r.img);
  if (!hd.has) return null;
  const head = h('div', { class: 'sq-steps-head' },
    h('h3', { title: `The steps hold something up to ${hd.filled}` }, 'Steps', h('span', { class: 'hint' }, ` · ${Q.lineName(n)} · ${hd.length} from ${hd.start + 1}`)),
    h('div', { class: 'seg' }, [0, 1].map((pg) => h('button', { class: sv.page === pg ? 'on' : '', onclick: () => ((sv.page = pg), ctx.render()) }, pg ? '33–64' : '1–32'))));
  if (!r.lanes) return h('section', { class: 'sq-steps' }, head, paused(`${t}/${n}`) ? notRead('Steps not read.') : h('p', { class: 'hint' }, S.conn?.info ? 'Reading the steps…' : 'Steps not read.'));
  const img = r.img;
  const editable = has(46) && !S.seq.readOnly;
  // the machine's lanes in the order of its keys; a line from an older firmware: what it holds of them
  const lanes = O.machineLanes(tr.machine).map((l) => ({ ...l, k: Q.laneOf(img, l.id) })).filter((l) => l.k >= 0);
  const val = (id, i) => Q.stepAt(img, Q.laneOf(img, id), i);
  const muteK = Q.laneOf(img, Q.LANE.MUTE);
  const skipK = Q.laneOf(img, Q.LANE.SKIP);
  const slideK = Q.laneOf(img, Q.LANE.SLIDE);
  const lctx = { machine: tr.machine, engine: hd.engine };
  const sel = selOf(t, n, lanes);
  const cols = range(sv.page * 32, sv.page * 32 + 32);
  const colCls = (i) => [Q.inLoop(hd, i) ? '' : 'out', muteK >= 0 && Q.stepAt(img, muteK, i) === 0 ? 'muted' : '', skipK >= 0 && Q.stepAt(img, skipK, i) ? 'skip' : '',
    i === hd.start ? 'first' : '', i % 4 === 0 ? 'beat' : ''].filter(Boolean).join(' ');
  const changed = (k, i) => !!r.dev && r.dev[Q.L.HAS] === 1 && Q.changedRange(img, r.dev, Q.laneAddr(k) + 2 * i, 2);
  const allPicked = (i) => sel?.id === ALL && sel.steps.includes(i);
  const table = h('table', { class: 'sq-grid' + (editable ? ' edit' : '') },
    h('thead', {}, h('tr', {}, h('th', {}, ''), cols.map((i) => h('th', {
      class: [colCls(i), allPicked(i) ? 'pick' : ''].filter(Boolean).join(' '),
      title: editable ? `Step ${i + 1}, every lane` : null,
      onclick: editable ? (ev) => pick(t, n, ALL, i, ev.shiftKey) : null,
    }, i + 1)))),
    h('tbody', {}, lanes.map((l) => h('tr', {},
      h('th', { class: 'lane' + (sel?.id === l.id ? ' on' : ''), title: `key ${l.key}` }, l.name),
      cols.map((i) => {
        const v = Q.stepAt(img, l.k, i);
        const c = Q.laneCell(l.id, v, lctx);
        const gl = c.glide || (l.id === Q.LANE.PITCH && slideK >= 0 && Q.stepAt(img, slideK, i));
        const picked = sel && (sel.id === l.id || sel.id === ALL) && sel.steps.includes(i);
        return h('td', {
          class: [colCls(i), c.dim ? 'dim' : '', gl ? 'gl' : '', picked ? 'pick' : '', changed(l.k, i) ? 'chg' : ''].filter(Boolean).join(' '),
          title: `${l.name} ${i + 1}: ${c.title}`,
          onclick: editable ? (ev) => pick(t, n, l.id, i, ev.shiftKey) : null,
        }, c.t);
      })))));
  const wrap = h('div', { class: 'sq-grid-wrap', tabindex: editable ? 0 : null, onkeydown: editable ? (ev) => gridKey(ev, t, n, tr, lanes) : null }, table);
  const bar = editable ? editBar(t, n, tr, sel, val, lanes) : null;
  const note = !has(46) ? h('p', { class: 'hint' }, 'Firmware 0.46 or later edits the steps here.') : null;
  return h('section', { class: 'sq-steps' }, head, bar, wrap, note);
}

// ---- editing the steps (0.46): the selection, the bar, the keys

// The selection on this line: {id (ALL: every lane, picked by a step's number), steps (0-based,
// in order)}; none or another line's: null
const ALL = 0;
function selOf(t, n, lanes) {
  const x = S.sv.sel;
  if (!x || x.t !== t || x.n !== n || (x.id !== ALL && !lanes.some((l) => l.id === x.id))) return null;
  const lo = Math.min(x.a, x.b);
  const hi = Math.max(x.a, x.b);
  return { id: x.id, a: x.a, steps: range(lo, hi + 1) };
}
function pick(t, n, id, i, extend) {
  const x = S.sv.sel;
  S.sv.sel = extend && x && x.t === t && x.n === n && x.id === id ? { ...x, b: i } : { t, n, id, a: i, b: i };
  ctx.render();
  queueMicrotask(() => document.querySelector('.sq-grid-wrap')?.focus({ preventScroll: true }));
}
// One undo step on the line's steps; key: repeated nudges merge
function stepEdit(t, n, label, key, fn) {
  const r = S.seq.peek(t, n);
  if (!r) return;
  ctx.edit(() => fn(r.img), { key, label: `${Q.lineName(n)} ${label}` });
}
function setSteps(t, n, sel, v, name) {
  stepEdit(t, n, name, null, (img) => {
    const k = Q.laneOf(img, sel.id);
    for (const i of sel.steps) Q.setStep(img, k, i, v);
  });
}
// Every lane of the steps picked at its default
function clearSteps(t, n, sel, lanes) {
  stepEdit(t, n, 'steps default', null, (img) => {
    for (const l of lanes) for (const i of sel.steps) Q.setStep(img, Q.laneOf(img, l.id), i, Q.laneDefault(l.id));
  });
}
const stepsName = (sel) => (sel.steps.length > 1 ? `steps ${sel.steps[0] + 1}–${sel.steps[sel.steps.length - 1] + 1}` : `step ${sel.steps[0] + 1}`);
function nudgeSteps(t, n, tr, sel, dir, name) {
  stepEdit(t, n, name, `nudge${t}/${n}/${sel.id}`, (img) => {
    const k = Q.laneOf(img, sel.id);
    for (const i of sel.steps) Q.setStep(img, k, i, O.nudgeValue(sel.id, Q.stepAt(img, k, i), dir, tr.machine));
  });
}

function gridKey(ev, t, n, tr, lanes) {
  const x = S.sv.sel;
  const sel = selOf(t, n, lanes);
  if (!sel) return;
  const lane = lanes.find((l) => l.id === sel.id);
  const move = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] }[ev.key];
  if (move) {
    ev.preventDefault();
    const li = Math.max(0, Math.min(lanes.length - 1, lanes.indexOf(lane) + move[0])); // from every lane: the first
    const b = Math.max(0, Math.min(Q.STEPS - 1, x.b + move[1]));
    S.sv.sel = ev.shiftKey && !move[0] ? { ...x, b } : { t, n, id: lanes[li].id, a: b, b };
    S.sv.page = b >= 32 ? 1 : 0;
    ctx.render();
    queueMicrotask(() => document.querySelector('.sq-grid-wrap')?.focus({ preventScroll: true }));
    return;
  }
  if (sel.id === ALL) {
    if (ev.key === 'Delete' || ev.key === 'Backspace') {
      ev.preventDefault();
      clearSteps(t, n, sel, lanes);
    }
    return;
  }
  if (ev.key === '+' || ev.key === '=' || ev.key === '-') {
    ev.preventDefault();
    nudgeSteps(t, n, tr, sel, ev.key === '-' ? -1 : 1, lane.name);
  } else if (ev.key === 'Delete' || ev.key === 'Backspace') {
    ev.preventDefault();
    setSteps(t, n, sel, Q.laneDefault(sel.id), `${lane.name} default`);
  }
}

// The bar: what's picked, a control for its lane (showing the first step's value), − + Default
function editBar(t, n, tr, sel, val, lanes) {
  if (!sel) return h('div', { class: 'sq-editbar hint' }, 'Pick a step to edit it; shift-click a range along a lane; a step\'s number picks every lane. Keys: arrows, + −, Delete, ⌘C ⌘V.');
  const id = sel.id;
  const cs = S.clip?.steps;
  const clip = [
    h('button', { class: 'small', title: '⌘C', onclick: () => ctx.clip.copySteps(t, n, id, sel.steps, id === ALL ? '' : lanes.find((l) => l.id === id)?.name) }, 'Copy'),
    h('button', { class: 'small', disabled: !cs, title: cs ? `From step ${sel.steps[0] + 1} on (⌘V)` : 'Nothing copied', onclick: () => ctx.clip.pasteSteps(t, n, sel.steps[0]) }, 'Paste'),
  ];
  if (id === ALL) {
    return h('div', { class: 'sq-editbar' }, h('b', {}, 'Every lane'), h('span', { class: 'hint' }, stepsName(sel)),
      h('button', { class: 'small', title: 'Each lane\'s default (Delete)', onclick: () => clearSteps(t, n, sel, lanes) }, 'Default'), ...clip);
  }
  const lane = O.machineLanes(tr.machine).find((l) => l.id === id);
  const v = val(id, sel.a);
  const set = (x) => setSteps(t, n, sel, x, lane.name);
  const control = laneControl(id, v, set, tr.machine);
  return h('div', { class: 'sq-editbar' },
    h('b', {}, lane.name), h('span', { class: 'hint' }, stepsName(sel)),
    control,
    h('button', { class: 'small', title: 'A notch down (−)', onclick: () => nudgeSteps(t, n, tr, sel, -1, lane.name) }, '−'),
    h('button', { class: 'small', title: 'A notch up (+)', onclick: () => nudgeSteps(t, n, tr, sel, 1, lane.name) }, '+'),
    id === Q.LANE.PITCH && tr.machine !== Q.M.KNIGHTS ? h('button', { class: 'small', title: 'An octave down', onclick: () => set(Math.max(0, v - 12)) }, '−oct') : null,
    id === Q.LANE.PITCH && tr.machine !== Q.M.KNIGHTS ? h('button', { class: 'small', title: 'An octave up', onclick: () => set(Math.min(127, v + 12)) }, '+oct') : null,
    h('button', { class: 'small', title: 'The lane\'s default (Delete)', onclick: () => set(Q.laneDefault(id)) }, 'Default'), ...clip);
}

// A control for a lane's value: a list, a number, a toggle; set(value) on change
function laneControl(id, v, set, machine) {
  const L = Q.LANE;
  const key = `sv${id}`;
  const list = (labels, value, to = (k) => k) => ui.selectField(key, labels.map((label, k) => ({ value: to(k), label })), value, set);
  const tryParse = (x) => {
    try {
      set(O.parseValue(id, x, machine, S.seq.fw));
    } catch (e) {
      ctx.say?.(e.message, 'error');
    }
  };
  switch (id) {
    case L.MUTE: return list(Q.GATE_VALUES, v);
    case L.PITCH:
      if (machine === Q.M.KNIGHTS) return ui.selectField(key, range(42, 85).map((p) => ({ value: p, label: p - 60 > 0 ? `+${p - 60}` : String(p - 60) })), v, set);
      return h('span', { class: 'pair' }, ui.numField(key, v, 0, 127, set), ui.selectField(key + 'n', range(0, 128).map((p) => ({ value: p, label: O.formatValue(L.PITCH, p, machine) })), v, set));
    case L.VELO: return ui.numField(key, v, 0, 127, set);
    case L.GATE: return h('span', { class: 'pair' }, ui.numField(key, v, 1, 119, set), h('span', { class: 'hint' }, 'ticks'));
    case L.DELAY: return h('span', { class: 'pair' }, ui.numField(key, v, -60, 60, set), h('span', { class: 'hint' }, 'ticks'));
    case L.ACCENT: case L.SLIDE: case L.SKIP: return ui.check(key, v, true, '', (x) => set(x ? 1 : 0));
    case L.NOTE_LEN: {
      const named = v >= 0 && v < 16;
      const opts2 = Q.NOTE_LENS.map((label, k) => ({ value: k, label }));
      if (!named) opts2.unshift({ value: v, label: Q.noteLenLabel(v) });
      return h('span', { class: 'pair' }, ui.selectField(key, opts2, v, set),
        h('input', { type: 'number', class: 'num', min: 0.08, max: 64, step: 0.01, value: (Q.noteLenTicks(v) / 120).toFixed(2), title: 'In 16ths: any length between',
          dataset: { key: key + 'f' }, onchange: (ev) => tryParse(Number(ev.target.value)) }), h('span', { class: 'hint' }, '16ths'));
    }
    case L.CHORD: {
      if (machine === Q.M.PLAITS) {
        const chord = (v % 32) % Q.PLAITS_CHORDS.length;
        const step = Math.min(Math.floor(v / 32), 19);
        return h('span', { class: 'pair' }, list(Q.PLAITS_CHORDS, v, (k) => k + 32 * step),
          ui.selectField(key + 'i', range(0, 20).map((k) => ({ value: chord + 32 * k, label: k ? Q.plaitsLabel(chord + 32 * k).replace(/^\S+\s*/, '') : 'root' })), v, set));
      }
      // the chord, its root doubled, its voicing (0.47; the unit's CHORD pressed again)
      const { type, oct, voicing } = Q.chordParts(v);
      return h('span', { class: 'pair' }, list(Q.CHORDS, v, (k) => Q.chordValue(k, oct, voicing)),
        ui.selectField(key + 'o', ['–', '−8va', '+8va'].map((label, o) => ({ value: Q.chordValue(type, o, voicing), label })), v, set),
        has(Q.VOICINGS_SINCE) && type ? ui.selectField(key + 'v', Q.VOICINGS.map((label, k) => ({ value: Q.chordValue(type, oct, k), label })), v, set) : null);
    }
    case L.STEP_LEN: return ui.selectField(key, range(1, 9).map((hs) => ({ value: hs === 2 ? 0 : hs, label: `${hs / 2} step${hs === 2 ? '' : 's'}` })), v, set);
    case L.RETRIG: {
      const r = Q.retrigParts(v);
      const put = (o) => tryParse({ notes: r.notes, roll: r.steps, fade: r.fade, ...o });
      return h('span', { class: 'pair' },
        ui.selectField(key + 'n', range(1, 9).map((k) => ({ value: k, label: `×${k}` })), r.notes, (x) => put({ notes: x })),
        ui.selectField(key + 'r', range(1, 9).map((k) => ({ value: k, label: `${k} step${k > 1 ? 's' : ''}` })), r.steps, (x) => put({ roll: x })),
        ui.selectField(key + 'f', range(-8, 9).map((k) => ({ value: k, label: k ? (k > 0 ? `in ${k}` : `out ${-k}`) : 'no fade' })), r.fade, (x) => put({ fade: x })));
    }
    case L.REC: {
      const r = Q.recParts(v);
      return h('span', { class: 'pair' },
        ui.selectField(key, [{ value: -1, label: 'off' }, ...Q.NOTE_LENS.map((label, k) => ({ value: k, label }))], r.len,
          (x) => set(x < 0 ? 0 : x + 1 + 32 * r.delay)),
        ui.numField(key + 'd', r.delay, -60, 60, (d) => r.len >= 0 && set(r.len + 1 + 32 * d), r.len < 0), h('span', { class: 'hint' }, 'delay'));
    }
    default: {
      // CTRL α, β and a CC machine's CCs: off, 0-127, gliding to the next step's
      const off = (v & 0xFF) >= 128;
      const glide = v >= 256;
      return h('span', { class: 'pair' },
        ui.numField(key, off ? 0 : v & 0xFF, 0, 127, (x) => set(x + (glide ? 256 : 0)), off),
        ui.check(key + 'o', off, true, 'off', (x) => set(x ? 128 : 64)),
        ui.check(key + 'g', glide, !off, 'glide', (x) => set((v & 0xFF) + (x ? 256 : 0))));
    }
  }
}

// ---------------------------------------------------------------- arrangements

function arrsTab(p) {
  const sv = S.sv;
  const seq = S.seq;
  const a = sv.arr;
  const picker = h('div', { class: 'sq-picker arrs' }, range(0, 4).map((bank) => h('div', { class: 'sq-prow' },
    h('span', { class: 'sq-plabel' }, `T${bank + 1}`),
    range(0, 16).map((k) => {
      const x = bank * 16 + k;
      const used = seq.arrs.img[Q.arrAddr(x)] === 1;
      const cls = 'sq-cell' + (x === a ? ' sel' : '') + (used ? ' has' : '') + (x === p.arrLast ? ' playing' : '') + (seq.arrDirty(x) ? ' dirty' : '');
      return h('button', { class: cls, title: `${Q.arrName(x)}${used ? '' : ': empty'}${x === p.arrLast ? ', recalled last' : ''}`, onclick: () => ((sv.arr = x), (sv.ask = null), ctx.render()) }, x + 1);
    }))));
  return [box('Arrangements', picker, { cls: 'arrpick' }), h('div', { class: 'sq-cols' }, arrBox(a, p), arrTracks(a))];
}

function arrBox(a, p) {
  const r = S.seq.arrs;
  const img = r.img;
  const ar = Q.readArr(img, a);
  const base = Q.arrAddr(a);
  const set = (name) => (v) => ctx.edit(() => Q.setArr(img, a, name, v), { key: `a${a}${name}`, label: `${Q.arrName(a)} ${name}` });
  const title = Q.arrName(a);
  const c = S.clip?.arr;
  const paste = ctx.clip ? h('button', { class: 'small', disabled: !c, title: c ? `${Q.arrName(c.a)} here (⌘V)` : 'Nothing copied', onclick: () => ctx.clip.pasteArr(a) }, 'Paste') : null;
  const copied = c ? h('span', { class: 'hint' }, `${Q.arrName(c.a)} copied`) : null;
  if (!ar.used) {
    return box(title, [h('p', { class: 'hint' }, 'Empty.'),
      tools(h('button', { class: 'small', title: 'Every track set, the project\'s tempo (as the BCR32 makes one)', onclick: () => ctx.edit(() => S.seq.useArr(a), { label: `use ${Q.arrName(a)}` }) }, 'Use'),
        paste, copied)], { cls: 'arr' });
  }
  return box(title, [h('div', { class: 'fields' },
    srow('Tempo', [
      ui.check('aown', ar.ownTempo, true, 'own', set('ownTempo')),
      bpmField('atempo', ar.ownTempo ? ar.tempo : p.tempo, set('tempo'), !ar.ownTempo),
    ], { dirty: r.changed(base + Q.A.OWN_TEMPO, 3), hint: ar.ownTempo ? 'BPM' : 'the project\'s' })),
  a === p.arrLast ? h('p', { class: 'hint' }, 'Recalled last.') : null,
  tools(ctx.clip ? h('button', { class: 'small', title: '⌘C', onclick: () => ctx.clip.copyArr(a) }, 'Copy') : null, paste,
    h('button', { class: 'small danger-outline', title: 'Send deletes it on the BCR32, its saved version too. ⌘Z here brings it back.',
      onclick: () => ctx.edit(() => S.seq.clearArr(a), { label: `clear ${Q.arrName(a)}` }) }, 'Clear'), copied),
  askRow('arr', `arr${a}`)],
  { cls: 'arr', extra: r.changed(base + Q.A.USED) ? h('span', { class: 'dot' }) : null });
}

function arrTracks(a) {
  const r = S.seq.arrs;
  const img = r.img;
  const ar = Q.readArr(img, a);
  const base = Q.arrAddr(a);
  const off = !ar.used;
  const set = (t, label) => (part) => ctx.edit(() => Q.setArrTrack(img, a, t, part), { label: `${Q.arrName(a)} track ${t + 1} ${label}` });
  const bitDirty = (o, t) => !!r.dev && (((r.img[base + o] | (r.img[base + o + 1] << 8)) ^ (r.dev[base + o] | (r.dev[base + o + 1] << 8))) >> t) & 1;
  const rows = range(0, Q.TRACKS).map((t) => {
    const x = ar.tracks[t];
    const dirty = bitDirty(Q.A.SET, t) || bitDirty(Q.A.MUTES, t) || r.changed(base + Q.A.LINE + t) || r.changed(base + Q.A.CHAIN_LO + t) || r.changed(base + Q.A.CHAIN_HI + t);
    const [lo, hi] = x.chain ?? [Q.NONE, Q.NONE];
    return h('tr', { class: (x.sets ? '' : 'asis') + (dirty ? ' dirty' : '') },
      h('th', {}, trackLabel(t)),
      h('td', {}, ui.check(`as${t}`, x.sets, !off, '', (v) => set(t, 'set')({ sets: v }))),
      h('td', {}, ui.selectField(`al${t}`, lineOptions(), x.line, (v) => set(t, 'line')({ line: v }), off)),
      h('td', {}, ui.check(`am${t}`, x.muted, !off, '', (v) => set(t, 'mute')({ muted: v }))),
      h('td', { class: 'chain' },
        ui.selectField(`ac${t}a`, lineOptions(true), lo, (v) => set(t, 'chain')({ chain: chainWith(x.chain, 0, v) }), off),
        ui.selectField(`ac${t}b`, lineOptions(true), hi, (v) => set(t, 'chain')({ chain: chainWith(x.chain, 1, v) }), off)));
  });
  return box('Tracks', h('div', { class: 'sq-arr-wrap' }, h('table', { class: 'sq-arr' + (off ? ' off' : '') },
    h('thead', {}, h('tr', {}, h('th', {}, 'Track'), h('th', { title: 'It sets this track; else the track stays as it is' }, 'Sets'), h('th', {}, 'Line'), h('th', {}, 'Muted'), h('th', {}, 'Chain'))),
    h('tbody', {}, rows))), { cls: 'arrtracks' });
}
