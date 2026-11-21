// The sequencer view (spaces 4-6, 0.39 on): the project with its jacks, the tracks with their
// lines (settings editable, steps shown), the arrangements. Built by app.js into #main; every
// change goes through ctx.edit (one undo step, collected until Send).
//
// ctx: {S, edit(fn, {key, label}), render(), need(t, n), retry() (a read cancelled or failed),
//       ui: {numField, selectField, check}, note: null or the reason it can't show (firmware, offline)}
// What the unit's firmware lacks (S.seq.fw, seq.js fwHas) isn't shown.

import { h } from './dom.js';
import * as Q from './seq.js';

const range = (a, b) => Array.from({ length: b - a }, (_, k) => a + k);
const bpm = (v) => (v / 100).toFixed(2);
const opts = (labels, from = 0) => labels.map((label, k) => ({ value: k + from, label }));

let ctx;
let ui;
let S;
const has = (since) => Q.fwHas(S.seq.fw, since);
const paused = (key) => S.seqPaused?.key === key;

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
      h('button', { class: (sv.tab === k ? 'on' : '') + (dirty ? ' dirty' : ''), onclick: () => ((sv.tab = k), ctx.render()) }, h('b', {}, label)))),
    seq.readOnly ? h('span', { class: 'sq-now', title: `Its layout: version ${p.version}, ${p.tracks} tracks of ${p.trackBytes} bytes, ${p.arrs} arrangements, ${p.lines} lines. This editor knows version 1, 16 of 32, 64, 64.` }, 'read-only') : null,
    h('span', { class: 'sq-now', title: 'On the BCR32: the arrangement recalled last, the tempo playing' },
      `${Q.arrName(p.arrLast)} · ${bpm(p.tempoNow)} BPM`));
  const body = sv.tab === 'project' ? projectTab(p) : sv.tab === 'arrs' ? arrsTab(p) : tracksTab(p);
  return [bar, body];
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
    srow('Shuffle', ui.selectField('pshuffle', range(0, 26).map((v) => ({ value: v, label: `${50 + v} %` })), p.shuffle, set('shuffle', 'shuffle')), { dirty: ch(Q.P.SHUFFLE) }),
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
  return box(`Track ${t + 1}`, h('div', { class: 'fields' }, rows));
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

function linesBox(t, tr) {
  const seq = S.seq;
  const state = seq.trackState(t);
  const cells = range(0, 4).map((bank) => h('div', { class: 'sq-prow' },
    h('span', { class: 'sq-plabel' }, `T${bank + 1}`),
    range(0, 16).map((k) => {
      const n = bank * 16 + k;
      const r = seq.peek(t, n);
      const head = r?.head ? Q.readHead(r.img) : null;
      const inChain = tr.chain && n >= tr.chain[0] && n <= tr.chain[1];
      const cls = 'sq-cell' + (n === S.sv.line ? ' sel' : '') + (!head ? ' unknown' : head.has ? ' has' : '') + (head?.unsaved ? ' unsaved' : '')
        + (n === tr.playing ? ' playing' : '') + (inChain ? ' chain' : '') + (r?.changed(0, Q.HEAD_SIZE) ? ' dirty' : '');
      const what = !head ? 'not read' : head.has ? `${head.length} steps${head.unsaved ? ', unsaved' : ''}` : 'empty';
      return h('button', { class: cls, title: `${Q.lineName(n)}: ${what}${n === tr.playing ? ', playing' : ''}${inChain ? ', in the chain' : ''}`,
        onclick: () => ((S.sv.line = n), ctx.render()) }, k + 1);
    })));
  const legend = h('div', { class: 'sq-legend' },
    h('span', { class: 'sq-cell has' }, ''), 'holds',
    h('span', { class: 'sq-cell has playing' }, ''), 'playing',
    h('span', { class: 'sq-cell has unsaved' }, ''), 'unsaved',
    h('span', { class: 'sq-cell' }, ''), 'empty');
  return box('Lines', [h('div', { class: 'sq-picker' }, cells), legend], {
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
    srow('Shuffle', ui.selectField('lshuf', [{ value: 0, label: `project's (${50 + p.shuffle} %)` }, ...range(1, 27).map((v) => ({ value: v, label: `${49 + v} %` }))], hd.shuffle, set('shuffle'), off),
      { dirty: ch(Q.L.SHUFFLE), enabled: !off }),
    srow('Root', ui.selectField('lroot', [{ value: Q.NONE, label: `project's (${Q.ROOTS[p.root] ?? '?'})` }, ...opts(Q.ROOTS)], hd.root, set('root'), off), { dirty: ch(Q.L.ROOT), enabled: !off }),
    srow('Scale', ui.selectField('lscale', scaleOpts, hd.scale, set('scale'), off), { dirty: ch(Q.L.SCALE, 2), enabled: !off }),
  ];
  return box(title, h('div', { class: 'fields' }, rows), { cls: 'line', extra: flags ? h('span', { class: 'hint' }, ' · ' + flags) : null });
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
  const lanes = hd.ids.map((id, k) => ({ id, k, v: Q.readLane(r.img, k) }));
  const shown = lanes.filter((l) => Q.laneKnown(l.id));
  const mute = lanes.find((l) => l.id === Q.LANE.MUTE)?.v;
  const skip = lanes.find((l) => l.id === Q.LANE.SKIP)?.v;
  const slide = lanes.find((l) => l.id === Q.LANE.SLIDE)?.v;
  const lctx = { machine: tr.machine, engine: hd.engine };
  const cols = range(sv.page * 32, sv.page * 32 + 32);
  const colCls = (i) => [Q.inLoop(hd, i) ? '' : 'out', mute && mute[i] === 0 ? 'muted' : '', skip && skip[i] ? 'skip' : '', i === hd.start ? 'first' : '', i % 4 === 0 ? 'beat' : ''].filter(Boolean).join(' ');
  const table = h('table', { class: 'sq-grid' },
    h('thead', {}, h('tr', {}, h('th', {}, ''), cols.map((i) => h('th', { class: colCls(i) }, i + 1)))),
    h('tbody', {}, shown.map((l) => h('tr', {},
      h('th', { class: 'lane' }, Q.laneName(l.id, lctx)),
      cols.map((i) => {
        const c = Q.laneCell(l.id, l.v[i], lctx);
        const gl = c.glide || (l.id === Q.LANE.PITCH && slide && slide[i]);
        return h('td', { class: [colCls(i), c.dim ? 'dim' : '', gl ? 'gl' : ''].filter(Boolean).join(' '), title: `${Q.laneName(l.id, lctx)} ${i + 1}: ${c.title}` }, c.t);
      })))));
  const hidden = lanes.length - shown.length;
  return h('section', { class: 'sq-steps' }, head, h('div', { class: 'sq-grid-wrap' }, table),
    hidden ? h('p', { class: 'hint' }, `${hidden} lane${hidden > 1 ? 's' : ''} not shown`) : null);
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
      return h('button', { class: cls, title: `${Q.arrName(x)}${used ? '' : ': empty'}${x === p.arrLast ? ', recalled last' : ''}`, onclick: () => ((sv.arr = x), ctx.render()) }, x + 1);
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
  if (!ar.used) {
    return box(title, [h('p', { class: 'hint' }, 'Empty.'),
      h('button', { class: 'small', title: 'Every track set, the project\'s tempo (as the BCR32 makes one)', onclick: () => ctx.edit(() => S.seq.useArr(a), { label: `use ${Q.arrName(a)}` }) }, 'Use')], { cls: 'arr' });
  }
  return box(title, [h('div', { class: 'fields' },
    srow('Tempo', [
      ui.check('aown', ar.ownTempo, true, 'own', set('ownTempo')),
      bpmField('atempo', ar.ownTempo ? ar.tempo : p.tempo, set('tempo'), !ar.ownTempo),
    ], { dirty: r.changed(base + Q.A.OWN_TEMPO, 3), hint: ar.ownTempo ? 'BPM' : 'the project\'s' })),
  a === p.arrLast ? h('p', { class: 'hint' }, 'Recalled last.') : null,
  h('button', { class: 'small danger-outline', title: 'Send deletes it on the BCR32, its saved version too. ⌘Z here brings it back.',
    onclick: () => ctx.edit(() => S.seq.clearArr(a), { label: `clear ${Q.arrName(a)}` }) }, 'Clear')],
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
