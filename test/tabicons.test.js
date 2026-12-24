'use strict';
// Tab icons: drawn by the server, named in the page from the start, at addresses that work without cookies.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { startServer, startInternet, open, request } = require('./helpers');
const { withGlobe, fromIco } = require('../lib/tabicons');

const side = (b) => b.readUInt32BE(16);
// A one-color PNG, and the same as a 32-bit bitmap in an .ico.
function png(w, h = w, claim = w) {
  const rows = Buffer.alloc((w * 4 + 1) * h, 200); for (let y = 0; y < h; y++) rows[y * (w * 4 + 1)] = 0;
  const part = (n, d) => { const b = Buffer.concat([Buffer.alloc(4), Buffer.from(n), d, Buffer.alloc(4)]); b.writeUInt32BE(d.length); b.writeUInt32BE(zlib.crc32(b.subarray(4, -4)), b.length - 4); return b; };
  const head = Buffer.alloc(13); head.writeUInt32BE(claim, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', zlib.deflateSync(rows)), part('IEND', Buffer.alloc(0))]);
}
function ico(n) {
  const head = Buffer.alloc(22), dib = Buffer.alloc(40), px = Buffer.alloc(n * n * 4), mask = Buffer.alloc(Math.ceil(n / 32) * 4 * n);
  head[2] = 1; head[4] = 1; head[6] = head[7] = n; head.writeUInt16LE(32, 12); head.writeUInt32LE(40 + px.length + mask.length, 14); head.writeUInt32LE(22, 18);
  dib.writeUInt32LE(40, 0); dib.writeInt32LE(n, 4); dib.writeInt32LE(n * 2, 8); dib.writeUInt16LE(1, 12); dib.writeUInt16LE(32, 14);
  for (let i = 0; i < px.length; i += 4) px.set([30, 20, 10, 255], i);
  return Buffer.concat([head, dib, px, mask]);
}

let net, server, token;
before(async () => {
  net = await startInternet((req, res, url) => {
    const send = (type, body) => { res.writeHead(200, { 'content-type': type }); res.end(body); };
    if (url.pathname === '/icon.png' || (url.pathname === '/favicon.ico' && url.host === 'ico.test')) return send('image/png', png(32));
    if (url.pathname.startsWith('/favicon')) { res.writeHead(404); return res.end('no'); }
    send('text/html', `<!doctype html><html><head><title>t</title>${url.host === 'link.test' ? '<link rel="shortcut icon" href="/icon.png?a=1&amp;b=2">' : ''}</head><body>x</body></html>`);
  });
  server = await startServer(); token = (await server.api('GET', '/state')).json.token;
  await server.api('POST', '/proxy', { token, body: { mode: 'proxy', type: 'http', host: '127.0.0.1', port: net.port } });
});
after(async () => { await server?.stop(); await net?.stop(); });

const page = async (host, dest = 'document') => {
  const tab = await open(server, token, `http://${host}/`);
  return (await request(new URL(tab.to, server.base).href, { headers: { cookie: tab.cookie, 'sec-fetch-dest': dest, 'sec-fetch-mode': 'navigate' } })).text;
};
const icons = (html) => [...html.matchAll(/<link[^>]*icon[^>]*href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));

test('a page names its icon with the globe from the start, and it loads without cookies', async () => {
  for (const mode of [false, true]) {
    await server.api('POST', '/prefs', { token, body: { classicParser: mode } });
    const [own, theirs] = icons(await page('link.test'));
    assert.equal(new URL(own, server.base).searchParams.get('u'), 'http://link.test/favicon.ico');
    assert.equal(new URL(theirs, server.base).searchParams.get('u'), 'http://link.test/icon.png?a=1&b=2');
    const r = await request(server.base + theirs);
    assert.equal(r.status, 200); assert.equal(r.headers['content-type'], 'image/png'); assert.equal(side(r.buf), 128);
    assert.equal(side((await request(server.base + theirs + '&x=1')).buf), 32); // the site's own
  }
  await server.api('POST', '/prefs', { token, body: { classicParser: false } });
});
test('sites that name no icon each have their own address; without any icon it\'s a globe alone', async () => {
  const [a] = icons(await page('ico.test')), [b] = icons(await page('none.test'));
  assert.notEqual(a.split('?')[0], b.split('?')[0]);
  assert.equal(side((await request(server.base + a)).buf), 128);
  const none = await request(server.base + b);
  assert.equal(side(none.buf), 96); assert.equal(none.headers['cache-control'], 'no-store');
});
test('only addresses the server signed are fetched, and frames get no icon', async () => {
  const [a] = icons(await page('ico.test')), asked = net.seen.length;
  assert.equal((await request(server.base + a.replace('ico.test', 'other.test'))).status, 404);
  assert.equal((await request(server.base + a.replace(/i\/[^/]+/, 'i/x'))).status, 404);
  assert.equal((await request(server.base + a.split('?')[0])).status, 404);
  assert.equal(net.seen.length, asked);
  assert.deepEqual(icons(await page('ico.test', 'iframe')), []);
});
test('draws on the common kinds, and leaves what it can\'t or shouldn\'t draw', async () => {
  const svg = (s) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${s}</svg>`);
  assert.equal(side(await withGlobe(png(16), 'image/png')), 128);
  assert.equal(side(await withGlobe(ico(48), 'image/x-icon')), 128);
  assert.equal(side(fromIco(ico(48))), 48);
  assert.equal(side(await withGlobe(svg('<rect width="10" height="10"/>'), 'image/svg+xml')), 128);
  assert.equal(await withGlobe(png(1, 1, 30000), 'image/png'), null); // says it's enormous
  assert.equal(await withGlobe(svg('<use href="#a"/>'.repeat(21)), 'image/svg+xml'), null);
  assert.equal(await withGlobe(Buffer.from('RIFF....WEBP'), 'image/webp'), null);
  assert.equal(await withGlobe(ico(48).subarray(0, 30), 'image/x-icon'), null);
});
