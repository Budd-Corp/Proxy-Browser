'use strict';
// Opening a site from the app, and the sealed cookie copy the browser keeps.
const crypto = require('crypto');
const express = require('express');
const { APP_ORIGIN } = require('./config');
const { rand, OWNER, BOOT, jarChanged, jarEmpty, JAR_SECRET, jarKey, sealJar, openJar } = require('./people');
const { sessions, launches, alive, readCookie, setBrowseCookie, browseSession } = require('./sessions');
const { toProxy } = require('./urls');

// Every site shares this server's origin, so sites' own storage (localStorage, IndexedDB, service
// workers, cache) in a browser is shared too. When a different person opens sites in the same
// browser, that storage is wiped first, so nobody sees what the last person's sites kept
// (Discord keeps its login token there, for one). A cookie remembers whose it was.
const ownerCookieName = (req) => (req.secure ? '__Host-pb_u' : 'pb_u');
const whoTag = (uid) => crypto.createHmac('sha256', JAR_SECRET || BOOT).update('pb-owner:' + uid).digest('base64url').slice(0, 22);
const setOwnerCookie = (req, res, value) => res.append('Set-Cookie', [`${ownerCookieName(req)}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=31536000'].concat(req.secure ? ['Secure'] : []).join('; '));
// This browser's site storage is wiped the next time it opens a site, even if the server has restarted by then.
const wipeNext = (req, res, s) => setOwnerCookie(req, res, `${whoTag(s.uid)}.wipe.${s.base}`);
function openLaunch(req, res) {
  const code = String(req.query.c || ''), l = launches.get(code); launches.delete(code);
  const s = l && l.exp > Date.now() ? alive(sessions.get(l.sid)) : null;
  res.set('Cache-Control', 'no-store');
  if (!s) {
    // A site may ask Chrome for more details about the browser (Critical-CH: Cloudflare's check does). Chrome then
    // starts the visit over, from here, so the browser that just used this code gets to where it led once more.
    const b = browseSession(req), again = b && b.opened && b.opened.code === code && b.opened.until > Date.now();
    return res.redirect(302, again ? b.opened.dest : APP_ORIGIN + '/');
  }
  setBrowseCookie(req, res, s.cookieKey);
  res.set('Referrer-Policy', 'no-referrer');
  const tag = whoTag(s.uid);
  const [wasTag, wasWipes, wasBase] = readCookie(req, ownerCookieName(req)).split('.');
  // No cookie yet: this browser was used before profiles existed, so its storage is the owner's.
  const switched = wasTag ? wasTag !== tag : s.uid !== OWNER;
  // Cleared since this browser last opened a site. (wipes: when that was. The app knows it after a restart too.)
  s.u.wipes = Math.max(s.u.wipes, l.cleared);
  const cleared = !switched && (wasWipes === 'wipe' || s.u.wipes > (+wasWipes || 0));
  const wipe = switched || cleared;
  // Keep this browser's address token, so its cached files are found again; a wipe starts a new one.
  if (wipe) s.base = rand();
  else if (!s.launched && /^[A-Za-z0-9_-]{43}$/.test(wasBase || '')) s.base = wasBase;
  s.launched = true; s.bases.add(s.base);
  const dest = l.url ? toProxy(s.token, l.url) : APP_ORIGIN + '/';
  s.opened = { code, dest, until: Date.now() + 60e3 };
  const now = `${tag}.${Math.max(s.u.wipes, switched ? 0 : +wasWipes || 0)}.${s.base}`;
  if (`${wasTag}.${wasWipes}.${wasBase}` !== now) setOwnerCookie(req, res, now);
  if (wipe) res.set('Clear-Site-Data', '"cache", "storage"');
  const restore = !wipe && !!jarKey(s.uid) && jarEmpty(s.u) && !s.u.cleared;
  if (!wipe && !restore) return res.redirect(302, dest);
  // A page (not a redirect) so the wipe happens before the site loads; after a restart it also
  // hands back the sealed cookie copy this browser kept.
  const nonce = rand(16);
  res.set('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'`);
  res.type('html').send(`<!DOCTYPE html><meta charset="utf-8"><title>Opening…</title><script nonce="${nonce}">
(async function(){var d=${JSON.stringify(dest).replace(/</g, '\\u003c')};${restore ? `try{var b=localStorage.getItem('__pb_jar');
if(b)await fetch('/__pb/jar',{method:'POST',body:b,headers:{'content-type':'text/plain'}});}catch(e){}` : ''}location.replace(d)})();</script>`);
}
// Restore the sealed jar into an empty one (after a restart), or fetch a new sealed copy.
const restoreJar = [(req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const s = browseSession(req);
  if (!s || !jarKey(s.uid)) return res.sendStatus(401); // before the body is read
  req.pb = s; next();
}, express.text({ limit: '4mb', type: () => true }), (req, res) => {
  const s = req.pb;
  if (jarEmpty(s.u) && !s.u.cleared) { const j = openJar(s.uid, req.body); if (j) { s.u.jar = j; jarChanged(s.u); } }
  res.sendStatus(204);
}];
function sealedJar(req, res) {
  const s = browseSession(req); res.set('Cache-Control', 'no-store');
  if (!s || !jarKey(s.uid)) return res.sendStatus(401);
  const v = `${BOOT}.${s.uid === OWNER ? '' : s.uid.slice(2, 8)}.${s.u.ver}`;
  if (req.query.v === v) return res.sendStatus(204);
  res.json({ v, blob: sealJar(s.uid, s.u) });
}

function mountLaunch(app) {
  app.get('/__pb/launch', openLaunch);
  app.post('/__pb/jar', restoreJar);
  app.get('/__pb/jar', sealedJar);
}

module.exports = { mountLaunch, wipeNext };
