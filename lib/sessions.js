'use strict';
// Sign-ins, the cookies and address tokens that belong to them, and which site a request came from.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ROOT, ON_RENDER, ALLOW_DIRECT, IDLE_MS, MAX_MS } = require('./config');
const { rand, userState, jarSet } = require('./people');
const { fromProxyPath, fitCookieDomain, siteOf } = require('./urls');

const sessions = new Map(); // bearer token -> session
const byCookie = new Map(); // browse cookie secret -> bearer token
const launches = new Map(); // one-time launch code -> { sid, url, exp }

// The token in a session's addresses is its base (random; each browser keeps its own in a cookie, see
// /__pb/launch) plus a short tag for how things are rewritten. Files are cached by address, so a base
// that stays the same lets the browser reuse what it already has after you sign in again, and a tag
// that changes with an update or a setting that alters scripts keeps old rewrites from being reused.
const BASE_LEN = 43;
// (Every file in lib/ counts, so one that's added later can't be forgotten here.)
const CODE_FILES = ['server.js', 'jsrewrite.js', 'htmlstream.js', 'package-lock.json', ...fs.readdirSync(__dirname).filter((f) => f.endsWith('.js')).sort().map((f) => path.join('lib', f))];
const CODE_TAG = crypto.createHash('sha256').update(CODE_FILES.map((f) => { try { return fs.readFileSync(path.join(ROOT, f)); } catch { return ''; } }).join('')).digest('base64url');
const tags = new Map(); // the settings -> their tag (asked for several times per request)
function rewriteTag(p) {
  const k = `${p.realAddress}|${p.realAddressSites}|${p.blockAds}`;
  let t = tags.get(k);
  if (!t) { if (tags.size > 100) tags.clear(); tags.set(k, t = crypto.createHash('sha256').update(`${CODE_TAG}|${k}`).digest('base64url').slice(0, 6)); }
  return t;
}
function newSession(uid, name) {
  const s = { sid: rand(), created: Date.now(), seen: Date.now(), uid, name: name || '', u: userState(uid),
    base: rand(), bases: new Set(), launched: false, cookieKey: rand(), uiKey: rand(), iconId: rand(9), iconKey: rand(), proxy: { mode: ALLOW_DIRECT ? 'direct' : 'none' }, agents: {}, sockets: new Set(), replies: new Set(),
    docs: new Map(), cookieIds: new Set(), hops: new Map(), lastOrigin: '', topUrl: '', opened: null,
    get token() { return this.base + rewriteTag(this.u.prefs); } };
  s.bases.add(s.base); // (older ones stay valid, for pages that are still open)
  sessions.set(s.sid, s); byCookie.set(s.cookieKey, s.sid);
  return s;
}
function dropSession(s) { if (!s) return; sessions.delete(s.sid); byCookie.delete(s.cookieKey); retireAgents(s); for (const end of [...s.replies]) end(); }
// Connections are kept open after a request so the next one can reuse them. When the connection
// settings change or the session ends, nothing will reuse them: the idle ones are closed now, and
// ones still carrying a request close as soon as it's done (keepAlive off), instead of lingering
// until the site or proxy hangs up. The impit client lets go of its connections when it's dropped.
function retireAgents(s) {
  for (const a of Object.values(s.agents || {})) {
    try { a.keepAlive = false; for (const list of Object.values(a.freeSockets || {})) for (const sock of list) sock.destroy(); } catch {}
  }
  s.agents = {}; s.imps = null;
  for (const end of [...(s.sockets || [])]) end(); // WebSockets: the page opens a new one, over the new connection
}
function alive(s) {
  const now = Date.now();
  if (!s || now - s.seen > IDLE_MS || now - s.created > MAX_MS) { dropSession(s); return null; }
  s.seen = now; return s;
}
setInterval(() => {
  for (const s of sessions.values()) alive(s);
  for (const [c, l] of launches) if (l.exp < Date.now()) launches.delete(c);
}, 60e3).unref();

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}
// The browse cookie tells this server which session a page's requests belong to.
const browseCookieName = (req) => (req.secure ? '__Host-pb_b' : 'pb_b');
function setBrowseCookie(req, res, token, clear) {
  const attrs = [`${browseCookieName(req)}=${clear ? '' : token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (req.secure) attrs.push('Secure');
  attrs.push(clear ? 'Max-Age=0' : `Max-Age=${Math.floor(MAX_MS / 1000)}`);
  res.append('Set-Cookie', attrs.join('; '));
}
function browseSession(req) {
  const c = readCookie(req, browseCookieName(req));
  return c ? alive(sessions.get(byCookie.get(c))) : null;
}
// The token in /p/<token>/ addresses shows up in places sites can see and send elsewhere
// (resource timing, error reports, analytics). On its own it opens nothing: the request must also
// carry the session's browse cookie, a separate secret that is HttpOnly (pages can't read it) and
// never appears in an address.
const ownToken = (s, tok) => s.bases.has(tok.slice(0, BASE_LEN));
function tokenSession(req, tok) {
  const s = sessions.get(byCookie.get(readCookie(req, '__Host-pb_b') || readCookie(req, 'pb_b')));
  return s && ownToken(s, tok) ? alive(s) : null;
}
function clientIp(req) {
  if (ON_RENDER && req.headers['cf-connecting-ip']) return String(req.headers['cf-connecting-ip']).trim();
  return req.ip;
}
function isLoopback(req) {
  const a = req.socket.remoteAddress || '';
  return (a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1') && !req.headers['x-forwarded-for'];
}
// This server's own origin as the browser sees it (Render's edge speaks https for us).
const ourOrigin = (req) => `${ON_RENDER ? 'https' : req.protocol}://${req.headers.host}`;

// Maps a URL on this server (as a page sees it) back to the real site's URL.
function realFromOurs(s, ours) {
  let u; try { u = new URL(ours); } catch { return null; }
  const pq = u.pathname + u.search;
  const p = fromProxyPath(pq);
  if (p) return ownToken(s, p.tok) ? p.url : null;
  const origin = s.docs.get(pq);
  return origin ? origin + pq + u.hash : null;
}
function rememberDoc(s, target) {
  const pq = target.pathname + target.search;
  s.docs.delete(pq); s.docs.set(pq, target.origin);
  if (s.docs.size > 400) s.docs.delete(s.docs.keys().next().value);
}

// Cookies set by a page's scripts. A page script may only set cookies for its own site, the way a browser
// only lets document.cookie write cookies for the page's domain. The page is the one that sent the
// request (its Referer, which the page script always sends), not the address the request names.
// Each has an id: it comes in a request of its own, and also with any request the page makes before that
// one is confirmed. The first to arrive counts, so a late copy can't undo what the site set since.
function setPageCookies(s, from, list) {
  let status = 204; // (one that's refused doesn't hold back the others)
  for (const c of list) {
    const url = String(c && c.url), id = c && typeof c.id === 'string' && c.id.length <= 40 ? c.id : '';
    if (id && s.cookieIds.has(id)) continue;
    try { if (!from || siteOf(new URL(url).hostname) !== siteOf(new URL(from).hostname)) { status = 403; continue; } }
    catch { status = 400; continue; }
    if (id) { s.cookieIds.add(id); if (s.cookieIds.size > 1000) s.cookieIds.delete(s.cookieIds.values().next().value); }
    jarSet(s, fitCookieDomain(String(c.cookie), url), url, { http: false });
  }
  return status;
}

module.exports = { setPageCookies, sessions, launches, BASE_LEN, newSession, dropSession, retireAgents, alive, readCookie, setBrowseCookie, browseSession,
  tokenSession, clientIp, isLoopback, ourOrigin, realFromOurs, rememberDoc };
