'use strict';
// Many requests to one site at the same moment (a page with 40 files): they share one connection, as in a
// browser, instead of each making its own. Asked of a real HTTP/2 server on this computer.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http2 = require('http2');
const { execFileSync } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-burst-')), at = (f) => path.join(dir, f);
let skip = false, server, plain, conns = 0, asked = [], fetchVia, base, base1;
try {
  const ssl = (...a) => execFileSync('openssl', a, { stdio: 'ignore', cwd: dir }), key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
  fs.writeFileSync(at('ext'), 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n');
  ssl('req', '-x509', ...key, '-keyout', 'ca.key', '-out', 'ca', '-days', '2', '-subj', '/CN=test');
  ssl('req', ...key, '-keyout', 'key', '-out', 'csr', '-subj', '/CN=localhost');
  ssl('x509', '-req', '-in', 'csr', '-CA', 'ca', '-CAkey', 'ca.key', '-set_serial', '1', '-out', 'cert', '-days', '2', '-extfile', 'ext');
  process.env.SSL_CERT_FILE = at('ca'); // (what's trusted: this test's own certificates, and no others)
  process.env.NO_PROXY = process.env.no_proxy = 'localhost'; // (it never leaves this computer)
  if (!require('../lib/outbound').Impit) skip = 'impit isn\'t installed';
} catch { skip = 'openssl isn\'t installed'; }

before(async () => {
  if (skip) return;
  ({ fetchVia } = require('../lib/outbound'));
  // (The server never connects to its own computer; this says "localhost" was looked up and found fine.)
  require('../lib/addresses').dnsChecks.set('localhost', { exp: Infinity, p: Promise.resolve([{ address: '127.0.0.1', family: 4 }]) });
  const answer = (q, r) => { asked.push(q.url); setTimeout(() => { r.writeHead(200, { 'content-type': 'text/plain' }); r.end('x'.repeat(2000)); }, q.url === '/slow' ? 1500 : 20); };
  const opts = { key: fs.readFileSync(at('key')), cert: fs.readFileSync(at('cert')) };
  server = http2.createSecureServer(opts, answer); plain = require('https').createServer({ ...opts, ALPNProtocols: ['http/1.1'] }, answer);
  for (const s of [server, plain]) { s.on('secureConnection', () => conns++); await new Promise((r) => s.listen(0, '127.0.0.1', r)); }
  base = `https://localhost:${server.address().port}`; base1 = `https://localhost:${plain.address().port}`;
});
after(() => { server?.close(); plain?.close(); plain?.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); setImmediate(() => process.exit()); });

const person = () => { conns = 0; asked = []; return { proxy: { mode: 'direct' }, agents: {}, u: { prefs: { impersonate: true, impersonateSkip: [] } } }; };
const UA = { chrome: 'Chrome/158.0.0.0 Safari/537.36', firefox: 'Firefox/158.0', safari: 'Version/19.0 Safari/605.1.15' };
const get = async (s, url, { ua = UA.chrome, signal } = {}) => {
  const r = await fetchVia(s, new URL(url), { method: 'GET', headers: { 'user-agent': ua }, body: null, signal }); let n = 0;
  for await (const c of r) n += c.length; return n;
};
const many = (n, f) => Promise.all(Array.from({ length: n }, (_, i) => f(i)));

test('40 requests at once share one connection', { skip }, async () => {
  for (const [name, ua] of Object.entries(UA)) {
    const s = person(); assert.deepEqual([...new Set(await many(40, (i) => get(s, `${base}/${i}`, { ua })))], [2000], name);
    assert.equal(conns, 1, `${name}: ${conns} connections`);
  }
});
test('a slow first answer doesn\'t hold up the others', { skip }, async () => {
  const s = person(), t = Date.now(), slow = get(s, `${base}/slow`);
  await many(20, (i) => get(s, `${base}/${i}`));
  assert.ok(Date.now() - t < 1200, `${Date.now() - t} ms`); assert.equal(conns, 1); assert.equal(await slow, 2000);
});
test('a site that only speaks HTTP/1.1 gets its connections, and only the first burst waits', { skip }, async () => {
  const s = person(), t = Date.now(), slow = get(s, `${base1}/slow`);
  await many(10, (i) => get(s, `${base1}/${i}`)); assert.ok(Date.now() - t < 1200, `${Date.now() - t} ms`);
  const t2 = Date.now(); await many(10, (i) => get(s, `${base1}/${i}`)); assert.ok(Date.now() - t2 < 250, `${Date.now() - t2} ms`);
  await slow;
});
test('a request whose browser leaves while it waits its turn is never sent', { skip }, async () => {
  const s = person(), slow = get(s, `${base}/slow`), ac = new AbortController();
  const waiting = get(s, `${base}/left`, { signal: ac.signal }); setTimeout(() => ac.abort(), 50);
  await assert.rejects(waiting, { code: 'EGONE' }); await slow; assert.deepEqual(asked, ['/slow']);
});
