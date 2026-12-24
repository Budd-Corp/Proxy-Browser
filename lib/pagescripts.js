'use strict';
// Serves the scripts that run in pages (public/assets/inject.js and chrome-ui.js).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ROOT } = require('./config');

// The page scripts are kept in memory and linked with a hash of their content (?v=...). The browser
// keeps that version for a year, so a page doesn't wait on a check with this server before running
// them. A file edited on disk is picked up (with a new hash) on its next use; any other ?v= (or
// none) is served the current file, re-checked each time as before.
// Lines that are only a comment aren't sent: they're a quarter of inject.js, which every page and frame reads.
// Text inside `...` keeps its lines as they are.
function slim(js) {
  let inText = false;
  return js.replace(/^\/\*[\s\S]*?\*\/\s*/, '').split('\n').filter((line) => {
    const skip = !inText && /^\s*\/\//.test(line);
    if (!skip && (line.match(/`/g) || []).length % 2) inText = !inText;
    return !skip;
  }).join('\n');
}
function pageScript(name) {
  const file = path.join(ROOT, 'public', 'assets', name);
  let cur = null;
  const get = () => {
    let st = null; try { st = fs.statSync(file); } catch {}
    if (!cur || (st && (st.mtimeMs !== cur.mtimeMs || st.size !== cur.size))) {
      const buf = Buffer.from(slim(fs.readFileSync(file, 'utf8'))), v = crypto.createHash('sha256').update(buf).digest('base64url').slice(0, 12);
      cur = { mtimeMs: st && st.mtimeMs, size: st && st.size, buf, v, url: `/__pb/${name}?v=${v}` };
    }
    return cur;
  };
  get();
  const serve = (req, res) => {
    const a = get();
    res.set({ 'Content-Type': 'application/javascript; charset=UTF-8', 'X-Content-Type-Options': 'nosniff',
      'Cache-Control': req.query.v === a.v ? 'public, max-age=31536000, immutable' : 'no-cache' });
    res.send(a.buf);
  };
  return { url: () => get().url, mount: (app) => app.get(`/__pb/${name}`, serve) };
}
const inject = pageScript('inject.js');
// The toolbar and settings panel: one script shared by proxied pages, error pages and the app's start page.
const chrome = pageScript('chrome-ui.js');
const injectSrc = inject.url, chromeSrc = chrome.url;
function mountPageScripts(app) { inject.mount(app); chrome.mount(app); }

module.exports = { slim, injectSrc, chromeSrc, mountPageScripts };
