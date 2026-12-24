'use strict';
// What the page script (public/assets/inject.js) does to a page's scripts, on a stand-in page: just enough of a browser for it to run in.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');

const SRC = fs.readFileSync(require.resolve('../public/assets/inject.js'), 'utf8');
const TOK = 't'.repeat(49), OUR = 'https://pb.test', P = `/p/${TOK}/https`;

// opts: u (the page), b (its <base>), ra, referrer, tab (this tab's list), active (somebody just clicked), sandbox (in a frame: its sandbox), plainStyles (as in Chrome)
function page(opts = {}) {
  const real = new URL(opts.u || 'https://site.test/a/page'), went = [], made = [];
  const store = (init) => { const m = new Map(Object.entries(init || {})); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
  class EventTarget { addEventListener() {} removeEventListener() {} }
  class Node extends EventTarget {
    constructor(tag) { super(); this.nodeType = 1; this.tagName = tag; this.at = new Map(); this.kids = []; this.sheet = ''; this.ownerDocument = document; }
    appendChild(c) { this.kids.push(c); if (c && c.nodeType === 3) this.sheet += c.data; return c; }
    insertBefore(c) { return this.appendChild(c); }
    get textContent() { return this.sheet; } set textContent(v) { this.sheet = v; }
    get baseURI() { return OUR + real.pathname; }
  }
  class Element extends Node {
    getAttribute(n) { const v = this.at.get(String(n).toLowerCase()); return v === undefined ? null : v; }
    setAttribute(n, v) { this.at.set(String(n).toLowerCase(), String(v)); }
    setAttributeNS(ns, n, v) { this.at.set(n, String(v)); }
    removeAttribute(n) { this.at.delete(n); } hasAttribute(n) { return this.at.has(n); } getAttributeNames() { return [...this.at.keys()]; }
    append(...c) { for (const x of c) this.sheet += x.data || x; } remove() {}
    get innerHTML() { return this.sheet; } set innerHTML(v) { this.sheet = String(v); }
    get outerHTML() { return this.sheet; }
    insertAdjacentHTML(w, v) { this.sheet += v; }
    attachShadow() { return (this.root = new ShadowRoot()); } get shadowRoot() { return this.root || null; }
    querySelectorAll() { return this.kids; }
  }
  class ShadowRoot extends Element { constructor() { super('#shadow'); } }
  const url = (C, prop, attr) => Object.defineProperty(C.prototype, prop, { configurable: true, enumerable: true, get() { const v = this.at.get(attr); return v === undefined ? '' : new URL(v, OUR).href; }, set(v) { this.at.set(attr, String(v)); } });
  const els = {};
  for (const [tag, name, ...attrs] of [['IMG', 'Image', 'src'], ['SCRIPT', 'Script', 'src'], ['LINK', 'Link', 'href'], ['IFRAME', 'IFrame', 'src'], ['A', 'Anchor', 'href'], ['FORM', 'Form', 'action'], ['BUTTON', 'Button', 'formAction'], ['INPUT', 'Input', 'src', 'formAction'], ['OBJECT', 'Object', 'data'], ['STYLE', 'Style'], ['DIV', 'Div']]) {
    const C = els[tag] = { [name]: class extends Element { constructor() { super(tag); } } }[name];
    for (const a of attrs) url(C, a, a.toLowerCase());
  }
  for (const k of ['origin', 'host', 'pathname']) Object.defineProperty(els.A.prototype, k, { configurable: true, enumerable: true, get() { return new URL(this.at.get('href'), OUR)[k]; } });
  Object.defineProperty(els.SCRIPT.prototype, 'type', { configurable: true, enumerable: true, get() { return this.at.get('type') || ''; }, set(v) { this.at.set('type', String(v)); } });
  Object.defineProperty(els.IFRAME.prototype, 'srcdoc', { configurable: true, enumerable: true, get() { return this.at.get('srcdoc') || ''; }, set(v) { this.at.set('srcdoc', String(v)); } });
  els.FORM.prototype.submit = function () { went.push(this.at.get('action')); };
  class Document extends Node {
    get cookie() { return ''; } get referrer() { return opts.referrer || ''; } get URL() { return OUR + real.pathname; } get documentURI() { return this.URL; }
    get domain() { return 'pb.test'; } set domain(v) { throw new Error('SecurityError'); }
    write(h) { went.push(h); } writeln(h) { went.push(h); }
    createElement(t) { return new els[t.toUpperCase()](); } querySelector() { return null; } querySelectorAll() { return []; } getElementsByTagName() { return []; }
  }
  class CSSStyleDeclaration { setProperty(n, v) { this.set = { ...this.set, [n]: v }; } getPropertyValue(n) { return (this.set || {})[n] || ''; } }
  if (!opts.plainStyles) Object.defineProperty(CSSStyleDeclaration.prototype, 'backgroundImage', { configurable: true, enumerable: true, get() { return this.getPropertyValue('background-image'); }, set(v) { this.set = { 'background-image': v }; } });
  class CSSStyleSheet { insertRule(r) { this.rule = r; } } class CSSGroupingRule { insertRule(r) { this.rule = r; } }
  class MessageEvent { get source() { return null; } get origin() { return ''; } }
  class XMLHttpRequest extends EventTarget { open(m, u) { made.push(u); } send() {} abort() {} setRequestHeader() {} get responseURL() { return ''; } }
  const Made = () => class { constructor(...a) { made.push(...a); } };
  // (The script changes these, so each page gets its own.)
  const own = (C, k) => { const O = class extends C {}; if (k) Object.defineProperty(O.prototype, k, Object.getOwnPropertyDescriptor(C.prototype, k)); return O; };
  let document = null; document = new Document('#document'); document.nodeType = 9; document.readyState = 'loading';
  document.documentElement = new Element('HTML'); document.documentElement.style = new CSSStyleDeclaration();
  if (opts.plainStyles) document.documentElement.style.backgroundImage = '';
  const loc = { protocol: 'https:', host: 'pb.test', origin: OUR, pathname: real.pathname, search: real.search, hash: '', replace: (v) => went.push(v), assign: (v) => went.push(v) };
  Object.defineProperty(loc, 'href', { get: () => OUR + loc.pathname + loc.search, set: (v) => went.push(v) });
  const w = { location: loc, document, console, URL: own(URL), URLSearchParams, Request: own(Request, 'url'), Response: own(Response, 'url'), Headers, Blob, performance: { setResourceTimingBufferSize() {}, getEntriesByName: () => [] }, history: { state: null, pushState() {}, replaceState() {} },
    navigator: { userActivation: { isActive: !!opts.active } }, sessionStorage: store({ __pb_tab: JSON.stringify(opts.tab || {}) }), localStorage: store(), addEventListener() {}, setTimeout() {}, setInterval() {}, clearTimeout() {}, queueMicrotask, postMessage() {}, frames: [],
    fetch: (u) => { made.push(u); return new Promise(() => {}); }, MutationObserver: class { observe() {} }, Node, Element, ShadowRoot, Document, Range: class { createContextualFragment(h) { return h; } }, DOMException,
    CSSStyleDeclaration, CSSStyleSheet, CSSGroupingRule, MessageEvent, XMLHttpRequest, FontFace: Made(), Worker: Made(), EventSource: Made(), cookieStore: {},
    __PB: { u: real.href, b: opts.b || real.href, t: TOK, c: 'k=v', a: 'https://app.test', r: 1, ra: opts.ra ? 1 : 0 } };
  for (const C of Object.values(els)) w[`HTML${C.name}Element`] = C;
  const top = { went: [], location: {} }; Object.defineProperty(top.location, 'href', { set: (v) => top.went.push(v) });
  w.window = w; w.self = w; w.top = w; w.parent = w; document.defaultView = w;
  if ('sandbox' in opts) { const f = new Element('IFRAME'); if (opts.sandbox !== null) f.setAttribute('sandbox', opts.sandbox); w.top = top; w.parent = top; w.frameElement = f; }
  vm.runInNewContext(SRC, w);
  const make = (tag, attrs) => { const el = document.createElement(tag); for (const k in attrs || {}) el.setAttribute(k, attrs[k]); return el; };
  return { w, document, went, made, top, make };
}

test('addresses a script sets go through the server, and read back as it set them', () => {
  const { make } = page(), abs = 'https://cdn.test/x.png?a=1';
  const a = make('a', { HREF: abs }); assert.equal(a.at.get('href'), `${P}/cdn.test/x.png?a=1`); assert.equal(a.getAttribute('Href'), abs); assert.equal(a.href, abs); assert.equal(a.pathname, '/x.png'); assert.equal(a.host, 'cdn.test');
  a.setAttribute('href', 'https://cdn.test'); assert.equal(a.href, 'https://cdn.test/'); assert.equal(a.pathname, '/');
  a.setAttribute('href', '/own?b'); assert.equal(a.at.get('href'), `${P}/site.test/own?b`); assert.equal(a.host, 'pb.test'); assert.equal(a.pathname, '/own');
  const mail = make('a', { href: 'mailto:a@b.test' }); assert.equal(mail.getAttribute('href'), 'mailto:a@b.test');
  const big = 'data:image/png;base64,' + 'A'.repeat(1e5), i = make('img'); i.src = big; assert.equal(i.at.get('src'), big);
  const d = make('div', { class: 'x', data: '/not-an-address', 'data-src': '/y' }); assert.deepEqual([...d.at.values()], ['x', '/not-an-address', '/y']); assert.equal(d.getAttribute('nope'), null);
});
test('a button\'s own form address, an <object>\'s, a font\'s, and rules inside an @media', () => {
  const { w, make, made } = page(), b = make('button'), o = make('object');
  b.formAction = 'https://cdn.test/f'; o.data = 'https://cdn.test/o'; assert.equal(b.at.get('formaction'), `${P}/cdn.test/f`); assert.equal(o.at.get('data'), `${P}/cdn.test/o`);
  new w.FontFace('f', 'url(https://cdn.test/f.woff2)'); assert.equal(made.pop(), `url(${P}/cdn.test/f.woff2)`);
  const r = new w.CSSGroupingRule(); r.insertRule('a{background:url(https://cdn.test/a.png)}'); assert.match(r.rule, new RegExp(`url\\(${P}/cdn.test/a.png\\)`));
});
test('pictures set through el.style, also where the style object keeps its properties itself (Chrome)', () => {
  for (const plainStyles of [false, true]) {
    const { w } = page({ plainStyles }), st = new w.CSSStyleDeclaration(); st.backgroundImage = 'url("https://cdn.test/a.png")';
    assert.equal(st.getPropertyValue('background-image'), `url("${P}/cdn.test/a.png")`); assert.equal(st.backgroundImage, `url("${P}/cdn.test/a.png")`);
  }
});
test('a <style> is right before the browser reads it, however it\'s filled in', () => {
  const { make } = page(), css = '@font-face{src:url(https://cdn.test/f.woff2)}', want = `@font-face{src:url(${P}/cdn.test/f.woff2)}`;
  for (const fill of [(s) => { s.textContent = css; }, (s) => { s.innerHTML = css; }, (s) => s.append(css), (s) => s.appendChild({ nodeType: 3, data: css })]) { const s = make('style'); fill(s); assert.equal(s.sheet, want, String(fill)); }
  const d = make('div'); d.innerHTML = `<style>${css}</style><p>`; assert.equal(d.sheet, `<style>${want}</style><p>`);
  d.innerHTML = '<p title="<img src=/no>">x</p><img src="/yes"><textarea><img src="/no"></textarea>'; assert.equal(d.sheet, `<p title="<img src=/no>">x</p><img src="${P}/site.test/yes"><textarea><img src="/no"></textarea>`);
});
test('scripts in a srcdoc frame, and in what\'s written into the page', () => {
  const { document, make, went } = page(), f = make('iframe'); f.srcdoc = '<script src="https://cdn.test/s.js"></script>';
  assert.ok(f.at.get('srcdoc').endsWith(`<script src="${P}/cdn.test/s.js"></script>`)); assert.match(f.at.get('srcdoc'), /inject\.js/);
  document.write('<script src=//cdn.test/s.js></script>'); assert.equal(went.pop(), `<script src=${P}/cdn.test/s.js></script>`);
});
test('no way of naming pages to load ahead works: the browser would do it without the server', () => {
  const { document, make, went } = page(), a = make('script'), b = make('script', { type: 'speculationrules' }), c = make('script'); a.type = 'speculationrules'; c.setAttributeNS(null, 'type', 'speculationrules');
  for (const s of [a, b, c]) assert.equal(s.at.get('type'), 'x-speculationrules');
  document.write('<script type="speculationrules">{}</script>'); assert.equal(went.pop(), '<script type="x-speculationrules">{}</script>');
  const m = make('script', { type: 'module' }); assert.equal(m.at.get('type'), 'module');
});
test('a component written in the page (declarative shadow DOM) is watched once a script reaches for it', () => {
  const { make } = page(), host = make('div'); host.root = make('div'); const link = make('a'); link.at.set('target', '_blank'); link.at.set('href', 'https://cdn.test/q'); host.root.kids.push(link);
  assert.equal(host.shadowRoot, host.root); assert.equal(link.at.get('target'), '_self'); assert.equal(link.at.get('href'), `${P}/cdn.test/q`);
});
test('a pop-up nobody clicked for is blocked, one that was opens in this tab', () => {
  const quiet = page(); assert.equal(quiet.w.open('https://ads.test/'), null); assert.equal(quiet.w.open(''), null); assert.deepEqual(quiet.went, []);
  quiet.w.open('https://ads.test/x', '_self'); assert.deepEqual(quiet.went, [`${P}/ads.test/x`]); // (not a pop-up)
  const clicked = page({ active: true }); assert.equal(clicked.w.open('/next').document, clicked.document); assert.deepEqual(clicked.went, [`${P}/site.test/next`]);
});
test('a new window from a frame takes the tab, unless the frame is sandboxed', () => {
  for (const [sandbox, target, inTop] of [[null, '_blank', true], [null, '_self', false], ['allow-scripts allow-popups', '_blank', false], ['allow-popups allow-top-navigation-by-user-activation', '', true]]) {
    const f = page({ active: true, sandbox }); f.w.open('/watch', target);
    assert.deepEqual([f.top.went.length, f.went.length], inTop ? [1, 0] : [0, 1], `${sandbox} ${target}`);
  }
});
test('document.referrer names the page before, in full only on the same site', () => {
  const ref = (referrer, tab, u) => page({ referrer, tab, u }).document.referrer;
  assert.equal(ref(`${OUR}/start?a=1`, { '/start?a=1': 'https://site.test' }), 'https://site.test/start?a=1');
  assert.equal(ref(`${OUR}/start?a=1`, { '/start?a=1': 'https://other.test' }), 'https://other.test/');
  assert.equal(ref(`${OUR}/`, { '/': 'https://other.test' }, 'https://site.test/'), ''); // (this page's own address: it was reloaded)
  assert.equal(ref(`${OUR}${P}/other.test/secret`), 'https://other.test/'); assert.equal(ref(`${OUR}/unknown`), ''); assert.equal(ref(''), '');
});
test('a page\'s own <base>, document.domain and cookieStore', () => {
  const { w, document } = page({ b: 'https://site.test/app/' }); assert.equal(document.baseURI, `${OUR}/app/`);
  assert.equal(page({ b: 'https://cdn.test/app/' }).document.baseURI, 'https://cdn.test/app/'); assert.equal(page({ b: 'https://site.test/app/', ra: true }).document.baseURI, 'https://site.test/app/');
  document.domain = 'site.test'; assert.equal(document.domain, 'pb.test'); assert.equal('cookieStore' in w, false);
});
test('workers: their own address, and a blob: one\'s requests go through the server', async () => {
  const { w, made } = page(); for (const u of ['/w.js', `${OUR}${P}/site.test/w.js`, new URL(`${OUR}${P}/site.test/w.js`)]) { new w.Worker(u); assert.equal(made.pop(), `/p/${TOK}w/https/site.test/w.js`); }
  const [, shim] = /\n(  function blobShim[\s\S]*?\n  \})\n/.exec(SRC), asked = [], Real = Request, note = class { constructor(u) { asked.push(String(u)); } };
  const self = { fetch: async (i) => { asked.push(typeof i === 'string' ? i : [i.raw, await i.text()].join(' ')); }, Worker: note, EventSource: note, Headers };
  self.Request = class extends Real { constructor(u, o) { super(u, o); this.raw = typeof u === 'string' ? u : u.raw; } }; Object.defineProperty(self.Request.prototype, 'url', Object.getOwnPropertyDescriptor(Real.prototype, 'url'));
  const run = (code) => vm.runInNewContext(`${shim};blobShim('${OUR}','/p/${TOK}/','https://site.test');Request=self.Request;(async()=>{${code}})()`, { self, URL, Headers, Request: self.Request, Proxy, Reflect, Object, String });
  await run(`new self.EventSource('https://cdn.test/es');new self.Worker('https://site.test/w.js');await self.fetch('https://cdn.test/f');var q=new self.Request('https://cdn.test/r',{method:'POST',body:'hi'});self.seen=q.url;await self.fetch(q)`);
  assert.deepEqual(asked, [`${OUR}${P}/cdn.test/es`, `${OUR}/p/${TOK}w/https/site.test/w.js`, `${OUR}${P}/cdn.test/f`, `${OUR}${P}/cdn.test/r hi`]); assert.equal(self.seen, 'https://cdn.test/r');
});
