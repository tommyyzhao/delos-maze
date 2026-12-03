// app.js against a fake DOM: auto-saves on win, auto-saves name edits (debounced + Enter + PLAY AGAIN flush), no /api/runs call before win.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PHYSICS_VERSION, encodeReplay } from '../replay.mjs';

const holds = JSON.parse(readFileSync(new URL('./maze-replay.json', import.meta.url), 'utf8'));
class Node {
  constructor(id = '') { this.id = id; this.hidden = false; this.disabled = false; this.open = false; this.value = ''; this.textContent = ''; this.style = {}; this.children = []; this.listeners = {}; this.attrs = {}; }
  addEventListener(t, f) { (this.listeners[t] ||= []).push(f); } removeEventListener(t, f) { this.listeners[t] = (this.listeners[t] || []).filter(x => x !== f); }
  fire(t, e = {}) { const event = { type: t, preventDefault() { this.prevented = true; }, target: this, ...e }; for (const f of this.listeners[t] || []) f(event); return event; }
  setAttribute(k, v) { this.attrs[k] = v; } focus() { this.focused = true; } blur() { this.focused = false; } select() {} contains(n) { return n === this; }
  querySelector() { return null; } append(...c) { this.children.push(...c); } replaceChildren(...c) { this.children = c; } getBoundingClientRect() { return { left: 0, top: 0, width: 300, height: 300 }; } hasPointerCapture() { return false; }
  showModal() { this.open = true; } close() { this.open = false; } get isConnected() { return true; }
}
const nodes = new Map(); const get = id => nodes.get(id) || (nodes.set(id, new Node(id)), nodes.get(id));
const prefix = n => { const qx = new Int16Array(n), qy = new Int16Array(n); let i = 0; for (const [c, x, y] of holds) for (let k = 0; k < c && i < n; k++, i++) { qx[i] = x; qy[i] = y; } return { ticks: n, qx, qy }; };
const stored = await encodeReplay(prefix(9704));
const fetches = []; let raf = null, top = [{ name: 'Zed', ms: 45000 }, { name: 'Ada', ms: 50000 }];
const store = new Map();
const makeFetch = () => async (url, init = {}) => {
  const body = init.body ? JSON.parse(init.body) : null;
  fetches.push({ url: String(url), method: init.method || 'GET', body });
  if (init.method === 'POST') return { ok: true, json: async () => ({ ok: true, ms: 40433, name: body?.name?.trim() || 'anon', best: true, top }) };
  if (String(url).endsWith('/replay')) return { ok: true, arrayBuffer: async () => stored.buffer.slice(stored.byteOffset, stored.byteOffset + stored.length) };
  return { ok: true, json: async () => ({ top }) };
};
Object.assign(globalThis, {
  document: Object.assign(new Node('document'), { getElementById: get, createElement: () => new Node(), hidden: false, documentElement: { dataset: { theme: 'dark' } } }),
  window: new Node('window'), location: { search: '?test' }, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: fn => (raf = fn, 1), cancelAnimationFrame: () => { raf = null; },
  localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) },
  fetch: makeFetch(),
});
window.__makeRenderer = async () => ({ render() {}, reset() {}, dispose() {}, direction: (x, y) => ({ x, y }), project: () => ({ x: 0, y: 0 }) });
await import('../app.js'); await new Promise(r => setImmediate(r));
const waitFor = async cond => { for (let i = 0; i < 2000 && !cond(); i++) await new Promise(r => setTimeout(r, 5)); };
const view = window.__maze, dialog = get('maze-end'), flush = () => new Promise(r => setImmediate(r));
const run = (until, ms = 1000 / 60) => { let t = 1000, n = 0; while (raf && !until() && n++ < 1e6) { const f = raf; f(t); t += ms; } };

// before a win: no overlay, no board, no /api/runs
assert.equal(view.mode, 'ready'); assert.equal(dialog.open, false); assert.equal(fetches.length, 0);
get('maze-start').fire('click'); view.feed(holds); view.timeScale = 4; run(() => view.mode === 'won' || view.ticks > 2000);
assert.equal(dialog.open, false); assert.equal(fetches.length, 0, 'no /api/runs while playing');

// win: auto-saves via POST /api/runs with a 36-char key and a random per-device anon-xxxxxx name (when nothing saved); board shown with own row appended, one-time replay tip points at a replay button
view.timeScale = 4; run(() => view.mode === 'won'); await waitFor(() => get('maze-board').children.length === 3);
assert.equal(view.mode, 'won'); assert.equal(dialog.open, true);
assert.equal(fetches.length, 1); assert.equal(fetches[0].url, '/api/runs'); assert.equal(fetches[0].method, 'POST');
const key1 = fetches[0].body.key;
const anon = fetches[0].body.name; assert.equal(key1.length, 36); assert.match(anon, /^anon-[0-9a-f]{6}$/); assert.equal(store.get('delos-maze-anon'), anon, 'anon name is per device, kept');
assert.equal(get('maze-name').value, '', 'the anon name is never written into the name field'); assert.equal(store.get('delos-maze-name'), '');
assert.equal(get('maze-again').focused, true, 'focus goes to PLAY AGAIN, never the auto-saving name field'); assert.notEqual(get('maze-name').focused, true);
assert.equal(get('maze-end-time').textContent, '0:40.43'); assert.equal(get('maze-end-best').textContent, 'NEW BEST');
assert.equal(get('maze-board').children[0].children[1].textContent, 'Zed');
{ const own = get('maze-board').children[2]; assert.equal(own.className, 'me', 'own unnamed run is shown and highlighted even off the board'); assert.equal(own.children[1].textContent, anon); }
assert.equal(get('maze-replay-tip').hidden, false, 'one-time replay tip shown for new user');
assert.equal(store.get('delos-maze-replay-tip'), '1', 'replay tip persisted as seen');
assert.equal(get('maze-board').children[2].children[3].className, 'maze-tip-target', 'points at a replay button');

// invalid name sends nothing and shows rule
get('maze-name').value = 'bad<name>'; get('maze-form').fire('submit'); await flush();
assert.equal(fetches.length, 1); assert.equal(get('maze-note').textContent, '1-16: letters, digits, space, _ -');

// typing Ada + firing input debounces and sends second POST with SAME key and name Ada; localStorage updated; own row highlighted; note Saved
get('maze-name').value = 'Ada'; get('maze-name').fire('input');
await waitFor(() => fetches.length === 2);
assert.equal(fetches[1].method, 'POST'); assert.equal(fetches[1].body.key, key1); assert.equal(fetches[1].body.name, 'Ada');
assert.equal(store.get('delos-maze-name'), 'Ada');
assert.equal(get('maze-note').textContent, 'Saved');
const me = get('maze-board').children.find(li => li.className === 'me'); assert(me && me.attrs['aria-current'] === 'true', 'own row highlighted');

// form submit saves immediately
get('maze-name').value = 'Zed'; const ev = get('maze-form').fire('submit'); assert.equal(ev.prevented, true);
await waitFor(() => fetches.length === 3);
assert.equal(fetches[2].body.key, key1); assert.equal(fetches[2].body.name, 'Zed');

// watch ▶ closes the overlay and plays; dismisses the replay tip; Escape leaves and the overlay returns without re-showing the tip
get('maze-board').children[0].children[3].fire('click'); await waitFor(() => view.mode === 'watching');
assert.equal(get('maze-replay-tip').hidden, true, 'clicking replay dismisses tip');
assert.equal(dialog.open, false); assert.equal(view.mode, 'watching');
document.fire('keydown', { key: 'Escape' }); assert.equal(view.mode, 'ended'); assert.equal(dialog.open, true, 'overlay returns after the replay');
assert.equal(get('maze-replay-tip').hidden, true, 'tip does not reappear after returning from replay');

// PLAY AGAIN within debounce window still sends pending name
const posts = () => fetches.filter(f => f.method === 'POST');
get('maze-name').value = 'Grace'; get('maze-name').fire('input');
assert.equal(posts().length, 3, 'debounced, not sent yet');
get('maze-again').fire('click'); assert.equal(dialog.open, false); assert.equal(view.mode, 'ready'); assert.equal(get('maze-start').hidden, false);
await waitFor(() => posts().length === 4);
assert.equal(posts()[3].body.key, key1); assert.equal(posts()[3].body.name, 'Grace');

// next win: name prefilled from localStorage and sent with a NEW key; replay tip stays hidden
get('maze-start').fire('click'); view.feed(holds); view.timeScale = 4; run(() => view.mode === 'won');
await waitFor(() => posts().length === 5);
assert.equal(get('maze-name').value, 'Grace');
assert.equal(posts()[4].body.name, 'Grace'); assert.notEqual(posts()[4].body.key, key1, 'new win gets a new key');
assert.equal(get('maze-replay-tip').hidden, true, 'one-time replay tip never repeats on later wins');

// offline win: fetch failure shows Offline with own run
get('maze-again').fire('click');
globalThis.fetch = async () => { throw new Error('down'); };
get('maze-start').fire('click'); view.feed(holds); view.timeScale = 4; run(() => view.mode === 'won'); await waitFor(() => get('maze-note').textContent === 'Offline');
assert.equal(get('maze-end-best').textContent, 'NEW BEST', 'equal time is not worse than the stored best');
assert.equal(get('maze-note').textContent, 'Offline'); assert.equal(get('maze-board').children.length, 1);
// a win whose save never arrived is sent again when a later save gets through; a server error still leaves the own run watchable
get('maze-again').fire('click'); fetches.length = 0; globalThis.fetch = makeFetch();
get('maze-start').fire('click'); view.feed(holds); view.timeScale = 4; run(() => view.mode === 'won'); await waitFor(() => posts().length === 2);
assert.equal(new Set(posts().map(p => p.body.key)).size, 2, 'the unsent run and the new run are both saved'); assert(posts().every(p => p.body.name === 'Grace'));
get('maze-again').fire('click'); globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
get('maze-start').fire('click'); view.feed(holds); view.timeScale = 4; run(() => view.mode === 'won'); await waitFor(() => get('maze-note').textContent === 'HTTP 500');
assert.equal(get('maze-board').children.length, 1); assert.equal(get('maze-board').children[0].className, 'me');
assert.equal(PHYSICS_VERSION, 4);
console.log('PASS app: auto-save on win (no /api/runs before), debounced/submit/PLAY-AGAIN rename with same key, validation, per-device anon name, own row off the board, new key on next win, replay tip, watch/Escape, offline, unsent retry, server error');
