'use strict';
// What a site could use to make the browser connect to it directly, and pages made to keep the server busy.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, startInternet, open, request } = require('./helpers');
const { publicAddrs } = require('../lib/addresses');
const { withGlobe } = require('../lib/tabicons');

let internet, server, tab, token;
const RULES = '<!doctype html><html><head><script type="SpeculationRules">{"prefetch":[{"urls":["https://b.test/"]}]}</script></head><body>x</body></html>';
before(async () => {
  internet = await startInternet((req, res, url) => {
    if (url.pathname === '/sse') { res.writeHead(200, { 'content-type': 'text/event-stream' }); return void res.write('data: 1\n\n'); }
    if (url.pathname === '/basic') { res.writeHead(401, { 'www-authenticate': 'Basic realm="Login"', 'content-type': 'text/plain' }); return void res.end(); }
    if (url.pathname === '/odd') { res.writeHead(302, { location: 'http://[\xc5\x9f' }); return void res.end(); }
    res.writeHead(200, { 'content-type': 'text/html', 'reporting-endpoints': 'default="https://b.test/r"', 'speculation-rules': '"https://b.test/rules.json"', 'integrity-policy': 'blocked-destinations=(script)',
      'cross-origin-opener-policy-report-only': 'same-origin; report-to="default"', 'permissions-policy-report-only': 'geolocation=();report-to=default' });
    res.end(url.pathname === '/comments' ? '<!--a-->'.repeat(60) + 'x' : RULES);
  });
  server = await startServer();
  token = (await server.api('GET', '/state')).json.token;
  await server.api('POST', '/proxy', { token, body: { mode: 'proxy', type: 'http', host: '127.0.0.1', port: internet.port } });
  tab = await open(server, token, 'http://a.test/');
});
after(async () => { await server.stop(); await internet.stop(); });
const get = (path, headers = {}, more) => request(`${server.base}/p/${tab.addressToken}/http/a.test${path}`, { headers: { cookie: tab.cookie, ...headers }, ...more });

test('nothing in a reply makes the browser itself connect to a site', async () => {
  const check = async () => {
    const r = await get('/', { 'sec-fetch-dest': 'document' });
    for (const h of ['reporting-endpoints', 'speculation-rules', 'cross-origin-opener-policy-report-only', 'permissions-policy-report-only', 'integrity-policy']) assert.equal(r.headers[h], undefined, h);
    assert.doesNotMatch(r.text, /type="?speculationrules/i);
  };
  await check();
  await server.api('POST', '/prefs', { token, body: { classicParser: true } }); await check();
  await server.api('POST', '/prefs', { token, body: { classicParser: false } });
});
test('a login prompt names its site, so the browser doesn\'t answer another site\'s with it', async () => assert.equal((await get('/basic')).headers['www-authenticate'], 'Basic realm="a.test: Login"'));
test('an address that can\'t be read doesn\'t fail the reply', async () => assert.equal((await get('/odd')).status, 302));
test('many comments at the top of a page don\'t hold up the server', async () => { const t = Date.now(); assert.equal((await get('/comments')).status, 200); assert.ok(Date.now() - t < 3000); });
test('signing out ends what\'s still coming in', async () => {
  let started; const on = new Promise((r) => { started = r; });
  const ended = get('/sse', {}, { onData: started }).then(() => 'ended', () => 'ended'); await on;
  await server.api('POST', '/logout', { token });
  assert.equal(await Promise.race([ended, new Promise((r) => setTimeout(r, 2000, 'still open').unref())]), 'ended');
});
test('192.0.0.0/24 is refused, the public addresses after it aren\'t (WordPress.com, Gravatar)', async () => {
  for (const ip of ['192.0.0.1', '192.0.2.1', '192.168.0.1', '10.0.0.1', '100.64.0.1']) await assert.rejects(publicAddrs(ip), /private/);
  for (const ip of ['192.0.78.9', '192.0.73.2', '192.0.66.2']) assert.equal((await publicAddrs(ip))[0].address, ip);
});
test('icons that would take minutes to draw are left as they are', async () => {
  const svg = (inner) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${inner}</svg>`);
  assert.equal(await withGlobe(svg('<filter id="f"><feTurbulence baseFrequency="0.9" numOctaves="9000000"/></filter><rect width="64" height="64" filter="url(#f)"/>'), 'image/svg+xml'), null);
  assert.ok(await withGlobe(svg('<filter id="f"><feGaussianBlur stdDeviation="3"/></filter><rect width="40" height="40" filter="url(#f)"/>'), 'image/svg+xml'));
});
