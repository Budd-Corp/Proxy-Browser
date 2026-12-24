'use strict';
// Files fetched with Browser Impersonation on (lib/outbound.js): whatever their size and packing, they
// arrive byte for byte, a stream arrives as it's sent, and one that's cut off doesn't pass for complete.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const zlib = require('zlib');
const { request, startServer, startInternet, open } = require('./helpers');

const PACK = { '': (b) => b, gzip: zlib.gzipSync, br: zlib.brotliCompressSync, deflate: zlib.deflateSync };
const SIZES = [0, 1, 5000, 70000, 262144, 262145, 900000];
const data = Buffer.from(crypto.randomBytes(500000).toString('base64'));
let net, server, token, tab, sent = 0;

before(async () => {
  net = await startInternet((req, res, url) => {
    const q = url.searchParams, enc = q.get('enc') || '';
    if (url.pathname === '/file') {
      const b = PACK[enc](data.subarray(0, +q.get('size')));
      res.writeHead(200, { 'content-type': 'image/png', ...(enc ? { 'content-encoding': enc } : {}), ...(q.has('chunked') ? {} : { 'content-length': b.length }) });
      return res.end(b);
    }
    if (url.pathname === '/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); return void setTimeout(() => res.end('data: 2\n\n'), 600); }
    if (url.pathname === '/film') { // about 7 MB a second, in small pieces
      res.writeHead(200, { 'content-type': 'video/mp4' }); const piece = Buffer.alloc(50000);
      const timer = setInterval(() => { if (!res.writableNeedDrain) { res.write(piece); sent += piece.length; } }, 7); return void res.on('close', () => clearInterval(timer));
    }
    if (url.pathname === '/cut') { res.writeHead(200, { 'content-type': 'image/png', 'content-length': +q.get('size') }); res.write(data.subarray(0, 1000)); return void setTimeout(() => res.destroy(), 100); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>hi');
  });
  server = await startServer({ JAR_SECRET: 'test-only' });
  token = (await server.api('GET', '/state')).json.token;
  await server.api('POST', '/proxy', { token, body: { mode: 'proxy', type: 'http', host: '127.0.0.1', port: net.port } });
  tab = await open(server, token, 'http://site.test/');
});
after(async () => { await server?.stop(); await net?.stop(); });
const get = (path, opts) => request(`${server.base}/p/${tab.addressToken}/http/site.test${path}`, { headers: { cookie: tab.cookie, 'sec-fetch-dest': 'image', 'accept-encoding': 'gzip, br' }, ...opts });

test('files arrive byte for byte', async () => {
  for (const enc of Object.keys(PACK)) for (const size of SIZES) for (const chunked of ['', '&chunked']) {
    const what = `${enc || 'plain'} ${size}${chunked}`, r = await get(`/file?enc=${enc}&size=${size}${chunked}`);
    assert.equal(r.status, 200, what); assert.ok(r.buf.equals(data.subarray(0, size)), what);
  }
});
test('a stream is passed on as it comes', async () => {
  const t = Date.now(); let first = 0;
  const r = await get('/events', { onData: () => { first ||= Date.now() - t; } });
  assert.equal(r.text, 'data: 1\n\ndata: 2\n\n'); assert.ok(first < 400, `first event after ${first} ms`);
});
test('a file that\'s cut off fails', async () => {
  for (const size of [5000, 900000]) assert.ok(await get(`/cut?size=${size}`).then((r) => r.status !== 200, () => true), String(size));
  assert.equal((await get('/file?size=10')).status, 200); // (and the server carries on)
});
test('a file isn\'t taken from the site much faster than the browser takes it', async () => {
  const http = require('http'), gone = new AbortController(); let got = 0; sent = 0;
  const req = http.request(`${server.base}/p/${tab.addressToken}/http/site.test/film`, { headers: { cookie: tab.cookie, 'sec-fetch-dest': 'video' }, agent: false, signal: gone.signal }, (res) => { res.on('error', () => {}); res.once('data', (d) => { got += d.length; res.pause(); }); });
  req.on('error', () => {}); req.end();
  await new Promise((r) => setTimeout(r, 4000)); gone.abort();
  assert.ok(got > 0); assert.ok(sent < 12e6, `${Math.round(sent / 1e6)} MB taken`); // (what the connections on the way hold by themselves is a few MB)
});
