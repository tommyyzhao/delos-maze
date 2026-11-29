// Mobile gyroscope controls: default-on for coarse-pointer mobile devices, 3D neutral calibration,
// screen orientation (0/90/180/270), deadzone & saturation, iOS requestPermission (granted/denied),
// touch fallback & suppression while active, toggle via setGyro, replay bit-exactness, and cleanup.
import assert from 'node:assert/strict';
import { createMazeView } from '../maze-view.js';
import { mazeGeometry, tiltOf, Q } from '../replay.mjs';
import { createState, step } from '../maze.mjs';
import { fields, hex } from './probe.mjs';

const g = mazeGeometry();
const flush = () => new Promise(r => setImmediate(r));
const ids = ['canvas', 'goal-label', 'status', 'retry', 'start', 'start-note', 'stop', 'rezero', 'time', 'who', 'pad', 'pad-dot'];

function makeNode() {
  return {
    hidden: false, disabled: false, style: {}, textContent: '', listeners: {}, captured: null,
    addEventListener(t, f) { (this.listeners[t] ||= []).push(f); },
    removeEventListener(t, f) { this.listeners[t] = (this.listeners[t] || []).filter(x => x !== f); },
    setAttribute(k, v) { this[k] = v; },
    focus() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 300 }),
    setPointerCapture(id) { this.captured = id; },
    hasPointerCapture(id) { return this.captured === id; },
    releasePointerCapture(id) { if (this.captured === id) this.captured = null; },
    fire(t, e = {}) { for (const f of [...(this.listeners[t] || [])]) f({ preventDefault() {}, ...e }); },
  };
}

async function setup({ coarse = true, hasGyro = true, requestPermission, angle = 0, gyro, onGyroChange } = {}) {
  const nodes = new Map(ids.map(id => [`maze-${id}`, makeNode()]));
  const screenOrientation = Object.assign(makeNode(), { angle });
  const win = Object.assign(makeNode(), {
    screen: { orientation: screenOrientation },
    orientation: angle,
    DeviceOrientationEvent: hasGyro ? (requestPermission ? { requestPermission } : function DeviceOrientationEvent() {}) : undefined,
  });
  const doc = Object.assign(makeNode(), { getElementById: id => nodes.get(id), hidden: false });
  let frame = null, lastInput = null;
  Object.assign(globalThis, {
    document: doc,
    window: win,
    matchMedia: q => Object.assign(makeNode(), { matches: q === '(pointer: coarse)' ? coarse : false }),
    requestAnimationFrame: fn => (frame = fn, 1),
    cancelAnimationFrame: () => { frame = null; },
  });
  const view = createMazeView({
    test: true, gyro, onGyroChange,
    onWin() {},
    makeRenderer: async () => ({
      render() {}, reset() {}, dispose() {},
      direction: (x, y) => ({ x, y }),
      project: (x, y) => ({ x: (x - 150) / 150, y: (y - 150) / 150 }),
    }),
  });
  await flush();
  let t = 1000;
  const tick = (n = 2, ms = 1000 / 60) => {
    for (let i = 0; i < n && frame; i++) { const f = frame; f(t); t += ms; }
    const r = view.replay;
    lastInput = r.ticks ? { x: r.qx[r.ticks - 1] / Q, y: r.qy[r.ticks - 1] / Q } : { x: 0, y: 0 };
    return lastInput;
  };
  return {
    view, nodes, win, doc, screenOrientation, tick,
    get frame() { return frame; },
    get lastInput() { return lastInput; },
    orient: (beta, gamma) => win.fire('deviceorientation', { beta, gamma }),
    start: () => nodes.get('maze-start').fire('click'),
    setAngle: a => { screenOrientation.angle = a; win.orientation = a; screenOrientation.fire('change'); },
  };
}

// 1. Default-on on mobile (coarse pointer + DeviceOrientationEvent), default-off on desktop
{
  const mobile = await setup({ coarse: true, hasGyro: true });
  assert.equal(mobile.view.gyroSupported, true);
  assert.equal(mobile.view.gyro, true, 'gyro enabled by default on mobile');
  mobile.view.dispose();

  const desktop = await setup({ coarse: false, hasGyro: true });
  assert.equal(desktop.view.gyroSupported, false);
  assert.equal(desktop.view.gyro, false, 'gyro disabled by default on desktop');
  desktop.view.dispose();

  const noSensor = await setup({ coarse: true, hasGyro: false });
  assert.equal(noSensor.view.gyroSupported, false);
  assert.equal(noSensor.view.gyro, false);
  noSensor.view.dispose();
}

// 1b. Pre-start gyro hint: visible to mobile gyro users, hidden on desktop / touch mode / while playing
{
  const h = await setup({ coarse: true, hasGyro: true });
  const note = h.nodes.get('maze-start-note');
  assert.equal(note.hidden, false, 'note shown pre-start on mobile gyro');
  h.start();
  assert.equal(note.hidden, true, 'note hidden once playing');
  h.view.reset();
  assert.equal(note.hidden, false, 'note returns on reset to ready');
  await h.view.setGyro(false);
  assert.equal(note.hidden, true, 'note hidden in touch mode');
  await h.view.setGyro(true);
  assert.equal(note.hidden, false, 'note returns when gyro re-enabled');
  h.view.dispose();

  const desktop = await setup({ coarse: false, hasGyro: true });
  assert.equal(desktop.nodes.get('maze-start-note').hidden, true, 'note hidden pre-start on desktop');
  desktop.start();
  assert.equal(desktop.nodes.get('maze-start-note').hidden, true, 'note stays hidden during play on desktop');
  desktop.view.dispose();

  const denied = await setup({ coarse: true, hasGyro: true, requestPermission: () => Promise.resolve('denied') });
  denied.start(); await flush();
  assert.equal(denied.nodes.get('maze-start-note').hidden, true, 'note hidden after iOS denial falls back to touch');
  denied.view.dispose();
}

// 2. Android-style (no requestPermission): starts synchronously, calibrates at flat AND 40° handheld posture
{
  const h = await setup({ coarse: true, hasGyro: true });
  h.start();
  assert.equal(h.view.mode, 'playing', 'starts synchronously without iOS permission gate');
  // Null sensor reading ignored
  h.orient(null, null);
  assert.deepEqual(h.tick(), { x: 0, y: 0 });
  // First valid reading at comfortable 40° handheld angle calibrates to neutral (0, 0)
  h.orient(40, 0);
  assert.deepEqual(h.tick(), { x: 0, y: 0 }, 'initial posture calibrates to neutral');
  // Tiny 0.5° tremor stays in deadzone
  h.orient(40.5, 0.5);
  assert.deepEqual(h.tick(), { x: 0, y: 0 }, 'small tremor stays inside deadzone');
  // Tilt forward 25° (beta = 15°) => full UP (-y)
  h.orient(15, 0);
  let input = h.tick();
  assert(Math.abs(input.x) < 1e-3 && input.y < -0.99, `tilt forward -> UP, got ${JSON.stringify(input)}`);
  // Tilt back 25° (beta = 65°) => full DOWN (+y)
  h.orient(65, 0);
  input = h.tick();
  assert(Math.abs(input.x) < 1e-3 && input.y > 0.99, `tilt back -> DOWN, got ${JSON.stringify(input)}`);
  // Tilt right edge down (gamma = +20°) => RIGHT (+x)
  h.orient(40, 20);
  input = h.tick();
  assert(input.x > 0.5 && input.x < 0.8, `tilt right -> RIGHT, got ${JSON.stringify(input)}`);
  // Touch drag is ignored while gyro is actively driving tilt
  const touch = { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: 0, clientY: 150 };
  h.nodes.get('maze-canvas').fire('pointerdown', touch);
  assert.equal(h.nodes.get('maze-canvas').captured, null, 'touch ignored while gyro active');
  h.nodes.get('maze-canvas').fire('pointermove', touch);
  input = h.tick();
  assert(input.x > 0.5, 'gyro remains in control despite touch');
  // Recorded gyro replay re-simulates bit-identically
  const r = h.view.replay;
  const s = createState(g);
  for (let i = 0; i < r.ticks; i++) step(g, s, tiltOf(r, i));
  assert.deepEqual(fields(s).map(hex), fields(h.view.state).map(hex), 'gyro play re-simulates bit-identically');
  h.view.dispose();
  for (const handlers of Object.values(h.win.listeners)) assert.equal(handlers.length, 0, 'window listeners cleaned up');
  for (const handlers of Object.values(h.screenOrientation.listeners)) assert.equal(handlers.length, 0, 'screen.orientation listeners cleaned up');
}

// 3. Screen orientations 90°, 180°, 270°
{
  const h = await setup({ coarse: true, hasGyro: true, angle: 90 });
  h.start();
  h.orient(0, 0); h.tick();
  // angle=90 (phone rotated CCW, phone bottom is screen RIGHT): +beta lowers phone bottom => RIGHT (+x)
  h.orient(25, 0);
  let input = h.tick();
  assert(input.x > 0.99 && Math.abs(input.y) < 1e-3, `angle 90 +beta -> RIGHT, got ${JSON.stringify(input)}`);
  // angle=90: -gamma lowers phone left (screen bottom) => DOWN (+y)
  h.orient(0, -25);
  input = h.tick();
  assert(Math.abs(input.x) < 1e-3 && input.y > 0.99, `angle 90 -gamma -> DOWN, got ${JSON.stringify(input)}`);
  // Rotate to 270° (phone rotated CW, phone top is screen RIGHT): recalibrates automatically
  h.setAngle(270);
  h.orient(0, 0); assert.deepEqual(h.tick(), { x: 0, y: 0 });
  h.orient(-25, 0);
  input = h.tick();
  assert(input.x > 0.99 && Math.abs(input.y) < 1e-3, `angle 270 -beta -> RIGHT, got ${JSON.stringify(input)}`);
  // Rotate to 180° (upside-down): +gamma => LEFT (-x), +beta => UP (-y)
  h.setAngle(180);
  h.orient(0, 0); h.tick();
  h.orient(25, 0);
  input = h.tick();
  assert(Math.abs(input.x) < 1e-3 && input.y < -0.99, `angle 180 +beta -> UP, got ${JSON.stringify(input)}`);
  h.view.dispose();
}

// 4. iOS requestPermission: granted waits for prompt before starting timer, then activates gyro
{
  let resolvePerm;
  let calls = 0;
  const changes = [];
  const h = await setup({
    coarse: true, hasGyro: true,
    requestPermission: () => { calls++; return new Promise(r => { resolvePerm = r; }); },
    onGyroChange: v => changes.push(v),
  });
  h.start();
  assert.equal(calls, 1, 'requestPermission called synchronously on START');
  assert.equal(h.view.mode, 'ready', 'timer does not start while iOS permission sheet is open');
  assert.equal(h.nodes.get('maze-start').disabled, true, 'START disabled while permission pending');
  resolvePerm('granted');
  await flush();
  assert.equal(h.view.mode, 'playing', 'starts once granted');
  h.orient(0, 0); h.tick();
  h.orient(0, 25);
  assert(h.tick().x > 0.99, 'gyro works after iOS grant');
  // Switching to touch via setGyro levels the board and allows touch drag
  await h.view.setGyro(false);
  assert.equal(h.view.gyro, false);
  assert.deepEqual(h.tick(), { x: 0, y: 0 }, 'switching to touch levels board');
  const touch = { pointerId: 2, pointerType: 'touch', isPrimary: true, clientX: 225, clientY: 150 };
  h.nodes.get('maze-canvas').fire('pointerdown', touch);
  assert.equal(h.nodes.get('maze-canvas').captured, 2, 'touch drag works after switching to touch');
  assert(h.tick().x > 0.45);
  // Switching back to gyro does not re-prompt since already granted
  assert.equal(await h.view.setGyro(true), true);
  assert.equal(calls, 1, 'does not re-prompt after grant');
  h.view.dispose();
}

// 5. iOS requestPermission denied: gracefully falls back to touch drag and starts the run
{
  const changes = [];
  const h = await setup({
    coarse: true, hasGyro: true,
    requestPermission: () => Promise.resolve('denied'),
    onGyroChange: v => changes.push(v),
  });
  h.start();
  await flush();
  assert.equal(h.view.mode, 'playing', 'still starts playing on denial');
  assert.equal(h.view.gyro, false, 'falls back to touch when denied');
  assert.deepEqual(changes, [false]);
  const touch = { pointerId: 3, pointerType: 'touch', isPrimary: true, clientX: 225, clientY: 150 };
  h.nodes.get('maze-canvas').fire('pointerdown', touch);
  assert.equal(h.nodes.get('maze-canvas').captured, 3);
  assert(h.tick().x > 0.45, 'touch fallback controls board');
  h.view.dispose();
}

// 6. Pause/resume recalibrates neutral posture
{
  const h = await setup({ coarse: true, hasGyro: true });
  h.start();
  h.orient(0, 0); h.tick();
  h.orient(0, 25); assert(h.tick().x > 0.99);
  h.doc.hidden = true; h.doc.fire('visibilitychange');
  assert.equal(h.frame, null);
  h.doc.hidden = false; h.doc.fire('visibilitychange');
  assert(h.frame);
  // User resumed holding phone at 30° pitch: first reading becomes the new neutral
  h.orient(30, 0);
  assert.deepEqual(h.tick(), { x: 0, y: 0 }, 'resuming recalibrates neutral hold');
  h.view.dispose();
}

// 7. On-screen REZERO button: hidden pre-start & on desktop & in touch mode; visible on mobile gyro play; rezeros immediately
{
  const desktop = await setup({ coarse: false, hasGyro: true });
  assert.equal(desktop.nodes.get('maze-rezero').hidden, true, 'hidden pre-start on desktop');
  desktop.start();
  assert.equal(desktop.nodes.get('maze-rezero').hidden, true, 'stays hidden during play on desktop');
  desktop.view.dispose();

  const h = await setup({ coarse: true, hasGyro: true });
  const btn = h.nodes.get('maze-rezero');
  assert.equal(btn.hidden, true, 'hidden before START');
  h.start();
  assert.equal(btn.hidden, false, 'visible on mobile while playing with gyro');
  // Started in an awkward tilted pose (beta=5°), then moved to comfortable 40° handheld angle
  h.orient(5, 0); h.tick();
  h.orient(40, 0);
  assert(h.tick().y > 0.99, 'tilted away from suboptimal initial start');
  // Tap REZERO at the comfortable 40° posture -> immediately becomes new neutral (0, 0)
  btn.fire('click');
  assert.deepEqual(h.tick(), { x: 0, y: 0 }, 'REZERO makes current posture neutral immediately');
  assert.equal(h.nodes.get('maze-status').textContent, 'Gyro zeroed');
  // Subsequent tilt is relative to the new 40° zero
  h.orient(15, 0);
  assert(h.tick().y < -0.99, 'tilting forward from new 40° zero steers UP');
  // Switching to Touch hides REZERO; switching back to Gyro shows it again
  await h.view.setGyro(false);
  assert.equal(btn.hidden, true, 'hidden when switched to Touch');
  await h.view.setGyro(true);
  assert.equal(btn.hidden, false, 'shown again when switched back to Gyro');
  // Resetting hides REZERO
  h.view.reset();
  assert.equal(btn.hidden, true, 'hidden after reset to ready');
  h.view.dispose();
  assert.equal(btn.listeners.click?.length || 0, 0, 'rezero click listener cleaned up on dispose');
}

console.log('PASS gyro: mobile default-on, desktop default-off, 3D neutral calibration, 0/90/180/270 orientations, iOS permission grant/deny, touch fallback, pause recalibration, REZERO button, bit-identical replay, cleanup');
