'use strict';
// Opening sites: the app's API, launching, page rewriting, requests from pages, WebSockets.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const vm = require('vm');
const zlib = require('zlib');
const { request, startServer, startInternet, open } = require('./helpers');

const PAGE = `<!DOCTYPE html><html><head><title>Fixture</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'">
<link rel="stylesheet" href="/style.css" integrity="sha384-abc">
<style>body{background:url(/bg.png)}</style>
</head><body>
<a id="abs" href="http://other.test/x?a=1">x</a><a id="rel" href="sub/page">y</a><a id="blank" href="/z" target="_blank">z</a>
<a id="mail" href="mailto:a@b.test">m</a>
<img src="//cdn.test/i.png" srcset="/a.png 1x,/b.png 2x"><form id="f"></form>
<iframe srcdoc="&lt;a href='http://inner.test/q'&gt;q&lt;/a&gt;"></iframe>
<p style="background:url('/p.png')">Grüße</p></body></html>`;
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
let releaseSlow; // lets /slow finish

function site(req, res, url) {
  const send = (type, body, headers = {}) => { res.writeHead(200, { 'content-type': type, ...headers }); res.end(body); };
  switch (url.pathname) {
    case '/': return send('text/html; charset=utf-8', PAGE, { 'set-cookie': ['sid=abc; Path=/; HttpOnly', 'seen=1; Path=/'], 'content-security-policy': "default-src 'none'", etag: '"1"' });
    case '/gzip': return send('text/html; charset=utf-8', zlib.gzipSync(PAGE), { 'content-encoding': 'gzip' });
    case '/latin': return send('text/html; charset=iso-8859-1', Buffer.from('<!DOCTYPE html><html><head></head><body>Gr\u00fc\u00dfe</body></html>', 'latin1'));
    case '/slow': {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.write('<!DOCTYPE html><html><head><title>Slow</title></head><body><a href="/first">1</a>' + ' '.repeat(5000));
      releaseSlow = () => res.end('<a href="/second">2</a></body></html>'); return;
    }
    case '/module': return send('text/html; charset=utf-8', '<!DOCTYPE html><html><head><script type="module" src="/m.js"></script></head><body>' + ' '.repeat(90000) + '<img src="http://late.test/i.png"></body></html>');
    case '/ownmap': return send('text/html; charset=utf-8', '<!DOCTYPE html><html><head><script type="importmap">{"imports":{"lib":"/lib.js"}}</script><script type="module" src="/m.js"></script></head><body></body></html>');
    case '/latebase': return send('text/html; charset=utf-8', '<!DOCTYPE html><html><head></head><body><a href="x">1</a><base href="/dir/"></body></html>');
    case '/late': return setTimeout(() => send('image/png', Buffer.alloc(3e6)), 300);
    case '/pic': return send('image/png', PNG, { 'content-length': PNG.length });
    case '/data.gz': { const b = zlib.gzipSync('{"a":1}'.repeat(99)); return send('application/json', b, { 'content-encoding': 'gzip', 'content-length': b.length }); }
    case '/style.css': return send('text/css', '@import "/more.css";a{background:url("http://cdn.test/c.png")}');
    case '/video.m3u8': return send('application/vnd.apple.mpegurl', '#EXTM3U\n#EXT-X-MAP:URI="/init.mp4"\n/seg1.ts\n');
    case '/worker.js': return send('text/javascript', 'self.onmessage=function(){};');
    case '/script.js': return send('text/javascript', 'var h=location.hostname;');
    case '/moved': res.writeHead(302, { location: 'http://other.test/there?x=1' }); return res.end();
    case '/noframe': return send('text/html', '<html><head></head><body>no</body></html>', { 'x-frame-options': 'DENY' });
    case '/api/hop': res.writeHead(302, { location: '/api/echo?hop', 'set-cookie': 'hop=1; Path=/' }); return res.end();
    case '/api/echo': return send('application/json', '{"ok":true}', { 'set-cookie': 'csrf=t0k; Path=/' });
    case '/favicon.ico': return send('image/png', PNG);
    default: res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('nope');
  }
}
function socketSite(req, socket) {
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: fixture\r\nSet-Cookie: ws=1\r\n\r\n');
  socket.on('data', (d) => socket.write('echo:' + d)); socket.on('error', () => {});
}

let net, server, token, tab;
const DOC = { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' };
const at = (rest, t = tab.addressToken) => `/p/${t}/http/${rest}`;
const get = (path, headers = {}, more = {}) => request(server.base + path, { headers: { cookie: tab.cookie, ...headers }, ...more });
const prefs = async (body) => { const r = await server.api('POST', '/prefs', { token, body }); assert.equal(r.status, 200); return r.json.prefs; };
const throughFixture = (s, t) => s.api('POST', '/proxy', { token: t, body: { mode: 'proxy', type: 'http', host: '127.0.0.1', port: net.port } });
// A settings change that alters rewriting also changes the address token, so the tab is reopened.
const reopen = async () => { tab = await open(server, token, 'http://site.test/', tab.cookie); };

before(async () => {
  net = await startInternet(site, socketSite);
  server = await startServer({ JAR_SECRET: 'test-only' });
  token = (await server.api('GET', '/state')).json.token;
  assert.equal((await throughFixture(server, token)).status, 200);
  await prefs({ impersonate: false });
  tab = await open(server, token, 'http://site.test/');
});
after(async () => { await server?.stop(); await net?.stop(); });

describe('the app and its API', () => {
  test('serves the app on its own port and nothing at unknown addresses', async () => {
    assert.match((await request(server.appOrigin + '/')).text, /<title>/i);
    assert.equal((await request(server.appOrigin + '/config.js')).text, `window.PB_API="${server.base}";`);
    assert.match((await request(server.base + '/')).text, /Sites open here after you sign in/);
    assert.equal((await request(server.base + '/nothing-here')).status, 404);
  });
  test('answers only the app\'s origin, and needs a token', async () => {
    assert.equal((await server.api('GET', '/state', { headers: { origin: 'http://evil.test' } })).status, 403);
    assert.equal((await server.api('POST', '/prefs', { body: {} })).status, 401);
    assert.equal((await server.api('POST', '/prefs', { token: 'x'.repeat(43), body: {} })).status, 401);
  });
  test('checks settings and never returns the proxy password', async () => {
    const set = (body) => server.api('POST', '/proxy', { token, body });
    assert.equal((await set({ mode: 'proxy', type: 'ftp', host: 'a.test', port: 1 })).status, 400);
    assert.equal((await set({ mode: 'proxy', type: 'http', host: 'a.test', port: 70000 })).status, 400);
    const r = await set({ mode: 'proxy', type: 'http', host: 'a.test', port: 1, user: 'u', pass: 'hunter2' });
    assert.equal(r.json.proxy.hasPass, true); assert.doesNotMatch(r.text, /hunter2/);
    await throughFixture(server, token);
    assert.equal((await server.api('POST', '/prefs', { token, body: { bookmarks: [{ title: 'x', url: 'javascript:1' }] } })).status, 400);
    assert.deepEqual((await prefs({ impersonateSkip: ['https://www.X.com/home', 'not a site'] })).impersonateSkip, ['www.x.com']);
    assert.equal((await prefs({ searchEngine: 'bing' })).searchEngine, 'bing');
    assert.equal((await prefs({ searchEngine: 'nonsense' })).searchEngine, 'bing');
    assert.equal((await prefs({ searchEngine: 'ddg' })).searchEngine, 'ddg');
  });
  test('finds a site\'s icon and checks its bytes', async () => {
    const r = await server.api('GET', '/favicon?url=' + encodeURIComponent('http://site.test/'), { token });
    assert.equal(r.status, 200); assert.equal(r.headers['content-type'], 'image/png'); assert.deepEqual(r.buf, PNG);
  });
  test('the page scripts are served and cached by version', async () => {
    const page = (await get(tab.to, DOC)).text;
    for (const name of ['inject.js', 'chrome-ui.js']) {
      new vm.Script((await request(`${server.base}/__pb/${name}`)).text); // parses
      const src = new RegExp(`/__pb/${name.replace('.', '\\.')}\\?v=[\\w-]+`).exec(page)[0];
      assert.match((await request(server.base + src)).headers['cache-control'], /immutable/);
      assert.equal((await request(`${server.base}/__pb/${name}`)).headers['cache-control'], 'no-cache');
    }
  });
});

// What must hold for the page however it's rewritten.
function checkPage(html, t, frame) {
  const p = `/p/${t}/http/`;
  assert.match(html, frame ? /<head><meta charset="utf-8"><script>window\.__PB=/ : /<head><meta charset="utf-8"><link rel="icon" href="\/__pb\/i\/[^"]+"><script>window\.__PB=/);
  for (const part of [`href="${p}other.test/x?a=1"`, `href="${p}site.test/sub/page"`, 'href="mailto:a@b.test"', `src="${p}cdn.test/i.png"`,
    `srcset="${p}site.test/a.png 1x, ${p}site.test/b.png 2x"`, `href="${p}site.test/style.css"`, `url(${p}site.test/bg.png)`, `${p}inner.test/q`,
    `${p}site.test/p.png`, `action="${p}site.test/`, `target="${frame ? '_blank' : '_self'}"`, 'type="importmap"', 'Grüße']) assert.ok(html.includes(part), `missing from the page: ${part}\n${html}`);
  assert.doesNotMatch(html, /integrity=|http-equiv="Content-Security-Policy"/i); // (in a frame, the page script settles a link for a new tab)
}

describe('pages', () => {
  test('a launch sets a cookie scripts can\'t read and opens the site; its code works once', async () => {
    assert.equal(tab.to, at('site.test/'));
    assert.ok(tab.res.headers['set-cookie'].every((c) => /HttpOnly/.test(c)));
    const { go } = (await server.api('POST', '/launch', { token, body: { url: 'http://site.test/' } })).json;
    assert.match((await request(go)).text, /\/p\/[\w-]+\/http\/site\.test\//);
    assert.equal((await request(go)).headers.location, server.appOrigin + '/');
    // (Except for the browser that used it: Chrome starts over from here when a site asks for more details, as Cloudflare's check does.)
    assert.equal((await request(go, { headers: { cookie: tab.cookie } })).headers.location, at('site.test/'));
    assert.equal((await request(go.slice(0, -1) + '_', { headers: { cookie: tab.cookie } })).headers.location, server.appOrigin + '/');
  });
  for (const [name, set] of [['streamed', { streamPages: true }], ['whole', { streamPages: false }], ['classic parser', { classicParser: true }]]) {
    test(`rewrites a page (${name})`, async () => {
      await prefs(set);
      try {
        for (const path of ['site.test/', 'site.test/gzip']) {
          const r = await get(at(path), DOC);
          assert.equal(r.status, 200);
          checkPage(path.endsWith('gzip') ? r.text.replaceAll('site.test/gzip', 'site.test/') : r.text, tab.addressToken);
          assert.match(r.text, /__PBK=/); assert.match(r.text, /chrome-ui\.js/);
          assert.match(r.headers['content-security-policy'], /^default-src 'self'/); assert.equal(r.headers['cache-control'], 'private, no-cache');
          assert.equal(r.headers['set-cookie'], undefined);
        }
        assert.match((await get(at('site.test/latin'), DOC)).text, /Grüße/);
      } finally { await prefs({ streamPages: true, classicParser: false }); }
    });
  }
  test('sends the top of a slow page before the rest arrives', async () => {
    let early = '';
    const r = await get(at('site.test/slow'), DOC, { onData: (t) => { if (!early && t.includes('site.test/first')) { early = t; releaseSlow(); } } });
    assert.ok(early.includes('__PB=') && !early.includes('site.test/second')); assert.ok(r.text.includes('site.test/second'));
  });
  test('the import map names every host on a page with modules, and takes in the page\'s own', async () => {
    const maps = (html) => [...html.matchAll(/<script type="importmap">(.*?)<\/script>/g)].map((m) => JSON.parse(m[1]).imports);
    const [map, ...more] = maps((await get(at('site.test/module'), DOC)).text);
    assert.equal(more.length, 0); assert.equal(map['http://late.test/'], at('late.test/')); assert.equal(map['http://site.test/'], at('site.test/'));
    const own = maps((await get(at('site.test/ownmap'), DOC)).text);
    assert.equal(own.length, 1); assert.equal(own[0].lib, at('site.test/lib.js'));
  });
  test('a <base> after the links it applies to still applies', async () => assert.ok((await get(at('site.test/latebase'), DOC)).text.includes(`href="${at('site.test/dir/x')}"`)));
  test('leaving before a file has arrived is nothing special', async () => {
    const had = server.log().length;
    await assert.rejects(get(at('site.test/late'), { 'sec-fetch-dest': 'image' }, { signal: AbortSignal.timeout(100) }));
    await new Promise((r) => setTimeout(r, 500));
    assert.doesNotMatch(server.log().slice(had), /Error/); assert.equal((await get(at('site.test/'), DOC)).status, 200);
  });
  test('a frame gets no toolbar or key, a refused frame stays refused', async () => {
    const frame = { 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate', referer: server.base + at('other.test/') };
    const r = await get(at('site.test/'), frame);
    checkPage(r.text, tab.addressToken, true); assert.doesNotMatch(r.text, /__PBK=|chrome-ui\.js/);
    assert.match((await get(at('site.test/noframe'), frame)).text, /refused to connect/);
  });
  test('a fragment a script fetches only gets its links rewritten', async () => {
    const r = await get(at('site.test/'), { 'sec-fetch-dest': 'empty' });
    assert.ok(r.text.includes(at('other.test/x?a=1'))); assert.match(r.text, /^<!DOCTYPE html><html><head><title>/);
  });
  test('works with Browser Impersonation on', async (t) => {
    if (!(await server.api('GET', '/state', { token })).json.canImpersonate) return t.skip('impit isn\'t installed');
    await prefs({ impersonate: true });
    try {
      const r = await get(at('site.test/'), DOC);
      checkPage(r.text, tab.addressToken); assert.match(net.last('site.test/').headers['user-agent'], /Chrome\/\d+/);
      const pic = await get(at('site.test/pic'), { 'sec-fetch-dest': 'image' }); assert.equal(pic.headers['content-length'], String(PNG.length));
      const data = await get(at('site.test/data.gz'), { 'sec-fetch-dest': 'empty' }); // (unpacked on the server: the length it came with no longer fits)
      assert.equal(data.text, '{"a":1}'.repeat(99)); assert.equal(data.headers['content-length'], String(data.text.length));
    } finally { await prefs({ impersonate: false }); }
  });
});

describe('files and requests from pages', () => {
  test('style sheets, playlists, workers and redirects', async () => {
    const css = await get(at('site.test/style.css'), { 'sec-fetch-dest': 'style' });
    assert.equal(css.text, `@import "${at('site.test/more.css')}";a{background:url("${at('cdn.test/c.png')}")}`);
    const m3u8 = await get(at('site.test/video.m3u8'), { 'sec-fetch-dest': 'empty' });
    assert.equal(m3u8.text, `#EXTM3U\n#EXT-X-MAP:URI="${server.base}${at('site.test/init.mp4')}"\n${server.base}${at('site.test/seg1.ts')}\n`);
    const worker = await get(at('site.test/worker.js', tab.addressToken + 'w'), { 'sec-fetch-dest': 'worker' });
    assert.ok(worker.text.includes(`PRE="/p/${tab.addressToken}/"`) && worker.text.endsWith('self.onmessage=function(){};'));
    new Function(worker.text); // still parses
    assert.equal((await get(at('site.test/moved'), DOC)).headers.location, at('other.test/there?x=1'));
  });
  test('scripts see the site\'s address only where that\'s switched on', async () => {
    const script = () => get(at('site.test/script.js'), { 'sec-fetch-dest': 'script', referer: server.base + at('site.test/') });
    assert.equal((await script()).text, 'var h=location.hostname;');
    const before = tab.addressToken;
    await prefs({ realAddressSites: ['site.test'] }); await reopen();
    try { assert.notEqual(tab.addressToken, before); assert.match((await script()).text, /__pb\$/); }
    finally { await prefs({ realAddressSites: [] }); await reopen(); }
    assert.equal(tab.addressToken, before);
  });
  test('a request to a page\'s real path reaches the right site, body unchanged, without your IP', async () => {
    await get(at('site.test/'), DOC);
    const body = zlib.deflateSync('signals');
    const r = await get('/api/echo?q=1', { referer: server.base + at('site.test/'), origin: server.base, 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'same-origin',
      'content-encoding': 'deflate', 'content-length': body.length, 'x-real-ip': '9.9.9.9', 'x-custom': 'from 127.0.0.1' }, { method: 'POST', body });
    assert.equal(r.text, '{"ok":true}'); assert.equal(r.headers['cache-control'], 'no-cache');
    const got = net.last('/api/echo');
    assert.equal(got.url, 'http://site.test/api/echo?q=1'); assert.deepEqual(got.body, body);
    assert.equal(got.headers.origin, 'http://site.test'); assert.equal(got.headers.referer, 'http://site.test/');
    assert.match(got.headers.cookie, /sid=abc/); assert.doesNotMatch(got.headers.cookie, /pb_/);
    assert.equal(got.headers['x-real-ip'], undefined); assert.equal(got.headers['x-custom'], undefined);
    assert.match(decodeURIComponent(r.headers['x-pb-cookie']), /csrf=t0k/);
  });
  test('a cookie set by a redirect is told with the reply it leads to', async () => {
    const h = { referer: server.base + at('site.test/'), 'sec-fetch-dest': 'empty' }, to = (await get(at('site.test/api/hop'), h)).headers.location;
    const told = async () => JSON.parse(decodeURIComponent((await get(to, h)).headers['x-pb-cookie'])).n;
    assert.deepEqual(await told(), ['csrf', 'hop']); assert.deepEqual(await told(), ['csrf']); // (once)
  });
  test('reloading a real path looks up the tab\'s site first', async () => {
    await get(`/p/${tab.addressToken}/__top`, { 'content-type': 'application/json' }, { method: 'POST', body: '{"url":"http://site.test/a"}' });
    const r = await get('/inbox', DOC);
    assert.match(r.text, /__pb_tab/); assert.match(r.text, /"g":"http:\/\/site\.test"/);
  });
  test('a page sets and reads cookies for its own site only', async () => {
    const referer = server.base + at('site.test/');
    const set = (url, cookie) => get(`/p/${tab.addressToken}/__cookie`, { referer, 'content-type': 'application/json' }, { method: 'POST', body: JSON.stringify({ url, cookie }) });
    assert.equal((await set('http://site.test/', 'fromjs=1; path=/')).status, 204);
    assert.equal((await set('http://other.test/', 'bad=1')).status, 403);
    const r = JSON.parse((await get(`/p/${tab.addressToken}/__cookie?url=${encodeURIComponent('http://site.test/')}`, { referer })).text);
    assert.match(r.c, /fromjs=1/); assert.doesNotMatch(r.c, /sid=/); // sid is HttpOnly
    const several = (list) => get(`/p/${tab.addressToken}/__cookie`, { referer, 'content-type': 'application/json' }, { method: 'POST', body: JSON.stringify({ list }) });
    assert.equal((await several([{ url: 'http://site.test/', cookie: 'one=1; path=/' }, { url: 'http://site.test/', cookie: 'two=2; path=/' }])).status, 204);
    assert.equal((await several([{ url: 'http://other.test/', cookie: 'bad=1' }, { url: 'http://site.test/', cookie: 'three=3; path=/' }])).status, 403);
    for (const host of ['site.test', 'other.test']) await get(at(host + '/api/echo'), { referer, 'sec-fetch-dest': 'empty' });
    assert.match(net.last('http://site.test/api/echo').headers.cookie, /one=1.*two=2.*three=3/);
    assert.doesNotMatch(net.last('http://other.test/api/echo').headers.cookie || '', /bad=/);
    const top = await get(`/p/${tab.addressToken}/__top`, { 'content-type': 'application/json' }, { method: 'POST', body: '{"url":"http://site.test/a"}' });
    assert.equal(top.status, 204);
  });
  test('cookies a script just set come along with its requests, and count once', async () => {
    const referer = server.base + at('site.test/'), one = (id, cookie, url = 'http://site.test/') => ({ id, url, cookie });
    const ask = async (host, list) => { await get(at(host + '/api/echo'), { referer, 'sec-fetch-dest': 'empty', ...(list ? { 'x-pb-cookies': encodeURIComponent(JSON.stringify(list)) } : {}) }); return net.last(`http://${host}/api/echo`).headers; };
    const send = (list) => get(`/p/${tab.addressToken}/__cookie`, { referer, 'content-type': 'application/json' }, { method: 'POST', body: JSON.stringify({ list }) });
    let h = await ask('site.test', [one('r.1', 'step=1; path=/'), one('r.2', 'step=2; path=/')]);
    assert.match(h.cookie, /step=2/); assert.equal(h['x-pb-cookies'], undefined);
    assert.equal((await send([one('r.1', 'step=1; path=/'), one('r.2', 'step=2; path=/')])).status, 204); // the late copy
    assert.match((await ask('site.test')).cookie, /step=2/);
    await send([one('r.3', 'step=3; path=/')]);
    assert.match((await ask('site.test', [one('r.2', 'step=2; path=/'), one('r.3', 'step=3; path=/')])).cookie, /step=3/);
    assert.doesNotMatch((await ask('other.test', [one('r.4', 'sneaky=1', 'http://other.test/')])).cookie || '', /sneaky/); // not the page's site
    assert.equal((await get(at('site.test/api/echo'), { referer, 'sec-fetch-dest': 'empty', 'x-pb-cookies': '%7Bnot json' })).status, 200);
  });
  test('the on-page settings need the page\'s key', async () => {
    const key = /__PBK="([^"]+)"/.exec((await get(tab.to, DOC)).text)[1];
    const r = await get('/__pb/ui/state', { 'x-pb-ui': key });
    assert.equal(r.status, 200); assert.equal(JSON.parse(r.text).token, undefined);
    assert.equal((await get('/__pb/ui/state', { 'x-pb-ui': 'x'.repeat(key.length) })).status, 401);
    assert.equal((await get('/__pb/ui/state', { 'x-pb-ui': key, origin: 'http://evil.test' })).status, 403);
  });
});

describe('what is refused', () => {
  test('an address without its cookie', async () => {
    assert.equal((await request(server.base + tab.to)).status, 401);
    assert.equal((await get('/p/short', {})).status, 400);
  });
  test('private addresses in direct mode, with impersonation on and off', async () => {
    await server.api('POST', '/proxy', { token, body: { mode: 'direct' } });
    try {
      for (const impersonate of [false, true]) {
        await prefs({ impersonate });
        for (const host of [`127.0.0.1:${net.port}`, `localhost:${net.port}`, '169.254.169.254', '[::ffff:7f00:1]', '10.0.0.1']) {
          const r = await get(at(host + '/'), DOC);
          assert.equal(r.status, 502, host); assert.match(r.text, /private network/, host);
        }
      }
    } finally { await prefs({ impersonate: false }); await throughFixture(server, token); }
  });
});

describe('WebSockets', () => {
  const connect = (cookie) => new Promise((resolve, reject) => {
    const req = http.request(server.base + at('site.test/socket'), { agent: false, headers: { cookie, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'a2V5', 'sec-websocket-version': '13' } });
    req.on('upgrade', (res, socket) => resolve({ res, socket })); req.on('response', (res) => { res.resume(); resolve({ res }); }); req.on('error', reject); req.end();
  });
  test('are passed through both ways', async () => {
    await get(at('site.test/'), DOC);
    const { res, socket } = await connect(tab.cookie);
    assert.equal(res.statusCode, 101); assert.equal(res.headers['set-cookie'], undefined);
    const back = new Promise((r) => socket.once('data', (d) => r(String(d))));
    socket.write('hello'); assert.equal(await back, 'echo:hello'); socket.destroy();
    const got = net.seen.filter((x) => x.method === 'WS').pop();
    assert.equal(got.headers.origin, 'http://site.test'); assert.match(got.headers.cookie, /sid=abc/);
  });
  test('need the session', async () => assert.equal((await connect('')).res.statusCode, 401));
});

test('site cookies survive a restart, sealed, and clearing them wipes the browser too', async () => {
  await get(at('site.test/'), DOC);
  const { blob } = JSON.parse((await get('/__pb/jar')).text);
  assert.doesNotMatch(Buffer.from(blob, 'base64url').toString('latin1'), /sid|abc;/);
  const second = await startServer({ JAR_SECRET: 'test-only' });
  try {
    const t = (await second.api('GET', '/state')).json.token;
    await throughFixture(second, t); await second.api('POST', '/prefs', { token: t, body: { impersonate: false } });
    const fresh = await open(second, t, 'http://site.test/api/echo');
    assert.match(fresh.res.text, /__pb_jar/); // the page that hands the copy back
    assert.equal((await request(second.base + '/__pb/jar', { method: 'POST', body: blob, headers: { cookie: fresh.cookie } })).status, 204);
    await request(second.base + fresh.to, { headers: { cookie: fresh.cookie, ...DOC } });
    assert.match(net.last('/api/echo').headers.cookie, /sid=abc/);
    await second.api('POST', '/clear-cookies', { token: t });
    assert.match((await open(second, t, 'http://site.test/', fresh.cookie)).res.headers['clear-site-data'], /storage/);
  } finally { await second.stop(); }
});
