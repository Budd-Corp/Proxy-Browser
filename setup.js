#!/usr/bin/env node
'use strict';
// Makes the secrets for Render's environment (Render → the server's service → Environment).
//   npm run setup                          you, the owner: USERNAME_HASH, PASSWORD_HASH, TOTP_SECRET
//   npm run setup -- --profile 1           a profile without 2FA: USERNAME_HASH_PROFILE_1,
//                                          PASSWORD_HASH_PROFILE_1, JAR_SECRET_PROFILE_1
//   npm run setup -- --profile 1 --2fa     the same, plus TOTP_SECRET_PROFILE_1
//   npm run setup -- --profile 1 --2fa-only   only a new TOTP_SECRET_PROFILE_1 (add 2FA later)
//   npm run setup -- --username-only       only a new USERNAME_HASH (add --profile 1 for a profile's)
//   --random                               generate the password for you
const readline = require('readline');
const crypto = require('crypto');
const QR = require('qrcode');
const { hashPassword, hashUsername, newTotpSecret } = require('./auth');

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const pi = args.indexOf('--profile');
const profile = pi >= 0 ? String(args[pi + 1] || '') : '';
if (pi >= 0 && !/^[A-Za-z0-9_]+$/.test(profile)) { console.error('Give the profile a number or name: --profile 1'); process.exit(1); }
const sfx = profile ? `_PROFILE_${profile}` : '';
const who = profile ? `profile ${profile}` : 'you (the owner)';

function ask(q, hidden) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (s) => { if (s.includes(q)) process.stdout.write(s); };
    rl.question(q, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a); });
  });
}
async function askUsername() {
  for (;;) {
    const u = (await ask(`Username for ${who}: `)).normalize('NFKC').trim().toLowerCase();
    if (u.length >= 2 && u.length <= 64) return u;
    console.log('Use 2–64 characters.');
  }
}
async function askPassword() {
  if (has('--random')) {
    const p = crypto.randomBytes(18).toString('base64url');
    console.log('\nGenerated password (save it in a password manager now):\n\n  ' + p + '\n');
    return p;
  }
  for (;;) {
    const p = await ask('Choose a password (at least 12 characters): ', true);
    if (p.length < 12) { console.log('Too short.'); continue; }
    if ((await ask('Repeat it: ', true)) !== p) { console.log('They did not match.'); continue; }
    return p;
  }
}
async function show2fa(label) {
  const secret = newTotpSecret();
  const uri = `otpauth://totp/${encodeURIComponent('Proxy Browser:' + label)}?secret=${secret}&issuer=Proxy%20Browser&algorithm=SHA1&digits=6&period=30`;
  console.log(`\nScan this with ${profile ? 'their' : 'your'} authenticator app (Google Authenticator, 1Password, Authy...),`);
  console.log('or type the key by hand: ' + secret + '\n');
  console.log(await QR.toString(uri, { type: 'terminal', small: true }));
  return secret;
}

(async () => {
  const out = [];
  if (has('--2fa-only')) {
    if (!profile) { console.error('--2fa-only is for profiles: npm run setup -- --profile 1 --2fa-only'); process.exit(1); }
    out.push(`TOTP_SECRET${sfx}=` + await show2fa(`profile ${profile}`));
  } else if (has('--username-only')) {
    out.push(`USERNAME_HASH${sfx}=` + hashUsername(await askUsername()));
  } else {
    const user = await askUsername();
    out.push(`USERNAME_HASH${sfx}=` + hashUsername(user));
    out.push(`PASSWORD_HASH${sfx}=` + hashPassword(await askPassword()));
    if (!profile || has('--2fa')) out.push(`TOTP_SECRET${sfx}=` + await show2fa(user));
    if (profile) out.push(`JAR_SECRET${sfx}=` + crypto.randomBytes(32).toString('base64url'));
  }
  console.log(`\nAdd ${out.length > 1 ? 'these' : 'this'} to Render → the server's service → Environment (replacing any old value), then save:\n`);
  console.log(out.join('\n') + '\n');
  if (profile && !out.some((l) => l.startsWith('TOTP_'))) console.log(`Without TOTP_SECRET${sfx} this profile signs in with its password alone.`);
  console.log('For a local run you can put these lines in a file named .env next to server.js.');
})();
