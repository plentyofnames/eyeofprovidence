// The projects folder: one folder on disk, picked once (the File System Access API, Chrome and
// Edge), its handle kept in the browser (IndexedDB) so it's there next time. Its Name.rcproj files
// are the projects (projfile.js), each by its file's name: renamed in the Finder, it shows so.
// Renaming here changes the name in it too. Deleting moves a file into its "Deleted" folder. A
// browser asks again for the folder after a restart: allow() (from a click) does that.

import { EXT, KIND, decode, summary, fileName, nameOf } from './projfile.js';

const DB = 'eye-of-providence';
const STORE = 'handles';
const KEY = 'projects';
export const DELETED = 'Deleted';

export const supported = () => typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';

function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => (db.close(), resolve(req?.result));
      tx.onerror = () => (db.close(), reject(tx.error));
    };
  });
}

export class Folder {
  constructor() {
    this.handle = null;
    this.access = 'none'; // 'none' (no folder), 'prompt' (allow() asks), 'granted', 'denied'
    this.list = null; // [{file, name (the file's), inner (the name in it), saved, modified, summary, error}] as read last
  }

  get name() {
    return this.handle?.name ?? '';
  }
  get ready() {
    return !!this.handle && this.access === 'granted';
  }

  // The folder picked before, if the browser kept it (no prompt here)
  async restore() {
    try {
      const h = await idb('readonly', (s) => s.get(KEY));
      if (h) await this.use(h, false);
    } catch {
      // no IndexedDB, or the handle is gone: pick one
    }
    return this.access;
  }

  // A handle to use as the folder (the picker's; a test's OPFS folder). keep: in IndexedDB too.
  async use(handle, keep = true) {
    this.handle = handle;
    this.list = null;
    if (keep) await idb('readwrite', (s) => s.put(handle, KEY)).catch(() => {});
    this.access = handle.queryPermission ? await handle.queryPermission({ mode: 'readwrite' }) : 'granted';
    return this.access;
  }

  // The picker (from a click): Documents to start, where it was last time after
  async pick() {
    const h = await window.showDirectoryPicker({ id: 'rotary-club-projects', mode: 'readwrite', startIn: 'documents' });
    await this.use(h);
    if (this.access !== 'granted') await this.allow();
    return this.access;
  }

  // The browser's prompt for the folder kept (from a click)
  async allow() {
    if (!this.handle) return 'none';
    this.access = this.handle.requestPermission ? await this.handle.requestPermission({ mode: 'readwrite' }) : 'granted';
    return this.access;
  }

  // The projects in it, newest first, each read for its summary
  async refresh() {
    if (!this.ready) return (this.list = null);
    const out = [];
    for await (const [file, h] of this.handle.entries()) {
      if (h.kind !== 'file' || !file.toLowerCase().endsWith(EXT) || file.startsWith('.')) continue;
      const f = await h.getFile();
      const item = { file, name: nameOf(file), inner: '', modified: f.lastModified, saved: null, summary: '', error: null, hasPages: false, hasSeq: false };
      try {
        const p = decode(await f.text());
        item.inner = p.name;
        item.saved = p.saved;
        item.summary = summary(p);
        item.hasPages = !!p.pages;
        item.hasSeq = !!p.seq;
      } catch (e) {
        item.error = e.message;
      }
      out.push(item);
    }
    out.sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name));
    return (this.list = out);
  }

  has(file) {
    return !!this.list?.some((x) => x.file.toLowerCase() === file.toLowerCase());
  }

  async read(file) {
    const h = await this.handle.getFileHandle(file);
    return (await h.getFile()).text();
  }

  // Written whole: a new file, or one replaced
  async write(file, text) {
    const h = await this.handle.getFileHandle(file, { create: true });
    const w = await h.createWritable();
    await w.write(text);
    await w.close();
  }

  // The file names in the folder now (not the list as read last)
  async files() {
    const out = [];
    for await (const [file, h] of this.handle.entries()) if (h.kind === 'file') out.push(file);
    return out;
  }

  // Under a new name: the file written anew under it, with the name in it changed, then the old one
  // removed. Another file of that name: refused. Returns the new file's name.
  async rename(file, name) {
    const to = fileName(name);
    const low = to.toLowerCase();
    if (low !== file.toLowerCase() && (await this.files()).some((f) => f.toLowerCase() === low)) throw new Error(`${to} is in the folder already`);
    let text = await this.read(file);
    try {
      const o = JSON.parse(text);
      if (o?.rotaryClub === KIND) text = JSON.stringify({ ...o, name: String(name).trim() }, null, 1) + '\n';
    } catch {
      // not a project file: renamed as it is
    }
    if (to === file) {
      await this.write(file, text);
    } else if (low === file.toLowerCase()) {
      // only the case: through another name first, as a folder that ignores case has them the same file
      const tmp = `.${to}.renaming`;
      await this.write(tmp, text);
      await this.handle.removeEntry(file);
      await this.write(to, text);
      await this.handle.removeEntry(tmp);
    } else {
      await this.write(to, text);
      await this.handle.removeEntry(file);
    }
    return to;
  }

  // Into the folder's Deleted folder (a file of the same name there: "Name 2.rcproj")
  async remove(file) {
    const text = await this.read(file);
    const bin = await this.handle.getDirectoryHandle(DELETED, { create: true });
    let to = file;
    for (let k = 2; await bin.getFileHandle(to).then(() => true, () => false); k++) to = `${file.slice(0, -EXT.length)} ${k}${EXT}`;
    const h = await bin.getFileHandle(to, { create: true });
    const w = await h.createWritable();
    await w.write(text);
    await w.close();
    await this.handle.removeEntry(file);
    return to;
  }
}
