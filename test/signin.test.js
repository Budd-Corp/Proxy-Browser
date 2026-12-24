'use strict';
// Signing in with a password, 2FA and profiles, and the settings the server refuses to start with.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { hashPassword, hashUsername, newTotpSecret, base32Decode } = require('../auth');
const { startServer, request } = require('./helpers');

const totp = (secret) => {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(msg).digest(), o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
};

test('sign-in', async (t) => {
  const TOTP_SECRET = newTotpSecret();
  const server = await startServer({ USERNAME_HASH: hashUsername('mia'), PASSWORD_HASH: hashPassword('correct horse battery'), TOTP_SECRET,
    USERNAME_HASH_PROFILE_T1: hashUsername('guest'), PASSWORD_HASH_PROFILE_T1: hashPassword('guest password') });
  t.after(() => server.stop());
  const login = (username, password, code) => server.api('POST', '/login', { body: { username, password, code } });

  assert.match(server.log(), /Profile T1: password only/);
  assert.deepEqual((await server.api('GET', '/state')).json, { authed: false, needsTotp: true });

  const code = totp(TOTP_SECRET);
  const ok = await login(' Mia ', 'correct horse battery', code);
  assert.equal(ok.status, 200); assert.equal(ok.json.owner, true);
  assert.equal((await login('mia', 'correct horse battery', code)).status, 401, 'a code works once');

  const guest = await login('guest', 'guest password');
  assert.equal(guest.status, 200); assert.equal(guest.json.owner, false); assert.match(guest.json.profile, /^p:/);
  // each person has their own settings
  await server.api('POST', '/prefs', { token: guest.json.token, body: { lockBar: true } });
  assert.equal((await server.api('GET', '/state', { token: ok.json.token })).json.prefs.lockBar, false);

  assert.equal((await server.api('POST', '/logout', { token: guest.json.token })).status, 200);
  assert.equal((await server.api('POST', '/prefs', { token: guest.json.token, body: {} })).status, 401);

  for (let i = 0; i < 5; i++) assert.equal((await login(i % 2 ? 'mia' : 'nobody', 'wrong', '000000')).status, 401);
  assert.equal((await login('guest', 'guest password')).status, 429, 'locked out after five failures');
  assert.equal((await request(server.base + '/')).status, 200);
});

test('a public server refuses to start without its secrets', async () => {
  await assert.rejects(startServer({ RENDER: '1' }), /PASSWORD_HASH and TOTP_SECRET must both be set/);
  await assert.rejects(startServer({ RENDER: '1', PASSWORD_HASH: 'x', TOTP_SECRET: 'MFRGGZDF' }), /set APP_ORIGIN/);
});
