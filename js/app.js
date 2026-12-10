// Eye of Providence: the UI. Derived from Lilypad's app.js (the Lilypad editor for the EC4):
// the same jobs, log, history, cell editor and demo panel, laid out for the BCR32's pages.

import * as M from './model.js';
import { Store, differs } from './store.js';
import { Device } from './device.js';
import { History } from './history.js';
import { MockBcr32 } from './mock.js';
import { demoImage, fakeNightShiftEc4 } from './demo.js';
import { midiAccess, midiPermission, portPairs, midiTransport, EC4_NAME, BCR32_NAME } from './midi.js';
import { hexdump, ERR_STORE, PROJECT_LOAD, PROJECT_STATUS } from './proto.js';
import * as I from './import.js';
import { Device as Ec4Device } from './ec4/device.js';
import { MockDevice as MockEc4 } from './ec4/mock.js';
import { h, $, replace, download } from './dom.js';
import { LiveLink } from './live.js';
import * as B from './bulk.js';
import * as Q from './seq.js';
import { SeqStore } from './seqstore.js';
import { SeqUnit } from './seqmock.js';
import { seqView, seqKey } from './seqview.js';
import { seqClip } from './seqclip.js';
import { demoSequencer } from './demo.js';
import { installAdapter, makeBridge, adapterOn } from './eopbridge.js';
import * as F from './projfile.js';
import { Folder, supported as foldersSupported } from './projects.js';
import * as U from './unit.js';

const MOCK_KEY = 'eye-mock-store';
const MOCK_SEQ_KEY = 'eye-mock-seq';
const MOCK_PROJ_KEY = 'eye-mock-projects';
const MOCK_FW = [0, 51]; // the demo unit: firmware 0.51, the unit's projects and the timings
const PREFS_KEY = 'eye-prefs';
const CLIP_KEY = 'eye-clip';
const MIN_FW = [0, 23];

const S = {
  store: new Store(),
  sel: { page: 0, cell: 0, multi: null }, // multi: a Set of cells when several are selected (bulk editing)
  view: 'pages', // 'pages' | 'import' | 'seq' | 'projects'
  seq: new SeqStore(), // the sequencer (spaces 4-6, 0.39 on)
  sv: { tab: 'tracks', track: 0, line: null, arr: 0, page: 0, lsel: null, ask: null }, // the sequencer view (seqview.js)
  clip: { lines: null, track: null, arr: null, steps: null }, // copied in the sequencer view (seqclip.js)
  seqPaused: null, // {key, failed}: a read of the sequencer view's cancelled or failed, not tried again by itself
  projects: new Folder(), // the projects folder (projects.js)
  proj: { name: '', file: '' }, // the project opened or saved last: its name, its file in the folder
  pjName: '', // the name in the Projects view's field
  pjRen: null, // {file, name}: a file in the folder being renamed
  pending: null, // {name, seq}: a project's sequencer opened offline, opened when a BCR32 connects
  saveSeq: false, // a project's sequencer opened: Send ends with SAVE (0.48), so the unit keeps it
  cp: null, // copying from a project: {file | unit, name, seq, st, sn (null: the whole track), dt, dn, dst}
  un: { list: null, ask: null, del: null, ren: null, copy: null, over: null }, // the unit's projects (0.49)
  conn: null, // {dev, kind, name, info}
  devState: null, // {mode, page} as the BCR32 last said
  mock: null,
  job: null,
  message: null,
  log: [],
  flash: null, // {page, cell, t}
  imported: null, // {cells: Set('p:c'), text}
  imp: { src: null, scan: null, chosen: new Set(), ports: [], busy: false },
  reading: false, // the connect's first read: the grid waits for it
  prefs: { follow: true, liveEdit: true, showLog: false, showMock: true, mockSpeed: 'usb', lastPort: '', ec4Port: '' },
};

try {
  Object.assign(S.prefs, JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'));
} catch {}
function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(S.prefs));
  } catch {}
}

S.history = new History(S.store.img, { regions: () => S.seq.regions() });

const img = () => S.store.img;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const range = (a, b) => Array.from({ length: b - a }, (_, k) => a + k);
const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (s) => Uint8Array.from(s.match(/../g) || [], (x) => parseInt(x, 16));
const fwAtLeast = (info, [maj, min]) => info.fwMajor > maj || (info.fwMajor === maj && info.fwMinor >= min);

// ------------------------------------------------------------------ messages and log

function say(text, kind = 'info') {
  S.message = { text, kind, t: Date.now() };
  renderStatus();
}
function showError(e) {
  if (e?.name === 'AbortError' || e?.message === 'cancelled') return say('Cancelled.');
  if (e?.message === 'device closed') return;
  console.error(e);
  say(e?.message || String(e), 'error');
}

function logLine(dir, bytes, note) {
  const t = (performance.now() / 1000).toFixed(3).padStart(9);
  const arrow = dir === 'tx' ? '→' : dir === 'rx' ? '←' : '·';
  S.log.push(`${t} ${arrow} ${(note || '').padEnd(40)}${bytes ? ' | ' + hexdump(bytes, 24) : ''}`);
  if (S.log.length > 4000) S.log.splice(0, S.log.length - 4000);
  if (S.prefs.showLog) scheduleLogRender();
}
let logTimer = 0;
function scheduleLogRender() {
  if (!logTimer) logTimer = setTimeout(() => ((logTimer = 0), renderLog()), 100);
}

// ------------------------------------------------------------------ jobs (one at a time)

let chain = Promise.resolve();
function job(label, fn) {
  const run = async () => {
    const j = { label, done: 0, total: 0, t0: performance.now(), cancelled: false };
    S.job = j;
    renderAll();
    try {
      return await fn(j);
    } finally {
      S.job = null;
      renderAll();
    }
  };
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}
// Background reads (a 37's): in turn with the jobs, without a progress bar.
function quiet(fn) {
  const run = () => fn();
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}

let progressTimer = 0;
function progress() {
  if (!progressTimer) progressTimer = setTimeout(() => ((progressTimer = 0), renderStatus()), 100);
}

// ------------------------------------------------------------------ edits

// Every change goes through here: one undo step each (typing a name merges by `key`). The
// first edit of a blank image gives it its header.
function edit(fn, { key = null, label = '', header = true } = {}) {
  const step = S.history.record(() => {
    fn();
    if (header) M.ensureHeader(img());
  }, { key, label });
  if (step) {
    S.store.touch(step.changes.keys());
    edited();
  }
  return step;
}
function edited() {
  S.store.loaded = true;
  scheduleRender();
  syncEdits();
}

let renderPending = 0;
function scheduleRender() {
  if (!renderPending) renderPending = setTimeout(() => ((renderPending = 0), renderAll()), 0);
}

// ---- the sequencer (spaces 4-6): edits collect until Send, as the cells' do

const seqOk = () => !!S.conn?.info && Q.seqSupported(S.conn.info);
// what waits to be sent there (while connected to a unit that has it, or offline)
const seqDirty = () => (S.seq.loaded && (seqOk() || !S.conn) ? S.seq.dirtyBytes() : 0);
const dirtyAll = () => S.store.deviceDirtyBytes() + seqDirty();
const allSummary = () => [S.store.deviceDirtyBytes() ? changeSummary() : '', seqDirty() ? S.seq.summary() : ''].filter(Boolean).join(', ');

function seqEdit(fn, { key = null, label = '' } = {}) {
  if (S.seq.readOnly) {
    say('Sequencer read-only: a layout this editor doesn\'t know.', 'error');
    renderAll();
    return null;
  }
  const step = S.history.record(fn, { key, label });
  if (step) scheduleRender();
  return step;
}

// What waits to be sent, in plain words: "3 knobs, 1 key, page settings".
function changeSummary() {
  const st = S.store;
  if (!st.dev) return '';
  const cells = new Set();
  let other = false;
  for (let a = 0; a < M.SIZE; a++) {
    if (!st.isDeviceDirty(a)) continue;
    const w = M.locate(a);
    if (w.cell !== undefined) cells.add(w.page * 64 + w.cell); // a knob's FH-2 entry counts as the knob
    else other = true;
  }
  let knobs = 0;
  let keys = 0;
  for (const k of cells) (k % 64 < M.KNOBS ? knobs++ : keys++);
  return [knobs && plural(knobs, 'knob'), keys && plural(keys, 'key'), other && 'page settings'].filter(Boolean).join(', ');
}

const isDirty = (addr) => (S.store.dev ? S.store.isDeviceDirty(addr) : S.store.file ? M.writable(addr) && img()[addr] !== S.store.file[addr] : false);
const cellDirty = (p, c) => M.cellAddrs(p, c).some(isDirty);
const pageDirty = (p) => range(0, M.CELLS).some((c) => cellDirty(p, c)) || [M.pageNameAddr(p), M.pageNameAddr(p) + 1, M.pageNameAddr(p) + 2, M.pageNameAddr(p) + 3, M.A.OUTPUTS + p].some(isDirty);

// ---- live edits: the page the BCR32 shows plays the editor's cells before Send (live.js)

const live = new LiveLink(() => ({ conn: S.conn, devState: S.devState, liveEdit: S.prefs.liveEdit, store: S.store }));
const syncEdits = () => live.sync();
const dropLiveEdits = (c) => live.drop(c);

// ------------------------------------------------------------------ the demo BCR32

function getMock() {
  if (S.mock) return S.mock;
  let image = null;
  try {
    const b64 = localStorage.getItem(MOCK_KEY);
    if (b64) image = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    if (image && image.length !== M.SIZE) image = null;
  } catch {}
  let seq = null;
  let projects = null;
  try {
    const j = localStorage.getItem(MOCK_SEQ_KEY);
    if (j) seq = SeqUnit.fromJSON(JSON.parse(j));
    const k = seq && localStorage.getItem(MOCK_PROJ_KEY);
    if (k) projects = JSON.parse(k);
  } catch {}
  setMock(image ?? demoImage(), seq ?? demoSequencer(MOCK_FW), projects);
  return S.mock;
}
function setMock(image, seq, projects = null) {
  const old = S.mock;
  try {
    S.mock = new MockBcr32(image, { speed: S.prefs.mockSpeed, fw: MOCK_FW, seq, projects });
  } catch {
    S.mock = new MockBcr32(image, { speed: S.prefs.mockSpeed, fw: MOCK_FW, seq });
  }
  // a fresh demo unit: a second project, empty
  if (!projects && S.mock.projects && !S.mock.projects.slots[1]) S.mock.projects.slots[1] = { name: 'Sketch', unit: new SeqUnit({ fw: MOCK_FW }) };
  if (old && S.conn?.kind === 'mock') disconnect(true);
  let seqTimer = 0;
  S.mock.onUpdate((what) => {
    if (what === 'store') saveMock();
    // the sequencer's working state is kept as the unit keeps it, a moment after a change
    if (what === 'seq' && !seqTimer) seqTimer = setTimeout(() => ((seqTimer = 0), saveMock()), 500);
    renderMock();
  });
  saveMock();
  renderMock();
}
function saveMock() {
  try {
    localStorage.setItem(MOCK_KEY, btoa(String.fromCharCode(...S.mock.store)));
    if (S.mock.seq) localStorage.setItem(MOCK_SEQ_KEY, JSON.stringify(S.mock.seq.toJSON()));
    if (S.mock.projects) localStorage.setItem(MOCK_PROJ_KEY, JSON.stringify(S.mock.projects.toJSON()));
  } catch {}
}

// ------------------------------------------------------------------ connection

async function refreshPorts() {
  const sel = $('#midiport');
  try {
    const pairs = portPairs(await midiAccess(), BCR32_NAME);
    const prev = sel.value || S.prefs.lastPort;
    replace(sel, pairs.length ? pairs.map((p) => h('option', { value: p.name }, p.name)) : h('option', { value: '' }, 'no MIDI ports'));
    if (pairs.some((p) => p.name === prev)) sel.value = prev;
    return pairs;
  } catch (e) {
    replace(sel, h('option', { value: '' }, 'no WebMIDI'));
    throw e;
  }
}

async function connect() {
  if (S.conn) return disconnect();
  const target = $('#target').value;
  let transport;
  try {
    if (target === 'mock') transport = getMock().transport();
    else {
      const pairs = await refreshPorts();
      const pair = pairs.find((p) => p.name === $('#midiport').value) || pairs[0];
      if (!pair) throw new Error('No MIDI port. Is the BCR32 plugged in?');
      transport = midiTransport(pair.in, pair.out);
    }
  } catch (e) {
    return showError(e);
  }
  const dev = new Device(transport, { log: logLine });
  S.conn = { dev, kind: target, name: transport.name, info: null };
  transport.ondisconnect = () => {
    if (S.conn?.dev !== dev) return;
    disconnect(true); // unplugged: noticed now, not at the next Send (review)
    say(`${transport.name} went away. Unsent edits stay here.`, 'error');
  };
  dev.addEventListener('state', onDeviceState);
  dev.addEventListener('touch', onDeviceTouch);
  dev.addEventListener('seq', () => scheduleSeqRefresh()); // 37: the unit changed its sequencer
  // An EDIT can cross a page change on the BCR32: the new page's STATE resends it. Rotary Club
  // 0.27 says so as 7F 2C 06 (not the page in view): then ask which page it shows, in case that
  // STATE was missed.
  const what = { 0x10: 'a read', 0x12: 'a write', 0x20: 'a state request', 0x22: 'a page select', 0x24: 'storing', 0x26: 'touch events', 0x28: 'a text', 0x2A: 'clearing texts' };
  dev.addEventListener('deviceerror', (e) => {
    if (e.detail.cmd === 0x2C) {
      if (e.detail.code === 6) dev.getState().catch(() => {});
      return;
    }
    say(`The BCR32 refused ${what[e.detail.cmd] ?? 'a message'} (error ${e.detail.code}).`, 'error');
  });
  say(`Connecting to ${transport.name}…`);
  renderAll();
  try {
    const info = await dev.identify();
    if (info.proto !== 1) throw new Error(`${transport.name} speaks protocol ${info.proto}; this editor speaks 1.`);
    if (!fwAtLeast(info, MIN_FW)) {
      disconnect(true);
      return say(`${transport.name}: Rotary Club ${info.fwMajor}.${info.fwMinor}. Pages need ${MIN_FW.join('.')}.`, 'error');
    }
    S.conn.info = info;
    S.devState = await dev.getState();
    await dev.touchEvents(true);
    S.reading = true;
    let data;
    try {
      data = await job('Reading', (j) => dev.readAll((k, n) => ((j.done = k), (j.total = n), progress())));
    } finally {
      S.reading = false;
    }
    S.store.forgetDevice(); // a fresh link: what its RAM and controller hold is read now
    const kept = S.store.fromDevice(data); // and kept as "as connected" for the session
    S.seqPaused = null;
    S.seq.connected([info.fwMajor, info.fwMinor]);
    // the sequencer (0.39 on): the project and the arrangements now, the lines when shown
    const seqKept = Q.seqSupported(info) ? await job('Reading the sequencer', (j) => readSequencer(j)) : 0;
    S.history.clear(); // the image is the BCR32's now (plus your edits): undo starts here
    if (S.pending && Q.seqSupported(info)) await openPending();
    S.un = { list: null, ask: null, del: null, ren: null, copy: null, over: null };
    if (S.cp) S.cp.dst = null;
    if (U.fw49([info.fwMajor, info.fwMinor])) S.un.list = await U.readUnit(dev).catch(() => null);
    live.reset();
    if (target === 'midi') S.prefs.lastPort = transport.name;
    savePrefs();
    if (S.devState.mode === 1 && S.view === 'pages') S.sel.page = S.devState.page;
    say(kept || seqKept || dirtyAll() ? `Connected: Rotary Club ${info.fwMajor}.${info.fwMinor}. Your edits are kept: ${allSummary()} to send.`
      : `Connected: Rotary Club ${info.fwMajor}.${info.fwMinor}.`, 'ok');
    renderAll();
    syncEdits();
  } catch (e) {
    const msg = e.name === 'TimeoutError' ? `No reply from ${transport.name}. Is Rotary Club running on it?` : e.message;
    disconnect(true);
    say(msg, 'error');
  }
}

async function disconnect(force = false) {
  const conn = S.conn;
  if (!conn) return;
  if (S.job) S.job.cancelled = true;
  if (!force && conn.info) {
    try {
      // the unit stops playing the unsent edits, then touch events go off
      await Promise.race([dropLiveEdits(conn).then(() => conn.dev.touchEvents(false)), sleep(1500)]);
    } catch {}
  }
  conn.dev.close();
  S.conn = null;
  S.devState = null;
  S.un.list = null;
  if (S.cp) S.cp.dst = null;
  live.reset();
  renderAll();
  if (!force) say(dirtyAll() ? 'Disconnected. Unsent edits stay here.' : 'Disconnected.');
}

function onDeviceState(e) {
  const { mode, page, solicited } = e.detail;
  const moved = !S.devState || page !== S.devState.page || mode !== S.devState.mode;
  S.devState = { mode, page };
  // A page loaded on the BCR32 drops the RAM edits: send them again.
  if (moved || !solicited) {
    live.reset();
    syncEdits();
  }
  if (!solicited && S.prefs.follow && mode === 1 && S.view === 'pages' && page < M.PAGES && !typing() && page !== S.sel.page) {
    S.sel.page = page;
    S.sel.multi = null;
  }
  renderAll();
}

// Something is being typed or picked: Follow leaves the selection alone, so the keystrokes
// can't land in another page's name box (the page name sits in #main, not the inspector).
function typing() {
  const a = document.activeElement;
  if (!a) return false;
  if (a.tagName === 'SELECT' || a.tagName === 'TEXTAREA') return true;
  return a.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'file', 'range', 'submit'].includes(a.type);
}

function onDeviceTouch(e) {
  const { kind, index, page } = e.detail;
  const cell = kind === 2 ? M.keyCell(index) : index;
  if (page >= M.PAGES || kind > 2 || index >= (kind === 2 ? M.KEYS : M.KNOBS)) return;
  S.flash = { page, cell, t: performance.now() };
  if (S.prefs.follow && S.view === 'pages' && !typing()) S.sel = { page, cell };
  renderAll();
  setTimeout(() => {
    if (S.flash && performance.now() - S.flash.t >= 590) {
      S.flash = null;
      document.querySelectorAll('.cell.flash').forEach((c) => c.classList.remove('flash'));
    }
  }, 600);
}

// ------------------------------------------------------------------ device actions

async function send() {
  if (!S.conn?.info) return;
  return job('Sending', sending).finally(() => S.view === 'projects' && refreshUnit());
}
async function sending(j) {
  {
    const st = S.store;
    const chunks = st.deviceChunks();
    const seqChunks = seqOk() ? S.seq.chunks() : [];
    const ctl = chunks.length > 0 || st.deviceDirtyBytes() > 0;
    const keep = S.saveSeq && seq48(); // a project opened: kept on the unit too (SAVE)
    if (!ctl && !seqChunks.length && !keep) return say('Nothing to send: the BCR32 has it all.', 'ok');
    const what = changeSummary();
    j.total = chunks.length + seqChunks.length;
    const t0 = performance.now();
    const took = () => `(${((performance.now() - t0) / 1000).toFixed(1)} s)`;
    // the sequencer first: its WRITEs play at once (unsaved on the unit until STORE), no RELOAD
    const seq = seqChunks.length ? await sendSequencer(j) : null;
    const issues = (seq ? seqIssues(seq) : '') + (keep ? await saveOnUnit(j) : '');
    if (!ctl) return say(`Sent ${seq?.sent || 'nothing'} ${took()}.${issues}`, /Not saved|Refused|Not taken/.test(issues) ? 'error' : 'ok');
    // Written into the BCR32's RAM first (st.written); only RELOAD makes it use and keep them.
    // Until RELOAD answers 21, nothing counts as stored: a Cancel or an error leaves the written
    // bytes to send (and a Read meanwhile keeps the stored bytes as their baseline), and the next
    // Send writes what the RAM doesn't hold yet, or just RELOADs.
    for (const c of chunks) {
      if (j.cancelled) throw new Error('Send cancelled: nothing stored.');
      if (!S.conn) throw new Error('BCR32 disconnected: nothing stored.');
      try {
        await S.conn.dev.write(c.addr, c.data);
      } catch (e) {
        logLine('!', null, e.message);
        throw new Error(j.cancelled ? 'Send cancelled: nothing stored.' : 'Send stopped: nothing stored. Send again.');
      }
      st.written(c.addr, c.data);
      j.done++;
      progress();
    }
    j.label = 'Storing';
    const dev = S.conn.dev;
    let unkept = false;
    const late = (e) => e.detail.cmd === 0x24 && e.detail.code === ERR_STORE && (unkept = true);
    dev.addEventListener('deviceerror', late);
    try {
      S.devState = await dev.reload();
      // A page change on the unit (a T key) sends a STATE that can answer RELOAD before its own
      // reply does. One GET_STATE more comes back only after RELOAD's real outcome, so a late
      // 7F 24 04 is seen here, not after "Stored" (review, 2026-11-08)
      S.devState = await dev.getState().catch(() => S.devState);
    } catch (e) {
      logLine('!', null, e.message);
      if (e.code === ERR_STORE) unkept = true;
      else throw new Error('No reply while storing. Send again.');
    } finally {
      dev.removeEventListener('deviceerror', late);
    }
    if (unkept) {
      // 7F 24 04: the BCR32 plays the image now, but could not keep it (no store, a flash
      // error): not stored, so it stays to send
      st.reloadedUnkept();
      live.reset();
      throw new Error(`Sent ${what}, but the BCR32 could not store it (no store, or a flash error). It plays it until power-off. Still to send.`);
    }
    st.committed();
    live.reset(); // RELOAD drops the RAM edits; the image has them now
    syncEdits();
    say(`Sent ${[what, seq?.sent].filter(Boolean).join('; ')} ${took()}. Stored.${issues}`, /Not saved|Refused|Not taken/.test(issues) ? 'error' : 'ok');
  }
}

// SAVE (0.48): the sequencer's project kept on the unit, as STORE held there
async function saveOnUnit(j) {
  j.label = 'Saving';
  renderStatus();
  try {
    await S.conn.dev.save();
    S.saveSeq = false;
    S.seq.proj.dev?.fill(0, Q.P.UNSAVED, Q.P.UNSAVED + 1);
    return ' Saved on the BCR32.';
  } catch (e) {
    logLine('!', null, e.message);
    return e.code === ERR_STORE ? ' Not saved on the BCR32: a flash error.' : ' Not saved on the BCR32.';
  }
}

// The sequencer's changed fields, then read back (SeqStore.send): {sent, refused, notTaken}.
async function sendSequencer(j) {
  try {
    return await S.seq.send(S.conn.dev, {
      stop: () => (j.cancelled ? 'Send cancelled.' : !S.conn ? 'BCR32 disconnected.' : null),
      step: () => (j.done++, progress()),
    });
  } catch (e) {
    if (e.stopped) throw e;
    logLine('!', null, e.message);
    throw new Error(j.cancelled ? 'Send cancelled.' : 'Send stopped. Send again.');
  } finally {
    scheduleRender();
  }
}
// What the BCR32 didn't take of a Send, in a few words, or ''
function seqIssues({ refused, notTaken }) {
  const few = (xs) => xs.slice(0, 3).join(', ') + (xs.length > 3 ? ` and ${xs.length - 3} more` : '');
  return (refused.length ? ` Refused, edits dropped: ${few(refused)}.` : '') + (notTaken.length ? ` Not taken: ${few(notTaken)}.` : '');
}

// The project and the arrangements (19 READs); the lines are read when shown.
async function readSequencer(j) {
  j.total = Math.ceil(Q.PROJ_SIZE / 256) + Math.ceil(Q.ARRS_SIZE / 256);
  j.done = 0;
  return S.seq.readAll(S.conn.dev, () => (j.done++, progress()));
}

// A track's 64 line heads (64 READs of 0x40): which lines hold something, their settings.
async function readHeads(t, j) {
  if (S.seq.trackState(t) === 'read') return; // a 37's refresh read them meanwhile
  j.total = Q.LINES;
  await S.seq.readHeads(S.conn.dev, t, { stop: () => (j.cancelled || !S.conn ? 'cancelled' : null), step: (k) => ((j.done = k), progress()) });
}

// The sequencer view shows track t, line n: read what it needs and hasn't (lazily, one job). A
// read cancelled or failed isn't tried again by itself (S.seqPaused; the view offers Read); a
// cancelled one is, once the view needs another.
let needBusy = false;
function need(t, n) {
  if (!seqOk() || needBusy || S.job || !S.seq.loaded) return;
  const heads = S.seq.trackState(t) !== 'read';
  const r = S.seq.peek(t, n);
  const line = !heads && !!r && (r.stale || (Q.readHead(r.img).has && (!r.lanes || r.lanesStale)));
  if (!heads && !line) return;
  const key = `${t}/${heads ? 'h' : n}`;
  if (S.seqPaused?.key === key) return;
  if (S.seqPaused && !S.seqPaused.failed) S.seqPaused = null;
  needBusy = true;
  setTimeout(async () => {
    try {
      if (heads) await job(`Reading track ${t + 1}`, (j) => readHeads(t, j));
      else await job(`Reading ${Q.lineName(n)}`, () => (S.conn ? S.seq.readLine(S.conn.dev, t, n, true) : Promise.reject(new Error('cancelled'))));
    } catch (e) {
      S.seqPaused = { key, failed: !(e?.name === 'AbortError' || e?.message === 'cancelled') };
      showError(e);
    } finally {
      needBusy = false;
      scheduleRender();
    }
  }, 0);
}
// The view's Read after a cancel or a failure
function retryNeed() {
  S.seqPaused = null;
  renderAll();
}

// A 37 from the unit (an edit there, a recall, a seam's line change, a WRITE): SeqStore.refresh,
// with the line shown and the line its track plays read now while the tracks are shown.
let seqTimer = 0;
function scheduleSeqRefresh() {
  if (seqTimer) return;
  seqTimer = setTimeout(() => {
    seqTimer = 0;
    seqRefresh().catch((e) => logLine('!', null, e.message));
  }, 250);
}
async function seqRefresh() {
  if (!seqOk() || !S.seq.loaded) return;
  await quiet(async () => {
    const dev = S.conn?.dev;
    if (!dev || !seqOk()) return;
    const shown = S.view === 'seq' && S.sv.tab === 'tracks';
    await S.seq.refresh(dev, shown ? { t: S.sv.track, n: S.sv.line } : {});
    if (S.view === 'projects' && unit49()) S.un.list = await U.readUnit(dev);
  });
  scheduleRender();
}

async function reread() {
  if (!S.conn?.info) return;
  await job('Reading', async (j) => {
    const data = await S.conn.dev.readAll((k, n) => ((j.done = k), (j.total = n), progress()));
    const kept = S.store.fromDevice(data);
    S.seqPaused = null;
    const seqKept = seqOk() ? await readSequencer(j) : 0;
    S.history.clear();
    live.reset();
    syncEdits();
    say(kept || seqKept ? `Read. Your edits stay: ${allSummary()} to send.` : 'Read.', 'ok');
  }).catch(showError);
}

// Back to what the BCR32 holds, in the view shown (the pages, or the sequencer), as an edit.
function discard() {
  if (S.view === 'seq') {
    if (S.seq.loaded && seqEdit(() => S.seq.revertAll(), { label: 'discard' })) say('Sequencer back to the BCR32\'s. ⌘Z brings the edits back.');
    S.saveSeq = false;
    return;
  }
  const base = S.store.dev ?? S.store.file;
  if (!base) return;
  const done = edit(() => img().set(base), { label: 'discard', header: false });
  if (done) say(`Back to ${S.store.dev ? 'the BCR32' : S.store.fileName}. ⌘Z brings the edits back.`);
}

// What the BCR32 had when the session connected, in the view shown, as an edit (so it goes back
// to the unit with Send, and ⌘Z undoes it): a Send is reversible even once the history is gone.
// The sequencer's lines: as first read since.
function asConnected() {
  if (S.view === 'seq') {
    if (seqEdit(() => S.seq.asConnected(), { label: 'as connected' })) say(`Sequencer as connected: ${S.seq.summary() || 'nothing'} to send. ⌘Z brings the edits back.`);
    return;
  }
  const c = S.store.connected;
  if (!c) return;
  if (edit(() => img().set(c), { label: 'as connected', header: false })) say(`Back to the image the BCR32 had when you connected: ${changeSummary() || 'nothing'} to send. ⌘Z brings the edits back.`);
}

// ------------------------------------------------------------------ files

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function saveBytes(bytes, name) {
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'BCR32 pages', accept: { 'application/octet-stream': ['.bin'] } }] });
      const w = await handle.createWritable();
      await w.write(bytes);
      await w.close();
      return handle.name;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('cancelled');
      if (e.name !== 'SecurityError' && e.name !== 'NotAllowedError') throw e;
    }
  }
  download(bytes, name);
  return name;
}

async function save() {
  try {
    const name = await saveBytes(Uint8Array.from(img()), S.store.fileName || `BCR32_pages_${today()}.bin`);
    S.store.markSaved(name);
    say(`Saved ${name} (4 KB).`, 'ok');
    renderAll();
  } catch (e) {
    showError(e);
  }
}

async function openFile(file) {
  const data = new Uint8Array(await file.arrayBuffer());
  if (/\.rcproj$/i.test(file.name) || (data[0] === 0x7B && data.length !== M.SIZE)) return openProject(F.decode(new TextDecoder().decode(data)), 'both', file.name);
  if (/\.syx$/i.test(file.name) || data[0] === 0xF0) return importSyx(file, data);
  if (data.length !== M.SIZE) return say(`${file.name}: ${data.length} bytes; a backup is 4096.`, 'error');
  edit(() => img().set(data), { label: 'open ' + file.name });
  S.store.touchAll(); // the whole file is what you want, not only the bytes it changed here
  // the file as opened, with the BCRC header a headerless one got: not "unsaved" from the start (review)
  S.store.file = Uint8Array.from(img());
  S.store.fileName = file.name;
  S.store.loaded = true;
  S.view = 'pages';
  const n = S.store.deviceDirtyBytes();
  say(`Opened ${file.name}${M.hasHeader(data) || M.isBlank(data) ? '' : ' (no BCRC header)'}${S.conn?.info && n ? `: ${changeSummary()} to send` : ''}.`, 'ok');
  renderAll();
}

// ------------------------------------------------------------------ projects (projfile.js, projects.js)

// A project is the pages and the sequencer, a Name.rcproj in the folder picked once. Saving reads
// everything the unit's sequencer holds first (0.48); opening reads it too, then makes the file's
// the editor's as edits (one undo step), and Send ends with SAVE so the unit keeps it.

const seq48 = () => seqOk() && Q.fwHas([S.conn.info.fwMajor, S.conn.info.fwMinor], 48);
// a project opened, sent or nothing to send, and the unit's project not saved
const saveDue = () => S.saveSeq && seq48() && S.seq.proj.dev?.[Q.P.UNSAVED] === 1;

function readEverything() {
  return job('Reading the sequencer', (j) => S.seq.readEverything(S.conn.dev, {
    stop: () => (j.cancelled || !S.conn ? 'Read cancelled.' : null),
    step: (k, n) => ((j.done = k), (j.total = n), progress()),
  }));
}

async function refreshProjects() {
  try {
    await S.projects.refresh();
  } catch (e) {
    showError(e);
  }
  renderAll();
}
async function pickFolder() {
  try {
    await S.projects.pick();
  } catch (e) {
    if (e.name !== 'AbortError') showError(e);
    return;
  }
  await refreshProjects();
}
async function allowFolder() {
  try {
    await S.projects.allow();
  } catch (e) {
    showError(e);
  }
  await refreshProjects();
}

// What a project takes from the editor: its pages (once it has any), its sequencer read whole
// from the unit (0.48), or as read whole before, or as opened offline
async function projectParts() {
  let seq = null;
  if (seq48()) {
    await readEverything();
    seq = S.seq.projectData();
  } else if (!S.conn && S.pending) seq = S.pending.seq;
  else if (!S.conn && S.seq.whole) seq = S.seq.projectData();
  return { pages: S.store.loaded ? Uint8Array.from(img()) : null, seq };
}
const noSeqNote = (parts) => (parts.seq ? '' : S.conn?.info ? ' No sequencer: Rotary Club 0.48 or later.' : ' No sequencer: connect to save it.');

async function saveProject() {
  const name = S.pjName.trim();
  if (!name) return say('Name it first.', 'error');
  try {
    const parts = await projectParts();
    if (!parts.pages && !parts.seq) return say('Nothing to save yet.', 'error');
    const file = F.fileName(name);
    const fw = S.conn?.info ? [S.conn.info.fwMajor, S.conn.info.fwMinor] : null;
    await S.projects.write(file, F.encode({ name, fw, ...parts }));
    S.proj = { name, file };
    if (parts.pages) S.store.markSaved(file);
    const note = noSeqNote(parts);
    say(`Saved ${file}: ${F.summary(parts)}.${note}`, note ? 'error' : 'ok');
  } catch (e) {
    showError(e);
  }
  await refreshProjects();
}
// Without a folder (a browser without the File System Access API): as a download
async function downloadProject() {
  try {
    const name = S.pjName.trim() || 'BCR32 project';
    const parts = await projectParts();
    if (!parts.pages && !parts.seq) return say('Nothing to save yet.', 'error');
    const fw = S.conn?.info ? [S.conn.info.fwMajor, S.conn.info.fwMinor] : null;
    download(new TextEncoder().encode(F.encode({ name, fw, ...parts })), F.fileName(name));
    say(`Saved ${F.fileName(name)}: ${F.summary(parts)}.${noSeqNote(parts)}`, 'ok');
  } catch (e) {
    showError(e);
  }
}

async function openFromFolder(item, which) {
  try {
    await openProject(F.decode(await S.projects.read(item.file)), which, item.file, item.name);
  } catch (e) {
    if (!fileGone(e, item)) showError(e);
  }
}

// A file renamed or removed in the Finder since the folder was read: said, and the folder read again
function fileGone(e, item) {
  if (e?.name !== 'NotFoundError') return false;
  say(`${item.file} isn't in the folder any more.`, 'error');
  refreshProjects();
  return true;
}

// A file in the folder under a new name, the name in it too
async function folderRename(item, name) {
  const nm = String(name).trim();
  if (!nm) return say('Name it first.', 'error');
  try {
    const file = await S.projects.rename(item.file, nm);
    S.pjRen = null;
    if (S.proj.file === item.file) {
      if (S.pjName.trim() === S.proj.name) S.pjName = F.nameOf(file);
      S.proj = { name: F.nameOf(file), file };
    }
    if (S.store.fileName === item.file) S.store.fileName = file;
    if (S.cp?.file === item.file) Object.assign(S.cp, { file, name: F.nameOf(file) });
    say(file === item.file ? `${file} renamed.` : `${item.file} is now ${file}.`, 'ok');
  } catch (e) {
    if (!fileGone(e, item)) showError(e);
  }
  await refreshProjects();
}

// A project made the editor's (which: 'both', 'seq' or 'pages'): its pages and its sequencer as
// edits to send, one undo step. The sequencer once everything the unit holds is read (0.48);
// offline, when a BCR32 connects. Send then saves it on the unit too.
async function openProject(p, which, file = '', named = '') {
  const name = named || p.name || F.nameOf(file) || 'project';
  const pages = which !== 'seq' ? p.pages : null;
  let seq = which !== 'pages' ? p.seq : null;
  let note = '';
  if (seq && S.conn?.info && !seq48()) {
    note = ' No sequencer: Rotary Club 0.48 or later.';
    seq = null;
  } else if (seq && !S.conn) {
    S.pending = { name, seq };
    note = ' Its sequencer opens when a BCR32 connects.';
    seq = null;
  }
  if (seq) {
    await readEverything();
    S.seq.prepareProject(seq);
  }
  const step = pages || seq ? S.history.record(() => {
    if (pages) img().set(pages);
    if (seq) S.seq.applyProject(seq);
  }, { label: 'open ' + name }) : null;
  if (step && seq) step.project = true;
  if (seq) S.saveSeq = true;
  if (pages) {
    S.store.touchAll(); // all of it is what you want, as an opened .bin
    S.store.file = Uint8Array.from(img());
    S.store.fileName = file || name;
    S.store.loaded = true;
    syncEdits();
  }
  S.proj = { name, file };
  S.pjName = name;
  const what = which === 'seq' ? ' (sequencer)' : which === 'pages' ? ' (pages)' : '';
  const n = dirtyAll();
  say(`Opened ${name}${what}${S.conn?.info ? `: ${n ? allSummary() + ' to send' : 'nothing to send'}` : ''}.${note}`, note && !S.pending ? 'error' : 'ok');
  renderAll();
}

// The sequencer of a project opened offline, once a BCR32 is connected (in connect)
async function openPending() {
  const { name, seq } = S.pending;
  S.pending = null;
  if (!seq48()) return say(`${name}: no sequencer: Rotary Club 0.48 or later.`, 'error');
  await readEverything();
  S.seq.prepareProject(seq);
  const step = S.history.record(() => S.seq.applyProject(seq), { label: 'open ' + name });
  if (step) step.project = true;
  S.saveSeq = true;
}

async function deleteProject(item) {
  try {
    const to = await S.projects.remove(item.file);
    if (S.proj.file === item.file) S.proj.file = '';
    say(`${item.file} moved to ${S.projects.name}/Deleted${to === item.file ? '' : ' as ' + to}.`);
  } catch (e) {
    if (!fileGone(e, item)) showError(e);
  }
  await refreshProjects();
}

const when = (d) => (d && !Number.isNaN(+d) ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '');

function projectsView() {
  const f = S.projects;
  const busy = !!S.job;
  const out = [h('h2', {}, 'Projects')];
  if (S.conn?.info) out.push(unitView());
  if (S.cp) out.push(copyView());
  if (S.conn?.info) out.push(h('h3', { class: 'pj-h' }, 'In the folder'));
  const nameField = h('input', { class: 'pj-name', type: 'text', placeholder: 'Name', value: S.pjName, maxlength: 80, spellcheck: false,
    oninput: (e) => {
      S.pjName = e.target.value;
      const b = $('#pjsave');
      if (b) b.textContent = saveLabel();
    },
    onkeydown: (e) => e.key === 'Enter' && $('#pjsave')?.click() });
  const what = [S.store.loaded && 'pages', (seq48() || (!S.conn && (S.pending || S.seq.whole))) && 'sequencer'].filter(Boolean).join(' + ') || 'nothing yet';
  if (!foldersSupported()) {
    out.push(h('div', { class: 'pj-save' }, nameField,
      h('button', { class: 'primary', disabled: busy, onclick: downloadProject }, 'Save'),
      h('button', { disabled: busy, onclick: () => $('#fileinput').click() }, 'Open'),
      h('span', { class: 'hint' }, what)));
    out.push(h('p', { class: 'hint' }, 'No folder in this browser: Chrome or Edge keep one.'));
    return h('div', { class: 'projects' }, out);
  }
  const folder = !f.handle ? [h('button', { class: 'primary', onclick: pickFolder }, 'Pick a folder'), h('span', { class: 'hint' }, 'e.g. Documents › BCR32 Projects')]
    : [h('span', {}, 'Folder ', h('b', {}, f.name)),
      f.access !== 'granted' ? h('button', { class: 'primary', onclick: allowFolder }, 'Allow') : null,
      h('button', { onclick: pickFolder }, 'Change')];
  out.push(h('div', { class: 'pj-folder' }, folder));
  if (!f.ready) return h('div', { class: 'projects' }, out);
  out.push(h('div', { class: 'pj-save' }, nameField,
    h('button', { id: 'pjsave', class: 'primary', disabled: busy, onclick: saveProject }, saveLabel()),
    h('span', { class: 'hint' }, what)));
  const list = f.list ?? [];
  if (!list.length) out.push(h('p', { class: 'hint' }, f.list ? 'No projects here yet.' : 'Reading…'));
  else {
    out.push(h('div', { class: 'pj-list' }, list.map((item) => {
      const ren = S.pjRen?.file === item.file;
      const nm = ren ? h('input', { class: 'pj-name pj-ren', type: 'text', value: S.pjRen.name, maxlength: 80, spellcheck: false, dataset: { key: 'folder-ren' },
        oninput: (e) => (S.pjRen.name = e.target.value),
        onkeydown: (e) => (e.key === 'Enter' ? folderRename(item, e.target.value) : e.key === 'Escape' ? ((S.pjRen = null), renderAll()) : null) })
        : h('span', { class: 'nm', title: item.inner && item.inner !== item.name ? `${item.file} (saved as ${item.inner})` : item.file }, item.name);
      const acts = ren ? [h('button', { class: 'primary', disabled: busy, onclick: () => folderRename(item, S.pjRen.name) }, 'Rename'),
        h('button', { onclick: () => ((S.pjRen = null), renderAll()) }, 'Cancel')]
        : [h('button', { disabled: busy || !!item.error, onclick: () => openFromFolder(item, 'both') }, 'Open'),
          h('button', { disabled: busy || !item.hasSeq, onclick: () => openFromFolder(item, 'seq'), title: 'Only its sequencer' }, 'Sequencer'),
          h('button', { disabled: busy || !item.hasPages, onclick: () => openFromFolder(item, 'pages'), title: 'Only its pages' }, 'Pages'),
          h('button', { disabled: busy, onclick: () => ((S.pjRen = { file: item.file, name: item.name }), renderAll()) }, 'Rename'),
          h('button', { class: S.cp?.file === item.file ? 'on' : '', disabled: busy || !item.hasSeq, onclick: () => copyFrom(item), title: 'Copy a line or a track from it' }, 'Copy from'),
          unit49() ? h('button', { disabled: busy || !item.hasSeq || !S.un.list || freeSlot() === undefined, onclick: () => toUnit(item), title: 'Saved on the BCR32 as a project, not loaded' }, 'To unit') : null,
          h('button', { class: 'danger-outline', disabled: busy, onclick: () => deleteProject(item), title: `To ${f.name}/Deleted` }, 'Delete')];
      return h('div', { class: 'pj-row' + (item.file === S.proj.file ? ' on' : '') + (item.error ? ' bad' : '') },
        nm, h('span', { class: 'what' }, item.error ?? item.summary), h('span', { class: 'when' }, when(item.saved ?? new Date(item.modified))), h('span', { class: 'acts' }, acts));
    })));
  }
  return h('div', { class: 'projects' }, out);
}

// ---- the unit's projects (0.49, unit.js)

// Up to 16 projects on the BCR32 by name, one playing. Load, Rename, Delete, To folder and Copy to
// act on the unit at once (no Send). Another project is read and written through its view spaces,
// so the editor's sequencer stays the one playing.
const fwOf = () => (S.conn?.info ? [S.conn.info.fwMajor, S.conn.info.fwMinor] : null);
const unit49 = () => seqOk() && U.fw49(fwOf());
const unitP = (n) => S.un.list?.projects.find((x) => x.n === n) ?? null;
const freeSlot = () => range(0, 16).find((k) => !unitP(k));
const kb = (b) => (b < 10240 ? `${(b / 1024).toFixed(1)} KB` : `${Math.round(b / 1024)} KB`);
const stopIf = (j, what = 'Cancelled.') => () => (j.cancelled || !S.conn ? what : null);
const unitFail = (p, r) => say(`${p.name}: ${U.opText(r.status)}${r.status === PROJECT_STATUS.PLAYING ? '' : '.'}`, 'error');

async function refreshUnit() {
  if (!unit49()) {
    S.un.list = null;
    return scheduleRender();
  }
  try {
    const list = await quiet(() => (S.conn ? U.readUnit(S.conn.dev) : null));
    if (list) S.un.list = list;
  } catch (e) {
    showError(e);
  }
  scheduleRender();
}

// A unit project's sequencer read whole through its view (in a job): {st, dev}
async function readUnitProject(j, n) {
  const st = new SeqStore();
  st.connected(fwOf());
  const dev = new U.ViewDevice(S.conn.dev, n);
  await st.readEverything(dev, { stop: stopIf(j), step: (k, m) => ((j.done = k), (j.total = m), progress()) });
  return { st, dev };
}

// LOAD (only while stopped). Unsaved edits on the unit: the row asks Save or Lose.
async function unitLoad(n, how = PROJECT_LOAD.ASK) {
  const p = unitP(n);
  if (!p) return;
  S.un.ask = null;
  try {
    const r = await job(`Loading ${p.name}`, () => U.load(S.conn.dev, n, how));
    if (r.status === PROJECT_STATUS.UNSAVED) {
      S.un.ask = n;
      return renderAll();
    }
    if (r.status) return unitFail(p, r);
    await afterSwitch(`Loaded ${p.name}`);
  } catch (e) {
    showError(e);
  }
  await refreshUnit();
}
// Another project plays on the unit: the editor's sequencer read again, as at connect
async function afterSwitch(what) {
  S.seq = new SeqStore();
  S.seq.connected(fwOf());
  S.seqPaused = null;
  S.saveSeq = false;
  S.history.clear(); // its steps were the other project's
  if (S.cp) S.cp.dst = null; // the Copy view's: read again when picked
  await job('Reading the sequencer', (j) => readSequencer(j));
  say(`${what}.`, 'ok');
}

async function unitRename(n, name) {
  const nm = U.cleanName(name);
  if (!nm) return say('A name: 1-16 characters.', 'error');
  try {
    await job('Renaming', () => U.rename(S.conn.dev, n, nm));
    S.un.ren = null;
  } catch (e) {
    showError(e.status === 1 ? new Error('The BCR32 refused that name.') : e);
  }
  await refreshUnit();
}

async function unitDelete(n) {
  const p = unitP(n);
  S.un.del = null;
  if (!p) return;
  try {
    const r = await job(`Deleting ${p.name}`, () => U.remove(S.conn.dev, n));
    if (r.status) unitFail(p, r);
    else say(`${p.name} deleted on the BCR32.`);
  } catch (e) {
    showError(e);
  }
  await refreshUnit();
}

// COPY n over another (to: null, a free one, named after it)
async function unitCopy(n, to = null) {
  const p = unitP(n);
  S.un.copy = S.un.over = null;
  if (!p) return;
  to ??= freeSlot();
  if (to === undefined) return say('16 projects on the BCR32: delete one first.', 'error');
  try {
    const r = await job(`Copying ${p.name}`, () => U.copy(S.conn.dev, n, to));
    if (r.status) {
      unitFail(p, r);
    } else {
      await refreshUnit();
      say(`${p.name} copied to ${unitP(r.n)?.name ?? 'project ' + (r.n + 1)}.`, 'ok');
      return;
    }
  } catch (e) {
    showError(e);
  }
  await refreshUnit();
}

// A unit project into the folder as a .rcproj, with the unit's pages (a free file name)
async function unitToFolder(n) {
  const p = unitP(n);
  if (!p) return;
  try {
    const { st } = await job(`Reading ${p.name}`, (j) => readUnitProject(j, n));
    const seq = st.projectData();
    const pages = S.store.dev ? Uint8Array.from(S.store.dev) : null;
    let file = F.fileName(p.name);
    for (let k = 2; S.projects.has(file); k++) file = F.fileName(`${p.name} ${k}`);
    await S.projects.write(file, F.encode({ name: p.name, fw: fwOf(), pages, seq }));
    say(`Saved ${file}: ${F.summary({ pages, seq })}.`, 'ok');
  } catch (e) {
    showError(e);
  }
  await refreshProjects();
}

// A file's sequencer saved on the unit as a new project, not loaded: named, then sent through its
// view as Send sends the one playing
async function toUnit(item) {
  try {
    const p = F.decode(await S.projects.read(item.file));
    if (!p.seq) return say(`${item.name}: no sequencer in it.`, 'error');
    const n = freeSlot();
    if (n === undefined) return say('16 projects on the BCR32: delete one first.', 'error');
    const names = S.un.list.projects.map((x) => x.name);
    let name = U.cleanName(item.name) ?? U.cleanName(p.name) ?? 'Project';
    if (names.includes(name)) name = U.newName(names, name);
    const res = await job(`To the BCR32: ${name}`, async (j) => {
      await U.rename(S.conn.dev, n, name);
      const st = new SeqStore();
      st.connected(fwOf());
      const dev = new U.ViewDevice(S.conn.dev, n);
      await st.readEverything(dev, { stop: stopIf(j) });
      st.prepareProject(p.seq);
      st.applyProject(p.seq);
      j.done = 0;
      j.total = st.chunks().length;
      return st.send(dev, { stop: stopIf(j, 'Stopped: part of it is on the BCR32.'), step: () => (j.done++, progress()) });
    });
    const issues = seqIssues(res);
    say(`${item.name} on the BCR32 as ${name}.${issues}`, issues ? 'error' : 'ok');
  } catch (e) {
    if (!fileGone(e, item)) showError(e);
  }
  await refreshUnit();
}

function unitView() {
  const busy = !!S.job;
  const L = S.un.list;
  const out = [h('h3', { class: 'pj-h' }, 'On the BCR32')];
  if (!L) {
    out.push(h('p', { class: 'hint' }, S.conn?.info ? 'Several projects need Rotary Club 0.49.' : 'Connect a BCR32.'));
    return h('section', { class: 'pj-unit' }, out);
  }
  const used = L.room - L.free;
  out.push(h('div', { class: 'pj-room', title: `${kb(used)} of ${kb(L.room)} used` },
    h('div', { class: 'pj-bar' }, h('i', { style: { width: `${Math.min(100, (100 * used) / Math.max(1, L.room)).toFixed(1)}%` } })),
    h('span', { class: 'hint' }, `${kb(L.free)} free`)));
  const edits = seqDirty() > 0;
  const rows = L.projects.map((p) => {
    const cur = p.n === L.num;
    const mark = [cur && 'playing', cur && L.unsaved && 'unsaved edits'].filter(Boolean).join(' · ');
    let acts;
    if (S.un.ask === p.n) {
      acts = [h('span', { class: 'hint' }, 'Unsaved edits on the BCR32:'),
        h('button', { class: 'primary', disabled: busy, onclick: () => unitLoad(p.n, PROJECT_LOAD.SAVE) }, 'Save'),
        h('button', { class: 'danger-outline', disabled: busy, onclick: () => unitLoad(p.n, PROJECT_LOAD.LOSE) }, 'Lose'),
        h('button', { onclick: () => ((S.un.ask = null), renderAll()) }, 'Cancel')];
    } else if (S.un.del === p.n) {
      acts = [h('span', { class: 'hint' }, 'Delete on the BCR32?'),
        h('button', { class: 'danger-outline', disabled: busy, onclick: () => unitDelete(p.n) }, 'Delete'),
        h('button', { onclick: () => ((S.un.del = null), renderAll()) }, 'Cancel')];
    } else if (S.un.copy === p.n) {
      const over = S.un.over !== null ? unitP(S.un.over) : null;
      acts = over ? [h('span', { class: 'hint' }, `Replace ${over.name}?`),
        h('button', { class: 'danger-outline', disabled: busy, onclick: () => unitCopy(p.n, over.n) }, 'Replace'),
        h('button', { onclick: () => ((S.un.over = null), renderAll()) }, 'Cancel')]
        : [h('span', { class: 'hint' }, 'To'),
          h('button', { class: 'primary', disabled: busy || freeSlot() === undefined, onclick: () => unitCopy(p.n) }, 'New'),
          L.projects.filter((q) => q.n !== p.n && q.n !== L.num).map((q) => h('button', { disabled: busy, onclick: () => ((S.un.over = q.n), renderAll()) }, q.name)),
          h('button', { onclick: () => ((S.un.copy = null), renderAll()) }, 'Cancel')];
    } else {
      acts = [
        h('button', { disabled: busy || cur || edits, onclick: () => unitLoad(p.n), title: edits && !cur ? 'Send or discard the edits here first' : null }, 'Load'),
        h('button', { disabled: busy, onclick: () => ((S.un.ren = { n: p.n, name: p.name }), renderAll()) }, 'Rename'),
        h('button', { disabled: busy || !S.projects.ready, onclick: () => unitToFolder(p.n), title: S.projects.ready ? 'Into the folder, with the pages' : 'Pick a folder first' }, 'To folder'),
        h('button', { class: S.cp?.unit === p.n ? 'on' : '', disabled: busy, onclick: () => unitCopyFrom(p.n), title: 'Copy a line or a track from it' }, 'Copy from'),
        h('button', { disabled: busy, onclick: () => ((S.un.copy = p.n), (S.un.over = null), renderAll()) }, 'Copy to…'),
        h('button', { class: 'danger-outline', disabled: busy || cur, onclick: () => ((S.un.del = p.n), renderAll()) }, 'Delete')];
    }
    const ren = S.un.ren?.n === p.n;
    const nm = ren ? h('input', { class: 'pj-name pj-ren', type: 'text', value: S.un.ren.name, maxlength: 16, spellcheck: false, dataset: { key: 'unit-ren' },
      oninput: (e) => (S.un.ren.name = e.target.value),
      onkeydown: (e) => (e.key === 'Enter' ? unitRename(p.n, e.target.value) : e.key === 'Escape' ? ((S.un.ren = null), renderAll()) : null) })
      : h('span', { class: 'nm' }, p.name);
    if (ren) {
      acts = [h('button', { class: 'primary', disabled: busy, onclick: () => unitRename(p.n, S.un.ren.name) }, 'Rename'),
        h('button', { onclick: () => ((S.un.ren = null), renderAll()) }, 'Cancel')];
    }
    return h('div', { class: 'pj-row' + (cur ? ' on' : '') }, nm, h('span', { class: 'what' }, mark), h('span', { class: 'when' }, kb(p.bytes)), h('span', { class: 'acts' }, acts));
  });
  out.push(h('div', { class: 'pj-list' }, rows));
  return h('section', { class: 'pj-unit' }, out);
}

// A unit project as the Copy view's source (read whole: its lines on the unit, as saved)
async function unitCopyFrom(n) {
  const p = unitP(n);
  if (!p) return;
  try {
    const { st } = await job(`Reading ${p.name}`, (j) => readUnitProject(j, n));
    setCopySource({ unit: n, file: null, name: p.name, seq: st.projectData() });
  } catch (e) {
    showError(e);
  }
  renderAll();
}
// The Copy view's destination: the editor's sequencer (null), or a unit project read through its view
async function copyDest(n) {
  const c = S.cp;
  if (n === null) {
    c.dst = null;
    return renderAll();
  }
  const p = unitP(n);
  if (!p) return;
  try {
    c.dst = await job(`Reading ${p.name}`, async (j) => {
      const st = new SeqStore();
      st.connected(fwOf());
      const dev = new U.ViewDevice(S.conn.dev, n);
      await st.readAll(dev);
      await st.readHeads(dev, c.dt, { stop: stopIf(j), step: (k) => ((j.done = k), (j.total = Q.LINES), progress()) });
      return { n, name: p.name, st, dev };
    });
  } catch (e) {
    showError(e);
  }
  renderAll();
}
// The destination track's 64 heads, when it's a unit project's
async function copyDestHeads() {
  const d = S.cp?.dst;
  if (!d || d.st.trackState(S.cp.dt) === 'read' || S.job) return;
  const t = S.cp.dt;
  try {
    await job(`Reading track ${t + 1}`, (j) => d.st.readHeads(d.dev, t, { stop: stopIf(j), step: (k) => ((j.done = k), (j.total = Q.LINES), progress()) }));
  } catch (e) {
    showError(e);
  }
  renderAll();
}

// ---- copying from another project

// A line or a whole track of a project in the folder, copied into the editor's sequencer (one undo
// step; Send puts it on the unit): a line becomes a line of the track's machine here, its lanes
// kept by id; a track brings its settings and its 64 lines. What it lands on is read first (0.48).
// The arrangements stay as they are.
async function copyFrom(item) {
  try {
    const p = F.decode(await S.projects.read(item.file));
    if (!p.seq) return say(`${item.name}: no sequencer in it.`, 'error');
    setCopySource({ file: item.file, unit: null, name: item.name, seq: p.seq });
  } catch (e) {
    if (!fileGone(e, item)) showError(e);
  }
  renderAll();
}
// From its first line that holds something; the destination stays as it was
function setCopySource(src) {
  const first = Math.min(...src.seq.lines.keys());
  const st = Number.isFinite(first) ? Math.floor(first / Q.LINES) : 0;
  const sn = Number.isFinite(first) ? first % Q.LINES : null;
  S.cp = { ...src, st, sn, dt: st, dn: sn ?? 0, dst: S.cp?.dst ?? null };
  if (S.cp.dst) copyDestHeads();
}

// Into a unit project that isn't playing: its lines read, put, and written through its view at once
async function copyToUnit() {
  const c = S.cp;
  const { st, dev, name } = c.dst;
  const whole = c.sn === null;
  const ns = whole ? range(0, Q.LINES) : [c.dn];
  try {
    const res = await job(`Copying into ${name}`, async (j) => {
      j.total = ns.length;
      for (const n of ns) {
        if (j.cancelled || !S.conn) throw new Error('Copy cancelled.');
        await st.readLine(dev, c.dt, n, true);
        j.done++;
        progress();
      }
      if (whole) {
        st.tracks.set(c.dt, 'read');
        st.putTrack(c.dt, c.seq, c.st);
      } else st.putLine(c.dt, c.dn, c.seq.lines.get(Q.lineIndex(c.st, c.sn)));
      st.tidy();
      if (!st.dirtyBytes()) return null;
      j.done = 0;
      j.total = st.chunks().length;
      return st.send(dev, { stop: stopIf(j, 'Stopped: part of it is on the BCR32.'), step: () => (j.done++, progress()) });
    });
    if (!res) say(`${cpTo(c)} of ${name} holds that already.`);
    else {
      const issues = seqIssues(res);
      say(`Copied ${cpWhat(c)} of ${c.name} to ${cpTo(c)} of ${name}, on the BCR32.${issues}`, issues ? 'error' : 'ok');
    }
  } catch (e) {
    showError(e);
  }
  await refreshUnit();
  renderAll();
}

const cpWhat = (c) => `${c.sn === null ? `track ${c.st + 1}` : `${Q.lineName(c.sn)} of track ${c.st + 1}`}`;
const cpTo = (c) => (c.sn === null ? `track ${c.dt + 1}` : `${Q.lineName(c.dn)} of track ${c.dt + 1}`);

async function copyNow() {
  const c = S.cp;
  if (c?.dst) return copyToUnit();
  if (!c || !seq48() || !S.seq.loaded) return;
  const whole = c.sn === null;
  const ns = whole ? range(0, Q.LINES) : [c.dn];
  try {
    await job(`Reading ${whole ? `track ${c.dt + 1}` : Q.lineName(c.dn)}`, async (j) => {
      j.total = ns.length;
      for (const n of ns) {
        if (j.cancelled || !S.conn) throw new Error('Copy cancelled.');
        await S.seq.readLine(S.conn.dev, c.dt, n, true);
        j.done++;
        progress();
      }
    });
    if (whole) S.seq.tracks.set(c.dt, 'read');
    const step = seqEdit(() => (whole ? S.seq.putTrack(c.dt, c.seq, c.st) : S.seq.putLine(c.dt, c.dn, c.seq.lines.get(Q.lineIndex(c.st, c.sn)))),
      { label: `copy ${cpWhat(c)} of ${c.name}` });
    if (step) say(`Copied ${cpWhat(c)} of ${c.name} to ${cpTo(c)}: ${S.seq.summary()} to send.`, 'ok');
    else say(`${cpTo(c)} holds that already.`);
  } catch (e) {
    showError(e);
  }
  renderAll();
}

function copyView() {
  const c = S.cp;
  const busy = !!S.job;
  const src = c.seq;
  const held = (t, n) => src.lines.has(Q.lineIndex(t, n));
  const count = (t) => range(0, Q.LINES).filter((n) => held(t, n)).length;
  const strip = (cur, proj, sub, pick) => h('div', { class: 'sq-strip' }, range(0, Q.TRACKS).map((k) => {
    const x = Q.readTrack(proj, k);
    return h('button', { class: 'sq-trk' + (k === cur ? ' on' : '') + (x.machine === Q.M.OFF ? ' off' : ''), disabled: busy,
      title: `Track ${k + 1}: ${Q.MACHINES[x.machine] ?? '?'}`, onclick: () => (pick(k), renderAll()) },
    h('b', {}, k + 1), h('span', {}, Q.MACHINE_SHORT[x.machine] ?? '?'), h('small', {}, sub(k)));
  }));
  const grid = (cur, cls, title, pick, enabled) => h('div', { class: 'sq-picker' }, range(0, 4).map((bank) => h('div', { class: 'sq-prow' },
    h('span', { class: 'sq-plabel' }, `T${bank + 1}`),
    range(0, 16).map((k) => {
      const n = bank * 16 + k;
      return h('button', { class: 'sq-cell' + cls(n) + (n === cur ? ' sel' : ''), disabled: busy || !enabled(n), title: `${Q.lineName(n)}: ${title(n)}`,
        onclick: () => (pick(n), renderAll()) }, k + 1);
    }))));

  // from: a track, then the whole of it or one of its lines
  const from = h('section', { class: 'sq-box' }, h('h3', {}, h('span', {}, 'From ', h('b', {}, c.name))),
    strip(c.st, src.project, (k) => (count(k) ? plural(count(k), 'line') : ''), (k) => {
      c.st = k;
      const n = range(0, Q.LINES).find((x) => held(k, x));
      c.sn = n ?? null;
      if (n !== undefined) c.dn = n;
    }),
    h('div', { class: 'pj-cp-what' },
      h('button', { class: 'small' + (c.sn === null ? ' on' : ''), disabled: busy, onclick: () => ((c.sn = null), renderAll()) }, 'Whole track'),
      h('span', { class: 'hint' }, count(c.st) ? 'or a line' : 'no lines')),
    grid(c.sn, (n) => (held(c.st, n) ? ' has' : ''), (n) => (held(c.st, n) ? 'holds something' : 'empty'), (n) => ((c.sn = n), (c.dn = n)), (n) => held(c.st, n)));

  // to: a track of this project (or of another on the unit, 0.49), and for a line, its place
  const L = unit49() ? S.un.list : null;
  const others = L ? L.projects.filter((q) => q.n !== L.num) : [];
  const dests = others.length ? h('div', { class: 'pj-cp-what' },
    h('button', { class: 'small' + (!c.dst ? ' on' : ''), disabled: busy, onclick: () => copyDest(null) }, 'This project'),
    others.map((q) => h('button', { class: 'small' + (c.dst?.n === q.n ? ' on' : ''), disabled: busy, onclick: () => copyDest(q.n), title: 'On the BCR32: written at once' }, q.name))) : null;
  const ds = c.dst ? c.dst.st : S.seq;
  const toName = c.dst ? c.dst.name : 'this project';
  let to;
  if (!c.dst && (!seq48() || !S.seq.loaded)) {
    to = h('section', { class: 'sq-box' }, h('h3', {}, h('span', {}, 'To this project')), dests,
      h('p', { class: 'hint' }, S.conn?.info ? 'Needs Rotary Club 0.48 or later.' : 'Connect a BCR32.'));
  } else {
    const whole = c.sn === null;
    if (!whole && !c.dst) need(c.dt, c.dn);
    const head = (n) => {
      const r = ds.peek(c.dt, n);
      return r?.head ? Q.readHead(r.img) : null;
    };
    to = h('section', { class: 'sq-box' }, h('h3', {}, h('span', {}, 'To ', c.dst ? h('b', {}, toName) : toName)), dests,
      strip(c.dt, ds.proj.img, () => '', (k) => ((c.dt = k), c.dst && setTimeout(copyDestHeads, 0))),
      whole ? h('p', { class: 'hint' }, 'Its settings and all 64 lines. The arrangements stay as they are.')
        : grid(c.dn, (n) => {
          const hd = head(n);
          return (!hd ? ' unknown' : hd.has ? ' has' : '') + (ds.lineDirty(c.dt, n) ? ' dirty' : '');
        }, (n) => {
          const hd = head(n);
          return !hd ? 'not read' : hd.has ? 'holds something: replaced' : 'empty';
        }, (n) => (c.dn = n), () => true));
  }
  const srcMachine = Q.readTrack(src.project, c.st).machine;
  const dstMachine = ds.loaded ? Q.readTrack(ds.proj.img, c.dt).machine : srcMachine;
  const as = c.sn !== null && Q.engineOf(srcMachine) !== Q.engineOf(dstMachine) ? ` (as a ${Q.MACHINES[dstMachine]} line)` : '';
  return h('div', { class: 'pj-copy' },
    h('div', { class: 'pj-cp-cols' }, from, to),
    h('div', { class: 'pj-cp-go' },
      h('button', { class: 'primary', disabled: busy || (c.dst ? !S.conn : !seq48() || !S.seq.loaded), onclick: copyNow }, 'Copy'),
      h('span', {}, `${cpWhat(c)} → ${cpTo(c)}${as}`),
      h('button', { disabled: busy, onclick: () => ((S.cp = null), renderAll()) }, 'Done')));
}
// Save, or Replace when another project has that file name
function saveLabel() {
  const file = F.fileName(S.pjName.trim() || 'x');
  return S.pjName.trim() && S.projects.has(file) && file !== S.proj.file ? 'Replace' : 'Save';
}

// ------------------------------------------------------------------ import (Night Shift's pages)

function openImport() {
  S.view = 'import';
  renderAll();
  // List the ports only if Chrome allows MIDI already: opening the view asks nothing.
  midiPermission().then((p) => p === 'granted' && refreshEc4Ports()).catch(() => {});
}

async function refreshEc4Ports() {
  const pairs = portPairs(await midiAccess(), EC4_NAME);
  S.imp.ports = pairs.map((p) => p.name);
  renderMain();
  return pairs;
}

function setSource(src) {
  S.imp.src = src;
  S.imp.scan = I.scanEc4(src);
  S.imp.chosen = new Set(S.imp.scan.groups.filter((g) => !g.empty).map((g) => g.g));
  renderAll();
}

async function readEc4From(makeDevice, label) {
  if (S.imp.busy) return;
  S.imp.busy = true;
  let dev = null;
  try {
    await job(label, async (j) => {
      dev = await makeDevice();
      S.imp.dev = dev; // Cancel aborts this one, not the BCR32's
      const info = await dev.identify({ busyMs: 4000 });
      j.label = `Reading EC4 (controlfrog ${info.fwMajor}.${info.fwMinor})`;
      const src = await I.readEc4(dev, (k, n) => {
        if (j.cancelled) throw new Error('cancelled');
        j.done = k;
        j.total = n;
        progress();
      });
      setSource(src);
      say(`Read the EC4's setup 15: ${plural(S.imp.scan.groups.filter((g) => !g.empty).length, 'page')}.`, 'ok');
    });
  } catch (e) {
    showError(e.name === 'TimeoutError' ? new Error('No reply from the EC4. Is controlfrog running, and Lilypad closed?') : e);
  } finally {
    dev?.close();
    S.imp.dev = null;
    S.imp.busy = false;
    renderAll();
  }
}

async function readEc4Port() {
  const name = $('#ec4port')?.value || S.prefs.ec4Port;
  await readEc4From(async () => {
    const pairs = await refreshEc4Ports();
    // The chosen port, else the first one named like an EC4; never just any port.
    const pair = pairs.find((p) => p.name === name) || pairs.find((p) => EC4_NAME.test(p.name));
    if (!pair) throw new Error(pairs.length ? 'Pick the EC4\'s port.' : 'No MIDI port for the EC4.');
    if ((S.conn?.kind === 'midi' && pair.name === S.conn.name) || BCR32_NAME.test(pair.name)) throw new Error(`${pair.name} is the BCR32's port.`);
    S.prefs.ec4Port = pair.name;
    savePrefs();
    return new Ec4Device(midiTransport(pair.in, pair.out), { log: logLine });
  }, 'Connecting to the EC4');
}

function readDemoEc4() {
  return readEc4From(async () => new Ec4Device(new MockEc4(fakeNightShiftEc4(), { fw: [0, 13], speed: S.prefs.mockSpeed === 'fast' ? 'fast' : 'real' }).transport(), { log: logLine }), 'Reading the demo EC4');
}

function importSyx(file, data) {
  try {
    setSource(I.ec4FromSyx(data, file.name));
    S.view = 'import';
    renderAll();
    say(`${file.name}: ${S.imp.src.hasTables ? 'cells and FH-2 tables' : 'cells only (no FH-2 tables in this file)'}.`, 'ok');
  } catch (e) {
    say(`${file.name}: ${e.message}`, 'error');
  }
}

function doImport() {
  const { src, chosen } = S.imp;
  if (!src || !chosen.size) return;
  const groups = [...chosen].sort((a, b) => a - b);
  let done = null;
  edit(() => (done = I.applyImport(img(), src, groups)), { label: 'import' });
  if (!done) return;
  const halves = groups.map((g) => `${g + 1} → ${I.halfName(g)}`).join(', ');
  const text = `Imported groups ${halves}${done.header ? '; FH-2 header' : src.hasTables ? '' : '; no FH-2 tables'}.`;
  S.imported = { cells: new Set(done.cells), text };
  S.view = 'pages';
  S.sel = { page: done.pages[0] ?? 0, cell: S.sel.cell };
  say(`${text} ⌘Z undoes it.`, 'ok');
  renderAll();
}

// ------------------------------------------------------------------ copy / paste of a cell

// {recs: [Uint8Array], from}: one cell or several (bulk.js), kept across tabs
function getClip() {
  try {
    const c = JSON.parse(localStorage.getItem(CLIP_KEY) || 'null');
    const hex = c?.eye === 1 ? (Array.isArray(c.recs) ? c.recs : c.rec ? [c.rec] : []) : [];
    if (hex.length && hex.every((x) => /^[0-9a-f]{30}$/.test(x))) return { recs: hex.map(fromHex), from: c.from };
  } catch {}
  return S.clip || null;
}
function copyCell() {
  const p = S.sel.page;
  const cells = selected();
  const clip = { recs: B.copyCells(img(), p, cells), from: cells.length > 1 ? `${cells.length} cells, page ${p + 1}` : `${M.cellLabel(cells[0])}, page ${p + 1}` };
  S.clip = clip;
  try {
    localStorage.setItem(CLIP_KEY, JSON.stringify({ eye: 1, recs: clip.recs.map(toHex), from: clip.from }));
  } catch {}
  say(`Copied ${clip.from}.`, 'ok');
  renderInspector();
}
function pasteCell() {
  const clip = getClip();
  if (!clip) return;
  const p = S.sel.page;
  let done = [];
  edit(() => (done = B.pasteCells(img(), p, selected(), clip.recs)), { label: 'paste' });
  say(done.length > 1 ? `Pasted ${clip.from} into ${plural(done.length, 'cell')}.` : `Pasted ${clip.from} into ${M.cellLabel(done[0] ?? S.sel.cell)}.`, 'ok');
}

// ------------------------------------------------------------------ undo / redo

function undoRedo(redo) {
  const step = redo ? S.history.redo() : S.history.undo();
  if (!step) return;
  S.store.touch(step.changes.keys());
  S.seq.tidy(); // an undone edit of a line emptied on the unit since can't be sent
  if (step.project) S.saveSeq = redo; // a project's sequencer opened: SAVE after Send, or not
  const first = step.changes.keys().next().value;
  const sq = first >= M.SIZE ? SeqStore.locate(first) : null;
  if (!sq && S.view === 'seq') S.view = 'pages'; // a controller step: show it there
  if (S.view === 'projects') S.view = 'pages';
  if (sq) { // the sequencer: show where the step was
    S.view = 'seq';
    if (sq.space === Q.SP.ARRS) Object.assign(S.sv, { tab: 'arrs', arr: sq.a });
    else if (sq.space === Q.SP.LINES) Object.assign(S.sv, { tab: 'tracks', track: sq.t, line: sq.n, lsel: null });
    else if (sq.t !== undefined) Object.assign(S.sv, { tab: 'tracks', track: sq.t });
    else S.sv.tab = 'project';
  }
  const where = sq ? {} : M.locate(first);
  if (where.page !== undefined && S.view === 'pages') {
    S.sel.page = where.page;
    if (where.cell !== undefined) S.sel.cell = where.cell;
  }
  say(`${redo ? 'Redid' : 'Undid'} ${step.label || 'edit'}.`);
  edited();
}

// ------------------------------------------------------------------ rendering

function renderAll() {
  renderToolbar();
  renderMain();
  renderInspector();
  renderStatus();
  renderMock();
}

function renderToolbar() {
  const c = S.conn;
  const busy = !!S.job;
  const info = c?.info;
  const n = dirtyAll();
  $('#connect').textContent = c ? 'Disconnect' : 'Connect';
  $('#target').disabled = !!c;
  $('#midiport').hidden = $('#target').value !== 'midi';
  $('#midiport').disabled = !!c;
  const chip = $('#devinfo');
  chip.className = 'chip ' + (info ? 'on' : c ? 'wait' : '');
  chip.textContent = info ? `${c.name} · ${info.fwMajor}.${info.fwMinor}` : c ? 'connecting…' : S.store.fileName ? 'offline · ' + S.store.fileName : 'offline';
  const send = $('#send');
  const keep = info && saveDue();
  send.disabled = !info || busy || !(n || keep);
  send.textContent = 'Send';
  send.title = info && n ? `Write ${allSummary()} to the BCR32 (pages stored; the sequencer's unsaved there until STORE${S.saveSeq ? ', or saved: a project' : ''})`
    : keep ? 'Save the project on the BCR32' : 'Write the changes to the BCR32';
  $('#reread').disabled = !info || busy;
  $('#undo').disabled = !S.history.canUndo;
  $('#redo').disabled = !S.history.canRedo;
  const sq = S.view === 'seq';
  $('#discard').disabled = busy || (sq ? !seqDirty() : !((S.store.dev ?? S.store.file) && (S.store.dev ? S.store.deviceDirtyBytes() : S.store.unsaved())));
  $('#discard').title = sq ? 'The sequencer back to what the BCR32 holds (undoable)' : 'The pages back to what the BCR32 holds (undoable)';
  const ac = $('#asconnected');
  ac.hidden = sq ? !S.seq.loaded : !S.store.connected;
  ac.disabled = busy || (sq ? S.seq.readOnly || !S.seq.differsFromConnected() : !S.store.connected || !differs(img(), S.store.connected));
  ac.title = sq ? 'The sequencer back to what the BCR32 had when you connected; lines as first read (undoable; Send puts it back)'
    : 'Back to the image the BCR32 had when you connected (undoable; Send puts it back)';
  $('#save').disabled = busy || !S.store.loaded;
  $('#import').classList.toggle('on', S.view === 'import');
  document.body.classList.toggle('connected', !!info);
  document.body.classList.toggle('seqmode', S.view === 'seq' || S.view === 'projects');
  const ctlBtn = $('#modes [data-view="pages"]');
  const seqBtn = $('#modes [data-view="seq"]');
  $('#modes [data-view="projects"]').classList.toggle('on', S.view === 'projects');
  ctlBtn.classList.toggle('on', S.view === 'pages' || S.view === 'import');
  ctlBtn.classList.toggle('dirty', !!S.store.deviceDirtyBytes());
  seqBtn.classList.toggle('on', S.view === 'seq');
  seqBtn.classList.toggle('dirty', !!seqDirty());
  const old = !!info && !Q.seqSupported(info);
  seqBtn.disabled = old;
  seqBtn.title = old ? `Rotary Club ${Q.MIN_FW.join('.')} or later` : 'The project, tracks, lines and arrangements';
}

function setView(v) {
  if (v === 'seq' && S.conn?.info && !seqOk()) return;
  S.view = v;
  renderAll();
  if (v === 'projects') refreshProjects().then(refreshUnit);
}

function renderMain() {
  const main = $('#main');
  if (S.view === 'import') return replace(main, importView());
  if (S.view === 'seq') return replace(main, ...seqView(seqCtx()));
  if (S.view === 'projects') return replace(main, projectsView());
  if (!S.store.loaded && !S.conn) return replace(main, welcome());
  if (S.reading && !S.store.dev && !S.store.loaded) return replace(main, h('div', { class: 'reading' }, `Reading ${S.conn?.name ?? 'the BCR32'}…`));
  replace(main, pageBar(), h('div', { class: 'knobs', id: 'knobs' }, range(0, M.KNOBS).map((c) => cellBox(S.sel.page, c))),
    h('div', { class: 'keys-head' }, h('span', {}, 'Keys'), S.imported ? importedNote() : null),
    h('div', { class: 'keys', id: 'keys' }, range(0, M.KEYS).map((j) => cellBox(S.sel.page, M.keyCell(j)))));
}

// Copy, paste, move and delete in the sequencer view
const seqTools = seqClip({ S, job, edit: seqEdit, render: renderAll, say, showError, progress });

function seqCtx() {
  let note = null;
  if (S.conn?.info && !seqOk()) note = { text: `Sequencer: Rotary Club ${Q.MIN_FW.join('.')} or later (this one: ${S.conn.info.fwMajor}.${S.conn.info.fwMinor}).`, actions: null };
  else if (!S.seq.loaded && !S.conn) {
    note = { text: 'Sequencer: connect a BCR32.', actions: h('span', { class: 'sq-acts' },
      h('button', { class: 'primary', onclick: () => (($('#target').value = 'mock'), connect()) }, 'Demo BCR32'),
      h('button', { onclick: () => (($('#target').value = 'midi'), renderToolbar(), connect()) }, 'Connect BCR32')) };
  }
  return { S, edit: seqEdit, render: renderAll, need, retry: retryNeed, note, say, clip: seqTools, ui: { numField, selectField, check } };
}

function HEXAGRAM() {
  const el = h('span', { class: 'hexa' });
  el.innerHTML = '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M16 2L28.12 23L3.88 9L16 30L28.12 9L3.88 23Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="16" cy="16" r="1.8" fill="currentColor"/></svg>';
  return el;
}

function welcome() {
  const go = (fn) => () => fn();
  return h('div', { class: 'welcome' },
    HEXAGRAM(),
    h('h2', {}, 'Eye of Providence'),
    h('p', { class: 'lead' }, 'Pages and sequencer for the BCR32 running Rotary Club.'),
    h('div', { class: 'welcome-actions' },
      h('button', { class: 'primary', onclick: go(() => (($('#target').value = 'mock'), connect())) }, 'Demo BCR32'),
      h('button', { onclick: go(() => (($('#target').value = 'midi'), renderToolbar(), connect())) }, S.prefs.lastPort ? `Connect ${S.prefs.lastPort}` : 'Connect BCR32'),
      h('button', { onclick: go(() => setView('projects')) }, 'Projects'),
      h('button', { onclick: go(openImport) }, 'Import Night Shift'),
      h('button', { onclick: go(() => $('#fileinput').click()) }, 'Open .bin'),
      h('button', { onclick: go(() => ((S.store.loaded = true), renderAll())) }, 'Start blank')),
    h('p', { class: 'hint' }, h('a', { href: 'handbook.html', target: '_blank', rel: 'noopener' }, 'Handbook'), ' · ',
      h('a', { href: 'handbook.pdf', target: '_blank', rel: 'noopener' }, 'to print (PDF)')),
    h('p', { class: 'hint' }, 'Chrome or Edge. Unofficial; not made by Behringer.'));
}

// ---- the page bar: tabs, name, outputs, FH-2 header

function pageBar() {
  const p = S.sel.page;
  const dev = S.devState;
  const tabs = h('div', { class: 'tabs pages' }, range(0, M.PAGES).map((q) =>
    h('button', { class: (q === p ? 'on' : '') + (pageDirty(q) ? ' dirty' : ''), onclick: () => selectPage(q), title: `Page ${q + 1} (T${q + 1})` },
      h('b', {}, q + 1), ' ', h('span', { class: 'nm' }, M.pageName(img(), q) || '····'),
      dev?.mode === 1 && dev.page === q ? h('span', { class: 'devmark', title: 'the BCR32 shows this page' }, '◂') : null)));
  const outs = M.readOutputs(img(), p);
  const outputs = h('div', { class: 'seg outs', title: 'Where this page\'s MIDI goes' },
    M.OUTPUTS.map((o) => h('button', { class: outs & o.bit ? 'on' : '', title: o.label, onclick: () => edit(() => M.toggleOutput(img(), p, o.bit), { label: `page ${p + 1} ${o.label}` }) }, o.short)));
  const hd = M.readSyncHeader(img());
  const n = M.syncCount(img());
  const sync = hd.valid ? `FH-2 sync · ${({ 2: 'DIN', 3: 'both' })[hd.dest] ?? 'USB'} · scenes on ${hd.program >= 1 && hd.program <= 16 ? 'PC ch ' + hd.program : 'no PC'} · ${plural(n, 'knob')}`
    : hd.blank ? (n ? `FH-2: no header · ${plural(n, 'entry')}` : 'FH-2: none') : `FH-2: header ${toHex(hd.bytes.slice(0, 4))}?`;
  return h('div', { class: 'pagebar' },
    tabs,
    h('div', { class: 'pagerow' },
      h('label', { class: 'pname' }, 'Name ', nameInput('pagename', M.pageName(img(), p), (v) => edit(() => M.writeName(img(), M.pageNameAddr(p), v), { key: 'pagename' + p, label: `page ${p + 1} name` }), false, '····')),
      h('span', { class: 'lbl' }, 'Out'), outputs,
      h('span', { class: 'sync' + (hd.valid ? ' on' : ''), title: hd.valid ? `header ${toHex(hd.bytes)}` : '' }, sync),
      hd.valid || n ? h('button', { class: 'small', title: 'Remove the FH-2 sync from every page (undoable)', onclick: removeAllSync }, 'Remove FH-2 (all pages)') : null,
      // a page change loads the page on the BCR32, which drops the played edits: its STATE
      // (onDeviceState) sends them again; the page already in view stays as it is
      S.conn?.info ? h('button', { class: 'small', title: 'Show this page on the BCR32', onclick: () => S.conn.dev.select(p).catch(showError) }, 'Show on BCR32') : null));
}

function selectPage(q) {
  S.sel.page = q;
  S.sel.multi = null;
  renderAll();
}

function removeAllSync() {
  edit(() => {
    img().fill(0xFF, M.A.SYNC, M.A.SYNC + 8);
    for (let p = 0; p < M.PAGES; p++) for (let k = 0; k < M.KNOBS; k++) M.removeSync(img(), p, k);
  }, { label: 'remove FH-2 sync' });
  say('FH-2 sync removed. ⌘Z brings it back.');
}

function importedNote() {
  return h('span', { class: 'impnote' }, S.imported.text, ' ', h('button', { class: 'small', onclick: () => ((S.imported = null), renderAll()) }, 'Hide marks'));
}

// ---- the knob and key boxes

function cellBox(p, c) {
  const cell = M.readCell(img(), p, c);
  const key = M.isKey(c);
  const e = cell.enc;
  const pu = cell.push;
  const hd = M.readSyncHeader(img());
  const sync = key ? null : M.readSync(img(), p, c);
  const problem = sync ? M.syncProblem(sync, e, hd) : null;
  const flash = S.flash && S.flash.page === p && S.flash.cell === c ? ' flash' : '';
  const off = key ? pu.off : e.off && pu.off;
  const cls = `cell ${key ? 'key' : 'knob'} ${!key && !e.off ? 'tc' + e.type : key && !pu.off ? 'tp' : 'toff'}` + (c === S.sel.cell ? ' sel' : '') + (S.sel.multi?.has(c) ? ' msel' : '') + flash
    + (cellDirty(p, c) ? ' dirty' : '') + (S.imported?.cells.has(`${p}:${c}`) ? ' imp' : '') + (off ? ' off' : '');
  const badges = [
    !key && e.link && !e.off ? h('span', { class: 'link', title: 'linked to the next knob' }, '⟶') : null,
    sync ? h('span', { class: 'fh2' + (problem ? ' bad' : ''), title: problem ? `FH-2 entry not used: ${problem}` : `FH-2 sync: ${M.syncSummary(sync)}` }, 'FH2') : null,
  ];
  const idx = key ? c - M.KNOBS + 1 : c + 1;
  const body = key
    ? keySummary(pu).map((t, k) => h('div', { class: k ? 'psum' : 'sum' }, t))
    : [h('div', { class: 'sum' }, M.encoderSummary(e)), !pu.off ? h('div', { class: 'psum' }, h('span', { class: 'pico' }, '●'), ' ', M.pushSummary(pu)) : null];
  const full = key ? M.pushSummary(pu) : M.encoderSummary(e) + (pu.off ? '' : ` · push: ${M.pushSummary(pu)}`);
  return h('div', { class: cls, dataset: { c: String(c) }, onmousedown: (ev) => ev.button === 0 && clickCell(ev, c), title: `${M.cellLabel(c)}: ${full}` },
    h('div', { class: 'line1' }, h('span', { class: 'idx' }, idx), h('span', { class: 'nm' }, cell.name || (off ? '' : '····')), h('span', { class: 'badges' }, badges)),
    body);
}

// A key's push in two short lines: what it sends, then the channel and mode.
function keySummary(pu) {
  if (pu.off) return ['off'];
  const ch = `ch${pu.channel + 1}${pu.mode && pu.type <= M.PT.AFTT ? ' toggle' : ''}`;
  switch (pu.type) {
    case M.PT.NOTE:
      return [`Note ${M.noteName(pu.number)}`, ch];
    case M.PT.CC:
      return [`CC ${pu.number}`, ch];
    case M.PT.PRGC:
      return [`Prog change ${pu.number}`, ch];
    case M.PT.PBND:
    case M.PT.AFTT:
      return [M.PUSH_TYPES[pu.type].short, ch];
    default:
      return [M.pushSummary(pu)];
  }
}

function selectCell(c) {
  if (S.sel.cell === c && !S.sel.multi) return;
  S.sel.cell = c;
  S.sel.multi = null;
  showSelection();
}

// ---- several cells (bulk editing): Shift-click a range, ⌘/Ctrl-click one more or less

const selected = () => (S.sel.multi && S.sel.multi.size > 1 ? [...S.sel.multi].sort((a, b) => a - b) : [S.sel.cell]);

// The boxes' marks and the inspector, without rebuilding the grid.
function showSelection() {
  for (const el of document.querySelectorAll('#main .cell')) {
    const c = Number(el.dataset.c);
    el.classList.toggle('sel', c === S.sel.cell);
    el.classList.toggle('msel', !!S.sel.multi?.has(c));
  }
  renderInspector();
}

function clickCell(ev, c) {
  if (!ev.shiftKey && !ev.metaKey && !ev.ctrlKey) return selectCell(c);
  ev.preventDefault(); // no text selection
  let set;
  if (ev.shiftKey) set = new Set(B.cellRange(S.sel.cell, c)); // the clicked cell stays the anchor's partner
  else {
    set = new Set(selected());
    if (set.has(c) && set.size > 1) set.delete(c);
    else set.add(c);
  }
  S.sel.multi = set.size > 1 ? set : null;
  if (!ev.shiftKey) S.sel.cell = set.has(c) ? c : [...set][0];
  showSelection();
}

function selectAll() {
  const keys = M.isKey(S.sel.cell);
  S.sel.multi = new Set(keys ? range(M.KNOBS, M.CELLS) : range(0, M.KNOBS));
  showSelection();
}

// ---- inspector (Lilypad's cell editor)

function nameInput(key, value, onInput, disabled, placeholder) {
  return h('input', {
    type: 'text', class: 'name', maxlength: 4, spellcheck: false, value: value.replace(/ +$/, ''), placeholder, disabled, dataset: { key },
    title: 'Up to 4 characters',
    onfocus: (ev) => {
      const el = ev.target;
      if (el.dataset.restoring) return;
      el.select();
      el.dataset.justFocused = '1';
    },
    onmouseup: (ev) => {
      if (ev.target.dataset.justFocused) ev.preventDefault();
      delete ev.target.dataset.justFocused;
    },
    onkeydown: (ev) => delete ev.target.dataset.justFocused,
    onblur: (ev) => delete ev.target.dataset.justFocused,
    oninput: (ev) => {
      const el = ev.target;
      const clean = [...el.value].filter((ch) => M.NAME_CHARS.test(ch)).join('').slice(0, 4);
      if (clean !== el.value) el.value = clean;
      onInput(clean);
    },
  });
}

// A number box: commits on change, clamped to min-max (an emptied box keeps its value). scale:
// it shows value / scale, with as many decimals (a tempo of BPM x 100: 100).
function numField(key, value, min, max, onCommit, disabled, scale = 1) {
  const dec = Math.round(Math.log10(scale));
  return h('input', {
    type: 'number', class: 'num', min: min / scale, max: max / scale, step: 1 / scale, value: (value / scale).toFixed(dec), disabled, dataset: { key },
    onchange: (ev) => {
      let v = Math.round(Number(ev.target.value) * scale);
      if (ev.target.value.trim() === '' || !Number.isFinite(v)) v = value;
      onCommit(Math.max(min, Math.min(max, v)));
    },
  });
}

function selectField(key, options, value, onCommit, disabled) {
  return h('select', { dataset: { key }, disabled, onchange: (ev) => ev.target.value !== '' && onCommit(Number(ev.target.value)) },
    options.map((o) => h('option', { value: String(o.value), selected: o.value === value, disabled: !!o.disabled }, o.label)));
}

function row(label, control, { enabled = true, hint, note } = {}) {
  return h('div', { class: 'row' + (enabled ? '' : ' disabled') },
    h('label', {}, label),
    h('div', { class: 'ctl' }, control, hint ? h('span', { class: 'hint' }, hint) : null),
    note ? h('div', { class: 'note' }, note) : null);
}

const channelOptions = (prefix = '', n = 16) => range(0, n).map((c) => ({ value: c, label: `${prefix}${c + 1}` }));

function noteControl(key, value, onCommit, disabled) {
  return h('span', { class: 'pair' },
    numField(key, value, 0, 127, onCommit, disabled),
    selectField(key + '-n', range(0, 128).map((n) => ({ value: n, label: M.noteName(n) })), value, onCommit, disabled));
}

function check(key, checked, enabled, label, onSet) {
  return h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!checked && enabled, disabled: !enabled, dataset: { key }, onchange: (ev) => onSet(ev.target.checked ? 1 : 0) }), label);
}

function renderInspector() {
  const el = $('#inspector');
  if (S.view !== 'pages' || (!S.store.loaded && !S.conn) || (S.reading && !S.store.dev && !S.store.loaded)) return replace(el, h('div', { class: 'insp-empty' }, S.view === 'import' ? 'Pick the groups, then Import.' : ''));
  if (selected().length > 1) return replace(el, bulkInspector(S.sel.page, selected()));
  const { page: p, cell: c } = S.sel;
  const cell = M.readCell(img(), p, c);
  const key = M.isKey(c);
  const clip = getClip();
  const title = h('div', { class: 'insp-title' },
    h('span', { class: 'big' }, M.cellLabel(c)),
    h('span', { class: 'where' }, `Page ${p + 1}`),
    h('span', { class: 'acts' },
      h('button', { class: 'small', onclick: copyCell, title: 'Copy this cell (⌘C)' }, 'Copy'),
      h('button', { class: 'small', onclick: pasteCell, disabled: !clip, title: clip ? `Paste ${clip.from} (⌘V)` : 'Nothing copied' }, 'Paste'),
      h('button', { class: 'small', onclick: () => edit(() => (M.clearCell(img(), p, c), c < M.KNOBS && M.removeSync(img(), p, c)), { label: `clear ${M.cellLabel(c)}` }), disabled: cell.blank, title: 'Nothing on it, no FH-2 entry' }, 'Clear')));
  const nameRow = row('Name', nameInput('cellname', cell.name, (v) => edit(() => M.setName(img(), p, c, v), { key: `name${p}/${c}`, label: `name of ${M.cellLabel(c)}` }), false, '····'));
  const parts = [title, h('div', { class: 'fields' }, nameRow)];
  if (!key) parts.push(h('h3', {}, 'Turn'), h('div', { class: 'fields' }, encoderFields(p, c, cell.enc)));
  parts.push(h('h3', {}, key ? 'Key' : 'Push'), h('div', { class: 'fields' }, pushFields(p, c, cell.push)));
  if (!key) parts.push(syncPanel(p, c, cell.enc));
  parts.push(bytesInfo(p, c));
  replace(el, parts);
}

function encoderFields(p, c, e) {
  const r = M.encoderRules(e, c);
  const set = (field) => (v) => edit(() => M.setEncoder(img(), p, c, field, v), { label: `knob ${c + 1} ${field}` });
  const out = [];
  const types = [...M.ENC_TYPES.map((t, v) => ({ value: v, label: t.label })), { value: M.T.OFF, label: 'Off' }];
  out.push(row('Type', selectField('type', types, e.type, set('type'))));
  if (e.off) return out;
  out.push(row('Channel', selectField('channel', channelOptions(), e.channel, set('channel'))));
  if (r.numberHigh.enabled) {
    out.push(row('NRPN MSB', numField('numberHigh', Math.min(e.numberHigh, 127), 0, 127, set('numberHigh')), { hint: '0–127' }));
    out.push(row('NRPN LSB', numField('number', e.number, 0, 127, set('number')), { hint: `NRPN ${Math.min(e.numberHigh, 127) * 128 + e.number}` }));
  } else if (r.number.kind === 'note') {
    out.push(row('Note', noteControl('number', e.number, set('number'))));
  } else {
    out.push(row(r.number.enabled ? r.number.label : 'Number', numField('number', Math.min(e.number, r.number.max), 0, r.number.max, set('number'), !r.number.enabled),
      { enabled: r.number.enabled, hint: r.number.enabled ? `0–${r.number.max}` : '' }));
  }
  const lu = r.lower;
  const luHint = !lu.enabled ? '' : lu.hires ? '0–4094, 16383' : '0–127';
  out.push(row('Lower', numField('lower', e.lower, 0, lu.max, set('lower'), !lu.enabled), { enabled: lu.enabled, hint: luHint }));
  out.push(row('Upper', numField('upper', e.upper, 0, lu.max, set('upper'), !lu.enabled), { enabled: lu.enabled, hint: luHint }));
  out.push(row('Display', selectField('scale', M.SCALES.map((t, v) => ({ value: v, label: t.label })), e.scale, set('scale')),
    { note: e.type === M.T.PBND || e.type === M.T.NRPN ? '14-bit with off, 1000, ±500, 9999.' : null }));
  out.push(row('Mode', selectField('mode', M.MODES.map((t, v) => ({ value: v, label: t.label })), e.mode, set('mode'), !r.mode.enabled), { enabled: r.mode.enabled }));
  out.push(row('Link', check('link', e.link, r.link.enabled, r.link.enabled ? `with knob ${c + 2}` : 'last knob', set('link')), { enabled: r.link.enabled }));
  const warn = [];
  if (e.rawMode !== e.mode) warn.push(`mode ${e.rawMode} plays as ${M.MODES[e.mode].short}`);
  if (e.rawScale !== e.scale) warn.push(`display ${e.rawScale} shows as ${M.SCALES[e.scale].short}`);
  if (warn.length) out.push(h('div', { class: 'warn' }, warn.join('; ') + '.'));
  return out;
}

function pushFields(p, c, pu) {
  const r = M.pushRules(pu, c);
  const key = M.isKey(c);
  const set = (field) => (v) => edit(() => M.setPush(img(), p, c, field, v), { label: `${M.cellLabel(c)} push ${field}` });
  const out = [];
  // A key has no encoder: Set and the encoder's push types are greyed out for it, and one that
  // is stored all the same shows what the BCR32 makes of it (off).
  const types = M.PUSH_TYPES.map((t, v) => ({ value: v, label: t.label, disabled: key && !M.pushTypeOnKey(v) && v !== pu.type }));
  out.push(row('Type', selectField('ptype', types, pu.type, set('type'))));
  if (pu.onKeyOff) out.push(h('div', { class: 'warn' }, `${M.PUSH_TYPES[pu.type].short} needs an encoder: on a key the BCR32 plays it as off.`));
  if (pu.off) return out;
  const pageOpts = r.channel.kind === 'page';
  out.push(row(r.channel.label, selectField('pchannel', pageOpts ? channelOptions('Page ', 4) : channelOptions(), pageOpts ? pu.channel & 3 : pu.channel, set('channel'), !r.channel.enabled), { enabled: r.channel.enabled }));
  if (r.number.kind === 'note' && r.number.enabled) out.push(row('Note', noteControl('pnumber', pu.number, set('number'))));
  else out.push(row(r.number.label, numField('pnumber', pu.number, 0, 127, set('number'), !r.number.enabled), { enabled: r.number.enabled, hint: r.number.enabled ? '0–127' : '' }));
  out.push(row('Mode', selectField('pmode', M.PUSH_MODES.map((t, v) => ({ value: v, label: t.label })), pu.mode, set('mode'), !r.mode.enabled), { enabled: r.mode.enabled }));
  out.push(row('Display', check('pdisplay', pu.display, r.display.enabled, key ? 'LED shows the state' : 'ring shows the state', set('display')), { enabled: r.display.enabled }));
  out.push(row(r.lower.label ?? 'Lower', numField('plower', pu.lower, 0, 127, set('lower'), !r.lower.enabled), { enabled: r.lower.enabled, hint: r.lower.enabled ? (r.lower.hint ?? '0–127') : '' }));
  out.push(row(r.upper.label ?? 'Upper', numField('pupper', pu.upper, 0, 127, set('upper'), !r.upper.enabled), { enabled: r.upper.enabled, hint: r.upper.enabled ? (r.upper.hint ?? '0–127') : '' }));
  out.push(row('Link', check('plink', pu.link, r.link.enabled, r.link.enabled ? `with ${key ? 'key' : 'push'} ${(key ? c - M.KNOBS : c) + 2}` : key ? 'last key' : 'last knob', set('link')), { enabled: r.link.enabled }));
  return out;
}

// Several cells: what applies to all of them at once (bulk.js). Each field shows the first
// selected cell's value it applies to; a change sets every cell it applies to.
function bulkInspector(p, cells) {
  const clip = getClip();
  const knobs = cells.filter((c) => !M.isKey(c));
  const first = (kind, field) => cells.find((c) => B.fieldApplies(img(), p, c, kind, field));
  const set = (kind, field) => (v) => {
    let n = 0;
    edit(() => (n = B.applyField(img(), p, cells, kind, field, v)), { label: `${field} of ${plural(cells.length, 'cell')}` });
    say(n ? `Set on ${plural(n, 'cell')}.` : 'No selected cell uses that.', n ? 'ok' : 'error');
  };
  const doFill = (kind, field) => {
    let n = 0;
    edit(() => (n = B.fill(img(), p, cells, kind, field)), { label: `fill ${field}s` });
    say(n ? `Filled ${field}s ascending on ${plural(n, 'cell')}. ⌘Z undoes it.` : 'No selected cell uses that.', n ? 'ok' : 'error');
  };
  const field = (kind, f, label, control) => {
    const c = first(kind, f);
    return c === undefined ? null : row(label, control(B.readField(img(), p, c, kind, f), set(kind, f)));
  };
  const title = h('div', { class: 'insp-title' },
    h('span', { class: 'big' }, `${cells.length} cells`),
    h('span', { class: 'where' }, `Page ${p + 1}`),
    h('span', { class: 'acts' },
      h('button', { class: 'small', onclick: copyCell, title: 'Copy them (⌘C)' }, 'Copy'),
      h('button', { class: 'small', onclick: pasteCell, disabled: !clip, title: clip ? `Paste ${clip.from} (⌘V)` : 'Nothing copied' }, 'Paste'),
      h('button', { class: 'small', onclick: () => edit(() => cells.forEach((c) => (M.clearCell(img(), p, c), c < M.KNOBS && M.removeSync(img(), p, c))), { label: `clear ${plural(cells.length, 'cell')}` }) }, 'Clear'),
      h('button', { class: 'small', onclick: () => selectCell(S.sel.cell), title: 'Esc' }, 'One')));
  const types = [...M.ENC_TYPES.map((t, v) => ({ value: v, label: t.label })), { value: M.T.OFF, label: 'Off' }];
  const ptypes = M.PUSH_TYPES.map((t, v) => ({ value: v, label: t.label }));
  const parts = [title, h('p', { class: 'hint' }, `${cells.map((c) => (M.isKey(c) ? 'K' : '') + ((M.isKey(c) ? c - M.KNOBS : c) + 1)).join(' ')} · a change sets each cell it applies to`)];
  if (knobs.length) {
    parts.push(h('h3', {}, 'Turn'), h('div', { class: 'bulk-acts' },
      h('button', { class: 'small', onclick: () => doFill('enc', 'channel'), title: 'Channels ascending from the first' }, 'Fill channels'),
      h('button', { class: 'small', onclick: () => doFill('enc', 'number'), title: 'Numbers ascending from the first' }, 'Fill numbers')),
    h('div', { class: 'fields' },
      field('enc', 'type', 'Type', (v, on) => selectField('btype', types, v, on)),
      field('enc', 'channel', 'Channel', (v, on) => selectField('bchannel', channelOptions(), v, on)),
      field('enc', 'lower', 'Lower', (v, on) => numField('blower', v, 0, M.HIRES_MAX, on)),
      field('enc', 'upper', 'Upper', (v, on) => numField('bupper', v, 0, M.HIRES_MAX, on)),
      field('enc', 'scale', 'Display', (v, on) => selectField('bscale', M.SCALES.map((t, k) => ({ value: k, label: t.label })), v, on)),
      field('enc', 'mode', 'Mode', (v, on) => selectField('bmode', M.MODES.map((t, k) => ({ value: k, label: t.label })), v, on))));
  }
  parts.push(h('h3', {}, knobs.length === cells.length ? 'Push' : knobs.length ? 'Push and keys' : 'Keys'), h('div', { class: 'bulk-acts' },
    h('button', { class: 'small', onclick: () => doFill('push', 'channel') }, 'Fill channels'),
    h('button', { class: 'small', onclick: () => doFill('push', 'number') }, 'Fill numbers')),
  h('div', { class: 'fields' },
    field('push', 'type', 'Type', (v, on) => selectField('bptype', ptypes, v, on)),
    field('push', 'channel', 'Channel', (v, on) => selectField('bpchannel', channelOptions(), v, on)),
    field('push', 'mode', 'Mode', (v, on) => selectField('bpmode', M.PUSH_MODES.map((t, k) => ({ value: k, label: t.label })), v, on)),
    field('push', 'lower', 'Lower', (v, on) => numField('bplower', v, 0, 127, on)),
    field('push', 'upper', 'Upper', (v, on) => numField('bpupper', v, 0, 127, on)),
    field('push', 'display', 'Display', (v, on) => check('bpdisplay', v, true, 'shows the state', on))));
  return parts;
}

function syncPanel(p, c, e) {
  const s = M.readSync(img(), p, c);
  const hd = M.readSyncHeader(img());
  const head = h('h3', {}, 'FH-2 sync');
  if (!s) return h('div', { class: 'syncbox' }, head, h('p', { class: 'hint' }, 'No entry. Night Shift makes them.'));
  const problem = M.syncProblem(s, e, hd);
  const tc = s.c === 0xFF || s.c === 0 ? 'none' : M.TABLE_C[s.c] ? `${M.TABLE_C[s.c]} (0x${s.c.toString(16).padStart(2, '0')})` : `0x${s.c.toString(16).padStart(2, '0')} (unknown)`;
  return h('div', { class: 'syncbox' }, head,
    h('div', { class: 'fields' },
      row('Table A', h('span', { class: 'mono' }, `${M.SYNC_TYPES[s.type]?.short ?? 'type ' + s.type} @ 0x${s.offset.toString(16).toUpperCase().padStart(3, '0')}`), { hint: M.SYNC_TYPES[s.type]?.label }),
      s.type === 2 ? row('Table B', h('span', { class: 'mono' }, `${s.n} bands from ${s.from}${s.held ? ', held at 1' : ''}`)) : null,
      s.type === 3 ? row('Table B', h('span', { class: 'mono' }, `${s.base} BPM at CC 0`)) : null,
      row('Table C', h('span', {}, tc))),
    problem ? h('div', { class: 'warn' }, `Not used: ${problem}.`) : null,
    h('button', { class: 'small danger-outline', onclick: () => edit(() => M.removeSync(img(), p, c), { label: `remove FH-2 entry of knob ${c + 1}` }) }, 'Remove entry'));
}

function bytesInfo(p, c) {
  const a = M.cellAddr(p, c);
  const rec = M.readRecord(img(), p, c);
  const base = S.store.dev ?? S.store.file;
  return h('details', { class: 'addr' },
    h('summary', {}, `Bytes 0x${a.toString(16).toUpperCase().padStart(4, '0')}`, cellDirty(p, c) ? h('span', { class: 'dot' }) : null),
    h('div', { class: 'mono rec' }, Array.from(rec, (b, k) => h('span', { class: base && base[a + k] !== b ? 'chg' : '' }, b.toString(16).padStart(2, '0') + ' '))),
    base && cellDirty(p, c) ? h('div', { class: 'mono rec was' }, 'was ', toHex(M.readRecord(base, p, c)).replace(/(..)/g, '$1 ')) : null);
}

// ---- the import view

function importView() {
  const { src, scan, chosen, ports, busy } = S.imp;
  const pick = ports.includes(S.prefs.ec4Port) ? S.prefs.ec4Port : ports.find((n) => EC4_NAME.test(n)) ?? '';
  const portSel = h('select', { id: 'ec4port', title: 'The EC4\'s MIDI port', onchange: (e) => ((S.prefs.ec4Port = e.target.value), savePrefs()) },
    [h('option', { value: '' }, 'EC4 port'), ...ports.map((n) => h('option', { value: n, selected: n === pick }, n))]);
  const out = [
    h('h2', {}, 'Import Night Shift\'s pages'),
    h('p', { class: 'hint' }, 'EC4 setup 15, groups 1–8 → pages 1–4, two groups a page (left, right).'),
    h('div', { class: 'imp-src' },
      portSel,
      h('button', { onclick: readEc4Port, disabled: busy || !!S.job, title: 'Read setup 15 and the FH-2 tables from an EC4 running controlfrog' }, 'Read EC4'),
      h('button', { onclick: readDemoEc4, disabled: busy || !!S.job }, 'Demo EC4'),
      h('button', { onclick: () => $('#syxinput').click(), title: 'A Lilypad full dump (with the FH-2 tables) or all-setups file' }, 'Open .syx'),
      h('button', { onclick: () => ((S.view = 'pages'), renderAll()) }, 'Close')),
  ];
  if (!src) return h('div', { class: 'import' }, out);
  const fmt = scan.headerOk ? `FH-2 header: format ${scan.format}, dump ${scan.header[5]}, PC ${scan.header[7] >= 1 && scan.header[7] <= 16 ? 'ch ' + scan.header[7] : 'off'}` : src.hasTables ? 'no FH-2 header' : 'no FH-2 tables';
  out.push(h('p', { class: 'imp-what' }, h('b', {}, src.source), ` · setup 15 “${scan.setupName || '    '}” · ${fmt}`));
  const rows = scan.groups.map((g) => h('label', { class: 'imp-row' + (g.empty ? ' empty' : '') + (chosen.has(g.g) ? ' on' : '') },
    h('input', { type: 'checkbox', checked: chosen.has(g.g), onchange: (e) => (e.target.checked ? chosen.add(g.g) : chosen.delete(g.g), renderMain()) }),
    h('span', { class: 'g' }, `Group ${g.g + 1}`),
    h('span', { class: 'nm' }, g.name || '····'),
    h('span', { class: 'to' }, `→ ${I.halfName(g.g)}`),
    h('span', { class: 'what' }, g.empty ? 'empty' : `${plural(g.knobs, 'knob')} · ${g.synced} FH-2 · ${g.pushes} push${g.pushes === 1 ? '' : 'es'}`)));
  out.push(h('div', { class: 'imp-list' }, rows));
  const warns = [];
  if (scan.beyond.length) warns.push(`Groups ${scan.beyond.map((b) => b.g + 1).join(', ')} hold pages too; they don't fit.`);
  if (scan.headerOk && scan.format !== 1 && scan.format !== 2) warns.push(`The EC4's table is format ${scan.format}; the BCR32 reads formats 1 and 2.`);
  if (src.hasTables && !src.hasTableC) warns.push('controlfrog before 0.13: no table C.');
  if (scan.setupName && scan.setupName.trim() !== 'FH-2') warns.push(`Setup 15 is “${scan.setupName}”, not Night Shift's “FH-2”.`);
  if (warns.length) out.push(h('div', { class: 'warn' }, warns.join(' ')));
  const pages = [...new Set([...chosen].map(I.bcrPage))].sort();
  out.push(h('div', { class: 'imp-actions' },
    h('button', { class: 'primary', disabled: !chosen.size, onclick: doImport }, chosen.size ? `Import ${plural(chosen.size, 'group')}` : 'Import'),
    h('span', { class: 'hint' }, chosen.size ? `Replaces those halves of page${pages.length > 1 ? 's' : ''} ${pages.map((q) => q + 1).join(', ')}${src.hasTables ? ' and the FH-2 header' : ''}. Undoable.` : '')));
  return h('div', { class: 'import' }, out);
}

// ---- status bar and log

function renderStatus() {
  const j = S.job;
  const msg = S.message;
  const n = dirtyAll();
  let prog = null;
  if (j) {
    prog = h('div', { class: 'job' },
      h('span', {}, j.label + (j.total ? ` · ${j.done}/${j.total}` : '')),
      h('progress', { max: 1, value: j.total ? j.done / j.total : 0 }),
      h('button', { class: 'small', onclick: () => ((j.cancelled = true), S.imp.dev ? S.imp.dev.abort() : S.conn?.dev.abort()) }, 'Cancel'));
  }
  const pend = (S.store.dev || S.seq.loaded) && S.conn ? (n ? `${allSummary()} to send` : 'BCR32 up to date') : S.store.unsaved() || seqDirty() ? 'unsaved' : '';
  const ds = S.devState;
  replace($('#status'),
    h('div', { class: 'msg ' + (msg?.kind || '') }, msg?.text || ''),
    prog,
    h('div', { class: 'right' },
      h('span', { class: 'pend' + (n && S.conn ? ' has' : '') }, pend),
      ds ? h('span', { class: 'devstate', title: 'what the BCR32 shows' }, ds.mode === 1 ? `BCR32: page ${ds.page + 1}` : 'BCR32: sequencer') : null,
      toggle('follow', 'Follow', 'Touching a knob or key, or a page change on the BCR32, selects it here'),
      toggle('liveEdit', 'Play edits', 'The BCR32 plays your edits of the page it shows before Send (EDIT, RAM only); off, it plays its stored cells again', () => (S.prefs.liveEdit ? syncEdits() : dropLiveEdits())),
      toggle('showLog', 'Log', 'Show the protocol log', () => renderLog()),
      $('#target').value === 'mock' ? toggle('showMock', 'Demo panel', 'Show the demo BCR32', () => renderMock()) : null));
}

function toggle(pref, label, title, after) {
  return h('label', { class: 'tog', title },
    h('input', { type: 'checkbox', checked: !!S.prefs[pref], onchange: (e) => {
      S.prefs[pref] = e.target.checked;
      savePrefs();
      after?.();
      renderStatus();
    } }), label);
}

function renderLog() {
  const el = $('#log');
  el.hidden = !S.prefs.showLog;
  if (el.hidden) return;
  const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
  el.textContent = S.log.join('\n');
  if (atBottom) el.scrollTop = el.scrollHeight;
}

// ---- the demo BCR32 panel

let mockShown = null; // {cell, t}: the last control touched on the demo unit

function mockTouch(kind, index) {
  const m = S.mock;
  m.touch(kind, index);
  mockShown = { cell: kind === 2 ? M.keyCell(index) : index, kind, t: performance.now() };
  renderMock();
}

function mockKnob(i) {
  let drag = null;
  const el = h('div', { class: 'mknob', title: `Knob ${i + 1}: wheel or drag turns, click pushes` }, h('div', { class: 'cap' }));
  el.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    mockTouch(0, i);
  }, { passive: false });
  el.addEventListener('pointerdown', (ev) => {
    drag = { y: ev.clientY, moved: false };
    el.setPointerCapture(ev.pointerId);
  });
  el.addEventListener('pointermove', (ev) => {
    if (drag && Math.abs(drag.y - ev.clientY) >= 4) {
      drag.moved = true;
      drag.y = ev.clientY;
      mockTouch(0, i);
    }
  });
  el.addEventListener('pointerup', () => {
    if (drag && !drag.moved) mockTouch(1, i);
    drag = null;
  });
  return el;
}

function renderMock() {
  const panel = $('#mockpanel');
  const show = $('#target').value === 'mock' && S.prefs.showMock && S.mock && (S.conn?.kind === 'mock' || S.store.loaded);
  panel.hidden = !show;
  if (!show) return;
  const m = S.mock;
  const name = (c) => M.readName(m.record(c), 8);
  const shown = mockShown && m.record(mockShown.cell);
  const line2 = shown ? `${M.cellLabel(mockShown.cell).toUpperCase()} ${name(mockShown.cell)} ${mockShown.kind === 0 ? M.encoderSummary(M.decodeEncoder(shown)) : M.pushSummary(M.decodePush(shown))}` : 'turn or push a knob';
  const pn = M.pageName(m.live, m.page) || '····';
  const knobs = h('div', { class: 'mknobs' }, range(0, M.KNOBS).map((i) => h('div', { class: 'mk' + (m.edits.has(i) ? ' edited' : '') }, mockKnob(i), h('span', {}, name(i)))));
  const keys = h('div', { class: 'mkeys' }, range(0, M.KEYS).map((j) => h('button', { class: 'mkey' + (m.edits.has(M.keyCell(j)) ? ' edited' : ''), title: `Key ${j + 1}`, onclick: () => mockTouch(2, j) }, name(M.keyCell(j)).trim() || j + 1)));
  const fault = (label, on, set) => h('label', { class: 'tog' }, h('input', { type: 'checkbox', checked: on, onchange: (e) => (set(e.target.checked), renderMock()) }), label);
  replace(panel,
    h('div', { class: 'mock-head' }, h('b', {}, 'Demo BCR32'),
      h('span', { class: 'hint' }, ` Rotary Club ${m.fw.join('.')} · ${m.port ? 'connected' : 'not connected'} · touch events ${m.touchOn ? 'on' : 'off'} · FH-2 sync ${m.syncOff ? 'off until USB goes down' : 'on'}`)),
    h('div', { class: 'mock-body' },
      h('div', { class: 'mock-unit' },
        h('div', { class: 'oled' }, h('div', { class: 'otop' }, m.mode === 1 ? `CTRL  P${m.page + 1} ${pn}` : `SEQUENCER${mockSeqLine(m)}`), h('div', {}, line2)),
        h('div', { class: 'mock-keys' },
          h('button', { class: 'small' + (m.mode === 1 ? ' on' : ''), title: 'Sequencer / controller', onclick: () => m.setMode(m.mode ? 0 : 1) }, 'ZAQ/CTRL'),
          range(0, 4).map((q) => h('button', { class: 'small' + (q === m.page ? ' on' : ''), onclick: () => m.setPage(q) }, `T${q + 1}`)))),
      h('div', { class: 'mock-surface' }, keys, knobs),
      h('div', { class: 'mock-opts' },
        h('label', { class: 'tog' }, h('input', { type: 'checkbox', checked: m.speed !== 'fast', onchange: (e) => {
          m.speed = S.prefs.mockSpeed = e.target.checked ? 'usb' : 'fast';
          savePrefs();
        } }), 'USB timing'),
        h('div', { class: 'faults' }, h('span', { class: 'hint' }, 'Faults: '),
          fault('writes fail', m.faults.writeStatus !== 0, (v) => (m.faults.writeStatus = v ? 1 : 0)),
          fault('store fails', m.faults.reloadStatus !== 0, (v) => (m.faults.reloadStatus = v ? ERR_STORE : 0)),
          fault('drop next reply', m.faults.dropReplies > 0, (v) => (m.faults.dropReplies = v ? 1 : 0)),
          fault('corrupt next READ', m.faults.badChecksum, (v) => (m.faults.badChecksum = v))),
        h('div', { class: 'hint' }, `${m.stats.reads} reads · ${m.stats.writes} writes · ${m.stats.reloads} reloads · ${m.stats.edits} edits`),
        h('div', { class: 'mock-btns' },
          h('button', { class: 'small', onclick: () => m.powerCycle(), title: 'Back to the stored image; FH-2 sync on again' }, 'Power cycle'),
          h('button', { class: 'small', onclick: () => (setMock(demoImage(), demoSequencer(MOCK_FW)), say('Demo BCR32 reset.')) }, 'Reset demo'),
          h('button', { class: 'small', onclick: () => (setMock(M.blankImage(), new SeqUnit()), say('Demo BCR32 blank.')) }, 'Blank')),
        m.seq ? h('div', { class: 'mock-btns' }, h('span', { class: 'hint' }, 'Sequencer: '),
          h('button', { class: 'small', title: 'Recall the next arrangement, as on INST', onclick: () => mockRecall(m) }, 'Next arr'),
          h('button', { class: 'small', title: 'Track 1 goes on to its next line, as at a seam', onclick: () => m.seq.nextLine(0) }, 'T1 next line')) : null)));
}

function mockSeqLine(m) {
  if (!m.seq) return '';
  const p = Q.readProject(m.seq.proj);
  return `  ${Q.arrName(p.arrLast)}  ${(p.tempoNow / 100).toFixed(1)}`;
}
function mockRecall(m) {
  const now = m.seq.proj[Q.P.ARR_LAST];
  for (let k = 1; k <= Q.ARRS; k++) if (m.seq.recall(((now === Q.NONE ? -1 : now) + k) % Q.ARRS)) return;
}

// ------------------------------------------------------------------ keyboard

function moveSel(d) {
  const c = S.sel.cell;
  let n;
  if (d === 'left' || d === 'right') {
    const step = d === 'left' ? -1 : 1;
    n = M.isKey(c) ? M.KNOBS + ((c - M.KNOBS + step + M.KEYS) % M.KEYS) : (c + step + M.KNOBS) % M.KNOBS;
  } else if (d === 'up') n = M.isKey(c) ? 24 + Math.min(7, (c - M.KNOBS) >> 1) : c >= 8 ? c - 8 : c;
  else n = M.isKey(c) ? c : c < 24 ? c + 8 : M.KNOBS + (c - 24) * 2;
  selectCell(n);
}

function onKey(ev) {
  const mod = ev.metaKey || ev.ctrlKey;
  const key = ev.key.toLowerCase();
  if (mod && !ev.altKey && (key === 'z' || key === 'y')) {
    ev.preventDefault();
    return undoRedo(key === 'y' || ev.shiftKey);
  }
  if (S.view === 'seq' && !mod && !ev.defaultPrevented && !ev.target.closest?.('input, select, textarea')) {
    // the sequencer: Escape drops a question, Delete empties the lines picked (seqview.js seqKey)
    const kind = ev.key === 'Escape' ? 'escape' : (ev.key === 'Delete' || ev.key === 'Backspace') && !ev.target.closest?.('.sq-grid-wrap') ? 'delete' : null;
    if (kind && seqKey(kind)) ev.preventDefault();
    return;
  }
  if (ev.target.closest?.('input, select, textarea') || S.view !== 'pages' || (!S.store.loaded && !S.conn)) return;
  const moves = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
  if (mod && !ev.altKey && key === 'a') {
    ev.preventDefault();
    selectAll(); // the page's knobs, or its keys
  } else if (ev.key === 'Escape' && S.sel.multi) {
    ev.preventDefault();
    selectCell(S.sel.cell);
  } else if (ev.key in moves) {
    ev.preventDefault();
    moveSel(moves[ev.key]);
  } else if (ev.key === 'PageDown' || ev.key === 'PageUp' || (ev.key >= '1' && ev.key <= '4' && !mod)) {
    ev.preventDefault();
    selectPage(ev.key.length === 1 ? Number(ev.key) - 1 : (S.sel.page + (ev.key === 'PageDown' ? 1 : 3)) % 4);
  }
}

// ------------------------------------------------------------------ wiring

function init() {
  $('#connect').onclick = () => connect();
  $('#target').onchange = () => {
    if ($('#target').value === 'midi') refreshPorts().catch(showError);
    renderAll();
  };
  $('#send').onclick = () => send().catch(showError);
  $('#reread').onclick = () => reread();
  $('#discard').onclick = () => discard();
  $('#asconnected').onclick = () => asConnected();
  $('#open').onclick = () => $('#fileinput').click();
  $('#save').onclick = () => save();
  $('#import').onclick = () => (S.view === 'import' ? ((S.view = 'pages'), renderAll()) : openImport());
  for (const b of document.querySelectorAll('#modes [data-view]')) b.onclick = () => setView(b.dataset.view);
  $('#undo').onclick = () => undoRedo(false);
  $('#redo').onclick = () => undoRedo(true);
  for (const id of ['#fileinput', '#syxinput']) {
    $(id).onchange = (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (f) openFile(f).catch(showError);
    };
  }
  document.addEventListener('keydown', onKey);
  const inText = (t) => t?.closest?.('input, textarea');
  document.addEventListener('copy', (e) => {
    if (S.view === 'seq' && !inText(e.target) && document.getSelection().isCollapsed && seqKey('copy')) return e.preventDefault();
    if (inText(e.target) || !document.getSelection().isCollapsed || S.view !== 'pages' || !S.store.loaded) return;
    e.preventDefault();
    copyCell();
  });
  document.addEventListener('paste', (e) => {
    if (S.view === 'seq' && !inText(e.target) && seqKey('paste')) return e.preventDefault();
    if (inText(e.target) || S.view !== 'pages' || !S.store.loaded || !getClip()) return;
    e.preventDefault();
    pasteCell();
  });
  window.addEventListener('storage', (e) => e.key === CLIP_KEY && renderInspector());
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    const f = e.dataTransfer.files[0];
    if (f) openFile(f).catch(showError);
  });
  window.addEventListener('beforeunload', (e) => {
    if ((S.conn?.info ? S.store.deviceDirtyBytes() && S.store.unsaved() : S.store.unsaved()) || seqDirty()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  if (S.prefs.lastPort) $('#target').value = 'midi';
  S.projects.restore().then(() => S.view === 'projects' && refreshProjects());
  // Back from the Finder: the folder read again, so files renamed or added there show
  window.addEventListener('focus', () => S.view === 'projects' && S.projects.ready && !S.job && !S.pjRen && refreshProjects());
  claudeButton();
  renderAll();
  renderLog();
  if (new URLSearchParams(location.search).has('demo')) {
    $('#target').value = 'mock';
    connect();
  } else autoConnect();
}

// The BCR32 used last time, connected at once when the page opens: only with MIDI allowed already
// (no prompt) and a BCR32 port there; else the Connect button as before.
async function autoConnect() {
  if (!S.prefs.lastPort || S.conn || (await midiPermission()) !== 'granted') return;
  try {
    const pairs = await refreshPorts();
    if (S.conn || !pairs.some((p) => BCR32_NAME.test(p.name))) return;
    $('#target').value = 'midi';
    renderToolbar();
    await connect();
  } catch {
    // stays offline: Connect
  }
}

// The Claude adapter (eopbridge.js): window.EoP, and on a local copy or the studio page (behind a
// password) the Claude button that links this page to a Claude Code session's MCP server
// (bcr32-fw/tools/eop_mcp.py). Never on the public index.html.
function claudeButton() {
  const EoP = installAdapter({
    S, edit: seqEdit, render: renderAll, job, readHeads, seqOk,
    undo: () => (S.history.canUndo ? (undoRedo(false), true) : false),
    redo: () => (S.history.canRedo ? (undoRedo(true), true) : false),
  });
  if (!adapterOn()) return;
  const b = document.createElement('button');
  b.id = 'claude';
  const draw = (st) => {
    b.textContent = st === 'on' ? 'Claude ●' : st === 'wait' ? 'Claude ◌' : 'Claude';
    b.classList.toggle('on', st === 'on');
    b.title = st === 'on' ? 'Linked to a Claude session: it can read and edit the sequencer here (never Send). Click to unlink.'
      : st === 'wait' ? 'Waiting for a Claude session (tools/eop_mcp.py). Click to stop.'
        : 'Link a Claude session (bcr32-fw\'s eop MCP server): it reads and edits the sequencer here; Send stays yours';
  };
  const bridge = makeBridge(EoP, draw);
  b.onclick = () => bridge.toggle();
  draw('off');
  $('.group.file').prepend(b);
}

// For debugging from the console.
window.eye = { S, M, I, Q, F, connect, disconnect, send, edit, seqEdit, undoRedo, getMock, renderAll, refreshProjects };

init();
