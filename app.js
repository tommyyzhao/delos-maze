import { createMazeView } from './maze-view.js';
import { PHYSICS_VERSION, encodeReplay, decodeReplay, toBase64, formatMs } from './replay.mjs';

const $ = id => document.getElementById(`maze-${id}`);
const test = new URLSearchParams(location.search).has('test');
const keys = { best: `delos-maze-best-v${PHYSICS_VERSION}`, name: 'delos-maze-name', theme: 'delos-maze-theme', controls: 'delos-maze-controls', anon: 'delos-maze-anon', replayTip: 'delos-maze-replay-tip' };
const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key, value) => { try { localStorage.setItem(key, value); } catch { /* in-session play still works */ } };
const dialog = $('end'), panel = $('panel'), input = $('name'), form = $('form'), note = $('note'), list = $('board'), tip = $('replay-tip'), tipClose = $('tip-close');
// The leaderboard exists only after a win: nothing here touches /api/runs until onWin.
// The server re-simulates every submitted replay from its recorded tilt inputs (see README, functions/api/runs.js).
let mine = null, board = null, shownName = '', busy = false, pending = false, timer = 0, epoch = 0, returnTo = null; // mine: this session's last winning run, kept in memory; board: null (loading) | 'offline' | top[]
// Unnamed runs go under a random per-device name, so they are not all one shared "anon" row and a device's runs stay together.
const anon = read(keys.anon) || `anon-${crypto.randomUUID().slice(0, 6)}`; write(keys.anon, anon);
const unsent = []; // earlier wins whose save never reached the server; retried when a later save gets through (ponytail: memory only, lost on reload; persist to localStorage if that matters)
let tipShown = read(keys.replayTip) === '1', tipOpen = false, tipTarget = null;

function dismissTip() {
  tipOpen = false;
  if (tipTarget) { tipTarget.className = ''; tipTarget = null; }
  if (tip) tip.hidden = true;
}
function positionTip() {
  if (!tipOpen || !tip || !panel || !tipTarget?.isConnected || !dialog.open) return;
  const p = panel.getBoundingClientRect(), b = tipTarget.getBoundingClientRect();
  const panelBottom = p.top + p.height, panelRight = p.left + p.width;
  const btnCenter = b.left + b.width / 2;
  const bottom = Math.max(8, Math.min(p.height - 44, Math.round(panelBottom - b.top + 8)));
  tip.style.bottom = `${bottom}px`;
  tip.style.setProperty?.('--arrow-right', `${Math.max(12, Math.round(panelRight - 8 - btnCenter))}px`);
}
function attachTip(target) {
  if (!tip) return;
  if (!target || !dialog.open) { if (tipTarget) { tipTarget.className = ''; tipTarget = null; } tip.hidden = true; return; }
  if (!tipShown) { tipShown = true; tipOpen = true; write(keys.replayTip, '1'); }
  if (!tipOpen) { tip.hidden = true; return; }
  if (tipTarget && tipTarget !== target) tipTarget.className = '';
  tipTarget = target; tipTarget.className = 'maze-tip-target';
  tip.hidden = false;
  positionTip();
}
function row({ rank, name, ms, me, watch }) {
  const item = document.createElement('li'), play = document.createElement('button');
  item.className = me ? 'me' : ''; if (me) item.setAttribute('aria-current', 'true');
  for (const text of [rank, name, formatMs(ms)]) { const cell = document.createElement('span'); cell.textContent = text; item.append(cell); }
  play.type = 'button'; play.textContent = '▶'; play.setAttribute('aria-label', `Watch ${name}`); play.addEventListener('click', () => { dismissTip(); watch(play); });
  item.append(play); return { item, play };
}
function renderBoard() {
  list.replaceChildren();
  if (board === null) { attachTip(null); return; }
  let target = null, found = false;
  const key = shownName.toLowerCase(), watchMine = button => startWatch(mine.replay, shownName || 'YOU', button);
  if (board === 'offline') {
    const built = row({ rank: '', name: shownName || 'YOU', ms: mine.ms, me: true, watch: watchMine });
    list.append(built.item); attachTip(built.play); return;
  }
  board.map((top, i) => ({ top, rank: i + 1, me: top.name.toLowerCase() === key })).filter(({ rank, me }) => rank <= 10 || me)
    .forEach(({ top, rank, me }) => {
      const built = row({ rank, name: top.name, ms: top.ms, me, watch: button => watchStored(top.name, button) });
      if (!target || me) target = built.play;
      if (me) found = true;
      list.append(built.item);
    });
  if (!found) { const built = row({ rank: '', name: shownName, ms: mine.ms, me: true, watch: watchMine }); list.append(built.item); target = built.play; } // outside the top 20: still show and replay your own run
  list.querySelector('.me')?.scrollIntoView({ block: 'nearest' });
  attachTip(target);
}
async function send(run) {
  run.b64 ??= toBase64(await encodeReplay(run.replay));
  const payload = JSON.stringify({ key: run.key, name: run.name || anon, physics: PHYSICS_VERSION, replay: run.b64 });
  // keepalive lets the save outlive PLAY AGAIN or a closed tab, but browsers cap keepalive bodies at 64 KiB (a long noisy gyro run exceeds it).
  const response = await fetch('/api/runs', { method: 'POST', keepalive: payload.length < 60_000, headers: { 'content-type': 'application/json' }, body: payload });
  const body = await response.json().catch(() => ({}));
  run.saved = response.ok && body.ok === true;
  return { status: response.status, body };
}
async function save() {
  clearTimeout(timer); timer = 0; if (!mine) return;
  const name = input.value.trim();
  if (name && !/^[A-Za-z0-9 _-]{1,16}$/.test(name)) { note.textContent = '1-16: letters, digits, space, _ -'; return; }
  write(keys.name, name);
  if (busy) { pending = true; return; }
  busy = true; pending = false; const mark = ++epoch, run = mine; run.name = name || anon; note.textContent = 'Saving…';
  try {
    const { status, body } = await send(run);
    if (run.saved) for (const old of unsent.splice(0)) send(old).catch(() => unsent.push(old));
    if (mark === epoch) {
      if (!run.saved) { note.textContent = body.error || `HTTP ${status}`; if (!board) { board = 'offline'; renderBoard(); } } // own run stays watchable
      else { shownName = body.name; board = body.top; note.textContent = name && !body.best ? 'Not your best' : 'Saved'; $('end-best').textContent = name && !body.best ? '' : run.label; renderBoard(); } // hide the local "NEW BEST" while the name has a faster run on the server
    }
  } catch { if (mark === epoch) { board = 'offline'; note.textContent = 'Offline'; renderBoard(); } }
  busy = false; if (pending) save();
}
function open() {
  if (!dialog.open) dialog.showModal();
  (returnTo?.isConnected ? returnTo : $('again')).focus(); // never the name field: it auto-saves, so a stray R or Space typed there would rename the player
  returnTo = null;
}
function startWatch(run, name, button) {
  returnTo = button; dialog.close();
  if (!view.watch(run, name)) { open(); note.textContent = 'Replay unavailable'; }
}
async function watchStored(name, button) {
  note.textContent = 'Loading…';
  try {
    const response = await fetch(`/api/runs/${encodeURIComponent(name)}/replay`, { cache: 'no-store' }); if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const replay = await decodeReplay(new Uint8Array(await response.arrayBuffer()));
    if (String(replay.physics) !== String(PHYSICS_VERSION)) throw new Error('physics version');
    if (!dialog.open) return; // PLAY AGAIN (or another replay) won the race with a slow download
    note.textContent = ''; startWatch(replay, name, button);
  } catch { note.textContent = 'Replay unavailable'; }
}
const savedControls = read(keys.controls);
const controls = $('controls');
const view = createMazeView({ test, makeRenderer: test ? window.__makeRenderer : undefined, // ?test only: lets tests inject a renderer
  gyro: savedControls === 'touch' ? false : savedControls === 'gyro' ? true : undefined,
  onGyroChange(enabled) { if (controls) controls.value = enabled ? 'gyro' : 'touch'; },
  onWin(run) {
    if (mine && !mine.saved) unsent.push(mine);
    mine = run; mine.key = crypto.randomUUID(); epoch++; shownName = ''; pending = false;
    const old = Number(read(keys.best)), best = old > 0 && old < run.ms; if (!best) write(keys.best, String(run.ms));
    $('end-time').textContent = formatMs(run.ms); $('end-best').textContent = run.label = best ? `BEST ${formatMs(old)}` : 'NEW BEST';
    input.value = read(keys.name) || ''; note.textContent = ''; board = null; renderBoard();
    open(); save();
  },
  onWatchEnd({ reset }) { if (!reset && mine) open(); }
});
function again() { if (timer) save(); epoch++; dismissTip(); dialog.close(); view.reset(); }
$('again').addEventListener('click', again);
tipClose?.addEventListener('click', dismissTip);
list.addEventListener('scroll', positionTip, { passive: true });
window.addEventListener('resize', positionTip);
window.addEventListener('online', () => { if (board === 'offline') save(); });
dialog.addEventListener('cancel', event => { event.preventDefault(); again(); }); // every win is already saved
dialog.addEventListener('keydown', event => { // focus trap: Tab wraps inside the dialog
  if (event.key !== 'Tab') return;
  const items = [...dialog.querySelectorAll('input,button')].filter(el => !el.disabled && el.getClientRects().length), first = items[0], last = items.at(-1);
  if (!items.length) return;
  if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
});
input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(save, 600); });
form.addEventListener('submit', event => { event.preventDefault(); save(); input.blur(); }); // blur closes the phone keyboard: Enter is the only "done"
const menu = $('menu'), theme = $('theme');
theme.value = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
theme.addEventListener('change', () => { document.documentElement.dataset.theme = theme.value === 'light' ? 'light' : 'dark'; write(keys.theme, document.documentElement.dataset.theme); view.redraw(); });
if (controls && view.gyroSupported) {
  controls.hidden = false; controls.value = view.gyro ? 'gyro' : 'touch';
  controls.addEventListener('change', () => {
    const wantGyro = controls.value === 'gyro';
    view.setGyro(wantGyro).then(enabled => { controls.value = enabled ? 'gyro' : 'touch'; if (enabled === wantGyro) write(keys.controls, enabled ? 'gyro' : 'touch'); });
  });
}
document.addEventListener('keydown', event => { if (event.key === 'Escape' && menu.open) { menu.open = false; menu.querySelector('summary').focus(); } });
document.addEventListener('click', event => { if (!menu.contains(event.target)) menu.open = false; });
if (test) window.__maze = view;
