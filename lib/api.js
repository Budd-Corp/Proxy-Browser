'use strict';
// The settings API: for the app (/__pb/api) and for the toolbar on a page (/__pb/ui).
const crypto = require('crypto');
const express = require('express');
const { CookieJar } = require('tough-cookie');
const auth = require('../auth');
const { PASSWORD_HASH, TOTP_SECRET, ON_RENDER, ALLOW_DIRECT, IDLE_MS, LOCAL_ONLY, APP_ORIGIN } = require('./config');
const { rand, OWNER, ENGINES, jarChanged, USERNAME_HASH, normUser, profiles, profileById, DUMMY_HASH, userMatches } = require('./people');
const { sessions, launches, newSession, dropSession, retireAgents, alive, setBrowseCookie, browseSession, clientIp, isLoopback, ourOrigin } = require('./sessions');
const { Impit, makeAgent, fetchVia, readBody, friendlyError } = require('./outbound');
const { publicAddrs } = require('./addresses');
const { wipeNext } = require('./launch');
const { favicon } = require('./favicons');

// ---------------- API (only for the app's origin, bearer token) ----------------
const api = express.Router();
api.use((req, res, next) => {
  res.set({ 'Access-Control-Allow-Origin': APP_ORIGIN, Vary: 'Origin', 'Access-Control-Allow-Headers': 'authorization, content-type',
    'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Max-Age': '600', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' });
  // Browsers always send Origin on cross-origin calls; pages on this origin can't pretend to be the app.
  if (req.headers.origin !== APP_ORIGIN) return res.status(403).json({ error: 'Not allowed from here' });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  if (LOCAL_ONLY && !isLoopback(req)) return res.status(403).json({ error: 'This server only accepts this computer until a password is set.' });
  next();
});
function bearer(req) {
  const m = /^Bearer\s+([A-Za-z0-9_-]{30,})$/.exec(req.headers.authorization || '');
  return m ? alive(sessions.get(m[1])) : null;
}
function requireAuth(req, res, next) {
  const s = bearer(req);
  if (!s) return res.status(401).json({ error: 'Signed out' });
  req.pb = s; next();
}
// Nothing is read from someone who isn't signed in, except a sign-in, which is small.
const withBody = [requireAuth, express.json({ limit: '192kb' })]; // up to 50 favorites travel in one /prefs call
function publicProxy(p) {
  if (p.mode !== 'proxy') return { mode: p.mode };
  return { mode: 'proxy', type: p.type, host: p.host, port: p.port, user: p.user || '', hasPass: !!p.pass };
}
// Each person's choices (see defaultPrefs), shared by all their sign-ins. The app keeps its own copy
// and sends it again after a restart.
// impersonateSkip: sites reached with Node's own connection even when Browser Impersonation is on.
// X rate-limits Chrome-like connections from shared cloud IPs (scrapers use the same disguise), so
// it starts on that list.
const cleanSites = (a) => [...new Set(a.map((x) => String(x).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '').replace(/^\*?\./, ''))
  .filter((x) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(x)))].slice(0, 50);
function stateFor(s) {
  return { authed: true, token: s.sid, proxy: publicProxy(s.proxy), allowDirect: ALLOW_DIRECT,
    localOnly: LOCAL_ONLY, idleMinutes: IDLE_MS / 60e3, prefs: s.u.prefs, canImpersonate: !!Impit,
    prefsFresh: !s.u.touched, username: s.name, owner: s.uid === OWNER, profile: s.uid === OWNER ? '' : s.uid };
}

api.get('/state', (req, res) => {
  let s = bearer(req);
  if (!s && LOCAL_ONLY) s = newSession(OWNER);
  if (!s) return res.json({ authed: false, needsTotp: !!TOTP_SECRET || profiles.some((p) => p.totp) });
  res.json(stateFor(s));
});

// Sign-in: username, password, and a 2FA code when that person has a 2FA secret (the owner always
// does on Render). Failures count against the IP and the username.
const delay = () => new Promise((r) => setTimeout(r, 250 + Math.random() * 250));
const tooMany = (res, wait) => res.status(429).json({ error: `Too many attempts. Try again in ${Math.ceil(wait / 60)} min.` });
const LOGINS_MAX = 8; // being checked at once: each takes a few password hashes, one after another
let logins = 0;
api.post('/login', (req, res, next) => { // (a locked out address is told so before its request is read)
  const wait = auth.loginBlocked(clientIp(req), true); if (wait) return tooMany(res, wait);
  next();
}, express.json({ limit: '8kb' }), async (req, res) => {
  const ip = clientIp(req);
  const { username, password, code } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || password.length > 1024) return res.status(400).json({ error: 'Enter your username and password.' });
  const name = normUser(username);
  const who = crypto.createHash('sha256').update(name).digest('base64url');
  const nameKey = auth.nameKey(who, ip), known = auth.isKnown(who, ip);
  const wait = auth.loginBlocked(ip, known) || auth.loginBlocked(nameKey, known);
  if (wait) return tooMany(res, wait);
  if (logins >= LOGINS_MAX && !known) return res.status(429).json({ error: 'The server is busy. Try again in a moment.' });
  // Counted as failed before the (slow) check and taken back if it's right, so many tries sent at
  // the same moment can't all get past the limit.
  auth.loginFailed(ip); auth.loginFailed(nameKey);
  logins++; let s; try { s = await checkLogin(name, password, code); } finally { logins--; }
  if (!s) {
    console.warn(`Failed sign-in from ${ip}`);
    return res.status(401).json({ error: 'Wrong username, password or code.' });
  }
  auth.loginSucceeded(ip); auth.loginSucceeded(nameKey); auth.loginSucceeded(`user:${who}`); auth.rememberAddress(who, ip);
  console.log(`Signed in${s.uid === OWNER ? '' : ` (profile ${profileById.get(s.uid).key})`} from ${ip}`);
  res.json(stateFor(s));
});
async function checkLogin(name, password, code) {
  // Check the username against everyone (all at once, so timing doesn't tell which matched), then
  // the password of whoever matched.
  const people = [{ uid: OWNER, userHash: USERNAME_HASH, passHash: PASSWORD_HASH, totp: TOTP_SECRET }, ...profiles];
  const [hits] = await Promise.all([Promise.all(people.map((p) => (name ? userMatches(name, p.userHash) : false))), delay()]);
  const matched = people.filter((_, i) => hits[i]);
  for (const p of matched.length ? matched : [{ passHash: DUMMY_HASH }]) {
    const okPass = await auth.verifyPassword(password, p.passHash);
    if (!okPass || !p.uid) continue;
    return p.totp && !auth.verifyTotp(code, p.totp) ? null : newSession(p.uid, name);
  }
  return null;
}

// The operations below are shared by the app's API (bearer token, APP_ORIGIN) and the on-page
// settings (/__pb/ui, browse cookie + per-session key; see below). Both call the same code.
const doLogout = (req, res) => { dropSession(req.pb); res.json({ ok: true }); };
api.post('/logout', requireAuth, doLogout);

const doProxy = async (req, res) => {
  const b = req.body || {};
  const s = req.pb;
  if (b.mode === 'direct') {
    if (!ALLOW_DIRECT) return res.status(400).json({ error: 'Direct mode is turned off on this server.' });
    s.proxy = { mode: 'direct' };
  } else if (b.mode === 'proxy') {
    const type = String(b.type || '');
    const host = String(b.host || '').trim();
    const port = parseInt(b.port, 10);
    if (!['http', 'https', 'socks5', 'socks4'].includes(type)) return res.status(400).json({ error: 'Pick a proxy type.' });
    if (!/^[A-Za-z0-9.\-]{1,253}$|^\[?[0-9A-Fa-f:]+\]?$/.test(host)) return res.status(400).json({ error: 'That host doesn\'t look right.' });
    if (!(port >= 1 && port <= 65535)) return res.status(400).json({ error: 'Port must be 1–65535.' });
    const user = String(b.user || '').slice(0, 256);
    // On a host, a proxy address on its own network would let whoever is signed in reach what's there. (At home it's fine: Tor, say.)
    if (ON_RENDER) try { await publicAddrs(host.replace(/^\[|\]$/g, '')); } catch (e) { if (e.code === 'EPRIVATE') return res.status(400).json({ error: 'That proxy is on a private network.' }); }
    // Keep the saved password when the form leaves it blank for the same proxy.
    const keep = b.pass === undefined || b.pass === '' ? (s.proxy.mode === 'proxy' && s.proxy.host === host && s.proxy.user === user ? s.proxy.pass : '') : String(b.pass).slice(0, 512);
    s.proxy = { mode: 'proxy', type, host: host.replace(/^\[|\]$/g, ''), port, user, pass: keep };
  } else return res.status(400).json({ error: 'Unknown mode' });
  retireAgents(s);
  res.json({ proxy: publicProxy(s.proxy) });
};
api.post('/proxy', withBody, doProxy);

// The exit IP seen over a brand-new connection. Logins that span several requests (a password,
// then a 2FA code or a captcha) often fail when the IP changes between them.
async function freshExitIp(s) {
  const agent = makeAgent(s, 'https:');
  try {
    const r = await fetchVia(s, new URL('https://api.ipify.org/?format=json'), { method: 'GET', headers: { accept: 'application/json' }, agent });
    return JSON.parse((await readBody(r)).toString('utf8')).ip || null;
  } catch { return null; } finally { try { agent.destroy(); } catch {} }
}
const doTest = async (req, res) => {
  const t0 = Date.now();
  try {
    const r = await fetchVia(req.pb, new URL('https://ipinfo.io/json'), { method: 'GET', headers: { accept: 'application/json', 'user-agent': 'curl/8' } });
    const body = JSON.parse((await readBody(r)).toString('utf8'));
    const ms = Date.now() - t0;
    const more = (await Promise.all([freshExitIp(req.pb), freshExitIp(req.pb), freshExitIp(req.pb)])).filter(Boolean);
    const ips = [...new Set([body.ip, ...more].filter(Boolean))];
    res.json({ ok: true, ms, ip: body.ip, city: body.city, region: body.region, country: body.country, org: body.org, ips });
  } catch (e) {
    try { // fallback service
      const r = await fetchVia(req.pb, new URL('https://api.ipify.org/?format=json'), { method: 'GET', headers: {} });
      const body = JSON.parse((await readBody(r)).toString('utf8'));
      res.json({ ok: true, ms: Date.now() - t0, ip: body.ip });
    } catch (e2) { res.json({ ok: false, error: friendlyError(e2) }); }
  }
};
api.post('/test', requireAuth, doTest);

// Favorites: [{title, url}], at most 50; http(s) addresses up to 2048 characters, titles up to 80,
// control characters removed. Anything else is refused outright (the app and toolbar only send clean ones).
const cleanBookmarks = (a) => {
  if (!Array.isArray(a)) return { error: 'Favorites must be a list.' };
  if (a.length > 50) return { error: 'You can keep up to 50 favorites.' };
  const out = [];
  for (const it of a) {
    if (!it || typeof it !== 'object') return { error: 'A favorite is malformed.' };
    const raw = String(it.url == null ? '' : it.url).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
    if (raw.length > 2048) return { error: 'A favorite\'s address is too long (2048 characters at most).' };
    let u; try { u = new URL(raw); } catch { return { error: 'A favorite\'s address isn\'t valid.' }; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'Favorites must be http or https addresses.' };
    if (u.href.length > 2048) return { error: 'A favorite\'s address is too long (2048 characters at most).' };
    const title = String(it.title == null ? '' : it.title).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (title.length > 80) return { error: 'A favorite\'s title is too long (80 characters at most).' };
    out.push({ title: title || u.hostname.replace(/^www\./, ''), url: u.href });
  }
  return { list: out };
};
const doPrefs = (req, res) => {
  const b = req.body || {};
  const prefs = req.pb.u.prefs;
  let bm;
  if (b.bookmarks !== undefined) { bm = cleanBookmarks(b.bookmarks); if (bm.error) return res.status(400).json({ error: bm.error }); }
  if (typeof b.webrtcMask === 'boolean') prefs.webrtcMask = b.webrtcMask;
  if (typeof b.impersonate === 'boolean') prefs.impersonate = b.impersonate && !!Impit;
  if (Array.isArray(b.impersonateSkip)) prefs.impersonateSkip = cleanSites(b.impersonateSkip);
  for (const k of ['homeButton', 'lockBar', 'ddgLite', 'starButton', 'favicons', 'reduceTransparency', 'classicParser', 'streamPages', 'freshDns', 'blockAds']) if (typeof b[k] === 'boolean') prefs[k] = b[k];
  if (ENGINES.includes(b.searchEngine)) prefs.searchEngine = b.searchEngine;
  if (typeof b.realAddress === 'boolean') prefs.realAddress = b.realAddress;
  if (Array.isArray(b.realAddressSites)) prefs.realAddressSites = cleanSites(b.realAddressSites);
  if (bm) prefs.bookmarks = bm.list;
  if (b.resetBar === true) prefs.barReset = Date.now(); // each browser puts its toolbar back once
  req.pb.u.touched = true;
  res.json({ prefs });
};
api.post('/prefs', withBody, doPrefs);

api.get('/favicon', requireAuth, favicon);

// Clears the server's cookies now, and each browser's site storage (and sealed cookie copy) the next
// time it opens a site. (When it was is in the answer: the server forgets that too when it restarts, and the old
// copy would come back. So the app sends it along with /launch, and on a page a cookie remembers it.)
const doClearCookies = (req, res) => {
  const u = req.pb.u; u.jar = new CookieJar(); jarChanged(u); u.cleared = true; u.wipes = Math.max(Date.now(), u.wipes + 1);
  res.json({ ok: true, cleared: u.wipes });
};
api.post('/clear-cookies', requireAuth, doClearCookies);

// The app asks for a one-time code, then sends the tab to /__pb/launch on this origin,
// which sets the browse cookie (first-party, HttpOnly) and opens the site.
api.post('/launch', withBody, (req, res) => {
  let url = '';
  try { const u = new URL(String((req.body || {}).url || '')); if (/^https?:$/.test(u.protocol)) url = u.href; } catch {}
  const code = rand(24), cleared = Math.min(+(req.body || {}).cleared || 0, Date.now());
  launches.set(code, { sid: req.pb.sid, url, cleared, exp: Date.now() + 60e3 });
  res.json({ go: `${ourOrigin(req)}/__pb/launch?c=${code}` });
});

// Settings shown on top of a page (the toolbar's gear). SECURITY NOTE: pages share this server's
// origin, so a site written specifically to attack this proxy could still call these routes (it
// could read the key from its own document before inject.js removes it). Generic sites can't:
// they don't know the routes, the key is never in window.__PB, and a cross-origin page can't send
// the browse cookie with a matching Origin. This is why the full sign-in (password, 2FA) is never
// reachable here: only what the open session could already do.
const ui = express.Router();
ui.use((req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  if (req.headers.origin && req.headers.origin !== ourOrigin(req)) return res.status(403).json({ error: 'Not allowed from here' });
  const sf = req.headers['sec-fetch-site'];
  if (sf && sf !== 'same-origin') return res.status(403).json({ error: 'Not allowed from here' });
  if (LOCAL_ONLY && !isLoopback(req)) return res.status(403).json({ error: 'This server only accepts this computer until a password is set.' });
  const s = browseSession(req);
  const k = Buffer.from(String(req.headers['x-pb-ui'] || '')); // (compared as bytes: a letter can be two)
  if (!s || k.length !== s.uiKey.length || !crypto.timingSafeEqual(k, Buffer.from(s.uiKey))) return res.status(401).json({ error: 'Signed out' });
  req.pb = s; next();
}, express.json({ limit: '192kb' }));
// Never the app's sign-in token: pages share this origin, so nothing here may unlock the app's API.
ui.get('/state', (req, res) => { const st = stateFor(req.pb); delete st.token; res.json(st); });
ui.post('/prefs', doPrefs);
ui.post('/proxy', doProxy);
ui.post('/test', doTest);
ui.post('/clear-cookies', (req, res) => { wipeNext(req, res, req.pb); doClearCookies(req, res); });
ui.post('/logout', (req, res) => { setBrowseCookie(req, res, '', true); doLogout(req, res); });

module.exports = { api, ui };
