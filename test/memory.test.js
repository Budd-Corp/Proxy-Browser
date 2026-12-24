'use strict';
// Password checks give their memory back (see the start of server.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { hashPassword, hashUsername } = require('../auth');
const { startServer } = require('./helpers');

test('failed sign-ins leave no memory behind', { skip: process.platform !== 'linux' || !process.execve }, async (t) => {
  const env = { USERNAME_HASH: hashUsername('mia'), PASSWORD_HASH: hashPassword('correct horse battery') };
  for (const k of ['A', 'B', 'C']) { env[`USERNAME_HASH_PROFILE_${k}`] = hashUsername('p' + k); env[`PASSWORD_HASH_PROFILE_${k}`] = env.PASSWORD_HASH; }
  const server = await startServer(env); t.after(() => server.stop());
  const mb = () => +/RssAnon:\s+(\d+)/.exec(fs.readFileSync(`/proc/${server.pid}/status`, 'utf8'))[1] / 1024;
  const before = mb();
  // (five from each address or name are let through before a lockout)
  for (let i = 0; i < 5; i++) assert.equal((await server.api('POST', '/login', { body: { username: 'nobody' + i, password: 'wrong' } })).status, 401);
  assert.ok(mb() - before < 40, `grew by ${Math.round(mb() - before)} MB`);
});
