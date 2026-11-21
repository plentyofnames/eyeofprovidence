// Tiny DOM helpers.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : String(c));
  }
}

export const $ = (sel, root = document) => root.querySelector(sel);

// Replaces the children of `el`, keeping focus (and the caret) on the element with the
// same data-key if there was one.
// A text or number input being typed in also keeps its text, so a redraw doesn't overwrite what
// the user is typing: when the new value is the typed text up to trailing spaces (names are
// stored as 4 characters), or when it is still the value the box was drawn with (a box that
// commits on change, redrawn for something else before that). If the box now shows another
// value (the device moved to another page), the typed text is dropped instead of landing there.
// The box the redraw removes doesn't commit: Chrome fires its change as it goes, dropped here.
// A number box given the typed text commits it when left or on Enter (the browser takes text
// set by script as no change, so its own change wouldn't come).
// (Lilypad e1f3d8b, plus those two for number boxes: a change to take back to Lilypad.)
export function replace(el, ...children) {
  const active = document.activeElement;
  const inside = !!active && active !== el && el.contains(active);
  const key = inside ? active.dataset.key : null;
  const caret = key && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
  const typed = key && active.tagName === 'INPUT' && (active.type === 'text' || active.type === 'number') ? active.value : null;
  const drawn = typed !== null ? active.defaultValue : null;
  if (inside) active.addEventListener('change', (ev) => ev.stopImmediatePropagation(), { capture: true }); // removed: not an edit
  el.replaceChildren();
  append(el, children);
  if (key) {
    const again = el.querySelector(`[data-key="${CSS.escape(key)}"]`);
    if (again) {
      const same = (a, b) => a.trimEnd() === b.trimEnd();
      if (typed !== null && again.type === active.type && (same(again.value, typed) || same(again.value, drawn))) {
        const was = again.value;
        again.value = typed;
        if (again.type === 'number' && typed !== was) commitOnLeave(again, was);
      }
      again.dataset.restoring = '1'; // tells focus handlers this is not a new focus
      again.focus({ preventScroll: true });
      delete again.dataset.restoring;
      if (caret && again.setSelectionRange && again.type === 'text') {
        try {
          again.setSelectionRange(...caret);
        } catch {}
      }
    }
  }
}

// A change of box (its text set by script) when it's left or Enter is pressed, unless one came
// (the user typed on) or the text is back to what the box was drawn with.
function commitOnLeave(box, drawn) {
  let done = false;
  const commit = () => {
    if (done || box.value === drawn) return;
    done = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
  };
  box.addEventListener('change', () => (done = true));
  box.addEventListener('blur', commit);
  box.addEventListener('keydown', (ev) => ev.key === 'Enter' && commit());
}

export function download(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
