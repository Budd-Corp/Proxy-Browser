'use strict';
// Fetches one address for a page: request headers, cookies, rewriting, reply headers.
const { rewriteJsAsync } = require('../jsrewrite');
const { pipeline } = require('stream');
const { APP_ORIGIN } = require('./config');
const { jarSet, cookiesFor } = require('./people');
const { clientIp, ourOrigin, realFromOurs, rememberDoc, setPageCookies } = require('./sessions');
const { impitOn, noteHints, trimHints, fetchVia, readBody, friendlyError, DROP_REQ, chromeIdentity, headerText, decoded } = require('./outbound');
const { rw, pageRewriter, mapRefresh, siteRelation, siteOf, rwM3u8 } = require('./urls');
const { realAddressOn, SCRIPT_PATCHES, patchScript, rewriteHtml, streamHtml, charsetOf, workerShim } = require('./rewrite');
const { isAdHost } = require('./adblock');
const { searchWait, searchDown, fixCaptchaHost, fixEmbedReferer, frameRefused, fixHcaptchaHost } = require('./sitefixes');
const { proxiedHeaders, errorPage } = require('./pages');

const DROP_RES = new Set(['content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'strict-transport-security',
  'set-cookie', 'transfer-encoding', 'connection', 'keep-alive', 'alt-svc', 'referrer-policy', 'cross-origin-opener-policy',
  'cross-origin-embedder-policy', 'cross-origin-resource-policy', 'clear-site-data', 'link', 'report-to', 'nel', 'permissions-policy',
  'access-control-allow-origin', 'access-control-allow-credentials', 'access-control-allow-headers', 'access-control-allow-methods',
  'access-control-expose-headers', 'access-control-max-age', 'origin-agent-cluster', 'x-xss-protection', 'expect-ct', 'server-timing',
  'service-worker-allowed', 'x-pb-cookie',
  // These make the browser itself connect to addresses the site names, which the CSP doesn't stop: from your own IP.
  'reporting-endpoints', 'speculation-rules', 'cross-origin-opener-policy-report-only', 'cross-origin-embedder-policy-report-only',
  'permissions-policy-report-only', 'document-policy-report-only', 'integrity-policy', 'integrity-policy-report-only']);

const PASS_ENC = ['gzip', 'deflate', 'br'].map((e) => [e, new RegExp(`\\b${e}\\b`)]);
let PB_DEBUG = null;
try { if (process.env.PB_DEBUG) PB_DEBUG = new RegExp(process.env.PB_DEBUG); } catch { console.warn('PB_DEBUG isn\'t a valid regular expression; debug logging is off.'); }
const dropped = new Map(); // header name -> DROP_REQ's answer (browsers send the same few with every request)
function dropHeader(k) {
  let v = dropped.get(k); if (v === undefined) { if (dropped.size > 300) dropped.clear(); dropped.set(k, v = DROP_REQ.test(k)); }
  return v;
}
// "Block ads and trackers": what a page loads from a listed host is refused. A page you open yourself
// never is (links in mail and search results often lead through such hosts), nor is what a listed site
// loads from itself once you're on it.
function adBlocked(s, host, pageUrl) {
  if (!s.u.prefs.blockAds || !isAdHost(host)) return false;
  try { const page = new URL(pageUrl).hostname; return !(siteOf(page) === siteOf(host) && isAdHost(page)); } catch { return true; }
}
async function proxyTo(req, res, s, target, tok, realPath) {
  if (target.username || target.password) return errorPage(res, 400, 'Bad address', 'Addresses with logins in them are not supported.');
  // The app itself never loads inside the proxy (it would run on the wrong origin, signed out).
  if (target.origin === APP_ORIGIN) return res.redirect(302, APP_ORIGIN + '/');
  if (target.host === req.headers.host) return errorPage(res, 400, 'Bad address', 'That address is Proxy Browser itself.');
  // A site's service worker would sit in front of every site on this origin, so none may install.
  if (req.headers['service-worker']) return res.status(404).type('text').send('Service workers are disabled in Proxy Browser');
  const headers = {};
  const visitorIp = clientIp(req);
  for (const [k, v] of Object.entries(req.headers)) {
    if (dropHeader(k)) continue;
    if (visitorIp && String(v).includes(visitorIp)) continue; // never pass your IP on, whatever the header
    headers[k] = v;
  }
  const imp = impitOn(s, target, req.method);
  const ident = imp ? chromeIdentity(req) : null;
  const ae = String(req.headers['accept-encoding'] || '');
  // (Render's front end, Cloudflare, puts its own "gzip, br" here, which no browser sends.)
  const own = ae && !/^(gzip, ?br|br, ?gzip)$/.test(ae);
  if (imp) headers['accept-encoding'] = ident || !own ? 'gzip, deflate, br, zstd' : ae; // decoded on the server
  // Only encodings the browser itself accepts (bodies that aren't rewritten are passed on as-is).
  else headers['accept-encoding'] = PASS_ENC.filter(([, re]) => re.test(ae)).map(([e]) => e).join(', ') || 'identity';
  if (req.headers.range) headers['accept-encoding'] = own ? ae : 'identity'; // (part of a file: as it is, or the parts wouldn't fit)
  if (ident) {
    headers['user-agent'] = ident.ua;
    delete headers.te; delete headers.dnt;
    if (target.protocol === 'https:') Object.assign(headers, { 'sec-ch-ua': ident.ch, 'sec-ch-ua-mobile': ident.m ? '?1' : '?0', 'sec-ch-ua-platform': `"${ident.p}"` });
    if ((req.headers['sec-fetch-dest'] || 'document') === 'document' && req.method === 'GET') {
      headers.accept = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7';
    }
  }
  // A page is rewritten with this moment's cookies and settings in it, so the site's "not modified"
  // must not bring back an older copy from the browser's cache (see the reply's Cache-Control below).
  const isDoc = /^(document|iframe|frame)$/.test(req.headers['sec-fetch-dest'] || 'document');
  if (isDoc) { delete headers['if-none-match']; delete headers['if-modified-since']; }
  // Two sites' /app.js are one address here, and a date would let one site vouch for the other's copy.
  else if (realPath) delete headers['if-modified-since'];
  // A script asked for no cookies (fetch credentials: 'omit'): the page script marks it so.
  const noCreds = req.headers['x-pb-nocreds'] === '1';
  // When the browser trims Referer (pages often ask it to), the address the page reported is used.
  let refUrl = req.headers.referer && realFromOurs(s, req.headers.referer);
  if (s.topUrl && (!refUrl || /^https?:\/\/[^/?#]*\/?(#|$)/i.test(req.headers.referer))) refUrl = s.topUrl;
  const asPage = req.headers['sec-fetch-dest'] ? req.headers['sec-fetch-dest'] === 'document' : /text\/html/.test(req.headers.accept || '');
  if (!asPage && adBlocked(s, target.hostname, refUrl || s.topUrl)) {
    // The browser remembers it for a while, so the same page doesn't ask again on every visit. (Turning
    // blocking off changes the addresses, see rewriteTag, so nothing stays refused.)
    return res.status(403).set({ 'Cache-Control': 'private, max-age=86400', Vary: 'Referer, Sec-Fetch-Dest' }).end();
  }
  const from = refUrl ? new URL(refUrl) : null;
  if (from) {
    // What browsers do unless a page says otherwise: another site is told which site it was, not which
    // page (its address may hold a password-reset code), and an http: address nothing if the page is https:.
    from.hash = '';
    if (from.origin === target.origin) headers.referer = from.href;
    else if (from.protocol !== 'https:' || target.protocol === 'https:') headers.referer = from.origin + '/';
    if (req.headers.origin) headers.origin = from.origin;
  } else if (req.headers.origin) headers.origin = target.origin;
  // Everything is same-origin here; tell the site what a normal visit would look like.
  if (req.headers['sec-fetch-site']) {
    const nav = req.headers['sec-fetch-mode'] === 'navigate' && !req.headers.referer;
    headers['sec-fetch-site'] = nav ? 'none' : siteRelation(from, target);
  }
  // Cookies the page's scripts set just before this request, which may still be on their way here.
  if (req.headers['x-pb-cookies']) try { setPageCookies(s, refUrl || s.topUrl, JSON.parse(decodeURIComponent(req.headers['x-pb-cookies']))); } catch {}
  fixCaptchaHost(target, refUrl || s.topUrl);
  fixEmbedReferer(req, target, s.topUrl || refUrl);
  const ck = noCreds ? '' : cookiesFor(s.u, target);
  if (ck) headers.cookie = ck;
  let body = Buffer.isBuffer(req.body) && req.body.length && !['GET', 'HEAD'].includes(req.method) ? req.body : null;
  body = fixHcaptchaHost(req, target, body, s.topUrl);
  if (body) headers['content-length'] = body.length;

  const dbg = PB_DEBUG && PB_DEBUG.test(target.href);
  // Debug output never includes cookies or request bodies (they hold passwords and codes).
  if (dbg) console.log('>>', req.method, target.href, JSON.stringify({ ...headers, cookie: ck ? `[${ck.split('; ').map((c) => c.split('=')[0]).join(' ')}]` : undefined }), body ? `[${body.length} bytes]` : '');
  let up;
  // When the browser leaves, so does the request to the site.
  const left = new AbortController();
  const end = () => res.destroy(); s.replies.add(end); // (signing out ends it too: an event stream or a download could go on for hours)
  res.on('close', () => { s.replies.delete(end); if (!res.writableFinished) { left.abort(); if (up) up.destroy(); } });
  if (imp) trimHints(target, headers);
  const nav = req.headers['sec-fetch-mode'] === 'navigate';
  try { up = await fetchVia(s, target, { method: req.method, headers, body, nav, signal: left.signal, wait: searchWait(s, target) }); }
  catch (e) {
    if (res.destroyed) return;
    const alt = searchDown(s, target, e);
    if (alt) return errorPage(res, 502, alt.title, alt.detail, { href: rw(tok, alt.url, target.href), text: alt.text });
    return errorPage(res, 502, 'Couldn\'t load the page', friendlyError(e));
  }
  if (res.destroyed) return void up.destroy(); // the browser left meanwhile: let go of the site's connection too
  if (dbg) console.log('<<', up.statusCode, JSON.stringify(up.headers));
  noteHints(target, up.headers);

  const touched = [];
  if (!noCreds) for (const c of [].concat(up.headers['set-cookie'] || [])) {
    if (jarSet(s, headerText(c), target.href)) touched.push(String(c).split('=')[0].trim());
  }
  // (The page can't read a redirect's headers: those cookies are told with the reply that it leads to.)
  const before = s.hops.get(target.href); if (before) { s.hops.delete(target.href); touched.push(...before); }
  if (touched.length && up.headers.location && up.statusCode >= 300 && up.statusCode < 400) try {
    const to = new URL(headerText(up.headers.location), target); to.hash = '';
    s.hops.set(to.href, touched); if (s.hops.size > 50) s.hops.delete(s.hops.keys().next().value);
  } catch {}
  const ct = String(up.headers['content-type'] || '');
  const isHtml = /text\/html|application\/xhtml/i.test(ct);
  const dest = req.headers['sec-fetch-dest'];
  if (isHtml && /^i?frame$/.test(dest || '') && frameRefused(up.headers, refUrl, target)) {
    up.resume();
    return errorPage(res, 403, `${target.hostname} refused to connect`, 'This site doesn\'t allow other sites to show it in a frame.');
  }
  if (isHtml && isDoc) rememberDoc(s, target);
  const isCss = /text\/css/i.test(ct);
  const noBody = req.method === 'HEAD' || up.statusCode === 204 || up.statusCode === 304;
  const isWorker = /^(worker|sharedworker)$/.test(dest || '') && /javascript|ecmascript/i.test(ct);
  const isM3u8 = /mpegurl/i.test(ct) || (/\.m3u8?$/i.test(target.pathname) && !isHtml);
  const isJs = !isWorker && /javascript|ecmascript/i.test(ct);
  const isPatchJs = isJs && SCRIPT_PATCHES.some((p) => p.host.test(target.hostname));
  // Page scripts are shown the site's real address (jsrewrite.js), unless that's switched off.
  const isPageJs = isJs && dest === 'script' && realAddressOn(s, refUrl || s.topUrl);
  const rewrite = (isHtml || isCss || isWorker || isM3u8 || isPatchJs || isPageJs) && !noBody;

  for (const [k, v] of Object.entries(up.headers)) {
    if (DROP_RES.has(k)) continue;
    if (rewrite && (k === 'content-length' || k === 'content-encoding')) continue;
    try { // (Node refuses, by throwing, a value it can't send: an address that couldn't be read, say)
      if (k === 'location') res.set('Location', rw(tok, headerText(v), target.href));
      else if (k === 'refresh') res.set('Refresh', mapRefresh(headerText(String(v)), (u) => rw(tok, u, target.href)));
      // The browser answers a login prompt it has seen before by itself, and here every site is one address to it: with the site's
      // name in the prompt, one site's password isn't sent to the next that uses the same words. (Not Digest ones: the name is part of their sum.)
      else if (k === 'www-authenticate') res.setHeader(k, [].concat(v).map((x) => String(x).replace(/\bBasic\s+realm="/gi, (m) => `${m}${target.host}: `)));
      // (A script without a character set is read in the one its <script> names, so none is added to it.)
      else if (k === 'content-type' && !isJs) res.set(k, v);
      else res.setHeader(k, v);
    } catch {}
  }
  proxiedHeaders(req, res); // re-assert ours after copying
  // Pages ask for /favicon.ico, /api/x... at their real paths, and every site shares this server's
  // origin, so the browser's cache would hand one site's file to another. Revalidate every time:
  // the server sends the request to the right site, and a mismatched ETag just gets a fresh copy.
  if (realPath) { res.removeHeader('Last-Modified'); if (!/no-store/i.test(String(up.headers['cache-control'] || ''))) res.set('Cache-Control', 'no-cache'); }
  // Rewritten pages: checked again each time, against an ETag of the rewritten page (made by res.send).
  if (isHtml && isDoc && rewrite) {
    res.removeHeader('ETag'); res.removeHeader('Last-Modified'); res.removeHeader('Expires');
    if (!/no-store/i.test(String(up.headers['cache-control'] || ''))) res.set('Cache-Control', 'private, no-cache');
  }
  // One address, different rewrites: a page in a frame has no toolbar, a page a script fetched (or the
  // browser prefetched) has none of our scripts at all, and only real <script>s get the real address.
  // This keeps the browser from using a saved copy of one as another.
  if (rewrite && (isHtml || (isJs && realAddressOn(s, refUrl || s.topUrl)))) res.vary('Sec-Fetch-Dest');
  // Cookies a script's request just set (X's ct0, Instagram's csrftoken) reach the page's
  // document.cookie straight away, not only after the next page load. Sites send them back as
  // anti-forgery tokens, so a stale copy makes their requests fail.
  if (touched.length && !/^(document|iframe|frame)$/.test(dest || '')) {
    try {
      const page = refUrl || s.topUrl;
      if (page && siteRelation(new URL(page), target) !== 'cross-site') res.set('X-PB-Cookie', encodeURIComponent(JSON.stringify({ t: s.u.changed, n: touched, c: s.u.jar.getCookieStringSync(page, { http: false }) })));
    } catch {}
  }
  res.status(up.statusCode);

  if (!rewrite) { if (noBody) { up.resume(); return res.end(); } return up.send ? up.send(res) : pipeline(up, res, () => {}); } // whichever side ends early, the other is closed too
  const inFrame = /^i?frame$/.test(dest || '');
  try {
    if (isHtml && isDoc && dest && s.u.prefs.streamPages && !s.u.prefs.classicParser && !realAddressOn(s, target.href)) {
      const html = await streamHtml(up, res, ct, s, tok, target.href, ident, inFrame);
      if (html === null) return;
      res.set('Content-Type', 'text/html; charset=utf-8'); return res.send(html);
    }
    if (isWorker) { // (nothing in it changes, so it isn't kept here whole; browsers read a worker's code as UTF-8 whatever it says)
      res.set('Content-Type', 'text/javascript; charset=utf-8'); res.write(workerShim(tok, target.href));
      return pipeline(decoded(up), res, () => {});
    }
    const buf = await readBody(up), text = new TextDecoder(charsetOf(ct, buf)).decode(buf);
    const fragment = isHtml && (dest === 'empty' || (!dest && !/^\s*(?:<!--(?:(?!-->)[\s\S])*-->\s*)*<(!doctype|html|head)/i.test(text)));
    if (isM3u8) return res.send(rwM3u8(tok, text, target.href, ourOrigin(req)));
    if (isPatchJs || isPageJs) {
      // One in its page's old character set doesn't say so: passed on byte for byte, the browser reads it as it would have.
      const old = !/charset/i.test(ct) && charsetOf(ct, buf) === 'windows-1252';
      let js = old ? buf.toString('latin1') : text;
      if (isPageJs) js = await rewriteJsAsync(js, { prelude: true, module: req.headers['sec-fetch-mode'] === 'cors' });
      if (isPatchJs) js = patchScript(target.hostname, js);
      res.setHeader('Content-Type', old ? 'text/javascript' : 'text/javascript; charset=utf-8'); return res.send(Buffer.from(js, old ? 'latin1' : 'utf8'));
    }
    const out = isHtml ? await rewriteHtml(text, target.href, s, tok, fragment, ident, inFrame) : pageRewriter(tok, target.href).css(text);
    res.set('Content-Type', (isHtml ? 'text/html' : 'text/css') + '; charset=utf-8');
    res.send(out);
  } catch (e) { if (!res.headersSent) errorPage(res, 502, 'Couldn\'t read the page', friendlyError(e)); else res.destroy(); } // (a streamed page cut off: the browser shows what it has)
}

module.exports = { proxyTo, adBlocked };
