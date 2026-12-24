'use strict';
// Markup, style sheets and character sets that pages get away with in a browser, and must here too.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createStream, rewriteHtmlText } = require('../htmlstream');
const { pageRewriter, rwM3u8 } = require('../lib/urls');
const { charsetOf, workerShim } = require('../lib/rewrite');
const { rewriteJsAsync } = require('../jsrewrite');
const { startServer, startInternet, open, request } = require('./helpers');

const T = 't'.repeat(49), P = `/p/${T}/https/site.test`, PAGE = 'https://site.test/dir/page', R = pageRewriter(T, PAGE);
const h = { base: PAGE, pageUrl: PAGE, urlByTag: { a: ['href'], img: ['src'], iframe: ['src'], form: ['action'] }, rewriter: (b) => pageRewriter(T, b), srcdoc: (x) => x, inject: () => '<!--ours-->' };
const part = { ...h, inject: null };

test('what a <noscript> leaves open ends with it', () => {
  for (const [from, to] of [['<noscript><iframe src=/f></noscript><a href=/x>', `<noscript><iframe src="${P}/f"></noscript><a href="${P}/x">`],
    ['<noscript><!-- </noscript><a href=/x>', `<noscript><!-- </noscript><a href="${P}/x">`], ['<noscript><img src="/a></noscript><a href=/x>', `<noscript><img src="/a></noscript><a href="${P}/x">`],
    ['<noscript><noscript><a href=/x></noscript>', `<noscript><noscript><a href="${P}/x"></noscript>`]]) assert.equal(rewriteHtmlText(from, part), to, from);
});
test('a long script in the head doesn\'t hold back the page after it', () => {
  for (const cut of [0, 1, 5, 8]) {
    const st = createStream(h), body = `var a="${'x'.repeat(3e5)}"`;
    st.write('<head><script>'); for (let i = 0; i < body.length; i += 16384) st.write(body.slice(i, i + 16384));
    assert.equal(st.ready, false);
    const end = '</script></head><body>'; st.write(end.slice(0, cut)); st.write(end.slice(cut)); assert.equal(st.ready, true, `cut at ${cut}`);
    assert.equal(st.take(), `<head><!--ours--><script>${body}${end}`);
  }
});
test('pages named to load ahead aren\'t, the browser would do it without the server', () => {
  assert.equal(rewriteHtmlText('<script type="speculationrules">{"prefetch":[{"urls":["https://b.test/"]}]}</script><p>', part), '<p>');
});
test('forms keep the character set their site expects', () => {
  const form = (html, o) => /<form[^>]*>/.exec(rewriteHtmlText(html, { ...part, ...o }))[0];
  assert.equal(form('<meta charset=Shift_JIS><form action=/s>'), `<form accept-charset="Shift_JIS" action="${P}/s">`);
  assert.equal(form('<meta http-equiv=content-type content="text/html; charset=euc-jp"><form action=/s>'), `<form accept-charset="euc-jp" action="${P}/s">`);
  assert.equal(rewriteHtmlText('<meta charset=windows-1251><script src=/a.js></script><script src=/b.js charset=utf-8></script><script>1</script>', { ...part, urlByTag: { script: ['src'] } }).match(/charset="?[\w-]+/g).join(), 'charset="windows-1251,charset=utf-8'); // (its scripts' files too)
  assert.equal(form('<form action=/s accept-charset=big5>', { charset: 'gbk' }), `<form action="${P}/s" accept-charset=big5>`);
  assert.equal(form('<meta charset=utf-8><form action=/s>'), `<form action="${P}/s">`);
});
test('character sets nobody names, or names wrongly', () => {
  const at = (ct, ...b) => charsetOf(ct, Buffer.concat(b.map((x) => (typeof x === 'string' ? Buffer.from(x) : Buffer.from(x)))));
  assert.equal(at('text/html', '<p>caf', [0xe9], '</p>'), 'windows-1252');
  assert.equal(at('text/html', '<p>café 日', [0xe6, 0x97]), 'utf-8'); // (cut inside a character)
  assert.equal(at('text/html; charset=iso-8859-1', [0xef, 0xbb, 0xbf], 'a'), 'utf-8');
  assert.equal(at('text/html; charset=none', '<meta charset=gbk>'), 'gbk');
  assert.equal(at('text/css', '@charset "shift_jis";a{}'), 'shift_jis');
});
test('addresses in CSS with escapes, and in image-set()', () => {
  for (const [from, to] of [['url("/a\\"b.png")', `url("${P}/a%22b.png")`], ['url(/a\\(1\\).png)', `url("${P}/a(1).png")`], ['url("https:\\/\\/site.test\\2f x")', `url("${P}/x")`],
    ['image-set("/a.png" 1x, url(/b.png) 2x, \'/c.png\' type("image/avif"))', `image-set("${P}/a.png" 1x, url(${P}/b.png) 2x, '${P}/c.png' type("image/avif"))`],
    ['@import "/x.css" layer(a);@namespace x url(http://a.test/);b{c:url(/d)}', `@import "${P}/x.css" layer(a);@namespace x url(http://a.test/);b{c:url(${P}/d)}`],
    ...['url("data:image/svg+xml,<svg a=\\"b\\">")', 'image-set(#a'].map((same) => [same, same])]) assert.equal(R.css(from), to, from);
  const t = Date.now(); for (const s of ['url(\\', 'image-set(', 'image-set("a" ', 'url("\\']) R.css(s.repeat(1e5)); R.css('url(' + ' '.repeat(2e5)); assert.ok(Date.now() - t < 2000);
});
test('playlists', () => {
  assert.equal(rwM3u8(T, '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="/k"\n#EXT-X-KEY:URI="skd://x"\n#EXT-X-BYTERANGE:5@0\nseg.ts\nhttps://b.test/s.ts\n', PAGE, 'https://o'),
    `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://o${P}/k"\n#EXT-X-KEY:URI="skd://x"\n#EXT-X-BYTERANGE:5@0\nhttps://o${P}/dir/seg.ts\nhttps://o/p/${T}/https/b.test/s.ts\n`);
});
test('a script that needs no change is given back from the cache too', async () => {
  const code = 'var some="location"'; for (let i = 0; i < 2; i++) assert.equal(await rewriteJsAsync(code), code);
});
test('what a worker asks for goes through the server', async () => {
  const asked = [], self = { location: new URL('https://pb.test/p/x'), Request, Headers, fetch: (i) => { asked.push(i.url || i); }, Worker: class { constructor(u) { asked.push(u); } }, EventSource: class { constructor(u) { asked.push(u); } } };
  self.Request = class extends Request { constructor(u, o) { super(typeof u === 'string' ? new URL(u, 'https://pb.test/').href : u, o); } };
  Object.defineProperty(self.Request.prototype, 'url', Object.getOwnPropertyDescriptor(Request.prototype, 'url'));
  vm.runInNewContext(workerShim(T, PAGE), { self, URL, Request: self.Request, Headers, console });
  const q = new self.Request('https://b.test/post', { method: 'POST', body: 'hello' });
  assert.equal(q.url, 'https://b.test/post'); assert.equal(await q.text(), 'hello');
  new self.EventSource('https://b.test/es'); new self.Worker('/w.js'); self.fetch('https://b.test/f');
  assert.deepEqual(asked, [`/p/${T}/https/b.test/es`, `/p/${T}w/https/site.test/w.js`, `/p/${T}/https/b.test/f`]);
});

// ---- through the server ----
let net, server, token;
before(async () => {
  net = await startInternet((req, res, url) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    if (url.host === 'many.test') return res.end('<iframe srcdoc="<a href=/x>"></iframe>'.repeat(1000));
    if (url.host === 'links.test') return res.end('<link '.repeat(40000));
    if (url.host === 'sjis.test') return res.end(Buffer.concat([Buffer.from('<html><head><meta charset=shift_jis></head><body>'), Buffer.from([0x93, 0xfa, 0x96, 0x7b]), Buffer.from('<form action=/s></form></body></html>')]));
    res.end('<html><head><script type="speculationrules">{"prefetch":[{"urls":["http://b.test/"]}]}</script></head><body background="http://b.test/bg.gif"><image src="http://b.test/i.gif">');
  });
  server = await startServer(); token = (await server.api('GET', '/state')).json.token;
  await server.api('POST', '/proxy', { token, body: { mode: 'proxy', type: 'http', host: '127.0.0.1', port: net.port } });
});
after(async () => { await server?.stop(); await net?.stop(); });
const page = async (host) => {
  const tab = await open(server, token, `http://${host}/`);
  return (await request(new URL(tab.to, server.base).href, { headers: { cookie: tab.cookie, 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' } })).text;
};
test('the same with every way of reading a page', async () => {
  for (const prefs of [{}, { streamPages: false }, { classicParser: true, streamPages: true }, { realAddress: true }]) {
    await server.api('POST', '/prefs', { token, body: { classicParser: false, realAddress: false, ...prefs } });
    const old = await page('old.test'), sjis = await page('sjis.test'), many = await page('many.test'), what = JSON.stringify(prefs);
    assert.ok(!/speculationrules/.test(old), what);
    for (const [, u] of old.matchAll(/(?:background|<image src)="([^"]+)"/g)) assert.match(u, /^\/p\/[^/]+\/http\/b\.test\//, what);
    assert.match(sjis, /日本/, what); assert.match(sjis, /<form[^>]* accept-charset="shift_jis"/i, what);
    assert.ok(many.length < 1e6 && (many.match(/https?\/many\.test\/x/g) || []).length === 1000, `${what} ${many.length}`);
  }
});
test('a page full of <link doesn\'t hold up the server while its icon is looked for', async () => {
  const t = Date.now(); assert.equal((await server.api('GET', '/favicon?url=http://links.test/', { token })).status, 404);
  assert.ok(Date.now() - t < 1500);
});
