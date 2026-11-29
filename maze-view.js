import { parseMaze, createState, step, DT } from './maze.mjs';
import { MAZE_SVG } from './maze-data.mjs';
import { quantize, Q, Recorder, ticksToMs, formatMs } from './replay.mjs';

async function loadMazeRenderer(options) {
  const { createMazeRenderer } = await import('./maze-renderer.mjs');
  return createMazeRenderer(options);
}

const GOAL_FADE_TICKS = 600; // the GOAL callout fades 2.5 s of play (or replay) after the first non-zero tilt
const GYRO_MAX_SIN = Math.sin(25 * Math.PI / 180); // ~25 deg phone tilt maps to full 30 deg board tilt
const GYRO_DEAD = 0.05; // ~1.25 deg deadzone to prevent hand-tremor drift

function screenAngle() {
  const angle = window.screen?.orientation?.angle ?? window.orientation ?? 0;
  return Number.isFinite(angle) ? ((Math.round(angle / 90) * 90) % 360 + 360) % 360 : 0;
}

function gravityVector(beta, gamma) {
  if (!Number.isFinite(beta) || !Number.isFinite(gamma)) return null;
  const b = beta * Math.PI / 180, g = gamma * Math.PI / 180;
  const cb = Math.cos(b), sb = Math.sin(b), cg = Math.cos(g), sg = Math.sin(g);
  const px = sg * cb, py = sb, pz = cg * cb; // portrait screen gravity: +x right, +y down, +z into screen
  const angle = screenAngle();
  if (angle === 90) return { x: py, y: -px, z: pz };
  if (angle === 180) return { x: -px, y: -py, z: pz };
  if (angle === 270) return { x: -py, y: px, z: pz };
  return { x: px, y: py, z: pz };
}

function gyroTilt(current, zero) {
  let x = current.x, y = current.y;
  if (zero) {
    const denom = 1 + zero.z;
    if (denom > 1e-4) {
      const k = 1 / denom;
      x = (1 - k * zero.x * zero.x) * current.x - k * zero.x * zero.y * current.y - zero.x * current.z;
      y = -k * zero.x * zero.y * current.x + (1 - k * zero.y * zero.y) * current.y - zero.y * current.z;
    } else { x = -current.x; y = current.y; }
  }
  const rx = x / GYRO_MAX_SIN, ry = y / GYRO_MAX_SIN, mag = Math.hypot(rx, ry);
  if (!Number.isFinite(mag) || mag <= GYRO_DEAD) return { x: 0, y: 0 };
  const scaled = Math.min(1, (mag - GYRO_DEAD) / (1 - GYRO_DEAD));
  return { x: rx / mag * scaled, y: ry / mag * scaled };
}

// Modes: ready (board level and still, START shown, no physics) -> playing -> won; watching plays a stored replay, then ended.
// ponytail: maze time is simulated play time (ticks * DT): excludes a hidden tab, restarts on R / reset().
// Every playing tick feeds step() the quantised board-space tilt and records that same value: the live run IS its replay.
export function createMazeView({ onWin, onWatchEnd, onGyroChange, gyro, makeRenderer = loadMazeRenderer, test = false }) {
  const $ = id => document.getElementById(`maze-${id}`);
  const canvas = $('canvas'), status = $('status'), retry = $('retry'), start = $('start'), stop = $('stop'), rezero = $('rezero'), goal = $('goal-label'), startNote = $('start-note');
  const timeEl = $('time'), who = $('who'), pad = $('pad'), dot = $('pad-dot');
  const listeners = [], held = new Set();
  const recorder = new Recorder();
  const gyroAvailable = typeof window.DeviceOrientationEvent !== 'undefined';
  const gyroSupported = gyroAvailable && matchMedia('(pointer: coarse)').matches;
  let geometry, state, renderer, frame = 0, last = 0, elapsed = 0, ticks = 0, failed = false, disposed = false, request = 0, tilt = { x: 0, y: 0 };
  let mode = 'ready', replay = null, fed = null, timeScale = 1, padText = '', timeText = '', firstInput = -1;
  let pointer = null, touchId = null;
  let gyroEnabled = gyroAvailable ? (typeof gyro === 'boolean' ? gyro : gyroSupported) : false;
  let gyroPermission = !gyroAvailable ? 'denied' : typeof window.DeviceOrientationEvent.requestPermission === 'function' ? 'unknown' : 'granted';
  let gyroListening = false, gyroActive = false, gyroPending = false, gyroZero = null, gyroRaw = null;
  function listen(node, type, fn, options) { node.addEventListener(type, fn, options); listeners.push(() => node.removeEventListener(type, fn, options)); }
  function select({ x, y }) {
    const length = Math.hypot(x, y), divisor = Math.max(1, length);
    tilt = Number.isFinite(length) ? { x: x / divisor, y: y / divisor } : { x: 0, y: 0 };
  }
  function showInput(x, y) { // replay tilt pad: the dot sits where the ball is being pushed
    const text = `${(50 + x * 44).toFixed(1)}%,${(50 + y * 44).toFixed(1)}%`;
    if (text === padText) return; padText = text;
    dot.style.left = `${(50 + x * 44).toFixed(1)}%`; dot.style.top = `${(50 + y * 44).toFixed(1)}%`;
  }
  function showTime() { const text = formatMs(ticksToMs(ticks)); if (text !== timeText) { timeText = text; timeEl.textContent = text; } }
  const fade = on => goal.setAttribute('data-fade', String(on));
  function forgetPointer() { const id = touchId; pointer = null; touchId = null; if (id !== null && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id); }
  function onOrientation(event) {
    if (!gyroEnabled || failed || mode !== 'playing') return;
    const g = gravityVector(event.beta, event.gamma);
    if (!g) return;
    gyroRaw = g;
    if (!gyroZero) gyroZero = g;
    if (!gyroActive) { gyroActive = true; forgetPointer(); }
  }
  function attachGyro() {
    if (gyroListening || disposed || !gyroAvailable) return;
    gyroListening = true;
    window.addEventListener('deviceorientation', onOrientation);
  }
  function detachGyro() {
    if (!gyroListening) return;
    gyroListening = false;
    window.removeEventListener('deviceorientation', onOrientation);
  }
  function requestGyroPermission() {
    if (!gyroAvailable) { gyroPermission = 'denied'; return Promise.resolve('denied'); }
    const req = window.DeviceOrientationEvent.requestPermission;
    if (typeof req !== 'function' || gyroPermission === 'granted') { gyroPermission = 'granted'; return Promise.resolve('granted'); }
    try {
      return Promise.resolve(req.call(window.DeviceOrientationEvent)).then(
        res => (gyroPermission = res === 'granted' ? 'granted' : 'denied'),
        () => (gyroPermission = 'denied')
      );
    } catch { gyroPermission = 'denied'; return Promise.resolve('denied'); }
  }
  function clearGyro() { gyroZero = null; gyroRaw = null; gyroActive = false; }
  function syncRezero() { if (rezero) rezero.hidden = !(mode === 'playing' && gyroEnabled && !failed); }
  // Pre-start gyro hint: only when gyro steering applies (mobile + device motion); CSS keeps it off desktop viewports.
  function syncStartNote() { if (startNote) startNote.hidden = !(mode === 'ready' && !failed && gyroSupported && gyroEnabled); }
  function recalibrate() {
    if (!gyroEnabled || failed || mode !== 'playing') return;
    gyroZero = gyroRaw ? { ...gyroRaw } : null;
    if (!held.size) select({ x: 0, y: 0 });
    status.textContent = 'Gyro zeroed';
  }
  function clearInput() { forgetPointer(); held.clear(); clearGyro(); select({ x: 0, y: 0 }); }
  function stopLoop() { cancelAnimationFrame(frame); frame = 0; last = 0; elapsed = 0; detachGyro(); clearInput(); }
  function draw() { renderer.render(state); }
  function fail(error) { failed = true; stopLoop(); start.hidden = true; stop.hidden = true; syncRezero(); syncStartNote(); status.textContent = `Failed: ${error.message || error}`; retry.hidden = false; }
  function nextFed() {
    while (fed && fed.left === 0) { if (fed.i >= fed.holds.length) { fed = null; return null; } fed.left = fed.holds[fed.i][0]; fed.q = [fed.holds[fed.i][1], fed.holds[fed.i][2]]; fed.i++; }
    if (!fed) return null; fed.left--; return fed.q;
  }
  function finish(text) { stopLoop(); mode = 'ended'; stop.hidden = true; syncRezero(); status.textContent = text; draw(); } // frozen on the last frame
  function tick(time) {
    frame = 0; if (disposed || failed || document.hidden || !state || (mode !== 'playing' && mode !== 'watching')) return;
    try {
      if (mode === 'playing' && !fed && !held.size) {
        if (gyroEnabled && gyroActive && gyroRaw) select(gyroTilt(gyroRaw, gyroZero));
        else if (pointer) select(renderer.project(pointer.x, pointer.y));
      }
      if (last) elapsed += Math.min((time - last) / 1000, DT * 16) * timeScale;
      last = time;
      const budget = 16 * timeScale; let count = 0;
      while (elapsed >= DT && count++ < budget) {
        let q;
        if (mode === 'watching') q = [replay.qx[ticks], replay.qy[ticks]];
        else {
          const hold = nextFed(); if (hold) tilt = { x: hold[0] / Q, y: hold[1] / Q }; // ?test: same path as a real input
          q = quantize(tilt.x, tilt.y); recorder.push(q[0], q[1]);
        }
        if (firstInput < 0 && (q[0] || q[1])) firstInput = ticks;
        step(geometry, state, { x: q[0] / Q, y: q[1] / Q }); elapsed -= DT; ticks++; if (mode === 'watching') showInput(q[0] / Q, q[1] / Q);
        if (firstInput >= 0 && ticks - firstInput === GOAL_FADE_TICKS) fade(true);
        if (state.error) throw new Error(String(state.error));
        if (mode === 'watching') {
          if (state.won || ticks >= replay.ticks) { showTime(); finish(state.won ? `Goal ${formatMs(ticksToMs(ticks))}` : 'Replay ended'); onWatchEnd?.({ won: state.won }); return; }
        } else if (state.won) {
          showTime(); mode = 'won'; stopLoop(); syncRezero(); status.textContent = `Goal ${formatMs(ticksToMs(ticks))}`; draw();
          onWin({ ms: ticksToMs(ticks), ticks, replay: recorder.snapshot() }); return;
        }
      }
      showTime(); draw(); frame = requestAnimationFrame(tick);
    } catch (error) { fail(error); }
  }
  function resume() {
    if (!disposed && !failed && !document.hidden && state && (mode === 'playing' || mode === 'watching') && !frame) {
      if (mode === 'playing' && gyroEnabled && gyroPermission === 'granted') { gyroZero = null; attachGyro(); }
      last = 0; elapsed = 0; frame = requestAnimationFrame(tick);
    }
  }
  function toReady() { // pre-start: level, still, START and the GOAL callout shown; no tick, no timer
    stopLoop(); mode = 'ready'; replay = null; fed = null; state = createState(geometry); ticks = 0; recorder.reset(); renderer.reset(); firstInput = -1;
    retry.hidden = true; start.hidden = false; start.disabled = false; start.textContent = 'START'; stop.hidden = true; syncRezero(); syncStartNote(); timeEl.hidden = true; who.hidden = true; pad.hidden = true;
    padText = ''; timeText = ''; fade(false); status.textContent = 'Ready';
    draw();
  }
  async function load() {
    const current = ++request; stopLoop(); failed = true; mode = 'ready'; retry.hidden = true; start.hidden = false; start.disabled = true; start.textContent = 'Loading…'; syncRezero(); status.textContent = 'Loading';
    renderer?.dispose(); renderer = null;
    try {
      const parsed = parseMaze(MAZE_SVG); if (disposed || current !== request) return;
      const created = await makeRenderer({ canvas, geometry: parsed, goalLabel: goal,
        onContextLost() { if (!disposed && current === request) fail(new Error('Graphics context lost')); },
        onContextRestored() { if (!disposed && current === request) { retry.hidden = false; } }
      });
      if (disposed || current !== request) { created.dispose(); return; }
      renderer = created; geometry = parsed; failed = false; toReady();
    } catch (error) { if (!disposed && current === request) { renderer?.dispose(); renderer = null; fail(error); } }
  }
  function startPlaying() {
    if (disposed || mode !== 'ready' || failed || !renderer || !state) return;
    mode = 'playing'; ticks = 0; recorder.reset(); start.hidden = true; start.disabled = false; timeEl.hidden = false; showTime();
    clearGyro(); if (gyroEnabled && gyroPermission === 'granted') attachGyro();
    syncRezero(); syncStartNote(); status.textContent = 'Started'; canvas.focus(); resume();
  }
  function begin() {
    if (mode !== 'ready' || failed || !renderer || !state || gyroPending) return;
    if (gyroEnabled && gyroAvailable && typeof window.DeviceOrientationEvent.requestPermission === 'function' && gyroPermission === 'unknown') {
      gyroPending = true; start.disabled = true;
      const current = request;
      requestGyroPermission().then(result => {
        gyroPending = false;
        if (disposed || current !== request || mode !== 'ready' || failed) return;
        if (result !== 'granted') { gyroEnabled = false; onGyroChange?.(false); }
        startPlaying();
      });
      return;
    }
    startPlaying();
  }
  function setGyro(enabled) {
    if (!enabled || !gyroAvailable) {
      gyroEnabled = false; detachGyro(); clearGyro();
      if (!held.size && !pointer) select({ x: 0, y: 0 });
      syncRezero(); syncStartNote(); onGyroChange?.(false); return Promise.resolve(false);
    }
    if (typeof window.DeviceOrientationEvent.requestPermission === 'function' && gyroPermission !== 'granted') {
      return requestGyroPermission().then(result => {
        const ok = !disposed && result === 'granted';
        gyroEnabled = ok;
        if (ok && mode === 'playing') { forgetPointer(); clearGyro(); attachGyro(); }
        syncRezero(); syncStartNote(); onGyroChange?.(ok); return ok;
      });
    }
    gyroEnabled = true;
    if (mode === 'playing') { forgetPointer(); clearGyro(); attachGyro(); }
    syncRezero(); syncStartNote(); onGyroChange?.(true); return Promise.resolve(true);
  }
  function watch(run, name = '') {
    if (failed || !renderer || !run || !(run.ticks > 0)) return false;
    toReady(); mode = 'watching'; replay = run; start.hidden = true; syncStartNote(); stop.hidden = false; timeEl.hidden = false; pad.hidden = false; who.textContent = name; who.hidden = !name; showTime(); showInput(0, 0);
    status.textContent = name ? `Replay: ${name}` : 'Replay'; resume(); return true;
  }
  function leaveReplay() { if (mode === 'watching') { finish('Replay closed'); onWatchEnd?.({ won: false, stopped: true }); } }
  function reset() { if (geometry && !failed) try { toReady(); start.focus(); } catch (error) { fail(error); } }
  listen(retry, 'click', load);
  listen(start, 'click', begin);
  listen(stop, 'click', leaveReplay);
  if (rezero) listen(rezero, 'click', recalibrate);
  const arrows = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
  function keys() { // arrow keys tilt while held
    if (failed || mode !== 'playing' || !renderer) return;
    let x = 0, y = 0; for (const key of held) { x += arrows[key][0]; y += arrows[key][1]; }
    if (x || y) { forgetPointer(); select(renderer.direction(x, y)); } else select({ x: 0, y: 0 });
  }
  listen(document, 'keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.target?.matches?.('input,select,textarea')) return;
    if (arrows[event.key]) { if (mode === 'playing') { event.preventDefault(); if (!held.has(event.key)) { held.add(event.key); keys(); } } }
    else if (event.key === 'Escape' && mode === 'watching') { event.preventDefault(); leaveReplay(); } // preventDefault: the reopened dialog must not take this same Escape as its own cancel
    else if ((event.key === 'r' || event.key === 'R') && (mode === 'playing' || mode === 'watching')) { const was = mode; reset(); if (was === 'watching') onWatchEnd?.({ won: false, reset: true }); }
  });
  listen(document, 'keyup', event => { if (held.delete(event.key)) keys(); });
  listen(canvas, 'pointerdown', event => {
    if (event.pointerType !== 'touch' || !event.isPrimary || touchId !== null || failed || mode !== 'playing' || !renderer) return;
    if (gyroEnabled && gyroActive) return;
    if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
    touchId = event.pointerId; pointer = { id: event.pointerId, type: 'touch', x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
  });
  listen(canvas, 'pointermove', event => {
    if (!event.isPrimary || failed || mode !== 'playing' || !renderer || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
    if (event.pointerType === 'touch' && ((gyroEnabled && gyroActive) || touchId !== event.pointerId)) return;
    if (touchId !== null && touchId !== event.pointerId) return;
    pointer = { id: event.pointerId, type: event.pointerType, x: event.clientX, y: event.clientY };
  });
  listen(canvas, 'pointerleave', event => { if (pointer && pointer.id === event.pointerId && pointer.type !== 'touch') { forgetPointer(); if (!held.size) select({ x: 0, y: 0 }); } });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) listen(canvas, type, event => {
    if (touchId === event.pointerId) touchId = null;
    if (pointer && pointer.id === event.pointerId && (pointer.type === 'touch' || type !== 'pointerup')) { forgetPointer(); if (!held.size) select({ x: 0, y: 0 }); }
  });
  const onScreenOrientation = () => { if (gyroEnabled && mode === 'playing') gyroZero = null; };
  listen(window, 'orientationchange', onScreenOrientation);
  if (window.screen?.orientation?.addEventListener) listen(window.screen.orientation, 'change', onScreenOrientation);
  listen(window, 'blur', clearInput);
  listen(document, 'visibilitychange', () => { if (document.hidden) stopLoop(); else resume(); }); // a hidden tab pauses
  listen(window, 'pagehide', stopLoop); listen(window, 'pageshow', resume);
  function redraw() { if (state && renderer && !failed) try { draw(); } catch (error) { fail(error); } }
  listen(window, 'resize', redraw);
  listen(matchMedia('(forced-colors: active)'), 'change', redraw);
  load();
  const api = { redraw, reset, watch, setGyro, recalibrate,
    dispose() { if (disposed) return; disposed = true; request++; stopLoop(); renderer?.dispose(); renderer = null; for (const remove of listeners) remove(); } };
  Object.defineProperties(api, { mode: { get() { return mode; }, enumerable: true }, ticks: { get() { return ticks; }, enumerable: true },
    gyro: { get() { return gyroEnabled; }, enumerable: true }, gyroSupported: { get() { return gyroSupported; }, enumerable: true } });
  // ?test hooks (never on by default): feed [ticks, qx, qy] holds through the real quantise -> record -> step path; speed up the clock.
  if (test) Object.defineProperties(api, { // not Object.assign: it would evaluate the getters once
    feed: { value(holds) { fed = { holds, i: 0, left: 0, q: [0, 0] }; } },
    timeScale: { set(value) { timeScale = value; }, get() { return timeScale; } },
    state: { get() { return state; } }, replay: { get() { return recorder.snapshot(); } } });
  return api;
}
