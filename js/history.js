// Undo/redo for edits of the image. Each step keeps only the bytes it changed.
// `regions` (optional): () => [[key, Uint8Array], ...], more memory the same steps cover (the
// sequencer's spaces), its bytes keyed key + offset, past the image's own addresses.

export class History {
  constructor(img, { limit = 300, mergeMs = 1500, regions = null } = {}) {
    this.img = img;
    this.regions = regions;
    this.limit = limit;
    this.mergeMs = mergeMs;
    this.done = [];
    this.undone = [];
  }

  _mem() {
    return [[0, this.img], ...(this.regions ? this.regions() : [])];
  }
  _set(addr, v, mem) {
    if (addr < this.img.length) {
      this.img[addr] = v;
      return;
    }
    for (const [key, arr] of mem) {
      if (addr >= key && addr < key + arr.length) {
        arr[addr - key] = v;
        return;
      }
    }
  }

  get canUndo() {
    return this.done.length > 0;
  }
  get canRedo() {
    return this.undone.length > 0;
  }

  clear() {
    this.done.length = 0;
    this.undone.length = 0;
  }

  // Runs fn (which edits the image) as one undo step. Steps with the same `key` in quick
  // succession (typing a name) merge into one. Returns the step, or null if nothing changed.
  record(fn, { key = null, label = '', now = Date.now() } = {}) {
    const mem = this._mem();
    const before = mem.map(([, arr]) => arr.slice());
    fn();
    const changes = new Map(); // addr (or key + offset) -> [before, after]
    mem.forEach(([key, arr], r) => {
      const b = before[r];
      for (let a = 0; a < b.length; a++) if (b[a] !== arr[a]) changes.set(key + a, [b[a], arr[a]]);
    });
    if (!changes.size) return null;
    const last = this.done[this.done.length - 1];
    if (key && last && last.key === key && now - last.t < this.mergeMs && !this.undone.length) {
      for (const [a, [b, after]] of changes) last.changes.set(a, [last.changes.has(a) ? last.changes.get(a)[0] : b, after]);
      for (const [a, [b, after]] of last.changes) if (b === after) last.changes.delete(a);
      last.t = now;
      if (!last.changes.size) this.done.pop();
      return last;
    }
    const step = { changes, key, label, t: now };
    this.done.push(step);
    this.undone.length = 0;
    if (this.done.length > this.limit) this.done.shift();
    return step;
  }

  undo() {
    const step = this.done.pop();
    if (!step) return null;
    const mem = this._mem();
    for (const [a, [b]] of step.changes) this._set(a, b, mem);
    this.undone.push(step);
    return step;
  }

  redo() {
    const step = this.undone.pop();
    if (!step) return null;
    const mem = this._mem();
    for (const [a, [, after]] of step.changes) this._set(a, after, mem);
    this.done.push(step);
    return step;
  }
}
