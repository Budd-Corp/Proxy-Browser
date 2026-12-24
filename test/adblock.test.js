'use strict';
// "Block ads and trackers": reading the lists, and what is and isn't refused.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { request, startServer, startInternet, open } = require('./helpers');
const { build, save, read, use, isAdHost } = require('../lib/adblock');

const ADGUARD = ['! comment', '||ads.test^', '||Track.Test^$important', '||metrics-*.big.test^', '-adserv.', '||half.', '||site.test^$dnstype=AAAA',
  '||wrong.test^', '||wrong.test^$badfilter', '@@||ok.ads.test^|', '||com^', '||partner.test^'].join('\n');
const HOSTS = '# hosts\n127.0.0.1 localhost\n0.0.0.0 0.0.0.0\n0.0.0.0 pixel.test # why\n0.0.0.0 app.link.test\n0.0.0.0 a.gov.test\n';
let dir, file, net, server, token, tab;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-ads-')); file = path.join(dir, 'lists');
  save(await build(ADGUARD, { hosts: [HOSTS], exclusions: ['app.link.test', '*.gov.test'] }), file);
  net = await startInternet((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><head></head><body>hello</body></html>'); });
  server = await startServer({ JAR_SECRET: 'test-only', AD_LISTS_FILE: file });
  token = (await server.api('GET', '/state')).json.token;
  await server.api('POST', '/proxy', { token, body: { mode: 'proxy', type: 'http', host: '127.0.0.1', port: net.port } });
  await server.api('POST', '/prefs', { token, body: { impersonate: false } });
  tab = await open(server, token, 'http://site.test/');
});
after(async () => { await server.stop(); await net.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

test('reads the lists the way their makers mean them', () => {
  use(read(file));
  for (const h of ['ads.test', 'x.y.ads.test', 'ADS.test.', 'track.test', 'metrics-eu.big.test', 'a-adserv.net.test', 'half.example', 'pixel.test']) assert.equal(isAdHost(h), true, h);
  for (const h of ['badads.test', 'ok.ads.test', 'a.ok.ads.test', 'site.test', 'wrong.test', 'big.test', 'example.com', 'sub.pixel.test', 'app.link.test', 'a.gov.test', 'localhost', '127.0.0.1']) assert.equal(isAdHost(h), false, h);
});
test('refuses what pages load from listed hosts, and nothing else', async () => {
  const at = (host) => `/p/${tab.addressToken}/http/${host}/x`;
  const get = async (host, dest, page = 'site.test') => (await request(server.base + at(host), { headers: { cookie: tab.cookie, 'sec-fetch-dest': dest, referer: server.base + at(page) } })).status;
  net.seen.length = 0;
  for (const dest of ['script', 'image', 'iframe', 'empty']) assert.equal(await get('ads.test', dest), 403, dest);
  assert.equal(net.seen.length, 0); // (never asked for)
  assert.equal(await get('cdn.test', 'script'), 200);
  assert.equal(await get('ads.test', 'document'), 200); // a link you follow
  assert.equal(await get('ads.test', 'image', 'ads.test'), 200); // a listed site you're on, from itself
  assert.equal(await get('partner.test', 'image', 'ads.test'), 403);
  // The browser remembers a refusal, for the same page only. Turning blocking off changes the addresses.
  const no = await request(server.base + at('ads.test'), { headers: { cookie: tab.cookie, 'sec-fetch-dest': 'script', referer: server.base + at('site.test') } });
  assert.match(no.headers['cache-control'], /max-age=[1-9]/); assert.match(no.headers.vary, /Referer/);
  const prefs = (await server.api('POST', '/prefs', { token, body: { blockAds: false } })).json.prefs;
  assert.equal(prefs.blockAds, false); assert.equal(await get('ads.test', 'script'), 200);
  assert.notEqual((await open(server, token, 'http://site.test/')).addressToken.slice(43), tab.addressToken.slice(43));
});
// The app's own service on Render runs `npm ci` too, without the server's settings.
test('never fails an install, even without a password set or a connection', () => {
  const env = { ...process.env, RENDER: 'true', AD_LISTS_FILE: path.join(dir, 'install') };
  for (const k of ['PASSWORD_HASH', 'TOTP_SECRET', 'APP_ORIGIN']) delete env[k];
  const offline = 'data:text/javascript,globalThis.fetch=()=>Promise.reject(new Error("offline"))';
  const r = spawnSync(process.execPath, ['--import', offline, path.join(__dirname, '../lib/adblock.js')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /offline/);
});
