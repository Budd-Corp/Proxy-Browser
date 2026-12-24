'use strict';
// Routes for sites: addresses under /p/, and pages' requests to their real paths.
const express = require('express');
const { LOCAL_ONLY } = require('./config');
const { BASE_LEN, browseSession, tokenSession, isLoopback, realFromOurs, rememberDoc, setPageCookies } = require('./sessions');
const { P_RE } = require('./urls');
const { tabLookupPage, proxiedHeaders, errorPage } = require('./pages');
const { proxyTo } = require('./proxy');

// ---------------- pages' own requests to their real paths ----------------
// A page runs at <server>/<its real path>, so its requests for "/home" or "/api/x" reach us
// without the /p/ prefix. The browse cookie says whose session it is; the Referer (or the
// page's last reported address) says which site.
function siteRequest(req) {
  if (req.path.startsWith('/p/') || req.path.startsWith('/__pb/')) return null;
  const s = browseSession(req); if (!s) return null;
  let origin = '';
  if (req.headers.referer) { const r = realFromOurs(s, req.headers.referer); if (r) origin = new URL(r).origin; }
  if (!origin) origin = s.docs.get(req.originalUrl) || s.lastOrigin;
  if (!origin) return null;
  try { return { s, target: new URL(origin + req.originalUrl) }; } catch { return null; }
}
// Request bodies are passed on byte for byte. (express.raw would inflate a compressed body but
// leave its Content-Encoding header, so the site would get a body it can't decode: X's login
// check sends its device signals deflate-compressed.)
const BODY_LIMIT = 25 * 1024 * 1024;
function rawBody(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const chunks = []; let n = 0, done = false;
  const finish = (err) => { if (done) return; done = true; if (err) return errorPage(res, 413, 'Too large', 'That upload is too large.'); req.body = Buffer.concat(chunks); next(); };
  req.on('data', (c) => { n += c.length; if (n > BODY_LIMIT) { req.pause(); finish(true); } else chunks.push(c); });
  req.on('end', () => finish());
  req.on('error', () => { done = true; });
}

function realPath(req, res, next) {
  if (req.method === 'GET' && req.headers['sec-fetch-dest'] === 'document' && req.headers['sec-fetch-mode'] === 'navigate'
      && !req.path.startsWith('/p/') && !req.path.startsWith('/__pb/')) {
    const s = browseSession(req);
    if (s) {
      let fromRef = '';
      if (req.headers.referer) { const r = realFromOurs(s, req.headers.referer); if (r) fromRef = new URL(r).origin; }
      return tabLookupPage(req, res, s, fromRef || s.docs.get(req.originalUrl) || s.lastOrigin || '', !!fromRef);
    }
  }
  const hit = siteRequest(req); if (!hit) return next();
  if (LOCAL_ONLY && !isLoopback(req)) return errorPage(res, 403, 'Not allowed', 'This server only accepts this computer.');
  proxiedHeaders(req, res);
  rawBody(req, res, () => proxyTo(req, res, hit.s, hit.target, hit.s.token, true).catch(next));
}

// The main page reports its real address whenever it changes, for requests that arrive
// without a usable Referer.
const smallJson = express.json({ limit: '8kb', type: () => true });
const cookieJson = express.json({ limit: '256kb', type: () => true }); // (several cookies at once)
function reportTop(req, res) {
  const s = tokenSession(req, req.params[0]);
  if (!s) return res.sendStatus(401);
  try { const u = new URL(String(req.body.url)); if (/^https?:$/.test(u.protocol)) { s.topUrl = u.href; s.lastOrigin = u.origin; rememberDoc(s, u); } } catch {}
  res.sendStatus(204);
}

function setCookie(req, res) {
  const s = tokenSession(req, req.params[0]);
  if (!s) return res.sendStatus(401);
  const from = (req.headers.referer && realFromOurs(s, req.headers.referer)) || s.topUrl;
  res.sendStatus(setPageCookies(s, from, Array.isArray(req.body.list) ? req.body.list : [req.body]));
}

// The page's cookies as they are now, for a page that comes back into view (same check as above).
function getCookies(req, res) {
  res.set('Cache-Control', 'no-store');
  const s = tokenSession(req, req.params[0]);
  if (!s) return res.sendStatus(401);
  const page = req.headers.referer && realFromOurs(s, req.headers.referer);
  try { if (!page || new URL(page).origin !== new URL(String(req.query.url)).origin) return res.sendStatus(403); } catch { return res.sendStatus(400); }
  res.json({ t: s.u.changed, c: s.u.jar.getCookieStringSync(String(req.query.url), { http: false }) });
}

function browse(req, res, next) {
  proxiedHeaders(req, res);
  const m = P_RE.exec(req.originalUrl);
  if (!m) return errorPage(res, 400, 'Bad address', 'That address could not be read.');
  let [, tok, scheme, hostPort, rest] = m;
  if (!rest || rest[0] === '?') return res.redirect(307, `/p/${tok}/${scheme}/${hostPort}/${rest || ''}`);
  const s = tokenSession(req, tok);
  if (!s) return errorPage(res, 401, 'Signed out', 'Your session ended, or this address was opened outside Proxy Browser. Sign in again in the app.', true);
  if (LOCAL_ONLY && !isLoopback(req)) return errorPage(res, 403, 'Not allowed', 'This server only accepts this computer.');
  let target;
  try { target = new URL(`${scheme}://${hostPort}${rest}`); } catch { return errorPage(res, 400, 'Bad address', 'That address could not be read.'); }
  // Workers are asked for under a token ending in "w" (inject.js), so a file used as both a worker and
  // an ordinary script is saved by the browser as two: only the worker's copy has the shim.
  if (tok.length === BASE_LEN + 7 && tok.endsWith('w')) tok = tok.slice(0, -1);
  // An address from before an update or a settings change: pages move on to the current token.
  if (tok !== s.token && req.method === 'GET' && req.headers['sec-fetch-dest'] === 'document') return res.redirect(302, `/p/${s.token}/${scheme}/${hostPort}${rest}`);
  // The body is only read once the request is known to be a signed-in person's.
  rawBody(req, res, () => proxyTo(req, res, s, target, tok).catch(next));
}

// (The order matters: the last one takes every address under /p/.)
function mountProxied(app) {
  app.post(/^\/p\/([A-Za-z0-9_-]{30,})\/__top$/, smallJson, reportTop);
  app.post(/^\/p\/([A-Za-z0-9_-]{30,})\/__cookie$/, cookieJson, setCookie);
  app.get(/^\/p\/([A-Za-z0-9_-]{30,})\/__cookie$/, getCookies);
  app.all(/^\/p\//, browse);
}
function mountBrowse(app) { app.use(realPath); }

module.exports = { mountProxied, mountBrowse };
