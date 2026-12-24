'use strict';
// Moving site logins to a new address (lib/move.js).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { request, startServer, startInternet, open } = require('./helpers');

const FROM = 'https://old.example', TO = 'https://new.example';
const DOC = { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' };
let net, was, now, name = 'old';
// Every site sets a login cookie that says which server asked for it, and echoes nothing else.
const site = (req, res, url) => {
  const set = { '/login': [`sid=${name}; Path=/; HttpOnly`, `only_${name}=1; Path=/`, 'gone=1; Path=/; Max-Age=1'] }[url.pathname];
  res.writeHead(200, { 'content-type': 'text/html', ...(set ? { 'set-cookie': set } : {}) }); res.end('<!DOCTYPE html><html><head></head><body></body></html>');
};
const person = async (server) => {
  const token = (await server.api('GET', '/state')).json.token;
  await server.api('POST', '/proxy', { token, body: { mode: 'proxy', type: 'http', host: '127.0.0.1', port: net.port } });
  await server.api('POST', '/prefs', { token, body: { impersonate: false } });
  const p = { ...await open(server, token, 'http://start.test/'), server, token };
  p.visit = async (host, path = '/') => { await request(`${server.base}/p/${p.addressToken}/http/${host}${path}`, { headers: { cookie: p.cookie, ...DOC } }); return net.last(`http://${host}${path}`).headers.cookie || ''; };
  p.jar = async () => JSON.parse((await request(server.base + '/__pb/jar', { headers: { cookie: p.cookie } })).text).blob;
  p.move = (body, cookie = p.cookie) => request(server.base + '/__pb/move', { method: 'POST', body, headers: { cookie } });
  return p;
};
before(async () => {
  net = await startInternet(site);
  [was, now] = await Promise.all([startServer({ JAR_SECRET: 'same', MOVE_TO: TO + '/' }), startServer({ JAR_SECRET: 'same', MOVE_FROM: FROM })]);
});
after(async () => { await Promise.all([was?.stop(), now?.stop()]); await net?.stop(); });

test('the old logins replace the new ones for the same site, and other sites keep theirs', async () => {
  const a = await person(was); await a.visit('both.test', '/login'); await a.visit('old-only.test', '/login');
  name = 'new';
  const b = await person(now); await b.visit('both.test', '/login'); await b.visit('new-only.test', '/login');
  await new Promise((r) => setTimeout(r, 1100)); // the short-lived cookie runs out, so it isn't counted or moved
  const r = await b.move(await a.jar());
  assert.equal(r.status, 200); assert.deepEqual(JSON.parse(r.text), { sites: 2 });
  assert.deepEqual((await b.visit('both.test')).split('; ').sort(), ['only_old=1', 'sid=old']);
  assert.match(await b.visit('old-only.test'), /sid=old/); assert.match(await b.visit('new-only.test'), /sid=new/);
});
test('refused: signed out, or a copy that doesn\'t open (which changes nothing)', async () => {
  const b = await person(now), before = await b.visit('new-only.test');
  assert.equal((await b.move('x', '')).status, 401);
  assert.equal((await b.move('x')).status, 400);
  const other = await startServer({ JAR_SECRET: 'different' });
  try { const c = await person(other); await c.visit('new-only.test', '/login'); assert.equal((await b.move(await c.jar())).status, 400); } finally { await other.stop(); }
  assert.equal(await b.visit('new-only.test'), before);
});
test('the pages name only the address in the settings, can\'t be framed, and are off without it', async () => {
  const b = await person(now);
  const send = await request(was.base + '/__pb/move'), take = await request(now.base + '/__pb/move', { headers: { cookie: b.cookie } });
  assert.ok(send.text.includes(`to="${TO}"`)); assert.ok(take.text.includes(`from="${FROM}"`));
  for (const r of [send, take]) assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal((await request(now.base + '/__pb/move')).status, 401);
  assert.equal((await request(was.base + '/__pb/move', { method: 'POST', body: 'x' })).status, 404); // (the old one takes nothing)
  const plain = await startServer();
  try { assert.equal((await request(plain.base + '/__pb/move')).status, 404); } finally { await plain.stop(); }
});
