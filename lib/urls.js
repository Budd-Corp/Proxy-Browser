'use strict';
// Addresses: site <-> this server, inside srcset, CSS and playlists, and which site a host belongs to.
const net = require('net');
const { getPublicSuffix } = require('tough-cookie');

// /p/<token>/<scheme>/<host[:port]>/<path>?<query>  <->  <scheme>://<host>/<path>?<query>
const P_RE = /^\/p\/([A-Za-z0-9_-]{30,})\/(https?)\/([^/?#]+)(.*)$/;
const proxyPathOf = (tok, u) => `/p/${tok}/${u.protocol.slice(0, -1)}/${u.host}${u.pathname}${u.search}${u.hash}`;
function toProxy(tok, abs) {
  let u; try { u = new URL(abs); } catch { return abs; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return abs;
  return proxyPathOf(tok, u);
}
function fromProxyPath(p) {
  const m = P_RE.exec(p); if (!m) return null;
  return { tok: m[1], url: `${m[2]}://${m[3]}${m[4] || '/'}` };
}
const SKIP = /^(?:javascript|data|blob|mailto|tel|about|sms|intent|chrome|file):|^#/i;
const parseOrNull = (v, base) => { try { return new URL(v, base); } catch { return null; } };
function rwWith(tok, value, resolve) {
  if (value == null) return value;
  const v = String(value).trim();
  if (!v || SKIP.test(v)) return value;
  const u = resolve(v); if (!u) return value;
  return u.protocol === 'http:' || u.protocol === 'https:' ? proxyPathOf(tok, u) : u.href; // (parsed once, not twice)
}
function rw(tok, value, base) { return rwWith(tok, value, (v) => parseOrNull(v, base)); }
// For a whole page or style sheet, where the same addresses come up again and again (a link and its
// image, src and srcset, the import-map pass and the rewrite pass): each distinct address is parsed
// and rewritten once. Same results as rw(tok, value, base).
// Plain addresses skip the URL parser: an absolute path, //host/path or http(s)://host/path whose
// characters and host the parser would leave exactly as written (lower-case host whose last label is
// letters, no xn-- label, no port; no . or .. segment; no %, no #). So does a plain path relative to
// the page or style sheet (img/a.png, ../img/a.png: most of a style sheet's). Anything else is parsed.
const PLAIN_URL = /^(?:(?:(https?):)?\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]+))?(\/(?!\/)[A-Za-z0-9._~\/-]*)?(\?[A-Za-z0-9._~\/=&-]+)?$/;
const PLAIN_REL = /^((?:\.\.?\/)*)([A-Za-z0-9_~-][A-Za-z0-9._~\/-]*(?:\?[A-Za-z0-9._~\/=&-]+)?)$/;
function plainRelative(v, bu) {
  const m = PLAIN_REL.exec(v); if (!m || /\/\.\.?(?:[\/?]|$)/.test(m[2])) return null;
  let dir = bu.dir;
  for (let i = 0; i < m[1].length; i += 2) if (m[1][i + 1] === '.') { i++; dir = dir.slice(0, dir.lastIndexOf('/', dir.length - 2) + 1) || '/'; }
  return { scheme: bu.scheme, host: bu.host, rest: dir + m[2] };
}
function plainParts(v, bu) {
  const m = PLAIN_URL.exec(v); if (!m) return plainRelative(v, bu);
  let [, scheme, host, path, query] = m;
  if (host === undefined) { if (path === undefined) return null; scheme = bu.scheme; host = bu.host; } // "/path" only
  else if (/(?:^|\.)xn--/.test(host)) return null;
  if (scheme === undefined) scheme = bu.scheme;
  if (path === undefined) path = '/';
  else if (/\/\.\.?(?:\/|$)/.test(path)) return null;
  return { scheme, host, rest: path + (query || '') };
}
function pageRewriter(tok, base) {
  const parsed = new Map(); // other addresses: each parsed once per page
  const b = parseOrNull(base);
  const bu = b && (b.protocol === 'http:' || b.protocol === 'https:') ? { scheme: b.protocol.slice(0, -1), host: b.host, dir: b.pathname.slice(0, b.pathname.lastIndexOf('/') + 1) } : null;
  const resolve = (v) => { let u = parsed.get(v); if (u === undefined) { u = parseOrNull(v, base); parsed.set(v, u); } return u; };
  // origin (for the import map) of a trimmed address, or null when it isn't http(s)
  const originOf = (v) => {
    const f = bu && plainParts(v, bu); if (f) return `${f.scheme}://${f.host}`;
    const u = resolve(v); return u && (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : null;
  };
  const url = (value) => {
    // (a plain address has no spaces to trim and isn't one of the schemes rw leaves alone)
    const f = bu && typeof value === 'string' && plainParts(value, bu); if (f) return `/p/${tok}/${f.scheme}/${f.host}${f.rest}`;
    return rwWith(tok, value, resolve);
  };
  return { url, originOf, prefix: `/p/${tok}/`, srcset: (value) => mapSrcset(value, url), css: (text) => rwCssWith(text, url) };
}
// srcset parsed the way browsers do: "a.jpg 1x,b.jpg 2x" (no space after the comma) and URLs
// that contain commas (image CDNs: /w_100,h_100/x.jpg, data: URLs) both survive.
// (isWs: exactly the characters /\s/ matches, checked by char code instead of a regex per character)
const isWs = (c) => c === 32 || (c >= 9 && c <= 13) || (c > 127 && (c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff));
function mapSrcset(value, fn) {
  const s = String(value), out = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && (s.charCodeAt(i) === 44 || isWs(s.charCodeAt(i)))) i++;
    if (i >= s.length) break;
    let j = i; while (j < s.length && !isWs(s.charCodeAt(j))) j++;
    let url = s.slice(i, j), desc = '';
    if (url.endsWith(',')) { let e = url.length; while (url.charCodeAt(e - 1) === 44) e--; url = url.slice(0, e); i = j; } else {
      let k = j, depth = 0;
      while (k < s.length && !(s[k] === ',' && depth === 0)) { if (s[k] === '(') depth++; else if (s[k] === ')') depth--; k++; }
      desc = s.slice(j, k).trim(); i = k + 1;
    }
    out.push(desc ? `${fn(url)} ${desc}` : fn(url));
  }
  return out.join(', ');
}
// (Found by their "(" and "@" rather than by a pattern tried at every letter: style sheets are big.)
// (No two parts of CSS_URL can match the same text: an unclosed url( followed by a few thousand spaces
// would otherwise keep the server busy for seconds.)
const CSS_URL = /\(\s*(?:"([^"\\\n]*(?:\\[^][^"\\\n]*)*)"|'([^'\\\n]*(?:\\[^][^'\\\n]*)*)'|((?:[^\s'"()\\]|\\[^])[^\s'"()\\]*(?:\\[^][^\s'"()\\]*)*))\s*\)/y, CSS_IMPORT = /@import\s*(['"])([^'"]+)\1/iy;
// An address with CSS escapes in it (url("a\"b.png")): read, changed and written again. One that doesn't change stays as written.
const cssText = (v) => v.replace(/\\(?:([0-9a-f]{1,6})(?:\r\n|[ \n\r\t\f])?|(\r\n|[\n\r\f])|([^]))/gi, (m, hex, nl, c) => (hex ? String.fromCodePoint(Math.min(parseInt(hex, 16) || 0xfffd, 0x10ffff)) : nl ? '' : c));
function cssAddress(v, fn, q) {
  if (v.indexOf('\\') === -1) return `${q}${fn(v)}${q}`;
  const was = cssText(v), now = fn(was);
  return now === was ? `${q}${v}${q}` : `"${String(now).replace(/["\\\n]/g, (c) => (c === '\n' ? '\\a ' : '\\' + c))}"`;
}
// image-set("a.png" 1x, "b.png" 2x): the texts right inside it are addresses. (Those in url() are done already; type("image/avif") isn't one.)
const CSS_PART = /"([^"\\\n]*(?:\\[^][^"\\\n]*)*)"|'([^'\\\n]*(?:\\[^][^'\\\n]*)*)'|[()]/g;
function rwImageSets(css, fn) {
  let out = '', done = 0;
  for (let i = css.indexOf('image-set('); i !== -1; i = css.indexOf('image-set(', CSS_PART.lastIndex)) {
    let depth = 1; CSS_PART.lastIndex = i + 10;
    for (let p; depth && (p = CSS_PART.exec(css));) {
      if (p[0] === '(') depth++; else if (p[0] === ')') depth--;
      else if (depth === 1) { const v = p[1] || p[2]; if (v) { out += css.slice(done, p.index) + cssAddress(v, fn, p[0][0]); done = CSS_PART.lastIndex; } }
    }
    if (depth) break; // (never closed)
  }
  return done ? out + css.slice(done) : css;
}
// (@namespace names a kind of element by an address that's never loaded: changing it would turn off the styles for it.)
const CSS_NAMESPACE = /@namespace\s+(?:[\w-]+\s+)?$/i;
function rwCssWith(css, fn) {
  let out = '', done = 0, spaces = false; // spaces: does it have a @namespace at all?
  const sets = css.indexOf('image-set(') !== -1;
  for (let i = css.indexOf('@'); i !== -1; i = css.indexOf('@', i + 1)) {
    const c = css.charCodeAt(i + 1) | 32; if (c === 110) { spaces = true; continue; } if (c !== 105) continue; // (n, i)
    CSS_IMPORT.lastIndex = i; const m = CSS_IMPORT.exec(css); if (!m) continue;
    out += css.slice(done, i) + `@import ${m[1]}${fn(m[2])}${m[1]}`; done = i + m[0].length; i = done - 1;
  }
  if (done) { css = out + css.slice(done); out = ''; done = 0; }
  for (let i = css.indexOf('('); i !== -1; i = css.indexOf('(', i + 1)) {
    if (i - 3 < done || (css.charCodeAt(i - 1) | 32) !== 108 || (css.charCodeAt(i - 2) | 32) !== 114 || (css.charCodeAt(i - 3) | 32) !== 117) continue;
    CSS_URL.lastIndex = i; const m = CSS_URL.exec(css), v = m && (m[1] || m[2] || m[3]); if (!v) continue;
    if (spaces && CSS_NAMESPACE.test(css.slice(Math.max(0, i - 103), i - 3))) continue;
    out += css.slice(done, i - 3) + `url(${cssAddress(v, fn, m[1] ? '"' : m[2] ? "'" : '')})`; done = i + m[0].length; i = done - 1;
  }
  if (done) css = out + css.slice(done);
  return sets ? rwImageSets(css, fn) : css;
}

// The address in a "refresh" (the header or the <meta>): "5; url='/x'", and "0;/x" too, as browsers read it.
function mapRefresh(value, fn) {
  const m = /^(\s*[\d.]*\s*[;,]?\s*(?:url\s*=\s*)?)(['"]?)(.*)$/is.exec(value), q = m[2], end = q ? m[3].indexOf(q) : -1;
  const u = end === -1 ? m[3] : m[3].slice(0, end);
  return u.trim() ? m[1] + q + fn(u) + (end === -1 ? '' : m[3].slice(end)) : value;
}

function siteRelation(from, to) {
  if (!from) return 'none';
  if (from.origin === to.origin) return 'same-origin';
  return siteOf(from.hostname) === siteOf(to.hostname) && from.protocol === to.protocol ? 'same-site' : 'cross-site';
}

// Cookies set by page scripts (document.cookie) are synced into the server-side jar.
// Scripts often work out a cookie's Domain from location.hostname, which here is this server's name,
// not the site's: X picks ".x.com" only when the hostname ends in x.com and ".twitter.com"
// otherwise, so its cookie-consent choice and other settings were set for the wrong site and thrown
// away. A real browser would never be asked to set those, so a Domain that doesn't fit the page is
// replaced with the page's own site.
function fitCookieDomain(cookie, pageUrl) {
  const m = /;\s*domain\s*=\s*([^;]*)/i.exec(cookie);
  if (!m) return cookie;
  let host; try { host = new URL(pageUrl).hostname.toLowerCase(); } catch { return cookie; }
  const d = m[1].trim().replace(/^\./, '').toLowerCase();
  if (d && (host === d || host.endsWith('.' + d))) return cookie;
  let site; try { site = net.isIP(host) ? '' : getPublicSuffix(host); } catch { site = ''; }
  return cookie.slice(0, m.index) + (site ? `; Domain=${site}` : '') + cookie.slice(m.index + m[0].length);
}
// The site a host belongs to (example.co.uk for www.example.co.uk).
const siteOf = (host) => { try { return net.isIP(host) ? host : getPublicSuffix(host) || host; } catch { return host; } };

// HLS playlists list segments by path (X: "/ext_tw_video/.../x.m4s"). Players resolve those
// against the address the playlist came from, which is this server, so they'd ask the wrong site.
// Give every entry a full address on this server instead.
function rwM3u8(tok, text, base, origin) {
  const R = pageRewriter(tok, base), abs = (u) => { const v = R.url(u.trim()); return v.startsWith(R.prefix) ? origin + v : u; };
  return text.split(/\r?\n/).map((line) => {
    if (!line.trim()) return line;
    if (line.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (m, u) => `URI="${abs(u)}"`);
    return abs(line);
  }).join('\n');
}

module.exports = { P_RE, toProxy, fromProxyPath, rw, pageRewriter, mapRefresh, siteRelation, siteOf, fitCookieDomain, rwM3u8 };
