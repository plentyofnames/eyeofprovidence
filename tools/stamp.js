// Stamps index.html's files with a hash of their contents, so a deploy can't mix old and new
// files. GitHub Pages lets a browser keep each file for 10 minutes; on 2026-12-03 a new unit.js
// met a cached old proto.js and the page didn't start. style.css and js/app.js get ?v=<hash>,
// and an import map gives each module js/app.js reaches its own, so a module's './proto.js'
// asks for js/proto.js?v=<hash> too. A file that didn't change keeps its address (and its cache).
//
// After a change to js/ or style.css:
//   deno run --allow-read --allow-write tools/stamp.js     (or: node tools/stamp.js)
// then rebuild studio.html (bcr32-fw: tools/build_studio.py). test/core.test.js fails while a
// stamp is out of date.

const IMPORT = /(?:^|[^\w$.])(?:import|export)\s*(?:[^'";]*?\bfrom\s*)?['"](\.{1,2}\/[^'"]+)['"]/g;
const HEAD = /<link rel="stylesheet" href="style\.css[^"]*">[\s\S]*?<script type="module" src="js\/app\.js[^"]*"><\/script>/g;

// The first 10 hex digits of the bytes' SHA-256
export async function hashOf(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...d.slice(0, 5)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// The modules entry reaches, path (from the editor's root) -> bytes; load(path) gives a file's bytes
export async function modules(load, entry = 'js/app.js') {
  const seen = new Map();
  const todo = [entry];
  while (todo.length) {
    const p = todo.pop();
    if (seen.has(p)) continue;
    const b = await load(p);
    if (!b) throw new Error(`${p}: not found`);
    seen.set(p, b);
    for (const m of new TextDecoder().decode(b).matchAll(IMPORT)) {
      todo.push(new URL(m[1], `https://x/${p}`).pathname.slice(1));
    }
  }
  return seen;
}

// index.html as it should be: style.css, the import map and js/app.js stamped
export async function stamped(html, load) {
  const found = html.match(HEAD) ?? [];
  if (found.length !== 1) throw new Error('index.html: expected style.css, then js/app.js, once');
  const mods = await modules(load);
  const v = {};
  for (const [p, b] of mods) v[p] = await hashOf(b);
  const css = await load('style.css');
  if (!css) throw new Error('style.css: not found');
  const imports = Object.fromEntries([...mods.keys()].sort().map((p) => [`./${p}`, `./${p}?v=${v[p]}`]));
  const map = JSON.stringify({ imports }, null, 2).replace(/\n/g, '\n  ');
  const head = [
    `<link rel="stylesheet" href="style.css?v=${await hashOf(css)}">`,
    `<script type="importmap">\n  ${map}\n  </script>`,
    `<script type="module" src="js/app.js?v=${v['js/app.js']}"></script>`,
  ].join('\n  ');
  return html.replace(HEAD, head);
}

// Run from the command line: index.html rewritten when a stamp changed
const deno = globalThis.Deno;
const proc = globalThis.process;
const main = deno
  ? import.meta.main
  : !!proc?.argv?.[1] && import.meta.url === (await import('node:url')).pathToFileURL(proc.argv[1]).href;
if (main) {
  const root = new URL('../', import.meta.url);
  const fs = deno ? null : await import('node:fs/promises');
  const load = (p) => (deno ? deno.readFile(new URL(p, root)) : fs.readFile(new URL(p, root)).then((b) => new Uint8Array(b))).catch(() => null);
  const file = new URL('index.html', root);
  const html = new TextDecoder().decode(await load('index.html'));
  const out = await stamped(html, load);
  if (out === html) {
    console.log('index.html: the stamps are current.');
  } else {
    if (deno) await deno.writeTextFile(file, out);
    else await fs.writeFile(file, out);
    console.log(`index.html stamped (${(await modules(load)).size} modules). Rebuild studio.html: bcr32-fw tools/build_studio.py`);
  }
}
