'use strict';
// Site icons for the favorites on the start page.
const { blockedTarget } = require('./addresses');
const { fetchVia, decoded, CHROME_MAJOR } = require('./outbound');

// The server fetches each icon itself, over the person's own connection (never a third-party icon
// service, which would learn every site they favorite). The app gets only image bytes, and shows them
// from a blob: URL. Only real images are passed on, and the type comes from the bytes, not from what
// the site says. SVG is allowed because it's shown through <img> (no scripts run there); it's also
// sent with a CSP that forbids everything, so opening it directly runs nothing either.
const FAV_MAX = 100 * 1024, FAV_PAGE_MAX = 256 * 1024, FAV_MS = 9000;
const favCache = new Map(); // origin -> { type, buf } or { none: true }, with exp; oldest dropped past 200
const favBusy = new Map();  // origin -> promise (one lookup at a time per site)
function sniffImage(b) {
  if (b.length < 4) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.slice(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  if (b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return 'image/x-icon';
  if (b.length > 12 && b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (b.length > 12 && b.slice(4, 8).toString('latin1') === 'ftyp' && /avif|avis/.test(b.slice(8, 12).toString('latin1'))) return 'image/avif';
  const head = b.slice(0, 600).toString('utf8');
  if (/<svg[\s>]/i.test(head) && !/<!DOCTYPE\s+html/i.test(head)) return 'image/svg+xml';
  return null;
}
// Reads at most `limit` bytes of a response (stops there instead of failing, so a big page still gives its head).
function readCapped(res, limit) {
  return new Promise((resolve) => {
    const chunks = []; let n = 0, stream;
    try { stream = decoded(res); } catch { return resolve(Buffer.alloc(0)); }
    const end = () => { try { stream.destroy(); } catch {} resolve(Buffer.concat(chunks).slice(0, limit)); };
    stream.on('data', (c) => { chunks.push(c); n += c.length; if (n >= limit) end(); });
    stream.on('end', end); stream.on('error', end);
  });
}
async function favGet(s, url, accept, limit, deadline) {
  for (let hop = 0; hop < 4; hop++) {
    const left = deadline - Date.now(); if (left <= 0) throw new Error('timeout');
    // some sites (Wikipedia) refuse a request with no User-Agent, and impit sends none unless given one
    const headers = { accept, 'accept-language': 'en-US,en;q=0.9', 'user-agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36` };
    const r = await fetchVia(s, url, { method: 'GET', headers, signal: AbortSignal.timeout(left) });
    const loc = r.headers.location;
    if (r.statusCode >= 300 && r.statusCode < 400 && loc) {
      r.resume && r.resume();
      let next; try { next = new URL(loc, url); } catch { throw new Error('bad redirect'); }
      if (!/^https?:$/.test(next.protocol) || next.username || next.password) throw new Error('bad redirect');
      url = next; continue;
    }
    if (r.statusCode !== 200) { r.resume && r.resume(); throw Object.assign(new Error('status ' + r.statusCode), { answered: true }); }
    const timer = setTimeout(() => r.destroy(new Error('timeout')), Math.max(1, deadline - Date.now()));
    try { return { url, buf: await readCapped(r, limit) }; } finally { clearTimeout(timer); }
  }
  throw new Error('too many redirects');
}
function iconLinks(html, base) {
  const out = [], LINK = /<link\b/gi;
  // (Written so that each part of the page is read once: tried at every letter, a page made for it took over 5 seconds.)
  for (let m, end; (m = LINK.exec(html)) && (end = html.indexOf('>', m.index)) !== -1; LINK.lastIndex = end) {
    const attrs = {};
    for (const a of html.slice(m.index, end).matchAll(/(?<![a-z-])([a-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? '';
    const rel = String(attrs.rel || '').toLowerCase().split(/\s+/);
    if (!attrs.href || !(rel.includes('icon') || rel.includes('apple-touch-icon'))) continue;
    const size = Math.max(0, ...String(attrs.sizes || '').split(/\s+/).map((x) => parseInt(x, 10) || 0));
    // closest to 64px wins; apple-touch-icon is a fallback for pages with no plain icon
    out.push({ href: attrs.href.replace(/&amp;/g, '&'), score: (rel.includes('icon') ? 0 : 1000) + (size ? Math.abs(size - 64) : 40), base });
  }
  return out.sort((a, b) => a.score - b.score).slice(0, 4);
}
async function findFavicon(s, origin) {
  const deadline = Date.now() + FAV_MS, root = new URL(origin + '/');
  let cands = [], base = root, answered = false; // (a site that couldn't be reached at all is tried again next time)
  try {
    const page = await favGet(s, root, 'text/html,application/xhtml+xml', FAV_PAGE_MAX, deadline);
    base = page.url; answered = true;
    const html = page.buf.toString('utf8'), end = html.search(/<\/head>/i);
    cands = iconLinks(end > 0 ? html.slice(0, end) : html, base);
  } catch (e) { if (e.answered) answered = true; }
  const tries = cands.map((c) => c.href); tries.push('/favicon.ico');
  for (const href of tries) {
    try {
      if (/^data:image\//i.test(href)) {
        const m = /^data:[^,]*?(;base64)?,(.*)$/is.exec(href); if (!m) continue;
        const buf = m[1] ? Buffer.from(m[2], 'base64') : Buffer.from(decodeURIComponent(m[2]));
        const type = buf.length <= FAV_MAX && sniffImage(buf); if (type) return { type, buf }; continue;
      }
      const u = new URL(href, base); if (!/^https?:$/.test(u.protocol)) continue;
      const r = await favGet(s, u, 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5', FAV_MAX + 1, deadline);
      const type = r.buf.length && r.buf.length <= FAV_MAX && sniffImage(r.buf);
      answered = true; if (type) return { type, buf: r.buf };
    } catch (e) { if (e.answered) answered = true; }
  }
  return { none: true, answered };
}
async function favicon(req, res) {
  let u; try { u = new URL(String(req.query.url || '')); } catch { return res.status(400).json({ error: 'Bad address' }); }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || String(req.query.url).length > 2048) return res.status(400).json({ error: 'Bad address' });
  if (blockedTarget(req.pb, u)) return res.status(404).json({ error: 'No icon' });
  const key = u.origin;
  let hit = favCache.get(key);
  if (hit && hit.exp < Date.now()) { favCache.delete(key); hit = null; }
  if (!hit) {
    let job = favBusy.get(key);
    if (!job) { job = findFavicon(req.pb, key).catch(() => ({ none: true })).finally(() => favBusy.delete(key)); favBusy.set(key, job); }
    hit = await job;
    hit.exp = Date.now() + (!hit.none ? 24 * 3600e3 : hit.answered ? 15 * 60e3 : 0);
    favCache.delete(key); favCache.set(key, hit);
    while (favCache.size > 200) favCache.delete(favCache.keys().next().value);
  } else { favCache.delete(key); favCache.set(key, hit); } // most recently used goes last
  if (hit.none) return res.status(404).json({ error: 'No icon' });
  res.set({ 'Content-Type': hit.type, 'Cache-Control': 'private, max-age=86400', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", 'Content-Length': String(hit.buf.length) });
  res.end(hit.buf);
}

module.exports = { favicon, favGet, sniffImage };
