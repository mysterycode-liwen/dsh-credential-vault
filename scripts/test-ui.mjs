import fs from 'fs';
import assert from 'node:assert/strict';

const src = fs.readFileSync('client.js', 'utf8');
let mod = null;
const sample = JSON.stringify([{ id: 'u1', title: 'GitHub', category: 'account', username: 'me', password: 'pw', updatedAt: 1 }]);
const win = {
  localStorage: { getItem(k) { return k.includes('entries') ? sample : null; }, setItem() {} },
  crypto: globalThis.crypto,
  fetch: () => Promise.resolve({ json: () => Promise.resolve({ ok: true, plugins: [] }) }),
  addEventListener() {}, removeEventListener() {},
  setTimeout() { return 0; }, clearTimeout() {},
  setInterval() { return 0; }, clearInterval() {},
  open() { return {}; },
};
win.window = win;
win.__ModuleLoader__ = { load(def) { mod = def; } };

new Function('window', 'document', 'navigator', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', src)(
  win,
  { addEventListener() {}, removeEventListener() {} },
  { clipboard: null },
  () => 0, () => 0, () => {}, () => {}
);
assert(mod && typeof mod.factory === 'function', 'client module loaded');

class VNode { constructor(tag, props, children) { this.tag = tag; this.props = props; this.children = children; } }
let hooks = [];
let idx = 0;
const React = {
  createElement(tag, props, ...children) {
    for (const c of children) {
      if (Array.isArray(c)) continue;
      assert(!(c && typeof c === 'object' && Object.getPrototypeOf(c) === Object.prototype), 'no raw object children');
    }
    if (typeof tag === 'function') return tag(props || {}, ...children);
    return new VNode(tag, props || {}, children);
  },
  useState(init) {
    const i = idx++;
    if (!(i in hooks)) hooks[i] = typeof init === 'function' ? init() : init;
    return [hooks[i], (v) => { hooks[i] = typeof v === 'function' ? v(hooks[i]) : v; }];
  },
  useEffect(fn) { fn(); },
  useRef() { return { current: null }; },
};

const slots = {};
const ctx = {
  get() { return null; },
  slots: {
    inject(name, fn) {
      fn(ctx);
    },
    register(spec, comp) {
      slots[spec.name] = comp;
      return { ...spec, component: comp };
    },
  },
};
mod.factory(() => React).apply(ctx);

function flatten(node, out = []) {
  if (Array.isArray(node)) { node.forEach((n) => flatten(n, out)); return out; }
  if (!(node instanceof VNode)) return out;
  out.push(node);
  flatten(node.children, out);
  flatten(Object.values(node.props || {}), out);
  return out;
}
function byClass(nodes, cls) {
  return nodes.filter((n) => String(n.props.className || '').split(/\s+/).includes(cls));
}

hooks = []; idx = 0;
slots.main(); // mount: effects load entries from localStorage
idx = 0;
const panel = flatten(slots.main());

assert(byClass(panel, 'cv-head-add').length === 1, 'single primary Add button in header');
assert(byClass(panel, 'cv-btn-icon').length === 1, 'collapsed More menu trigger in header');
assert(byClass(panel, 'cv-more-menu').length === 0, 'More menu closed by default');
assert(byClass(panel, 'cv-filter-panel').length === 0, 'filter panel collapsed by default');
assert(byClass(panel, 'cv-filter-summary').length === 0, 'no active filter summary initially');
assert(byClass(panel, 'cv-card').length === 1, 'sample entry rendered as card');
assert(panel.some((n) => n.tag === 'svg' && n.props.viewBox === '0 0 24 24'), 'SVG icons rendered');
const moreBtn = byClass(panel, 'cv-btn-icon')[0];
const moreDots = flatten(moreBtn).filter((n) => n.tag === 'circle' && n.props.fill === 'currentColor' && Number(n.props.r) >= 1.5);
assert(moreDots.length === 3, 'More button renders three visible dots');

// Exercise collapsed branches by toggling one hook value at a time.
const baseline = hooks.slice();
function withHookValue(value, cls) {
  for (let i = 0; i < baseline.length; i++) {
    const orig = baseline[i];
    if (typeof orig === 'object' && orig !== null) continue;
    hooks = baseline.slice();
    hooks[i] = value;
    idx = 0;
    let tree;
    try { tree = flatten(slots.main()); } catch (e) { continue; }
    if (byClass(tree, cls).length) return tree;
  }
  hooks = baseline.slice();
  return null;
}
const moreNodes = withHookValue(true, 'cv-more-menu');
assert(moreNodes && byClass(moreNodes, 'cv-more-item').length === 3, 'More menu renders 3 items');
const filterNodes = withHookValue(true, 'cv-filter-panel');
assert(filterNodes && byClass(filterNodes, 'cv-filter-chips-scroll').length === 1, 'filter panel renders scrollable category chips');

const settingsComp = slots['settings.section'];
assert(typeof settingsComp === 'function', 'settings section registered');
hooks = []; idx = 0;
const settingsNodes = flatten(settingsComp());
assert(byClass(settingsNodes, 'cv-about-group').length === 1, 'update + Star merged into About group');
assert(byClass(settingsNodes, 'cv-settings-section-title').length === 1, 'About section heading present');

assert(src.includes('.cv-card:hover'), 'card hover style present');
assert(src.includes('.cv-toast{position:absolute'), 'toast anchored to panel');
assert(src.includes(':focus-visible'), 'focus-visible styles present');
console.log('UI smoke tests: ALL PASS');
