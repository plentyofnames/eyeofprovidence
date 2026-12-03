// Copy, paste, move and delete within the sequencer (the view's Lines, Track and arrangement
// boxes, the steps' bar, ⌘C ⌘V ⌫): lines of a track, a whole track, an arrangement, a run of steps.
// What's copied is taken as the editor holds it, its lines read whole first (SeqStore.know); each
// paste, move or delete is one undo step, sent with Send. A line pasted onto another machine's
// track becomes one of its machine (Q.lineAs). The arrangements and chains keep their line
// numbers (as the unit's); what uses a line is named before it's moved or deleted.
//
// Pasting over lines that hold something, a track, a used arrangement, a move or a delete asks
// first: S.sv.ask {key, box, text, button, go}, a row in that box (seqview.js askRow).
//
// d: {S, job(label, fn(j)), edit(fn, {label}) (one undo step, or null: nothing changed),
//     render(), say(text, kind), showError(e), progress()}

import * as Q from './seq.js';

const range = (a, b) => Array.from({ length: b - a }, (_, k) => a + k);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
// "T1-3", "T1-3–T1-5"; a few apart: "T1-3, T2-1"; many: "5 lines"
export const lineNames = (ns) => (ns.length === 1 ? Q.lineName(ns[0]) : ns.every((n, k) => !k || n === ns[k - 1] + 1)
  ? `${Q.lineName(ns[0])}–${Q.lineName(ns[ns.length - 1])}` : ns.length <= 3 ? ns.map(Q.lineName).join(', ') : plural(ns.length, 'line'));

// What plays lines ns of track t: the arrangements that set it to one or chain over one, the
// track's own chain, the line it plays
export function usedBy(seq, t, ns) {
  const tr = Q.readTrack(seq.proj.img, t);
  const over = (c) => !!c && ns.some((n) => n >= c[0] && n <= c[1]);
  const arrs = range(0, Q.ARRS).filter((a) => {
    const ar = Q.readArr(seq.arrs.img, a);
    const x = ar.tracks[t];
    return ar.used && x.sets && (ns.includes(x.line) || over(x.chain));
  });
  return [
    arrs.length > 4 ? plural(arrs.length, 'arrangement') : arrs.map(Q.arrName).join(', '),
    over(tr.chain) ? 'the track\'s chain' : '',
    ns.includes(tr.playing) ? 'playing' : '',
  ].filter(Boolean);
}

// Two lines (bytes, or null: empty) holding the same: settings and steps, lane by lane
function sameLine(a, b) {
  if (!a || !b) return !a && !b;
  if (a[Q.L.ENGINE] !== b[Q.L.ENGINE]) return false;
  const x = Q.lineAs(a, a[Q.L.ENGINE]);
  const y = Q.lineAs(b, b[Q.L.ENGINE]);
  return !Q.changedRange(x, y, Q.L.LENGTH, Q.L.LANES - Q.L.LENGTH) && !Q.changedRange(x, y, Q.LANES_AT, Q.LANES_END - Q.LANES_AT);
}

export function seqClip({ S, job, edit, render, say, showError, progress = () => {} }) {
  S.clip ??= { lines: null, track: null, arr: null, steps: null };
  const seq = () => S.seq;
  const holds = (t, n) => seq().peek(t, n)?.img[Q.L.HAS] === 1;
  const engine = (t) => Q.engineOf(Q.readTrack(seq().proj.img, t).machine);
  const toSend = () => `${seq().summary()} to send`;

  // Lines ns of track t known (with lanes: their steps too): READ in one job where needed
  async function know(t, ns, lanes, label) {
    if (!seq().unknown(t, ns, lanes).length) return seq().know(null, t, ns, { lanes });
    if (!S.conn) throw new Error('Not read: connect the BCR32.');
    const dev = S.conn.dev;
    await job(label, (j) => seq().know(dev, t, ns, {
      lanes, stop: () => (j.cancelled || !S.conn ? 'cancelled' : null), step: (k, n) => ((j.done = k), (j.total = n), progress()),
    }));
  }
  function ask(x) {
    S.sv.ask = x;
    render();
  }
  // An action: errors said; the view drawn again after
  const run = (fn) => async (...args) => {
    try {
      await fn(...args);
    } catch (e) {
      showError(e);
    }
    render();
  };

  // ---- lines

  const copyLines = run(async (t, ns) => {
    await know(t, ns, true, `Reading ${lineNames(ns)}`);
    S.clip.lines = { t, ns, lines: seq().takeLines(t, ns) };
    say(`Copied ${lineNames(ns)} of track ${t + 1}.`, 'ok');
  });

  // The copied lines from line n of track t on; ok: asked already
  const pasteLines = run(async (t, n, ok = false) => {
    const c = S.clip.lines;
    if (!c) return;
    const ns = range(n, Math.min(Q.LINES, n + c.lines.length));
    await know(t, ns, true, `Reading ${lineNames(ns)}`);
    const over = ns.filter((m) => holds(t, m));
    if (over.length && !ok) {
      return ask({ key: `lines${t}`, box: 'lines', text: `Replace ${lineNames(over)}?`, button: 'Replace', go: () => pasteLines(t, n, true) });
    }
    const other = c.lines.some((l) => l && l[Q.L.ENGINE] !== engine(t));
    const step = edit(() => seq().putLines(t, n, c.lines.slice(0, ns.length)), { label: `paste ${lineNames(ns)}` });
    Object.assign(S.sv, { lsel: { t, a: ns[ns.length - 1] }, line: n });
    const cut = c.lines.length - ns.length;
    if (!step) return say(`${lineNames(ns)} ${ns.length > 1 ? 'hold' : 'holds'} that already.`);
    say(`Pasted ${lineNames(ns)}${other ? ` (as ${Q.MACHINES[Q.readTrack(seq().proj.img, t).machine]} lines)` : ''}${cut ? `; ${cut} past T4-16 left out` : ''}: ${toSend()}.`, 'ok');
  });

  // The copied lines moved to line n of track t on: the ones they came from emptied
  const moveLines = run(async (t, n, ok = false) => {
    const c = S.clip.lines;
    if (!c) return;
    const ns = range(n, Math.min(Q.LINES, n + c.ns.length));
    const from = c.ns.slice(0, ns.length);
    await know(c.t, from, true, `Reading ${lineNames(from)}`);
    await know(t, ns, true, `Reading ${lineNames(ns)}`);
    if (!seq().takeLines(c.t, from).every((l, k) => sameLine(l, c.lines[k]))) {
      throw new Error(`${lineNames(from)} of track ${c.t + 1} changed since copied: copy again to move.`);
    }
    const emptied = from.filter((m) => holds(c.t, m) && !(t === c.t && ns.includes(m)));
    const over = ns.filter((m) => holds(t, m) && !(t === c.t && from.includes(m)));
    if (!ok && (emptied.length || over.length)) {
      const used = usedBy(seq(), c.t, emptied);
      return ask({
        key: `lines${t}`, box: 'lines', button: 'Move', go: () => moveLines(t, n, true),
        text: `Move ${lineNames(from)}${t !== c.t ? ` of track ${c.t + 1}` : ''} to ${lineNames(ns)}?${over.length ? ` Replaces ${lineNames(over)}.` : ''}${used.length ? ` Used: ${used.join(', ')}.` : ''}`,
      });
    }
    const step = edit(() => seq().moveLines(c.t, from, t, n), { label: `move ${lineNames(from)} to ${lineNames(ns)}` });
    S.clip.lines = { t, ns, lines: seq().takeLines(t, ns) }; // it moves on from there
    Object.assign(S.sv, { lsel: { t, a: ns[ns.length - 1] }, line: n });
    if (!step) return say('Nothing to move.');
    say(`Moved ${lineNames(from)}${t !== c.t ? ` of track ${c.t + 1}` : ''} to ${lineNames(ns)}: ${toSend()}.`, 'ok');
  });

  // Lines emptied (Send deletes them on the BCR32, their saved versions too)
  const deleteLines = run(async (t, ns, ok = false) => {
    await know(t, ns, false, `Reading ${lineNames(ns)}`);
    const held = ns.filter((m) => holds(t, m));
    if (!held.length) return say(ns.length > 1 ? 'Empty already.' : `${Q.lineName(ns[0])}: empty already.`);
    if (!ok) {
      const used = usedBy(seq(), t, held);
      const whole = ns.length === Q.LINES; // the track box's Delete lines
      const box = whole ? 'track' : 'lines';
      return ask({ key: `${box}${t}`, box, button: 'Delete', go: () => deleteLines(t, ns, true),
        text: `Delete ${whole ? `track ${t + 1}'s ${plural(held.length, 'line')}` : lineNames(held)}?${used.length ? ` Used: ${used.join(', ')}.` : ''}` });
    }
    edit(() => seq().clearLines(t, held), { label: `delete ${lineNames(held)}` });
    say(`Deleted ${lineNames(held)}: ${toSend()}.`, 'ok');
  });

  // ---- a track: its settings and its 64 lines

  const copyTrack = run(async (t) => {
    await know(t, range(0, Q.LINES), true, `Reading track ${t + 1}`);
    S.clip.track = { t, ...seq().takeTrack(t) };
    const n = S.clip.track.lines.size;
    say(`Copied track ${t + 1}: ${Q.MACHINES[Q.readTrack(seq().proj.img, t).machine]}, ${plural(n, 'line')}.`, 'ok');
  });

  const pasteTrack = run(async (t, ok = false) => {
    const c = S.clip.track;
    if (!c) return;
    await know(t, range(0, Q.LINES), true, `Reading track ${t + 1}`);
    if (!ok) {
      const held = range(0, Q.LINES).filter((n) => holds(t, n)).length;
      return ask({ key: `track${t}`, box: 'track', button: 'Replace', go: () => pasteTrack(t, true),
        text: `Replace track ${t + 1}${held ? ` and its ${plural(held, 'line')}` : ''} with track ${c.t + 1}?` });
    }
    const step = edit(() => seq().putTrack(t, c, c.t), { label: `paste track ${c.t + 1} onto ${t + 1}` });
    say(step ? `Pasted track ${c.t + 1} onto track ${t + 1}: ${toSend()}.` : `Track ${t + 1} holds that already.`, step ? 'ok' : 'info');
  });

  // ---- an arrangement

  function copyArr(a) {
    S.clip.arr = { a, bytes: seq().takeArr(a) };
    say(`Copied ${Q.arrName(a)}.`, 'ok');
    render();
  }
  function pasteArr(a, ok = false) {
    const c = S.clip.arr;
    if (!c) return;
    if (!ok && a !== c.a && Q.readArr(seq().arrs.img, a).used) {
      return ask({ key: `arr${a}`, box: 'arr', button: 'Replace', go: () => pasteArr(a, true), text: `Replace ${Q.arrName(a)}?` });
    }
    const step = edit(() => seq().putArr(a, c.bytes), { label: `paste ${Q.arrName(c.a)} to ${Q.arrName(a)}` });
    say(step ? `Pasted ${Q.arrName(c.a)} to ${Q.arrName(a)}: ${toSend()}.` : `${Q.arrName(a)} holds that already.`, step ? 'ok' : 'info');
    render();
  }

  // ---- steps: one lane's, or every lane's (id 0), from a line read whole

  function copySteps(t, n, id, steps, name) {
    const r = seq().peek(t, n);
    if (!r?.lanes && !r?.made) return;
    const ids = id ? [id] : Q.readHead(r.img).ids;
    S.clip.steps = { all: !id, len: steps.length, lanes: ids.map((x) => ({ id: x, values: steps.map((i) => Q.stepAt(r.img, Q.laneOf(r.img, x), i)) })) };
    say(`Copied ${id ? name : 'every lane'}, ${steps.length > 1 ? `steps ${steps[0] + 1}–${steps[steps.length - 1] + 1}` : `step ${steps[0] + 1}`}.`, 'ok');
    render();
  }
  // From step `at` on, each lane into the lane of its id here (none here: left out); past step
  // 64 left out; values the unit doesn't take for that lane left as they are
  function pasteSteps(t, n, at) {
    const c = S.clip.steps;
    const r = seq().peek(t, n);
    if (!c || !r) return;
    const len = Math.min(c.len, Q.STEPS - at);
    const ids = c.lanes.map((l) => l.id).filter((id) => Q.laneOf(r.img, id) >= 0);
    if (!ids.length) {
      say(`${Q.lineName(n)} has no ${Q.laneName(c.lanes[0].id, { machine: Q.readTrack(seq().proj.img, t).machine })} lane.`, 'error');
      return render();
    }
    const step = edit(() => {
      for (const l of c.lanes) {
        const k = Q.laneOf(r.img, l.id);
        if (k < 0) continue;
        for (let j = 0; j < len; j++) if (Q.laneValueOk(l.id, l.values[j], seq().fw)) Q.setStep(r.img, k, at + j, l.values[j]);
      }
    }, { label: `${Q.lineName(n)} paste steps` });
    S.sv.sel = { t, n, id: c.all ? 0 : c.lanes[0].id, a: at, b: at + len - 1 };
    const steps = len > 1 ? `steps ${at + 1}–${at + len}` : `step ${at + 1}`;
    say(step ? `Pasted at ${Q.lineName(n)} ${steps}.` : `${Q.lineName(n)} ${steps} hold that already.`, step ? 'ok' : 'info');
    render();
  }

  return { copyLines, pasteLines, moveLines, deleteLines, copyTrack, pasteTrack, copyArr, pasteArr, copySteps, pasteSteps };
}
