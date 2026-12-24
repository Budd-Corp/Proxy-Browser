'use strict';
// Requests to sites: connections, Chrome's handshake, headers, reading bodies, error messages.
const http = require('http');
const https = require('https');
const tls = require('tls');
const zlib = require('zlib');
const net = require('net');
const { Readable, pipeline } = require('stream');
const { lookupFor, blockedTarget, publicAddrs, dnsChecks } = require('./addresses');

// The proxy agents (~80 ms to load) are only loaded once someone connects through a proxy.
const lazy = (mod, name) => { let v; return () => v || (v = require(mod)[name]); };
const HttpsProxyAgent = lazy('https-proxy-agent', 'HttpsProxyAgent');
const HttpProxyAgent = lazy('http-proxy-agent', 'HttpProxyAgent');
const SocksProxyAgent = lazy('socks-proxy-agent', 'SocksProxyAgent');
// Chrome's own TLS and HTTP/2 handshake (Browser Impersonation). Optional: without it the server
// falls back to Node's connections.
let Impit = null; try { ({ Impit } = require('impit')); } catch {}

// tunnel: an HTTP(S) proxy reaches the target through CONNECT even for http:// (WebSockets need it).
// Sockets (WebSockets) can't go through impit, so their TLS handshake is made as close to Chrome's
// as Node allows: Chrome's cipher order, groups and signature algorithms. Cloudflare's bot check in
// front of Discord's gateways refuses Node's default handshake outright.
const CHROME_TLS = {
  ciphers: ['TLS_AES_128_GCM_SHA256', 'TLS_AES_256_GCM_SHA384', 'TLS_CHACHA20_POLY1305_SHA256',
    'ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES128-GCM-SHA256', 'ECDHE-ECDSA-AES256-GCM-SHA384', 'ECDHE-RSA-AES256-GCM-SHA384',
    'ECDHE-ECDSA-CHACHA20-POLY1305', 'ECDHE-RSA-CHACHA20-POLY1305', 'ECDHE-RSA-AES128-SHA', 'ECDHE-RSA-AES256-SHA',
    'AES128-GCM-SHA256', 'AES256-GCM-SHA384', 'AES128-SHA', 'AES256-SHA'].join(':'),
  sigalgs: ['ecdsa_secp256r1_sha256', 'rsa_pss_rsae_sha256', 'rsa_pkcs1_sha256', 'ecdsa_secp384r1_sha384',
    'rsa_pss_rsae_sha384', 'rsa_pkcs1_sha384', 'rsa_pss_rsae_sha512', 'rsa_pkcs1_sha512'].join(':'),
  minVersion: 'TLSv1.2', honorCipherOrder: false,
};
const CHROME_CURVES = (() => {
  for (const c of ['X25519MLKEM768:X25519:P-256:P-384', 'X25519:P-256:P-384']) {
    try { tls.createSecureContext({ ecdhCurve: c }); return c; } catch {}
  }
  return undefined;
})();
// The proxy agents otherwise work out http/https on every request by taking a stack trace and looking
// for Node's https module in it. Requests through an agent always use https for https: and http
// otherwise (agentFor keys agents by protocol), so it's set here to what that check would find.
const proxyAgent = (a, protocol) => { a.protocol = protocol === 'https:' ? 'https:' : 'http:'; return a; };
function makeAgent(s, protocol, tunnel) {
  const p = s.proxy;
  if (p.mode === 'direct') {
    if (protocol === 'https:' && tunnel) return new https.Agent({ keepAlive: true, lookup: lookupFor(s), maxSockets: 16, ...CHROME_TLS, ecdhCurve: CHROME_CURVES, ALPNProtocols: ['http/1.1'] });
    const Lib = protocol === 'https:' ? https : http;
    return new Lib.Agent({ keepAlive: true, lookup: lookupFor(s), maxSockets: 16 });
  }
  if (p.mode !== 'proxy') throw Object.assign(new Error('No connection mode set'), { code: 'ENOMODE' });
  const authPart = p.user ? `${encodeURIComponent(p.user)}:${encodeURIComponent(p.pass || '')}@` : '';
  const host = net.isIPv6(p.host) ? `[${p.host}]` : p.host;
  if (p.type === 'socks5' || p.type === 'socks4') {
    // socks5h/socks4a: the proxy resolves names, so DNS doesn't leak from the server. Connections are
    // kept for reuse like the other modes', so each request doesn't redo the proxy and TLS handshakes.
    return proxyAgent(new (SocksProxyAgent())(`${p.type === 'socks5' ? 'socks5h' : 'socks4a'}://${authPart}${host}:${p.port}`, { timeout: 20000, keepAlive: true }), protocol);
  }
  const url = `${p.type}://${authPart}${host}:${p.port}`;
  return proxyAgent(protocol === 'https:' || tunnel ? new (HttpsProxyAgent())(url, { keepAlive: true }) : new (HttpProxyAgent())(url, { keepAlive: true }), protocol);
}
function agentFor(s, protocol, tunnel) {
  const key = protocol + (tunnel ? 'tunnel' : '');
  return s.agents[key] || (s.agents[key] = makeAgent(s, protocol, tunnel));
}

// ---- Browser Impersonation ----
// Sites (Meta above all) tell scripts from browsers by the connection itself: Node speaks HTTP/1.1
// with OpenSSL's TLS handshake, Chrome speaks HTTP/2 with BoringSSL's. With Browser Impersonation
// on, requests go out through impit, which copies Chrome's TLS handshake (JA4), HTTP/2 settings and
// header order. Its newest Chrome profile matches current Chrome's handshake exactly.
const IMPIT_BROWSER = 'chrome157';
// Headers impit fills in when a request has none; blank ones are left out, so a request carries
// only what the browser (or the spoofed identity) sent.
const IMPIT_DEFAULTS = ['accept', 'accept-encoding', 'accept-language', 'priority', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform',
  'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-user', 'upgrade-insecure-requests', 'user-agent'];
const IMPIT_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']);

function impitOn(s, url, method) {
  const h = url.hostname.toLowerCase();
  const prefs = s.u.prefs;
  if (prefs.impersonateSkip.some((d) => h === d || h.endsWith('.' + d))) return false;
  return !!Impit && prefs.impersonate && /^https?:$/.test(url.protocol) && IMPIT_METHODS.has(method) && (s.proxy.mode === 'direct' || s.proxy.mode === 'proxy');
}
// Each site has a client, so requests to it share connections like a browser's, and connections to one
// site can be given up without touching the others'. (A client costs next to nothing by itself.) A
// connection can die without either end being told, and impit would go on using it, so every request to
// that site would wait for nothing. So one that's been quiet for a while isn't used again, and one that
// stops answering is replaced (see fetchImpit).
const QUIET_MS = 30000, SILENT_MS = 4000, SITES_MAX = 200;
function siteClient(s, origin, not) {
  const all = s.imps || (s.imps = new Map());
  let site = all.get(origin);
  if (site && (site === not || (site.heard && !site.waiting && Date.now() - site.heard > QUIET_MS))) site = null;
  if (!site) site = { client: newImpit(s), heard: 0, waiting: 0, first: null, capped: false };
  all.delete(origin); all.set(origin, site); // (the one used longest ago is first)
  if (all.size > SITES_MAX) all.delete(all.keys().next().value);
  return site;
}
// Many requests at once on a client that has no connection yet would each make one of their own (40 for a page
// with 40 files), where a browser makes one and shares it. So the first goes alone, and the others wait until
// it has its answer, but not for long: a connection that's ready is shared even if that answer is slow, and
// a site that only speaks HTTP/1.1 shares none. If it fails, the next one goes first.
const FIRST_MS = 300;
async function myTurn(site, signal) {
  const until = Date.now() + FIRST_MS;
  for (let left; !site.heard && !site.capped; ) {
    if (!site.first) {
      let done; site.first = new Promise((r) => { done = r; });
      const cap = setTimeout(() => { site.capped = true; done(); }, FIRST_MS);
      return () => { clearTimeout(cap); site.first = null; done(); };
    }
    if ((left = until - Date.now()) <= 0) return null;
    await new Promise((go, stop) => {
      const end = (then, v) => { clearTimeout(t); signal.removeEventListener('abort', leave); then(v); }, leave = () => end(stop, signal.reason);
      const t = setTimeout(() => end(go), left); signal.addEventListener('abort', leave, { once: true }); site.first.then(() => end(go));
    });
  }
  return null;
}
function newImpit(s) {
  let proxyUrl;
  if (s.proxy.mode === 'proxy') {
    const p = s.proxy, authPart = p.user ? `${encodeURIComponent(p.user)}:${encodeURIComponent(p.pass || '')}@` : '';
    const scheme = p.type === 'socks5' ? 'socks5h' : p.type === 'socks4' ? 'socks4a' : p.type;
    proxyUrl = `${scheme}://${authPart}${net.isIPv6(p.host) ? `[${p.host}]` : p.host}:${p.port}`;
  }
  return new Impit({ browser: IMPIT_BROWSER, followRedirects: false, timeout: null, proxyUrl });
}
// Making the first client takes far longer than the ones after it (see server.js). It connects to nothing.
function warmImpit() { if (Impit) new Impit({ browser: IMPIT_BROWSER }); }

// Chrome's header order over HTTP/2 (the browser's own order can't be used: it reaches the server
// over a different protocol, and through Render's edge). '*' is where other headers go, in the
// order the page sent them; 'hints' is where the extra client hints go.
const ORDER_NAV = ['cache-control', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'hints', 'upgrade-insecure-requests', 'user-agent', '*',
  'accept', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-user', 'sec-fetch-dest', 'referer', 'accept-encoding', 'accept-language', 'cookie', 'priority'];
const ORDER_SUB = ['content-length', 'pragma', 'cache-control', 'sec-ch-ua-platform', 'user-agent', 'sec-ch-ua', 'content-type', 'sec-ch-ua-mobile', 'hints', '*',
  'accept', 'origin', 'sec-fetch-storage-access', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-user', 'sec-fetch-dest', 'referer', 'accept-encoding', 'accept-language', 'cookie', 'priority', 'range', 'if-none-match', 'if-modified-since'];
const isHint = (k) => /^sec-ch-/.test(k) || /^(dpr|viewport-width|width|device-memory|rtt|downlink|ect)$/.test(k);
function orderedHeaders(headers, nav) {
  const tpl = nav ? ORDER_NAV : ORDER_SUB, named = new Set(tpl);
  const out = [];
  const put = (k) => { for (const v of [].concat(headers[k])) out.push([k, String(v)]); };
  for (const slot of tpl) {
    if (slot === '*') { for (const k of Object.keys(headers)) if (!named.has(k) && !isHint(k)) put(k); }
    else if (slot === 'hints') { for (const k of Object.keys(headers).filter((k) => isHint(k) && !named.has(k)).sort()) put(k); }
    else if (headers[slot] != null) put(slot);
  }
  for (const k of IMPIT_DEFAULTS) if (headers[k] == null) out.push([k, '']);
  return out;
}
// Client hints the site asked for (Accept-CH). The proxy's origin collects every site's requests,
// so the browser sends all of them everywhere; pass on only the ones this site asked for, as Chrome would.
const LOW_HINTS = new Set(['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-ch-prefers-color-scheme', 'sec-ch-prefers-reduced-motion']);
const siteHints = new Map();
function noteHints(target, headers) {
  const v = headers['accept-ch']; if (v == null) return;
  const set = new Set(String(v).toLowerCase().split(',').map((x) => x.trim()).filter(Boolean));
  siteHints.delete(target.origin); siteHints.set(target.origin, set);
  if (siteHints.size > 500) siteHints.delete(siteHints.keys().next().value);
}
function trimHints(target, headers) {
  const want = siteHints.get(target.origin) || new Set();
  for (const k of Object.keys(headers)) if (isHint(k) && !LOW_HINTS.has(k) && !want.has(k)) delete headers[k];
}
// Header values from sites arrive one character per byte. Text beyond plain English in them is nearly
// always UTF-8 (a cookie's value, a redirect to /haber/şey): headerText reads it as that. headerBytes is
// the way back, for Node's connections, which refuse (by throwing) anything that isn't one byte per
// character; impit takes text as it is.
function headerText(v) {
  if (!/[\x80-\xff]/.test(v)) return v;
  const t = Buffer.from(v, 'latin1').toString('utf8');
  return t.includes('\ufffd') ? v : t;
}
const headerBytes = (v) => (/[^\t\x20-\x7e]/.test(v) ? Buffer.from(v, 'utf8').toString('latin1').replace(/[^\t\x20-\x7e\x80-\xff]/g, '') : v);
const IMPIT_ERR = [[/timeout/i, 'ETIMEDOUT'], [/ProxyAuth|407/i, 'EPROXYAUTH'], [/dns|resolve|lookup|Name or service/i, 'ENOTFOUND'], [/refused/i, 'ECONNREFUSED']];
// impit unpacks a body into many small pieces, and handing each one over costs more than what's in it.
// Asked for the whole body at once it does nearly all of that work itself, but then nothing limits how
// much a small file unpacks to (2 KB of brotli can hold gigabytes). So that's only for bodies whose size
// is known to be modest: sent as they are, or gzip, which can't grow more than about 1000 times.
// (And only so many of the packed ones at the same moment: together they could still fill the memory.)
const wholeBody = (packed, length) => length > 0 && (packed === '' ? length <= 256 * 1024 : packed === 'gzip' && length <= 64 * 1024 && wholeNow + length <= 192 * 1024);
let wholeNow = 0; // packed bytes of the ones being passed on
// The others are passed on as they come, the pieces that arrive within a few milliseconds together.
// put(bytes, last) takes them; it gives back a promise when no more should come until that's done.
const GATHER = 64 * 1024, GATHER_MS = 5;
async function gather(r, put, stopped) {
  if (!r.body) return void put(null, true);
  const reader = r.body.getReader();
  let list = [], size = 0, timer = null, full = null;
  const flush = (last) => {
    clearTimeout(timer); timer = null;
    if (stopped() || (!size && last !== true)) return;
    const b = list.length === 1 ? list[0] : list.length ? Buffer.concat(list, size) : null; list = []; size = 0;
    full = put(b, last === true) || null;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (stopped()) return;
      if (done) break;
      list.push(value); size += value.length;
      if (size >= GATHER) flush();
      if (full) { await full; full = null; if (stopped()) return; } // (not faster than it's taken)
      if (size && !timer) timer = setTimeout(flush, GATHER_MS);
    }
    flush(true);
  } finally { clearTimeout(timer); }
}
// What a site answered, as a stream. Nothing is read until someone asks for it. up.send(res) passes it to the
// browser as it is, without a stream in between: most files are small, and then that costs more than the file.
function bodyStream(r, packed, length) {
  const whole = wholeBody(packed, length), counted = whole && packed ? length : 0; wholeNow += counted;
  let begun = false, over = false, wake = null;
  const read = (put) => { begun = true; return (whole ? r.bytes().then((b) => { if (!up.destroyed) put(b.length ? b : null, true); }) : gather(r, put, () => up.destroyed)).finally(() => { over = true; }); };
  const up = new Readable({ highWaterMark: GATHER,
    read() {
      if (wake) { const w = wake; wake = null; w(); }
      if (!begun) read((b, last) => { const more = !b || up.push(b); if (last) up.push(null); else if (!more) return new Promise((w) => { wake = w; }); }).catch((e) => up.destroy(e instanceof Error ? e : new Error(String(e))));
    },
    destroy(e, cb) { wholeNow -= counted; if (!over) try { r.abort(); } catch {} if (wake) wake(); cb(e); } }); // (read to the end: nothing left to stop)
  up.send = (res) => read((b, last) => {
    if (last) return void (b ? res.end(b) : res.end());
    if (!res.write(b)) return new Promise((go) => { const f = () => { res.off('drain', f); res.off('close', f); go(); }; res.on('drain', f); res.on('close', f); });
  }).then(() => up.destroy(), () => { up.destroy(); res.destroy(); }); // (cut off: the browser must not take it for all there was)
  return up;
}
const WAIT = 30000; // how long a site gets to start answering
// The log names no sites you visit, except these: whether they answer this server at all is worth knowing.
const NOTED = /(^|\.)duckduckgo\.com$|^www\.(recaptcha\.net|gstatic\.com)$/i;
function noteSite(url, what) {
  if (NOTED.test(url.hostname) || (/^www\.google\.com$/i.test(url.hostname) && url.pathname.startsWith('/recaptcha/'))) console.log(`${url.hostname} ${what}`);
}
const gone = () => Object.assign(new Error('The browser left'), { code: 'EGONE' });
// May a request that failed be sent again, on a new connection? A site can close a kept connection just as
// it's used again, or one with many requests on it. Browsers send those again too, but the error doesn't say
// whether the site did anything with the request, so only one that can't do anything twice (safe) is. One the
// error says was never taken up can always be. (impit names the first kind; the others are its library's words.)
function sendAgain(e, safe) {
  const msg = String((e && e.message) || e);
  if (/REFUSED_STREAM|\bCanceled\b/.test(msg)) return true;
  return safe && ((e && e.name === 'RemoteProtocolError') || (/SendRequest/.test(msg) && /ConnectionReset|ConnectionAborted|BrokenPipe|UnexpectedEof|GoAway/.test(msg)));
}
const AGAIN_MS = [0, 250]; // how long before each of the new tries
const STOPPED = new Error('Stopped'); // (made once: an abort without a reason makes a new one each time, stack and all)
async function fetchImpit(s, url, opts, tries = 0, not) {
  const { method, headers, body, nav, signal, wait = WAIT } = opts;
  // never let a site reach the server's own network
  if (s.proxy.mode === 'direct') await publicAddrs(url.hostname.replace(/^\[|\]$/g, ''), s.u.prefs.freshDns);
  const h = { ...headers }; delete h['content-length']; delete h.host;
  if (body && body.length) h['content-length'] = String(body.length); // first, where Chrome sends it
  else if (method === 'POST' || method === 'PUT') h['content-length'] = '0'; // (some servers refuse one that doesn't say)
  if (signal && signal.aborted) throw gone();
  const safe = method === 'GET' || method === 'HEAD', sent = Date.now();
  const site = siteClient(s, url.origin, not), kept = site.heard && sent - site.heard > 5000; // (an older connection, quiet until now)
  const ask = async (on, signal) => {
    on.waiting++; let turn = null;
    try {
      if (!on.heard && url.protocol === 'https:') turn = await myTurn(on, signal);
      const res = await on.client.fetch(url.href, { method, headers: orderedHeaders(h, nav), body: body && body.length ? body : undefined, signal, redirect: 'manual' });
      on.heard = Date.now(); return res;
    } finally { on.waiting--; if (turn) turn(); }
  };
  const all = s.imps, own = new AbortController(); let r, silent, late = false, again = null;
  const leave = () => { own.abort(STOPPED); if (again) again.abort(STOPPED); };
  if (signal) signal.addEventListener('abort', leave, { once: true });
  const timer = setTimeout(() => { late = true; leave(); }, wait); // until the response starts; bodies may stream for longer
  try {
    r = await new Promise((resolve, reject) => {
      let asked = 1, over = false, why; // (asked: how many may still answer)
      const answer = (res, other) => { if (over) return; over = true; if (other) other.abort(STOPPED); resolve(res); };
      const fail = (e) => { why = why || e; if (!--asked) reject(why); };
      ask(site, own.signal).then((res) => answer(res, again), fail);
      // Nothing at all from the site since this was sent: whatever comes next gets a new connection. This
      // request is also sent again on one if that can't do anything twice, and the first answer counts.
      silent = setTimeout(() => {
        if (site.heard > sent || s.imps !== all) return; // (or the connection settings have changed meanwhile)
        const fresh = siteClient(s, url.origin, site);
        if (!safe || !kept) return;
        asked++; again = new AbortController();
        ask(fresh, again.signal).then((res) => { if (!over) noteSite(url, 'stopped answering on an open connection; a new one worked'); answer(res, own); }, fail);
      }, SILENT_MS);
    });
  } catch (e) {
    if (signal && signal.aborted) throw gone();
    // (The new connection is shared by all the requests that fail together: see siteClient.)
    if (!late && tries < AGAIN_MS.length && sendAgain(e, safe)) {
      clearTimeout(timer);
      if (AGAIN_MS[tries]) await new Promise((go) => setTimeout(go, AGAIN_MS[tries]));
      return fetchImpit(s, url, opts, tries + 1, site);
    }
    const msg = String((e && e.message) || e);
    if (late) noteSite(url, `didn't answer in ${wait / 1000} s${site.heard ? '' : ' (new connection)'}`);
    const hit = late ? [, 'ETIMEDOUT'] : IMPIT_ERR.find(([re]) => re.test(msg + ' ' + ((e && e.name) || '')));
    throw Object.assign(new Error(late ? 'Timed out' : msg), { code: hit ? hit[1] : 'EIMPIT' });
  } finally { clearTimeout(timer); clearTimeout(silent); if (signal) signal.removeEventListener('abort', leave); }
  // impit hands back decoded bodies, so the encoding and length headers no longer apply. (A body that
  // came as it is, like most images, keeps its length: fewer writes, and downloads show their progress.)
  const out = {}, packed = r.headers.has('content-encoding');
  r.headers.forEach((v, k) => { if (k !== 'set-cookie' && k !== 'content-encoding' && !(packed && k === 'content-length')) out[k] = v; });
  const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
  if (sc.length) out['set-cookie'] = sc;
  const enc = (r.headers.get('content-encoding') || '').trim().toLowerCase(), length = +r.headers.get('content-length');
  const up = method === 'HEAD' || r.status === 204 || r.status === 304 ? Readable.from([]) : bodyStream(r, enc, length);
  up.on('error', () => {});
  up.statusCode = r.status; up.statusMessage = r.statusText; up.headers = out;
  return up;
}
function fetchVia(s, url, opts, retried) {
  if (!opts.agent && impitOn(s, url, opts.method)) return fetchImpit(s, url, opts);
  return fetchNode(s, url, opts, retried);
}
function fetchNode(s, url, { method, headers, body, agent, signal, wait = WAIT }, retried) {
  return new Promise((resolve, reject) => {
    const bad = blockedTarget(s, url); if (bad) return reject(bad);
    if (signal && signal.aborted) return reject(gone());
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, { method, headers: headers.cookie ? { ...headers, cookie: headerBytes(headers.cookie) } : headers, agent: agent || agentFor(s, url.protocol), timeout: wait }, (res) => {
      req.setTimeout(0); // (the wait is for getting an answer: an event stream or a paused download may be quiet for longer)
      done(); resolve(res);
    });
    const timedOut = () => Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' });
    // Without a connection yet (a proxy that never answers, or all of them busy), the request has no
    // timeout of its own, and stopping it doesn't end in an error either.
    const stop = (e) => { done(); reject(e); req.destroy(e); };
    const timer = setTimeout(() => stop(timedOut()), wait), leave = () => stop(gone());
    const done = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', leave); };
    if (signal) signal.addEventListener('abort', leave, { once: true });
    req.on('socket', () => clearTimeout(timer));
    req.on('timeout', () => stop(timedOut()));
    req.on('error', (e) => {
      done(); if (e.code === 'EGONE') return;
      // A kept-alive connection the site had already closed: nothing reached the site, so send it
      // again on a new connection (what browsers do) instead of failing the page.
      if (!retried && req.reusedSocket && /^(ECONNRESET|EPIPE|ECONNABORTED)$/.test(e.code || '')) {
        return fetchNode(s, url, { method, headers, body, agent, signal, wait }, true).then(resolve, reject);
      }
      dnsChecks.delete(url.hostname); // the site may have moved: look it up again next time
      reject(e);
    });
    if (body && body.length) req.end(body); else req.end();
  });
}
// The most that's read into memory to be rewritten. (The server has 512 MB in all, and text takes several
// times its size on the way through.)
const BODY_MAX = 8 * 1024 * 1024;
function readBody(res, limit = BODY_MAX) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    const stream = decoded(res);
    stream.on('data', (c) => { n += c.length; if (n > limit) { stream.destroy(); reject(new Error('Response too large')); } else chunks.push(c); });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    stream.on('close', () => reject(new Error('Cut off'))); // (does nothing after 'end')
  });
}

function decoded(res) {
  const enc = String(res.headers['content-encoding'] || '').toLowerCase().trim();
  const z = enc === 'gzip' || enc === 'x-gzip' ? zlib.createGunzip() : enc === 'br' ? zlib.createBrotliDecompress()
    : enc === 'deflate' ? zlib.createInflate() : null;
  // (pipeline, not pipe: a connection cut halfway then fails the read instead of leaving it waiting forever)
  return z ? pipeline(res, z, () => {}) : res;
}
function friendlyError(e) {
  const c = e && e.code;
  if (c === 'EPRIVATE') return 'Blocked: that address is on a private network.';
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'Couldn\'t find that site (DNS lookup failed).';
  if (c === 'ECONNREFUSED') return 'Connection refused. Check the proxy host and port.';
  if (c === 'ETIMEDOUT' || /timed? ?out/i.test(e.message)) return 'Timed out. The proxy or site isn\'t answering.';
  if (c === 'EPROXYAUTH' || /407|authentication/i.test(e.message)) return 'The proxy rejected the username or password.';
  if (c === 'ENOMODE') return 'Choose Direct or set a proxy first.';
  return (e && e.message) || 'Request failed';
}

// Request headers never sent on to sites: hop-by-hop ones, ones the proxy sets itself, and
// anything a hosting front end adds that could reveal your real IP (X-Forwarded-For etc.).
const DROP_REQ = /^(host|connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade|cookie|origin|referer|accept-encoding|content-length|forwarded|via|x-forwarded-.*|x-real-ip|true-client-ip|x-client-ip|x-cluster-client-ip|client-ip|cf-.*|cdn-loop|rndr-.*|render-.*|x-request-start|x-request-id|x-amzn-.*|x-amz-.*|x-envoy-.*|x-original-.*|true-client-.*|x-cloud-trace-context|traceparent|tracestate|sec-fetch-site|authorization-pb|x-pb-.*)$/i;

// Browsers that aren't Chromium-based (Safari, Firefox) are shown to sites as current Chrome when
// Browser Impersonation is on, so the identity matches the Chrome handshake. Chromium browsers
// already send a real Chrome identity, which is passed on untouched.
const CHROME_MAJOR = 159;
function chromeIdentity(req) {
  if (req.headers['sec-ch-ua'] && /Chromium/i.test(req.headers['sec-ch-ua'])) return null;
  const ua = String(req.headers['user-agent'] || '');
  const v = `${CHROME_MAJOR}.0.0.0`;
  let os, p, np, m = false;
  if (/iPhone|iPad|iPod|Android|Mobile/i.test(ua)) { os = 'Linux; Android 10; K'; p = 'Android'; np = 'Linux armv81'; m = true; }
  else if (/Windows/i.test(ua)) { os = 'Windows NT 10.0; Win64; x64'; p = 'Windows'; np = 'Win32'; }
  else if (/Mac OS X|Macintosh/i.test(ua)) { os = 'Macintosh; Intel Mac OS X 10_15_7'; p = 'macOS'; np = 'MacIntel'; }
  else { os = 'X11; Linux x86_64'; p = 'Linux'; np = 'Linux x86_64'; }
  const brands = [{ brand: 'Chromium', version: String(CHROME_MAJOR) }, { brand: 'Not-A.Brand', version: '24' }, { brand: 'Google Chrome', version: String(CHROME_MAJOR) }];
  return { ua: `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} ${m ? 'Mobile ' : ''}Safari/537.36`,
    p, np, m, b: brands, v, ch: brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', ') };
}

module.exports = { headerText, headerBytes, BODY_MAX, warmImpit, Impit, agentFor, makeAgent, impitOn, noteHints, trimHints, decoded, fetchVia, readBody, friendlyError, DROP_REQ, CHROME_MAJOR,
  chromeIdentity };
