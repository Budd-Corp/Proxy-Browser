'use strict';
// What goes between the server and sites: text in headers, what other sites are told, and letting go of
// a site's connection when the browser leaves.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { request, startServer, startInternet, open } = require('./helpers');
const auth = require('../auth');

const bytes = (t) => Buffer.from(t, 'utf8').toString('latin1');
const until = async (what, f) => { for (let i = 0; i < 60; i++) { if (f()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail(what); };
let net, server, token, tab, held = 0;

before(async () => {
  const hold = (req) => { held++; req.socket.once('close', () => held--); };
  net = await startInternet((req, res, url) => {
    const send = (type, body, headers = {}) => { res.writeHead(200, { 'content-type': type, ...headers }); res.end(body); };
    if (url.pathname === '/moved') { res.writeHead(302, { location: bytes('/haber/şey'), 'set-cookie': bytes('tr=ş; Path=/') }); return res.end(); }
    if (url.pathname === '/refresh') return send('text/plain', '', { refresh: '0; /next?url=/x' });
    if (url.pathname === '/app.js') { if (req.headers['if-modified-since']) { res.writeHead(304); return res.end(); } return send('text/javascript', url.hostname, { 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT' }); }
    if (url.pathname === '/private') return send('application/json', '{}', { 'cache-control': 'no-store' });
    if (url.pathname === '/unanswered') return hold(req);
    if (url.pathname === '/unfinished.css') { hold(req); res.writeHead(200, { 'content-type': 'text/css' }); return res.write('a{b:c}'); }
    if (url.pathname === '/huge.css') return send('text/css', 'a{b:url(/c)}\n'.repeat(1e6));
    send('text/html', '<html><head></head><body>ok</body></html>');
  }, (req, socket) => {
    socket.on('error', () => {}); socket.on('end', () => socket.destroy()); socket.resume();
    if (req.url.includes('silent')) return hold({ socket });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  });
  server = await startServer({ JAR_SECRET: 'test-only' });
  token = (await server.api('GET', '/state')).json.token;
  await server.api('POST', '/proxy', { token, body: { mode: 'proxy', type: 'http', host: '127.0.0.1', port: net.port } });
  await server.api('POST', '/prefs', { token, body: { impersonate: false } });
  tab = await open(server, token, 'http://site.test/');
});
after(async () => { await server?.stop(); await net?.stop(); });
const at = (rest, scheme = 'http') => `/p/${tab.addressToken}/${scheme}/${rest}`;
const get = (path, headers = {}, more = {}) => request(server.base + path, { headers: { cookie: tab.cookie, 'sec-fetch-dest': 'empty', ...headers }, ...more });
const socketTo = (path) => { const req = http.request(server.base + at(path), { agent: false, headers: { cookie: tab.cookie, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'a2V5', 'sec-websocket-version': '13' } }); req.on('error', () => {}); req.end(); return req; };
const upgraded = (req) => new Promise((resolve, reject) => { req.on('upgrade', (res, s) => { s.on('error', () => {}); s.resume(); resolve(s); }); req.on('response', (r) => reject(new Error(`refused: ${r.statusCode}`))); });

test('text that isn\'t English in cookies and redirects', async () => {
  const p = `/p/${tab.addressToken}/__cookie`, referer = server.base + at('site.test/');
  assert.equal((await get(p, { referer }, { method: 'POST', body: JSON.stringify({ url: 'http://site.test/', cookie: 'city=Muğla; path=/' }) })).status, 204);
  assert.equal((await get(at('site.test/moved'))).headers.location, at('site.test/haber/%C5%9Fey'));
  for (const impersonate of [false, true]) {
    await server.api('POST', '/prefs', { token, body: { impersonate } });
    assert.equal((await get(at('site.test/page'))).status, 200);
    assert.equal(net.last('/page').headers.cookie, bytes('city=Muğla; tr=ş'));
  }
  await server.api('POST', '/prefs', { token, body: { impersonate: false } });
  (await upgraded(socketTo('site.test/socket'))).destroy(); // (this used to stop the server)
  assert.equal(net.seen.filter((x) => x.method === 'WS').pop().headers.cookie, bytes('city=Muğla; tr=ş'));
  assert.equal((await get(at('site.test/refresh'))).headers.refresh, `0; ${at('site.test/next?url=/x')}`);
});
test('another site is told which site a request came from, not which page', async () => {
  const from = async (page, scheme, to) => { await get(at(to), { referer: server.base + at(page, scheme) }); return net.last(to).headers.referer; };
  assert.equal(await from('site.test/reset?token=1', 'http', 'site.test/a'), 'http://site.test/reset?token=1');
  assert.equal(await from('site.test/reset?token=1', 'http', 'other.test/b'), 'http://site.test/');
  assert.equal(await from('site.test/reset?token=1', 'https', 'other.test/c'), undefined);
});
test('one site\'s saved file isn\'t used for another\'s at the same path', async () => {
  const referer = server.base + at('site.test/'), r = await get('/app.js', { referer });
  assert.equal(r.headers['last-modified'], undefined);
  assert.equal((await get('/app.js', { referer, 'if-modified-since': 'Mon, 01 Jan 2024 00:00:00 GMT' })).text, 'site.test');
  assert.equal((await get('/private', { referer })).headers['cache-control'], 'no-store');
});
test('part of a file is asked for the way the browser did', async () => {
  await get(at('site.test/part'), { range: 'bytes=0-1', 'accept-encoding': 'identity;q=1, *;q=0' });
  assert.equal(net.last('/part').headers['accept-encoding'], 'identity;q=1, *;q=0');
});
test('when the browser leaves, the site\'s connection is let go', async () => {
  for (const path of ['site.test/unanswered', 'site.test/unfinished.css']) {
    const left = assert.rejects(get(at(path), {}, { signal: AbortSignal.timeout(400) }));
    await until(`${path} asked for`, () => held === 1); await left; await until(`${path} let go`, () => held === 0);
  }
  const req = socketTo('site.test/silent'); await until('socket asked for', () => held === 1);
  req.destroy(); await until('socket let go', () => held === 0);
});
test('a style sheet too big for the server\'s memory is refused, not read', async () => assert.equal((await get(at('site.test/huge.css'))).status, 502));
test('signing out closes WebSockets', async () => {
  const s = await upgraded(socketTo('site.test/socket')); let closed = false; s.on('close', () => { closed = true; });
  await server.api('POST', '/logout', { token }); await until('closed', () => closed);
});
test('sign-in limits: one IPv6 connection counts as one, and each try once', () => {
  for (let i = 1; i <= 5; i++) { assert.equal(auth.loginBlocked(`2001:db8::${i}`), 0); auth.loginFailed(`2001:db8::${i}`); auth.loginFailed(`user:${i}`); }
  assert.ok(auth.loginBlocked('2001:db8::99') > 600); assert.equal(auth.loginBlocked('2001:db8:0:1::1'), 0);
  assert.equal(auth.loginBlocked('::ffff:10.0.0.1'), 0);
  for (let i = 0; i < 44; i++) auth.loginFailed(`10.0.0.${i}`);
  assert.equal(auth.loginBlocked('10.9.9.9'), 0); auth.loginFailed('10.0.1.1');
  assert.ok(auth.loginBlocked('10.9.9.9') > 500); // (all together: the wait it gives is the real one)
});
