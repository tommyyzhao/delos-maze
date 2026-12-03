// functions/api/runs.js against a real SQLite (node:sqlite) wrapped as D1, running the real schema.sql.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { onRequestGet, onRequestPost } from '../functions/api/runs.js';
import { PHYSICS_VERSION, MAX_TICKS, encodeReplay, toBase64, packRaw, gzip } from '../replay.mjs';
import { expand } from './probe.mjs';

let DatabaseSync; try { ({ DatabaseSync } = await import('node:sqlite')); } catch { console.log('SKIP runs: node:sqlite needs Node 22.13+'); process.exit(0); }
function fakeD1() {
  const db = new DatabaseSync(':memory:'); db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const norm = a => a.map(v => (v instanceof ArrayBuffer ? new Uint8Array(v) : v));
  return { raw: db, prepare: sql => ({ bind: (...args) => ({
    first: async () => db.prepare(sql).get(...norm(args)) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...norm(args)) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...norm(args)).changes) } }) }) }) };
}
const holds = JSON.parse(readFileSync(new URL('./maze-replay.json', import.meta.url), 'utf8')), full = expand(holds), WIN = 9704;
const cut = (r, n) => ({ ticks: n, qx: r.qx.slice(0, n), qy: r.qy.slice(0, n) });
const winning = cut(full, WIN);
const b64 = async r => toBase64(await encodeReplay(r));
const goodB64 = await b64(winning);
const fastFull = expand(JSON.parse(readFileSync(new URL('./maze-replay-fast.json', import.meta.url), 'utf8')));
const { createState, step } = await import('../maze.mjs'); const { tiltOf, mazeGeometry } = await import('../replay.mjs');
const g = mazeGeometry(), s = createState(g); let won = 0;
for (let i = 0; i < fastFull.ticks && !s.won; i++) { step(g, s, tiltOf(fastFull, i)); won = i + 1; }
assert(s.won && won < WIN);
const faster = cut(fastFull, won), fasterB64 = await b64(faster);
const env = () => ({ DB: fakeD1(), SCORE_SALT: 'test-salt' });
let ipCounter = 0;
const post = (e, body, { ip = `10.0.0.${++ipCounter}`, raw } = {}) => onRequestPost({ request: new Request('https://maze.test/api/runs', { method: 'POST', headers: { 'CF-Connecting-IP': ip, 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) }), env: e, params: {} });
const submit = (e, over = {}, opts) => post(e, { name: 'Ada', physics: PHYSICS_VERSION, replay: goodB64, ...over }, opts);
const reply = async res => ({ status: res.status, ...(await res.json()) });

// accepted: server-computed ms, stored, listed (no `stored` field)
{
  const e = env(), r = await reply(await submit(e, { client_ms: 1 }));
  assert.equal(r.status, 200); assert.equal(r.ok, true); assert.equal(r.ms, Math.round(WIN * 1000 / 240)); assert.equal(r.ticks, WIN); assert.equal(r.name, 'Ada'); assert.equal(r.best, true); assert(!('stored' in r));
  assert.deepEqual(r.top.map(t => [t.name, t.ms]), [['Ada', 40433]]);
  const list = await (await onRequestGet({ request: new Request('https://maze.test/api/runs'), env: e, params: {} })).json();
  assert.equal(list.top.length, 1); assert.equal(list.top[0].ms, 40433); assert(Number.isInteger(list.top[0].createdAt)); assert.deepEqual(Object.keys(list.top[0]).sort(), ['createdAt', 'ms', 'name']);
  const row = e.DB.raw.prepare('SELECT * FROM runs').get(); assert.equal(row.ticks, WIN); assert.equal(row.name_key, 'ada'); assert.match(row.run_key, /^[0-9a-f-]{36}$/); assert.match(row.ip_hash, /^[0-9a-f]{64}$/); assert(!row.ip_hash.includes('10.0.0'));
  // replay served back byte-for-byte by name (case-insensitive)
  for (const key of ['ADA', 'ada']) {
    const res = await onRequestGet({ request: new Request(`https://maze.test/api/runs/${key}/replay`), env: e, params: { path: [key, 'replay'] } });
    assert.equal(res.status, 200); assert.deepEqual(new Uint8Array(await res.arrayBuffer()), Uint8Array.from(Buffer.from(goodB64, 'base64')));
  }
  assert.equal((await onRequestGet({ request: new Request('https://maze.test/'), env: e, params: { path: ['nobody', 'replay'] } })).status, 404);
  assert.equal((await onRequestGet({ request: new Request('https://maze.test/'), env: e, params: { path: ['x'] } })).status, 404);
}
// 1-tick-truncated, extra trailing ticks, never-wins, tampered input, empty
{
  const e = env();
  for (const [label, replay, match] of [
    ['truncated by one tick', cut(full, WIN - 1), /never reached/],
    ['trailing ticks after the win', cut(full, WIN + 1), /won at tick 9704, before the final tick 9705/],
    ['full stream with trailing ticks', full, new RegExp(`before the final tick ${full.ticks}`)],
    ['first half only', cut(full, 4000), /never reached/]]) {
    const r = await reply(await submit(e, { replay: await b64(replay) })); assert.equal(r.status, 422, label); assert.equal(r.ok, false); assert.match(r.error, match, label);
  }
  const tampered = { ticks: WIN, qx: winning.qx.slice(), qy: winning.qy.slice() }; tampered.qx.fill(0, 3000, 3200); tampered.qy.fill(0, 3000, 3200);
  { const r = await reply(await submit(e, { replay: await b64(tampered) })); assert.equal(r.status, 422, 'tampered input'); assert.match(r.error, /rejected|never/); }
  const tooBig = { ticks: 1, qx: Int16Array.of(4096), qy: Int16Array.of(4096) };
  const outOfRange = await gzip(packRaw(tooBig));
  { const r = await reply(await submit(e, { replay: toBase64(outOfRange) })); assert.equal(r.status, 422); assert.match(r.error, /tilt range/); }
  { const r = await reply(await submit(e, { replay: toBase64(Uint8Array.from([1, 2, 3, 4])) })); assert.equal(r.status, 422); assert.match(r.error, /gzip/); }
  { const r = await reply(await submit(e, { replay: '' })); assert.equal(r.status, 400); }
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) AS c FROM runs').get().c, 0, 'nothing stored for rejected replays');
}
// physics version, names (blank -> anon-xxxxxx), keys, body shape, oversize, config
{
  const e = env();
  let r = await reply(await submit(e, { physics: PHYSICS_VERSION + 1 })); assert.equal(r.status, 409); assert.match(r.error, /physics version/);
  r = await reply(await submit(e, { physics: undefined })); assert.equal(r.status, 409);
  const stale = packRaw(winning); stale[1] = (PHYSICS_VERSION + 1) & 255;
  r = await reply(await submit(e, { replay: toBase64(await gzip(stale)) })); assert.equal(r.status, 409);
  const anons = new Set();
  for (const name of ['', ' ', null, undefined]) { r = await reply(await submit(e, { name })); assert.equal(r.status, 200, `anon name ${name}`); assert.match(r.name, /^anon-[0-9a-f]{6}$/); anons.add(r.name); }
  r = await reply(await post(e, { physics: PHYSICS_VERSION, replay: goodB64 })); assert.equal(r.status, 200); assert.match(r.name, /^anon-[0-9a-f]{6}$/); anons.add(r.name);
  assert(anons.size > 1, 'unnamed runs do not share one name');
  for (const name of [5, 'a'.repeat(17), 'bad<name>', 'émile', 'x;y']) { r = await reply(await submit(e, { name })); assert.equal(r.status, 400, `name ${name}`); assert.match(r.error, /name/); }
  for (const key of ['', null, 123, 'not-a-uuid', 'g'.repeat(36)]) { r = await reply(await submit(e, { key })); assert.equal(r.status, 400, `key ${key}`); assert.match(r.error, /key/); }
  r = await reply(await submit(e, { name: '  Pad Me  ' })); assert.equal(r.status, 200); assert.equal(r.top.find(t => t.name === 'Pad Me').name, 'Pad Me');
  r = await reply(await post(e, null, { raw: '{not json' })); assert.equal(r.status, 400);
  r = await reply(await post(e, null, { raw: '[]' })); assert.equal(r.status, 400);
  for (const type of [null, 'text/plain']) {
    const headers = { 'CF-Connecting-IP': '198.51.100.7' }; if (type) headers['content-type'] = type;
    r = await reply(await onRequestPost({ request: new Request('https://maze.test/api/runs', { method: 'POST', headers, body: JSON.stringify({ name: 'Ct', physics: PHYSICS_VERSION, replay: goodB64 }) }), env: e, params: {} })); assert.equal(r.status, 415);
  }
  r = await reply(await post(e, null, { raw: JSON.stringify({ name: 'Big', physics: PHYSICS_VERSION, replay: 'A'.repeat(700_000) }) })); assert.equal(r.status, 413);
  r = await reply(await onRequestPost({ request: new Request('https://maze.test/api/runs', { method: 'POST', headers: { 'content-length': '9999999', 'content-type': 'application/json' }, body: '{}' }), env: e, params: {} })); assert.equal(r.status, 413);
  const bomb = toBase64(await gzip(new Uint8Array(3 * 1024 * 1024)));
  assert(bomb.length < 10_000); r = await reply(await submit(e, { replay: bomb })); assert.equal(r.status, 422); assert.match(r.error, /too large/);
  r = await reply(await submit({ DB: e.DB }, {})); assert.equal(r.status, 500);
  const long = packRaw({ ticks: MAX_TICKS + 1, qx: new Int16Array(MAX_TICKS + 1), qy: new Int16Array(MAX_TICKS + 1) });
  r = await reply(await submit(e, { replay: toBase64(await gzip(long)) })); assert.equal(r.status, 422); assert.match(r.error, /length/);
}
// no rate limit: rapid repeat submissions from the same IP are all accepted
{
  const e = env(), ip = '203.0.113.9';
  assert.equal((await submit(e, { name: 'One' }, { ip })).status, 200);
  assert.equal((await submit(e, { name: 'Two' }, { ip })).status, 200);
  assert.equal((await submit(e, { name: 'Three' }, { ip })).status, 200);
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) AS c FROM runs').get().c, 3);
  const e2 = env(); assert.equal((await submit(e2, { replay: await b64(cut(full, 100)) }, { ip })).status, 422); assert.equal((await submit(e2, { name: 'After' }, { ip })).status, 200);
  const salted = { DB: e.DB, SCORE_SALT: 'other-salt' }; assert.equal((await submit(salted, { name: 'Four' }, { ip })).status, 200);
}
// every run is a row, board shows fastest per name, replay GET returns fastest, 20-cap, stale physics
{
  const e = env(), fastMs = Math.round(faster.ticks * 1000 / 240);
  const k1 = '11111111-1111-4111-8111-111111111111', k2 = '22222222-2222-4222-8222-222222222222';
  let r = await reply(await submit(e, { key: k1, name: 'Grace', replay: goodB64 })); assert.equal(r.best, true);
  r = await reply(await submit(e, { key: k2, name: 'grace', replay: fasterB64 })); assert.equal(r.status, 200); assert.equal(r.best, true); assert.equal(r.ms, fastMs);
  r = await reply(await submit(e, { name: 'GRACE', replay: goodB64 })); assert.equal(r.status, 200); assert.equal(r.best, false);
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) AS c FROM runs').get().c, 3, 'all 3 runs stored as separate rows');
  assert.deepEqual(r.top.map(t => [t.name, t.ms]), [['grace', fastMs]], 'one board entry showing fastest');
  const res = await onRequestGet({ request: new Request('https://maze.test/'), env: e, params: { path: ['GRACE', 'replay'] } });
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), Uint8Array.from(Buffer.from(fasterB64, 'base64')), 'replay GET returns fastest');
  // ordering and the 20 cap: fastest first
  await submit(e, { name: 'Linus' }); r = await reply(await onRequestGet({ request: new Request('https://maze.test/'), env: e, params: {} })); assert.deepEqual(r.top.map(t => t.name), ['grace', 'Linus']);
  for (let i = 0; i < 25; i++) e.DB.raw.prepare("INSERT INTO runs (run_key, name, name_key, ticks, physics, replay, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, x'00', 'h', 1)").run(`bot-key-${i}`, `bot${i}`, `bot${i}`, 20000 + i, String(PHYSICS_VERSION));
  r = await reply(await onRequestGet({ request: new Request('https://maze.test/'), env: e, params: {} })); assert.equal(r.top.length, 20); assert.equal(r.top[0].name, 'grace');
  // rows of another physics version are not listed
  e.DB.raw.prepare("INSERT INTO runs (run_key, name, name_key, ticks, physics, replay, ip_hash, created_at) VALUES ('old-key', 'Old', 'old', 100, 'old-physics', x'00', 'h', 1)").run();
  r = await reply(await onRequestGet({ request: new Request('https://maze.test/'), env: e, params: {} })); assert(!r.top.some(t => t.name === 'Old'));
}
// rename by re-posting key, conflict on different replay, multiple anon rows
{
  const e = env(), K = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', K2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let r = await reply(await post(e, { key: K, physics: PHYSICS_VERSION, replay: goodB64 }));
  assert.equal(r.status, 200); assert.equal(r.name, 'anon-aaaaaa', 'a bare unnamed call is named after its run key');
  const before = e.DB.raw.prepare('SELECT id, created_at FROM runs WHERE run_key = ?').get(K);
  r = await reply(await submit(e, { key: K, name: 'Ada', replay: goodB64 }));
  assert.equal(r.status, 200); assert.equal(r.name, 'Ada');
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) AS c FROM runs').get().c, 1);
  const after = e.DB.raw.prepare('SELECT id, name, created_at FROM runs WHERE run_key = ?').get(K);
  assert.equal(after.id, before.id); assert.equal(after.created_at, before.created_at); assert.equal(after.name, 'Ada');
  assert.deepEqual(r.top.map(t => t.name), ['Ada']);
  // re-posting K with a different valid replay -> 409, original row untouched
  r = await reply(await submit(e, { key: K, name: 'Mallory', replay: fasterB64 }));
  assert.equal(r.status, 409); assert.match(r.error, /different run/);
  assert.equal(e.DB.raw.prepare('SELECT name, ticks FROM runs WHERE run_key = ?').get(K).name, 'Ada');
  assert.equal(e.DB.raw.prepare('SELECT ticks FROM runs WHERE run_key = ?').get(K).ticks, WIN);
  // two unnamed runs with different keys -> 2 rows, 2 board entries; a device's own anon-xxxxxx name groups its runs
  const e2 = env();
  await post(e2, { key: K, physics: PHYSICS_VERSION, replay: goodB64 });
  r = await reply(await post(e2, { key: K2, physics: PHYSICS_VERSION, replay: fasterB64 }));
  assert.equal(e2.DB.raw.prepare('SELECT COUNT(*) AS c FROM runs').get().c, 2);
  assert.deepEqual(r.top.map(t => t.name), ['anon-bbbbbb', 'anon-aaaaaa']);
  await submit(e2, { name: 'anon-1a2b' }); r = await reply(await submit(e2, { name: 'anon-1a2b', replay: fasterB64 }));
  assert.equal(r.top.filter(t => t.name === 'anon-1a2b').length, 1); assert.equal(e2.DB.raw.prepare('SELECT COUNT(*) AS c FROM runs').get().c, 4);
}
// a numeric name is a name, not a run id: its replay is its own
{
  const e = env();
  await submit(e, { name: 'Bot', replay: fasterB64 }); await submit(e, { name: '1' });
  const res = await onRequestGet({ request: new Request('https://maze.test/'), env: e, params: { path: ['1', 'replay'] } });
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), Uint8Array.from(Buffer.from(goodB64, 'base64')), 'name "1" gets its own replay, not run id 1');
}
console.log('PASS runs API: accept (server ms), truncated/trailing/tampered/oversize/physics/name/key rejection, no rate limit, all runs stored + rename by key, per-name best, listing, replay download');
