'use strict';
// The icon each tab shows: the site's own, with a small outlined globe in its corner to say that it goes
// through the proxy. Drawn here and named in the page from the start, because Safari reads a page's icon
// once, as it loads, and ignores one that a script puts there later. (Icons a site changes while its
// page is open are drawn in the page: drawIcons in inject.js.)
const crypto = require('crypto');
const zlib = require('zlib');
const { blockedTarget } = require('./addresses');
const { alive, sessions } = require('./sessions');
const { favGet, sniffImage } = require('./favicons');

let resvg = null, tried = false; // (only loaded for the first icon; without it, icons are passed on as they are)
const drawer = () => { if (!tried) { tried = true; try { resvg = require('@resvg/resvg-js'); } catch { console.warn('@resvg/resvg-js isn\'t available: tab icons have no globe.'); } } return resvg; };

const SIZE = 128, ALONE = 96; // a globe by itself is smaller, which tells inject.js that there was no icon
const MAX = 400 * 1024, SIDE = 1024, WAIT = 9000;

// Browsers may ask for icons without cookies (newer WebKit does), so these addresses carry what's needed
// themselves: whose connection to use, and a signature, so they only work for icons a page here named.
const sign = (s, u) => crypto.createHmac('sha256', s.iconKey).update(u).digest('base64url').slice(0, 22);
const iconHref = (s, u) => `/__pb/i/${s.iconId}/${sign(s, u)}.png?u=${encodeURIComponent(u)}`;

// ---------------- drawing ----------------
const globe = (m, r, line, edge) => {
  const d = `M${m - r} ${m}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0H${m + r}M${m - r * 0.45} ${m}a${r * 0.45} ${r} 0 1 0 ${r * 0.9} 0a${r * 0.45} ${r} 0 1 0 ${-r * 0.9} 0`;
  return `<g fill="none"><path d="${d}" stroke="#fff" stroke-width="${line + edge * 2}"/><path d="${d}" stroke="#1677ff" stroke-width="${line}"/></g>`;
};
const svg = (size, inner) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 128 128">${inner}</svg>`;
const paint = async (text) => (await drawer().renderAsync(text, { font: { loadSystemFonts: false } })).asPng();

let alone = null;
const globeAlone = () => alone || (alone = drawer() ? paint(svg(ALONE, globe(64, 52, 10, 6))) : Promise.resolve(null));

function png(w, h, rgba) {
  const rows = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(rows, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const part = (name, data) => {
    const b = Buffer.concat([Buffer.alloc(4), Buffer.from(name), data, Buffer.alloc(4)]);
    b.writeUInt32BE(data.length, 0); b.writeUInt32BE(zlib.crc32(b.subarray(4, -4)), b.length - 4); return b;
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', zlib.deflateSync(rows)), part('IEND', Buffer.alloc(0))]);
}
// The largest picture in an .ico, as a PNG: it's either one already or a bitmap (stored upside down, with
// a separate 1-bit mask). null for the kinds nobody uses.
function fromIco(b) {
  let best = null;
  for (let i = 0, n = Math.min(b.readUInt16LE(4), 64); i < n; i++) {
    const e = 6 + i * 16, it = { w: b[e] || 256, bits: b.readUInt16LE(e + 6), at: b.readUInt32LE(e + 12) };
    if (!best || it.w > best.w || (it.w === best.w && it.bits > best.bits)) best = it;
  }
  const d = b.subarray(best.at);
  if (sniffImage(d) === 'image/png') return d;
  const head = d.readUInt32LE(0), w = d.readInt32LE(4), h = d.readInt32LE(8) / 2, bits = d.readUInt16LE(14);
  if (head < 40 || w < 1 || h < 1 || w > 256 || h > 256 || h % 1 || ![1, 4, 8, 24, 32].includes(bits) || ![0, 3].includes(d.readUInt32LE(16))) return null;
  const colors = bits <= 8 ? d.readUInt32LE(32) || 1 << bits : 0, row = Math.ceil((w * bits) / 32) * 4, maskRow = Math.ceil(w / 32) * 4;
  const pixels = head + colors * 4, mask = pixels + row * h, out = Buffer.alloc(w * h * 4);
  let seen = false; // (some 32-bit ones leave the transparency empty and only have the mask)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = ((h - 1 - y) * w + x) * 4, line = pixels + y * row;
    let p, a = 255;
    if (bits >= 24) { p = line + x * (bits / 8); if (bits === 32) { a = d[p + 3]; if (a) seen = true; } }
    else p = head + ((d[line + ((x * bits) >> 3)] >> (8 - bits - ((x * bits) & 7))) & ((1 << bits) - 1)) * 4;
    out[o] = d[p + 2]; out[o + 1] = d[p + 1]; out[o + 2] = d[p]; out[o + 3] = a;
  }
  if (!seen) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[((h - 1 - y) * w + x) * 4 + 3] = (d[mask + y * maskRow + (x >> 3)] >> (7 - (x & 7))) & 1 ? 0 : 255;
  return png(w, h, out);
}
// Width and height as the file states them. A small file can claim to be enormous and fill the memory.
function sides(b, type) {
  if (type === 'image/png') return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (type === 'image/gif') return [b.readUInt16LE(6), b.readUInt16LE(8)];
  for (let i = 2; i + 9 < b.length;) { // JPEG
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}
// Effects that a small file can make take minutes to draw (nothing stops a drawing once it has started).
const count = (t, re) => (t.match(re) || []).length;
const heavy = (t) => /\bfe(?:Turbulence|Morphology|ConvolveMatrix)\b/i.test(t) || count(t, /\bfe[A-Z]/gi) > 20
  || count(t, /\b(?:mask|clip-path|filter)\s*[=:]/gi) > 20 || /<(?:\w+:)?style[\s\S]*(?:mask|clip-path|filter|\\)/i.test(t);
// The icon with the globe, or null for one that can't be drawn on (WebP, AVIF, or broken).
async function withGlobe(buf, type) {
  try {
    if (!drawer()) return null;
    if (type === 'image/x-icon') { buf = fromIco(buf); type = 'image/png'; if (!buf) return null; }
    if (type === 'image/svg+xml') {
      const t = buf.toString('utf8'); // (pieces repeated inside each other could take forever to draw)
      if (buf.length > 100 * 1024 || /<!ENTITY/i.test(t) || (t.match(/<use\b/gi) || []).length > 20 || heavy(t)) return null;
    } else {
      if (!/^image\/(png|jpeg|gif)$/.test(type)) return null;
      const at = sides(buf, type); if (!at || !at[0] || !at[1] || at[0] > SIDE || at[1] > SIDE) return null;
    }
    return await paint(svg(SIZE, `<image width="128" height="128" href="data:${type};base64,${buf.toString('base64')}"/>${globe(92.5, 30, 5, 3)}`));
  } catch { return null; }
}

// ---------------- serving ----------------
const cache = new Map(), busy = new Map(); // address -> { type, buf, drawn } (or { none }), with exp
async function load(s, u) {
  try {
    const r = await favGet(s, new URL(u), 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5', MAX + 1, Date.now() + WAIT);
    const type = r.buf.length <= MAX && sniffImage(r.buf);
    if (type) return { type, buf: r.buf, drawn: await withGlobe(r.buf, type), exp: Date.now() + 24 * 3600e3 };
  } catch {}
  return { none: true, exp: Date.now() + 60e3 };
}
async function tabIcon(req, res) {
  const u = String(req.query.u || ''), s = [...sessions.values()].find((x) => x.iconId === req.params.id);
  const a = Buffer.from(s ? sign(s, u) : ''), b = Buffer.from(String(req.params.sig));
  if (!s || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(404);
  const seen = s.seen, ok = alive(s); s.seen = seen; // (an icon doesn't count as using the app)
  if (!ok || blockedTarget(s, new URL(u))) return res.sendStatus(404);
  let hit = cache.get(u); cache.delete(u);
  if (!hit || hit.exp < Date.now()) {
    let job = busy.get(u);
    if (!job) { job = load(s, u).finally(() => busy.delete(u)); busy.set(u, job); }
    hit = await job;
  }
  cache.delete(u); cache.set(u, hit); while (cache.size > 100) cache.delete(cache.keys().next().value);
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    'Cache-Control': hit.none ? 'no-store' : 'private, max-age=86400' });
  // x: without the globe (ordinary 1x screens, where it would be a smudge)
  const plain = req.query.x === '1' || !hit.drawn, body = hit.none ? await globeAlone() : plain ? hit.buf : hit.drawn;
  if (!body) return res.sendStatus(404);
  res.set('Content-Type', !hit.none && plain ? hit.type : 'image/png').end(body);
}
const mountTabIcons = (app) => app.get('/__pb/i/:id/:sig.png', (req, res, next) => tabIcon(req, res).catch(next));

module.exports = { iconHref, mountTabIcons, withGlobe, fromIco };
