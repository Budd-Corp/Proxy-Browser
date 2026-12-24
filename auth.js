'use strict';
// Password (scrypt) + TOTP (RFC 6238) verification and login rate limiting.
const crypto = require('crypto');
const net = require('net');
const { v6Groups } = require('./lib/addresses');

const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32, maxmem: 128 * 1024 * 1024 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password.normalize('NFKC'), salt, SCRYPT.keylen, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

// Usernames are hashed the same way but cheaper: every sign-in checks the typed name against everyone.
const SCRYPT_USER = { ...SCRYPT, N: 1 << 14 };
function hashUsername(name) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(name).normalize('NFKC').trim().toLowerCase(), salt, SCRYPT_USER.keylen, SCRYPT_USER);
  return ['scrypt', SCRYPT_USER.N, SCRYPT_USER.r, SCRYPT_USER.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

// Each check takes 16-32 MB while it runs. At most 2 run at once, however many threads there are (see
// server.js), so a burst of sign-ins can't use up a small server's memory. (More at once isn't faster either
// on a fraction of a CPU.)
const MAX_CHECKS = 2, waiting = [];
let checks = 0;
async function verifyPassword(password, stored) {
  if (checks < MAX_CHECKS) checks++; else await new Promise((r) => waiting.push(r)); // (handed the place of one that ends)
  try { return await checkPassword(password, stored); }
  finally { const next = waiting.shift(); if (next) next(); else checks--; }
}
function checkPassword(password, stored) {
  return new Promise((resolve) => {
    const parts = String(stored || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return resolve(false);
    const [, N, r, p, saltB64, hashB64] = parts;
    const expected = Buffer.from(hashB64, 'base64');
    crypto.scrypt(String(password || '').normalize('NFKC'), Buffer.from(saltB64, 'base64'), expected.length,
      { N: +N, r: +r, p: +p, maxmem: SCRYPT.maxmem }, (err, got) => {
        resolve(!err && got.length === expected.length && crypto.timingSafeEqual(got, expected));
      });
  });
}

// ---- TOTP ----
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, val = 0; const out = [];
  for (const c of clean) {
    const i = B32.indexOf(c);
    if (i < 0) throw new Error('Invalid base32 in TOTP secret');
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function totpAt(key, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1e6).padStart(6, '0');
}
// Blocks reuse of a code that already signed someone in, per secret (each profile has its own).
const lastTotpCounter = new Map();
function verifyTotp(code, secret) {
  code = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) return false;
  const key = base32Decode(secret);
  const now = Math.floor(Date.now() / 30000);
  for (const c of [now - 1, now, now + 1]) {
    const ok = crypto.timingSafeEqual(Buffer.from(totpAt(key, c)), Buffer.from(code));
    if (ok && c > (lastTotpCounter.get(secret) ?? -1)) { lastTotpCounter.set(secret, c); return true; }
  }
  return false;
}
function newTotpSecret() { return base32Encode(crypto.randomBytes(20)); }

// ---- Rate limiting: per-IP lockout that doubles each time, plus a global brake ----
// Keyed by IP and by typed username. Entries are forgotten a day after their last failure (once any
// lockout is over), and past MAX_ENTRIES the oldest unlocked ones go first, so a flood of failed
// sign-ins from many addresses can't grow this without limit.
const FORGET_MS = 24 * 3600 * 1000, MAX_ENTRIES = 10000;
const ipState = new Map();
// One IPv6 connection comes with 2^64 addresses, so they count as one: by their first half.
const ipKey = (k) => { const g = net.isIPv6(String(k)) && v6Groups(k); return !g || (!g[0] && g[5] === 0xffff) ? k : g.slice(0, 4).map((x) => x.toString(16)).join(':') + '::/64'; };
const isUser = (k) => String(k).startsWith('user:'); // (each try is counted by address and by name, and once in all)
const ALL_MS = 10 * 60 * 1000, ALL_MAX = 50;
let globalFails = [];
const recentFails = (now) => (globalFails = globalFails.filter((t) => now - t < ALL_MS));
// Where each person last signed in from. Tries on a name are counted for everywhere else together, but for each of
// these addresses by itself: otherwise anyone who knows a username could keep its owner out with wrong passwords.
// For the same reason these don't wait when many others fail. (Their own limit of 5 tries stays.)
const knownFrom = new Map(), KNOWN_MAX = 5; // name -> addresses, newest last
const isKnown = (name, ip) => !!knownFrom.get(name)?.includes(ipKey(ip));
const nameKey = (name, ip) => (isKnown(name, ip) ? `user:${name}@${ipKey(ip)}` : `user:${name}`);
function rememberAddress(name, ip) {
  ip = ipKey(ip); knownFrom.set(name, [...(knownFrom.get(name) || []).filter((x) => x !== ip), ip].slice(-KNOWN_MAX));
}
function loginBlocked(ip, known) {
  ip = ipKey(ip);
  const s = ipState.get(ip);
  const now = Date.now();
  if (s && s.until > now) return Math.ceil((s.until - now) / 1000);
  if (known) return 0;
  const all = recentFails(now); // many IPs failing at once: everyone waits until there are fewer
  if (all.length >= ALL_MAX) return Math.ceil((all[all.length - ALL_MAX] + ALL_MS - now) / 1000);
  return 0;
}
function loginFailed(ip) {
  ip = ipKey(ip);
  const now = Date.now();
  const s = ipState.get(ip) || { fails: 0, lockouts: 0, until: 0, last: 0 };
  s.fails++; s.last = now; if (!isUser(ip)) { globalFails.push(now); recentFails(now); }
  if (s.fails >= 5) {
    s.until = now + Math.min(15 * 60 * 1000 * 2 ** s.lockouts, 24 * 3600 * 1000);
    s.lockouts++; s.fails = 0;
  }
  ipState.delete(ip); ipState.set(ip, s); // newest last, for the size cap
  if (ipState.size > MAX_ENTRIES) {
    let drop = null;
    for (const [k, v] of ipState) { if (v.until <= now) { drop = k; break; } }
    ipState.delete(drop !== null ? drop : ipState.keys().next().value);
  }
}
function pruneLogins() {
  const now = Date.now();
  for (const [k, v] of ipState) if (v.until <= now && now - v.last > FORGET_MS) ipState.delete(k);
}
setInterval(pruneLogins, 10 * 60 * 1000).unref();
// Takes back the failure counted when the attempt began.
function loginSucceeded(ip) { ipState.delete(ipKey(ip)); if (!isUser(ip)) globalFails.pop(); }

module.exports = { hashPassword, hashUsername, verifyPassword, verifyTotp, newTotpSecret, base32Decode,
  loginBlocked, loginFailed, loginSucceeded, isKnown, nameKey, rememberAddress };
