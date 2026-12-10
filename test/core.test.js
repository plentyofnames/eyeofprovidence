// Core tests: framing, the cell record, the EC4 -> BCR32 mapping and import, and reads and
// writes against the mock BCR32. Runs in Deno or Node (test/run.js) and in the browser
// (test/index.html), as Lilypad's tests do.

import * as P from '../js/proto.js';
import * as M from '../js/model.js';
import { Store, diffChunks } from '../js/store.js';
import { Device } from '../js/device.js';
import { MockBcr32 } from '../js/mock.js';
import { History } from '../js/history.js';
import { demoImage, fakeNightShiftEc4, demoSequencer } from '../js/demo.js';
import * as Q from '../js/seq.js';
import * as O from '../js/seqops.js';
import { SeqStore, Region, REMAKE } from '../js/seqstore.js';
import * as F from '../js/projfile.js';
import { Folder } from '../js/projects.js';
import { SeqUnit, freshProject, freshArrs } from '../js/seqmock.js';
import * as U from '../js/unit.js';
import { seqClip, usedBy, lineNames } from '../js/seqclip.js';
import * as I from '../js/import.js';
import * as B from '../js/bulk.js';
import { LiveLink } from '../js/live.js';
import * as E from '../js/ec4/model.js';
import { Device as Ec4Device } from '../js/ec4/device.js';
import { MockDevice as MockEc4 } from '../js/ec4/mock.js';
import { portPairs, BCR32_NAME, EC4_NAME } from '../js/midi.js';
import { containerFromImage } from '../js/ec4/syx.js';
import { stamped, modules } from '../tools/stamp.js';

const tests = [];
let LOAD = null; // runTests' load(path), for the tests that read the editor's own files
const test = (name, fn) => tests.push({ name, fn });
function assert(cond, msg = 'assertion failed') {
  if (!cond) throw new Error(msg);
}
function eq(a, b, what = 'value') {
  if (a !== b) throw new Error(`${what}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
}
function eqBytes(a, b, what = 'bytes') {
  if (a.length !== b.length) throw new Error(`${what}: length ${a.length} != ${b.length}`);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) throw new Error(`${what}: differ at ${i}: ${a[i]} != ${b[i]}`);
}
async function throws(fn, re, what) {
  try {
    await fn();
  } catch (e) {
    if (re && !re.test(e.message)) throw new Error(`${what}: wrong error "${e.message}"`);
    return e;
  }
  throw new Error(`${what}: did not throw`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Waits until cond() holds (timers may be slow in a background tab), at most `ms`.
async function until(cond, ms = 3000) {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) await sleep(2);
}
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const connect = (mock) => new Device(mock.transport());

// ---------------------------------------------------------------- framing

test('pack / unpack round trip, lengths 0-300', () => {
  const r = rng(1);
  for (let n = 0; n <= 300; n++) {
    const data = Uint8Array.from({ length: n }, () => Math.floor(r() * 256));
    const packed = P.pack(data);
    eq(packed.length, P.packedLength(n), `packed length ${n}`);
    eq(P.unpackedLength(packed.length), n, `unpacked length ${n}`);
    assert(packed.every((b) => b < 0x80), 'packed bytes are 7-bit');
    eqBytes(P.unpack(packed, 0, n), data, `round trip ${n}`);
  }
});

test('checksum is the sum & 0x7F', () => {
  eq(P.checksum([]), 0);
  eq(P.checksum([0xFF, 0xFF]), (0x1FE) & 0x7F);
  eq(P.checksum([1, 2, 3, 0x80]), (6 + 0x80) & 0x7F);
});

test('numbers in 7-bit groups, 5-byte addresses', () => {
  eqBytes(P.encodeNum(0x0FFF, 5), [0, 0, 0, 0x1F, 0x7F], '0xFFF');
  eqBytes(P.encodeNum(256, 2), [2, 0], '256');
  eq(P.decodeNum(P.encodeNum(2 ** 34 + 12345, 5), 0, 5), 2 ** 34 + 12345, '35 bits');
});

test('host frames: READ, WRITE, SELECT, EDIT exact bytes', () => {
  eqBytes(P.host.read(2, 0x0400, 256), [0xF0, 0x7D, 0x42, 0x43, 0x52, 0x10, 2, 0, 0, 0, 0x08, 0x00, 2, 0, 0xF7], 'READ');
  eqBytes(P.host.write(0x10, [0x80, 0x41]), [0xF0, 0x7D, 0x42, 0x43, 0x52, 0x12, 2, 0, 0, 0, 0, 0x10, 0, 2, 0x01, 0x00, 0x41, 0x41, 0xF7], 'WRITE');
  eqBytes(P.host.select(3), [0xF0, 0x7D, 0x42, 0x43, 0x52, 0x22, 3, 0xF7], 'SELECT');
  const rec = Uint8Array.from({ length: 15 }, (_, k) => 0xF0 + k);
  const ed = P.host.edit(1, 40, rec);
  eq(ed.length, 6 + 2 + 18 + 1 + 1, 'EDIT length');
  const c = P.decodeCommand(ed);
  eq(c.page, 1);
  eq(c.cell, 40);
  eqBytes(c.record, rec, 'EDIT record');
  eqBytes(P.host.text(0, 2, ['Cut', null]), [0xF0, 0x7D, 0x42, 0x43, 0x52, 0x28, 0, 2, 2, 0x43, 0x75, 0x74, 0x20, 0, 0, 0, 0, 0xF7], 'TEXT');
});

test('device replies decode', () => {
  const info = Uint8Array.from({ length: 50 }, (_, k) => k * 5);
  const id = P.decodeReply(P.device.identify(1, 0, 23, info));
  assert(id.type === 'identify' && id.ok && id.fwMinor === 23 && id.proto === 1, 'identify');
  eqBytes(id.info, info, 'identify info');
  const rd = P.decodeReply(P.device.readReply(2, 0x0F00, Uint8Array.from([1, 0xFF, 3])));
  assert(rd.type === 'read' && rd.ok && rd.space === 2 && rd.addr === 0x0F00 && rd.len === 3 && rd.data[1] === 0xFF, 'read');
  const wr = P.decodeReply(P.device.writeReply(2, 0x123, 0));
  assert(wr.type === 'write' && wr.addr === 0x123 && wr.status === 0 && wr.space === 2, 'write');
  const st = P.decodeReply(P.device.state(1, 3));
  assert(st.type === 'state' && st.mode === 1 && st.page === 3, 'state');
  const tc = P.decodeReply(P.device.touch(2, 15, 1));
  assert(tc.type === 'touch' && tc.kind === 2 && tc.index === 15 && tc.page === 1, 'touch');
  const er = P.decodeReply(P.device.error(0x12, 1));
  assert(er.type === 'error' && er.cmd === 0x12 && er.code === 1, 'error');
  eq(P.decodeReply(Uint8Array.from([0xF0, 0x7D, 0x45, 0x43, 0x34, 0x21, 0, 0, 0xF7])), null, 'EC4 message is not ours');
});

test('space 3, the tracks (0.29): READ, read-only, 35 on a change, the FH-2 sync left on', async () => {
  const tr = P.decodeReply(P.device.tracks(0x85));
  assert(tr.type === 'tracks' && tr.counter === 5, '35 decodes, 7-bit');
  const mock = new MockBcr32(M.blankImage(), { fw: [0, 29], speed: 'fast' });
  const dev = connect(mock);
  const head = await dev.read(0, 256, P.SPACE.TRACKS);
  const rest = await dev.read(256, 16, P.SPACE.TRACKS);
  eqBytes(head.slice(0, 4), [1, 16, 16, 0], 'the head: version, tracks, bytes a track, counter');
  eqBytes(head.slice(16 + 16 * 3, 16 + 16 * 3 + 8), [3, 4, 0, 1, 74, 1, 71, 0], 'track 4: channel 4, off (a fresh unit, 0.30), USB, CC 74, CC 71');
  eqBytes(rest.slice(0, 3), [15, 4, 0], 'track 16 in the second READ');
  await throws(() => dev.read(260, 16, P.SPACE.TRACKS), /bad range/, 'past 272: range');
  assert(!mock.syncOff, 'READ 3 leaves the FH-2 sync on');
  const seen = [];
  dev.addEventListener('tracks', (e) => seen.push(e.detail));
  mock.setTrack(5, { channel: 11, machine: 3, output: 2, timbreCc: 128 });
  await until(() => seen.length === 1);
  eq(seen[0].counter, 1, '35 1');
  const again = await dev.read(16 + 16 * 5, 16, P.SPACE.TRACKS);
  eqBytes([again[0], again[1], again[2], again[10]], [11, 3, 2, 128], 'track 6 read again: channel 12, Plaits Chords, DIN B, no TIMBRE CC');
  dev.close();
  const replies = [];
  const t = mock.transport();
  t.onmessage = (b) => replies.push(P.decodeReply(b));
  t.send(P.host.write(0, [1], P.SPACE.TRACKS));
  await until(() => replies.length >= 1);
  assert(replies[0].type === 'write' && replies[0].space === 3 && replies[0].status === 1 && mock.tracks[0] === 1, 'WRITE 3: status 1');
  assert(!mock.syncOff, 'nor does a WRITE to it');
});

test('WRITE: malformed is an error, bad checksum a status', () => {
  const good = P.host.write(0, [1, 2, 3]);
  const short = Uint8Array.from([...good.slice(0, -3), 0xF7]);
  eq(P.decodeCommand(short).error, 1, 'wrong length');
  eq(P.decodeCommand(P.host.write(0, new Uint8Array(257))).error, 1, 'longer than 256');
  const bad = Uint8Array.from(good);
  bad[bad.length - 2] ^= 1;
  const c = P.decodeCommand(bad);
  eq(c.error, undefined, 'no error');
  eq(c.status, P.WRITE_STATUS.CHECKSUM, 'checksum status');
});

// ---------------------------------------------------------------- the model

test('address map as the spec', () => {
  eq(M.cellAddr(0, 0), 0x0400);
  eq(M.cellAddr(1, 31), 0x0400 + 768 + 15 * 31);
  eq(M.cellAddr(2, M.keyCell(0)), 0x0400 + 768 * 2 + 480, 'key 1');
  eq(M.cellAddr(3, M.keyCell(15)) + 15, 0x0400 + 768 * 3 + 720, 'last key end');
  eq(M.syncAAddr(3, 31), 0x0100 + 64 * 3 + 62);
  eq(M.syncCAddr(2, 5), 0x0300 + 64 + 5);
  eq(M.pageNameAddr(3), 0x001C);
  assert(M.writable(0x0023) && !M.writable(0x0024) && !M.writable(0x0048) && M.writable(0x0047), 'header area');
  assert(!M.writable(0x0400 + 720) && !M.writable(0x0400 + 767) && M.writable(0x0400 + 768), 'spare bytes');
  assert(!M.writable(0x0380) && M.writable(0x037F), 'after table C');
});

test('a blank cell is off', () => {
  const img = M.blankImage();
  const c = M.readCell(img, 0, 0);
  assert(c.blank && c.enc.off && c.push.off && c.blankName && c.name === '', 'blank');
  eq(M.encoderSummary(c.enc), 'off');
  eq(M.pushSummary(c.push), 'off');
});

test('cell record round trip: every field', () => {
  const img = M.blankImage();
  const r = rng(7);
  for (let n = 0; n < 400; n++) {
    const p = Math.floor(r() * 4);
    const c = Math.floor(r() * 32);
    const type = Math.floor(r() * 9);
    const scale = Math.floor(r() * 9);
    const v = { channel: Math.floor(r() * 16), mode: Math.floor(r() * 10), link: c < 31 ? Math.floor(r() * 2) : 0, numberHigh: Math.floor(r() * 128) };
    M.setEncoder(img, p, c, 'type', type);
    M.setEncoder(img, p, c, 'scale', scale);
    for (const [f, x] of Object.entries(v)) M.setEncoder(img, p, c, f, x);
    const e0 = M.readCell(img, p, c).enc;
    const max = e0.hires ? M.HIRES_MAX : 127;
    const lower = Math.floor(r() * (e0.hires ? 4095 : 128));
    const upper = r() < 0.3 ? max : Math.floor(r() * (e0.hires ? 4095 : 128));
    const number = Math.floor(r() * (type === M.T.CCAH ? 32 : 128));
    M.setEncoder(img, p, c, 'lower', lower);
    M.setEncoder(img, p, c, 'upper', upper);
    M.setEncoder(img, p, c, 'number', number);
    M.setName(img, p, c, 'K' + n);
    const pv = { type: 1 + Math.floor(r() * 12), channel: Math.floor(r() * 16), mode: Math.floor(r() * 2), number: Math.floor(r() * 128), display: Math.floor(r() * 2), lower: Math.floor(r() * 128), upper: Math.floor(r() * 128), link: c < 31 ? Math.floor(r() * 2) : 0 };
    if (pv.type === M.PT.GRP) pv.channel &= 3;
    for (const [f, x] of Object.entries(pv)) M.setPush(img, p, c, f, x);
    const got = M.readCell(img, p, c);
    const e = got.enc;
    for (const [f, x] of Object.entries({ type, scale, ...v, lower: Math.min(lower, max), upper, number })) eq(e[f], x, `enc ${f} (${n})`);
    for (const [f, x] of Object.entries(pv)) eq(got.push[f], x, `push ${f} (${n})`);
    eq(got.name, ('K' + n).slice(0, 4), 'name');
    // the record decodes the same after a copy through bytes
    const rec = M.readRecord(img, p, c);
    const again = M.blankImage();
    M.writeRecord(again, 3 - p, c, rec);
    eqBytes(M.readRecord(again, 3 - p, c), rec, 'record copy');
  }
});

test('14-bit storage: 4095 is 16383, 7-bit uses the low 7 bits', () => {
  const r = Uint8Array.from([0x4F, 5, 0, 0x34, 0xFF, 0x31, 0xF2, 0, 32, 32, 32, 32, 0, 0, 0]);
  const e = M.decodeEncoder(r);
  assert(e.hires && e.type === M.T.CCAH && e.channel === 15, 'CCAh ch16');
  eq(e.lower, 0x234, 'lower');
  eq(e.upper, M.HIRES_MAX, 'upper 4095 -> 16383');
  r[0] = 0x2F; // CCAb: 7-bit
  const e7 = M.decodeEncoder(r);
  eq(e7.lower, 0x34);
  eq(e7.upper, 0x7F);
  r[0] = 0x5F; // PBnd, scale 127: 7-bit
  r[5] = 0x31;
  assert(!M.decodeEncoder(r).hires, 'PBnd 127 is 7-bit');
  r[5] = 0x33; // scale 1000: 14-bit
  assert(M.decodeEncoder(r).hires, 'PBnd 1000 is 14-bit');
});

test('clamps: types 9-15 off, modes > 9 Acc2, push types > 12 off', () => {
  const r = M.blankImage().slice(0, 15);
  for (let t = 9; t < 16; t++) {
    r[0] = t << 4;
    assert(M.decodeEncoder(r).off, `type ${t}`);
  }
  r[5] = 0xA1;
  eq(M.decodeEncoder(r).mode, 5, 'mode 10 -> Acc2');
  for (let t = 13; t < 16; t++) {
    r[7] = t << 4;
    assert(M.decodePush(r).off, `push type ${t}`);
  }
});

test('a key\'s push of type Set, Acc0, Acc3, LSp6, Min or Max is off (a key has no encoder)', () => {
  const img = M.blankImage();
  for (const t of [M.PT.SET, M.PT.ACC0, M.PT.ACC3, M.PT.LSP6, M.PT.MIN, M.PT.MAX]) {
    const r = M.blankImage().slice(0, 15);
    r[7] = t << 4;
    r[12] = 0;
    assert(!M.decodePush(r, false).off, `type ${t} on a knob's push plays`);
    const p = M.decodePush(r, true);
    assert(p.off && p.onKeyOff && p.type === t, `type ${t} on a key is off, the type kept`);
    M.writeRecord(img, 0, M.keyCell(1), r);
    assert(M.readCell(img, 0, M.keyCell(1)).push.off && !M.pushTypeOnKey(t), `readCell of key 2 says off (${t})`);
    eq(M.pushSummary(M.readCell(img, 0, M.keyCell(1)).push), 'off');
  }
  for (const t of [M.PT.NOTE, M.PT.CC, M.PT.PRGC, M.PT.PBND, M.PT.AFTT, M.PT.GRP]) assert(M.pushTypeOnKey(t), `type ${t} is a key's`);
});

test('switching 7/14 bits rescales the range; CCAh numbers 0-31', () => {
  const img = M.blankImage();
  M.setEncoder(img, 0, 3, 'type', M.T.CCAB);
  M.setEncoder(img, 0, 3, 'number', 100);
  let e = M.readCell(img, 0, 3).enc;
  assert(e.lower === 0 && e.upper === 127 && e.channel === 0, 'defaults from blank');
  M.setEncoder(img, 0, 3, 'type', M.T.CCAH);
  e = M.readCell(img, 0, 3).enc;
  assert(e.hires && e.upper === M.HIRES_MAX && e.lower === 0, '-> 14-bit');
  eq(e.number, 31, 'CCAh number clamped');
  M.setEncoder(img, 0, 3, 'upper', 2048);
  M.setEncoder(img, 0, 3, 'type', M.T.CCAB);
  eq(M.readCell(img, 0, 3).enc.upper, 16, '2048 -> 16');
  M.setEncoder(img, 0, 3, 'type', M.T.OFF);
  assert(M.readCell(img, 0, 3).enc.off, 'off again');
});

test('keys: push defaults, link not on the last knob or key, Grp pages 1-4', () => {
  const img = M.blankImage();
  M.setPush(img, 1, M.keyCell(2), 'type', M.PT.NOTE);
  const p = M.readCell(img, 1, M.keyCell(2)).push;
  assert(p.type === M.PT.NOTE && p.number === 38 && p.channel === 0 && p.mode === 0 && p.display === 1, 'key default');
  M.setPush(img, 1, M.keyCell(15), 'link', 1);
  eq(M.readCell(img, 1, M.keyCell(15)).push.link, 0, 'key 16 no link');
  M.setPush(img, 1, M.keyCell(14), 'type', M.PT.CC);
  M.setPush(img, 1, M.keyCell(14), 'link', 1);
  eq(M.readCell(img, 1, M.keyCell(14)).push.link, 1, 'key 15 links');
  M.setEncoder(img, 0, 31, 'type', M.T.CCAB);
  M.setEncoder(img, 0, 31, 'link', 1);
  eq(M.readCell(img, 0, 31).enc.link, 0, 'knob 32 no link');
  M.setPush(img, 0, 5, 'type', M.PT.CC);
  eq(M.readCell(img, 0, 5).push.number, 69, 'a knob\'s push: CC 64 + knob, clear of its own CC 25 and the 14-bit LSBs');
  M.setPush(img, 0, 5, 'channel', 9);
  M.setPush(img, 0, 5, 'type', M.PT.GRP);
  eq(M.readCell(img, 0, 5).push.channel, 0, 'Grp channel back to page 1');
  assert(!M.pushRules(M.readCell(img, 0, 5).push, 5).number.enabled, 'Grp has no number');
});

test('page outputs: FF is all three, toggles', () => {
  const img = M.blankImage();
  eq(M.readOutputs(img, 2), 7);
  M.toggleOutput(img, 2, 1);
  eq(img[0x22], 6, 'USB off');
  eq(M.outputsSummary(M.readOutputs(img, 2)), 'A B');
  M.toggleOutput(img, 2, 1);
  eq(img[0x22], 0xFF, 'all three stored as FF');
  M.setOutputs(img, 0, 0);
  eq(M.outputsSummary(M.readOutputs(img, 0)), 'none');
});

test('sync entries read, check and remove', () => {
  const img = demoImage();
  const h = M.readSyncHeader(img);
  assert(h.valid && h.format === 2 && h.version === 8 && h.dest === 1 && h.program === 16, 'header');
  eq(img[M.A.SYNC + 4], 0, 'header byte 4 is 0');
  eq(M.syncCount(img), 22, 'synced knobs');
  for (let p = 0; p < 4; p++) {
    for (let k = 0; k < 32; k++) {
      const s = M.readSync(img, p, k);
      if (s) eq(M.syncProblem(s, M.readCell(img, p, k).enc, h), null, `demo entry ${p}:${k}`);
    }
  }
  const tempo = M.readSync(img, 1, 0);
  assert(tempo.type === 3 && tempo.base === 60 && tempo.c === 0x07, 'tempo entry');
  const arng = M.readSync(img, 0, 9); // EC4 cell 6 of group 1: knob 10
  assert(arng.type === 2 && arng.n === 3 && arng.from === 1 && !arng.held, 'banded entry');
  M.setEncoder(img, 0, 9, 'type', M.T.CCR1);
  eq(M.syncProblem(arng, M.readCell(img, 0, 9).enc, h), 'needs CC', 'wrong kind');
  M.removeSync(img, 0, 9);
  eq(M.readSync(img, 0, 9), null, 'removed');
  eq(M.syncCount(img), 21);
});

test('history: undo and redo of cell edits', () => {
  const img = M.blankImage();
  const hist = new History(img);
  hist.record(() => M.setEncoder(img, 0, 0, 'type', M.T.CCAB));
  hist.record(() => M.setEncoder(img, 0, 0, 'number', 99));
  eq(M.readCell(img, 0, 0).enc.number, 99);
  hist.undo();
  eq(M.readCell(img, 0, 0).enc.number, 20, 'default CC of knob 1');
  hist.undo();
  assert(M.readCell(img, 0, 0).blank, 'blank again');
  hist.redo();
  hist.redo();
  eq(M.readCell(img, 0, 0).enc.number, 99, 'redone');
});

// ---------------------------------------------------------------- EC4 -> BCR32

test('mapping: groups 0-7 x cells 0-15 fill pages 1-4 exactly once', () => {
  const seen = new Set();
  for (let g = 0; g < 8; g++) {
    for (let i = 0; i < 16; i++) {
      const p = I.bcrPage(g);
      const k = I.bcrKnob(g, i);
      assert(k >= 0 && k < 32, 'knob range');
      seen.add(`${p}:${k}`);
    }
  }
  eq(seen.size, 128, 'distinct');
  eq(I.bcrKnob(0, 0), 0);
  eq(I.bcrKnob(0, 3), 3);
  eq(I.bcrKnob(0, 4), 8, 'second EC4 row');
  eq(I.bcrKnob(1, 0), 4, 'odd group: right half');
  eq(I.bcrKnob(1, 15), 31);
  eq(I.bcrKnob(4, 13), 25);
  eq(I.bcrPage(5), 2);
});

test('EC4 cell record matches controlfrog\'s layout', () => {
  const img = new Uint8Array(E.SIZE).fill(0xFF);
  const s = 14;
  const g = 3;
  const i = 9;
  const d = E.dataBase(s, g);
  for (let k = 0; k < 8; k++) img[d + 16 * k + i] = 0x10 + k;
  img.set([0x41, 0x42, 0x43, 0x44], E.encNameAddr(s, g, i));
  img[E.key1Base(s, g) + i] = 0x8C;
  img[E.key2Base(s, g) + i] = 0x85;
  img[E.key2Base(s, g) + 16 + i] = 0x7F;
  eqBytes(I.ec4CellRecord(img, s, g, i), [0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x41, 0x42, 0x43, 0x44, 0x8C, 0x85, 0x7F]);
});

// A Night Shift free knob in the EC4 image (CC 119 relative, no name, no push, no entry).
function freeInEc4(ec4, g, i, tables) {
  const synced = tables && (ec4[0x0600 + 32 * g + 2 * i] !== 0xFF || ec4[0x0601 + 32 * g + 2 * i] !== 0xFF);
  return I.isFreeKnob(I.ec4CellRecord(ec4, 14, g, i), synced);
}

function checkImport(bcr, ec4, groups, { tables = true, tableC = true } = {}) {
  let free = 0;
  for (const g of groups) {
    const p = I.bcrPage(g);
    for (let i = 0; i < 16; i++) {
      const k = I.bcrKnob(g, i);
      if (freeInEc4(ec4, g, i, tables)) {
        free++;
        assert(M.readCell(bcr, p, k).blank && !M.readSync(bcr, p, k), `a free knob is a blank cell g${g} i${i}`);
        continue;
      }
      eqBytes(M.readRecord(bcr, p, k), I.ec4CellRecord(ec4, 14, g, i), `cell g${g} i${i}`);
      const want = tables ? [ec4[0x0600 + 32 * g + 2 * i], ec4[0x0601 + 32 * g + 2 * i], ec4[0x0200 + 32 * g + 2 * i], ec4[0x0201 + 32 * g + 2 * i], tableC ? ec4[0x0400 + 16 * g + i] : 0xFF]
        : [0xFF, 0xFF, 0xFF, 0xFF, 0xFF];
      eqBytes([bcr[M.syncAAddr(p, k)], bcr[M.syncAAddr(p, k) + 1], bcr[M.syncBAddr(p, k)], bcr[M.syncBAddr(p, k) + 1], bcr[M.syncCAddr(p, k)]], want, `sync g${g} i${i}`);
    }
  }
  return free;
}

test('import: Night Shift\'s free knobs (CC 119 relative, nameless, no push) become blank cells', () => {
  const ec4 = fakeNightShiftEc4();
  const bcr = M.blankImage();
  I.applyImport(bcr, { img: ec4, hasTables: true, hasTableC: true }, [0, 1, 2]);
  const free = checkImport(bcr, ec4, [0, 1, 2]);
  eq(free, 48 - 10 - 8 - 5, 'the three pages\' 25 free knobs');
  let blank = 0;
  let rel119 = 0;
  for (let p = 0; p < 2; p++) for (let k = 0; k < 32; k++) {
    const c = M.readCell(bcr, p, k);
    if (c.blank) blank++;
    if (!c.enc.off && c.enc.type === M.T.CCR1 && c.enc.number === 119) rel119++;
  }
  eq(rel119, 0, 'no knob sends CC 119');
  eq(blank, 25 + 16, 'on pages 1 and 2: the 25 free knobs and page 2\'s right half are blank');
  // a free knob that has a sync entry, a name or a push is not free
  const r = I.ec4CellRecord(ec4, 14, 1, 15); // group 2's cell 16: free
  assert(I.isFreeKnob(r, false), 'group 2 cell 16 is free');
  assert(!I.isFreeKnob(r, true), 'with an entry it isn\'t');
  const named = Uint8Array.from(r);
  named.set([0x41, 0x42, 0x43, 0x44], 8);
  assert(!I.isFreeKnob(named, false), 'with a name it isn\'t');
  const pushed = Uint8Array.from(r);
  pushed[7] = (M.PT.CC << 4) | 0;
  assert(!I.isFreeKnob(pushed, false), 'with a push it isn\'t');
  // the demo image, built by the import: no CC 119 knobs either
  const demo = demoImage();
  for (let p = 0; p < 4; p++) for (let k = 0; k < 32; k++) {
    const e = M.readCell(demo, p, k).enc;
    assert(e.off || e.number !== 119 || e.type !== M.T.CCR1, `demo ${p}:${k}`);
  }
});

test('import: cells and tables A, B, C go with their knobs; the rest stays', () => {
  const ec4 = fakeNightShiftEc4();
  const bcr = M.blankImage();
  // other knobs already there: page 1 right half, pages 2-4
  for (let p = 0; p < 4; p++) for (let k = 0; k < 32; k++) M.setEncoder(bcr, p, k, 'type', M.T.CCAB);
  for (let p = 0; p < 4; p++) bcr[M.syncAAddr(p, 7)] = 0x10; // a stray entry
  const before = Uint8Array.from(bcr);
  const done = I.applyImport(bcr, { img: ec4, hasTables: true, hasTableC: true }, [0, 2]);
  eq(done.cells.length, 32);
  eqBytes(done.pages, [0, 1], 'pages');
  checkImport(bcr, ec4, [0, 2]);
  // the right halves of pages 1 and 2, and pages 3 and 4, are untouched
  for (let p = 0; p < 4; p++) {
    for (let k = 0; k < 32; k++) {
      if (p < 2 && (k & 7) < 4) continue;
      for (const a of M.cellAddrs(p, k)) eq(bcr[a], before[a], `untouched ${p}:${k} @${a}`);
    }
  }
  const h = bcr.slice(M.A.SYNC, M.A.SYNC + 8);
  eqBytes(h, [0x46, 0x48, 0x32, 2, 0, 8, 1, 16], 'header copied, byte 4 = 0');
  eq(M.pageName(bcr, 0), 'VOI1');
  eq(M.pageName(bcr, 1), 'CLK');
  eq(M.pageName(bcr, 2), '', 'page 3 name untouched');
  eq(bcr[M.A.OUTPUTS], 0xFF, 'imported page keeps FF');
  // the right half's name doesn't win over the left's
  const bcr2 = M.blankImage();
  I.applyImport(bcr2, { img: ec4, hasTables: true, hasTableC: true }, [1]);
  eq(M.pageName(bcr2, 0), 'LFO1', 'right half alone names the page');
});

test('import: scan finds the used groups', () => {
  const scan = I.scanEc4({ img: fakeNightShiftEc4(), hasTables: true });
  eqBytes(scan.groups.map((g) => (g.empty ? 0 : 1)), [1, 1, 1, 0, 0, 0, 0, 0], 'used groups');
  eq(scan.groups[0].synced, 10);
  eq(scan.groups[1].knobs, 8);
  eq(scan.groups[2].pushes, 2);
  eq(scan.setupName, 'FH-2');
  assert(scan.headerOk && scan.format === 2 && scan.beyond.length === 0, 'header, beyond');
});

test('import from a fake EC4 over Lilypad\'s device code', async () => {
  const ec4img = fakeNightShiftEc4();
  const mock = new MockEc4(ec4img, { fw: [0, 13], speed: 'fast' });
  const dev = new Ec4Device(mock.transport());
  let steps = 0;
  const src = await I.readEc4(dev, () => steps++);
  dev.close();
  eq(steps, I.ec4Pages().length, 'one READ per 64-byte page');
  assert(src.hasTables && src.hasTableC, 'tables');
  eq(mock.stats.writes, 0, 'nothing written to the EC4');
  const a = M.blankImage();
  const b = M.blankImage();
  I.applyImport(a, src, [0, 1, 2]);
  I.applyImport(b, { img: ec4img, hasTables: true, hasTableC: true }, [0, 1, 2]);
  eqBytes(a, b, 'same as from the image');
  checkImport(a, ec4img, [0, 1, 2]);
});

test('import from a controlfrog 0.12 EC4 leaves table C blank', async () => {
  const mock = new MockEc4(fakeNightShiftEc4(), { fw: [0, 12], speed: 'fast' });
  const dev = new Ec4Device(mock.transport());
  const src = await I.readEc4(dev);
  dev.close();
  assert(!src.hasTableC, 'no table C');
  const bcr = M.blankImage();
  I.applyImport(bcr, src, [0]);
  checkImport(bcr, src.img, [0], { tableC: false });
});

test('import from Lilypad .syx files: full dump and all setups', () => {
  const ec4 = fakeNightShiftEc4();
  const full = I.ec4FromSyx(containerFromImage(ec4, 0, 0x10000, { padding: 0 }), 'full.syx');
  assert(full.hasTables && full.hasTableC, 'full dump has the tables');
  const a = M.blankImage();
  I.applyImport(a, full, [0, 1, 2]);
  checkImport(a, ec4, [0, 1, 2]);
  const all = I.ec4FromSyx(containerFromImage(ec4, 0x0B00, 0x10000), 'all.syx');
  assert(!all.hasTables, 'all setups has no tables');
  const b = demoImage();
  const header = b.slice(M.A.SYNC, M.A.SYNC + 8);
  const done = I.applyImport(b, all, [3]);
  assert(!done.header, 'header not copied');
  eqBytes(b.slice(M.A.SYNC, M.A.SYNC + 8), header, 'header kept');
  checkImport(b, ec4, [3], { tables: false });
});

// ---------------------------------------------------------------- against the mock BCR32

test('connect: IDENTIFY, state, read the whole space in 256-byte READs', async () => {
  const img = demoImage();
  const mock = new MockBcr32(img, { speed: 'fast' });
  const dev = connect(mock);
  const id = await dev.identify();
  assert(id.proto === 1 && id.fwMajor === 0 && id.fwMinor === 23 && id.info[0] === 0x52, 'identify');
  const st = await dev.getState();
  assert(st.mode === 1 && st.page === 0, 'state');
  let steps = 0;
  const got = await dev.readAll(() => steps++);
  eq(steps, 16, '16 READs');
  eq(mock.stats.reads, 16);
  eqBytes(got, img, 'image');
  dev.close();
});

test('diff chunks: only changed writable bytes, joined over small gaps, at most 256', () => {
  const base = demoImage();
  const img = Uint8Array.from(base);
  img[0x0500] ^= 1;
  img[0x0504] ^= 1; // joined with 0x0500
  img[0x0600] ^= 1; // far: its own
  img[0x0030] ^= 1; // reserved: never written
  for (let a = 0x0B00; a < 0x0B00 + 600; a++) img[a] ^= 0x10; // a long run (crosses page 4's spare bytes)
  const chunks = diffChunks(img, base);
  assert(chunks.every((c) => c.data.length >= 1 && c.data.length <= 256), 'sizes');
  assert(chunks.every((c) => [...c.data].every((_, k) => M.writable(c.addr + k))), 'writable only');
  assert(!chunks.some((c) => c.addr <= 0x30 && c.addr + c.data.length > 0x30), 'reserved byte skipped');
  eq(chunks[0].addr, 0x0500);
  eq(chunks[0].data.length, 5, 'gap joined');
  eq(chunks[1].addr, 0x0600);
  const fixed = Uint8Array.from(base);
  for (const c of chunks) fixed.set(c.data, c.addr);
  for (let a = 0; a < M.SIZE; a++) if (M.writable(a)) eq(fixed[a], img[a], `byte ${a}`);
});

test('send: WRITE the changed ranges, RELOAD keeps them', async () => {
  const mock = new MockBcr32(demoImage(), { speed: 'fast' });
  const dev = connect(mock);
  await dev.identify();
  const store = new Store();
  store.fromDevice(await dev.readAll());
  M.setEncoder(store.img, 3, 10, 'type', M.T.CCAB);
  M.setName(store.img, 3, 10, 'NEW');
  M.writeName(store.img, M.pageNameAddr(3), 'FOUR');
  M.toggleOutput(store.img, 3, 4);
  for (let k = 0; k < 32; k++) M.setEncoder(store.img, 2, k, 'channel', 12); // spread over a page
  const chunks = store.deviceChunks();
  assert(chunks.length >= 3, 'several chunks');
  for (const c of chunks) {
    await dev.write(c.addr, c.data);
    store.written(c.addr, c.data);
  }
  eq(store.deviceChunks().length, 0, 'nothing left to write');
  assert(store.deviceDirtyBytes() > 0, 'but not stored yet');
  assert(M.readCell(mock.live, 3, 10).blank, 'not live before RELOAD');
  const st = await dev.reload();
  eq(st.mode, 1);
  store.committed();
  eq(store.deviceDirtyBytes(), 0, 'stored');
  eqBytes(mock.store, store.img, 'stored');
  eqBytes(mock.live, store.img, 'live');
  eq(mock.stats.writes, chunks.length);
  eq(M.readCell(mock.live, 3, 10).name, 'NEW');
  dev.close();
});

test('a RELOAD the BCR32 could not store answers 7F 24 04: live, not kept, still to send', async () => {
  const mock = new MockBcr32(demoImage(), { speed: 'fast' });
  const dev = connect(mock);
  await dev.identify();
  const store = new Store();
  store.fromDevice(await dev.readAll());
  M.setName(store.img, 1, 2, 'LIVE');
  mock.faults.reloadStatus = 4;
  for (const c of store.deviceChunks()) {
    await dev.write(c.addr, c.data);
    store.written(c.addr, c.data);
  }
  const e = await throws(() => dev.reload(), /could not be stored/, 'RELOAD');
  eq(e.code, 4, 'error code 4');
  eq(M.cellName(mock.live, 1, 2), 'LIVE', 'the controller plays it');
  assert(M.cellName(mock.store, 1, 2) !== 'LIVE', 'the store does not have it');
  store.reloadedUnkept();
  eq(M.cellName(store.live, 1, 2), 'LIVE', 'the editor knows what it plays');
  assert(store.deviceDirtyBytes() > 0, 'and that it is still to send');
  eq(store.deviceChunks().length, 0, 'nothing to write, only to store');
  mock.faults.reloadStatus = 0;
  await dev.reload();
  store.committed();
  eq(store.deviceDirtyBytes(), 0, 'stored at the second try');
  dev.close();
});

test('WRITE errors: status 1 and 2, malformed 7F 12 01', async () => {
  const mock = new MockBcr32(M.blankImage(), { speed: 'fast' });
  const dev = connect(mock);
  mock.faults.writeStatus = 1;
  await throws(() => dev.write(0x10, [0x41]), /bad range/, 'status 1');
  mock.faults.writeStatus = 0;
  const bad = P.host.write(0x10, [0x41]);
  bad[bad.length - 2] ^= 1;
  const replies = [];
  const t = mock.transport();
  t.onmessage = (b) => replies.push(P.decodeReply(b));
  t.send(bad);
  await until(() => replies.length >= 1);
  t.send(Uint8Array.from([...P.HEADER, 0x12, 2, 0, 0, 0, 0, 0x10, 0, 1, 0xF7]));
  await until(() => replies.length >= 2);
  assert(replies[0].type === 'write' && replies[0].status === 2, 'bad checksum -> status 2');
  assert(replies[1].type === 'error' && replies[1].cmd === 0x12 && replies[1].code === 1, 'malformed -> 7F 12 01');
  eq(mock.ram[0x10], 0xFF, 'nothing written');
  dev.close();
});

test('busy: the device retries a request the BCR32 answers 7F cmd 03', async () => {
  let n = 0;
  const t = {
    name: 'busy',
    onmessage: null,
    send(bytes) {
      const c = P.decodeCommand(bytes);
      n++;
      setTimeout(() => t.onmessage(n < 3 ? P.device.error(c.cmd, 3) : P.device.state(1, 2)), 1);
    },
  };
  const dev = new Device(t);
  const st = await dev.getState();
  eq(st.page, 2);
  eq(n, 3, 'two busy answers, then the reply');
});

test('live link: TOUCH and STATE events, EDIT for the page in view', async () => {
  const mock = new MockBcr32(demoImage(), { speed: 'fast' });
  const dev = connect(mock);
  const touches = [];
  const states = [];
  const errors = [];
  dev.addEventListener('touch', (e) => touches.push(e.detail));
  dev.addEventListener('state', (e) => states.push(e.detail));
  dev.addEventListener('deviceerror', (e) => errors.push(e.detail));
  await dev.touchEvents(true);
  mock.touch(0, 5, 1000);
  mock.touch(0, 5, 1100); // within 250 ms: dropped
  mock.touch(2, 15, 1100);
  mock.setPage(2);
  await until(() => touches.length >= 2 && states.some((s) => !s.solicited));
  eq(touches.length, 2, 'two touches');
  assert(touches[0].kind === 0 && touches[0].index === 5 && touches[0].page === 0, 'knob 6 turned');
  assert(touches[1].kind === 2 && touches[1].index === 15, 'key 16');
  const unsolicited = states.filter((s) => !s.solicited);
  assert(unsolicited.length === 1 && unsolicited[0].page === 2, 'page change event');
  const rec = M.readRecord(demoImage(), 2, 0);
  rec[8] = 0x58;
  await dev.edit(2, 0, rec);
  await dev.edit(1, 0, rec); // another page: 7F 2C 06, as the firmware answers (0.27 on)
  await dev.edit(2, 48, rec); // bad cell: 7F 2C 01
  await until(() => errors.length >= 2 && mock.edits.size >= 1);
  eqBytes(mock.record(0), rec, 'EDIT applied');
  eq(mock.edits.size, 1);
  assert(errors.length === 2 && errors.every((e) => e.cmd === 0x2C) && errors[0].code === 6 && errors[1].code === 1,
    'another page: 7F 2C 06; a bad cell: 7F 2C 01');
  await dev.select(2);
  eq(mock.edits.size, 1, 'SELECT of the page in view changes nothing: the edit stays');
  await dev.select(1);
  eq(mock.edits.size, 0, 'another page drops the edits');
  dev.close();
});

// What app.js's edit() does: one undo step, its addresses marked as the editor's own.
function edited(st, h, fn) {
  const step = h.record(fn);
  if (step) st.touch(step.changes.keys());
  return step;
}

test('store: a fresh read keeps only the bytes edited here', () => {
  const st = new Store();
  const h = new History(st.img);
  const dev = demoImage();
  eq(st.fromDevice(dev), 0, 'empty editor takes the device');
  eqBytes(st.img, dev);
  edited(st, h, () => M.setName(st.img, 0, 0, 'MINE'));
  eq(st.fromDevice(dev) > 0, true, 'edits kept');
  eq(M.cellName(st.img, 0, 0), 'MINE');
  assert(st.deviceDirtyBytes() > 0 && st.deviceDirtyBytes() <= 4, 'only the name is pending');
  st.revertToDevice();
  eq(st.deviceDirtyBytes(), 0, 'reverted');
});

test('store: content you never edited is never sent (another unit, a partial import)', () => {
  const st = new Store();
  const h = new History(st.img);
  st.fromDevice(demoImage()); // the demo, read
  edited(st, h, () => M.setName(st.img, 0, 1, 'ABCD')); // one edit
  const other = M.blankImage(); // then another, blank unit
  const kept = st.fromDevice(other);
  eq(kept > 0 && kept <= 4, true, `only the edited name is kept (${kept})`);
  for (const c of st.deviceChunks()) for (let a = c.addr; a < c.addr + c.data.length; a++) {
    const w = M.locate(a);
    assert(w.page === 0 && (w.cell === 1 || st.img[a] === other[a]), `nothing of the demo goes out (0x${a.toString(16)})`);
  }
  // an edit made before any read: only it survives the first read
  const st2 = new Store();
  const h2 = new History(st2.img);
  edited(st2, h2, () => M.setName(st2.img, 2, 0, 'NEW '));
  st2.fromDevice(demoImage());
  eq(M.cellName(st2.img, 2, 0), 'NEW', 'the edit stays');
  eq(M.cellName(st2.img, 0, 0), M.cellName(demoImage(), 0, 0), 'the rest is the device');
});

test('store: an opened file is kept whole; Send commits only after it is stored', () => {
  const st = new Store();
  const h = new History(st.img);
  const file = demoImage();
  edited(st, h, () => st.img.set(file));
  st.touchAll(); // as openFile does
  const dev = M.blankImage();
  st.fromDevice(dev);
  eqBytes(st.img, file, 'the file survives the connect');
  const chunks = st.deviceChunks();
  assert(chunks.length > 0, 'all of it to send');
  for (const c of chunks) st.written(c.addr, c.data);
  st.committed(); // RELOAD answered
  eq(st.touched.size, 0, 'nothing is the editor\'s own after a stored Send');
  const st3 = new Store();
  st3.fromDevice(dev);
  const h3 = new History(st3.img);
  edited(st3, h3, () => M.setName(st3.img, 0, 0, 'XYZ '));
  const c3 = st3.deviceChunks();
  for (const c of c3) st3.written(c.addr, c.data);
  // a Send whose RELOAD failed commits nothing: still to send, though nothing is left to write
  eq(st3.deviceDirtyBytes() > 0, true, 'pending until RELOAD answers');
  eq(st3.deviceChunks().length, 0, 'the RAM has it');
  st3.committed();
  eq(st3.deviceDirtyBytes(), 0, 'stored');
});

test('store: a Send that failed after a WRITE: the next Read keeps the stored bytes as the baseline', () => {
  const st = new Store();
  const h = new History(st.img);
  const unit = demoImage(); // the BCR32's store and RAM
  st.fromDevice(unit);
  edited(st, h, () => M.setName(st.img, 0, 0, 'MINE'));
  edited(st, h, () => M.setName(st.img, 2, 3, 'LATE'));
  const chunks = st.deviceChunks();
  eq(chunks.length, 2, 'two ranges');
  // the first WRITE answered, then the Send stopped (a timeout, a disconnect): the BCR32's RAM
  // holds it, its store doesn't
  const ram = Uint8Array.from(unit);
  ram.set(chunks[0].data, chunks[0].addr);
  st.written(chunks[0].addr, chunks[0].data);
  eq(st.unkeptBytes() > 0, true, 'written, not kept');
  // Read: the unit's RAM comes back with the written bytes
  const kept = st.fromDevice(ram);
  eq(M.cellName(st.img, 0, 0), 'MINE', 'the written name is in the image');
  eq(M.cellName(st.img, 2, 3), 'LATE', 'the unwritten edit is kept as an edit');
  eq(kept > 0, true, 'something kept');
  eq(M.cellName(st.dev, 0, 0), M.cellName(unit, 0, 0), 'the stored name is still the baseline');
  assert(st.deviceDirtyBytes() > 0 && st.isDeviceDirty(M.cellAddr(0, 0) + 8), 'the written name is still to send');
  const again = st.deviceChunks();
  eq(again.length, 1, 'only the unwritten range is left to write');
  eq(again[0].addr, chunks[1].addr);
  // Discard: back to the store's bytes; the RAM now differs from the image, so a Send writes
  // the stored bytes back before it RELOADs
  st.revertToDevice();
  eq(st.deviceDirtyBytes(), 0, 'nothing to store after a discard');
  eq(st.deviceChunks().length, 1, 'but the written range goes back to what the store holds');
  eq(st.deviceChunks()[0].addr, chunks[0].addr);
  // and once a RELOAD answers, everything is kept
  for (const c of st.deviceChunks()) st.written(c.addr, c.data);
  st.committed();
  eq(st.unkeptBytes(), 0, 'kept');
  eqBytes(st.dev, st.ram, 'store and RAM agree');
});

test('defaults: a blank knob switched to 14-bit gets the whole range; a note key its note off', () => {
  const img = M.blankImage();
  M.setEncoder(img, 0, 20, 'type', M.T.CCAH);
  const e = M.readCell(img, 0, 20).enc;
  eq(e.hires, true, '14-bit');
  eq(e.upper, M.HIRES_MAX, 'upper 16383');
  eq(e.lower, 0, 'lower 0');
  assert(e.number >= 1 && e.number <= 31, `MSB number 1-31 (${e.number})`);
  eq(e.mode, 4, 'Acc1');
  M.setEncoder(img, 0, 21, 'type', M.T.CCAB);
  const e7 = M.readCell(img, 0, 21).enc;
  eq(e7.upper, 127, '7-bit: 0-127');
  eq(e7.mode, 4, 'Acc1 too');
  M.setPush(img, 0, M.keyCell(3), 'type', M.PT.NOTE);
  const pu = M.readCell(img, 0, M.keyCell(3)).push;
  eq(pu.lower, 64, 'a note key sends its note off at velocity 64');
  M.setPush(img, 0, M.keyCell(4), 'type', M.PT.CC);
  eq(M.readCell(img, 0, M.keyCell(4)).push.lower, 0, 'a CC key: off value 0');
});

test('names in words, as on the BCR32 and in Night Shift (not the EC4\'s 4 letters)', () => {
  const img = M.blankImage();
  M.setEncoder(img, 0, 0, 'type', M.T.CCAB);
  M.setEncoder(img, 0, 0, 'channel', 15);
  M.setEncoder(img, 0, 0, 'number', 20);
  eq(M.encoderSummary(M.readCell(img, 0, 0).enc), 'CC 20 ch16');
  M.setEncoder(img, 0, 1, 'type', M.T.PBND);
  eq(M.encoderSummary(M.readCell(img, 0, 1).enc), 'Pitch bend ch1');
  M.setEncoder(img, 0, 2, 'type', M.T.CCAH);
  assert(M.encoderSummary(M.readCell(img, 0, 2).enc).startsWith('CC 14-bit '), 'CC 14-bit');
  M.setPush(img, 0, M.keyCell(0), 'type', M.PT.PRGC);
  assert(M.pushSummary(M.readCell(img, 0, M.keyCell(0)).push).startsWith('Prog change'), 'a key\'s program change');
  eq(M.MODES[3].label, 'No acceleration');
  assert(M.ENC_TYPES.every((t) => !/^(PB|AT|PC|CCAb|CCAh|PrgC|PBnd|AftT)$/.test(t.short)), 'no EC4 abbreviations');
});

// ---- the review's open items (2026-11-09)

test('bulk: one field on every cell it applies to; fill channels and numbers ascending', () => {
  const img = M.blankImage();
  for (const c of [0, 1, 2, 3]) M.setEncoder(img, 1, c, 'type', M.T.CCAB);
  M.setEncoder(img, 1, 2, 'type', M.T.PBND); // no number
  eq(B.applyField(img, 1, [0, 1, 2, 3, 4], 'enc', 'channel', 9), 4, 'channel on the four knobs with an encoder (knob 5 is off)');
  assert([0, 1, 2, 3].every((c) => M.readCell(img, 1, c).enc.channel === 9) && M.readCell(img, 1, 4).enc.off, 'knob 5 left alone');
  M.setEncoder(img, 1, 0, 'channel', 14);
  eq(B.fill(img, 1, [0, 1, 2, 3], 'enc', 'channel'), 4);
  eq([0, 1, 2, 3].map((c) => M.readCell(img, 1, c).enc.channel).join(','), '14,15,0,1', 'channels 15, 16, 1, 2: wrapped');
  M.setEncoder(img, 1, 0, 'number', 126);
  eq(B.fill(img, 1, [0, 1, 2, 3], 'enc', 'number'), 3, 'numbers: PB has none');
  eq([0, 1, 3].map((c) => M.readCell(img, 1, c).enc.number).join(','), '126,127,0');
  M.setEncoder(img, 1, 5, 'type', M.T.CCAH);
  M.setEncoder(img, 1, 6, 'type', M.T.CCAH);
  M.setEncoder(img, 1, 5, 'number', 31);
  B.fill(img, 1, [5, 6], 'enc', 'number');
  eq(M.readCell(img, 1, 6).enc.number, 0, 'a 14-bit MSB wraps at 31');
  for (const j of [0, 1]) M.setPush(img, 1, M.keyCell(j), 'type', M.PT.CC);
  eq(B.applyField(img, 1, [M.keyCell(0), M.keyCell(1)], 'push', 'type', M.PT.ACC0), 0, 'no encoder push type on keys');
  eq(B.cellRange(30, 34).join(','), '30,31', 'a range from a knob stays on the knobs');
});

test('bulk: copy several cells, paste them from the first target on; one into many', () => {
  const img = M.blankImage();
  for (const c of [0, 1, 2]) (M.setEncoder(img, 0, c, 'type', M.T.CCAB), M.setEncoder(img, 0, c, 'number', 20 + c), M.setName(img, 0, c, `K${c}`));
  M.setEncoder(img, 0, 1, 'link', 1);
  const recs = B.copyCells(img, 0, [2, 0, 1]);
  eq(recs.length, 3);
  eqBytes(B.pasteCells(img, 2, [29], recs), [29, 30, 31], 'three from knob 30 on');
  eq(M.readCell(img, 2, 30).enc.number, 21);
  eq(M.readCell(img, 2, 31).name, 'K2');
  eq(B.pasteCells(img, 2, [30], recs).length, 2, 'as many as fit: knob 32 is the last');
  assert(!M.readCell(img, 2, 31).enc.link, 'no link on the last knob');
  eqBytes(B.pasteCells(img, 3, [4, 7, 9], [recs[0]]), [4, 7, 9], 'one into every target');
  assert([4, 7, 9].every((c) => M.readCell(img, 3, c).enc.number === 20), 'all knob 1\'s');
});

test('live link: edits of the page in view go by EDIT, again after a page change, back on drop', async () => {
  const mock = new MockBcr32(demoImage(), { speed: 'fast' });
  const dev = connect(mock);
  const info = await dev.identify();
  const store = new Store();
  store.fromDevice(await dev.readAll());
  const ctx = { conn: { dev, info }, devState: await dev.getState(), liveEdit: true, store };
  const live = new LiveLink(() => ctx);
  eq(ctx.devState.page, 0);
  M.setName(store.img, 0, 3, 'LIVE');
  M.setName(store.img, 1, 5, 'P2');
  await live.sync();
  await until(() => mock.edits.size >= 1);
  eq(mock.edits.size, 1, 'only the page in view');
  eq(M.readName(mock.record(3), 8).trimEnd(), 'LIVE', 'knob 4 plays the edit');
  await live.sync();
  eq(mock.stats.edits, 1, 'nothing sent twice');
  mock.setPage(1);
  ctx.devState = await dev.getState();
  live.reset();
  await live.sync();
  await until(() => mock.edits.has(5));
  eq(M.readName(mock.record(5), 8).trimEnd(), 'P2', 'page 2 plays its edit');
  await live.drop();
  await until(() => !mock.edits.size || M.readName(mock.record(5), 8).trimEnd() !== 'P2');
  assert(M.readName(mock.record(5), 8).trimEnd() !== 'P2', 'dropped: the stored cell plays again');
  ctx.liveEdit = false;
  M.setName(store.img, 1, 6, 'OFF');
  const before = mock.stats.edits;
  await live.sync();
  eq(mock.stats.edits, before, 'Play edits off: nothing sent');
  dev.close();
});

test('history: steps with the same key in quick succession merge; another key or a pause does not', () => {
  const img = M.blankImage();
  const hst = new History(img, { mergeMs: 1000 });
  hst.record(() => M.setName(img, 0, 0, 'A'), { key: 'n0', now: 0 });
  hst.record(() => M.setName(img, 0, 0, 'AB'), { key: 'n0', now: 500 });
  eq(hst.done.length, 1, 'typing merges');
  hst.record(() => M.setName(img, 0, 1, 'X'), { key: 'n1', now: 600 });
  hst.record(() => M.setName(img, 0, 0, 'ABC'), { key: 'n0', now: 700 });
  eq(hst.done.length, 3, 'another key in between: a step of its own');
  hst.record(() => M.setName(img, 0, 0, 'ABCD'), { key: 'n0', now: 5000 });
  eq(hst.done.length, 4, 'after a pause: a new step');
  hst.undo();
  hst.undo();
  hst.undo();
  hst.undo();
  eq(M.readCell(img, 0, 0).name, '', 'all undone');
  const a = M.cellAddr(0, 9);
  const was = img[a];
  hst.record(() => (img[a] = 0x21), { key: 'z', now: 9000 });
  hst.record(() => (img[a] = was), { key: 'z', now: 9100 });
  eq(hst.done.length, 0, 'a merge that puts everything back leaves no step');
});

test('store: an edit made while a Send runs stays the editor\'s own after RELOAD', () => {
  const store = new Store();
  store.fromDevice(demoImage());
  M.setName(store.img, 0, 0, 'SENT');
  store.touch(M.cellAddrs(0, 0));
  for (const c of store.deviceChunks()) store.written(c.addr, c.data);
  M.setName(store.img, 0, 1, 'LATE'); // meanwhile
  store.touch(M.cellAddrs(0, 1));
  store.committed();
  const data = Uint8Array.from(store.dev);
  store.fromDevice(data); // a Read
  eq(M.readCell(store.img, 0, 1).name, 'LATE', 'the late edit is kept');
  assert(store.deviceDirtyBytes() > 0, 'and still to send');
  eq(M.readCell(store.img, 0, 0).name, 'SENT');
});

test('sync: a band entry with table B byte 0 past 127 is not used (as the firmware)', () => {
  const img = M.blankImage();
  img.set([0x46, 0x48, 0x32, 2, 0, 1, 1, 1], M.A.SYNC);
  M.setEncoder(img, 0, 0, 'type', M.T.CCAB);
  const a = (2 << 12) | 0x100;
  img[M.syncAAddr(0, 0)] = a >> 8;
  img[M.syncAAddr(0, 0) + 1] = a & 0xFF;
  img[M.syncBAddr(0, 0)] = 0x85;
  img[M.syncBAddr(0, 0) + 1] = 0;
  const hd = M.readSyncHeader(img);
  const s = M.readSync(img, 0, 0);
  assert(M.syncProblem(s, M.readCell(img, 0, 0).enc, hd), 'bit 7 set: a problem');
  img[M.syncBAddr(0, 0)] = 0x05;
  eq(M.syncProblem(M.readSync(img, 0, 0), M.readCell(img, 0, 0).enc, hd), null, '5 bands: used');
});

// ---------------------------------------------------------------- the sequencer (spaces 4-6, 0.39)

const seqMock = (fw = [0, 39]) => new MockBcr32(M.blankImage(), { fw, speed: 'fast', seq: demoSequencer(fw) });
// every chunk starts and ends on a field's boundary, and covers only changed writable fields' bytes
function checkAligned(space, chunks, base = 0) {
  for (const c of chunks) {
    const s = Q.fieldAt(space, c.addr);
    eq(s.start, c.addr, `chunk at ${space}:0x${c.addr.toString(16)} starts a field`);
    const e = Q.fieldAt(space, c.addr + c.data.length - 1);
    eq(e.start + e.size, c.addr + c.data.length, `chunk at ${space}:0x${c.addr.toString(16)} ends a field`);
    assert(c.data.length >= 1 && c.data.length <= 256, 'size');
    eq(c.off, c.addr - base, 'off');
  }
}

test('sequencer, space 4: the project and a track, little-endian, signed trims, round trip', () => {
  const p = freshProject();
  eqBytes(p.slice(0, 5), [1, 16, 32, 64, 64], 'the head');
  Q.setProject(p, 'tempo', 12345);
  eqBytes(p.slice(0x10, 0x12), [0x39, 0x30], 'tempo little-endian');
  Q.setProject(p, 'tempo', 99999);
  eq(Q.readProject(p).tempo, 30000, 'tempo clamped');
  Q.setProject(p, 'scale', Q.SCALES[2].mask);
  eqBytes(p.slice(0x18, 0x1A), [0xAD, 0x05], 'minor: 0x5AD');
  Q.setProject(p, 'scale', 0x0AAA); // without its root: bit 0 added
  eq(Q.readProject(p).scale, 0x0AAB, 'bit 0 always set');
  Q.setJack(p, 2, 5, 3);
  Q.setJack(p, 6, 1, 9); // a gate's kind clamped to 1-4
  Q.setJackHigh(p, 6, true);
  const pr = Q.readProject(p);
  assert(pr.jacks[2].track === 5 && pr.jacks[2].kind === 3 && pr.jacks[6].kind === 4, 'jacks');
  eq(pr.levels, 0x40, 'gate 3 at 10 V: bit 6');
  Q.setJack(p, 2, Q.NONE);
  eqBytes(p.slice(Q.jackAddr(2), Q.jackAddr(2) + 2), [0xFF, 0], 'no source: FF 00');
  for (const [v, b] of [[-20, 0xEC], [20, 0x14], [-2, 0xFE], [-30, 0xEC], [0, 0]]) {
    Q.setTrack(p, 3, 'chordTrim', v);
    eq(p[Q.trackAddr(3) + 9], b, `trim ${v}`);
    eq(Q.readTrack(p, 3).chordTrim, Math.max(-20, v), `trim ${v} back`);
  }
  Q.setTrack(p, 3, 'timbreTrim', -7);
  eq(Q.readTrack(p, 3).timbreTrim, -7, 'TIMBRE trim');
  Q.setTrack(p, 3, 'timbreCc', 128);
  eq(Q.readTrack(p, 3).timbreCc, 128, 'TIMBRE CC none');
  Q.setTrack(p, 3, 'chain', [9, 2]);
  eqBytes(p.slice(Q.trackAddr(3) + 14, Q.trackAddr(3) + 16), [2, 9], 'chain sorted');
  Q.setTrack(p, 3, 'chain', [7, 7]);
  assert(Q.readTrack(p, 3).chain[0] < Q.readTrack(p, 3).chain[1], 'a chain is first < last, as the firmware takes it');
  Q.setTrack(p, 3, 'chain', null);
  eq(Q.readTrack(p, 3).chain, null, 'no chain: FF FF');
  const r = rng(39);
  for (let n = 0; n < 200; n++) {
    const t = Math.floor(r() * 16);
    const v = { machine: Math.floor(r() * 8), channel: Math.floor(r() * 16), output: Math.floor(r() * 4), aType: Math.floor(r() * 5), aCc: Math.floor(r() * 128),
      bType: Math.floor(r() * 5), bCc: Math.floor(r() * 128), muted: Math.floor(r() * 2), chordCc: Math.floor(r() * 128), chordTrim: Math.floor(r() * 41) - 20,
      timbreCc: Math.floor(r() * 129), timbreTrim: Math.floor(r() * 41) - 20, window: Math.floor(r() * 4) };
    for (const [k, x] of Object.entries(v)) Q.setTrack(p, t, k, x);
    const got = Q.readTrack(p, t);
    for (const [k, x] of Object.entries(v)) eq(got[k], x, `track ${t} ${k}`);
  }
});

test('sequencer, spaces 5 and 6: an arrangement and a line, round trip', () => {
  const b = freshArrs();
  const ar0 = Q.readArr(b, 7);
  assert(!ar0.used && ar0.tracks.every((x) => x.chain === null), 'unused');
  Q.setArr(b, 7, 'used', 1);
  Q.setArr(b, 7, 'ownTempo', 1);
  Q.setArr(b, 7, 'tempo', 13550);
  eqBytes(b.slice(64 * 7 + 2, 64 * 7 + 4), [0xEE, 0x34], 'tempo little-endian');
  Q.setArrTrack(b, 7, 15, { sets: 1, muted: 1, line: 63, chain: [16, 31] });
  Q.setArrTrack(b, 7, 0, { sets: 1, line: 5 });
  eqBytes(b.slice(64 * 7 + 4, 64 * 7 + 8), [0x01, 0x80, 0x00, 0x80], 'set and mute bits, little-endian');
  const ar = Q.readArr(b, 7);
  assert(ar.used && ar.ownTempo && ar.tempo === 13550, 'arrangement');
  assert(ar.tracks[15].sets && ar.tracks[15].muted && ar.tracks[15].line === 63 && ar.tracks[15].chain[0] === 16 && ar.tracks[15].chain[1] === 31, 'track 16');
  eq(b[64 * 7 + 24 + 15], 16, 'chain first at 24 + t');
  eq(b[64 * 7 + 40 + 15], 31, 'chain last at 40 + t');
  assert(ar.tracks[0].sets && !ar.tracks[0].muted && ar.tracks[1].sets === false, 'track 1 set, track 2 as is');
  Q.setArrTrack(b, 7, 15, { sets: 0 });
  eq(Q.readArr(b, 7).set, 1, 'track 16 as is again');

  eq(Q.lineAddr(3, 17), 0x800 * (64 * 3 + 17));
  eq(Q.lineName(0), 'T1-1');
  eq(Q.lineName(17), 'T2-2');
  eq(Q.lineName(63), 'T4-16');
  const pitch = Array.from({ length: 64 }, (_, i) => 36 + i);
  const delay = Array.from({ length: 64 }, (_, i) => (i % 3) - 1);
  const l = Q.makeLine({ engine: 1, length: 24, start: 4, offset: 3, step: 5, direction: 2, shuffle: 7, root: 2, scale: 0x0A5 }, [[Q.LANE.PITCH, pitch], [Q.LANE.DELAY, delay]]);
  const hd = Q.readHead(l);
  assert(hd.has && hd.engine === 1 && hd.length === 24 && hd.start === 4 && hd.offset === 3 && hd.step === 5 && hd.direction === 2 && hd.shuffle === 7, 'settings');
  assert(hd.root === 2 && hd.scale === 0x0A5 && hd.lanes === 2 && hd.ids[0] === 16 && hd.ids[1] === 4, 'root, scale, lane ids');
  eqBytes(l.slice(0x40 + 128, 0x40 + 128 + 2), [0xFF, 0xFF], 'DELAY -1: FF FF (signed, little-endian)');
  eqBytes(Q.readLane(l, 0), pitch, 'PITCH');
  eqBytes(Q.readLane(l, 1), delay, 'DELAY signed');
  assert(Q.inLoop(hd, 4) && Q.inLoop(hd, 27) && !Q.inLoop(hd, 28) && !Q.inLoop(hd, 3), 'the loop: steps 5-28');
  Q.setLine(l, 'root', Q.NONE);
  Q.setLine(l, 'scale', 0);
  assert(Q.readHead(l).root === 0xFF && Q.readHead(l).scale === 0, 'the project\'s root and scale');
  Q.setLine(l, 'offset', 20);
  Q.setLine(l, 'length', 8);
  eq(Q.readHead(l).offset, 0, 'offset past the length: 0, as the firmware');
  Q.setLine(l, 'offset', 30);
  eq(Q.readHead(l).offset, 7, 'offset at most length - 1');
  const e = Q.emptyLine();
  assert(!Q.readHead(e).has && Q.readHead(e).length === 16 && Q.readHead(e).root === 0xFF && Q.readHead(e).lanes === 0, 'an empty line');
});

test('sequencer: lanes decode as the unit names them', () => {
  const c = (id, v, ctx) => Q.laneCell(id, v, ctx).t;
  eq(c(Q.LANE.PITCH, 60), 'C3', 'MIDI 60 = C3 (put_note)');
  eq(c(Q.LANE.PITCH, 0), 'C-2');
  eq(c(Q.LANE.PITCH, 13), 'C#-1');
  eq(c(Q.LANE.PITCH, 67, { machine: Q.M.KNIGHTS }), '+7', 'a Knights Sampler: semitones from C4 (60)');
  eq(c(Q.LANE.PITCH, 55, { machine: Q.M.KNIGHTS }), '-5');
  eq(c(Q.LANE.PITCH, 60, { machine: Q.M.KNIGHTS }), '0');
  eq(c(Q.LANE.CHORD, 9 + 64), '7 +8va', 'Generic: type + 32 x octave');
  eq(c(Q.LANE.CHORD, 1 + 32), 'min -8va');
  eq(c(Q.LANE.CHORD, 4 + 32, { machine: Q.M.PLAITS }), 'm7 inv1', 'Plaits: chord + 32 x inversion');
  eq(c(Q.LANE.CHORD, 10 + 64, { machine: Q.M.PLAITS }), 'M inv2');
  eq(c(Q.LANE.CHORD, 3 + 32 * 4, { machine: Q.M.PLAITS }), 'm +1oct');
  eq(c(Q.LANE.CTRL_A, 75 + 256), '75↗', 'CTRL + 256 glides');
  assert(Q.laneCell(Q.LANE.CTRL_A, 75 + 256).glide, 'glide marked');
  eq(c(Q.LANE.CTRL_B, 128), '', '128: off');
  eq(c(Q.LANE.MUTE, 2), '1:2', 'a trig condition');
  eq(c(Q.LANE.MUTE, 21), 'not PRE');
  eq(c(Q.LANE.NOTE_LEN, 4), '1/16');
  eq(c(Q.LANE.REC, 13), '1 bar', 'REC: length + 1');
  eq(c(Q.LANE.REC, 13 - 64), '1 bar-2', 'REC with its own delay, -2 ticks');
  eq(Q.recParts(5 + 32 * 3).delay, 3);
  eq(c(Q.LANE.RETRIG, 3), '×3');
  eq(c(Q.LANE.STEP_LEN, 3), '1½');
  eq(Q.laneName(Q.LANE.SLIDE, { engine: 1 }), 'GLIDE');
  eq(Q.laneName(Q.LANE.SLIDE, { engine: 0 }), 'SLIDE');
  eq(Q.scaleName(0x0FFF), 'chromatic');
  eq(Q.scaleName(Q.SCALES[13].mask), 'whole tone');
  eq(Q.controlName(Q.M.KNIGHTS, 1, 16), 'Start');
});

test('sequencer: the fields byte by byte (writable, read-only, two bytes)', () => {
  const f = (s, a) => Q.fieldAt(s, a);
  assert(f(4, 0x11).start === 0x10 && f(4, 0x11).size === 2 && f(4, 0x11).kind === 'rw', 'tempo: 2 bytes');
  assert(f(4, 0x19).start === 0x18 && f(4, 0x19).size === 2, 'scale: 2 bytes');
  assert(!Q.writable(4, 0x1D) && !Q.writable(4, 0x1E) && !Q.writable(4, 0x1F) && !Q.writable(4, 0x00), 'read-only: the head, recalled, playing');
  assert(Q.writable(4, 0x20) && Q.writable(4, 0x21) && Q.writable(4, 0x22) && !Q.writable(4, 0x23) && !Q.writable(4, 0x24) && !Q.writable(4, 0x40), 'levels, clock out, transpose (0.40); the transpose now read-only; FF bytes');
  assert(f(4, 0x37).start === 0x36 && f(4, 0x37).size === 2, 'a jack: track and kind together');
  const t5 = Q.trackAddr(5);
  assert(Q.writable(4, t5) && Q.writable(4, t5 + 12) && !Q.writable(4, t5 + 13) && Q.writable(4, t5 + 16) && Q.writable(4, t5 + 17) && Q.writable(4, t5 + 28) && !Q.writable(4, t5 + 29), 'a track: 0-12, the chain, follows (0.40), CC 3-8 senders (0.41); not the line playing');
  assert(f(4, t5 + 15).start === t5 + 14 && f(4, t5 + 15).size === 2, 'a track\'s chain: 2 bytes');
  assert(f(5, 64 * 9 + 3).start === 64 * 9 + 2 && f(5, 64 * 9 + 7).start === 64 * 9 + 6, 'tempo, set, mutes: 2 bytes');
  assert(Q.writable(5, 64 * 9 + 55) && !Q.writable(5, 64 * 9 + 56), 'arrangement bytes 56-63: FF');
  const l = Q.lineAddr(2, 9);
  const v45 = [0, 45];
  assert(!Q.writable(6, l, v45) && !Q.writable(6, l + 2) && Q.writable(6, l + 3) && Q.writable(6, l + 11) && !Q.writable(6, l + 12) && !Q.writable(6, l + 0x10), 'a line: bytes 3-11');
  assert(f(6, l + 11).start === l + 10 && f(6, l + 11).size === 2, 'a line\'s scale: 2 bytes');
  assert(Q.writable(6, l, [0, 46]) && !Q.writable(6, l + 0x40, v45) && Q.writable(6, l + 0x41, [0, 46]), '0.46: byte 0 (a line made) and the steps');
  assert(f(6, l + 0x41).start === l + 0x40 && f(6, l + 0x41).size === 2 && f(6, l + 0x7C0).kind === 'res', 'a step: 2 bytes; past the 15 lanes reserved');
});

test('sequencer: Send writes only the changed fields, two-byte fields whole and never split', () => {
  // space 4
  const p = freshProject();
  const p0 = Uint8Array.from(p);
  Q.setProject(p, 'tempo', 12001); // only the low byte changes
  Q.setTrack(p, 2, 'muted', 1);
  Q.setTrack(p, 2, 'chordTrim', -3); // byte 9; byte 8 unchanged
  p[Q.jackAddr(3) + 1] = 2; // a jack's kind alone
  p[Q.P.ARR_LAST] = 4; // read-only: never written
  let ch = Q.seqChunks(4, p, p0);
  checkAligned(4, ch);
  eq(JSON.stringify(ch.map((c) => [c.addr, c.data.length])), JSON.stringify([[0x10, 2], [Q.jackAddr(3), 2], [Q.trackAddr(2) + 7, 1], [Q.trackAddr(2) + 9, 1]]), 'space 4 chunks');
  eqBytes(ch[0].data, [0xE1, 0x2E], 'the tempo whole');
  eq(Q.changedBytes(4, p, p0), 6, 'changed bytes');
  // a run longer than a message is cut between fields only
  const q = Uint8Array.from(p0);
  Q.setProject(q, 'tempo', 15000);
  for (const [k, v] of [['shuffle', 3], ['sync', 1], ['clockIn', 1], ['pcIn', 1], ['pcOut', 2], ['pcCh', 5], ['scale', 0x0AB], ['root', 4]]) Q.setProject(q, k, v);
  for (const max of [3, 5, 7]) {
    ch = Q.seqChunks(4, q, p0, { max });
    checkAligned(4, ch);
    assert(ch.every((c) => c.data.length <= max), `max ${max}`);
    eq(ch.reduce((n, c) => n + c.data.length, 0), 14, `all 14 bytes, the timing's 3 with the shuffle byte (max ${max})`);
  }
  ch = Q.seqChunks(4, q, p0, { max: 2, fw: [0, 50] });
  checkAligned(4, ch);
  assert(ch.every((c) => c.data.length <= 2), 'max 2');
  eq(ch.reduce((n, c) => n + c.data.length, 0), 11, 'to 0.50: all 11 bytes, no timing');
  // space 5
  const a = freshArrs();
  Q.setArr(a, 3, 'used', 1);
  Q.setArr(a, 3, 'set', 0xFFFF);
  const a0 = Uint8Array.from(a);
  Q.setArrTrack(a, 3, 9, { sets: 0 }); // the high byte of the set bits
  ch = Q.seqChunks(5, a, a0);
  eq(JSON.stringify(ch.map((c) => [c.addr, c.data.length])), JSON.stringify([[64 * 3 + 4, 2]]), 'set bits: both bytes');
  Q.setArrTrack(a, 3, 2, { chain: [4, 6] }); // first and last both change: one message
  ch = Q.seqChunks(5, a, a0);
  checkAligned(5, ch);
  const pair = ch.find((c) => c.addr === 64 * 3 + 24 + 2);
  assert(pair && pair.data.length === 17 && pair.data[0] === 4 && pair.data[16] === 6, 'the chain\'s first and last in one WRITE');
  const a1 = Uint8Array.from(a);
  Q.setArrTrack(a, 3, 2, { chain: [4, 9] }); // only the last
  ch = Q.seqChunks(5, a, a1);
  eq(JSON.stringify(ch.map((c) => [c.addr, c.data.length])), JSON.stringify([[64 * 3 + 40 + 2, 1]]), 'only the last: one byte');
  // space 6: a line's region at its base
  const base = Q.lineAddr(5, 33);
  const l = Q.makeLine({ engine: 0, length: 16 }, [[Q.LANE.PITCH, []]]);
  const l0 = Uint8Array.from(l);
  Q.setLine(l, 'scale', 0x801);
  Q.setLine(l, 'direction', 3);
  l[0x40] ^= 1; // a lane: never written
  l[Q.L.UNSAVED] = 1; // read-only
  ch = Q.seqChunks(6, l, l0, { base, fw: [0, 45] });
  checkAligned(6, ch, base);
  eq(JSON.stringify(ch.map((c) => [c.addr - base, c.data.length])), JSON.stringify([[7, 1], [10, 2]]), 'space 6 chunks before 0.46: no steps');
  ch = Q.seqChunks(6, l, l0, { base, fw: [0, 46] });
  checkAligned(6, ch, base);
  eq(JSON.stringify(ch.map((c) => [c.addr - base, c.data.length])), JSON.stringify([[7, 1], [10, 2], [64, 2]]), '0.46: the step too, both its bytes');
  eqBytes(ch[1].data, [0x01, 0x08], 'the scale whole, little-endian');
});

test('sequencer: reads against the mock (0.39): the project, the arrangements, a track\'s line heads, a line', async () => {
  const mock = seqMock();
  const dev = connect(mock);
  const id = await dev.identify();
  assert(id.fwMinor === 39 && Q.seqSupported(id), '0.39');
  let steps = 0;
  const proj = await dev.readRange(4, 0, Q.PROJ_SIZE, () => steps++);
  eq(steps, 3, 'the project: 3 READs');
  eqBytes(proj, mock.seq.read(4, 0, Q.PROJ_SIZE), 'the project');
  eqBytes(proj.slice(Q.P.CLOCK_OUT, Q.P.CLOCK_OUT + 3), [0xFF, 0xFF, 0xFF], '0.39: clock out and the transpose read FF');
  assert(proj.slice(Q.trackAddr(4) + Q.T.FOLLOWS, Q.trackAddr(4) + 32).every((x) => x === 0xFF), '0.39: a track\'s bytes 16-31 read FF');
  const pr = Q.readProject(proj);
  assert(pr.tempo === 12400 && pr.arrLast === 0 && pr.tempoNow === 12400 && Q.scaleName(pr.scale) === 'minor' && pr.root === 9, 'demo project');
  assert(Q.readTrack(proj, 0).machine === Q.M.M303 && Q.readTrack(proj, 2).machine === Q.M.KNIGHTS && Q.readTrack(proj, 5).machine === Q.M.OFF, 'machines');
  eq(Q.readTrack(proj, 3).chordTrim, -2, 'Plaits Chords trim, signed');
  steps = 0;
  const arrs = await dev.readRange(5, 0, Q.ARRS_SIZE, () => steps++);
  eq(steps, 16, 'the arrangements: 16 READs');
  assert(Q.readArr(arrs, 1).ownTempo && Q.readArr(arrs, 1).tempo === 12800 && !Q.readArr(arrs, 3).used, 'arrangements');
  const st = new SeqStore();
  st.proj.fromDevice(0, proj);
  st.arrs.fromDevice(0, arrs);
  const before = mock.stats.reads;
  for (let n = 0; n < Q.LINES; n++) {
    const r = st.line(0, n);
    r.fromDevice(0, await dev.read(Q.lineAddr(0, n), Q.HEAD_SIZE, Q.SP.LINES));
    r.head = true;
  }
  eq(mock.stats.reads - before, 64, 'a track\'s heads: 64 READs of 0x40');
  eqBytes(Array.from({ length: 5 }, (_, n) => Q.readHead(st.peek(0, n).img).has), [1, 1, 1, 0, 0].map(Boolean), 'T1-1 to T1-3 hold something');
  assert(Q.readHead(st.peek(0, 1).img).unsaved && !Q.readHead(st.peek(0, 0).img).unsaved, 'T1-2 unsaved');
  const hd = Q.readHead(st.peek(0, 0).img);
  steps = 0;
  const lanes = await dev.readRange(6, Q.lineAddr(0, 0) + Q.LANES_AT, Q.LANE_SIZE * hd.lanes, () => steps++);
  eq(steps, Math.ceil(hd.lanes / 2), 'two lanes a READ');
  st.peek(0, 0).fromDevice(Q.LANES_AT, lanes);
  const k = hd.ids.indexOf(Q.LANE.PITCH);
  eqBytes(Q.readLane(st.peek(0, 0).img, k).slice(0, 4), [45, 45, 57, 45], 'the acid line\'s pitches');
  const empty = await dev.read(Q.lineAddr(9, 0), Q.HEAD_SIZE, Q.SP.LINES);
  assert(!Q.readHead(empty).has && Q.readHead(empty).root === 0xFF, 'an empty line reads as one');
  await throws(() => dev.read(Q.LINE_SIZE * 1024 - 4, 8, Q.SP.LINES), /code 2|range/, 'past the last line: 7F 10 02');
  assert(!mock.syncOff, 'reads of the sequencer leave the FH-2 sync on');
  dev.close();
});

test('sequencer: WRITE as the firmware takes it (lanes and empty lines refused; read-only, out of range and half fields ignored; 37)', async () => {
  const mock = seqMock();
  const dev = connect(mock);
  const seen = [];
  dev.addEventListener('seq', (e) => seen.push(e.detail.counter));
  const e1 = await throws(() => dev.write(Q.lineAddr(0, 0) + 0x40, [1, 2], Q.SP.LINES), /bad range/, 'a lane');
  eq(e1.status, 1, 'status 1');
  await throws(() => dev.write(Q.lineAddr(0, 0) + 0x3E, [1, 2, 3, 4], Q.SP.LINES), /bad range/, 'into the lanes from the head');
  await throws(() => dev.write(Q.lineAddr(0, 5) + 3, [8], Q.SP.LINES), /bad range/, 'an empty line\'s settings');
  await throws(() => dev.write(Q.SIZE[4] - 1, [0, 0], Q.SP.PROJECT), /past space 4/, 'past the project: not sent');
  const p0 = Uint8Array.from(mock.seq.proj);
  await dev.write(Q.P.ARR_LAST, [5], Q.SP.PROJECT); // read-only
  await dev.write(Q.P.SHUFFLE, [40], Q.SP.PROJECT); // out of range
  await dev.write(Q.P.TEMPO, [0x10], Q.SP.PROJECT); // half the tempo
  await dev.write(Q.P.SCALE, [0xAA, 0x0A], Q.SP.PROJECT); // no root in it
  eqBytes(mock.seq.proj, p0, 'nothing taken');
  await dev.write(Q.trackAddr(1) + 9, [0xEC], Q.SP.PROJECT);
  eq(Q.readTrack(mock.seq.proj, 1).chordTrim, -20, 'a trim of -20 taken');
  await dev.write(Q.trackAddr(4), [Q.M.KNIGHTS], Q.SP.PROJECT);
  const k = Q.readTrack(mock.seq.proj, 4);
  assert(k.machine === Q.M.KNIGHTS && k.aCc === 16 && k.bCc === 17, 'a Knights Sampler: Start and Decay on its senders');
  await dev.write(Q.trackAddr(4) + 14, [5], Q.SP.PROJECT); // the chain's first alone, its last FF: not a chain
  eq(Q.readTrack(mock.seq.proj, 4).chain, null, 'half a chain ignored');
  await dev.write(Q.arrAddr(10) + 8 + 2, [7], Q.SP.ARRS);
  let ar = Q.readArr(mock.seq.arrs, 10);
  assert(ar.used && ar.set === 0xFFFF && ar.tracks[2].line === 7 && ar.tempo === 12400 && !ar.ownTempo, 'a write makes an unused one used: every track, the project\'s tempo');
  await dev.write(Q.arrAddr(10), [0], Q.SP.ARRS);
  ar = Q.readArr(mock.seq.arrs, 10);
  assert(!ar.used && ar.tracks[2].line === 0, 'used 0 clears it');
  await dev.write(Q.lineAddr(0, 2) + 3, [40, 2, 50], Q.SP.LINES);
  const hd = Q.readHead(mock.seq.lineBytes(Q.lineIndex(0, 2)));
  assert(hd.length === 40 && hd.start === 2 && hd.offset === 0 && hd.unsaved, 'a line: length and start taken, offset past the length 0, unsaved');
  await until(() => seen.length >= 1);
  assert(seen.length >= 1 && seen.every((c) => c >= 0 && c < 128), '37 counter after the WRITEs');
  assert(!mock.syncOff, 'the sequencer\'s WRITEs leave the FH-2 sync on');
  dev.close();
});

test('sequencer: Send against the mock, then read back; Read keeps edits field by field', async () => {
  const mock = seqMock();
  const dev = connect(mock);
  const st = new SeqStore();
  st.proj.fromDevice(0, await dev.readRange(4, 0, Q.PROJ_SIZE));
  st.arrs.fromDevice(0, await dev.readRange(5, 0, Q.ARRS_SIZE));
  const line = st.line(1, 0);
  line.fromDevice(0, await dev.read(Q.lineAddr(1, 0), Q.HEAD_SIZE, Q.SP.LINES));
  Q.setProject(st.proj.img, 'tempo', 13000);
  Q.setTrack(st.proj.img, 5, 'machine', Q.M.GENERIC);
  Q.setTrack(st.proj.img, 5, 'chordTrim', -4);
  Q.setArr(st.arrs.img, 2, 'ownTempo', 1);
  Q.setArr(st.arrs.img, 2, 'tempo', 9000);
  Q.setArrTrack(st.arrs.img, 2, 4, { sets: 1, line: 12, chain: [12, 14] });
  Q.setLine(line.img, 'length', 12);
  Q.setLine(line.img, 'scale', Q.SCALES[5].mask);
  eq(st.summary(), 'project, 1 track, 1 line, 1 arrangement', 'summary');
  const chunks = st.chunks();
  for (const c of chunks) checkAligned(c.space, [c], c.region.base);
  const writes = mock.stats.writes;
  for (const c of chunks) {
    await dev.write(c.addr, c.data, c.space);
    c.region.written(c.off, c.data);
  }
  eq(mock.stats.writes - writes, chunks.length, 'one WRITE a chunk');
  eq(st.dirtyBytes(), 0, 'nothing left to send');
  st.proj.fromDevice(0, await dev.readRange(4, 0, Q.PROJ_SIZE));
  st.arrs.fromDevice(0, await dev.readRange(5, 0, Q.ARRS_SIZE));
  line.fromDevice(0, await dev.read(Q.lineAddr(1, 0), Q.HEAD_SIZE, Q.SP.LINES));
  eqBytes(st.proj.img, mock.seq.read(4, 0, Q.PROJ_SIZE), 'the project as sent');
  eqBytes(st.arrs.img, mock.seq.arrs, 'the arrangements as sent');
  const ar = Q.readArr(mock.seq.arrs, 2);
  assert(ar.ownTempo && ar.tempo === 9000 && ar.tracks[4].sets && ar.tracks[4].line === 12 && ar.tracks[4].chain[1] === 14, 'arrangement 3 on the unit');
  assert(Q.readHead(mock.seq.lineBytes(Q.lineIndex(1, 0))).length === 12 && Q.readTrack(mock.seq.proj, 0).playing === 0, 'the line on the unit');
  // the unit changes the shuffle and the tempo while the editor has its own tempo: the edit stays
  Q.setProject(st.proj.img, 'tempo', 14000);
  mock.seq.proj[Q.P.SHUFFLE] = 9;
  Q.put16(mock.seq.proj, Q.P.TEMPO, 11000);
  const kept = st.proj.fromDevice(0, await dev.readRange(4, 0, Q.PROJ_SIZE));
  assert(kept === 2 && Q.readProject(st.proj.img).tempo === 14000 && Q.readProject(st.proj.img).shuffle === 9, 'the tempo edit kept, the shuffle taken');
  eq(Q.readProject(st.proj.dev).tempo, 11000, 'the baseline is the unit\'s');
  st.revertAll();
  eq(Q.readProject(st.proj.img).tempo, 11000, 'Discard: the unit\'s');
  dev.close();
});

test('sequencer: undo covers its edits beside the cells (History regions)', () => {
  const img = M.blankImage();
  const st = new SeqStore();
  st.proj.fromDevice(0, freshProject());
  const l = st.line(2, 3);
  l.fromDevice(0, Q.makeLine({ length: 16 }, []).slice(0, Q.HEAD_SIZE));
  const hist = new History(img, { regions: () => st.regions() });
  hist.record(() => Q.setTrack(st.proj.img, 7, 'channel', 9));
  hist.record(() => Q.setLine(l.img, 'length', 5));
  hist.record(() => M.setName(img, 0, 0, 'ABC'));
  eq(M.cellName(img, 0, 0), 'ABC');
  hist.undo();
  hist.undo();
  eq(Q.readHead(l.img).length, 16, 'the line\'s length back');
  const step = hist.undo();
  eq(Q.readTrack(st.proj.img, 7).channel, 7, 'the channel back');
  const where = SeqStore.locate(step.changes.keys().next().value);
  assert(where.space === 4 && where.t === 7, 'the step points at track 8');
  hist.redo();
  hist.redo();
  assert(Q.readTrack(st.proj.img, 7).channel === 9 && Q.readHead(l.img).length === 5, 'redone');
  const w2 = SeqStore.locate([...hist.done[1].changes.keys()][0]);
  assert(w2.space === 6 && w2.t === 2 && w2.n === 3, 'a line step points at T1-4 of track 3');
  eq(st.dirtyBytes(), 2, 'two bytes to send');
});

test('sequencer: the 0.39 gate', async () => {
  assert(!Q.seqSupported({ fwMajor: 0, fwMinor: 38 }) && Q.seqSupported({ fwMajor: 0, fwMinor: 39 }) && Q.seqSupported({ fwMajor: 1, fwMinor: 0 }), 'IDENTIFY');
  const old = seqMock([0, 38]);
  eq(old.seq, null, 'a 0.38 unit has no sequencer spaces');
  const dev = connect(old);
  const e = await throws(() => dev.read(0, 64, Q.SP.PROJECT), /bad range/, 'READ 4 before 0.39: 7F 10 02');
  assert(e.cmd === 0x10 && e.code === 2, '7F 10 02');
  await throws(() => dev.write(0x10, [1, 2], Q.SP.PROJECT), /bad range/, 'WRITE 4 before 0.39: status 1');
  dev.close();
  const unit = SeqUnit.fromJSON(JSON.parse(JSON.stringify(demoSequencer().toJSON())));
  eqBytes(unit.proj, demoSequencer().proj, 'the demo kept in the browser comes back');
  eq(unit.lines.size, demoSequencer().lines.size, 'its lines');
  const r = new Region(5, 64);
  eq(r.dirtyBytes(), 0, 'nothing to send before a read');
});

test('sequencer 0.40: clock out, the transpose, a track that follows it; retrig rolls and NEI decoded', async () => {
  const mock = seqMock([0, 40]);
  const dev = connect(mock);
  await dev.write(Q.P.CLOCK_OUT, [6, 3, 9], Q.SP.PROJECT); // DIN A+B, channel 3, the transpose (read-only)
  const p = Q.readProject(mock.seq.proj);
  assert(p.clockOut === 6 && p.transposeCh === 3 && p.transpose === 0, 'clock out and the channel taken, the transpose read-only');
  eq(Q.readTrack(mock.seq.proj, 2).follows, 0, 'tracks fixed at first');
  await dev.write(Q.trackAddr(2) + Q.T.FOLLOWS, [1], Q.SP.PROJECT);
  eq(Q.readTrack(mock.seq.proj, 2).follows, 1, 'TR3 follows it');
  const img = Uint8Array.from(mock.seq.proj);
  Q.setProject(img, 'clockOut', 9);
  Q.setTrack(img, 2, 'follows', 0);
  assert(img[Q.P.CLOCK_OUT] === 7 && Q.readTrack(img, 2).follows === 0, 'set: clamped to all; fixed again');
  eq(Q.fieldAt(Q.SP.PROJECT, Q.P.TRANSPOSE).kind, 'ro', 'the transpose now: read-only');
  const r = Q.retrigParts(2 + 16 * 3 - 256 * 5);
  assert(r.notes === 2 && r.steps === 4 && r.fade === -5, '2 a step over 4 steps, fading out 5');
  const c = Q.laneCell(Q.LANE.RETRIG, 2 + 16 * 3 - 256 * 5);
  eq(c.t, '×2 4st ↘5', 'its cell');
  eq(Q.laneCell(Q.LANE.RETRIG, 3).t, '×3', 'a 0.39 value: 3 in the step');
  eq(Q.laneCell(Q.LANE.RETRIG, 0).dim, true, 'one: resting');
  eq(Q.GATE_VALUES[22], 'NEI', 'NEI');
  eq(Q.GATE_VALUES[23], 'not NEI', 'not NEI');
  dev.close();
});

test('sequencer 0.41: the CC machine: machine 8, CC 3-8 senders as pairs, its lanes named and read as CTRL', async () => {
  const mock = seqMock([0, 41]);
  const dev = connect(mock);
  await dev.write(Q.trackAddr(6), [Q.M.CC], Q.SP.PROJECT);
  let tr = Q.readTrack(mock.seq.proj, 6);
  assert(tr.machine === Q.M.CC && tr.ccSenders[0].type === 1 && tr.ccSenders[0].cc === 16 && tr.ccSenders[5].cc === 21, 'CC 3-8 send CC 16-21 at first');
  await dev.write(Q.trackAddr(6) + Q.T.CC_SENDERS + 2, [4, 0], Q.SP.PROJECT); // CC 4: pitch bend
  tr = Q.readTrack(mock.seq.proj, 6);
  eq(tr.ccSenders[1].type, 4, 'CC 4 sends pitch bend');
  const img = Uint8Array.from(mock.seq.proj);
  Q.setCcSender(img, 6, 7, 1, 200);
  eq(Q.readTrack(img, 6).ccSenders[5].cc, 127, 'set: clamped');
  eq(Q.fieldAt(Q.SP.PROJECT, Q.trackAddr(6) + Q.T.CC_SENDERS + 1).start, Q.trackAddr(6) + Q.T.CC_SENDERS, 'a sender: one field of two bytes');
  eq(Q.laneName(24), 'CC 3', 'lane 24: CC 3');
  eq(Q.laneName(Q.LANE.CTRL_A, { machine: Q.M.CC }), 'CC 1', 'CTRL alpha on a CC machine: CC 1');
  eq(Q.laneCell(29, 64 + 256).t, '64↗', 'CC 8 at 64, gliding');
  eq(Q.MACHINES[Q.M.CC], 'CC machine', 'its name');
  dev.close();
});

// ---------------------------------------------------------------- the sequencer: the review of 2026-11-21

// a store read from a mock of firmware fw, as the editor connects
async function seqLinked(fw = [0, 41]) {
  const mock = seqMock(fw);
  const dev = connect(mock);
  const st = new SeqStore();
  st.connected(fw);
  await st.readAll(dev);
  return { mock, dev, st, unit: () => mock.seq.read(4, 0, Q.PROJ_SIZE) };
}
const json = (x) => JSON.stringify(x);

test('sequencer Send: a line the unit refuses (emptied there) drops its edits, named; the rest and the next Send go on', async () => {
  const { mock, dev, st, unit } = await seqLinked();
  for (let n = 0; n < 3; n++) await st.readLine(dev, 0, n, false);
  const hist = new History(M.blankImage(), { regions: () => st.regions() });
  hist.record(() => Q.setLine(st.peek(0, 1).img, 'length', 8)); // T1-2
  Q.setProject(st.proj.img, 'tempo', 13000);
  Q.setLine(st.peek(0, 2).img, 'direction', 1); // T1-3
  mock.seq.lines.delete(Q.lineIndex(0, 1)); // T1-2 cleared on the unit
  const r = await st.send(dev);
  eq(json(r.refused), json(['track 1 T1-2']), 'the line refused, by name');
  eq(r.sent, 'project, 1 line', 'the rest sent');
  assert(Q.readProject(unit()).tempo === 13000 && Q.readHead(mock.seq.lineBytes(Q.lineIndex(0, 2))).direction === 1, 'the tempo and T1-3 on the unit');
  assert(!Q.readHead(st.peek(0, 1).img).has, 'T1-2 read back: empty');
  eq(st.dirtyBytes(), 0, 'nothing stays to send');
  hist.undo();
  hist.redo(); // the length edit again, on a line that's empty now
  st.tidy();
  eq(st.dirtyBytes(), 0, 'an undo or redo onto an emptied line: nothing to send');
  Q.setLine(st.peek(0, 2).img, 'length', 5);
  mock.seq.lines.delete(Q.lineIndex(0, 2));
  await st.readLine(dev, 0, 2, false);
  eq(st.dirtyBytes(), 0, 'a Read of a line emptied on the unit drops its edits');
  dev.close();
});

test('sequencer Send: one that stops partway reads back what it wrote first', async () => {
  const { mock, dev, st } = await seqLinked();
  st.proj.img[Q.P.SHUFFLE] = 40; // past the unit's range: ignored there
  Q.setTrack(st.proj.img, 3, 'muted', 0);
  let n = 0;
  const flaky = { read: (...a) => dev.read(...a), readRange: (...a) => dev.readRange(...a), write: (...a) => (++n === 2 ? Promise.reject(new Error('no reply')) : dev.write(...a)) };
  await throws(() => st.send(flaky), /no reply/, 'the second WRITE fails');
  eq(mock.seq.proj[Q.P.SHUFFLE], 4, 'the unit kept its shuffle');
  eq(st.proj.img[Q.P.SHUFFLE], 4, 'read back: the shuffle the unit ignored shows its value again');
  eq(json(st.chunks().map((c) => c.addr)), json([Q.trackAddr(3) + Q.T.MUTED]), 'the WRITE that failed stays to send');
  await throws(() => st.send(dev, { stop: () => 'Send cancelled.' }), /cancelled/, 'a cancel');
  eq(st.dirtyBytes(), 1, 'a cancel before the first WRITE: still to send');
  dev.close();
});

test('sequencer: Clear sends byte 0, its undo the arrangement whole; Use then no track set writes set 0; an arrangement cleared on the unit drops its edits', async () => {
  const { mock, dev, st } = await seqLinked();
  const hist = new History(M.blankImage(), { regions: () => st.regions() });
  const b = 1; // arr 2: its own tempo 128, tracks 1-3 set
  const before = mock.seq.read(5, Q.arrAddr(b), Q.ARR_SIZE);
  const step = hist.record(() => st.clearArr(b));
  const empty = freshArrs().subarray(Q.arrAddr(b), Q.arrAddr(b) + Q.ARR_SIZE);
  eq(step.changes.size, before.filter((x, k) => x !== empty[k]).length, 'the undo step holds the whole arrangement');
  eq(json(st.chunks().map((c) => [c.addr, [...c.data]])), json([[Q.arrAddr(b), [0]]]), 'Clear: byte 0 alone');
  await st.send(dev);
  assert(!Q.readArr(mock.seq.arrs, b).used, 'cleared on the unit');
  hist.undo();
  const ch = st.chunks();
  assert(ch.length === 1 && ch[0].addr === Q.arrAddr(b) && ch[0].data.length === Q.ARR_USED, 'undone: its 56 bytes in one WRITE');
  await st.send(dev);
  eqBytes(mock.seq.read(5, Q.arrAddr(b), Q.ARR_SIZE), before, 'arr 2 back on the unit as it was');
  eq(st.dirtyBytes(), 0, 'nothing left');
  const a = 9;
  hist.record(() => st.useArr(a));
  for (let t = 0; t < Q.TRACKS; t++) hist.record(() => Q.setArrTrack(st.arrs.img, a, t, { sets: 0 }));
  await st.send(dev);
  const got = Q.readArr(mock.seq.arrs, a);
  assert(got.used && got.set === 0 && got.tempo === 12400 && !got.ownTempo, 'arr 10 used, no track set');
  Q.setArr(st.arrs.img, a, 'tempo', 9000);
  await dev.write(Q.arrAddr(a), [0], Q.SP.ARRS); // cleared on the unit meanwhile
  await st.readAll(dev);
  eq(st.dirtyBytes(), 0, 'its edits go: a WRITE would make it used again');
  const x = freshArrs();
  x[Q.arrAddr(4) + Q.A.TEMPO] = 7;
  eq(Q.seqChunks(Q.SP.ARRS, x, freshArrs()).length, 0, 'an arrangement unused here and there sends nothing');
  dev.close();
});

test('sequencer: what the unit\'s firmware lacks is neither shown as kept nor sent nor taken (0.39, 0.40); the mock goes by its fw', async () => {
  const { mock, dev, st, unit } = await seqLinked([0, 39]);
  const seen = [];
  dev.addEventListener('seq', (e) => seen.push(e.detail.counter));
  const before = unit();
  await dev.write(Q.P.CLOCK_OUT, [6, 3], Q.SP.PROJECT);
  await dev.write(Q.trackAddr(2) + Q.T.FOLLOWS, [1, 4, 0], Q.SP.PROJECT);
  await dev.write(Q.trackAddr(2), [Q.M.CC], Q.SP.PROJECT);
  eqBytes(unit(), before, '0.39 takes none of clock out, the transpose, follows, CC 3, machine 8');
  eq(Q.readTrack(unit(), 4).machine, Q.M.OFF, 'the demo of a 0.39 unit has no CC track');
  Q.setProject(st.proj.img, 'clockOut', 6);
  Q.setTrack(st.proj.img, 2, 'follows', 1);
  Q.setCcSender(st.proj.img, 2, 3, 4, 0);
  Q.setProject(st.proj.img, 'shuffle', 7);
  eq(json(st.chunks().map((c) => c.addr)), json([Q.P.SHUFFLE]), 'to a 0.39 unit only the shuffle goes');
  const r = await st.send(dev);
  assert(!r.notTaken.length && !r.refused.length, 'all taken');
  assert(st.proj.img[Q.P.CLOCK_OUT] === 0xFF && Q.readTrack(st.proj.img, 2).follows === 0xFF, 'read back: what the unit has, FF');
  eq(st.dirtyBytes(), 0, 'nothing pending');
  await until(() => seen.length >= 1);
  eq(seen.length, 1, 'one 37: the shuffle, not the WRITEs it ignored');
  assert(!Q.machinesFor([0, 40]).includes(Q.M.CC) && Q.machinesFor([0, 41]).includes(Q.M.CC), 'the CC machine from 0.41');
  dev.close();
  const m40 = seqMock([0, 40]);
  const d40 = connect(m40);
  await d40.write(Q.trackAddr(2), [Q.M.CC], Q.SP.PROJECT);
  await d40.write(Q.trackAddr(2) + Q.T.FOLLOWS, [1, 4, 0], Q.SP.PROJECT);
  const t = Q.readTrack(await d40.readRange(4, 0, Q.PROJ_SIZE), 2);
  assert(t.machine === Q.M.KNIGHTS && t.follows === 1 && t.ccSenders[0].type === 0xFF, '0.40: follows taken; machine 8 and CC 3 not');
  d40.close();
});

test('sequencer mock as the firmware: PC channel 10 at first, a machine\'s own controls as CTL_NAMES has them, a longer line repeats its steps, 37 only on a change', () => {
  eq(freshProject()[Q.P.PC_CH], 9, 'PC channel 10 at first');
  const u = new SeqUnit();
  const r = Q.trackAddr(0);
  u.write(4, r + Q.T.A_TYPE, [1, 74, 4, 0]); // CC 74, pitch bend
  u.write(4, r, [Q.M.P2K]);
  let t = Q.readTrack(u.proj, 0);
  assert(t.aType === 1 && t.aCc === 21 && t.bType === 4, 'Proteus 2000: CC 74 becomes Tone, pitch bend is one of its own');
  u.write(4, r + Q.T.A_TYPE, [1, 18, 0, 0]);
  u.write(4, r, [Q.M.KNIGHTS]);
  t = Q.readTrack(u.proj, 0);
  assert(t.aCc === 18 && t.bType === 0, 'a Knights Sampler: Feedback kept, off stays off');
  u.lines.set(Q.lineIndex(1, 0), Q.makeLine({ length: 4, start: 2, filled: 4 }, [[Q.LANE.PITCH, [0, 0, 60, 62, 64, 65]]]));
  u.write(6, Q.lineAddr(1, 0) + Q.L.LENGTH, [10]);
  const l = u.lineBytes(Q.lineIndex(1, 0));
  eq(Q.readHead(l).filled, 10, 'filled: the new length');
  eqBytes(Q.readLane(l, 0).slice(2, 12), [60, 62, 64, 65, 60, 62, 64, 65, 60, 62], 'its 4 steps repeat from its start');
  u.write(6, Q.lineAddr(1, 0) + Q.L.LENGTH, [3]);
  assert(Q.readHead(l).length === 3 && Q.readHead(l).filled === 10, 'shorter: the steps past it kept');
  let n = 0;
  u.onChange = () => n++;
  u.write(4, Q.P.TEMPO, u.proj.slice(Q.P.TEMPO, Q.P.TEMPO + 2)); // as it is
  u.write(4, Q.P.SHUFFLE, [60]); // out of range
  u.write(5, Q.arrAddr(20) + 60, [1]); // an unused one's spare bytes
  eq(n, 0, 'no change, no 37');
  u.write(4, Q.P.SHUFFLE, [3]);
  eq(n, 1, 'a change: 37');
});

test('sequencer: a 37 reads space 4 first; a seam stops there; the lines changed on the unit go stale, the track in view read again; the editor\'s own Send is no change', async () => {
  const { mock, dev, st } = await seqLinked();
  await st.readHeads(dev, 0);
  await st.readHeads(dev, 1);
  let reads = mock.stats.reads;
  mock.seq.nextLine(0); // a seam: track 1 goes on to T1-2
  eq(await st.refresh(dev, { own: false }), 'seam');
  eq(mock.stats.reads - reads, 3, 'space 4 only');
  assert(st.trackState(0) === 'read' && st.trackState(1) === 'read', 'no "changed on the unit" for a seam');
  assert(st.peek(0, 0).stale && st.peek(0, 1).stale && !st.peek(0, 2).stale, 'the lines playing before and after: read again when shown');
  mock.seq.lines.get(Q.lineIndex(1, 1))[Q.L.LENGTH] = 5; // an edit of a line on the unit
  reads = mock.stats.reads;
  eq(await st.refresh(dev, { t: 1, n: 1, own: false }), 'lines');
  eq(st.trackState(0), 'stale', 'track 1: changed on the unit');
  eq(st.trackState(1), 'read', 'track 2, in view: its heads read again');
  eq(Q.readHead(st.peek(1, 1).img).length, 5, 'its line as the unit has it');
  await st.readHeads(dev, 0);
  Q.setProject(st.proj.img, 'shuffle', 7);
  await st.send(dev);
  eq(await st.refresh(dev, {}), '', 'the echo of its own Send');
  eq(st.trackState(0), 'read', 'nothing stale');
  mock.seq.recall(1);
  eq(await st.refresh(dev, { own: false }), 'project', 'a recall: the project, then the arrangements');
  dev.close();
});

test('sequencer: a Read keeps only the bits edited here of the jacks\' levels and an arrangement\'s tracks set', async () => {
  const { mock, dev, st } = await seqLinked();
  Q.setJackHigh(st.proj.img, 5, true); // here: Gate 2 at 10 V
  await dev.write(Q.P.LEVELS, [mock.seq.proj[Q.P.LEVELS] | 0x04], Q.SP.PROJECT); // there: CV 3 at 0-10 V
  const set = Q.readArr(mock.seq.arrs, 0).set;
  Q.setArrTrack(st.arrs.img, 0, 7, { sets: 1 }); // here: track 8
  await dev.write(Q.arrAddr(0) + Q.A.SET, [(set | 0x200) & 0xFF, (set | 0x200) >> 8], Q.SP.ARRS); // there: track 10
  await st.readAll(dev);
  eq(st.proj.img[Q.P.LEVELS], 0x01 | 0x04 | 0x20, 'the levels: both');
  eq(Q.readArr(st.arrs.img, 0).set, set | 0x200 | 0x80, 'the tracks set: both');
  await st.send(dev);
  assert(mock.seq.proj[Q.P.LEVELS] === 0x25 && Q.readArr(mock.seq.arrs, 0).set === (set | 0x280), 'both on the unit');
  dev.close();
});

test('sequencer: fields by name, the senders and TIMBRE as pairs; Send names what the unit didn\'t take; another layout is read-only', async () => {
  const t3 = Q.trackAddr(2);
  assert(Q.fieldAt(4, t3 + 4).start === t3 + 3 && Q.fieldAt(4, t3 + 6).start === t3 + 5 && Q.fieldAt(4, t3 + 11).start === t3 + 10, 'CTRL α, β, TIMBRE: pairs');
  eq(Q.fieldAt(4, t3).name, 'track 3 machine');
  eq(Q.fieldAt(4, Q.jackAddr(5) + 1).name, 'Gate 2');
  eq(Q.fieldAt(5, Q.arrAddr(1) + 3).name, 'arr 2 tempo');
  eq(Q.fieldAt(5, Q.arrAddr(1) + Q.A.CHAIN_HI + 3).name, 'arr 2 track 4 chain');
  eq(Q.fieldAt(6, Q.lineAddr(0, 1) + 3).name, 'track 1 T1-2 length');
  const { mock, dev, st } = await seqLinked();
  st.proj.img[t3 + Q.T.WINDOW] = 7; // past the unit's range
  Q.setTrack(st.proj.img, 2, 'muted', 1);
  const r = await st.send(dev);
  eq(json(r.notTaken), json(['track 3 TIME']), 'not taken, by name');
  eq(Q.readTrack(st.proj.img, 2).window, 2, 'it shows the unit\'s again');
  dev.close();
  mock.seq.proj[0] = 2; // a layout this editor doesn't know
  const dev2 = connect(mock);
  await st.readAll(dev2);
  Q.setProject(st.proj.img, 'shuffle', 9);
  assert(st.readOnly && !st.chunks().length && !st.dirtyBytes(), 'read-only: nothing to send');
  dev2.close();
});

test('sequencer: as connected brings back the project, the arrangements and the lines as first read', async () => {
  const { mock, dev, st, unit } = await seqLinked();
  await st.readLine(dev, 0, 2, false);
  const p0 = unit();
  const a0 = mock.seq.read(5, 0, Q.ARRS_SIZE);
  Q.setProject(st.proj.img, 'tempo', 15000);
  Q.setTrack(st.proj.img, 1, 'channel', 9);
  Q.setLine(st.peek(0, 2).img, 'length', 12);
  st.clearArr(2);
  await st.send(dev);
  assert(st.differsFromConnected(), 'sent: it differs');
  st.asConnected();
  eq(st.summary(), 'project, 1 track, 1 line, 1 arrangement', 'all of it to send');
  await st.send(dev);
  eqBytes(unit().subarray(0, Q.TRACK_AT), p0.subarray(0, Q.TRACK_AT), 'the project');
  eq(Q.readTrack(unit(), 1).channel, 1, 'track 2');
  eq(Q.readHead(mock.seq.lineBytes(Q.lineIndex(0, 2))).length, 32, 'T1-3');
  eqBytes(mock.seq.read(5, 0, Q.ARRS_SIZE), a0, 'the arrangements, arr 3 back');
  assert(!st.differsFromConnected(), 'as connected');
  dev.close();
});

test('sequencer: a Plaits Chords chord past 95 (0.42: chord + 32 x inversion step, to 619) decodes whole; names as the unit\'s', () => {
  const c = (v) => Q.laneCell(Q.LANE.CHORD, v, { machine: Q.M.PLAITS }).t;
  eq(c(3 + 32 * 7), 'm inv3+1');
  eq(c(4 + 32 * 5), 'm7 inv1+1');
  eq(c(10 + 32 * 19), 'M inv3+4', 'the last step');
  eq(c(619), 'M inv3+4', '619: chord 11 as the last, as the unit');
  eq(c(3 + 32 * 12), 'm +3oct');
  const l = Q.makeLine({}, [[Q.LANE.CHORD, [619, 3 + 32 * 12]]]);
  eqBytes(Q.readLane(l, 0).slice(0, 2), [619, 387], 'the lane read back unclamped');
  eq(Q.MACHINE_SHORT[Q.M.PLAITS], 'Plaits Ch.');
  eq(Q.MACHINE_SHORT[Q.M.P2K], 'Proteus 2K');
  assert(Q.cvKinds(Q.M.CC)[4] === 'CC 1' && Q.cvKinds(Q.M.CC)[5] === 'CC 2' && Q.cvKinds(Q.M.M303)[4] === 'CTRL α', 'a CV jack on a CC track: CC 1, CC 2');
});

test('fine note lengths, 5 and 7 a step, rolls of 5 and 7 steps (0.45)', () => {
  const c = (v) => Q.laneCell(Q.LANE.NOTE_LEN, v);
  eq(c(4).t, '1/16', 'a note value by name');
  eq(c(13).t, '2 bars t');
  eq(c(16 + 13).t, '1.08', '130 ticks: 1.08 16ths');
  eq(c(16 + 7).t, '0.58');
  eq(c(16 + 130).t, '10.8', 'from 10 16ths one decimal');
  eq(c(16 + 752).t, '62.7');
  eq(c(16 + 13).title, '1.08 16ths (130 ticks)');
  eq(Q.noteLenTicks(16), 60, 'nonsense: the default, a 32nd');
  const r = (n, l, f) => Q.retrigParts(n + 16 * l + 256 * f);
  eq(r(5, 0, 0).notes, 5, '5 a step');
  eq(r(7, 0, 0).notes, 7, '7 a step');
  eq(r(2, 6, 0).steps, 5, 'l 6: a roll of 5 steps');
  eq(r(2, 7, -3).steps, 7, 'l 7: 7 steps');
  eq(r(2, 4, 0).steps, 6, 'the old ones where they were');
  eq(Q.laneCell(Q.LANE.RETRIG, 7 + 16 * 7).t, '×7 7st');
  eq(Q.laneCell(Q.LANE.STEP_LEN, 5).t, '2½', '2 1/2 steps');
  eq(Q.laneCell(Q.LANE.STEP_LEN, 7).t, '3½', '3 1/2 steps');
});

test("0.46: a line's steps by name (seqops): lanes, words, ops, describe", () => {
  eq(O.machineLanes(Q.M.TD3).map((l) => l.name).join(' '), 'PITCH ACCENT MUTE DELAY GATE SLIDE CTRL α CTRL β SKIP STEP LEN RETRIG', 'an M303 or TD-3');
  eq(O.machineLanes(Q.M.KNIGHTS).map((l) => l.name).join(' '), 'PITCH VELO MUTE DELAY LENGTH CTRL α CTRL β REC SKIP STEP LEN RETRIG', 'a Knights Sampler: REC, no glide or chord');
  eq(O.machineLanes(Q.M.CC).length, 12, 'a CC machine: its 12');
  eq(O.laneByName(Q.M.GENERIC, 'ctrl α').id, Q.LANE.CTRL_A, 'CTRL α by name, the Greek letter upper-cased too');
  eq(O.laneByName(Q.M.M303, 'vel').id, Q.LANE.ACCENT, 'VEL on an M303 is its accent');
  eq(O.laneByName(Q.M.CC, 'CC 3').id, 24);
  eq(JSON.stringify(O.parseSteps('1-16/4')), '[0,4,8,12]');
  eq(JSON.stringify(O.parseSteps('loop', { start: 62, length: 4 })), '[62,63,0,1]', 'the loop wraps from its start');
  const v = (id, x, m = Q.M.GENERIC) => O.parseValue(id, x, m);
  eq(v(Q.LANE.PITCH, 'C3'), 60);
  eq(v(Q.LANE.PITCH, 'Bb2'), 58, 'Bb2 as A#2 (60 = C3)');
  eq(v(Q.LANE.MUTE, '!fill'), Q.GATE_VALUES.indexOf('not FILL'));
  eq(v(Q.LANE.MUTE, 12), 12, 'a number: the raw value (75%)');
  eq(v(Q.LANE.NOTE_LEN, '1/16'), 4);
  eq(v(Q.LANE.NOTE_LEN, 1.5), 16 + 18, 'a dotted 16th: 180 ticks');
  eq(v(Q.LANE.NOTE_LEN, '120t'), 4, 'ticks that are a note value: its code');
  eq(v(Q.LANE.CHORD, 'maj7 +8va'), 11 + 64);
  eq(v(Q.LANE.CHORD, 'M7 inv2', Q.M.PLAITS), 9 + 64, 'Plaits: M7 is not m7');
  // 0.47: a voicing after the chord, either order with the octave; 0.46 refuses one
  const w = (x, fw = [0, 47]) => O.parseValue(Q.LANE.CHORD, x, Q.M.GENERIC, fw);
  eq(w('maj7 inv 1'), 11 + 32 * 3 * 2, 'inv 1: voicing 2');
  eq(w('maj7 -8va inv2'), 11 + 32 * (1 + 3 * 3));
  eq(w('m7 auto +8va'), 7 + 32 * (2 + 3 * 1), 'the voicing before the octave');
  eq(w('7 drop 2'), 9 + 32 * 3 * 5, 'drop 2: open');
  eq(w('7 drop 2&4'), 9 + 32 * 3 * 6, 'drop 2&4: wide');
  eq(w('+5 wide'), 19 + 32 * 3 * 6, 'an interval');
  eq(w('+M3'), 16, '+M3 is not +m3');
  eq(w('+m3'), 15);
  eq(w('maj7 close'), 11);
  eq(w('maj7 +8va wide'), 651, 'the most a voicing makes below 671');
  eq(Q.chordLabel(651), 'maj7 +8va wide');
  eq(Q.chordLabel(11 + 32 * 3), 'maj7 auto');
  eq(Q.chordLabel(11 + 64), 'maj7 +8va', 'close: as before');
  for (const x of ['maj7 inv 3', 'dim -8va open', 'm7b5 +8va auto', '+M7 wide']) eq(Q.chordLabel(w(x)), x, `${x}: back the same`);
  let refused = '';
  try { w('maj7 inv 1', [0, 46]); } catch (e) { refused = e.message; }
  eq(/0\.47/.test(refused), true, 'a voicing on 0.46: refused');
  eq(w('maj7 +8va', [0, 46]), 75, 'no voicing on 0.46: fine');
  eq(Q.laneValueOk(Q.LANE.CHORD, 651, [0, 46]), false, '651 past 0.46\'s 639');
  eq(Q.laneValueOk(Q.LANE.CHORD, 671, [0, 47]) && !Q.laneValueOk(Q.LANE.CHORD, 672, [0, 47]), true, '671 the most');
  eq(O.nudgeValue(Q.LANE.CHORD, w('maj7 -8va inv 2'), -1, Q.M.GENERIC), w('6 -8va inv 2'), 'a notch: the chord, octave and voicing kept');
  eq(O.formatValue ? O.formatValue(Q.LANE.CHORD, 651, Q.M.GENERIC) : 'maj7 +8va wide', 'maj7 +8va wide');
  eq(v(Q.LANE.CTRL_A, '64 glide'), 64 + 256);
  eq(v(Q.LANE.CTRL_A, 'off'), 128);
  eq(v(Q.LANE.STEP_LEN, 2.5), 5);
  eq(v(Q.LANE.STEP_LEN, 1), 0, 'a whole step: the default');
  eq(v(Q.LANE.RETRIG, { notes: 5, roll: 7, fade: -3 }), 5 + 16 * 7 - 768);
  eq(v(Q.LANE.REC, { length: '1/16', delay: -3 }, Q.M.KNIGHTS), 5 - 96);
  eq(v(Q.LANE.PITCH, '+7', Q.M.KNIGHTS), 67);
  for (const [id, x, m] of [[Q.LANE.DELAY, 61], [Q.LANE.PITCH, '+30', Q.M.KNIGHTS], [Q.LANE.VELO, 128], [Q.LANE.MUTE, '5:4'], [Q.LANE.NOTE_LEN, { raw: 16 }]]) {
    let threw = false;
    try { v(id, x, m); } catch { threw = true; }
    assert(threw, `refused: ${Q.laneName(id)} ${JSON.stringify(x)}`);
  }
  // round trips: what describe shows, apply takes back
  for (const [id, raw, m] of [[16, 63], [17, 90], [1, 12], [3, 33], [3, 6], [20, 75], [21, 300], [9, 5], [8, 3 + 32], [8, 2 + 16 * 4 - 512], [23, 7, Q.M.KNIGHTS], [20, 70, Q.M.PLAITS]]) {
    eq(v(id, O.formatValue(id, raw, m ?? Q.M.GENERIC), m ?? Q.M.GENERIC), raw, `${Q.laneName(id)} ${raw} round trip`);
  }
  // the ops on a line made here
  const b = Q.newLine(Q.M.GENERIC);
  const ctx = { machine: Q.M.GENERIC };
  eq(O.applyOp(b, { op: 'set', lane: 'MUTE', steps: '1-16/4', value: 'plays' }, ctx), 4);
  eq(O.applyOp(b, { op: 'transpose', by: 12, steps: '1-2' }, ctx), 2);
  eq(O.applyOp(b, { op: 'shift', by: 1, lanes: ['MUTE'] }, ctx), 8, '4 trigs a step later: 8 steps change');
  eq(O.applyOp(b, { op: 'line', length: 8, shuffle: '58 %' }, ctx) > 0, true);
  const d = O.describeLine(b, Q.M.GENERIC);
  eq(d.length, 8);
  eq(d.timing, 'Shuffle 58 %', 'a shuffle of 58 % (up to 0.50): the same 58 %');
  eq(O.applyOp(b, { op: 'line', timing: 'Trip A 1/9' }, ctx) > 0, true);
  eq(O.describeLine(b, Q.M.GENERIC).timing, 'Trip A 55.6 % (s3)', 'a timing as Stolperbeats has it');
  for (const [x, want] of [['shake s7', [0, 4200]], ['Clave E 59 %', [10, 9 * 252]], ['push 57.1 %', [1, 1800]], ['Clave D 56.3 %', [9, 1575]], ['Trip B', [3, 0]], ["project's", [Q.NONE, 0]]]) {
    eq(json(O.parseTiming(x)), json(want), `timing "${x}"`);
  }
  for (const x of ['Trip D 60 %', 'Push 20 %', 'Trip C s3', 'Swing 60 %']) {
    let bad = false;
    try { O.parseTiming(x); } catch { bad = true; }
    assert(bad, `timing "${x}" refused`);
  }
  eq(d.steps.filter((x) => x.MUTE === 'plays').map((x) => x.step).join(','), '2,6', 'the loop of 8: trigs on 2 and 6');
  let threw = false;
  try { O.applyOp(Q.emptyLine(), { op: 'set', lane: 'MUTE', value: 'plays' }, ctx); } catch { threw = true; }
  assert(threw, 'an empty line: make it first');
  eq(O.nudgeValue(Q.LANE.NOTE_LEN, 16 + 13, 1, Q.M.GENERIC), 5, 'a fine length nudged up: the next note value (1/8t)');
  eq(O.nudgeValue(Q.LANE.CTRL_A, 0, -1, Q.M.GENERIC), 128, 'below 0: off');
});

test('0.46: a line made here, sent: made on the unit first, then only its edits; the steps stay put', async () => {
  const fw = [0, 46];
  const mock = new MockBcr32(demoImage(), { fw, speed: 'fast', seq: demoSequencer(fw) });
  const dev = connect(mock);
  const info = await dev.identify();
  const st = new SeqStore();
  st.connected([info.fwMajor, info.fwMinor]);
  await st.readAll(dev);
  await st.readLine(dev, 1, 6, true);
  eq(Q.readHead(st.peek(1, 6).img).has, false, 'T1-7 of track 2 empty');
  const r = st.makeLine(1, 6, Q.M.GENERIC);
  await st.readLine(dev, 1, 6, true);
  eq(Q.readHead(r.img).lanes, 15, 'read again before Send: the line made here stays');
  O.applyOp(r.img, { op: 'set', lane: 'MUTE', steps: '1-16/2', value: 'plays' }, { machine: Q.M.GENERIC });
  O.applyOp(r.img, { op: 'set', lane: 'VELO', steps: 3, value: 77 }, { machine: Q.M.GENERIC });
  const writes = [];
  const w0 = dev.write.bind(dev);
  dev.write = (addr, data, space) => (writes.push([addr - Q.lineAddr(1, 6), data.length]), w0(addr, data, space));
  const res = await st.send(dev);
  eq(res.sent, '1 line');
  eq(JSON.stringify(writes[0]), '[0,1]', 'first byte 0: made');
  assert(writes.slice(1).every(([a, n]) => a >= Q.LANES_AT && n <= 32), `then only the edited steps (${JSON.stringify(writes.slice(1))})`);
  eq(st.chunks().length, 0, 'nothing left to send');
  const u = mock.seq.lineBytes(Q.lineIndex(1, 6));
  eq(Q.stepAt(u, Q.laneOf(u, Q.LANE.VELO), 2), 77, 'the unit holds the velocity');
  eq(Q.stepAt(u, Q.laneOf(u, Q.LANE.MUTE), 14), 1, 'and step 15 plays');
  // an edit of a line that holds something: its steps, not its head
  const a = st.peek(1, 6);
  O.applyOp(a.img, { op: 'set', lane: 'PITCH', steps: 1, value: 'G2' }, { machine: Q.M.GENERIC });
  eq(JSON.stringify(st.chunks().map((c) => [c.addr - Q.lineAddr(1, 6), c.data.length])), JSON.stringify([[Q.laneAddr(Q.laneOf(a.img, Q.LANE.PITCH)), 2]]), 'one step: 2 bytes');
  // a unit before 0.46: no steps sent
  st.fw = [0, 45];
  eq(st.chunks().length, 0, 'on 0.45 the step edit isn\'t sent');
});

test('the BCR32\'s CTRL port is picked over its ZAQ port (the remote panel\'s, 0.43)', () => {
  const port = (name) => ({ name, state: 'connected' });
  const names = ['IAC Driver Bus 1', 'BCR-32 ZAQ', 'Faderfox EC4', 'BCR-32 CTRL'];
  const acc = { inputs: new Map(names.map((n) => [n, port(n)])), outputs: new Map(names.map((n) => [n, port(n)])) };
  eq(portPairs(acc, BCR32_NAME).map((p) => p.name).join(', '), 'BCR-32 CTRL, BCR-32 ZAQ, IAC Driver Bus 1, Faderfox EC4');
  eq(portPairs(acc, EC4_NAME)[0].name, 'Faderfox EC4', 'the EC4 still first for the EC4');
  const one = { inputs: new Map([['Behringer BCR-32', port('Behringer BCR-32')]]), outputs: new Map([['Behringer BCR-32', port('Behringer BCR-32')]]) };
  eq(portPairs(one, BCR32_NAME)[0].name, 'Behringer BCR-32', 'a Mac that shows one port: that one');
});

// ---------------------------------------------------------------- 0.48: projects

test('0.48: the project\'s line bitmap and unsaved byte; a line emptied by byte 0; SAVE', async () => {
  const fw = [0, 48];
  const mock = new MockBcr32(demoImage(), { fw, speed: 'fast', seq: demoSequencer(fw) });
  const dev = connect(mock);
  const proj = await dev.readRange(4, 0, Q.PROJ_SIZE);
  eq(json(Q.heldLines(proj)), json([0, 1, 2, 64, 65, 128, 192, 256]), 'the lines held, from the bitmap');
  eq(proj[Q.P.UNSAVED], 1, 'T1-2 of track 1 unsaved');
  await dev.write(Q.lineAddr(6, 3), Uint8Array.of(0), 6);
  eq(mock.seq.lines.has(Q.lineIndex(6, 3)), false, 'an empty line emptied: status 0, nothing');
  await dev.write(Q.lineAddr(1, 1), Uint8Array.of(0, 9, 9), 6);
  eq(mock.seq.lines.has(Q.lineIndex(1, 1)), false, 'T1-2 of track 2 emptied, the rest of the WRITE with it');
  eq(Q.heldLines(await dev.readRange(4, 0, Q.PROJ_SIZE)).includes(65), false, 'out of the bitmap');
  await dev.save();
  eq((await dev.read(Q.P.UNSAVED, 1, 4))[0], 0, 'saved: nothing unsaved');
  eq(mock.seq.saves, 1, 'one save');
  mock.seq.saveError = 4;
  const e = await throws(() => dev.save(), /stored/, 'a flash error');
  eq(e.code, P.ERR_STORE, 'ERR_STORE');
  const old = new MockBcr32(demoImage(), { fw: [0, 47], speed: 'fast', seq: demoSequencer([0, 47]) });
  const d47 = connect(old);
  await throws(() => d47.save(), /unknown command/, '0.47 has no SAVE');
  eq((await d47.read(Q.P.HELD, 8, 4)).every((b) => b === 0xFF), true, '0.47: the bitmap reads FF');
});

test('project file: what the editor holds, written and read back the same; a line kept to its last lane', async () => {
  const fw = [0, 48];
  const mock = new MockBcr32(demoImage(), { fw, speed: 'fast', seq: demoSequencer(fw) });
  const dev = connect(mock);
  const st = new SeqStore();
  st.connected(fw);
  let steps = 0;
  await st.readEverything(dev, { step: () => steps++ });
  eq(steps, 8, 'the 8 lines held, read whole');
  const seq = st.projectData();
  eq(seq.lines.size, 8, '8 lines in it');
  const pages = demoImage();
  const text = F.encode({ name: 'Acid Night', fw, pages, seq, saved: new Date('2026-12-02T20:00:00Z') });
  const p = F.decode(text);
  eq(p.name, 'Acid Night', 'name');
  eq(json(p.fw), json([0, 48]), 'firmware');
  eqBytes(p.pages, pages, 'pages');
  eqBytes(p.seq.project, seq.project, 'project');
  eqBytes(p.seq.arrangements, seq.arrangements, 'arrangements');
  for (const [i, l] of seq.lines) eqBytes(p.seq.lines.get(i).subarray(0, Q.LANES_END), l.subarray(0, Q.LANES_END), `line ${i}`);
  eq(F.trimLine(seq.lines.get(0)).length, Q.LANES_AT + 15 * Q.LANE_SIZE, 'a note line: 15 lanes');
  eq(F.trimLine(seq.lines.get(256)).length, Q.LANES_AT + 12 * Q.LANE_SIZE, 'a CC line: 12');
  eq(F.summary(p), 'pages · 5 tracks · 8 lines · 3 arrangements', 'summary');
  eq(F.fileName('Acid: Night/2 '), 'Acid Night2.rcproj', 'a file name');
  await throws(() => F.decode('{"rotaryClub":"project","version":2}'), /newer/, 'a newer version');
  await throws(() => F.decode('{"rotaryClub":"project","version":1}'), /empty/, 'nothing in it');
  await throws(() => F.decode('[1]'), /not a Rotary Club/, 'not ours');
  const o = JSON.parse(text);
  o.sequencer.lines['9999'] = o.sequencer.lines['0'];
  await throws(() => F.decode(JSON.stringify(o)), /no such line/, 'a line out of range');
  const pagesOnly = F.decode(F.encode({ name: 'x', pages }));
  eq(pagesOnly.seq, null, 'pages only');
});

// A unit holding another project: every track off but track 1 (a Generic, a line T1-1 of the zaq
// engine where the file's M303 has one), a line on track 7, arrangement 6 used
function otherUnit(fw) {
  const p = freshProject();
  Q.setTrack(p, 0, 'machine', Q.M.GENERIC);
  Q.setTrack(p, 6, 'machine', Q.M.GENERIC);
  const lines = new Map([
    [Q.lineIndex(0, 0), Q.makeLine({ engine: 1, length: 8 }, [[Q.LANE.PITCH, [40, 41, 42]]])],
    [Q.lineIndex(6, 5), Q.makeLine({ engine: 1 }, [[Q.LANE.MUTE, [1, 1]]])],
  ]);
  const arrs = freshArrs();
  Q.setArr(arrs, 5, 'used', 1);
  Q.setArr(arrs, 5, 'set', 1);
  return new SeqUnit({ fw, proj: p, arrs, lines });
}

// A folder as the File System Access API gives it, in memory; caseless as a Mac's: a name in
// another case is the same file (it keeps the case it was made with)
class FakeDir {
  static clock = 0;
  constructor(name = 'BCR32 Projects') {
    this.name = name;
    this.kind = 'directory';
    this.files = new Map(); // name -> {text, at}
    this.dirs = new Map();
  }
  find(n) {
    for (const f of this.files.keys()) if (f.toLowerCase() === n.toLowerCase()) return f;
    return null;
  }
  fileHandle(f) {
    return {
      kind: 'file', name: f,
      getFile: async () => {
        const x = this.files.get(this.find(f));
        if (!x) throw Object.assign(new Error('gone'), { name: 'NotFoundError' });
        return { text: async () => x.text, lastModified: x.at };
      },
      createWritable: async () => {
        let buf = '';
        return { write: async (t) => void (buf += t), close: async () => void this.files.set(this.find(f) ?? f, { text: buf, at: ++FakeDir.clock }) };
      },
    };
  }
  async *entries() {
    for (const f of [...this.files.keys()]) yield [f, this.fileHandle(f)];
    for (const [d, h] of this.dirs) yield [d, h];
  }
  async getFileHandle(n, o = {}) {
    let f = this.find(n);
    if (!f) {
      if (!o.create) throw Object.assign(new Error(`${n}: not found`), { name: 'NotFoundError' });
      this.files.set((f = n), { text: '', at: ++FakeDir.clock });
    }
    return this.fileHandle(f);
  }
  async removeEntry(n) {
    const f = this.find(n);
    if (!f) throw Object.assign(new Error(`${n}: not found`), { name: 'NotFoundError' });
    this.files.delete(f);
  }
  async getDirectoryHandle(n, o = {}) {
    if (!this.dirs.has(n) && o.create) this.dirs.set(n, new FakeDir(n));
    if (!this.dirs.has(n)) throw Object.assign(new Error(`${n}: not found`), { name: 'NotFoundError' });
    return this.dirs.get(n);
  }
}

test('the projects folder: each project by its file name, renamed in the Finder too; Rename changes the file and the name in it, refuses another file\'s name, takes a change of case', async () => {
  const pages = demoImage();
  const dir = new FakeDir();
  const put = (file, name, saved) => dir.files.set(file, { text: F.encode({ name, fw: [0, 50], pages, saved: new Date(saved) }), at: ++FakeDir.clock });
  put('Electro_old.rcproj', 'Electro', '2026-12-03T21:10:00Z'); // renamed in the Finder
  put('Electro.rcproj', 'Electro', '2026-12-06T22:22:00Z');
  dir.files.set('notes.txt', { text: 'hi', at: ++FakeDir.clock });
  const f = new Folder();
  eq(await f.use(dir, false), 'granted', 'the folder taken');
  let list = await f.refresh();
  eq(list.map((x) => x.name).join(','), 'Electro,Electro_old', 'by the file names, newest first; the .txt left out');
  eq(list[1].inner, 'Electro', 'the name saved in it kept as inner');
  const before = JSON.parse(dir.files.get('Electro_old.rcproj').text);

  eq(await f.rename('Electro_old.rcproj', ' Electro 3 Dec '), 'Electro 3 Dec.rcproj', 'renamed');
  assert(!dir.files.has('Electro_old.rcproj'), 'the old file gone');
  const after = JSON.parse(dir.files.get('Electro 3 Dec.rcproj').text);
  eq(after.name, 'Electro 3 Dec', 'the name in it too, trimmed');
  eq(JSON.stringify({ ...after, name: 'x' }), JSON.stringify({ ...before, name: 'x' }), 'all else as it was, in its order');
  eq(F.decode(dir.files.get('Electro 3 Dec.rcproj').text).name, 'Electro 3 Dec', 'and it reads');

  await throws(() => f.rename('Electro 3 Dec.rcproj', 'electro'), /Electro\.rcproj is in the folder already|electro\.rcproj is in the folder already/, 'another file of that name (in any case)');
  assert(dir.files.has('Electro 3 Dec.rcproj') && dir.files.has('Electro.rcproj'), 'both kept');

  eq(await f.rename('Electro.rcproj', 'ELECTRO'), 'ELECTRO.rcproj', 'only the case changed');
  eq([...dir.files.keys()].filter((x) => x.toLowerCase() === 'electro.rcproj').join(), 'ELECTRO.rcproj', 'one file, in the new case');
  eq(JSON.parse(dir.files.get('ELECTRO.rcproj').text).name, 'ELECTRO', 'its name in it');
  assert(![...dir.files.keys()].some((x) => x.endsWith('.renaming')), 'nothing left over');

  eq(await f.rename('ELECTRO.rcproj', 'a/b:c'), 'abc.rcproj', 'what a Mac refuses taken out of the file name');
  eq(JSON.parse(dir.files.get('abc.rcproj').text).name, 'a/b:c', 'the name in it as typed');

  eq(await f.rename('notes.txt', 'Notes'), 'Notes.rcproj', 'a file that is no project renamed as it is');
  eq(dir.files.get('Notes.rcproj').text, 'hi', 'its text untouched');

  list = await f.refresh();
  eq(list.map((x) => x.name).sort().join(','), 'Electro 3 Dec,Notes,abc', 'the list after');
  await throws(() => f.read('Electro.rcproj'), /not found/, 'a file renamed away: NotFoundError, as the browser says');
});

test('0.48: a project from a file sent to a unit holding another: lines made, made again, emptied; then SAVE; undone, nothing to send', async () => {
  const fw = [0, 48];
  const src = new MockBcr32(demoImage(), { fw, speed: 'fast', seq: demoSequencer(fw) });
  const a = new SeqStore();
  a.connected(fw);
  await a.readEverything(connect(src));
  const file = F.decode(F.encode({ name: 'demo', fw, seq: a.projectData() }));

  const mock = new MockBcr32(M.blankImage(), { fw, speed: 'fast', seq: otherUnit(fw) });
  const dev = connect(mock);
  const st = new SeqStore();
  st.connected(fw);
  await st.readEverything(dev);
  eq(json([...st.lines.keys()].sort((x, y) => x - y)), json([0, 389]), 'the unit\'s two lines read');
  const hist = new History(M.blankImage(), { regions: () => st.regions() });
  st.prepareProject(file.seq);
  hist.record(() => st.applyProject(file.seq));
  eq(st.peek(0, 0).img[REMAKE], 0, 'T1-1 of track 1: made again as an M303 line');
  eq(st.peek(6, 5).img[Q.L.HAS], 0, 'track 7\'s line emptied');
  eq(st.summary(), 'project, 6 tracks, 9 lines, 4 arrangements', 'what goes: track 7 off, its line emptied');
  hist.undo();
  eq(st.chunks().length, 0, 'undone: nothing to send');
  hist.redo();
  const res = await st.send(dev);
  eq(json(res.refused), '[]', 'nothing refused');
  eq(json(res.notTaken), '[]', 'all taken (a line made again is no "not taken")');
  eq(st.chunks().length, 0, 'all sent');
  const u = mock.seq;
  eq(json([...u.lines.keys()].sort((x, y) => x - y)), json([...file.seq.lines.keys()].sort((x, y) => x - y)), 'the unit holds the file\'s lines, no others');
  for (const [i, l] of file.seq.lines) {
    const b = u.lineBytes(i);
    eq(b[Q.L.ENGINE], l[Q.L.ENGINE], `line ${i}: its engine`);
    eqBytes(b.subarray(Q.L.LENGTH, Q.L.LANES), l.subarray(Q.L.LENGTH, Q.L.LANES), `line ${i}: settings`);
    eqBytes(b.subarray(Q.LANES_AT, Q.LANES_END), l.subarray(Q.LANES_AT, Q.LANES_END), `line ${i}: steps`);
  }
  for (let off = 0; off < Q.PROJ_SIZE; off++) {
    const f = Q.fieldAt(4, off);
    if (f.kind === 'rw' && Q.fwHas(fw, f.since)) eq(u.proj[off], file.seq.project[off], `project ${f.name || off}`);
  }
  eqBytes(u.arrs, file.seq.arrangements, 'arrangements');
  eq(u.anyUnsaved(), true, 'sent: not saved yet');
  await dev.save();
  eq(u.anyUnsaved(), false, 'SAVE: saved');
  // read again: what the file holds, nothing to send
  await st.readEverything(dev);
  eq(st.dirtyBytes(), 0, 'read again: the same');
});

test('0.48: a line emptied here, sent, undone: made again with its steps', async () => {
  const fw = [0, 48];
  const mock = new MockBcr32(demoImage(), { fw, speed: 'fast', seq: demoSequencer(fw) });
  const dev = connect(mock);
  const st = new SeqStore();
  st.connected(fw);
  await st.readAll(dev);
  await st.readLine(dev, 1, 0, true);
  const was = Uint8Array.from(mock.seq.lineBytes(64));
  const hist = new History(M.blankImage(), { regions: () => st.regions() });
  hist.record(() => st.clearLine(1, 0));
  eq(json(st.chunks().map((c) => [c.addr, json([...c.data])])), json([[Q.lineAddr(1, 0), '[0]']]), 'byte 0 alone');
  await st.send(dev);
  eq(mock.seq.lines.has(64), false, 'emptied on the unit');
  eq(st.chunks().length, 0, 'nothing more');
  hist.undo();
  await st.send(dev);
  const now = mock.seq.lineBytes(64);
  eqBytes(now.subarray(Q.L.LENGTH, Q.L.LANES), was.subarray(Q.L.LENGTH, Q.L.LANES), 'its settings back');
  eqBytes(now.subarray(Q.LANES_AT, Q.LANES_END), was.subarray(Q.LANES_AT, Q.LANES_END), 'its steps back');
  await throws(() => new SeqStore().readEverything(dev), /0\.48/, 'no firmware known: refused');
});

test('copy: a line as a line of another engine keeps the lanes of the same id, the others at their defaults', () => {
  const L = Q.LANE;
  const note = Q.makeLine({ engine: 0, length: 12, shuffle: 5, root: 9 }, Q.NOTE_VIEW.map((id) => [id, id === L.PITCH ? [40, 52] : id === L.MUTE ? [1, 0, 1] : id === L.CTRL_A ? [10, 20] : []]));
  const zaq = Q.lineAs(note, Q.ENGINE.ZAQ);
  eq(zaq[Q.L.ENGINE], 1, 'm303 -> zaq: the engine');
  eqBytes(zaq.subarray(Q.L.LENGTH), note.subarray(Q.L.LENGTH), 'the same kind of line: the rest as it was');
  const cc = Q.lineAs(note, Q.ENGINE.CC);
  eq(json(Q.readHead(cc).ids), json(Q.CC_VIEW), 'a CC line\'s 12 lanes');
  eq(json([cc[Q.L.LENGTH], cc[Q.L.SHUFFLE], cc[Q.L.ROOT]]), json([12, 5, 9]), 'its settings');
  eq(json([...Q.readLane(cc, Q.laneOf(cc, L.MUTE)).slice(0, 3)]), '[1,0,1]', 'MUTE carried');
  eq(json([...Q.readLane(cc, Q.laneOf(cc, L.CTRL_A)).slice(0, 2)]), '[10,20]', 'CTRL α carried');
  eq(Q.readLane(cc, Q.laneOf(cc, 24))[0], Q.laneDefault(24), 'CC 3 at its default');
  const back = Q.lineAs(cc, Q.ENGINE.M303);
  eq(json([...Q.readLane(back, Q.laneOf(back, L.PITCH)).slice(0, 2)]), '[60,60]', 'back: PITCH at its default (a CC line has none)');
  eq(json([...Q.readLane(back, Q.laneOf(back, L.CTRL_A)).slice(0, 2)]), '[10,20]', 'back: CTRL α as it was');
  eqBytes(Q.lineAs(note, 0).subarray(0, Q.LANES_END), note.subarray(0, Q.LANES_END), "the same engine, in the view's order: as it is");
  const odd = Q.makeLine({ engine: 1 }, [[L.VELO, [90]], [L.MUTE, [1]]]);
  const fixed = Q.lineAs(odd, 1);
  eq(json([Q.laneOf(fixed, L.MUTE), Q.laneOf(fixed, L.VELO), Q.readLane(fixed, Q.laneOf(fixed, L.VELO))[0]]), json([0, Q.NOTE_VIEW.indexOf(L.VELO), 90]), "lanes in another order: put in the view's by id");
});

test('copy: an M303 line as a zaq line and back, carried over as the unit does (project.c carry_over_to)', () => {
  const L = Q.LANE;
  const lane = (b, id) => [...Q.readLane(b, Q.laneOf(b, id))].slice(0, 6);
  // steps: an accent; a slide; LENGTH 30; nothing; LENGTH 70 over two steps; VELO and LENGTH set
  const m303 = Q.makeLine({ engine: 0, step: 0 }, Q.NOTE_VIEW.map((id) => [id,
    id === L.ACCENT ? [1] : id === L.SLIDE ? [0, 1] : id === L.GATE ? [70, 70, 30, 70, 70, 70] : id === L.STEP_LEN ? [0, 0, 0, 0, 4]
      : id === L.VELO ? [100, 100, 100, 100, 100, 90] : []]));
  const zaq = Q.lineAs(m303, Q.ENGINE.ZAQ);
  eq(json(lane(zaq, L.VELO)), '[127,100,100,100,100,90]', 'the accent: velocity 127; a velocity set: kept');
  eq(json(lane(zaq, L.NOTE_LEN)), '[2,5,0,2,4,2]', 'LENGTH 70: a 32nd; a slide past the step; 30 the nearer, the shorter; 70 over two steps an 8th');
  const back = Q.lineAs(zaq, Q.ENGINE.M303);
  for (const id of [L.ACCENT, L.SLIDE]) eq(json(lane(back, id)), json(lane(m303, id)), `back: lane ${id} as it was`);
  eq(json(lane(back, L.GATE)), '[70,70,30,70,60,70]', 'back: LENGTH as it was, but the 8th over two steps: 60, as the unit has it');

  const z = Q.makeLine({ engine: 1, step: 0 }, Q.NOTE_VIEW.map((id) => [id,
    id === L.VELO ? [127, 100, 100, 90, 100] : id === L.NOTE_LEN ? [2, 8, 0, 2, 4] : id === L.ACCENT ? [0, 0, 0, 0, 1] : []]));
  const m = Q.lineAs(z, Q.ENGINE.M303);
  eq(json(lane(m, L.ACCENT)), '[1,0,0,0,1,0]', 'past velocity 100: an accent');
  eq(json(lane(m, L.SLIDE)), '[0,1,0,0,0,0]', 'longer than the step: a slide');
  eq(json(lane(m, L.GATE)), '[70,70,20,70,70,70]', 'shorter: LENGTH by the step; a 32nd and an accent set: kept');
  const eighth = Q.lineAs(Q.makeLine({ engine: 1, step: 5 }, Q.NOTE_VIEW.map((id) => [id, id === L.NOTE_LEN ? [0, 6] : []])), Q.ENGINE.M303);
  eq(json(lane(eighth, L.GATE).slice(0, 2)), '[10,119]', 'a line of 8ths: half that; a step long at most 119');
});

test('a line moved onto a shorter one: the unit repeats the old steps into the longer line (SEQ LEN), Send writes over them; root and scale go too', async () => {
  const fw = [0, 49];
  const L = Q.LANE;
  const MINOR = Q.SCALES.find((s) => s.name === 'minor').mask;
  const line = (set, vals) => Q.makeLine(set, Q.NOTE_VIEW.map((id) => [id, vals[id] ?? []]));
  const at = (pairs, rest) => Array.from({ length: 64 }, (_, i) => pairs[i] ?? rest);
  const p = freshProject();
  Q.setTrack(p, 0, 'machine', Q.M.M303);
  Q.setTrack(p, 1, 'machine', Q.M.GENERIC);
  const sixteen = (f) => Array.from({ length: 16 }, (_, i) => f(i));
  const lines = new Map([
    // track 1, T1-1: 12 steps playing, 16 held (G1, every step, a CTRL α sweep); T3-1: a sparse bassline of 32
    [Q.lineIndex(0, 0), line({ engine: 0, length: 12, filled: 16 }, { [L.PITCH]: sixteen(() => 43), [L.MUTE]: sixteen(() => 1), [L.CTRL_A]: sixteen((i) => 10 + i), [L.ACCENT]: [0, 1, 0, 0, 1] })],
    [Q.lineIndex(0, 32), line({ engine: 0, length: 32 }, { [L.PITCH]: at({ 2: 40, 3: 40, 4: 28, 18: 40, 19: 40, 20: 28 }, 60), [L.MUTE]: at({ 2: 1, 3: 1, 4: 1, 18: 1, 19: 1, 20: 1 }, 0), [L.SLIDE]: at({ 2: 1, 18: 1 }, 0), [L.ACCENT]: at({ 4: 1, 20: 1 }, 0) })],
    // T2-1: 8 steps from step 5; T2-2: 24 from step 1
    [Q.lineIndex(0, 16), line({ engine: 0, length: 8, start: 4 }, { [L.PITCH]: at({ 4: 50, 5: 51, 6: 52, 7: 53, 8: 54, 9: 55, 10: 56, 11: 57 }, 60), [L.MUTE]: at({ 4: 1, 11: 1 }, 0) })],
    [Q.lineIndex(0, 17), line({ engine: 0, length: 24 }, { [L.MUTE]: at({ 0: 1, 23: 1 }, 0) })],
    // track 2, T1-1: 16 steps, none held (a LENGTH and a chord in them); T3-1: stabs of 32 in E minor
    [Q.lineIndex(1, 0), line({ engine: 1, length: 16, filled: 0 }, { [L.NOTE_LEN]: [11], [L.CHORD]: at({ 8: 5 }, 0) })],
    [Q.lineIndex(1, 32), line({ engine: 1, length: 32, root: 4, scale: MINOR }, { [L.PITCH]: at({ 0: 64, 16: 64 }, 60), [L.MUTE]: at({ 0: 1, 16: 1 }, 0) })],
    // T1-2 in G minor; T3-2 the project's, its own shuffle
    [Q.lineIndex(1, 1), line({ engine: 1, length: 32, root: 7, scale: MINOR }, { [L.MUTE]: [1] })],
    [Q.lineIndex(1, 33), line({ engine: 1, length: 32, shuffle: 6 }, { [L.MUTE]: at({ 4: 1 }, 0), [L.VELO]: at({ 4: 72 }, 100) })],
  ]);
  const want = new Map([[0, 32], [16, 17], [64, 96], [65, 97]].map(([to, from]) => [to, Uint8Array.from(lines.get(from))]));
  const mock = new MockBcr32(M.blankImage(), { fw, speed: 'fast', seq: new SeqUnit({ fw, proj: p, arrs: freshArrs(), lines }) });
  const dev = connect(mock);
  const st = new SeqStore();
  st.connected(fw);
  await st.readAll(dev);
  await st.know(dev, 0, [0, 16, 17, 32]);
  await st.know(dev, 1, [0, 1, 32, 33]);
  const hist = new History(M.blankImage(), { regions: () => st.regions() });
  hist.record(() => {
    st.moveLines(0, [32], 0, 0);
    st.putLines(0, 16, st.takeLines(0, [17]));
    st.moveLines(1, [32, 33], 1, 0);
  });
  const res = await st.send(dev);
  eq(json([res.refused, res.notTaken]), '[[],[]]', 'all taken');
  for (const [i, w] of want) {
    const u = mock.seq.lineBytes(i);
    const name = `track ${Math.floor(i / 64) + 1} ${Q.lineName(i % 64)}`;
    for (const k of ['length', 'start', 'shuffle', 'root', 'scale']) eq(Q.readHead(u)[k], Q.readHead(w)[k], `${name}: ${k}`);
    for (const id of Q.NOTE_VIEW) eq(json([...Q.readLane(u, Q.laneOf(u, id))]), json([...Q.readLane(w, Q.laneOf(w, id))]), `${name}: lane ${Q.laneName(id)}, every step`);
  }
  await st.readEverything(dev);
  eq(st.dirtyBytes(), 0, 'read again: nothing to send');
  dev.close();
});

test('a line made longer here: its steps repeat as SEQ LEN on the unit; a step edited in the new ones is kept', async () => {
  const fw = [0, 49];
  const L = Q.LANE;
  const p = freshProject();
  Q.setTrack(p, 0, 'machine', Q.M.M303);
  const k = Q.NOTE_VIEW.indexOf(L.PITCH);
  const b = Q.makeLine({ engine: 0, length: 16 }, Q.NOTE_VIEW.map((id) => [id, id === L.PITCH ? Array.from({ length: 16 }, (_, i) => 40 + i) : []]));
  const mock = new MockBcr32(M.blankImage(), { fw, speed: 'fast', seq: new SeqUnit({ fw, proj: p, arrs: freshArrs(), lines: new Map([[0, b]]) }) });
  const dev = connect(mock);
  const st = new SeqStore();
  st.connected(fw);
  await st.readAll(dev);
  await st.readLine(dev, 0, 0, true);
  const r = st.peek(0, 0);
  Q.setLine(r.img, 'length', 32);
  Q.setStep(r.img, k, 20, 72);
  await st.send(dev);
  const want = Array.from({ length: 32 }, (_, i) => (i === 20 ? 72 : 40 + (i % 16)));
  eq(json([...Q.readLane(mock.seq.lineBytes(0), k)].slice(0, 32)), json(want), 'the unit: steps 17-32 repeat 1-16, step 21 as edited');
  eq(json([...Q.readLane(r.img, k)].slice(0, 32)), json(want), 'the editor shows the same');
  eq(st.dirtyBytes(), 0, 'nothing more to send');
  dev.close();
});

test('a machine of another engine: its lines read again, carried over as the unit loads them; the unit keeps them until edited', async () => {
  const fw = [0, 49];
  const L = Q.LANE;
  const mock = new MockBcr32(demoImage(), { fw, speed: 'fast', seq: demoSequencer(fw) });
  const dev = connect(mock);
  const st = new SeqStore();
  st.connected(fw);
  await st.readAll(dev);
  await st.readHeads(dev, 0);
  await st.readLine(dev, 0, 0, true);
  const was = st.peek(0, 0).img;
  eq(was[Q.L.ENGINE], 0, 'track 1\'s T1-1: an M303 line');
  const accents = [...Q.readLane(was, Q.laneOf(was, L.ACCENT))].flatMap((a, i) => (a ? [i] : []));
  assert(accents.length > 1, 'with accents');

  Q.setTrack(st.proj.img, 0, 'machine', Q.M.TD3);
  await st.send(dev);
  assert(!st.peek(0, 0).stale && st.trackState(0) === 'read', 'a TD-3: the same engine, nothing read again');

  Q.setTrack(st.proj.img, 0, 'machine', Q.M.GENERIC);
  await st.send(dev);
  assert(st.peek(0, 0).stale && st.trackState(0) === 'stale', 'a Generic: track 1\'s lines read again when shown');
  await st.readHeads(dev, 0);
  await st.readLine(dev, 0, 0, true);
  const now = st.peek(0, 0).img;
  eq(now[Q.L.ENGINE], 1, 'read again: a zaq line');
  eq(json(accents.map((i) => Q.readLane(now, Q.laneOf(now, L.VELO))[i])), json(accents.map(() => 127)), 'its accents: velocity 127');
  eq(mock.seq.lines.get(0)[Q.L.ENGINE], 0, 'the unit: as it was, until edited');
  eq(st.dirtyBytes(), 0, 'nothing to send');

  mock.seq.proj[Q.trackAddr(0) + Q.T.MACHINE] = Q.M.M303; // back on the unit
  eq(await st.refresh(dev, { t: 0, n: 0, own: false }), 'project');
  eq(st.peek(0, 0).img[Q.L.ENGINE], 0, 'changed on the unit: the line in view read again, an M303 line');
  eq(st.trackState(0), 'stale', 'the other lines when shown');
  dev.close();
});

test('copy from a project file: a line onto another track as a line of its machine; a whole track with its settings and lines; undo', async () => {
  const fw = [0, 48];
  const L = Q.LANE;
  const src = new MockBcr32(demoImage(), { fw, speed: 'fast', seq: demoSequencer(fw) });
  const a = new SeqStore();
  a.connected(fw);
  await a.readEverything(connect(src));
  const file = F.decode(F.encode({ name: 'demo', fw, seq: a.projectData() }));

  const mock = new MockBcr32(M.blankImage(), { fw, speed: 'fast', seq: otherUnit(fw) });
  const dev = connect(mock);
  const st = new SeqStore();
  st.connected(fw);
  await st.readAll(dev);
  const hist = new History(M.blankImage(), { regions: () => st.regions() });
  // the M303's T1-1 onto track 1's T1-1 (a Generic there, holding a zaq line); the CC line onto
  // track 7's T1-2 (a Generic, empty there)
  await st.readLine(dev, 0, 0, true);
  await st.readLine(dev, 6, 1, true);
  hist.record(() => {
    st.putLine(0, 0, file.seq.lines.get(0));
    st.putLine(6, 1, file.seq.lines.get(256));
  });
  eq(st.summary(), '2 lines', 'two lines to send');
  eq(st.peek(0, 0).img[REMAKE], Q.NONE, 'a zaq line onto a zaq line: set, not made again');
  hist.undo();
  eq(st.chunks().length, 0, 'undone: nothing to send');
  hist.redo();
  let res = await st.send(dev);
  eq(json([res.refused, res.notTaken]), '[[],[]]', 'all taken');
  const u = mock.seq;
  const one = u.lineBytes(0);
  const m303 = file.seq.lines.get(0);
  eq(one[Q.L.ENGINE], 1, 'track 1\'s T1-1: a zaq line still');
  eqBytes(one.subarray(Q.L.LENGTH, Q.L.LANES), m303.subarray(Q.L.LENGTH, Q.L.LANES), 'the M303 line\'s settings');
  eqBytes(one.subarray(Q.LANES_AT, Q.LANES_END), Q.lineAs(m303, 1).subarray(Q.LANES_AT, Q.LANES_END), 'its steps, carried over');
  eq(json([0, 1, 4].map((i) => Q.readLane(one, Q.laneOf(one, L.VELO))[i])), '[127,100,127]', 'its accents: velocity 127, as the unit carries them over');
  const made = u.lineBytes(Q.lineIndex(6, 1));
  const ccl = file.seq.lines.get(256);
  eq(made[Q.L.ENGINE], 1, 'track 7\'s T1-2 made a zaq line');
  for (const id of [L.MUTE, L.CTRL_A, L.CTRL_B, L.DELAY]) {
    eq(json([...Q.readLane(made, Q.laneOf(made, id))]), json([...Q.readLane(ccl, Q.laneOf(ccl, id))]), `lane ${id} carried`);
  }
  eq(Q.readLane(made, Q.laneOf(made, L.PITCH))[0], 60, 'PITCH at its default');

  // whole tracks: track 4 (Plaits Chords, one line) onto track 3 (off here); track 16 (off,
  // no lines) onto track 7 (a Generic with two lines now)
  for (const t of [2, 6]) for (let n = 0; n < Q.LINES; n++) await st.readLine(dev, t, n, true);
  hist.record(() => {
    st.putTrack(2, file.seq, 3);
    st.putTrack(6, file.seq, 15);
  });
  eq(st.summary(), '2 tracks, 3 lines', 'two tracks, a line made, two emptied');
  res = await st.send(dev);
  eq(json([res.refused, res.notTaken]), '[[],[]]', 'all taken');
  for (const [t, ts] of [[2, 3], [6, 15]]) {
    for (let off = 0; off < Q.TRACK_SIZE; off++) {
      const f = Q.fieldAt(4, Q.trackAddr(t) + off);
      if (f.kind === 'rw') eq(u.proj[Q.trackAddr(t) + off], file.seq.project[Q.trackAddr(ts) + off], `track ${t + 1} ${f.name || off}`);
    }
  }
  const pc = u.lineBytes(Q.lineIndex(2, 0));
  eqBytes(pc.subarray(Q.L.ENGINE, Q.L.LANES), file.seq.lines.get(192).subarray(Q.L.ENGINE, Q.L.LANES), 'track 3\'s T1-1: track 4\'s, engine and settings');
  eqBytes(pc.subarray(Q.LANES_AT, Q.LANES_END), file.seq.lines.get(192).subarray(Q.LANES_AT, Q.LANES_END), 'its steps');
  eq(json([...u.lines.keys()].filter((i) => Math.floor(i / Q.LINES) === 6)), '[]', 'track 7: no lines');
  await st.readEverything(dev);
  eq(st.dirtyBytes(), 0, 'read again: nothing to send');
});

// ---------------------------------------------------------------- the unit's projects (0.49)

test('within a project: lines known, copied, put, moved, emptied; a track onto another; an arrangement; undo', async () => {
  const fw = [0, 49];
  const L = Q.LANE;
  const mock = new MockBcr32(demoImage(), { fw, speed: 'fast', seq: demoSequencer(fw) });
  const dev = connect(mock);
  const u = mock.seq;
  const st = new SeqStore();
  st.connected(fw);
  await st.readAll(dev);
  const hist = new History(M.blankImage(), { regions: () => st.regions() });
  const all = Array.from({ length: Q.LINES }, (_, n) => n);

  eq(json(st.unknown(0, [0, 1, 2, 5])), '[0,1,2,5]', 'nothing read: all four to read');
  await throws(() => st.know(null, 0, [0]), /connect/, 'no unit: refused');
  await st.know(dev, 0, [0, 1, 2, 5]);
  eq(json(st.unknown(0, [0, 1, 2, 5])), '[]', 'known');
  eq(json([st.peek(0, 5).lanes, st.peek(0, 0).lanes]), '[true,true]', 'an empty line\'s steps known too');

  // track 1's T1-1 and T1-2 (M303) onto track 2's T1-2 (a zaq line there) and T1-3 (empty)
  const two = st.takeLines(0, [0, 1]);
  await st.know(dev, 1, [1, 2]);
  hist.record(() => st.putLines(1, 1, two));
  eq(st.summary(), '2 lines', 'two lines to send');
  eq(json([st.peek(1, 1).img[REMAKE], st.peek(1, 2).made]), json([Q.NONE, true]), 'set as a zaq line; made');
  hist.undo();
  eq(st.chunks().length, 0, 'undone: nothing to send');
  hist.redo();
  let res = await st.send(dev);
  eq(json([res.refused, res.notTaken]), '[[],[]]', 'all taken');
  const got = u.lineBytes(Q.lineIndex(1, 2));
  eq(json([...Q.readLane(got, Q.laneOf(got, L.PITCH)).slice(0, 4)]), json([45, 45, 57, 45]), 'track 2\'s T1-3: the acid line\'s notes');
  eq(got[Q.L.ENGINE], 1, 'as a zaq line');

  // T1-3 (32 steps) moved to T1-5 on the same track; undone, nothing to send
  await st.know(dev, 0, [4]);
  hist.record(() => st.moveLines(0, [2], 0, 4));
  eq(st.summary(), '2 lines', 'one made, one emptied');
  hist.undo();
  eq(st.chunks().length, 0, 'undone');
  hist.redo();
  await st.send(dev);
  eq(json([u.lines.has(Q.lineIndex(0, 2)), u.lineBytes(Q.lineIndex(0, 4))[Q.L.LENGTH]]), '[false,32]', 'moved on the unit');
  // a run moved onto itself, one on: the first emptied, the rest put one on
  await st.know(dev, 0, [0, 1, 2]);
  const was = st.takeLines(0, [0, 1]);
  hist.record(() => st.moveLines(0, [0, 1], 0, 1));
  eq(json([st.peek(0, 0).img[Q.L.HAS], !Q.changedRange(st.peek(0, 2).img, Q.lineAs(was[1], 0), Q.LANES_AT, Q.LANES_END - Q.LANES_AT)]), '[0,true]', 'T1-1 emptied, T1-2 now at T1-3');
  hist.undo();
  eq(st.chunks().length, 0, 'undone');

  // emptied: heads known are enough; a line made here, emptied, undone: its steps back
  await st.know(dev, 3, [0], { lanes: false });
  hist.record(() => st.clearLines(3, [0, 1]));
  eq(json(st.chunks().map((c) => [c.addr, c.data.length])), json([[Q.lineAddr(3, 0), 1]]), 'byte 0 alone');
  hist.undo();
  await st.know(dev, 5, [0], { lanes: false });
  hist.record(() => st.makeLine(5, 0, Q.M.GENERIC));
  hist.record(() => Q.setStep(st.peek(5, 0).img, Q.laneOf(st.peek(5, 0).img, L.PITCH), 3, 72));
  hist.record(() => st.clearLines(5, [0]));
  eq(st.chunks().length, 0, 'made here, emptied: nothing to send');
  hist.undo();
  const back = st.peek(5, 0).img;
  eq(json([back[Q.L.HAS], Q.stepAt(back, Q.laneOf(back, L.PITCH), 3)]), '[1,72]', 'undone: made again with its step');
  hist.undo();
  hist.undo();
  st.tidy(); // as the app's undo: made with its steps unread, they go with the line
  eq(st.chunks().length, 0, 'all undone');

  // track 2 (Generic, two lines) onto track 7 (off, none)
  await st.know(dev, 1, all);
  await st.know(dev, 6, all);
  eq(st.trackState(6), 'read', 'every head read: the track read');
  hist.record(() => st.putTrack(6, st.takeTrack(1), 1));
  eq(st.summary(), '1 track, 3 lines', 'its settings and three lines');
  res = await st.send(dev);
  eq(json(res.refused), '[]', 'taken');
  eq(u.proj[Q.trackAddr(6) + Q.T.MACHINE], Q.M.GENERIC, 'a Generic now');
  eqBytes(u.lineBytes(Q.lineIndex(6, 2)).subarray(Q.LANES_AT, Q.LANES_END), u.lineBytes(Q.lineIndex(1, 2)).subarray(Q.LANES_AT, Q.LANES_END), 'its T1-3 as track 2\'s');

  // arr 2 into arr 6 (unused: written whole), arr 7's empty one into arr 3 (byte 0)
  hist.record(() => st.putArr(5, st.takeArr(1)));
  eq(json(st.chunks().map((c) => [c.addr, c.data.length])), json([[Q.arrAddr(5), Q.ARR_USED]]), 'made used: whole');
  hist.record(() => st.putArr(2, st.takeArr(6)));
  eq(st.chunks().filter((c) => c.addr === Q.arrAddr(2)).map((c) => c.data.length).join(), '1', 'cleared: byte 0');
  await st.send(dev);
  eqBytes(u.arrs.subarray(Q.arrAddr(5), Q.arrAddr(5) + Q.ARR_USED), u.arrs.subarray(Q.arrAddr(1), Q.arrAddr(1) + Q.ARR_USED), 'arr 6 as arr 2');
  eq(u.arrs[Q.arrAddr(2)], 0, 'arr 3 unused');
});

test('copy and paste in the view (seqclip): asked before replacing, moving, deleting; what uses a line named; a moved line followed; steps by lane', async () => {
  const fw = [0, 49];
  const L = Q.LANE;
  const mock = new MockBcr32(demoImage(), { fw, speed: 'fast', seq: demoSequencer(fw) });
  const dev = connect(mock);
  const st = new SeqStore();
  st.connected(fw);
  await st.readAll(dev);
  const hist = new History(M.blankImage(), { regions: () => st.regions() });
  const said = [];
  const S = { seq: st, sv: { tab: 'tracks', track: 0, line: 0, ask: null }, conn: { dev }, job: null };
  const jobs = [];
  const clip = seqClip({
    S, job: (label, fn) => (jobs.push(label), fn({ cancelled: false, done: 0, total: 0 })), edit: (fn, o) => hist.record(fn, o),
    render: () => {}, say: (t) => said.push(t), showError: (e) => said.push(`! ${e.message}`),
  });
  const last = () => said[said.length - 1];
  const yes = async () => {
    const a = S.sv.ask;
    assert(a, 'asked');
    S.sv.ask = null;
    await a.go();
  };
  eq(lineNames([0]), 'T1-1', 'one');
  eq(lineNames([2, 3, 4]), 'T1-3–T1-5', 'a run');
  eq(lineNames([0, 17]), 'T1-1, T2-2', 'a few');

  await clip.copyLines(0, [0, 1]);
  eq(jobs.length, 1, 'read in one job');
  eq(S.clip.lines.lines.length, 2, 'two copied');
  await clip.pasteLines(0, 2);
  eq(S.sv.ask?.text, 'Replace T1-3?', 'T1-3 holds something: asked');
  eq(st.chunks().length, 0, 'nothing yet');
  await yes();
  eq(st.summary(), '2 lines', 'pasted after the yes');
  assert(/^Pasted T1-3–T1-4: 2 lines to send/.test(last()), last());
  eq(json([S.sv.line, S.sv.lsel.a]), '[2,3]', 'the lines pasted picked');
  hist.undo();

  // onto another machine's track, past the last line: as its lines, the rest left out
  await clip.pasteLines(2, 63);
  assert(/^Pasted T4-16 \(as Knights Sampler lines\); 1 past T4-16 left out/.test(last()), last());
  hist.undo();

  // what uses track 1's T1-1: arr 1 (its line and chain), the track's chain
  const used = usedBy(st, 0, [0]);
  assert(used.includes('arr 1') && used.includes('the track\'s chain'), json(used));
  eq(json(usedBy(st, 0, [2])), '["arr 2"]', 'T1-3: arr 2');
  await clip.deleteLines(0, [0, 5]);
  assert(/^Delete T1-1\? Used: arr 1, the track's chain/.test(S.sv.ask.text), S.sv.ask.text);
  await yes();
  eq(st.peek(0, 0).img[Q.L.HAS], 0, 'emptied');
  hist.undo();
  await clip.deleteLines(0, [5]);
  eq(json([S.sv.ask, last()]), json([null, 'T1-6: empty already.']), 'nothing to delete: not asked');

  // moved: asked, then followed (the clipboard where it went); changed since copied: refused
  await clip.copyLines(0, [2]);
  await clip.moveLines(1, 5);
  assert(/^Move T1-3 of track 1 to T1-6\? Used: arr 2\.$/.test(S.sv.ask.text), S.sv.ask.text);
  await yes();
  eq(json([st.peek(0, 2).img[Q.L.HAS], st.peek(1, 5).img[Q.L.HAS]]), '[0,1]', 'moved');
  eq(json([S.clip.lines.t, S.clip.lines.ns]), '[1,[5]]', 'the clipboard follows it');
  hist.undo();
  await clip.copyLines(1, [0]);
  hist.record(() => Q.setLine(st.peek(1, 0).img, 'length', 5));
  await clip.moveLines(1, 9);
  assert(/^! T1-1 of track 2 changed since copied/.test(last()), last());
  hist.undo();

  // a track pasted: always asked; an arrangement pasted over a used one: asked, over an unused one not
  await clip.copyTrack(1);
  await clip.pasteTrack(6);
  eq(S.sv.ask.text, 'Replace track 7 with track 2?', 'asked');
  await yes();
  eq(st.summary(), '1 track, 2 lines', 'track 7 as track 2');
  hist.undo();
  clip.copyArr(0);
  clip.pasteArr(1);
  eq(S.sv.ask.text, 'Replace arr 2?', 'a used one: asked');
  S.sv.ask = null;
  clip.pasteArr(9);
  eq(json([S.sv.ask, st.summary()]), json([null, '1 arrangement']), 'an unused one: pasted');
  hist.undo();

  // steps: PITCH 1-4 of track 1's T1-1 into track 2's T1-1 from step 5; every lane; a line without the lane
  await st.know(dev, 1, [0]);
  await st.know(dev, 4, [0]);
  clip.copySteps(0, 0, L.PITCH, [0, 1, 2, 3], 'PITCH');
  clip.pasteSteps(1, 0, 4);
  const g = st.peek(1, 0).img;
  eq(json([...Q.readLane(g, Q.laneOf(g, L.PITCH)).slice(3, 9)]), json([60, 45, 45, 57, 45, 60]), 'PITCH 5-8 the acid line\'s');
  eq(json(S.sv.sel), json({ t: 1, n: 0, id: L.PITCH, a: 4, b: 7 }), 'the steps pasted picked');
  clip.pasteSteps(4, 0, 0);
  assert(/^T1-1 has no PITCH lane/.test(last()), last());
  clip.copySteps(0, 0, 0, [0, 1], '');
  eq(json([S.clip.steps.all, S.clip.steps.lanes.length]), json([true, Q.NOTE_VIEW.length]), 'every lane');
  clip.pasteSteps(1, 0, 62);
  eq(S.sv.sel.b, 63, 'past step 64 left out');
});

test('0.51: the timings: the project\'s and a line\'s, sent as one field with the shuffle byte; a 0.50 unit gets the shuffle byte only', async () => {
  eq(Q.timingSteps(0).length, 55, 'Shuffle: 50-99 %, and 1/7, 1/6, 2/9, 1/4, 1/3 between (1/5 is 60 %)');
  eq(json(Q.timingSteps(5).slice(-2)), json([8 * 252, 9 * 252]), 'Trip D to 59 %');
  eq(Q.timingSteps(5).includes(1400) && Q.timingSteps(5).length, 11, 'Trip D: 50-59 % and 1/9');
  eq(Q.timingName(2, 1400), 'Trip A 55.6 % (s3)');
  eq(json([1400, 1575, 1800, 2100, 2520, 2800, 3150, 4200, 6300, 0].map(Q.timingPct)),
    json(['55.6 %', '56.3 %', '57.1 %', '58.3 %', '60 %', '61.1 %', '62.5 %', '66.7 %', '75 %', '50 %']), 'as Plock shows them on the Rytm: 50 + 50 x the 16ths');
  eq(Q.timingToLegacy(0, 8 * 252), 8, 'Shuffle 58 %: the shuffle byte 8, 58 % as before');
  eq(Q.timingToLegacy(0, 1800), -1, '57.1 %: none');
  const { mock, dev, st, unit } = await seqLinked([0, 51]);
  let p = Q.readProject(unit());
  eq(json([p.timing, p.amount]), json([0, 4 * 252]), 'the demo\'s project: Shuffle 54 %');
  await st.readLine(dev, 1, 1, false);
  eq(json([Q.readHead(st.peek(1, 1).img).timing, Q.readHead(st.peek(1, 1).img).amount]), json([2, 1400]), 'T2-2: its own Trip A 1/9');
  // the project's: Trip D 1/9; T1-1 its own Clave D 1/8; T2-2 back to the project's
  Q.setProjectTiming(st.proj.img, 5, 1400);
  await st.readLine(dev, 0, 0, false);
  Q.setLineTiming(st.peek(0, 0).img, 9, 1575);
  Q.setLineTiming(st.peek(1, 1).img, Q.NONE);
  const ch = st.chunks();
  assert(ch.some((c) => c.space === 4 && c.addr <= Q.P.TIMING && c.addr + c.data.length >= Q.P.TIMING + 3), 'the timing whole');
  await st.send(dev);
  p = Q.readProject(unit());
  eq(json([p.timing, p.amount, unit()[Q.P.SHUFFLE]]), json([5, 1400, 0xFF]), 'the unit: Trip D 1/9, no shuffle byte');
  let l = mock.seq.read(6, Q.lineAddr(0, 0), Q.HEAD_SIZE);
  eq(json([Q.readHead(l).timing, Q.readHead(l).amount, l[Q.L.SHUFFLE]]), json([9, 1575, 0xFF]), 'T1-1: Clave D 1/8');
  l = mock.seq.read(6, Q.lineAddr(1, 1), Q.HEAD_SIZE);
  eq(json([Q.readHead(l).timing, l[Q.L.SHUFFLE], l[Q.L.AMOUNT]]), json([Q.NONE, 0, 0]), 'T2-2: the project\'s');
  await st.readEverything(dev);
  eq(st.dirtyBytes(), 0, 'read again: the same');
  // the unit's rules: an amount past the shape's ignored; the shuffle byte a Shuffle; a shape keeps the amount within it
  await dev.write(Q.P.AMOUNT, [0xC4, 0x09], Q.SP.PROJECT);
  eq(Q.readProject(unit()).amount, 1400, '2500 past Trip D\'s 59 % (2268): ignored');
  await dev.write(Q.P.AMOUNT, [0xDC, 0x08], Q.SP.PROJECT);
  eq(Q.readProject(unit()).amount, 2268, 'its 59 %: taken');
  await dev.write(Q.P.SHUFFLE, [9], Q.SP.PROJECT);
  eq(json([Q.readProject(unit()).timing, Q.readProject(unit()).amount]), json([0, 9 * 252]), 'the shuffle byte 9: Shuffle 59 %');
  await dev.write(Q.P.TIMING, [10], Q.SP.PROJECT);
  eq(json([Q.readProject(unit()).timing, Q.readProject(unit()).amount]), json([10, 9 * 252]), 'Clave E: 59 % kept, its most');
  await dev.write(Q.lineAddr(1, 1) + Q.L.AMOUNT, [100, 0], Q.SP.LINES);
  eq(Q.readHead(mock.seq.read(6, Q.lineAddr(1, 1), Q.HEAD_SIZE)).amount, 0, 'a line on the project\'s: its amount ignored');
  dev.close();
  // 0.50: the shuffle byte only, read as a Shuffle
  const old = await seqLinked([0, 50]);
  await old.st.readLine(old.dev, 1, 1, false);
  const hd = Q.readHead(old.st.peek(1, 1).img);
  eq(json([hd.timing, hd.amount]), json([0, 8 * 252]), '0.50: T2-2\'s shuffle byte 9, Shuffle 58 %');
  eqBytes(old.mock.seq.read(6, Q.lineAddr(1, 1) + Q.L.TIMING, 4), [0xFF, 0xFF, 0xFF, 0xFF], '0.50: no timing bytes');
  Q.setLine(old.st.peek(1, 1).img, 'shuffle', 12);
  Q.setProject(old.st.proj.img, 'shuffle', 7);
  const sent = old.st.chunks();
  assert(sent.every((c) => !(c.space === 6 && c.addr % Q.LINE_SIZE >= Q.L.TIMING && c.addr % Q.LINE_SIZE < Q.L.TIMING + 4) && !(c.space === 4 && c.addr >= Q.P.TIMING && c.addr < Q.P.TIMING + 3)), 'no timing bytes to 0.50');
  await old.st.send(old.dev);
  eq(old.mock.seq.lineBytes(Q.lineIndex(1, 1))[Q.L.SHUFFLE], 12, '0.50: the shuffle byte');
  await old.st.readEverything(old.dev);
  eq(old.st.dirtyBytes(), 0, '0.50: read again, the same');
  old.dev.close();
});

test('0.49 protocol: 50 and 51, the view spaces, space 7\'s names', () => {
  const c = P.decodeCommand(P.host.project(P.PROJECT_OP.COPY, 3, 9));
  eq(json([c.cmd, c.op, c.n, c.arg]), json([0x50, 4, 3, 9]), '50 4 3 9');
  eq(P.decodeCommand(P.frame(P.CMD.PROJECT, [1, 2])).error, 1, 'two bytes: a format error');
  const r = P.decodeReply(P.device.projectDone(2, 0, 9));
  eq(json([r.type, r.op, r.status, r.n]), json(['project', 2, 0, 9]), '51 2 0 9');
  eq(P.viewSpace(3, 5), 0x4D, 'project 4\'s space 5');
  eq(json(P.viewOf(0x4D)), json({ n: 3, s: 5 }), 'and back');
  eq(P.viewOf(0x43), null, '0x43: no space');
  eq(P.viewOf(6), null, 'the live spaces aren\'t views');
  eq(P.spaceSize(P.viewSpace(15, 6)), P.SPACE_SIZE[6], 'a view\'s size: its space\'s');
  eq(P.spaceSize(7), 0x220, 'space 7: 0x220 bytes');
  eq(U.cleanName('  Song\t1 '), 'Song1', 'a name cleaned');
  eq(U.cleanName('   '), null, 'no name');
  eq(U.newName(['Song', 'Song 2'], 'Song 2'), 'Song 3', 'the next number');
  eq(U.newName([], 'Sixteen chars ab'), 'Sixteen chars 2', 'cut to fit 16');
  const b = new Uint8Array(0x220);
  b.set([1, 16, 1, 1, 0, 32, 16], 0);
  b.set([0x10, 0x27, 0, 0], 8);
  b.set([0x20, 0xDD, 2, 0], 12);
  b.set([1, 0x34, 0x12, 0], 0x40);
  b.set([...'Bass'].map((ch) => ch.charCodeAt(0)), 0x50);
  const u = U.parseUnit(b);
  eq(json([u.num, u.unsaved, u.running, u.free, u.room]), json([1, true, false, 10000, 187680]), 'the head');
  eq(json(u.projects), json([{ n: 1, name: 'Bass', bytes: 0x1234 }]), 'project 2, Bass');
});

test('0.49: the unit\'s projects: a file to the unit through a view, copied, loaded (asked, saved, lost), deleted, renamed, FULL', async () => {
  const fw = [0, 49];
  const mock = new MockBcr32(M.blankImage(), { fw, speed: 'fast', seq: demoSequencer(fw) });
  const dev = connect(mock);
  let list = await U.readUnit(dev);
  eq(json([list.num, list.projects.map((p) => p.name)]), json([0, ['Project 1']]), 'one project, playing');
  assert(list.free > 0 && list.free < list.room, 'room used, room free');
  const a = new SeqStore();
  a.connected(fw);
  await a.readEverything(dev);
  const file = F.decode(F.encode({ name: 'demo', fw, seq: a.projectData() }));

  // To unit: named (an empty project), then sent through its view; the one playing untouched
  const counter = mock.seq.counter;
  await U.rename(dev, 1, 'Demo copy');
  const st = new SeqStore();
  st.connected(fw);
  const v = new U.ViewDevice(dev, 1);
  await st.readEverything(v);
  eq(st.projectData().lines.size, 0, 'empty: no lines');
  st.prepareProject(file.seq);
  st.applyProject(file.seq);
  const res = await st.send(v);
  eq(json([res.refused, res.notTaken]), '[[],[]]', 'all taken');
  eq(mock.seq.counter, counter, 'the one playing: no change');
  const back = new SeqStore();
  back.connected(fw);
  await back.readEverything(v);
  const got = back.projectData();
  eq(json([...got.lines.keys()]), json([...file.seq.lines.keys()]), 'the same lines');
  for (const [i, l] of file.seq.lines) {
    const g = got.lines.get(i);
    for (let off = 0; off < Q.LANES_AT; off++) if (Q.fieldAt(6, off).kind === 'rw') eq(g[off], l[off], `line ${i} byte ${off}`);
    eqBytes(g.subarray(Q.LANES_AT, Q.LANES_END), l.subarray(Q.LANES_AT, Q.LANES_END), `line ${i}'s steps`);
  }
  eqBytes(got.arrangements, file.seq.arrangements, 'the arrangements');
  for (let off = 0; off < Q.PROJ_SIZE; off++) if (Q.writable(4, off)) eq(got.project[off], file.seq.project[off], `project byte ${off}`);
  list = await U.readUnit(dev);
  eq(json(list.projects.map((p) => p.name)), json(['Project 1', 'Demo copy']), 'two projects');
  assert(list.projects[1].bytes > 1000 && list.free < list.room - list.projects[0].bytes - list.projects[1].bytes + 1, 'it takes room');

  // copies: to a free one (named after it), never over the one playing
  let r = await U.copy(dev, 1, 2);
  eq(json([r.status, r.n]), json([0, 2]), 'copied to project 3');
  r = await U.copy(dev, 1, 0);
  eq(r.status, P.PROJECT_STATUS.RANGE, 'not over the one playing');
  list = await U.readUnit(dev);
  eq(list.projects[2].name, 'Demo copy 2', 'named after it');

  // loads: an edit here asks; lose it, save it; never while playing
  const i = [...file.seq.lines.keys()][0];
  const [t, n] = [Math.floor(i / Q.LINES), i % Q.LINES];
  const len = mock.seq.lineBytes(i)[Q.L.LENGTH];
  const edit = () => dev.write(Q.lineAddr(t, n) + Q.L.LENGTH, Uint8Array.of((len % 64) + 1), 6);
  await edit();
  r = await U.load(dev, 1, P.PROJECT_LOAD.ASK);
  eq(r.status, P.PROJECT_STATUS.UNSAVED, 'unsaved edits: asked');
  eq((await U.readUnit(dev)).num, 0, 'nothing done');
  mock.projects.running = true;
  eq((await U.load(dev, 1, P.PROJECT_LOAD.LOSE)).status, P.PROJECT_STATUS.PLAYING, 'never while playing');
  mock.projects.running = false;
  eq((await U.load(dev, 1, P.PROJECT_LOAD.LOSE)).status, 0, 'lost, loaded');
  eq((await U.readUnit(dev)).num, 1, 'project 2 plays');
  eq((await U.load(dev, 0, P.PROJECT_LOAD.ASK)).status, 0, 'back, nothing unsaved');
  eq(mock.seq.lineBytes(i)[Q.L.LENGTH], len, 'the edit lost');
  await edit();
  eq((await U.load(dev, 1, P.PROJECT_LOAD.SAVE)).status, 0, 'saved first, loaded');
  eq((await U.load(dev, 0, P.PROJECT_LOAD.ASK)).status, 0, 'back');
  eq(mock.seq.lineBytes(i)[Q.L.LENGTH], (len % 64) + 1, 'the edit kept');

  // delete, rename
  eq((await U.remove(dev, 0)).status, P.PROJECT_STATUS.RANGE, 'not the one playing');
  eq((await U.remove(dev, 2)).status, 0, 'deleted');
  await throws(() => dev.write(U.nameAddr(1), U.nameBytes(' x'), 7), /bad range/, 'a leading space refused');
  await U.rename(dev, 1, 'Live set');
  list = await U.readUnit(dev);
  eq(json(list.projects.map((p) => [p.n, p.name])), json([[0, 'Project 1'], [1, 'Live set']]), 'renamed, one gone');

  // save as new until the unit is full of projects
  for (let k = 0; k < 20; k++) {
    r = await U.saveAs(dev);
    if (r.status) break;
  }
  eq(r.status, P.PROJECT_STATUS.FULL, 'FULL');
  list = await U.readUnit(dev);
  const cur = list.projects.find((p) => p.n === list.num);
  assert(list.projects.length === 16 || list.free < cur.bytes, 'full: of projects or of room');
  eq(cur.name, `Project ${list.projects.length - 1}`, 'each named after the one before: Project 2, 3, ...');
});

// index.html asks for each file by its hash, so a deploy never mixes a cached old file with new ones
test('index.html: every file stamped with its hash', async () => {
  const html = new TextDecoder().decode(await LOAD('index.html'));
  const mods = await modules(LOAD);
  for (const p of ['js/app.js', 'js/proto.js', 'js/unit.js', 'js/ec4/proto.js']) assert(mods.has(p), `${p} reached from js/app.js`);
  const out = await stamped(html, LOAD);
  assert(out === html, 'a stamp is out of date: deno run --allow-read --allow-write tools/stamp.js, then rebuild studio.html');
  for (const p of mods.keys()) assert(html.includes(`"./${p}": "./${p}?v=`), `${p} in the import map`);
});

// load(path) returns a file's bytes from the editor's root, or null.
export async function runTests(load, report = console.log) {
  LOAD = load;
  let failed = 0;
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      report(`ok   ${t.name}`);
    } catch (e) {
      failed++;
      report(`FAIL ${t.name}: ${e.message}`);
    }
  }
  report(`${passed} passed, ${failed} failed`);
  return failed;
}
