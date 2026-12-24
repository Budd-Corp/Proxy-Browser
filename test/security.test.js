'use strict';
// Sign-in under attack, and "Clear site cookies" across a restart.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { hashPassword, hashUsername } = require('../auth');
const { ROOT, startServer, startInternet, open, request, cookieHeader } = require('./helpers');

const ENV = { USERNAME_HASH: hashUsername('mia'), PASSWORD_HASH: hashPassword('correct horse battery'), JAR_SECRET: 'x'.repeat(40), TRUST_PROXY: '1' };
const from = (server, ip) => (username, password, extra) => server.api('POST', '/login', { body: { username, password, ...extra }, headers: { 'x-forwarded-for': ip } });

test('wrong passwords from elsewhere don\'t keep someone out where they signed in before', async (t) => {
  const server = await startServer(ENV); t.after(() => server.stop());
  const home = from(server, '203.0.113.1');
  assert.equal((await home('mia', 'correct horse battery')).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await from(server, `198.51.100.${i}`)('mia', 'wrong')).status, 401);
  assert.equal((await from(server, '198.51.100.9')('mia', 'correct horse battery')).status, 429, 'the name is locked for a new address');
  assert.equal((await home('mia', 'correct horse battery')).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await home('mia', 'wrong')).status, 401);
  assert.equal((await home('mia', 'correct horse battery')).status, 429, 'five tries are the limit there too');
});

test('a flood of sign-ins is turned away before any password is checked', async (t) => {
  const server = await startServer(ENV); t.after(() => server.stop());
  const got = (await Promise.all(Array.from({ length: 30 }, (_, i) => from(server, `198.51.100.${i}`)(`user${i}`, 'wrong')))).map((r) => r.status);
  assert.equal(got.filter((x) => x === 401).length, 8); assert.equal(got.filter((x) => x === 429).length, 22);
  assert.equal((await from(server, '203.0.113.1')('mia', 'correct horse battery')).status, 200, 'and it works again afterwards');
});

test('what isn\'t a sign-in is refused without checking or counting it', async (t) => {
  const server = await startServer(ENV); t.after(() => server.stop());
  const login = from(server, '203.0.113.1');
  for (const [u, p] of [['mia', { toString: 1 }], [['mia'], 'x'], ['mia', 5], ['mia', undefined], ['mia', 'x'.repeat(1025)]]) assert.equal((await login(u, p)).status, 400);
  assert.equal((await login('mia', 'x'.repeat(100000))).status, 413);
  assert.equal((await server.api('POST', '/prefs', { body: { x: 'x'.repeat(300000) } })).status, 401, 'signed out: the body isn\'t read');
  assert.equal((await login('mia', 'correct horse battery')).status, 200);
});

test('a settings key with other letters in it is only a wrong key', async (t) => {
  const server = await startServer(ENV); t.after(() => server.stop());
  const { token } = (await from(server, '203.0.113.1')('mia', 'correct horse battery')).json;
  const { cookie } = await open(server, token, 'http://a.test/');
  assert.equal((await request(server.base + '/__pb/ui/state', { headers: { cookie, 'x-pb-ui': '\u00e9'.repeat(43) } })).status, 401);
});

test('cleared site cookies stay gone when the server restarts before the next site is opened', async (t) => {
  const internet = await startInternet((req, res, url) => { res.writeHead(200, { 'content-type': 'text/html', ...(url.pathname === '/login' ? { 'set-cookie': 'sid=1; Path=/; Max-Age=9999' } : {}) }); res.end('<!doctype html><title>x</title>'); });
  t.after(() => internet.stop());
  const start = async () => {
    const server = await startServer(ENV); t.after(() => server.stop()); // (also when a check fails)
    const { token } = (await from(server, '203.0.113.1')('mia', 'correct horse battery')).json;
    await server.api('POST', '/proxy', { token, body: { mode: 'proxy', type: 'http', host: '127.0.0.1', port: internet.port } });
    return { server, token };
  };
  const launch = async (s, cookie, cleared) => {
    const { go } = (await s.server.api('POST', '/launch', { token: s.token, body: { url: 'http://a.test/login', cleared } })).json;
    const res = await request(go, { headers: { cookie } });
    return { cookie: `${cookie}; ${cookieHeader(res)}`.split('; ').reverse().filter((c, i, all) => c && all.findIndex((x) => x.split('=')[0] === c.split('=')[0]) === i).join('; '),
      wiped: !!res.headers['clear-site-data'], restores: res.text.includes('__pb_jar'), key: res };
  };
  for (const onPage of [false, true]) {
    let s = await start(), tab = await launch(s, ''), cleared;
    if (onPage) {
      const page = await request(s.server.base + `/p/${/pb_u=[^.]+\.\d+\.([\w-]+)/.exec(tab.cookie)[1]}xxxxxx/http/a.test/login`, { headers: { cookie: tab.cookie } });
      const key = /window\.__PBK="([^"]+)"/.exec(page.text)[1];
      const r = await request(s.server.base + '/__pb/ui/clear-cookies', { method: 'POST', body: '{}', headers: { cookie: tab.cookie, 'x-pb-ui': key, 'content-type': 'application/json' } });
      assert.equal(r.status, 200); tab.cookie = tab.cookie.replace(/pb_u=[^;]+/, cookieHeader(r));
    } else cleared = (await s.server.api('POST', '/clear-cookies', { token: s.token, body: {} })).json.cleared;
    await s.server.stop(); s = await start();
    tab = await launch(s, tab.cookie, cleared); assert.deepEqual([tab.wiped, tab.restores], [true, false]);
    tab = await launch(s, tab.cookie, cleared); assert.equal(tab.wiped, false, 'once is enough');
    await s.server.stop(); s = await start();
    tab = await launch(s, tab.cookie, cleared); assert.deepEqual([tab.wiped, tab.restores], [false, true], 'what was kept since then comes back');
    await s.server.stop();
  }
});

test('on Render, a proxy on the host\'s own network is refused', async (t) => {
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const app = 'https://app.test', child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, ...ENV, TRUST_PROXY: '', PORT: port, RENDER: '1', APP_ORIGIN: app, TOTP_SECRET: 'MFRGGZDFMZTWQ2LK', PB_DEBUG: '', ALLOW_DIRECT: '',
      USERNAME_HASH_PROFILE_A: hashUsername('ann'), PASSWORD_HASH_PROFILE_A: hashPassword('another password') } });
  t.after(() => { child.kill(); });
  await new Promise((r) => child.stdout.on('data', (d) => { if (/sites on port/.test(d)) r(); }));
  const post = async (route, body, token) => { const r = await request(`http://127.0.0.1:${port}/__pb/api${route}`, { method: 'POST', body: JSON.stringify(body), headers: { origin: app, 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.5', ...(token ? { authorization: `Bearer ${token}` } : {}) } }); return { status: r.status, json: JSON.parse(r.text) }; };
  const { token } = (await post('/login', { username: 'ann', password: 'another password' })).json;
  for (const host of ['127.0.0.1', '10.0.0.5', '[::1]', '169.254.169.254', 'localhost']) assert.equal((await post('/proxy', { mode: 'proxy', type: 'http', host, port: 8080 }, token)).status, 400, host);
  assert.equal((await post('/proxy', { mode: 'proxy', type: 'socks5', host: '8.8.8.8', port: 1080 }, token)).status, 200);
});
