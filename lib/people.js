'use strict';
// Who can sign in (the owner and profiles), and what each keeps between sign-ins: cookies and settings.
const crypto = require('crypto');
const { CookieJar } = require('tough-cookie');
const auth = require('../auth');
const { PASSWORD_HASH, TOTP_SECRET, ON_RENDER } = require('./config');

const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');

// Everything that belongs to a person rather than to one sign-in: site cookies and settings.
// You (the owner, from PASSWORD_HASH/TOTP_SECRET) are "owner"; each profile has a random id, so a
// deleted profile's cookies never come back for a new one with the same name. Nothing here is
// shared between people.
const OWNER = 'owner';
const users = new Map(); // uid -> { jar, ver, prefs }
// The search engines to choose from (their addresses are in chrome-ui.js). DuckDuckGo doesn't answer
// Render's addresses (see searchDown in sitefixes.js), so there it starts as Bing.
const ENGINES = ['ddg', 'google', 'bing', 'brave', 'ecosia', 'kagi', 'startpage', 'qwant', 'yahoo', 'yandex', 'mojeek'];
const defaultBookmarks = () => [
  ON_RENDER ? { title: 'Bing', url: 'https://www.bing.com/' } : { title: 'DuckDuckGo', url: 'https://duckduckgo.com/' }, { title: 'Check my IP', url: 'https://ipinfo.io/' },
  { title: 'X', url: 'https://x.com/' }, { title: 'Instagram', url: 'https://www.instagram.com/' },
  { title: 'Discord', url: 'https://discord.com/app' }, { title: 'Wikipedia', url: 'https://en.wikipedia.org/' }];
const defaultPrefs = () => ({ webrtcMask: true, impersonate: true, impersonateSkip: ['x.com', 'twitter.com'],
  homeButton: true, lockBar: false, searchEngine: ON_RENDER ? 'bing' : 'ddg', ddgLite: false, starButton: true, favicons: true, reduceTransparency: false, bookmarks: defaultBookmarks(), barReset: 0,
  realAddress: false, realAddressSites: [], classicParser: false, streamPages: true, freshDns: false, blockAds: true });
function userState(uid) {
  let u = users.get(uid);
  // cleared: "Clear site cookies" was used, so the browser's old sealed copy must not come back.
  // wipes: how many times since the server started, so each browser wipes its site storage once.
  if (!u) { u = { jar: new CookieJar(), ver: 0, changed: 0, prefs: defaultPrefs(), cleared: false, wipes: 0, touched: false }; users.set(uid, u); }
  return u;
}
// Site cookies outlive the 30-minute session, so signing in again doesn't log you out of every site
// (and sites don't see a brand-new browser each time).
const BOOT = rand(6);
// changed: when the jar last changed, always later than the time before (pages compare it).
const jarChanged = (u) => { u.ver++; u.changed = Math.max(Date.now(), u.changed + 1); };
function jarSet(s, cookie, url, opts) { try { s.u.jar.setCookieSync(cookie, url, { ignoreError: true, ...opts }); jarChanged(s.u); return true; } catch { return false; } }
// The cookies to send with a request. Working them out takes longer than most small files do, and nearly all
// cookies count for their whole site (Path=/), so the answer is kept for the site's other addresses until any
// cookie changes or one of these runs out (looked at again each minute anyway).
function cookiesFor(u, url) {
  const now = Date.now();
  if (!u.sent || u.sent.ver !== u.ver || u.sent.size > 500) u.sent = Object.assign(new Map(), { ver: u.ver });
  const hit = u.sent.get(url.origin); if (hit && hit.until > now) return hit.text;
  const all = u.jar.getCookiesSync(url.href, { allPaths: true, sort: true });
  if (!all.every((c) => c.path === '/')) return u.jar.getCookieStringSync(url.href);
  const text = all.map((c) => c.cookieString()).join('; ');
  u.sent.set(url.origin, { text, until: all.reduce((t, c) => Math.min(t, c.expiryTime() ?? t), now + 60e3) });
  return text;
}
const jarEmpty = (u) => !u.jar.serializeSync().cookies.length;

// The jar also survives restarts (Render's free plan sleeps and forgets everything): the server
// encrypts it with a key derived from its own secrets and the browser keeps the sealed copy.
// Pages can read that copy but can't open it. Each person's copy has its own key, so one person's
// copy can't be opened as anyone else's.
const JAR_SECRET = process.env.JAR_SECRET || (PASSWORD_HASH || TOTP_SECRET ? `${PASSWORD_HASH}|${TOTP_SECRET}` : '');
const jarKeys = new Map();
function jarKey(uid) {
  if (!jarKeys.has(uid)) {
    const secret = uid === OWNER ? JAR_SECRET : (profileById.get(uid) || {}).jarSecret;
    jarKeys.set(uid, secret ? Buffer.from(crypto.hkdfSync('sha256', secret, 'proxy-browser-jar', 'v1', 32)) : null);
  }
  return jarKeys.get(uid);
}
const JAR_MAX_AGE = 30 * 24 * 3600e3;
function sealJar(uid, u) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', jarKey(uid), iv);
  const ct = Buffer.concat([c.update(JSON.stringify({ t: Date.now(), j: u.jar.serializeSync() })), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url');
}
function openJar(uid, blob) {
  try {
    const b = Buffer.from(String(blob), 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', jarKey(uid), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    const o = JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
    if (!(Date.now() - o.t < JAR_MAX_AGE)) return null;
    return CookieJar.deserializeSync(o.j);
  } catch { return null; }
}

// ---------------- usernames and profiles ----------------
// Everyone signs in with a username. The owner's is USERNAME_HASH (or "owner" until that's set).
// Profiles are other people, each set in Render's environment with the same suffix:
//   USERNAME_HASH_PROFILE_1, PASSWORD_HASH_PROFILE_1, JAR_SECRET_PROFILE_1 and, once you give it
//   2FA, TOTP_SECRET_PROFILE_1 (then _2, _3... or any other suffix). `npm run setup -- --profile 1`
//   makes them. A profile without TOTP_SECRET_PROFILE_x signs in with its password alone.
// Usernames are stored only as scrypt hashes too, so the environment doesn't say who uses it.
const USERNAME_HASH = process.env.USERNAME_HASH || '';
const normUser = (v) => String(v || '').normalize('NFKC').trim().toLowerCase().slice(0, 128);
const profiles = []; // { uid, key, userHash, passHash, totp, jarSecret }
const profileById = new Map();
for (const [k, v] of Object.entries(process.env)) {
  const m = /^PASSWORD_HASH_PROFILE_([A-Za-z0-9_]+)$/.exec(k);
  if (!m || !v) continue;
  const key = m[1];
  const userHash = process.env[`USERNAME_HASH_PROFILE_${key}`] || '';
  const totp = process.env[`TOTP_SECRET_PROFILE_${key}`] || '';
  if (!userHash) { console.error(`Profile ${key}: USERNAME_HASH_PROFILE_${key} is missing, so it can't sign in.`); continue; }
  try { if (totp) auth.base32Decode(totp); }
  catch { console.error(`Profile ${key}: TOTP_SECRET_PROFILE_${key} isn't a valid 2FA secret, so it can't sign in.`); continue; }
  const jarSecret = process.env[`JAR_SECRET_PROFILE_${key}`] || `${v}|${totp}`;
  // The id follows the username, so a new person in the same slot never gets the last one's cookies.
  const p = { uid: 'p:' + crypto.createHash('sha256').update(userHash).digest('base64url').slice(0, 16), key, userHash, passHash: v, totp, jarSecret };
  profiles.push(p); profileById.set(p.uid, p);
}
for (const p of profiles) console.log(`Profile ${p.key}: ${p.totp ? 'password + 2FA' : 'password only (no TOTP_SECRET_PROFILE_' + p.key + ')'}`);
// Wrong usernames are checked against this, so they take as long as right ones. It's the hash of a
// random password nobody kept (so nothing matches it), fixed so startup skips an 80 ms hash.
// If the settings it was made with (the first four $-fields) ever stop matching, make one as before.
const FIXED_DUMMY = 'scrypt$32768$8$1$0+TE8SBL6M31VkNRysXOhw==$TprlZjFEMlr7li+9of7dWUEY4hB5XaiDEZXN87L7xFY=';
const costOf = (h) => String(h).split('$').slice(0, 4).join('$');
const DUMMY_HASH = profiles.every((p) => costOf(p.passHash) === costOf(FIXED_DUMMY)) ? FIXED_DUMMY : auth.hashPassword(rand());
async function userMatches(name, hash) {
  if (hash) return auth.verifyPassword(name, hash);
  const typed = Buffer.from(name), owner = Buffer.from(OWNER);
  return typed.length === owner.length && crypto.timingSafeEqual(typed, owner);
}

module.exports = { rand, OWNER, ENGINES, userState, BOOT, jarChanged, jarSet, cookiesFor, jarEmpty, JAR_SECRET, jarKey, profileById, sealJar, openJar, profiles,
  USERNAME_HASH, normUser, DUMMY_HASH, userMatches };
