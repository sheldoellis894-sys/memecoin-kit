// Vercel Function or own-server function behind the moderator page /admin (section lightsStreet of the layout "lights").
// One password for the moderator: env ADMIN_PASSWORD, at least 16 characters and 8 different ones. Without it the page and this function are off.
// Signing in: POST { action: 'login' } with "Authorization: Bearer <password>" → { token, until }. The page keeps only the
// token (in this browser tab) and sends it as "Authorization: Bearer <token>". A token lives 12 hours. It is signed with a
// key made from the password, so a new ADMIN_PASSWORD ends every token at once; POST { action: 'logout-all' } ends every
// token given so far (a number kept in ${PROJECT}/admin.json). No cookies, so another site cannot make the browser act here.
// The password itself still works in the header (for scripts), with the same limits on wrong tries.
//
// Changing the password from the page: POST { action: 'password', current, next } (signed in, the current password typed
// again). The new password is kept only as a scrypt hash in ${PROJECT}/admin.json, from then on it is the only password:
// ADMIN_PASSWORD stops working, and every sign-in given so far ends. Tokens are signed with a key made from the new hash
// too, so whoever knew ADMIN_PASSWORD cannot make a token. Forgot it? Set a new ADMIN_PASSWORD on the server: the hash
// remembers which ADMIN_PASSWORD it replaced, so a different ADMIN_PASSWORD makes the server forget the changed password.
//
// Demo mode: POST { action: 'settings', demo: true|false } switches it (kept in ${PROJECT}/settings.json, off when the file
// is missing). The page asks GET /api/street?settings; with demo off visitors do not see the "Holder preview" switch.
//
// GET              → { street, houses, bans, log, stats } — every house on the street with its number, name, signs and nights,
//                    also the houses the word filter hides; the bans; the last moderation actions; the visit and click
//                    numbers by day (api/stats.js). A project without a street gets only the numbers (street: false)
// POST { action: 'remove', sn }  → takes house #sn off the street (the visitor may put a house there again)
// POST { action: 'ban', sn }     → takes it off and bans its browser: that visitor cannot put a house on the street again
// POST { action: 'remove', from, to } → takes every house numbered from..to off the street (after a flood of new houses:
//                                  they come one after another, so their numbers make one run). Not a ban: a flood comes
//                                  from fresh browsers anyway, and a ban list that long would only make the street file big
// POST { action: 'unban', sn }   → lifts the ban that was given with house #sn and puts that house back on the street with
//                                  its number (unless its owner has another house there now, or another visitor's lit house
//                                  has the same picture). An undo for a ban given by mistake
//
// Wrong passwords: after 5 from one address the address waits a minute, and every next wrong one doubles the wait (up to an
// hour). Counted per address only (api/_agent/limits.js): wrong tries from other addresses never lock the moderator out,
// and a valid token is never held back. Every action goes into the log with the time and the moderator's address.
import { createHash, createHmac, timingSafeEqual, scrypt as scryptCb, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { storeFor, storeKind, update } from './_agent/store.js';
import { STREETS, ipKey, readStreet, changeStreet, isDark, blockList, rude, json } from './street.js';
import { count, peek, put, drop, once } from './_agent/limits.js';
import { netKey } from './_agent/ip.js';
import { decodeHouse } from '../src/lib/lights-kit.js';
import { readStats, EVENTS } from './stats.js';
import { readSettings, settingsPath } from './_agent/settings.js';

const TRIES = 5;                         // wrong passwords from one address before it waits
const WAIT = 60;                         // the first wait, seconds; doubles with every next wrong password
const WAIT_MAX = 3600;
const FAILS_KEPT = 86400;                // wrong passwords are remembered for a day (and forgotten after a right one)
const TOKEN_HOURS = 12;
const MAX_BODY = 4000;
export { resetMemory as resetAdminLimits } from './_agent/limits.js';

const sha = (t) => createHash('sha256').update(String(t)).digest();
// "Bearer " with nothing after it reaches the server as "Bearer" (headers are trimmed): that is no password, not a wrong one
const bearer = (request) => (request.headers.get('authorization') || '').replace(/^Bearer(?:\s+|$)/i, '').trim();
const scrypt = promisify(scryptCb);
const SCRYPT = { N: 16384, r: 8, p: 1 };
const hashOf = async (pass, salt) => (await scrypt(String(pass), Buffer.from(salt, 'hex'), 32, SCRYPT)).toString('hex');
/** Which ADMIN_PASSWORD a changed password replaced (a hash of it, never the password). */
const envMark = (env) => createHash('sha256').update(`admin-env|${env.PROJECT}|${env.ADMIN_PASSWORD || ''}`).digest('hex');

// ---- the admin file: { generation, pass?: { salt, hash, env }, updated }
const genPath = (env) => `${env.PROJECT}/admin.json`;
async function adminState(env, store) {
  try {
    const t = await store.read(env, genPath(env));
    const j = t ? JSON.parse(t) : {};
    const g = Number.isInteger(j.generation) && j.generation >= 0 ? j.generation : 0;
    // a changed password counts only while ADMIN_PASSWORD is the one it replaced
    const valid = j.pass && typeof j.pass.hash === 'string' && typeof j.pass.salt === 'string';
    const pass = valid && j.pass.env === envMark(env) ? j.pass : null;
    return { generation: g, pass, stale: Boolean(valid && !pass) };
  } catch (e) { throw Object.assign(e instanceof Error ? e : new Error('storage'), { code: 'storage' }); }
}
/** Is this the password: the changed one when there is one, otherwise ADMIN_PASSWORD. */
async function passOk(env, state, got) {
  if (!got || got.length > 200) return false;
  if (state.pass) { const h = Buffer.from(await hashOf(got, state.pass.salt), 'hex'), want = Buffer.from(state.pass.hash, 'hex'); return h.length === want.length && timingSafeEqual(h, want); }
  return timingSafeEqual(sha(String(env.ADMIN_PASSWORD || '')), sha(got));
}

// ---- tokens: "adm1.<until, base 36>.<generation>.<signature>"; the key comes from ADMIN_PASSWORD and the changed password
const keyOf = (env, state) => createHash('sha256').update(`admin-token|${env.PROJECT}|${env.ADMIN_PASSWORD}|${state.pass ? state.pass.hash : ''}`).digest();
const signOf = (env, state, body) => createHmac('sha256', keyOf(env, state)).update(body).digest('base64url');
const tokenOf = (env, state, until) => { const body = `adm1.${until.toString(36)}.${state.generation}`; return `${body}.${signOf(env, state, body)}`; };
/** The generation of a well-signed, unexpired token, or -1. */
function tokenGen(env, state, t, now) {
  const m = /^(adm1\.([0-9a-z]{1,12})\.(\d{1,9}))\.([A-Za-z0-9_-]{43})$/.exec(t);
  if (!m) return -1;
  const want = Buffer.from(signOf(env, state, m[1])), got = Buffer.from(m[4]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return -1;
  return parseInt(m[2], 36) > now ? Number(m[3]) : -1;
}

// ---- site settings that the moderator switches: { demo } (api/_agent/settings.js)
const setPath = settingsPath;

// ---- wrong passwords: per address only
async function waiting(env, ip, now, deps) {
  const n = await peek(env, `adm-fail:${ip}`, deps);
  if (n < TRIES) return 0;
  const last = await peek(env, `adm-last:${ip}`, deps);
  // the start of the wait this address is in: tries let in after it share one gate (see attempt)
  await put(env, `adm-last-wait:${ip}`, last, FAILS_KEPT, deps);
  const wait = Math.min(WAIT_MAX, WAIT * 2 ** (n - TRIES)) * 1000;
  return Math.max(0, last + wait - now);
}
/**
 * Counts a password try before the password is checked, so tries sent all at once see each other (the count is one
 * atomic step in memory and in Redis): the sixth of a burst waits like the sixth in a row. A right password is
 * forgiven afterwards. Returns how long this address must wait (ms), 0 = go on.
 */
async function attempt(env, ip, now, deps) {
  const wait = await waiting(env, ip, now, deps);
  if (wait > 0) return wait;
  const before = await peek(env, `adm-fail:${ip}`, deps);
  const n = await count(env, `adm-fail:${ip}`, FAILS_KEPT, deps);
  await put(env, `adm-last:${ip}`, now, FAILS_KEPT, deps);
  // under five: every try up to the fifth goes on; after a wait: one try only, taken through one atomic step (Redis SET NX
  // or memory), so tries that arrive close together cannot each pass the same wait
  // the gate is named after the wait it follows (its start time), so every try let in after one wait shares one gate
  const last = await peek(env, `adm-last-wait:${ip}`, deps);
  const ok = before < TRIES ? n <= TRIES : await once(env, `adm-gate:${ip}:${last}`, FAILS_KEPT, deps);
  return ok ? 0 : Math.max(1000, await waiting(env, ip, now, deps));
}
const waitAnswer = (wait, noindex) => json({ error: 'wait', seconds: Math.ceil(wait / 1000) }, 429, { ...noindex, 'retry-after': String(Math.ceil(wait / 1000)) });
const forgiven = async (env, ip, deps) => { await drop(env, `adm-fail:${ip}`, deps); await drop(env, `adm-last:${ip}`, deps); await drop(env, `adm-last-wait:${ip}`, deps); };
/** A password the page opens with: 16 characters or more and not one or two letters repeated. */
const strong = (p) => p.length >= 16 && new Set(p).size >= 8;

/** What the moderator sees of a house: everything but the key. */
function adminOf(h, now, conf, block, bans) {
  const got = decodeHouse(h.code, { holderOk: false });
  return {
    sn: h.sn, name: h.name, code: h.code, family: h.family || 'mumbai', no: h.no, nights: h.nights, gifts: h.gifts, best: h.best, streak: h.streak,
    light: h.light, updated: h.updated, dark: isDark(h, now),
    signs: got ? got.free.filter((f) => f.t).map((f) => f.t) : [],
    hidden: !got ? 'code' : rude(h.name, got, conf, block) ? 'words' : '',
    banned: bans.some((b) => b.key === h.key),
  };
}

export async function handle(request, env = process.env, deps = {}) {
  const conf = STREETS[env.PROJECT];
  const noindex = { 'x-robots-tag': 'noindex, nofollow' };
  if (!env.PROJECT || !strong(String(env.ADMIN_PASSWORD || ''))) return json({ error: 'not_found' }, 404, noindex);
  if (!storeKind(env)) return json({ error: 'off' }, 503, noindex);
  if (!['GET', 'POST'].includes(request.method)) return json({ error: 'method' }, 405, { ...noindex, allow: 'GET, POST' });
  // a request from another site's page is turned away (the browser sends Origin with every POST)
  const origin = request.headers.get('origin');
  if (origin && origin !== 'null') {
    let same = false; try { same = new URL(origin).host === new URL(request.url).host; } catch { /* a broken Origin */ }
    if (!same) return json({ error: 'origin' }, 403, noindex);
  }
  const now = (deps.now || Date.now)();
  const addr = (request.headers.get('x-forwarded-for') || '').split(',')[0];
  const ip = ipKey(addr);
  // wrong passwords are counted per network (an IPv4 address, or an IPv6 /48 that one owner gets whole), so a block of
  // fresh IPv6 addresses does not give fresh tries
  const net = netKey(addr);
  const store = deps.store || (await storeFor(env));
  const given = bearer(request);
  let state;
  try { state = await adminState(env, store); } catch { return json({ error: 'storage' }, 503, noindex); }
  // a password changed under an older ADMIN_PASSWORD: the owner has set a new ADMIN_PASSWORD, so that password is wiped
  // at the first request, before anyone signs in; going back to the older ADMIN_PASSWORD can then never bring it back
  if (state.stale) {
    try { await update(env, store, genPath(env), async (raw) => { let j = {}; try { j = JSON.parse(raw || '{}') || {}; } catch {} if (!j.pass || j.pass.env === envMark(env)) return { text: null, result: null }; delete j.pass; return { text: JSON.stringify({ ...j, updated: new Date(now).toISOString() }), result: null }; }); }
    catch { return json({ error: 'storage' }, 503, noindex); }
  }
  let gen;
  try { gen = given.startsWith('adm1.') ? tokenGen(env, state, given, now) : -1; } catch { gen = -1; }
  if (gen >= 0) {
    if (gen !== state.generation) return json({ error: 'password' }, 401, noindex);   // a token ended by "log out everywhere"
  } else if (/^adm1\./.test(given)) {
    // an old or ended sign-in (a tab left open for a day) is not a wrong password: no wait for it
    return json({ error: 'password' }, 401, noindex);
  } else {
    // no password at all is not a wrong password: it does not count towards the wait, so nobody behind the same address
    // can lock the moderator out by sending empty requests
    if (!given) return json({ error: 'password' }, 401, noindex);
    const wait = await attempt(env, net, now, deps);
    if (wait > 0) return waitAnswer(wait, noindex);
    if (!(await passOk(env, state, given))) {
      console.warn(`[admin] wrong password from ${ip}`);   // the server log; never the password
      return json({ error: 'password' }, 401, noindex);
    }
    await forgiven(env, net, deps);
  }
  const block = blockList(env);

  if (request.method === 'GET') {
    try {
      const s = await readStats(env, store);
      const stats = { events: EVENTS, days: Object.keys(s.days).sort().reverse().slice(0, 120).map((d) => ({ day: d, ...s.days[d] })) };
      const settings = { ...(await readSettings(env, store)), passwordChanged: Boolean(state.pass) };
      if (!conf) return json({ street: false, houses: [], bans: [], log: [], lastSn: 0, stats, settings }, 200, noindex);
      const st = await readStreet(env, store);
      const houses = st.houses.map((h) => adminOf(h, now, conf, block, st.bans)).sort((a, b) => b.sn - a.sn);
      const bans = st.bans.map((b) => ({ sn: b.sn, name: b.name, at: b.at }));
      return json({ street: true, houses, bans, log: st.log.slice(-100).reverse(), lastSn: st.lastSn, stats, settings }, 200, noindex);
    } catch { return json({ error: 'storage' }, 503, noindex); }
  }
  if (Number(request.headers.get('content-length') || 0) > MAX_BODY) return json({ error: 'big' }, 413, noindex);
  let b;
  try { const text = await request.text(); if (text.length > MAX_BODY) return json({ error: 'big' }, 413, noindex); b = JSON.parse(text); }
  catch { return json({ error: 'bad' }, 400, noindex); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return json({ error: 'bad' }, 400, noindex);
  // signing in and out
  if (b.action === 'login') {
    // a new sign-in only for the password: a token cannot make itself a new one, so a lost token ends on its own
    if (gen >= 0) return json({ error: 'password' }, 401, noindex);
    console.info(`[admin] signed in from ${ip}`);
    const until = now + TOKEN_HOURS * 3600000;
    return json({ ok: true, token: tokenOf(env, state, until), until: new Date(until).toISOString() }, 200, noindex);
  }
  // a new password: the current one is typed again (a token left open on someone's phone cannot change it)
  if (b.action === 'password') {
    const current = typeof b.current === 'string' ? b.current : '', next = typeof b.next === 'string' ? b.next : '';
    // a store anyone can read (Vercel Blob with BLOB_ACCESS=public) must not hold the password hash
    if (storeKind(env) === 'blob' && String(env.BLOB_ACCESS || '').trim().toLowerCase() === 'public') return json({ error: 'public_store' }, 409, noindex);
    const wait = await attempt(env, net, now, deps);
    if (wait > 0) return waitAnswer(wait, noindex);
    if (!(await passOk(env, state, current))) { console.warn(`[admin] wrong current password from ${ip}`); return json({ error: 'current' }, 403, noindex); }
    await forgiven(env, net, deps);
    if (next.length > 200 || !strong(next)) return json({ error: 'weak' }, 400, noindex);
    // a browser can send only Latin letters, digits and symbols in the Authorization header: other characters would make
    // a password nobody can sign in with
    if (/[^\x21-\x7e]/.test(next)) return json({ error: 'chars' }, 400, noindex);
    if (next === current) return json({ error: 'same' }, 400, noindex);
    const salt = randomBytes(16).toString('hex'), hash = await hashOf(next, salt);
    let changed;
    try {
      changed = await update(env, store, genPath(env), async (raw) => {
        let j = {}; try { j = JSON.parse(raw || '{}') || {}; } catch { /* a damaged file starts again */ }
        const g = Number.isInteger(j.generation) && j.generation >= 0 ? j.generation : 0;
        // the file changed since this request was let in (another change of the password, log out everywhere): stop
        if (g !== state.generation || (j.pass?.hash || '') !== (state.pass?.hash || '') && j.pass?.env === envMark(env)) return { text: null, result: false };
        return { text: JSON.stringify({ generation: g + 1, pass: { salt, hash, env: envMark(env) }, updated: new Date(now).toISOString() }), result: true };
      });
    } catch { return json({ error: 'storage' }, 503, noindex); }
    if (!changed) return json({ error: 'changed' }, 409, noindex);
    console.info(`[admin] password changed from ${ip}; every sign-in ended`);
    return json({ ok: true }, 200, noindex);
  }
  // site settings: demo mode on or off
  if (b.action === 'settings') {
    if (typeof b.demo !== 'boolean') return json({ error: 'bad' }, 400, noindex);
    try {
      await update(env, store, setPath(env), async (raw) => {
        let j = {}; try { j = JSON.parse(raw || '{}') || {}; } catch { /* a damaged file starts again */ }
        return { text: JSON.stringify({ ...j, demo: b.demo, updated: new Date(now).toISOString() }), result: null };
      });
    } catch { return json({ error: 'storage' }, 503, noindex); }
    console.info(`[admin] demo mode ${b.demo ? 'on' : 'off'} from ${ip}`);
    if (conf) {
      const at = new Date(now).toISOString();
      try { await changeStreet(env, store, at, async (st) => { st.log.push({ at, action: b.demo ? 'demo on' : 'demo off', sn: 0, name: '', ip }); return { st, result: null }; }); } catch { /* the setting is kept even if the log line is not */ }
    }
    return json({ ok: true, settings: await readSettings(env, store) }, 200, noindex);
  }
  if (b.action === 'logout-all') {
    try {
      await update(env, store, genPath(env), async (raw) => {
        // the changed password stays: only the sign-ins end
        let j = {}; try { j = JSON.parse(raw || '{}') || {}; } catch { /* a damaged file starts again */ }
        const g = Number(j.generation) || 0;
        return { text: JSON.stringify({ ...j, generation: g + 1, updated: new Date(now).toISOString() }), result: null };
      });
      console.info(`[admin] every sign-in ended from ${ip}`);
      return json({ ok: true }, 200, noindex);
    } catch { return json({ error: 'storage' }, 503, noindex); }
  }
  if (!conf) return json({ error: 'no_street' }, 404, noindex);
  const action = b.action, sn = b.sn;
  const one = Number.isInteger(sn) && sn >= 1;
  const run = action === 'remove' && b && b.sn === undefined && Number.isInteger(b.from) && Number.isInteger(b.to) && b.from >= 1 && b.to >= b.from && b.to - b.from < 100000;
  if (!['remove', 'ban', 'unban'].includes(action) || !(one || run)) return json({ error: 'bad' }, 400, noindex);
  const at = new Date(now).toISOString();
  const stop = (result) => ({ st: null, result });
  try {
    return await changeStreet(env, store, at, async (st) => {
      if (action === 'unban') {
        const ban = st.bans.find((x) => x.sn === sn);
        if (!ban) return stop(json({ error: 'no_ban' }, 404, noindex));
        st.bans = st.bans.filter((x) => x !== ban);
        // the house comes back as it was when it was banned (bans given before this kept no house)
        const h = ban.house;
        const free = h && typeof h === 'object' && h.key === ban.key && !st.houses.some((x) => x.key === h.key
          || (x.seed === h.seed && (x.family || 'mumbai') === (h.family || 'mumbai') && !isDark(x, now)));
        if (free) st.houses = [h, ...st.houses].sort((a, b2) => (a.updated < b2.updated ? 1 : -1)).slice(0, conf.keep);
        st.log.push({ at, action, sn, name: ban.name, ip });
        return { st, result: json({ ok: true, restored: Boolean(free) && st.houses.includes(h) }, 200, noindex) };
      } else if (run) {
        // a run of numbers: one line in the log for all of them
        const hs = st.houses.filter((x) => x.sn >= b.from && x.sn <= b.to);
        if (!hs.length) return stop(json({ error: 'no_house' }, 404, noindex));
        const gone = new Set(hs);
        st.houses = st.houses.filter((x) => !gone.has(x));
        st.log.push({ at, action, sn: b.from, to: b.to, name: `${hs.length} ${hs.length === 1 ? 'house' : 'houses'}`, ip });
        return { st, result: json({ ok: true, removed: hs.length }, 200, noindex) };
      }
      const h = st.houses.find((x) => x.sn === sn);
      if (!h) return stop(json({ error: 'no_house' }, 404, noindex));
      st.houses = st.houses.filter((x) => x !== h);
      if (action === 'ban' && !st.bans.some((x) => x.key === h.key)) st.bans.push({ key: h.key, sn, name: h.name, at, house: h });
      st.log.push({ at, action, sn, name: h.name, ip });
      return { st, result: json({ ok: true }, 200, noindex) };
    });
  } catch (e) { return json({ error: e?.code === 'busy' ? 'busy' : 'storage' }, 503, noindex); }
}

export default { fetch: (request) => handle(request) };
