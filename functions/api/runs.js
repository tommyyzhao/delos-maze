import { PHYSICS_VERSION, decodeReplay, fromBase64, mazeGeometry, verifyReplay, ticksToMs } from '../../replay.mjs';

// ponytail: verification proves a run is physically valid under the shared deterministic physics, not that a
// human played it in real time. A slow-motion or tool-assisted input stream is indistinguishable from play.
// Add input-timing telemetry or signed session tokens only if that ever matters.
const NAME = /^[A-Za-z0-9 _-]{1,16}$/, KEY = /^[0-9a-f-]{36}$/, MAX_BODY = 600_000;
const json = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const fail = (error, status = 400) => json({ ok: false, error }, status);
// ponytail: scans every current-physics row per request; add a best-per-name table when the table gets large.
const top = async db => (await db.prepare('SELECT name, MIN(ticks) AS ticks, created_at AS createdAt FROM runs WHERE physics = ? GROUP BY name_key ORDER BY ticks ASC, id ASC LIMIT 20').bind(String(PHYSICS_VERSION)).all()).results
  .map(({ name, ticks, createdAt }) => ({ name, ms: ticksToMs(ticks), createdAt }));
// D1 returns BLOBs as ArrayBuffer (or a number[] on older runtimes); never let Response stringify an array.
const bytesOf = blob => (blob instanceof ArrayBuffer || ArrayBuffer.isView(blob) ? blob : Uint8Array.from(blob));
const hashIp = async (ip, salt) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip + salt)))].map(b => b.toString(16).padStart(2, '0')).join('');

export async function onRequestGet({ request, env, params }) {
  const parts = [].concat(params?.path ?? []);
  if (!parts.length) return json({ physics: String(PHYSICS_VERSION), top: await top(env.DB) });
  if (parts.length === 2 && parts[1] === 'replay') {
    const key = decodeURIComponent(parts[0]);
    const row = await env.DB.prepare('SELECT replay, physics FROM runs WHERE name_key = ? AND physics = ? ORDER BY ticks ASC, id ASC LIMIT 1').bind(key.toLowerCase(), String(PHYSICS_VERSION)).first();
    if (!row) return fail('no such run', 404);
    return new Response(bytesOf(row.replay), { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'x-physics': row.physics } });
  }
  return fail('not found', 404);
}

export async function onRequestPost({ request, env, params }) {
  if (params?.path?.length) return fail('not found', 404);
  if (!request.headers.get('content-type')?.startsWith('application/json')) return fail('content-type must be application/json', 415); // text/plain needs no CORS preflight
  if (!env.SCORE_SALT) return fail('server not configured', 500);
  const declared = Number(request.headers.get('content-length'));
  if (declared > MAX_BODY) return fail('body too large', 413);
  const text = await request.text();
  if (text.length > MAX_BODY) return fail('body too large', 413);
  let body; try { body = JSON.parse(text); } catch { return fail('invalid JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('invalid body');
  const runKey = body.key === undefined ? crypto.randomUUID() : typeof body.key === 'string' && KEY.test(body.key) ? body.key : null;
  if (!runKey) return fail('invalid key');
  const rawName = body.name ?? '';
  if (typeof rawName !== 'string') return fail('name must be a string');
  // The client sends a random per-device anon-xxxxxx for unnamed runs; this fallback covers a bare API call.
  const name = rawName.trim() || `anon-${runKey.slice(0, 6)}`;
  if (!NAME.test(name)) return fail('name must be 1-16 letters, digits, space, _ or -');
  if (String(body.physics) !== String(PHYSICS_VERSION)) return fail(`physics version mismatch: server is ${PHYSICS_VERSION}; reload the page`, 409);
  let bytes; try { bytes = fromBase64(body.replay); } catch (error) { return fail(error.message); }
  if (!bytes.length) return fail('empty replay');

  // Salted IP hash is stored with the run for abuse triage, but submissions are not rate-limited.
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown', hash = await hashIp(ip, env.SCORE_SALT), now = Date.now();

  let replay; try { replay = await decodeReplay(bytes); } catch (error) { return fail(`invalid replay: ${error.message}`, 422); }
  if (String(replay.physics) !== String(PHYSICS_VERSION)) return fail('replay was recorded under a different physics version', 409);
  const result = verifyReplay(mazeGeometry(), replay);
  if (!result.ok) return fail(`replay rejected: ${result.reason}`, 422);

  const key = name.toLowerCase(), ticks = replay.ticks;
  // Every verified run is stored as its own row; re-posting the same run_key with the same replay renames that row.
  const saved = await env.DB.prepare('INSERT INTO runs (run_key, name, name_key, ticks, physics, replay, ip_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT(run_key) DO UPDATE SET name = excluded.name, name_key = excluded.name_key WHERE runs.replay = excluded.replay')
    .bind(runKey, name, key, ticks, String(PHYSICS_VERSION), bytes.buffer, hash, now).run();
  if (!saved.meta?.changes) return fail('run key already used for a different run', 409);
  const fastest = await env.DB.prepare('SELECT MIN(ticks) AS ticks FROM runs WHERE name_key = ? AND physics = ?').bind(key, String(PHYSICS_VERSION)).first();
  return json({ ok: true, ms: result.ms, ticks, name, best: ticks <= fastest.ticks, top: await top(env.DB) });
}
