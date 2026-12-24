'use strict';
// Settings from the environment (and .env), and the ones the server refuses to start without.
const fs = require('fs');
const path = require('path');
const auth = require('../auth');

const ROOT = path.join(__dirname, '..');
try { if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env')); } catch {}

const PORT = +process.env.PORT || 8080;
const APP_PORT = +process.env.APP_PORT || PORT + 1; // local only: the app is served on this second port
const PASSWORD_HASH = process.env.PASSWORD_HASH || '';
const TOTP_SECRET = process.env.TOTP_SECRET || '';
const ON_RENDER = !!process.env.RENDER;
const ALLOW_DIRECT = process.env.ALLOW_DIRECT !== 'false';
const IDLE_MS = (+process.env.SESSION_IDLE_MINUTES || 30) * 60e3;
const MAX_MS = (+process.env.SESSION_MAX_HOURS || 12) * 3600e3;
const LOCAL_ONLY = !PASSWORD_HASH;
const APP_ORIGIN = (process.env.APP_ORIGIN || `http://127.0.0.1:${APP_PORT}`).replace(/\/+$/, '');

if (ON_RENDER && (!PASSWORD_HASH || !TOTP_SECRET)) {
  console.error('Refusing to start: PASSWORD_HASH and TOTP_SECRET must both be set on a public server. Run `npm run setup`.');
  process.exit(1);
}
if (ON_RENDER && !process.env.APP_ORIGIN) {
  console.error('Refusing to start: set APP_ORIGIN to the address of the app (the static site).');
  process.exit(1);
}
if (TOTP_SECRET) auth.base32Decode(TOTP_SECRET); // throws early on a bad secret
if (LOCAL_ONLY) console.warn('No PASSWORD_HASH set: only requests from this computer (localhost) are accepted.');

module.exports = { ROOT, PORT, APP_PORT, PASSWORD_HASH, TOTP_SECRET, ON_RENDER, ALLOW_DIRECT, IDLE_MS, MAX_MS, LOCAL_ONLY, APP_ORIGIN };
