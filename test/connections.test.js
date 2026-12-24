'use strict';
// Connections that die without a word: the sites on them must not stay unreachable.
const test = require('node:test');
const assert = require('node:assert/strict');

// A stand-in for impit: each client is one connection, which can be dead (it never answers) or closing
// (everything on it fails with that error).
const made = []; let allClosing = null;
class Impit {
  constructor() { this.dead = false; this.closing = allClosing; this.asked = []; made.push(this); }
  fetch(url, { method, signal }) {
    this.asked.push(method);
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      if (this.closing) return void setTimeout(() => reject(this.closing), 10);
      if (!this.dead) setTimeout(() => resolve(new Response('ok', { status: 200 })), 10);
    });
  }
}
require.cache[require.resolve('impit')] = { id: 'impit', loaded: true, exports: { Impit } };
const { fetchVia } = require('../lib/outbound');

const person = () => ({ proxy: { mode: 'proxy', type: 'http', host: 'proxy.test', port: 1 }, agents: {}, u: { prefs: { impersonate: true, impersonateSkip: [] } } });
const url = new URL('https://site.test/a'), other = new URL('https://other.test/');
const ask = (s, method = 'GET', to = url) => fetchVia(s, to, { method, headers: {}, body: null }).then((r) => r.statusCode, (e) => e.code);
// Runs the clock until the request is done; gives the answer and how long it took.
async function run(t, p) {
  let out; p.then((v) => { out = v; });
  for (let ms = 0; ms <= 40000; ms += 10) { for (let i = 0; i < 8; i++) await null; await new Promise(setImmediate); if (out !== undefined) return [out, ms]; t.mock.timers.tick(10); }
  assert.fail('no answer');
}
const start = (t) => { made.length = 0; allClosing = null; t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1e12 }); return person(); };

test('requests to a site share a connection, and each site has its own', async (t) => {
  const s = start(t);
  for (let i = 0; i < 3; i++) assert.equal((await run(t, ask(s)))[0], 200);
  await run(t, ask(s, 'GET', other));
  assert.deepEqual(made.map((c) => c.asked.length), [3, 1]);
});
test('a page on a dead connection loads on a new one', async (t) => {
  const s = start(t);
  await run(t, ask(s)); t.mock.timers.tick(10000); made[0].dead = true;
  const [status, ms] = await run(t, ask(s));
  assert.equal(status, 200); assert.ok(ms < 5000, `${ms} ms`);
  assert.ok((await run(t, ask(s)))[1] < 100); assert.equal(made.length, 2);
});
test('a form on a dead connection isn\'t sent twice, and the next request works', async (t) => {
  const s = start(t);
  await run(t, ask(s)); t.mock.timers.tick(10000); made[0].dead = true;
  const post = ask(s, 'POST');
  for (let i = 0; i < 450; i++) { t.mock.timers.tick(10); await new Promise(setImmediate); }
  assert.ok((await run(t, ask(s)))[1] < 100);
  assert.equal((await run(t, post))[0], 'ETIMEDOUT');
  assert.deepEqual(made.map((c) => c.asked), [['GET', 'POST'], ['GET']]);
});
test('a connection quiet for long isn\'t trusted with a form', async (t) => {
  const s = start(t);
  await run(t, ask(s)); t.mock.timers.tick(40000); made[0].dead = true;
  const [status, ms] = await run(t, ask(s, 'POST'));
  assert.equal(status, 200); assert.ok(ms < 100);
});
test('a slow answer isn\'t asked for twice while the site is talking', async (t) => {
  const s = start(t);
  await run(t, ask(s)); made[0].dead = true;
  const slow = ask(s); // sent right after an answer, like a page waiting for news
  assert.equal((await run(t, slow))[0], 'ETIMEDOUT');
  assert.deepEqual(made.map((c) => c.asked.length), [2, 0]);
});
// What impit says when a site closes a connection with requests on it, resets it, or turns a request away unread.
const CLOSED = Object.assign(new Error('Remote protocol error occurred.'), { name: 'RemoteProtocolError' });
const inside = (what) => Object.assign(new Error(`The internal HTTP library has thrown an error:\nreqwest::Error {\n kind: Request, source: hyper_util::client::legacy::Error(\n SendRequest,\n hyper::Error(\n ${what}`), { name: 'HTTPError' });
const RESET = inside('Io, Os { code: 104, kind: ConnectionReset, message: "Connection reset by peer" }'), REFUSED = inside('Http2, Error { kind: Reset( StreamId( 17, ), REFUSED_STREAM, Remote, ) }');
test('requests on a connection that\'s being closed all load on one new one', async (t) => {
  for (const why of [CLOSED, RESET, REFUSED]) {
    const s = start(t); await run(t, ask(s)); made[0].closing = why;
    const [all] = await run(t, Promise.all([1, 2, 3, 4, 5, 6].map(() => ask(s))));
    assert.deepEqual(all, [200, 200, 200, 200, 200, 200]); assert.deepEqual(made.map((c) => c.asked.length), [7, 6]);
    t.mock.timers.reset();
  }
});
test('a form is only sent again if it was turned away unread', async (t) => {
  const s = start(t); await run(t, ask(s)); made[0].closing = CLOSED;
  assert.equal((await run(t, ask(s, 'POST')))[0], 'EIMPIT'); assert.equal(made.length, 1);
  made[0].closing = REFUSED;
  assert.equal((await run(t, ask(s, 'POST')))[0], 200); assert.equal(made.length, 2);
});
test('a site that keeps closing connections is given up on', async (t) => {
  const s = start(t); allClosing = CLOSED;
  const [code, ms] = await run(t, ask(s)); assert.equal(code, 'EIMPIT'); assert.ok(ms < 1000, `${ms} ms`);
  assert.deepEqual(made.map((c) => c.asked.length), [1, 1, 1]);
});
