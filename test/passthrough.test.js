'use strict';
// What a request to a site carries and what comes back, for files passed on as they are.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { request, startServer, startInternet, open } = require('./helpers');

let net, server, token, tab;
before(async () => {
  net = await startInternet((req, res, url) => {
    const set = url.searchParams.get('set'); if (set) res.setHeader('set-cookie', set);
    if (url.pathname.endsWith('.js')) { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end('1'); }
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok');
  });
  server = await startServer({ JAR_SECRET: 'test-only' });
  token = (await server.api('GET', '/state')).json.token;
  await server.api('POST', '/proxy', { token, body: { mode: 'proxy', type: 'http', host: '127.0.0.1', port: net.port } });
  tab = await open(server, token, 'http://site.test/');
});
after(async () => { await server?.stop(); await net?.stop(); });
const get = (rest, headers = {}) => request(`${server.base}/p/${tab.addressToken}/http/${rest}`, { headers: { cookie: tab.cookie, 'sec-fetch-dest': 'script', ...headers } });

test('each address gets the cookies that are for it, as they are at that moment', async () => {
  const sent = async (rest) => { await get(rest); return net.last(rest).headers.cookie || ''; };
  const set = (rest, cookie) => get(`${rest}?set=${encodeURIComponent(cookie)}`);
  await set('www.site.test/', 'a=1; Path=/');
  assert.equal(await sent('www.site.test/x/1'), 'a=1'); assert.equal(await sent('www.site.test/x/2'), 'a=1');
  await set('www.site.test/', 'a=2; Path=/'); assert.equal(await sent('www.site.test/x/3'), 'a=2');
  await set('www.site.test/', 'all=1; Path=/; Domain=site.test'); assert.equal(await sent('site.test/4'), 'all=1'); assert.equal(await sent('www.site.test/5'), 'a=2; all=1');
  assert.equal(await sent('other.test/6'), '');
  await set('www.site.test/', 'part=1; Path=/x'); // (one that's only for some addresses)
  assert.equal(await sent('www.site.test/x/7'), 'part=1; a=2; all=1'); assert.equal(await sent('www.site.test/y/8'), 'a=2; all=1');
  await set('www.site.test/', 'part=; Path=/x; Max-Age=0'); await set('www.site.test/', 'soon=1; Path=/; Max-Age=1');
  assert.equal(await sent('www.site.test/9'), 'a=2; all=1; soon=1');
  await new Promise((r) => setTimeout(r, 1100)); assert.equal(await sent('www.site.test/10'), 'a=2; all=1');
  await server.api('POST', '/clear-cookies', { token }); assert.equal(await sent('www.site.test/11'), '');
});
test('a script without a character set isn\'t given one', async () => {
  assert.equal((await get('site.test/old.js')).headers['content-type'], 'text/javascript'); // (<script charset="windows-1251"> decides)
});
test('part of a file is asked for unpacked, also where the hosting service rewrites Accept-Encoding', async () => {
  const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
  const sent = async (ae, dest, ua = CHROME) => { await get('site.test/film', { range: 'bytes=100-', 'accept-encoding': ae, 'sec-fetch-dest': dest, 'user-agent': ua }); return net.last('/film').headers['accept-encoding']; };
  assert.equal(await sent('gzip, br', 'video'), 'identity'); assert.equal(await sent('gzip, br', 'video', 'Version/19.0 Safari/605.1.15'), 'identity');
  assert.equal(await sent('gzip, br', 'empty'), 'identity'); assert.equal(await sent('identity', 'video'), 'identity');
});
