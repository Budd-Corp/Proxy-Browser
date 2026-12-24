'use strict';
// Rewrites a page in one pass over its text, whole or piece by piece while it's still downloading.
//
// Only what has to change is touched: the page is read tag by tag, following the HTML standard's rules
// for where tags, attributes, comments and scripts begin and end, and everything between the changes is
// copied as it came. No tree is built and nothing is written out anew, which makes this many times
// faster than parsing the page, and the browser gets the site's own markup.
//
// The start of the page is held back until its <head> is complete, because that's where the things
// that affect the whole page are:
//   ready = true   the head is complete: what's there can go out, and everything after it as it comes
//   hold = true    (with ready) it's better sent in one piece: our import map has to name every host
//                  on the page before its first module loads
//   again = true   a <base> came after addresses it applies to: the page has to be done again from the
//                  start (rewriteHtmlText does), and nothing was sent
// Our own part of the head is put in when the first piece is taken, so a page that's sent in one
// piece has every host on it in the import map.

const { mapRefresh } = require('./lib/urls');

// The attributes looked at on each tag, besides style and integrity (looked at on every tag).
const EXTRA = { meta: ['http-equiv', 'name', 'charset', 'content'], script: ['type', 'charset'], link: ['rel', 'imagesrcset'], img: ['srcset', 'data-srcset'],
  source: ['srcset', 'data-srcset'], iframe: ['srcdoc'], form: ['target', 'accept-charset'], a: ['target'], area: ['target'], base: ['href'] };
// Elements whose content is text up to their closing tag.
// (<noscript> too, where scripts run: whatever is left open in it ends with it. What's in it is still
// rewritten, as a piece of its own, because scripts take pictures out of it.)
const RAW = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript']);
// Inside <svg> and <math> only these are treated so; an HTML tag there ends the drawing.
const FOREIGN_RAW = new Set(['script', 'style']);
const BREAKOUT = new Set(('b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu meta nobr ol p pre '
  + 'ruby s small span strong strike sub sup table tt u ul var').split(' '));
const CLOSING = Object.fromEntries([...RAW].map((n) => [n, new RegExp(`</${n}[\\s/>]`, 'i')]));
const IN_HEAD = new Set(['html', 'head', 'title', 'meta', 'link', 'script', 'style', 'base', 'noscript', 'template']);

const NOTED = { script: 'src', img: 'src', source: 'src', iframe: 'src', link: 'href', a: 'href' }; // where a page names other hosts

const isSpace = (c) => c === 32 || c === 10 || c === 9 || c === 13 || c === 12;
const NONE = [];
const isAlpha = (c) => (c | 32) >= 97 && (c | 32) <= 122;

// Character references in an attribute. In addresses it's nearly always &amp; (or a bare & before a
// parameter, which stays as it is): anything else is left to a full parser.
let Parser = null;
function decodeAttr(v) {
  if (v.indexOf('&') === -1) return v;
  if (!/&(?!amp;|[A-Za-z0-9]+=)/.test(v)) return v.replace(/&amp;/g, '&');
  if (!Parser) ({ Parser } = require('htmlparser2'));
  let out = v;
  const p = new Parser({ onattribute(n, value) { out = value; } }, { decodeEntities: true });
  p.write(`<a b="${v.replace(/"/g, '&quot;')}">`); p.end();
  return out;
}
const encodeAttr = (v) => (/[&"]/.test(v) ? v.replace(/[&"]/g, (c) => (c === '&' ? '&amp;' : '&quot;')) : v);

// Where the text content of a raw element ends: the start of its closing tag, or -1 if that isn't here
// yet. (In a script, <!-- <script> ... </script> --> is all part of the script.)
function rawEnd(s, name, start, from) {
  let state = 0, at = start; // (for a script: see escapes)
  for (let i = s.indexOf('</', from); i !== -1; i = s.indexOf('</', i + 2)) {
    const e = i + 2 + name.length, c = s.charCodeAt(e);
    if (!(c === 62 || c === 47 || isSpace(c)) || s.slice(i + 2, e).toLowerCase() !== name) continue;
    if (name === 'script') {
      const t = s.slice(at, i); at = i; // (searched on its own: a search of s could run on through the whole page)
      if (state || t.indexOf('<!--') !== -1) state = escapes(t, state);
      if (state === 2) continue;
    }
    return i;
  }
  return -1;
}
// Goes through a stretch of a script. state: 1 after <!--, 2 after a <script> in there.
function escapes(t, state) {
  for (const m of t.matchAll(/<!--|-->|<\/?script(?=[\s/>])/gi)) {
    const k = m[0];
    if (k === '<!--') { if (!state) state = 1; if (/^-?>/.test(t.slice(m.index + 4, m.index + 6))) state = 0; }
    else if (k === '-->') state = 0;
    else if (k[1] === '/') { if (state === 2) state = 1; } else if (state === 1) state = 2;
  }
  return state;
}

// The attributes to look at on each tag (made once per list).
const lookedBy = new WeakMap();
function lookedAt(urlByTag) {
  let looked = lookedBy.get(urlByTag); if (looked) return looked;
  looked = Object.create(null); lookedBy.set(urlByTag, looked);
  for (const n of new Set([...Object.keys(EXTRA), ...Object.keys(urlByTag)])) looked[n] = new Set([...(EXTRA[n] || []), ...(urlByTag[n] || [])]);
  return looked;
}

// h: { pageUrl, base, urlByTag, rewriter(base), srcdoc(html, base) -> html,
//      inject(base, { origins, imports, scopes }) -> html (none: a fragment a script fetched, only its addresses change),
//      icon(address on this server) -> the address of the tab icon drawn from it (none: icons stay as they are),
//      charset: what the page was sent in (none: as its <meta> says),
//      inNoscript: html is what's inside a <noscript>, baseFixed: base already is the page's own <base> }
function createStream(h) {
  let buf = '';               // what's not dealt with yet
  let retryAt = 0;            // (a long unfinished tag is looked at again once there's a good deal more)
  let tail = null, late = false; // (a script or style: once its closing tag comes, which is looked for in the new piece alone. late: one came that wasn't it)
  let out = '', before = '';  // finished text; before: the part ahead of our own
  let base = h.base, R = h.rewriter(base);
  const origins = new Set([new URL(h.pageUrl).origin]), imports = {}, scopes = {};
  let sawBase = false, usedBase = false, headAt = false, htmlAt = false, injected = !h.inject;
  let charset = '';           // as a <meta> says (h.charset: as the server knows it)
  let foreign = '', depth = 0; // inside <svg> or <math>, and how many of them
  let plain = false;          // after <plaintext>: everything else is text
  let inert = '';             // inside a <template> in the head
  let raw = '', rawStart = 0, rawFrom = 0, rawText = null, rawDrop = false; // inside a raw element; rawText: what to make of its text, rawDrop: its closing tag goes too
  const st = { ready: false, hold: false, again: false, write, end, take };
  const looked = lookedAt(h.urlByTag);

  const noteOrigin = (v) => { const o = R.originOf(String(v).trim()); if (o) origins.add(o); };
  const hosts = new Set(); // the same from addresses already rewritten, as scheme/host
  const noteHost = (v) => { if (v.startsWith(R.prefix)) { const a = R.prefix.length; hosts.add(v.slice(a, v.indexOf('/', v.indexOf('/', a) + 1))); } };
  const noscript = (t) => { usedBase = true; return rewriteHtmlText(t, { ...h, base, baseFixed: true, inNoscript: true, charset: h.charset || charset, inject: h.inject && (() => '') }); };
  const css = (t) => { const v = R.css(t); if (v !== t) usedBase = true; return v; };
  const mark = () => { before += out; out = ''; };

  function importMap(text) {
    try {
      usedBase = true;
      const m = JSON.parse(text), map = (o, to = {}) => { for (const [k, v] of Object.entries(o || {})) { to[k] = R.url(v); if (!injected) noteOrigin(v); } return to; };
      if (!injected) { map(m.imports, imports); for (const [k, v] of Object.entries(m.scopes || {})) scopes[R.url(k)] = map(v); return ''; }
      const sc = {}; for (const [k, v] of Object.entries(m.scopes || {})) sc[R.url(k)] = map(v);
      return JSON.stringify({ imports: map(m.imports), scopes: sc }).replace(/</g, '\\u003c');
    } catch { return injected ? text : ''; }
  }

  // Deals with everything complete in buf. last: nothing more is coming.
  function run(last) {
    const s = buf, n = s.length;
    let done = 0; // everything before this is in out
    let i = 0;
    const copy = (to) => { if (to > done) out += s.slice(done, to); done = to; };
    const wait = (at) => { copy(at); buf = s.slice(at); retryAt = buf.length > 65536 ? buf.length * 1.25 : 0; };

    if (plain) { copy(n); buf = ''; return; }
    for (;;) {
      if (raw) {
        let e = rawEnd(s, raw, rawStart, rawFrom);
        if (e === -1) {
          if (!last) { const at = i; rawFrom = Math.max(rawStart, n - raw.length - 3) - at; rawStart -= at; wait(at); if (!late) { retryAt = 0; tail = buf.slice(Math.max(rawStart, buf.length - raw.length - 2)); } return; }
          e = n;
        }
        if (rawText) { const t = s.slice(rawStart, e); copy(rawStart); const v = rawText(t); if (v !== t) { out += v; done = e; } }
        i = e;
        if (rawDrop) { // (rawEnd saw the start of the closing tag; the rest of it may be in the next piece)
          const g = e < n ? s.indexOf('>', e) : n; if (g === -1 && !last) { rawText = () => ''; rawStart = rawFrom = retryAt = 0; done = e; buf = s.slice(e); return; }
          done = i = g === -1 || g === n ? n : g + 1;
        }
        raw = ''; rawText = null; rawDrop = late = false;
      }
      i = s.indexOf('<', i);
      if (i === -1) { copy(n); buf = ''; retryAt = 0; return; }
      const c = s.charCodeAt(i + 1);
      if (isAlpha(c)) {
        const next = tag(i);
        if (next === -1) { if (last) { copy(n); buf = ''; } else wait(i); return; }
        if (st.again) return;
        i = next; continue;
      }
      if (c === 47) { // </
        const d = s.charCodeAt(i + 2);
        let e;
        if (isAlpha(d)) {
          e = i + 3; while (e < n) { const x = s.charCodeAt(e); if (x === 62 || x === 47 || isSpace(x)) break; e++; }
          const nameEnd = e;
          e = s.charCodeAt(e) === 62 ? e : attrs(e, null);
          if (e === -1 || e >= n) { if (last) { copy(n); buf = ''; } else wait(i); return; }
          if (foreign || !st.ready) closed(s.slice(i + 2, nameEnd).toLowerCase());
        } else {
          e = s.indexOf('>', i + 2);
          if (e === -1) { if (last) { copy(n); buf = ''; } else wait(i); return; }
        }
        i = e + 1; continue;
      }
      if (c === 33 || c === 63) { // <! or <?
        let e;
        if (s.startsWith('<!--', i)) {
          if (s.charCodeAt(i + 4) === 62) e = i + 5; else if (s.startsWith('->', i + 4)) e = i + 6;
          else {
            const a = s.indexOf('-->', i + 4), b = s.slice(i + 4, a === -1 ? n : a).indexOf('--!>');
            e = b !== -1 ? i + 4 + b + 4 : a === -1 ? -1 : a + 3;
          }
        } else if (foreign && s.startsWith('<![CDATA[', i)) { e = s.indexOf(']]>', i + 9); if (e !== -1) e += 3; }
        else e = !last && n - i < 9 && ('<!--'.startsWith(s.slice(i, i + 4)) || '<![CDATA['.startsWith(s.slice(i))) ? -1 : s.indexOf('>', i) + 1 || -1;
        if (e === -1) { if (last) { copy(n); buf = ''; } else wait(i); return; }
        if (!injected && !headAt && !htmlAt && /^<!doctype/i.test(s.slice(i, i + 9))) { copy(e); mark(); }
        i = e;
        continue;
      }
      if (i + 1 >= n && !last) { wait(i); return; }
      i++; // a bare <
    }

    // Reads a tag's attributes from e, and gives where its > is (-1: not here yet). list collects
    // [name, start of the attribute, end, value] for the ones in `want`, plus style and integrity.
    function attrs(e, list, want) {
      for (;;) {
        let x;
        while (e < n && (isSpace(x = s.charCodeAt(e)) || x === 47)) e++;
        if (e >= n) return -1;
        if (x === 62) return e;
        const a = e; e++;
        while (e < n && (x = s.charCodeAt(e)) !== 61 && x !== 62 && x !== 47 && !isSpace(x)) e++;
        const b = e;
        while (e < n && isSpace(x = s.charCodeAt(e))) e++;
        if (e >= n) return -1;
        let v0 = b, v1 = b;
        if (x === 61) {
          e++; while (e < n && isSpace(x = s.charCodeAt(e))) e++;
          if (e >= n) return -1;
          x = s.charCodeAt(e);
          if (x === 34 || x === 39) { v0 = e + 1; v1 = s.indexOf(x === 34 ? '"' : "'", v0); if (v1 === -1) return -1; e = v1 + 1; }
          else if (x === 62) { v0 = v1 = e; }
          else { v0 = e; while (e < n && (x = s.charCodeAt(e)) !== 62 && !isSpace(x)) e++; if (e >= n) return -1; v1 = e; }
        } else e = b;
        if (!list) continue;
        const len = b - a;
        if (!want && len !== 5 && len !== 9) continue;
        const name = s.slice(a, b).toLowerCase();
        if (name === 'style' || name === 'integrity' || (want && want.has(name))) {
          if (name === 'integrity' || !list.some((q) => q.name === name)) list.push({ name, a, b: e, raw: s.slice(v0, v1), v: undefined }); // (a repeated one doesn't count, until the first integrity is taken out)
        }
      }
    }

    // A start tag at `at`. Gives where to go on from, or -1 when it isn't all here yet.
    function tag(at) {
      let e = at + 2, x;
      while (e < n && (x = s.charCodeAt(e)) !== 62 && x !== 47 && !isSpace(x)) e++;
      if (e >= n) return -1;
      const name = s.slice(at + 1, e).toLowerCase(), want = looked[name], nameEnd = e;
      let list = NONE;
      if (x !== 62) { list = []; e = attrs(e, list, want); if (e === -1) return -1; }
      const after = e + 1, selfClosing = s.charCodeAt(e - 1) === 47;

      if (foreign && BREAKOUT.has(name)) { foreign = ''; depth = 0; }
      if (!st.ready && !injected) {
        if (name === 'body' || (!headAt && !inert && !IN_HEAD.has(name))) st.ready = true;
        else if (!inert && name === 'template') inert = name;
      }
      if ((list.length || name === 'form' || name === 'base') && !edit(name, list, at, nameEnd, e)) {
        copy(at); done = after;
        return name === 'script' ? rawFollows(name, after, selfClosing, (t) => { if (!injected && isType(list, 'importmap')) importMap(t); return ''; }, true) : after;
      }
      if (st.again) return after;

      if (!injected && !st.ready) {
        if (name === 'head' && !headAt) { copy(after); mark(); headAt = true; }
        else if (name === 'html' && !headAt && !htmlAt) { copy(after); mark(); htmlAt = true; }
      }
      if (name === 'svg' || name === 'math') { if (!selfClosing && (!foreign || foreign === name)) { foreign = name; depth++; } return after; }
      if (name === 'plaintext' && !foreign) { plain = true; copy(n); return n; }
      if (foreign ? FOREIGN_RAW.has(name) : RAW.has(name) && !(h.inNoscript && name === 'noscript')) {
        return rawFollows(name, after, selfClosing, name === 'style' ? css : name === 'noscript' ? noscript : name === 'script' && isType(list, 'importmap') ? importMap : null, false);
      }
      return after;
    }
    function rawFollows(name, after, selfClosing, text, drop) {
      if (foreign && selfClosing) return after;
      raw = name; rawStart = rawFrom = after; rawText = text; rawDrop = drop; late = false;
      return after;
    }

    // Makes the changes one tag needs. False: the tag is left out.
    function edit(name, list, at, nameEnd, close) {
      const get = (k) => { for (const q of list) if (q.name === k) return q.v === undefined ? (q.v = decodeAttr(q.raw)) : q.v; return undefined; };
      const set = (k, v) => { for (const q of list) if (q.name === k) { if (v !== get(k)) { q.v = v; q.changed = true; } return; } };
      if (name === 'base') {
        const href = get('href');
        if (href !== undefined && !sawBase) {
          sawBase = true;
          if (!h.baseFixed) {
            let b = base; try { b = new URL(href, h.pageUrl).href; } catch {}
            if (b !== base) { base = b; R = h.rewriter(base); if ((!injected || !h.inject) && usedBase) { st.again = true; st.base = base; st.ready = false; } }
          }
        }
        return false;
      }
      if (name === 'meta') {
        const he = (get('http-equiv') || '').toLowerCase(), nm = (get('name') || '').toLowerCase();
        if (!charset) { const m = /^\s*([\w-]+)\s*$/.exec(get('charset') || '') || (he === 'content-type' && /charset\s*=\s*["']?([\w-]+)/i.exec(get('content') || '')); if (m) charset = m[1]; }
        if (he === 'content-security-policy' || he === 'content-security-policy-report-only' || nm === 'referrer' || get('charset') !== undefined || he === 'content-type') return false;
        if (he === 'refresh') { usedBase = true; set('content', mapRefresh(get('content') || '', R.url)); }
      }
      // Speculation rules name pages to load ahead. Chrome does that whatever the page's security policy says,
      // so from this computer instead of through the server.
      if (name === 'script' && isType(list, 'speculationrules')) return false;
      // The page's own import map is merged into ours. (One after ours was sent is rewritten where it is.)
      if (name === 'script' && isType(list, 'importmap') && (!injected || !h.inject)) { st.hold = true; return false; }
      // Modules import by address, which only the import map can redirect, and it has to be complete
      // before the first one loads: those pages go in one piece.
      if (!st.ready && !injected && ((name === 'script' && /^\s*module\s*$/i.test(get('type') || '')) || (name === 'link' && /\bmodulepreload\b/i.test(get('rel') || '')))) st.hold = true;
      const urls = h.urlByTag[name];
      if (urls) for (const k of urls) { const v = get(k); if (v !== undefined) { usedBase = true; let u = `${R.url(v)}`; if (!injected && NOTED[name] === k) noteHost(u); if (h.icon && name === 'link' && k === 'href' && /(^|\s)icon(\s|$)/i.test(get('rel') || '')) u = h.icon(u); set(k, u); } }
      if (name === 'img' || name === 'source') { for (const k of ['srcset', 'data-srcset']) { const v = get(k); if (v) { usedBase = true; set(k, R.srcset(v)); } } }
      else if (name === 'link') { const v = get('imagesrcset'); if (v) { usedBase = true; set('imagesrcset', R.srcset(v)); } }
      else if (name === 'iframe') { const v = get('srcdoc'); if (v !== undefined) { usedBase = true; set('srcdoc', `${h.srcdoc(v, base)}`); } }
      // A named frame may still be on its way, so a link to a name is left for the page script to
      // settle when it's clicked (inject.js, C.st).
      if (name === 'a' || name === 'form' || name === 'area') {
        const t = get('target');
        // (In a frame, one for a new tab is the page script's too: it takes the whole tab, see NEWTAB there.)
        if (t !== undefined && !(h.frame && h.inject && t[0] === '_') && (!t || (name === 'a' ? t[0] === '_' : /^_(?!(self|parent|top)$)/i.test(t)) || (!h.inject && !/^_(self|parent|top)$/i.test(t)))) set('target', '_self');
      }
      const sty = get('style'); if (sty) set('style', css(sty));

      if (name === 'form' && get('action') === undefined) { copy(nameEnd); out += ` action="${encodeAttr(`${R.url(h.pageUrl)}`)}"`; }
      // The page goes out as UTF-8, but its site still expects what's typed in it in its own character set.
      // The page is sent on in UTF-8, but its forms and its scripts' files are still in what it was in.
      const own = name === 'form' ? 'accept-charset' : name === 'script' && get('src') !== undefined ? 'charset' : '';
      if (own && get(own) === undefined) { const c = h.charset || charset; if (c && !/^utf-?8$/i.test(c)) { copy(nameEnd); out += ` ${own}="${encodeAttr(c)}"`; } }
      for (const q of list) {
        if (q.name === 'integrity') { copy(q.a); done = q.b; }
        else if (q.changed) { copy(q.a); out += `${q.name}="${encodeAttr(q.v)}"`; done = q.b; }
      }
      return true;
    }
    function closed(name) {
      if (foreign === name && --depth === 0) foreign = '';
      if (inert === name) inert = '';
      if (name === 'head' && headAt && !injected) st.ready = true;
    }
  }
  function isType(list, type) { const q = list.find((x) => x.name === 'type'); return !!q && q.raw.trim().toLowerCase() === type; }

  function write(s) {
    if (st.again) return;
    buf = buf ? buf + s : s;
    if (tail !== null) { // (buf isn't put together or read while a long script is coming in)
      const t = tail + s;
      if (!CLOSING[raw].test(t)) { tail = t.slice(-raw.length - 2); return; }
      tail = null; late = true;
    }
    if (buf.length >= retryAt) run(false);
  }
  function end() { if (!st.again) { run(true); st.ready = !st.again; } }
  // What can be sent so far.
  function take() {
    if (!injected) {
      injected = true;
      for (const k of hosts) origins.add(k.replace('/', '://'));
      const inj = h.inject(base, { origins, imports, scopes });
      out = before + (headAt ? inj : `${htmlAt ? '<head>' : ''}${inj}${htmlAt ? '</head>' : ''}`) + out; before = '';
    }
    const o = out; out = ''; return o;
  }
  return st;
}

// A whole page (or a fragment of one) at once.
function rewriteHtmlText(html, h) {
  let st = createStream(h);
  st.write(html); st.end();
  if (st.again) { st = createStream({ ...h, base: st.base, baseFixed: true }); st.write(html); st.end(); }
  return st.take();
}

module.exports = { createStream, rewriteHtmlText };
