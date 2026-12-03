// The unit's projects (Rotary Club 0.49): up to 16 on the BCR32, by name, one of them playing.
// Space 7 lists them (proto.js UNIT); a name written there renames one or makes an empty one; 50
// loads, saves as, deletes and copies them. Another project's spaces 4-6 are its view spaces:
// ViewDevice hands them to SeqStore as 4-6, so its read and Send work on a project that isn't
// playing, written straight into its saved version.

import { SPACE, UNIT, viewSpace, PROJECT_OP, PROJECT_NEW, PROJECT_STATUS_TEXT } from './proto.js';
import * as Q from './seq.js';

export const fw49 = (fw) => !!fw && Q.fwHas(fw, 49);

const le = (b, a, n) => {
  let v = 0;
  for (let k = n - 1; k >= 0; k--) v = v * 256 + b[a + k];
  return v;
};

// Space 7's bytes -> {num, unsaved, running, free, room, projects: [{n, name, bytes}] (those there)}
export function parseUnit(b) {
  const count = Math.min(b[1], UNIT.COUNT);
  const projects = [];
  for (let n = 0; n < count; n++) {
    const at = UNIT.AT + UNIT.ONE * n;
    if (b[at] !== 1) continue;
    let name = '';
    for (let k = 0; k < UNIT.NAME_LEN && b[at + UNIT.NAME + k]; k++) name += String.fromCharCode(b[at + UNIT.NAME + k]);
    projects.push({ n, name, bytes: le(b, at + 1, 3) });
  }
  return { version: b[0], count, num: b[2], unsaved: b[3] === 1, running: b[4] === 1, free: le(b, 8, 4), room: le(b, 12, 4), projects };
}

// A name as the unit takes it: 1-16 characters, space to ~, not starting with a space; or null
export function cleanName(s) {
  const t = String(s ?? '').replace(/[^\x20-\x7E]/g, '').trim().slice(0, UNIT.NAME_LEN).trimEnd();
  return t || null;
}
export function nameBytes(name) {
  const b = new Uint8Array(UNIT.NAME_LEN);
  for (let k = 0; k < name.length && k < UNIT.NAME_LEN; k++) b[k] = name.charCodeAt(k);
  return b;
}
export const nameAddr = (n) => UNIT.AT + UNIT.ONE * n + UNIT.NAME;

// The unit's own rule for a new name: "Song" -> "Song 2", "Song 2" -> "Song 3", the first not taken
export function newName(names, from) {
  const stem = String(from || 'Project').replace(/ \d+$/, '');
  for (let k = 2; ; k++) {
    const tail = ` ${k}`;
    const n = stem.slice(0, UNIT.NAME_LEN - tail.length).trimEnd() + tail;
    if (!names.includes(n)) return n;
  }
}

// A Device whose spaces 4-6 are project n's (its view spaces); the rest as the device's
export class ViewDevice {
  constructor(dev, n) {
    this.dev = dev;
    this.n = n;
  }
  map(space) {
    return space >= SPACE.PROJECT && space <= SPACE.LINES ? viewSpace(this.n, space) : space;
  }
  read(addr, len, space) {
    return this.dev.read(addr, len, this.map(space));
  }
  readRange(space, addr, len, onStep, chunk) {
    return this.dev.readRange(this.map(space), addr, len, onStep, chunk);
  }
  write(addr, data, space) {
    return this.dev.write(addr, data, this.map(space));
  }
}

// What a 50 says went wrong, as words; '' when it's done
export const opText = (status) => (status ? PROJECT_STATUS_TEXT[status] ?? `status ${status}` : '');

// ---- the requests (dev: a Device)

export async function readUnit(dev) {
  return parseUnit(await dev.readRange(SPACE.UNIT, 0, UNIT.LEN));
}
export function rename(dev, n, name) {
  return dev.write(nameAddr(n), nameBytes(name), SPACE.UNIT);
}
export const load = (dev, n, how) => dev.project(PROJECT_OP.LOAD, n, how);
export const saveAs = (dev, n = PROJECT_NEW) => dev.project(PROJECT_OP.SAVE_AS, n, 0);
export const remove = (dev, n) => dev.project(PROJECT_OP.DELETE, n, 0);
export const copy = (dev, from, to) => dev.project(PROJECT_OP.COPY, from, to);
