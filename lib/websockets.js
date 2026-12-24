'use strict';
// WebSockets, passed through to sites.
const http = require('http');
const https = require('https');
const { LOCAL_ONLY } = require('./config');
const { jarSet } = require('./people');
const { tokenSession, clientIp, isLoopback } = require('./sessions');
const { blockedTarget } = require('./addresses');
const { agentFor, DROP_REQ, headerText, headerBytes } = require('./outbound');
const { adBlocked } = require('./proxy');
const { P_RE, siteOf } = require('./urls');

// Pages open wss://host/path as ws(s)://<this server>/p/<token>/https/host/path. After the handshake
// the bytes are passed through untouched both ways (frames, compression and all).
const WS_DROP_RES = /^(set-cookie|content-security-policy(-report-only)?|strict-transport-security|alt-svc|report-to|nel|x-pb-.*)$/i;
function onUpgrade(req, socket, head) {
  socket.on('error', () => {});
  const fail = (code, msg) => { try { socket.end(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch {} };
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') return fail(400, 'Bad Request');
  const m = P_RE.exec(req.url || '');
  if (!m) return fail(404, 'Not Found');
  const [, tok, scheme, hostPort, rest] = m;
  if (LOCAL_ONLY && !isLoopback(req)) return fail(403, 'Forbidden');
  const s = tokenSession(req, tok);
  if (!s) return fail(401, 'Unauthorized');
  let target; try { target = new URL(`${scheme}://${hostPort}${rest || '/'}`); } catch { return fail(400, 'Bad Request'); }
  if (target.username || target.password || target.host === req.headers.host) return fail(400, 'Bad Request');
  const bad = blockedTarget(s, target) || adBlocked(s, target.hostname, s.topUrl); if (bad) return fail(403, 'Forbidden');

  const headers = {};
  const visitorIp = clientIp(req);
  for (const [k, v] of Object.entries(req.headers)) {
    if (DROP_REQ.test(k) || (visitorIp && String(v).includes(visitorIp))) continue;
    headers[k] = v;
  }
  headers.connection = 'Upgrade'; headers.upgrade = 'websocket';
  // Sites check that the socket comes from their own pages (Discord's QR login does). The page
  // isn't named in the request, so take this person's latest page on the socket's own site; the
  // latest page overall may be another site open in another tab.
  headers.origin = wsOrigin(s, target);
  const ck = s.u.jar.getCookieStringSync(target.href);
  if (ck) headers.cookie = headerBytes(ck);

  let agent;
  try { agent = agentFor(s, target.protocol, true); } catch { return fail(502, 'Bad Gateway'); }
  const lib = target.protocol === 'https:' ? https : http;
  // Cloudflare (in front of Discord's gateways) refuses a socket that names a browser (Origin,
  // User-Agent) on a connection that isn't one; apps that send neither get through. So a refused
  // socket is tried again with less: first just the socket handshake, then only its bare minimum.
  const tries = [
    (k) => true,
    (k) => /^(sec-websocket-.*|connection|upgrade)$/i.test(k),
    (k) => /^(sec-websocket-(key|version|protocol)|connection|upgrade)$/i.test(k),
  ];
  let current = null; // the attempt being made, dropped if the page leaves meanwhile
  const left = () => { socket.destroy(); if (current) current.destroy(); };
  // (Leaving is only noticed while the socket is read. Nothing should come before the handshake is done; what does is kept.)
  const early = head && head.length ? [head] : [], keep = (d) => { early.push(d); if (early.length > 64) left(); };
  socket.on('data', keep); socket.on('end', left); socket.on('close', left);
  const connect = (n) => {
  if (socket.destroyed) return;
  const hdrs = {}; for (const [k, v] of Object.entries(headers)) if (tries[n](k)) hdrs[k] = v;
  let up;
  try { up = lib.request(target, { method: 'GET', headers: hdrs, agent }); } catch { return fail(502, 'Bad Gateway'); } // (a header Node won't send)
  current = up;
  const timer = setTimeout(() => { up.destroy(); fail(504, 'Gateway Timeout'); }, 30000);
  up.on('response', (res) => {
    clearTimeout(timer); res.resume();
    if (n + 1 < tries.length && (res.statusCode === 403 || res.statusCode === 400 || res.statusCode === 429)) {
      console.log(`WebSocket to ${target.host} refused (${res.statusCode}); trying again with fewer headers`);
      return connect(n + 1);
    }
    console.log(`WebSocket to ${target.host} refused: ${res.statusCode}`);
    fail(res.statusCode >= 400 ? res.statusCode : 502, 'Refused');
  });
  up.on('error', () => { clearTimeout(timer); if (!socket.destroyed) fail(502, 'Bad Gateway'); });
  up.on('upgrade', (res, upSock, upHead) => {
    clearTimeout(timer);
    if (socket.destroyed) return void upSock.destroy();
    for (const c of [].concat(res.headers['set-cookie'] || [])) jarSet(s, headerText(c), target.href);
    const lines = ['HTTP/1.1 101 Switching Protocols'];
    for (let i = 0; i < res.rawHeaders.length; i += 2) if (!WS_DROP_RES.test(res.rawHeaders[i])) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
    const end = () => { s.sockets.delete(end); upSock.destroy(); socket.destroy(); };
    s.sockets.add(end); // (closed when you sign out or change the connection)
    upSock.on('error', end); socket.on('error', end); upSock.on('close', end); socket.on('close', end);
    upSock.setTimeout(0); socket.setTimeout(0);
    upSock.setNoDelay(true); socket.setNoDelay(true);
    upSock.setKeepAlive(true, 30000); socket.setKeepAlive(true, 30000);
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    if (upHead && upHead.length) socket.write(upHead);
    socket.off('data', keep); socket.off('end', left); socket.off('close', left);
    for (const d of early) upSock.write(d);
    upSock.pipe(socket); socket.pipe(upSock);
  });
  up.end();
  };
  connect(0);
}
function wsOrigin(s, target) {
  const site = siteOf(target.hostname);
  const same = (u) => { try { const x = new URL(u); return siteOf(x.hostname) === site ? x.origin : null; } catch { return null; } };
  let o = same(s.topUrl); if (o) return o;
  const docs = [...s.docs.values()];
  for (let i = docs.length - 1; i >= 0; i--) if ((o = same(docs[i]))) return o;
  return target.origin;
}

module.exports = { onUpgrade };
