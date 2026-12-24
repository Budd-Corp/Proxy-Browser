'use strict';
// Rewriting pages and scripts so everything they load comes through this server.
const { isUtf8 } = require('buffer');
const { rewriteJs, rewriteJsAsync } = require('../jsrewrite');
const { createStream, rewriteHtmlText } = require('../htmlstream');
const { APP_ORIGIN } = require('./config');
const { decoded, BODY_MAX } = require('./outbound');
const { toProxy, fromProxyPath, pageRewriter, mapRefresh } = require('./urls');
const { iconHref } = require('./tabicons');
const { injectSrc, chromeSrc } = require('./pagescripts');

// Pages are rewritten straight from their text (htmlstream.js). This parser (htmlparser2) is only
// loaded for what takes the page apart into a tree: sites shown their real address (every inline
// script and handler is rewritten) and "Classic page parsing".
let tools = null;
const treeTools = () => tools || (tools = { parse: require('htmlparser2').parseDocument, print: require('dom-serializer').default });
// The few things done to that tree. (A script or style holds one piece of text.)
const textOf = (el) => el.children.map((n) => n.data || '').join('');
const setText = (el, t) => { if (el.children.length) { el.children[0].data = t; el.children.length = 1; } };
const remove = (el) => { if (!el.parent) return; const list = el.parent.children, i = list.indexOf(el); if (i !== -1) list.splice(i, 1); el.parent = null; };
const putFirst = (parent, nodes) => { parent.children.unshift(...nodes); for (const n of nodes) n.parent = parent; };

// The script rewrite (jsrewrite.js) costs time and memory on a first load, so it's on only for the
// sites listed in settings (none by default), or everywhere if that's switched on. Decided by
// the page the script runs in, not the host it comes from (Instagram's come from its CDN).
function realAddressOn(s, page) {
  const prefs = s.u.prefs;
  if (prefs.realAddress === true) return true;
  let h; try { h = new URL(page).hostname.toLowerCase(); } catch { return false; }
  return (prefs.realAddressSites || []).some((d) => h === d || h.endsWith('.' + d));
}

// A few sites choose a service by the page's own address, which here is this server's: Instagram
// picks its live chat gateway (gateway.instagram.com, which tells the page a DM was sent or edited)
// from location's domain and turns it off for any other. Their scripts get the site's real host in
// that one place (self.__PB_SITEHOST, set by inject.js). Only scripts from these hosts are read.
const SCRIPT_PATCHES = [
  { host: /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i,
    find: /(\b[\w$]+)=([\w$]+)\.getDomain\(\),([\w$]+)=([\w$]+)\(\1,\2\.getPath\(\)\)/g,
    to: '$1=(self.__PB_SITEHOST||$2.getDomain()),$3=$4($1,$2.getPath())' },
];
function patchScript(host, text) {
  for (const p of SCRIPT_PATCHES) if (p.host.test(host)) text = text.replace(p.find, p.to);
  return text;
}

const URL_ATTRS = [
  ['a', 'href'], ['area', 'href'], ['link', 'href'], ['img', 'src'], ['img', 'lowsrc'], ['script', 'src'],
  ['iframe', 'src'], ['frame', 'src'], ['embed', 'src'], ['source', 'src'], ['track', 'src'], ['input', 'src'],
  ['video', 'src'], ['video', 'poster'], ['audio', 'src'], ['object', 'data'], ['form', 'action'],
  ['button', 'formaction'], ['input', 'formaction'], ['image', 'href'], ['image', 'xlink:href'], ['use', 'href'], ['use', 'xlink:href'],
  ['image', 'src'], ['body', 'background'], ['table', 'background'], ['tr', 'background'], ['td', 'background'], ['th', 'background'], ['a', 'xlink:href'], ['feimage', 'href'], ['feimage', 'xlink:href'],
  ['img', 'data-src'], ['source', 'data-src'], ['blockquote', 'cite'], ['q', 'cite'],
];
// Which attributes to rewrite on each tag (no prototype: a page may use any tag name).
const URL_BY_TAG = Object.create(null);
for (const [tag, attr] of URL_ATTRS) (URL_BY_TAG[tag] || (URL_BY_TAG[tag] = [])).push(attr);
// Inline scripts and on* handlers get the same treatment as script files (see jsrewrite.js).
const INLINE_JS = /^(|text\/javascript|application\/javascript|module|text\/ecmascript|application\/ecmascript|text\/jscript)$/i;
// Big inline scripts go to the same background worker (and cache) as script files, so they don't
// hold up everyone else's requests while they're parsed.
async function rwInlineScripts(scripts, all) {
  const jobs = [];
  for (const el of scripts) {
    if (el.attribs.src !== undefined) continue;
    const type = String(el.attribs.type || '').trim();
    if (!INLINE_JS.test(type)) continue;
    const t = textOf(el); if (t.length > 512 * 1024 || t.indexOf('location') === -1) continue;
    jobs.push(rewriteJsAsync(t, { module: /^module$/i.test(type) }).then((o) => { if (o !== t) setText(el, o); }, () => {}));
  }
  for (const el of all) {
    const a = el.attribs; if (!a) continue;
    for (const k in a) {
      if (k.length < 3 || k[0] !== 'o' || k[1] !== 'n' || a[k].indexOf('location') === -1) continue;
      const w = 'function _(event){' + a[k] + '\n}';
      try { const o = rewriteJs(w, { module: false }); if (o !== w) a[k] = o.slice(18, -2); } catch {}
    }
  }
  await Promise.all(jobs);
}
// How htmlparser2 reads and writes a page: it keeps the page's markup as written and lets the browser build it.
const TREE = { xmlMode: false, decodeEntities: true, encodeEntities: 'utf8' };
// What goes at the top of every page's <head>: its settings, the page script, the toolbar (not in
// frames, which don't show one and have no use for its key) and the import map.
function pageHead(s, tok, pageUrl, base, ident, { frame, ra, imports, scopes, origins, streamed }) {
  for (const o of origins) if (!(o + '/' in imports)) imports[o + '/'] = toProxy(tok, o + '/');
  const importMap = `<script type="importmap">${JSON.stringify({ imports, scopes }).replace(/</g, '\\u003c')}</script>`;
  const cookies = s.u.jar.getCookiesSync(pageUrl, { http: false }).map((c) => c.cookieString()).join('; ');
  const cfg = JSON.stringify({ u: pageUrl, b: base, t: tok, st: streamed ? 1 : undefined, c: cookies, ct: s.u.changed, a: APP_ORIGIN, r: s.u.prefs.webrtcMask ? 1 : 0, hb: s.u.prefs.homeButton ? 1 : 0, lb: s.u.prefs.lockBar ? 1 : 0, rs: s.u.prefs.barReset, se: s.u.prefs.searchEngine, dl: s.u.prefs.ddgLite ? 1 : 0, sb: s.u.prefs.starButton ? 1 : 0, rt: s.u.prefs.reduceTransparency ? 1 : 0,
    ra: ra ? 1 : 0, i: ident ? { ua: ident.ua, p: ident.p, np: ident.np, m: ident.m, b: ident.b, v: ident.v } : undefined }).replace(/</g, '\\u003c');
  // The icon of a site that names none. (inject.js takes it out again once the site turns out to have its own.)
  const icon = frame ? '' : `<link rel="icon" href="${iconHref(s, new URL('/favicon.ico', pageUrl).href).replace(/&/g, '&amp;')}">`;
  return `<meta charset="utf-8">${icon}<script>window.__PB=${cfg}${frame ? '' : `;window.__PBK=${JSON.stringify(s.uiKey)}`}</script><script src="${injectSrc()}"></script>${frame ? '' : `<script src="${chromeSrc()}"></script>`}${importMap}`;
}
// A page's icon, at its address on this server -> the same with the globe on it.
const tabIcon = (s) => (u) => { const p = fromProxyPath(u); return p ? iconHref(s, p.url) : u; };
// What htmlstream.js needs to know about the page it's rewriting.
const textOptions = (s, tok, pageUrl, base, ident, frame, fragment, docs = { n: 0 }) => ({ base, pageUrl, frame, urlByTag: URL_BY_TAG, rewriter: (b) => pageRewriter(tok, b), icon: fragment || frame ? null : tabIcon(s),
  inject: fragment ? null : (b, { origins, imports, scopes }) => pageHead(s, tok, pageUrl, b, ident, { frame, ra: false, imports, scopes, origins, streamed: true }),
  srcdoc: (html, b) => rewriteHtmlText(html, textOptions(s, tok, b, b, ident, true, ++docs.n > DOCS_MAX, docs)) });
// Each srcdoc frame gets a page head of its own, a few KB. A page with thousands of them (none has) could
// fill the memory with those: past this many, only the addresses in them change.
const DOCS_MAX = 200;
async function rewriteHtml(html, pageUrl, s, tok, fragment, ident, frame, docs = { n: 0 }) {
  const ra = realAddressOn(s, pageUrl);
  if (!s.u.prefs.classicParser && !ra) return rewriteHtmlText(html, textOptions(s, tok, pageUrl, pageUrl, ident, frame, fragment, docs));
  // A fragment that a script fetched to insert (fetch/XHR) only gets its links rewritten:
  // wrapping it in <html> or adding our script and import map again would break the page.
  const { parse, print } = treeTools(), root = parse(html, TREE);
  // One walk over the page collects what every step below works on (each step used to search the
  // whole page again, which was most of the time spent here). It visits the
  // elements in the order they stand in the page.
  const bases = [], metas = [], scripts = [], iframes = [], forms = [], styles = [], all = [];
  const originEls = [], urlEls = [], srcsetEls = [], integrity = [], targeted = [], styled = [];
  let firstHead = null, firstHtml = null;
  const isEl = (n) => n.type === 'tag' || n.type === 'script' || n.type === 'style';
  const stack = [root.children], idx = [0];
  while (stack.length) {
    const el = stack[stack.length - 1][idx[idx.length - 1]++];
    if (el === undefined) { stack.pop(); idx.pop(); continue; }
    if (!isEl(el)) continue;
    const at = el.attribs || (el.attribs = {}), n = el.name;
    if (ra) all.push(el);
    switch (n) {
      case 'base': bases.push(el); break;
      case 'meta': metas.push(el); break;
      case 'script': scripts.push(el); break;
      case 'iframe': iframes.push(el); break;
      case 'form': forms.push(el); break;
      case 'style': styles.push(el); break;
      case 'head': if (!firstHead) firstHead = el; break;
      case 'html': if (!firstHtml) firstHtml = el; break;
    }
    if (((n === 'script' || n === 'img' || n === 'source' || n === 'iframe') && at.src !== undefined) || ((n === 'link' || n === 'a') && at.href !== undefined)) originEls.push(el);
    const ua = URL_BY_TAG[n]; if (ua && ua.some((a) => at[a] !== undefined)) urlEls.push(el);
    if (((n === 'img' || n === 'source') && (at.srcset !== undefined || at['data-srcset'] !== undefined)) || (n === 'link' && at.imagesrcset !== undefined)) srcsetEls.push(el);
    if (at.integrity !== undefined) integrity.push(el);
    if ((n === 'a' || n === 'form' || n === 'area') && at.target !== undefined) targeted.push(el);
    if (at.style !== undefined) styled.push(el);
    if (el.children && el.children.length) { stack.push(el.children); idx.push(0); }
  }
  const gone = (el) => !el.parent; // taken out of the page by an earlier step

  let base = pageUrl;
  const b = bases.find((el) => el.attribs.href !== undefined);
  if (b) { try { base = new URL(b.attribs.href, pageUrl).href; } catch {} }
  bases.forEach(remove);
  const R = pageRewriter(tok, base);
  let charset = '';
  for (const el of metas) {
    const at = el.attribs, he = (at['http-equiv'] || '').toLowerCase(), name = (at.name || '').toLowerCase();
    if (!charset) charset = at.charset || (he === 'content-type' && (/charset\s*=\s*["']?([\w-]+)/i.exec(at.content || '') || [])[1]) || '';
    if (he === 'content-security-policy' || he === 'content-security-policy-report-only' || name === 'referrer' || at.charset !== undefined || he === 'content-type') remove(el);
    else if (he === 'refresh') {
      at.content = mapRefresh(at.content || '', R.url);
    }
  }
  // Module scripts import absolute URLs (import("https://cdn.site.com/x.js")) that no attribute
  // rewriting can reach; an import map sends every host the page mentions through the proxy.
  const origins = new Set([new URL(pageUrl).origin]);
  const noteOrigin = (v) => { const o = R.originOf(String(v).trim()); if (o) origins.add(o); };
  for (const el of originEls) noteOrigin(el.attribs.src || el.attribs.href);
  const imports = {}; const scopes = {};
  for (const el of scripts) {
    const type = (el.attribs.type || '').trim().toLowerCase();
    if (type === 'speculationrules') remove(el); // (see htmlstream.js)
    if (type !== 'importmap') continue;
    if (!fragment) try {
      const m = JSON.parse(textOf(el));
      for (const [k, v] of Object.entries(m.imports || {})) { imports[k] = R.url(v); noteOrigin(v); }
      for (const [sc, map] of Object.entries(m.scopes || {})) {
        const out = {}; for (const [k, v] of Object.entries(map)) out[k] = R.url(v);
        scopes[R.url(sc)] = out;
      }
    } catch {}
    remove(el);
  }

  for (const el of urlEls) {
    if (gone(el)) continue;
    const at = el.attribs;
    for (const a of URL_BY_TAG[el.name]) { const v = at[a]; if (v !== undefined) at[a] = `${R.url(v)}`; }
    if (el.name === 'link' && !fragment && !frame && at.href && /(^|\s)icon(\s|$)/i.test(at.rel || '')) at.href = tabIcon(s)(at.href);
  }
  for (const el of srcsetEls) {
    const at = el.attribs;
    for (const a of ['srcset', 'data-srcset', 'imagesrcset']) if (at[a]) at[a] = R.srcset(at[a]);
  }
  // A srcdoc frame is a page of its own (same origin as this one) that never passes through the
  // server, so it's rewritten here, with the page script, or its absolute links would be blocked.
  const jobs = [];
  for (const el of iframes) {
    if (el.attribs.srcdoc === undefined) continue;
    jobs.push(rewriteHtml(el.attribs.srcdoc, base, s, tok, ++docs.n > DOCS_MAX, ident, true, docs).then((v) => { el.attribs.srcdoc = `${v}`; }, () => {}));
  }
  await Promise.all(jobs);
  const formAction = R.url(pageUrl);
  for (const el of forms) {
    if (el.attribs.action === undefined) el.attribs.action = `${formAction}`;
    if (charset && !/^\s*utf-?8\s*$/i.test(charset) && el.attribs['accept-charset'] === undefined) el.attribs['accept-charset'] = charset;
  }
  if (charset && !/^\s*utf-?8\s*$/i.test(charset)) for (const el of scripts) if (el.attribs.src !== undefined && el.attribs.charset === undefined) el.attribs.charset = charset;
  for (const el of integrity) delete el.attribs.integrity;
  // (Frame names are collected once: a lookup per link was slow on pages full of target="_blank",
  // and a name with a quote in it broke the selector and the whole page.)
  const frameNames = new Set(iframes.filter((el) => el.attribs.name !== undefined).map((el) => el.attribs.name));
  // (In a frame, one for a new tab is the page script's to settle: it takes the whole tab, see NEWTAB there.)
  for (const el of targeted) { const t = el.attribs.target; if (!/^_(self|parent|top)$/i.test(t) && !frameNames.has(t) && !(frame && !fragment && t[0] === '_')) el.attribs.target = '_self'; }
  // (<a> whose target is _top/_parent in any letter case, compared the way the selector used to)
  if (!frame) for (const el of targeted) { if (el.name !== 'a' || gone(el)) continue; const t = el.attribs.target; if (t !== undefined) { const l = t.toLowerCase(); if ((l === '_top' && t.length === 4) || (l === '_parent' && t.length === 7)) el.attribs.target = '_self'; } }
  for (const el of styles) setText(el, R.css(textOf(el)));
  for (const el of styled) el.attribs.style = R.css(el.attribs.style);
  if (!fragment && ra) await rwInlineScripts(scripts.filter((el) => !gone(el)), all);

  if (fragment) return print(root, TREE);
  const inject = pageHead(s, tok, pageUrl, base, ident, { frame, ra, imports, scopes, origins });
  if (firstHead) putFirst(firstHead, parse(inject, TREE).children); // (nothing above removes a head or html)
  else if (firstHtml) putFirst(firstHtml, parse(`<head>${inject}</head>`, TREE).children);
  else { // htmlparser2 doesn't add the <html> and <head> a page left out: go right after the doctype
    const dt = root.children.find((n) => n.type === 'directive');
    if (dt) remove(dt);
    putFirst(root, dt ? [dt, ...parse(inject, TREE).children] : parse(inject, TREE).children);
  }
  return print(root, TREE);
}

// "Stream pages": sends a page on while it's still downloading (htmlstream.js). Resolves to null once
// it's all sent, or to the finished page when it was all here before anything was sent (it's small, or
// better in one piece).
const FLUSH_MS = 25; // how long a finished top part waits for the rest, so small pages still go whole
async function streamHtml(up, res, ct, s, tok, pageUrl, ident, frame) {
  const opts = textOptions(s, tok, pageUrl, pageUrl, ident, frame, false), st = createStream(opts);
  const src = decoded(up), it = src[Symbol.asyncIterator]();
  res.on('close', () => { if (!res.writableFinished) src.destroy(); }); // the browser left
  let early = [], size = 0, dec = null, text = '', sent = false, next = it.next();
  const send = async () => {
    const out = st.take(); if (!out) return;
    if (!sent) { sent = true; early = []; text = ''; res.set('Content-Type', 'text/html; charset=utf-8'); }
    if (!res.write(out) && !res.destroyed) await new Promise((r) => { const f = () => { res.off('drain', f); res.off('close', f); r(); }; res.on('drain', f); res.on('close', f); });
  };
  const feed = (t) => { if (!sent) text += t; st.write(t); };
  const start = (buf) => { opts.charset = charsetOf(ct, buf); dec = new TextDecoder(opts.charset); feed(dec.decode(buf, { stream: true })); };
  for (;;) {
    if (st.ready && (!st.hold || size > BODY_MAX / 2) && !sent) { // (a very big page isn't kept whole for its modules)
      // hold the first part briefly
      let t; const quick = await Promise.race([next.then(() => true), new Promise((r) => { t = setTimeout(r, FLUSH_MS, false); })]); clearTimeout(t);
      if (!quick || size > 64 * 1024) await send();
    }
    const { value, done } = await next;
    if (done) break;
    next = it.next(); next.catch(() => {}); // (reported when it's awaited)
    size += value.length;
    if (size > BODY_MAX && !sent) throw new Error('Response too large');
    if (!dec) { // the page may name its character set in its first 4 KB
      early.push(value); if (size < 4096 && !/charset/i.test(ct)) continue;
      const buf = Buffer.concat(early); start(buf);
    } else feed(dec.decode(value, { stream: true }));
    if (sent) await send();
  }
  if (!dec) start(Buffer.concat(early));
  feed(dec.decode()); st.end();
  if (!sent) return st.again ? rewriteHtmlText(text, opts) : st.take();
  await send(); res.end(); return null;
}

// The character set of a page, style sheet or script (buf: its start), found in the order browsers do.
const known = (cs) => { try { if (cs) new TextDecoder(cs); return cs || ''; } catch { return ''; } };
function charsetOf(ct, buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return 'utf-8';
  if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) return buf[0] === 0xff ? 'utf-16le' : 'utf-16be';
  let cs = known((/charset\s*=\s*["']?([\w-]+)/i.exec(ct || '') || [])[1]); if (cs) return cs;
  // (one named in the text, which could be read, can't really be UTF-16: the standard takes it as UTF-8)
  const css = /text\/css/i.test(ct || ''), head = buf.subarray(0, 4096).toString('latin1');
  const m = css ? /^@charset "([\w-]+)";/.exec(head) : /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head.replace(/<!--[\s\S]*?-->/g, ''));
  cs = known(m && m[1]); if (cs) return /^utf-?16/i.test(cs) ? 'utf-8' : cs;
  // Nothing says: UTF-8, unless it can't be. (The last character may be cut off here.)
  let n = buf.length; for (let i = 0; i < 3 && n && buf[n - 1] >= 0x80; i++) if (buf[--n] >= 0xc0) break;
  return isUtf8(buf.subarray(0, n)) ? 'utf-8' : 'windows-1252';
}

// Workers get no page script, so their own requests are routed by this prefix instead.
// (A Request gets its address here as it's made: made again in fetch, its body is lost in Firefox and becomes a
// stream elsewhere. Its url reads as the real one. A worker's own workers are asked for under the "w" token, as in inject.js.)
function workerShim(tok, base) {
  return `;(function(){var PRE=${JSON.stringify('/p/' + tok + '/')},B=${JSON.stringify(base)};
function P(u){try{var s=String(u&&u.href?u.href:u);if(/^(data|blob):/i.test(s)||s.indexOf(PRE)===0)return u;var a=new URL(s,B);
if(a.host===self.location.host){if(a.pathname.indexOf(PRE)===0)return a.pathname+a.search;a=new URL(a.pathname+a.search,B)}if(!/^https?:$/.test(a.protocol))return u;
return PRE+a.protocol.slice(0,-1)+'/'+a.host+a.pathname+a.search}catch(e){return u}}
var OWN=self.location.origin+PRE,Q=self.Request,D=Q&&Object.getOwnPropertyDescriptor(Q.prototype,'url');
if(D)Object.defineProperty(Q.prototype,'url',{configurable:true,enumerable:true,get:function(){var u=D.get.call(this);return u.indexOf(OWN)===0?u.slice(OWN.length).replace('/','://'):u}});
var f=self.fetch;if(f)self.fetch=function(i,o){try{var R=i&&typeof i==='object'&&'url' in i,om=(o&&o.credentials==='omit')||(!(o&&o.credentials)&&R&&i.credentials==='omit');
if(!R)i=P(i);else if((D?D.get.call(i):i.url).indexOf(OWN)!==0)i=new Request(P(i.url),i);if(om){o=Object.assign({},o);var h=new Headers(o.headers||(R?i.headers:undefined));h.set('x-pb-nocreds','1');o.headers=h;o.credentials='same-origin'}}catch(e){}return f.call(this,i,o)};
var X=self.XMLHttpRequest;if(X){var op=X.prototype.open;X.prototype.open=function(m,u){arguments[1]=P(u);return op.apply(this,arguments)}}
['Request','EventSource','Worker'].forEach(function(k){var C=self[k];if(C)self[k]=new Proxy(C,{construct:function(T,a,by){a=[].slice.call(a);if(a.length&&!(a[0]&&typeof a[0]==='object'&&'url' in a[0])){a[0]=P(a[0]);if(k==='Worker'&&String(a[0]).indexOf(PRE)===0)a[0]=PRE.slice(0,-1)+'w/'+a[0].slice(PRE.length)}return Reflect.construct(T,a,by)}})});
if(self.importScripts){var is=self.importScripts;self.importScripts=function(){return is.apply(self,Array.prototype.map.call(arguments,P))}}
var W=self.WebSocket;if(W){var NW=function(u,p){var a=new URL(String(u&&u.href?u.href:u),B);if(a.host!==self.location.host)a=new URL((/^(wss|https):$/.test(a.protocol)?'https':'http')+'://'+a.host+a.pathname+a.search);else return p===undefined?new W(u):new W(u,p);
var t=(self.location.protocol==='https:'?'wss://':'ws://')+self.location.host+P(a.href);return p===undefined?new W(t):new W(t,p)};NW.prototype=W.prototype;['CONNECTING','OPEN','CLOSING','CLOSED'].forEach(function(k){NW[k]=W[k]});self.WebSocket=NW}})();\n`;
}

// Runs the page rewrite on a made-up page, so its code is loaded and compiled before a real one comes.
function warmRewrite() {
  const card = '<a class="a" href="/a?b=1&amp;c=2" target="_blank"><img src="//img.test/a.png" srcset="/a 1x, /b 2x" style="background:url(/c)" alt="x"></a><script>1</script>';
  for (let i = 0; i < 3; i++) rewriteHtmlText('<!DOCTYPE html><html><head><style>a{b:url(/c)}</style></head><body>' + card.repeat(50), textOptions(null, 't'.repeat(49), 'https://site.test/', 'https://site.test/', null, false, true));
}

module.exports = { warmRewrite, realAddressOn, SCRIPT_PATCHES, patchScript, rewriteHtml, streamHtml, charsetOf, workerShim };
