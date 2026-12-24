/* Runs inside every proxied page.
 * Routes the page's own script requests through the proxy, keeps the page on its real path,
 * and starts the toolbar (chrome-ui.js: address, back/forward, favorites, settings) on the main page. */
(function main() {
  'use strict';
  var C = window.__PB; if (!C || window.__PB_ON) return; window.__PB_ON = 1;
  // This script's own address (with its version), for srcdoc frames written later; see srcdoc().
  var SELF_SRC = '/__pb/inject.js'; try { var cs = document.currentScript, ss = cs && cs.getAttribute('src'); if (ss && ss.indexOf('/__pb/inject.js') === 0) SELF_SRC = ss; } catch (e) {}
  // The toolbar's settings key (see /__pb/ui). Taken once into this closure and removed from the
  // page right away, so scripts that run later can't read it. Kept out of __PB because srcdoc
  // frames copy their parent's __PB.
  var UIK = window.__PBK; try { delete window.__PBK; } catch (e) {} if (window.__PBK !== undefined) { try { window.__PBK = undefined; } catch (e) {} }
  // The shared toolbar (chrome-ui.js, loaded right after this script) hands itself over here: the
  // setter takes it into this closure and removes the property, so page scripts can't reach it.
  var CHROME = null;
  if (window.top === window) { try { Object.defineProperty(window, '__PB_CHROME', { configurable: true, set: function (f) { CHROME = f; try { delete window.__PB_CHROME; } catch (e) {} } }); } catch (e) {} }
  // A srcdoc frame's own location is about:srcdoc; it shares (and acts on) its parent's origin.
  var ABOUT = location.protocol === 'about:';
  var ORIGIN = ABOUT && self.origin && self.origin !== 'null' ? self.origin : location.protocol + '//' + location.host;
  var HOST = ORIGIN.replace(/^[a-z]+:\/\//, '');
  var HOSTNAME = HOST.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  var TOK = C.t, PREFIX = '/p/' + TOK + '/', OURS = ORIGIN + PREFIX;
  var APP = ''; try { APP = new URL(C.a).origin; } catch (e) {}
  var RE = new RegExp('^/p/' + TOK + '/(https?)/([^/?#]+)(.*)$');
  var SITE = new URL(C.u).origin;
  try { Object.defineProperty(window, '__PB_SITEHOST', { value: new URL(C.u).hostname, configurable: true }); } catch (e) {}
  var TOPFRAME = window.top === window;
  // A frame from the same site as the page around it. In a real browser the parent can read such
  // a frame's address, and sites check it (Instagram's captcha only loads once its helper frame
  // reads as /common/referer_frame.php), so these frames take their real path too.
  var SAMEFRAME = false;
  if (!TOPFRAME) { try { SAMEFRAME = !!window.parent.__PB_REALURL && new URL(window.parent.__PB_REALURL()).origin === SITE; } catch (e) {} }
  var REALPATH = TOPFRAME || SAMEFRAME;

  // The main page takes its real path as its address (x.com/home shows as <server>/home),
  // so the site's own router sees the URL it expects.
  if (REALPATH && location.pathname.indexOf(PREFIX) === 0) {
    try { var r0 = new URL(C.u); history.replaceState(history.state, '', r0.pathname + r0.search + location.hash); } catch (e) {}
  }
  var lastHref = null, lastReal = ''; // (asked for with every address a page uses: worked out again only when it changes)
  function realUrl() {
    if (ABOUT) return C.u;
    var href = location.href;
    if (href !== lastHref) {
      var path = location.pathname + location.search + location.hash, m = RE.exec(path);
      lastReal = m ? m[1] + '://' + m[2] + (m[3] || '/') : SITE + path; lastHref = href;
    }
    return lastReal;
  }
  function realBase() { return C.b !== C.u ? C.b : realUrl(); }
  function toProxy(abs) { return pathOf(new URL(abs)); }
  function pathOf(u) {
    return PREFIX + u.protocol.slice(0, -1) + '/' + u.host + u.pathname + u.search + u.hash;
  }
  // Most addresses are plain ones, "/path?query" or "https://host/path?query", that the URL parser would leave
  // exactly as written: those only need the start put in front, which is several times faster. (The same
  // rules as PLAIN_URL in the server's urls.js, a little stricter: anything with "/." in it is parsed.)
  var PLAIN = /^(?:(https?):\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]+))?(\/(?!\/)[A-Za-z0-9._~\/-]*(?:\?[A-Za-z0-9._~\/=&-]+)?)$/;
  var baseHref = null, baseStart = ''; // the page's address, and how its site's addresses start here
  function plain(s) {
    var m = PLAIN.exec(s); if (!m || s.indexOf('/.') >= 0) return null;
    if (m[2]) {
      if (m[2] === HOSTNAME || m[2].indexOf('xn--') >= 0 || (APP && m[1] + '://' + m[2] === APP)) return null;
      return PREFIX + m[1] + '/' + m[2] + m[3];
    }
    if (s.indexOf('/__pb/') === 0) return null;
    var b = realBase(); if (b !== baseHref) { var u = new URL(b); baseStart = /^https?:$/.test(u.protocol) ? PREFIX + u.protocol.slice(0, -1) + '/' + u.host : ''; baseHref = b; }
    return baseStart && baseStart + s;
  }
  // Turn any URL a script uses into one that goes through the proxy.
  function P(input) {
    if (input == null) return input;
    var s = String(input);
    if (s.indexOf(PREFIX) === 0) return input; // already ours
    var f = plain(s); if (f) return f;
    s = s.trim();
    if (!s || /^(javascript|data|blob|about|mailto|tel):|^#/i.test(s)) return input;
    try {
      if (s.indexOf(PREFIX) === 0 || s.indexOf('/__pb/') === 0) return input;
      var abs;
      if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.indexOf('//') === 0) {
        abs = /^https?:\/\//i.test(s) ? new URL(s) : new URL(s, realUrl());
        if (APP && abs.origin === APP) return input; // the Proxy Browser app opens as itself
        // Our own host, with or without the port (link shims can drop it) -> the real site.
        if (abs.host === HOST || abs.hostname === HOSTNAME) {
          if (abs.pathname.indexOf(PREFIX) === 0 || abs.pathname.indexOf(ICONS) === 0) return input;
          abs = new URL(abs.pathname + abs.search + abs.hash, realUrl()); // our host -> the real site
        }
      } else abs = new URL(s, realBase());
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return input;
      // hCaptcha frames read the embedding site's host from their address; give them the real one.
      if (abs.hash && /(^|\.)hcaptcha\.com$/i.test(abs.hostname)) {
        var hn = location.hostname || HOST.replace(/:\d+$/, ''), real = new URL(SITE).hostname;
        abs.hash = abs.hash.replace(/([#&]host=)([^&]*)/, function (m, k, v) { return decodeURIComponent(v) === hn ? k + encodeURIComponent(real) : m; });
      }
      return pathOf(abs);
    } catch (e) { return input; }
  }
  // Tab icons the server drew (lib/tabicons.js) have the site's own address in ?u=.
  var ICONS = '/__pb/i/';
  function iconFrom(s) { return new URLSearchParams(s.slice(s.indexOf('?')).replace(/#.*/, '')).get('u'); }
  var iconWas = new Map(); // a tab icon as drawn here -> the address the site gave it (see drawIcons)
  // The reverse: show page scripts the real address, so checks like
  // link.getAttribute('href') === 'https://cdn.site.com/app.css' still match.
  function U(v) {
    if (typeof v !== 'string') return v;
    var s = v.indexOf(OURS) === 0 || v.indexOf(ORIGIN + ICONS) === 0 ? v.slice(ORIGIN.length) : v;
    if (s.indexOf(PREFIX) !== 0) return iconWas.get(s) || (s.indexOf(ICONS) === 0 ? iconFrom(s) : v);
    var m = RE.exec(s); return m ? m[1] + '://' + m[2] + (m[3] || '/') : v;
  }

  // Replaces a constructor with one that gets its arguments through fix. (A Proxy, so its constants,
  // subclasses of it and X.prototype.constructor work as they do on the original.)
  function wrapCtor(w, k, fix) {
    var R = w[k]; if (!R) return;
    var N = new Proxy(R, { construct: function (T, a, by) { return Reflect.construct(T, fix([].slice.call(a)), by === N ? T : by); } });
    try { R.prototype.constructor = N; } catch (e) {}
    w[k] = N;
  }

  // --- requests ---
  var oFetch = window.fetch;
  // A Request gets its address on this server as it's made: made again later (in fetch), its body would
  // become a stream, which browsers only send over HTTP/2 or not at all. Its url reads as the real one.
  var rawReqUrl = function (q) { return q.url; };
  try {
    var dReq = Object.getOwnPropertyDescriptor(Request.prototype, 'url');
    window.Request = new Proxy(window.Request, { construct: function (R, a, by) {
      if (a.length && !(a[0] && typeof a[0] === 'object' && 'url' in a[0])) { a = [].slice.call(a); a[0] = P(a[0]); }
      return Reflect.construct(R, a, by);
    } });
    Object.defineProperty(Request.prototype, 'url', { configurable: true, enumerable: dReq.enumerable, get: function () { return realResponseUrl(dReq.get.call(this)); } });
    rawReqUrl = function (q) { try { return dReq.get.call(q); } catch (e) { return q.url; } };
  } catch (e) {}
  // Cookies a script just set travel to the server in a request of their own. Until that's confirmed,
  // the page's requests carry them too, so the site gets the new cookie (consent banners, A/B tests,
  // login tokens) without them waiting for it. Those that can't (many cookies at once, or a request the
  // browser won't add a header or the page's address to) wait.
  var cookieBusy = 0, cookieWait = Promise.resolve(), cookiesOut = [], cookieNo = 0, cookieRun = Math.random().toString(36).slice(2);
  function carried() {
    if (!cookiesOut.length || document.querySelector('meta[name="referrer" i]')) return '';
    try { var v = encodeURIComponent(JSON.stringify(cookiesOut)); return v.length <= 4000 ? v : ''; } catch (e) { return ''; }
  }
  if (oFetch) window.fetch = function (input, init) {
    var self = this, carry = '';
    try {
      var isReq = input && typeof input === 'object' && 'url' in input;
      // credentials: 'omit' would also drop this browser's session cookie, so the request goes with
      // it and a flag that tells the server to send the site no cookies.
      var omit = (init && init.credentials === 'omit') || (!(init && init.credentials) && isReq && input.credentials === 'omit');
      if (!isReq) input = P(input); else if (rawReqUrl(input).indexOf(OURS) !== 0) input = new Request(P(input.url), input);
      if (omit) {
        init = Object.assign({}, init);
        var h = new Headers(init.headers || (isReq ? input.headers : undefined)); h.set('x-pb-nocreds', '1');
        init.headers = h; init.credentials = 'same-origin';
      }
      if (cookieBusy && !(init && (init.mode === 'no-cors' || init.referrer != null || init.referrerPolicy)) && String(isReq ? rawReqUrl(input) : input).replace(ORIGIN, '').indexOf(PREFIX) === 0
          && !(isReq && (input.mode === 'no-cors' || input.referrerPolicy || !input.referrer)) && (carry = carried())) {
        var ch = new Headers(init && init.headers || (isReq ? input.headers : undefined)); ch.set('x-pb-cookies', carry);
        init = Object.assign({}, init, { headers: ch });
      }
    } catch (e) { carry = ''; }
    var go = function () { return oFetch.call(self, input, init).then(function (r) { syncCookies(r.headers.get('x-pb-cookie')); return r; }); };
    return cookieBusy && !carry ? cookieWait.then(go, go) : go();
  };
  var oOpen = XMLHttpRequest.prototype.open, oSend = XMLHttpRequest.prototype.send, oHead = XMLHttpRequest.prototype.setRequestHeader;
  var oAbort = XMLHttpRequest.prototype.abort;
  XMLHttpRequest.prototype.abort = function () { this.__pbWait = null; return oAbort.call(this); };
  XMLHttpRequest.prototype.open = function (m, url, async) {
    this.__pbWait = null; // (a request still waiting below is given up by abort() or a new open())
    if (!this.__pbHooked) { this.__pbHooked = 1; this.addEventListener('readystatechange', function () { if (this.readyState === 2) syncCookies(this.getResponseHeader('x-pb-cookie')); }); }
    this.__pbSync = arguments.length > 2 && !async;
    arguments[1] = P(url); return oOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    var x = this, a = arguments;
    if (cookieBusy) { var c = carried(); if (c) try { oHead.call(x, 'x-pb-cookies', c); return oSend.apply(x, a); } catch (e) { if (x.readyState !== 1) throw e; } }
    if (cookieBusy && !x.__pbSync) { var w = x.__pbWait = {}; cookieWait.then(function () { if (x.__pbWait === w) try { oSend.apply(x, a); } catch (e) {} }); return; }
    return oSend.apply(this, arguments);
  };
  // Scripts that resolve paths against a response's address (video players reading a playlist)
  // must see the real site's address, not this server's.
  function realResponseUrl(v) {
    if (typeof v !== 'string' || v.indexOf(ORIGIN + '/') !== 0) return v;
    var path = v.slice(ORIGIN.length);
    if (path.indexOf(PREFIX) === 0) return U(path);
    return path.indexOf('/__pb/') === 0 ? v : SITE + path;
  }
  [[window.Response, 'url'], [window.XMLHttpRequest, 'responseURL']].forEach(function (p) {
    try {
      var d = Object.getOwnPropertyDescriptor(p[0].prototype, p[1]);
      Object.defineProperty(p[0].prototype, p[1], { configurable: true, enumerable: d.enumerable, get: function () { return realResponseUrl(d.get.call(this)); } });
    } catch (e) {}
  });
  if (navigator.sendBeacon) { var oB = navigator.sendBeacon.bind(navigator); navigator.sendBeacon = function (u, d) { return oB(P(u), d); }; }
  var firstUrl = function (a) { if (a.length) a[0] = P(a[0]); return a; };
  wrapCtor(window, 'EventSource', firstUrl); wrapCtor(window, 'Audio', firstUrl);
  // WebSockets go through the server too (wss://gateway.site.com -> wss://<server>/p/.../https/gateway.site.com).
  function WSP(u) {
    var s = String(u && u.href ? u.href : u);
    var a; try { a = new URL(s, realUrl()); } catch (e) { return s; }
    if (!/^(wss?|https?):$/.test(a.protocol)) return s; // (the browser refuses it)
    if (a.host === HOST) { if (a.pathname.indexOf(PREFIX) === 0) return s; a = new URL(a.pathname + a.search, SITE); }
    var sch = /^(wss|https):$/.test(a.protocol) ? 'https' : 'http';
    return (ORIGIN.indexOf('https:') === 0 ? 'wss://' : 'ws://') + HOST + PREFIX + sch + '/' + a.host + a.pathname + a.search;
  }
  function WSU(v) { // the real address back, for ws.url
    var m = typeof v === 'string' && /^wss?:\/\/[^/]+(\/p\/[^/]+\/(https?)\/(.*))$/.exec(v);
    return m && m[1].indexOf(PREFIX) === 0 ? (m[2] === 'https' ? 'wss://' : 'ws://') + m[3] : v;
  }
  if (window.WebSocket) {
    var WS = window.WebSocket;
    wrapCtor(window, 'WebSocket', function (a) { if (a.length) a[0] = WSP(a[0]); return a; });
    try { var dUrl = Object.getOwnPropertyDescriptor(WS.prototype, 'url'); Object.defineProperty(WS.prototype, 'url', { configurable: true, enumerable: dUrl.enumerable, get: function () { return WSU(dUrl.get.call(this)); } }); } catch (e) {}
  }
  // WebRTC would let any page learn your real IP (it asks STUN servers from your own connection,
  // which never passes through the server). With WebRTC Masking on (the default), connections are
  // kept to relays with none configured, so no address is ever gathered: calls won't connect, and
  // nothing leaks. With it off, WebRTC works normally and pages can see your real IP.
  function noRtc(w) {
    try {
      if (C.r === 0 || !w || w.__PB_RTC) return; w.__PB_RTC = 1;
      ['RTCPeerConnection', 'webkitRTCPeerConnection'].forEach(function (k) {
        var R = w[k]; if (!R) return;
        var fix = function (c) { c = Object.assign({}, c || {}); c.iceServers = []; c.iceTransportPolicy = 'relay'; return c; };
        wrapCtor(w, k, function (a) { a[0] = fix(a[0]); return a; });
        var sc = R.prototype.setConfiguration; if (sc) R.prototype.setConfiguration = function (c) { return sc.call(this, fix(c)); };
      });
    } catch (e) {}
  }
  noRtc(window);
  // Browser Impersonation, in a browser that isn't Chromium-based: the server presents it to sites
  // as current Chrome, so page scripts see the same identity.
  function asChrome(w) {
    var I = C.i;
    try {
      if (!I || !w || w.__PB_UA) return; w.__PB_UA = 1;
      var NP = w.Navigator && w.Navigator.prototype; if (!NP) return;
      var def = function (k, v) { try { Object.defineProperty(NP, k, { get: function () { return v; }, configurable: true, enumerable: true }); } catch (e) {} };
      var brands = I.b.map(function (b) { return { brand: b.brand, version: b.version }; });
      var full = I.b.map(function (b) { return { brand: b.brand, version: b.version === '24' ? '24.0.0.0' : I.v }; });
      var low = { brands: brands, mobile: I.m, platform: I.p };
      var uad = { brands: brands, mobile: I.m, platform: I.p, toJSON: function () { return low; },
        getHighEntropyValues: function (hints) {
          var all = { architecture: I.m ? '' : 'x86', bitness: I.m ? '' : '64', model: I.m ? 'K' : '', platformVersion: I.m ? '10.0.0' : '15.0.0',
            uaFullVersion: I.v, fullVersionList: full, wow64: false, formFactors: [I.m ? 'Mobile' : 'Desktop'] };
          var out = { brands: brands, mobile: I.m, platform: I.p };
          (hints || []).forEach(function (h) { if (h in all) out[h] = all[h]; });
          return Promise.resolve(out);
        } };
      def('userAgent', I.ua); def('appVersion', I.ua.replace(/^Mozilla\//, '')); def('platform', I.np);
      def('vendor', 'Google Inc.'); def('userAgentData', uad); def('oscpu', undefined); def('productSub', '20030107');
      if (!w.chrome) try { w.chrome = { app: { isInstalled: false }, runtime: {} }; } catch (e) {}
    } catch (e) {}
  }
  asChrome(window);
  // A worker made from a blob: address (how sites start one whose code is on their CDN) never passes
  // through the server, so what routes its requests is put in front of its code here. (The server does it
  // for the others: workerShim in rewrite.js. This one spells out the origin, which a blob: worker's own
  // location doesn't have.)
  function blobShim(O, PRE, SITE) {
    var P = function (u) {
      try {
        var a = new URL(String(u)); if (!/^https?:$/.test(a.protocol)) return u;
        if (a.origin === O) { if (a.pathname.indexOf(PRE) === 0) return u; a = new URL(SITE + a.pathname + a.search); }
        return O + PRE + a.protocol.slice(0, -1) + '/' + a.host + a.pathname + a.search;
      } catch (e) { return u; }
    };
    var f = self.fetch, X = self.XMLHttpRequest, is = self.importScripts, W = self.WebSocket;
    if (f) self.fetch = function (i, o) {
      try {
        var R = i && typeof i === 'object' && 'credentials' in i, omit = (o && o.credentials === 'omit') || (!(o && o.credentials) && R && i.credentials === 'omit');
        if (!R) i = P(i); else if (P(i.url) !== i.url) i = new Request(P(i.url), i);
        if (omit) { var h = new Headers((o && o.headers) || (R ? i.headers : undefined)); h.set('x-pb-nocreds', '1'); o = Object.assign({}, o, { headers: h, credentials: 'same-origin' }); }
      } catch (e) {}
      return f.call(this, i, o);
    };
    if (X) { var op = X.prototype.open; X.prototype.open = function (m, u) { arguments[1] = P(u); return op.apply(this, arguments); }; }
    if (is) self.importScripts = function () { return is.apply(self, [].map.call(arguments, P)); };
    if (W) self.WebSocket = new Proxy(W, { construct: function (T, a, by) {
      a = [].slice.call(a); var u = String(a[0]).replace(/^ws(s?):/i, 'http$1:'), v = P(u);
      if (v !== u) a[0] = v.replace(/^http/, 'ws');
      return Reflect.construct(T, a, by);
    } });
  }
  var blobs = new Map(), makeUrl = URL.createObjectURL, dropUrl = URL.revokeObjectURL; // blob: address -> its blob
  URL.createObjectURL = function (b) { var u = makeUrl.apply(URL, arguments); if (b instanceof Blob) blobs.set(u, b); return u; };
  URL.revokeObjectURL = function (u) { blobs.delete(String(u)); return dropUrl.apply(URL, arguments); };
  // Workers started from another site's address must come through the proxy too.
  function workerUrl(url) {
    var u = P(url && url.href ? url.href : url), b = blobs.get(String(u));
    if (b) {
      var own = makeUrl.call(URL, new Blob(['(' + blobShim + ')(' + [ORIGIN, PREFIX, SITE].map(function (x) { return JSON.stringify(x); }).join(',') + ');\n', b], { type: b.type || 'text/javascript' }));
      setTimeout(function () { dropUrl.call(URL, own); }, 30000);
      return own;
    }
    // (its own address, so a saved copy of the same file as an ordinary script isn't used: see /p/ on the server)
    return typeof u === 'string' && u.indexOf(PREFIX) === 0 ? '/p/' + TOK + 'w/' + u.slice(PREFIX.length) : u;
  }
  wrapCtor(window, 'Worker', function (a) { if (a.length) a[0] = workerUrl(a[0]); return a; });
  // (Shared ones are told apart by their address, so a blob: one keeps its own.)
  wrapCtor(window, 'SharedWorker', function (a) { if (a.length && !blobs.has(String(a[0]))) a[0] = workerUrl(a[0]); return a; });
  // New windows open in this tab (a popup would leave the proxy).
  // Meta's link shims (l.instagram.com/?u=..., l.facebook.com/l.php?u=...) only show a warning
  // before going to u, so go to u directly.
  function unshim(s) {
    try {
      var a = new URL(s, realUrl());
      if (/^(l|lm)\.(instagram|facebook|messenger)\.com$/i.test(a.hostname) && a.searchParams.get('u')) return a.searchParams.get('u');
    } catch (e) {}
    return s;
  }
  function openHere(v) { location.href = P(unshim(String(v && v.href ? v.href : v))); }
  // A script that opens a blank window and fills in its address later (Instagram does this for any
  // link it thinks leads elsewhere, which here includes its own pages) gets a stand-in window, and
  // this tab goes wherever that stand-in is sent. Opening about:blank for real would end up there.
  function blankWindow() {
    var gone = false, go = function (v) { if (gone || v == null || v === '' || /^about:blank$/i.test(String(v))) return; gone = true; openHere(v); };
    var loc = { assign: go, replace: go, reload: function () {}, toString: function () { return 'about:blank'; } };
    try { Object.defineProperty(loc, 'href', { get: function () { return 'about:blank'; }, set: go }); } catch (e) {}
    var w = { closed: false, opener: null, name: '', focus: function () {}, blur: function () {}, postMessage: function () {},
      close: function () { gone = true; w.closed = true; },
      document: { write: function () {}, writeln: function () {}, open: function () { return this; }, close: function () {} } };
    try { Object.defineProperty(w, 'location', { get: function () { return loc; }, set: go }); } catch (e) {}
    w.window = w; w.self = w;
    return w;
  }
  window.open = function (u, target) {
    var s = u == null ? '' : String(u && u.href ? u.href : u).trim();
    if (!s || /^about:blank$/i.test(s)) return blankWindow();
    // A named frame on this page: load it there, as a browser would.
    var t = target == null ? '' : String(target);
    if (t && !/^_(blank|new|self|top|parent)$/i.test(t)) {
      try { var f = document.querySelector('iframe[name="' + t.replace(/["\\]/g, '\\$&') + '"]'); if (f) { f.src = unshim(s); return f.contentWindow; } } catch (e) {}
    }
    openHere(s); return window;
  };

  // --- element URLs set by script ---
  var props = [['HTMLImageElement', 'src'], ['HTMLScriptElement', 'src'], ['HTMLLinkElement', 'href'], ['HTMLIFrameElement', 'src'],
    ['HTMLSourceElement', 'src'], ['HTMLMediaElement', 'src'], ['HTMLVideoElement', 'poster'], ['HTMLAnchorElement', 'href'], ['HTMLAreaElement', 'href'], ['HTMLFormElement', 'action'],
    ['HTMLEmbedElement', 'src'], ['HTMLTrackElement', 'src'], ['HTMLInputElement', 'src']];
  props.forEach(function (p) {
    var proto = window[p[0]] && window[p[0]].prototype; if (!proto) return;
    var d = Object.getOwnPropertyDescriptor(proto, p[1]); if (!d || !d.set) return;
    Object.defineProperty(proto, p[1], { configurable: true, enumerable: d.enumerable,
      get: function () { return U(d.get.call(this)); }, set: function (v) { d.set.call(this, P(v)); } });
  });
  ['HTMLImageElement', 'HTMLSourceElement'].forEach(function (k) {
    var proto = window[k] && window[k].prototype, d = proto && Object.getOwnPropertyDescriptor(proto, 'srcset'); if (!d || !d.set) return;
    Object.defineProperty(proto, 'srcset', { configurable: true, enumerable: d.enumerable,
      get: function () { return mapSrcset(d.get.call(this), U); }, set: function (v) { d.set.call(this, srcset(v)); } });
  });
  // The parts of a link's address, which routers compare with location's to tell their own links from
  // others. A link to this site keeps this server's host, because that's what location says too (unless
  // the site is shown its real address).
  ['HTMLAnchorElement', 'HTMLAreaElement'].forEach(function (n) {
    var proto = window[n] && window[n].prototype; if (!proto) return;
    ['origin', 'protocol', 'host', 'hostname', 'port', 'pathname'].forEach(function (k) {
      var d = Object.getOwnPropertyDescriptor(proto, k); if (!d || !d.get) return;
      Object.defineProperty(proto, k, { configurable: true, enumerable: d.enumerable,
        get: function () {
          var h = this.href; if (k !== 'pathname' && !RA && h.indexOf(SITE + '/') === 0) return d.get.call(this);
          try { return new URL(h)[k]; } catch (e) { return d.get.call(this); }
        },
        set: d.set && function (v) { try { var u = new URL(this.href); u[k] = v; this.href = u.href; } catch (e) { d.set.call(this, v); } } });
    });
    proto.toString = function () { return this.href; };
  });
  // Markup a script puts in the page: the browser starts loading its pictures and frames as it reads it,
  // before the observer below can give them their addresses here, so each would be asked for twice (once
  // at the wrong address). These get theirs in the text itself. What isn't plain to read is left to the observer.
  var LOADS = /<(?:img|source|iframe|video|audio|embed|link|track)[\s\/]/i, LOADTAG = /^(?:img|source|iframe|video|audio|embed|link|track)$/i;
  var TAG = /<(?:!--|([a-z][^\s\/>]*))/gi, ATTR = /[\s\/]*([^\s\/>="']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/y;
  function markup(h) {
    if (h == null) return h;
    var s = String(h), out = '', done = 0, a;
    if (s.indexOf('<') < 0 || !LOADS.test(s)) return s;
    TAG.lastIndex = 0;
    // (Every tag is gone through, so that what's only text, in a title="..." or a <textarea>, stays as it is.)
    for (var m; (m = TAG.exec(s));) {
      var at = ATTR.lastIndex = TAG.lastIndex, load = m[1] && LOADTAG.test(m[1]);
      if (!m[1]) { at = s.indexOf('-->', at); if (at < 0) break; TAG.lastIndex = at; continue; }
      while ((a = ATTR.exec(s))) {
        at = ATTR.lastIndex; if (!load) continue;
        var k = a[1].toLowerCase(), v = a[2] || a[3] || a[4];
        if (!v || !(k === 'src' || k === 'srcset' || k === 'href' || k === 'poster') || /&(?!amp;|[A-Za-z0-9]+=)/.test(v)) continue;
        var n = k === 'srcset' ? srcset(v) : P(v), e = at - (a[4] ? 0 : 1);
        if (n !== v && !(a[4] && at === s.length)) { out += s.slice(done, e - v.length) + n; done = e; }
      }
      if (/^(?:script|style|textarea|title|xmp|noscript)$/i.test(m[1])) { var z = s.slice(at).search(new RegExp('</' + m[1], 'i')); if (z < 0) break; at += z; }
      TAG.lastIndex = at;
    }
    return done ? out + s.slice(done) : s;
  }
  // Markup read back from the page (an editor saving what was written in it) has the real addresses.
  var ourLinks = new RegExp('(?:' + ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')?' + PREFIX + '(https?)/', 'g');
  [[Element, 'innerHTML'], [Element, 'outerHTML'], [window.ShadowRoot, 'innerHTML']].forEach(function (p) {
    var d = p[0] && Object.getOwnPropertyDescriptor(p[0].prototype, p[1]); if (!d || !d.get) return;
    Object.defineProperty(p[0].prototype, p[1], { configurable: true, enumerable: d.enumerable, set: d.set && function (v) { var n = markup(v); d.set.call(this, n !== v && /^(SCRIPT|STYLE|TEXTAREA|TITLE)$/.test(this.tagName) ? v : n); }, // (those hold text)
      get: function () { var v = d.get.call(this); return v.indexOf(PREFIX) < 0 ? v : v.replace(ourLinks, '$1://'); } });
  });
  [[Element, 'insertAdjacentHTML', 1], [Range, 'createContextualFragment', 0]].forEach(function (p) {
    var o = p[0].prototype[p[1]]; if (!o) return;
    p[0].prototype[p[1]] = function () { if (arguments.length > p[2]) arguments[p[2]] = markup(arguments[p[2]]); return o.apply(this, arguments); };
  });
  // A script from another host written into the page would be blocked before the observer below could
  // give it its address here, and it isn't tried again.
  ['write', 'writeln'].forEach(function (k) {
    var o = Document.prototype[k];
    Document.prototype[k] = function () {
      return o.apply(this, [].map.call(arguments, function (h) {
        return String(h).replace(/(<script\b[^>]*?\ssrc\s*=\s*)(["']?)([^"'\s>]+)\2/gi, function (m, pre, q, u) { return pre + q + P(u) + q; });
      }));
    };
  });
  var URLATTR = { src: 1, href: 1, action: 1, poster: 1, formaction: 1, data: 1 };
  // The ones that hold an address on some elements only (elsewhere they're the site's own: <my-chart data="{...}">).
  var ONLY_ON = { data: /^OBJECT$/i, action: /^FORM$/i, poster: /^VIDEO$/i, formaction: /^(BUTTON|INPUT)$/i };
  function holdsUrl(el, k) { return k === 'xlink:href' || (URLATTR[k] === 1 && (!ONLY_ON[k] || ONLY_ON[k].test(el.tagName))); }
  var oSet = Element.prototype.setAttribute, oGet = Element.prototype.getAttribute;
  Element.prototype.getAttribute = function (n) {
    var v = oGet.call(this, n), k = String(n).toLowerCase();
    if (v && (URLATTR[k] || k === 'xlink:href')) return U(v);
    if (v && (k === 'srcset' || k === 'imagesrcset')) return mapSrcset(v, U);
    return v;
  };
  Element.prototype.setAttribute = function (n, v) {
    var k = String(n).toLowerCase();
    if (holdsUrl(this, k)) v = P(v);
    else if (k === 'srcset' || k === 'imagesrcset') v = srcset(v);
    else if (k === 'srcdoc' && this.tagName === 'IFRAME') v = srcdoc(v);
    else if (k === 'style') v = cssUrls(v);
    else if (k === 'integrity') return;
    return oSet.call(this, n, v);
  };
  var oSetNS = Element.prototype.setAttributeNS;
  Element.prototype.setAttributeNS = function (ns, n, v) {
    return oSetNS.call(this, ns, n, holdsUrl(this, String(n).toLowerCase()) ? P(v) : v);
  };
  // Pictures that scripts put in styles (Instagram's chat backgrounds: el.style.backgroundImage =
  // 'url(https://scontent...)', CSS variables, <style> text, insertRule) go through the proxy too;
  // this page may only load from this server, so a direct address would just fail.
  function cssUrls(v) {
    if (typeof v !== 'string') return v;
    if (v.indexOf('@import') >= 0) v = v.replace(/@import\s*(["'])([^"']+)\1/gi, function (m, q, u) { return '@import ' + q + P(u) + q; });
    if (v.indexOf('url(') < 0) return v;
    var spaces = /@namespace/i.test(v); // (its address names a kind of element and is never loaded)
    // (the same pattern as the server's, in urls.js)
    return v.replace(/url\(\s*(?:"([^"\\\n]+)"|'([^'\\\n]+)'|([^\s'"()\\]+))\s*\)/gi, function (m, a, b, c, at) {
      var u = a || b || c, q = a ? '"' : b ? "'" : '';
      if (/^(data|blob):|^#/i.test(u) || (spaces && /@namespace\s+(?:[\w-]+\s+)?$/i.test(v.slice(Math.max(0, at - 100), at)))) return m;
      try { return 'url(' + q + P(u) + q + ')'; } catch (e) { return m; }
    });
  }
  try {
    var SD = CSSStyleDeclaration.prototype, oSP = SD.setProperty;
    SD.setProperty = function (n, v, pr) { return oSP.call(this, n, cssUrls(v), pr); };
    var probe = document.documentElement.style;
    ['cssText', 'background', 'backgroundImage', 'background-image', 'mask', 'maskImage', 'mask-image', 'webkitMaskImage',
     'borderImage', 'border-image', 'borderImageSource', 'border-image-source', 'listStyle', 'listStyleImage', 'list-style-image',
     'content', 'cursor', 'filter'].forEach(function (k) {
      for (var o = Object.getPrototypeOf(probe); o; o = Object.getPrototypeOf(o)) {
        var d = Object.getOwnPropertyDescriptor(o, k);
        if (!d) continue;
        if (d.set) Object.defineProperty(o, k, { configurable: true, enumerable: d.enumerable, get: d.get,
          set: function (v) { d.set.call(this, cssUrls(v)); } });
        break;
      }
    });
    var SS = CSSStyleSheet.prototype, oIR = SS.insertRule, oRS = SS.replaceSync, oR = SS.replace;
    SS.insertRule = function (r, i) { return oIR.call(this, cssUrls(r), i); };
    if (oRS) SS.replaceSync = function (t) { return oRS.call(this, cssUrls(t)); };
    if (oR) SS.replace = function (t) { return oR.call(this, cssUrls(t)); };
  } catch (e) {}
  function fixStyleText(c) { if (c.nodeType === 3) { var t = c.data, n = cssUrls(t); if (n !== t) c.data = n; } }
  function fixStyleEl(el) {
    // (Each piece of text where it is: some libraries hold on to it and add to it later.)
    for (var c = el.firstChild; c; c = c.nextSibling) fixStyleText(c);
  }
  // Same parser as the server: commas without spaces, and URLs that contain commas.
  function mapSrcset(v, fn) {
    var s = String(v), out = [], i = 0;
    while (i < s.length) {
      while (i < s.length && /[\s,]/.test(s[i])) i++;
      if (i >= s.length) break;
      var j = i; while (j < s.length && !/\s/.test(s[j])) j++;
      var url = s.slice(i, j), desc = '';
      if (url.charAt(url.length - 1) === ',') { var e = url.length; while (url.charAt(e - 1) === ',') e--; url = url.slice(0, e); i = j; } else {
        var k = j, depth = 0;
        while (k < s.length && !(s[k] === ',' && depth === 0)) { if (s[k] === '(') depth++; else if (s[k] === ')') depth--; k++; }
        desc = s.slice(j, k).trim(); i = k + 1;
      }
      out.push(desc ? fn(url) + ' ' + desc : fn(url));
    }
    return out.join(', ');
  }
  function srcset(v) { return mapSrcset(v, P); }
  // A srcdoc frame written by script gets the page script first, so its requests are routed too.
  function srcdoc(html) {
    return '<script>window.__PB=parent.__PB<\/script><script src="' + SELF_SRC + '"><\/script>' + String(html);
  }
  try {
    var dSd = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc');
    Object.defineProperty(HTMLIFrameElement.prototype, 'srcdoc', { configurable: true, enumerable: dSd.enumerable,
      get: function () { return dSd.get.call(this); }, set: function (v) { dSd.set.call(this, srcdoc(v)); } });
  } catch (e) {}
  var oNames = Element.prototype.getAttributeNames;
  function fix(el) {
    if (!el || el.nodeType !== 1) return;
    var names = oNames.call(el);
    for (var i = 0; i < names.length; i++) fixAttr(el, names[i]);
    if (el.tagName === 'STYLE') fixStyleEl(el);
    if (el.tagName === 'LINK') { iconPlain(el); iconsSoon(); }
  }
  function fixAttr(el, a) {
    var tag = el.tagName, v, n;
    switch (a) {
      case 'src': case 'href': case 'action': case 'poster': case 'data':
        v = oGet.call(el, a); if (v && v.indexOf(PREFIX) !== 0 && tag !== 'BASE' && holdsUrl(el, a) && (n = P(v)) !== v) oSet.call(el, a, n); break;
      case 'srcset': v = oGet.call(el, a); if (v && (n = srcset(v)) !== v) oSet.call(el, a, n); break;
      case 'integrity': el.removeAttribute(a); break;
      case 'style': v = oGet.call(el, a); if (v && v.indexOf('url(') >= 0 && (n = cssUrls(v)) !== v) oSet.call(el, a, n); break;
      case 'target': if ((tag === 'A' || tag === 'FORM') && /^_(blank|new)$/i.test(oGet.call(el, a))) oSet.call(el, a, '_self');
    }
  }
  function fixAdded(el) {
    fix(el);
    if (el.tagName === 'IFRAME') try { noRtc(el.contentWindow); asChrome(el.contentWindow); } catch (e) {}
  }
  var observer = new MutationObserver(function (list) {
    // Everything under an added element is looked through once, with that element. While a page loads
    // (or builds itself piece by piece) the elements under it are listed as added too: those are skipped.
    var seen = new Set();
    list.forEach(function (m) {
      if (m.type === 'attributes') { if (m.target.tagName === 'LINK') { iconPlain(m.target); iconsSoon(); } return fixAttr(m.target, m.attributeName); }
      if (m.target.tagName === 'STYLE') return m.addedNodes.forEach(fixStyleText); // (only what's new: some pages add rules by the thousand)
      m.addedNodes.forEach(function (n) {
        if (n.nodeType !== 1 || seen.has(n)) return;
        seen.add(n); if (seen.has(n.parentNode)) return;
        fixAdded(n); if (n.firstElementChild) n.querySelectorAll('[src],[href],[action],[srcset],[poster],[target],style,iframe,[style*="url("]').forEach(fixAdded);
      });
    });
  }), OBSERVE = { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'href', 'srcset', 'action', 'target'] };
  observer.observe(document, OBSERVE); // (not its <html>, which document.open() replaces)
  // What's inside a component (shadow DOM) isn't seen from outside it: each one is watched on its own,
  // or its links would leave the proxy.
  var oShadow = Element.prototype.attachShadow;
  if (oShadow) Element.prototype.attachShadow = function () {
    var r = oShadow.apply(this, arguments);
    observer.observe(r, OBSERVE); r.addEventListener('submit', onSubmit, true); r.addEventListener('click', onClick, true);
    return r;
  };

  // Forms submitted by script, and links that try to open new windows.
  var oSubmit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function () { settle(this); return oSubmit.call(this); };
  // On a streamed page (C.st) a link to a named frame comes as it was written, because the frame may
  // arrive after it. By now it's known: no such frame here means this tab.
  function settle(el) {
    fix(el); if (!C.st) return;
    var t = oGet.call(el, 'target'); if (!t || t.charAt(0) === '_') return;
    if (![].some.call(document.getElementsByTagName('iframe'), function (f) { return oGet.call(f, 'name') === t; })) oSet.call(el, 'target', '_self');
  }
  function onSubmit(e) { settle(e.target); }
  function onClick(e) { var a = e.target && e.target.closest && e.target.closest('a[target],area[target]'); if (a) settle(a); }
  document.addEventListener('submit', onSubmit, true); document.addEventListener('click', onClick, true);

  // Script navigations to real addresses (location.href = "https://...") get redirected through the proxy.
  if (window.navigation && navigation.addEventListener) navigation.addEventListener('navigate', function (e) {
    try {
      var u = new URL(e.destination.url);
      if (APP && u.origin === APP) return; // settings button / links back to the app
      if (u.host !== HOST && /^https?:$/.test(u.protocol) && e.cancelable) { e.preventDefault(); location[e.navigationType === 'replace' ? 'replace' : 'assign'](toProxy(u.href)); }
    } catch (x) {}
  });

  // --- history keeps the site's real paths ---
  function H(url) {
    if (url == null) return url;
    var str = String(url);
    try {
      var abs = new URL(str, C.b !== C.u ? C.b : location.href); // (the page's own <base> counts here too)
      if (abs.host === HOST) {
        if (abs.pathname.indexOf(PREFIX) !== 0) return str;
        abs = new URL(U(abs.pathname + abs.search + abs.hash));
      }
      if (abs.origin === SITE) return abs.pathname + abs.search + abs.hash;
    } catch (e) {}
    return str;
  }
  ['pushState', 'replaceState'].forEach(function (k) {
    var o = history[k];
    history[k] = function (st, t, url) { var r = o.call(this, st, t, REALPATH ? H(url) : P(url)); report(); return r; };
  });

  // A site's service worker would sit in front of every site on this origin, so none may install.
  try {
    if (navigator.serviceWorker) navigator.serviceWorker.register = function () {
      return Promise.reject(new DOMException('Service workers are disabled in Proxy Browser', 'SecurityError'));
    };
  } catch (e) {}
  // The Cookie Store API would write real cookies on this server's address, out of the site's
  // reach and shared by every site; without it, sites fall back to document.cookie (handled below).
  try { Object.defineProperty(window, 'cookieStore', { configurable: true, value: undefined }); } catch (e) {}
  // cookieStr: what document.cookie reads, rebuilt only after the jar changes (sites read it often).
  var jar = {}, jarTime = {}, cookieStr = null, cookieBatch = null; // jarTime: when each cookie was last heard about (server's clock)
  // The server tells us which cookies a script's request just set or removed, and their values now.
  function syncCookies(h) {
    if (!h) return;
    try {
      var d = JSON.parse(decodeURIComponent(h)), now = {};
      (d.c || '').split(/;\s*/).forEach(function (p) { var i = p.indexOf('='); if (i > 0) now[p.slice(0, i)] = p.slice(i + 1); });
      // The browser may hand back a saved reply: skip what's no newer than this page already knows.
      (d.n || []).forEach(function (k) {
        if (d.t <= (jarTime['$' + k] || C.ct || 0)) return;
        jarTime['$' + k] = d.t; if (k in now) jar[k] = now[k]; else delete jar[k];
      });
      cookieStr = null;
    } catch (e) {}
    soonBackup();
  }
  (C.c || '').split(/;\s*/).forEach(function (p) { var i = p.indexOf('='); if (i > 0) jar[p.slice(0, i)] = p.slice(i + 1); });
  // Scripts delete a cookie by setting it with any past date (js-cookie uses yesterday) or Max-Age <= 0.
  function cookieExpired(v) {
    var ma = /;\s*max-age\s*=\s*"?(-?\d+)/i.exec(v); if (ma) return +ma[1] <= 0;
    var ex = /;\s*expires\s*=\s*"?([^;"]+)/i.exec(v); if (!ex) return false;
    var t = Date.parse(ex[1]); if (isNaN(t)) t = Date.parse(ex[1].replace(/-/g, ' '));
    return t <= Date.now();
  }
  try {
    Object.defineProperty(Document.prototype, 'cookie', { configurable: true,
      get: function () { return cookieStr !== null ? cookieStr : (cookieStr = Object.keys(jar).map(function (k) { return k + '=' + jar[k]; }).join('; ')); },
      set: function (v) {
        v = String(v); var first = v.split(';')[0], i = first.indexOf('=');
        if (i > 0) { var k = first.slice(0, i).trim(); if (cookieExpired(v)) delete jar[k]; else jar[k] = first.slice(i + 1).trim(); cookieStr = null; }
        try {
          // Cookies set one after another (analytics sets a handful at a time) travel together, as soon
          // as the script that set them is done.
          var one = { url: realUrl(), cookie: v, id: cookieRun + '.' + cookieNo++ };
          cookiesOut.push(one);
          if (cookieBatch) { cookieBatch.push(one); return; }
          var list = cookieBatch = [one]; cookieBusy++;
          var sent = Promise.resolve().then(function () {
            cookieBatch = null;
            // The server checks the cookie is for this page's own site by the Referer, so always send it.
            return oFetch.call(window, PREFIX + '__cookie', { method: 'POST', body: JSON.stringify({ list: list }), keepalive: true, referrerPolicy: 'same-origin' });
          });
          var done = function () { cookieBusy--; cookiesOut = cookiesOut.filter(function (c) { return list.indexOf(c) < 0; }); };
          sent.then(done, done);
          cookieWait = Promise.all([cookieWait, sent.catch(function () {})]).then(function () {});
          sent.then(soonBackup, function () {});
        } catch (e) { cookieBusy = Math.max(0, cookieBusy - 1); }
      } });
  } catch (e) {}

  // Cookies may have changed while this page was away (another tab, or Back to a page the browser kept
  // as it was): ask for them again, after any this page is still sending.
  function freshCookies() {
    cookieWait.then(function () {
      var before = cookieStr;
      return oFetch.call(window, PREFIX + '__cookie?url=' + encodeURIComponent(realUrl()), { cache: 'no-store', referrerPolicy: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
          if (!d || cookieBusy || (before !== null && cookieStr !== before)) return; // changed meanwhile: keep the newer
          jar = {}; cookieStr = null; C.ct = d.t; jarTime = {};
          d.c.split(/;\s*/).forEach(function (p) { var i = p.indexOf('='); if (i > 0) jar[p.slice(0, i)] = p.slice(i + 1); });
        });
    }).catch(function () {});
  }
  if (TOPFRAME) {
    window.addEventListener('pageshow', function (e) { if (e.persisted) freshCookies(); });
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') freshCookies(); });
  }

  // --- frames talking to each other ---
  // Every proxied frame really lives on this server's origin, so messages addressed to
  // "https://x.com" would be dropped and every event.origin would read as this server.
  // Give frames back their real origins: each proxied frame exposes its real address.
  window.__PB_REALURL = realUrl;
  function realOriginOf(w) {
    for (var i = 0; w && i < 6; i++) {
      try { if (w.__PB_REALURL) return new URL(w.__PB_REALURL()).origin; } catch (e) { return null; }
      var up = parentOf(w); if (!up || up === w) break; w = up;
    }
    return null;
  }
  // The browser names as a message's sender (event.source) the frame whose code made the final
  // postMessage call. A shim living in the receiving frame would make every message look like it
  // came from the receiver itself, so the shim hands the call to the real sender's frame to make.
  var oPM = window.postMessage;
  window.__PB_PM = oPM;
  window.__PB_SEND = function (target, args) { return target.__PB_PM.apply(target, args); };
  window.__PB_DOC = location.href; // address scripts in this page were loaded under (for stack traces)
  try { performance.setResourceTimingBufferSize(4000); } catch (e) {}
  // Note which frame just got hold of another frame's window (iframe.contentWindow, parent,
  // opener, event.source), so that window's shim knows who is about to message it.
  function noteAccess(w) {
    try { if (w && w !== window && w.document) { noRtc(w); asChrome(w); } } catch (e) {} // same-origin frames only (others throw)
    try { // also: this frame is the one running code right now (for windows reached via frames[i])
      var t = window.top; t.__PB_ACTOR = window;
      queueMicrotask(function () { try { if (t.__PB_ACTOR === window) t.__PB_ACTOR = null; } catch (e) {} });
    } catch (e) {}
    try {
      if (w && w !== window && w.__PB_PM) {
        w.__PB_FROM = window; w.__PB_LAST = window;
        queueMicrotask(function () { try { if (w.__PB_FROM === window) w.__PB_FROM = null; } catch (e) {} });
      }
    } catch (e) {}
    return w;
  }
  // A blank frame that a page fills in by itself has no page script, so it's given this one. (Not one
  // that's still loading a page: the browser keeps the window, with what's put in it now, for that page.)
  function fillBlank(el, w) {
    try {
      var src = oGet.call(el, 'src');
      if (!w || w.__PB_ON || (src && !/^about:blank/i.test(src)) || el.hasAttribute('srcdoc') || w.location.href !== 'about:blank') return;
      w.__PB = C; w.eval('(' + main + ')()');
    } catch (e) {} // (another site's, or closed to this page)
  }
  function hookGetter(obj, key) {
    try {
      var d = Object.getOwnPropertyDescriptor(obj, key); if (!d || !d.get || !d.configurable) return null;
      Object.defineProperty(obj, key, { configurable: true, enumerable: d.enumerable, set: d.set, get: function () {
        var w = d.get.call(this); if (key === 'contentWindow' && w) fillBlank(this, w);
        return noteAccess(w);
      } });
      return d.get;
    } catch (e) { return null; }
  }
  ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement'].forEach(function (k) {
    if (!window[k]) return;
    hookGetter(window[k].prototype, 'contentWindow');
    var d = Object.getOwnPropertyDescriptor(window[k].prototype, 'contentDocument'); if (!d || !d.get) return;
    Object.defineProperty(window[k].prototype, 'contentDocument', { configurable: true, enumerable: d.enumerable, get: function () { void this.contentWindow; return d.get.call(this); } });
  });
  var rawParent = hookGetter(window, 'parent'); hookGetter(window, 'opener');
  window.__PB_PARENT = function () { return rawParent ? rawParent.call(window) : window.parent; };
  var rawSource = hookGetter(MessageEvent.prototype, 'source');
  function sourceOf(ev) { return rawSource ? rawSource.call(ev) : ev.source; }

  // Fallback when no frame was just noted (window.top, frames[i], a window kept from earlier):
  // the frame that loaded the script making the call. Null when that can't be told.
  // Which frames loaded a script is looked up once and kept for a few seconds: pages that use
  // postMessage as a fast timer call this thousands of times a second.
  var frameCache = {};
  function scriptFrames() {
    var url = null, lines = String(new Error().stack || '').split('\n');
    for (var i = 1; i < lines.length; i++) {
      var m = /\(?((?:https?|blob):[^()\s]+?):\d+:\d+\)?\s*$/.exec(lines[i]);
      if (m && m[1].indexOf('/__pb/inject.js') === -1) { url = m[1]; break; }
    }
    if (!url) return null;
    var now = Date.now(), c = frameCache[url];
    if (c && now - c.t < 3000 && c.hits.every(function (w) { try { return !w.closed; } catch (e) { return false; } })) return c.hits;
    var hits = [], seen = 0;
    (function walk(w) {
      if (seen++ > 60) return;
      try {
        if (w.__PB_SEND && (w.__PB_DOC === url || w.location.href === url || w.performance.getEntriesByName(url).length)) hits.push(w);
        for (var j = 0; j < w.frames.length; j++) walk(w.frames[j]);
      } catch (e) {}
    })(window.top);
    if (Object.keys(frameCache).length > 200) frameCache = {};
    frameCache[url] = { t: now, hits: hits };
    return hits;
  }
  // A frame's parent, without counting as that frame reaching for it.
  function parentOf(w) { try { return w.__PB_PARENT ? w.__PB_PARENT() : w.parent; } catch (e) { return null; } }
  function senderFor(target) {
    var f = null;
    try { f = target.__PB_FROM; } catch (e) {}
    if (f) return f;
    try { f = window.top.__PB_ACTOR; } catch (e) {}
    if (f && f.__PB_SEND) return f;
    var multi = false; try { multi = target.frames.length > 0 || parentOf(target) !== target; } catch (e) {}
    if (!multi) return target;
    var hits = scriptFrames();
    if (!hits || !hits.length) return target;
    if (hits.length === 1) return hits[0];
    var last = null; try { last = target.__PB_LAST; } catch (e) {}
    return last && hits.indexOf(last) !== -1 ? last : target;
  }
  window.postMessage = function (msg, target, transfer) {
    var to_ = this && this.__PB_PM ? this : window;
    var opts = target && typeof target === 'object' && !Array.isArray(target) ? target : null;
    var to = opts ? opts.targetOrigin : target;
    var args = Array.prototype.slice.call(arguments);
    if (typeof to === 'string' && to !== '*' && to !== '/') {
      var want = null; try { want = new URL(to).origin; } catch (e) {}
      var real = realOriginOf(to_);
      // Same rule the browser applies, but on real origins: deliver only to the intended site.
      if (want && real && want !== real && want !== ORIGIN) return;
      args = opts ? [msg, Object.assign({}, opts, { targetOrigin: '*' })] : [msg, '*', transfer];
    }
    var from = senderFor(to_);
    if (from && from !== to_) { try { return from.__PB_SEND(to_, args); } catch (e) {} }
    return oPM.apply(to_, args);
  };
  try {
    var dOrigin = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'origin');
    Object.defineProperty(MessageEvent.prototype, 'origin', { configurable: true, enumerable: true, get: function () {
      var o = dOrigin.get.call(this);
      if (o === ORIGIN || o === 'null') { var r = realOriginOf(sourceOf(this)); if (r) return r; }
      return o;
    } });
  } catch (e) {}
  // document.referrer shows the real page, not this server.
  try {
    var dRef = Object.getOwnPropertyDescriptor(Document.prototype, 'referrer');
    Object.defineProperty(Document.prototype, 'referrer', { configurable: true, enumerable: true, get: function () {
      var r = dRef.get.call(this);
      if (!r || r.indexOf(ORIGIN) !== 0) return r;
      var u = U(r); if (u !== r) return u;
      try { var pw = parentOf(window); if (pw !== window && pw.__PB_REALURL) return pw.__PB_REALURL(); } catch (e) {}
      return '';
    } });
  } catch (e) {}

  // --- the page's real address, for its scripts ---
  // Every site shares this server's origin, so location would name the proxy. Site scripts are
  // rewritten on the way in (jsrewrite.js on the server) to read __pb$location, __pb$L(x) and
  // __pb$S(x, v) instead of location, x.location and x.location = v; this is what they get: a
  // stand-in that reads as the real address and navigates through the proxy when set.
  var RA = C.ra !== 0;
  var rawLoc = window.location;
  function realHref() { try { return realUrl(); } catch (e) { return rawLoc.href; } }
  // Scripts read location.pathname, .host... constantly; the parsed address is kept until it changes.
  var parsedHref = null, parsedUrl = null;
  function realParsed() { var h = realHref(); if (h !== parsedHref) { parsedUrl = new URL(h); parsedHref = h; } return parsedUrl; }
  function goTo(v, replace) {
    var s = String(v), abs;
    if (/^\s*javascript:/i.test(s)) { rawLoc.href = s; return; }
    try { abs = new URL(s, realHref()); } catch (e) { rawLoc.href = s; return; }
    var cur = realHref();
    if (abs.hash && abs.href.split('#')[0] === cur.split('#')[0] ) { if (replace) rawLoc.replace(abs.hash); else rawLoc.hash = abs.hash; return; }
    var to = /^https?:$/.test(abs.protocol) ? P(abs.href) : s;
    if (replace) rawLoc.replace(to); else rawLoc.assign(to);
  }
  var fakeLoc = Object.create(window.Location ? Location.prototype : Object.prototype);
  (function () {
    var defs = { href: { get: realHref, set: function (v) { goTo(v); } } };
    ['origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash'].forEach(function (k) {
      defs[k] = { get: function () { return realParsed()[k]; } };
      if (k !== 'origin') defs[k].set = function (v) {
        var u = new URL(realHref()); u[k] = v;
        if (k === 'hash') rawLoc.hash = u.hash; else goTo(u.href);
      };
    });
    defs.ancestorOrigins = { get: function () { return rawLoc.ancestorOrigins; } };
    var fns = { assign: function (u) { goTo(u); }, replace: function (u) { goTo(u, true); }, reload: function () { rawLoc.reload(); },
      toString: function () { return realHref(); }, valueOf: function () { return fakeLoc; } };
    for (var k in defs) { defs[k].enumerable = true; defs[k].configurable = false; }
    for (var f in fns) defs[f] = { value: fns[f], enumerable: true, writable: false, configurable: false };
    Object.defineProperties(fakeLoc, defs);
  })();
  var LOC = RA ? fakeLoc : rawLoc;
  function hide(name, d) { d.configurable = true; d.enumerable = false; try { Object.defineProperty(window, name, d); } catch (e) {} }
  hide('__pb$location', { get: function () { return LOC; }, set: function (v) { goTo(v); } });
  // x.location, where x may be any window, document or ordinary object.
  hide('__pb$L', { writable: true, value: function (o) {
    if (o == null) return void 0;
    try {
      if (o.window === o) { var a = o.__pb$location; return a !== undefined ? a : o.location; }
      if (o.nodeType === 9 && o.defaultView) { var b = o.defaultView.__pb$location; return b !== undefined ? b : o.location; }
    } catch (e) { try { return o.location; } catch (x) { return void 0; } } // another site's frame
    return o.location;
  } });
  hide('__pb$S', { writable: true, value: function (o, v) {
    try {
      var w = o && o.window === o ? o : o && o.nodeType === 9 ? o.defaultView : null;
      if (w === window) { goTo(v); return v; }
      if (w && w.__pb$location !== undefined) { w.__pb$location = v; return v; }
    } catch (e) {}
    o.location = v; return v;
  } });
  // The rest of what tells a page its address: document.URL, documentURI, domain, baseURI and
  // window.origin. Only this page's own document is changed.
  if (RA && !ABOUT) {
    var docGetter = function (key, val, extra) {
      try {
        var d = Object.getOwnPropertyDescriptor(Document.prototype, key); if (!d || !d.get) return;
        Object.defineProperty(Document.prototype, key, Object.assign({ configurable: true, enumerable: d.enumerable, set: d.set,
          get: function () { return this === document ? val() : d.get.call(this); } }, extra || {}));
      } catch (e) {}
    };
    docGetter('URL', realHref);
    docGetter('documentURI', realHref);
    var dDom = Object.getOwnPropertyDescriptor(Document.prototype, 'domain');
    // Setting document.domain to the real site would throw here, so it's taken as done.
    docGetter('domain', function () { return realParsed().hostname; },
      { set: function (v) { if (this !== document && dDom && dDom.set) dDom.set.call(this, v); } });
    try {
      var dBase = Object.getOwnPropertyDescriptor(Node.prototype, 'baseURI');
      Object.defineProperty(Node.prototype, 'baseURI', { configurable: true, enumerable: dBase.enumerable, get: function () {
        var r = dBase.get.call(this);
        if (this !== document && this.ownerDocument !== document) return r;
        if (r.indexOf(ORIGIN + PREFIX) === 0) return U(r.slice(ORIGIN.length));
        return r.indexOf(ORIGIN + '/') === 0 ? realBase() : r;
      } });
    } catch (e) {}
    try {
      var oD = Object.getOwnPropertyDescriptor(window, 'origin') || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(window), 'origin');
      if (oD && oD.get) Object.defineProperty(window, 'origin', { configurable: true, enumerable: oD.enumerable,
        get: function () { var r = oD.get.call(window); return r === ORIGIN ? realParsed().origin : r; }, set: oD.set });
    } catch (e) {}
  }

  // --- report the page's address to the server, and the toolbar ---
  var lastTop = '', lastRemembered = '', lastWritten = null;
  // This tab's own list of which site each address was on, so reloading, reopening or going back
  // to a page reaches the same site (the server's tabLookupPage reads it).
  function remember(u) {
    try {
      var a = new URL(u), k = location.pathname + location.search;
      if (k.indexOf(PREFIX) === 0 || !/^https?:$/.test(a.protocol)) return;
      // Already the newest entry and the list unchanged since this page wrote it (a site may clear
      // sessionStorage): writing it again would store the same text, so it's skipped.
      if (lastRemembered === k + ' ' + a.origin && sessionStorage.getItem('__pb_tab') === lastWritten) return;
      var m = JSON.parse(sessionStorage.getItem('__pb_tab') || '{}') || {};
      delete m[k]; m[k] = a.origin;
      var keys = Object.keys(m); if (keys.length > 300) delete m[keys[0]];
      lastWritten = JSON.stringify(m); sessionStorage.setItem('__pb_tab', lastWritten);
      lastRemembered = k + ' ' + a.origin;
    } catch (e) {}
  }
  function report() {
    if (!TOPFRAME) return;
    var u = realUrl();
    // (Some pages call replaceState all the time with the address they're already on: nothing to do then.)
    if (u === lastTop && barKnows) return;
    remember(u);
    if (bar) { bar.update(u); barKnows = true; }
    // The server uses this when the browser trims Referer, so the site still sees the right
    // Origin and Referer.
    if (u !== lastTop) { lastTop = u; try { oFetch.call(window, PREFIX + '__top', { method: 'POST', body: JSON.stringify({ url: u }), keepalive: true }); } catch (e) {} }
  }
  // --- the tab's icon ---
  // The site's own icon with a small outlined globe in its corner, to show the tab goes through the proxy. The
  // server draws those the page starts with (lib/tabicons.js), since Safari reads them once, as the page loads.
  // This part picks the sharpest of them, and draws the ones a site puts there later (an unread count).
  // On an ordinary (1x) screen a tab icon is 16 pixels and the globe would be a smudge: there it's left out.
  var ICON = 128, BADGE = (window.devicePixelRatio || 1) >= 1.5, iconTimer = 0, iconReady = false, drawn = new Map(), iconBad = new Set(), iconAgain = false, iconOurs = new Map(); // iconOurs: the site's address -> the one drawn from it
  // The one for a site that names none, put first in the page by the server. It goes once the site has its own.
  var ownIcon = TOPFRAME ? document.querySelector('link[rel="icon"]') : null;
  if (ownIcon && oGet.call(ownIcon, 'href').indexOf(ICONS) !== 0) ownIcon = null;
  if (ownIcon) iconPlain(ownIcon);
  function iconPlain(l) {
    if (!TOPFRAME || !/(^|\s)icon(\s|$)/i.test(oGet.call(l, 'rel') || '')) return;
    var h = oGet.call(l, 'href') || '';
    if (ownIcon && l !== ownIcon && h) { ownIcon.remove(); ownIcon = null; }
    // A script that sets the link to an icon the page started with (GitHub picks one of its two) gets the drawn one again.
    if (h.indexOf(PREFIX) === 0) { if (iconOurs.has(U(h))) oSet.call(l, 'href', iconOurs.get(U(h))); return; }
    if (h.indexOf(ICONS) !== 0) return;
    if (!BADGE && !/&x=1/.test(h)) oSet.call(l, 'href', h += '&x=1');
    if (!iconWas.has(h)) iconOurs.set(iconFrom(h), h);
  }
  function iconsSoon() { if (TOPFRAME && BADGE && iconReady && !iconTimer) iconTimer = setTimeout(function () { iconTimer = 0; try { drawIcons(); } catch (e) {} }, 60); }
  function iconSize(l) {
    var z = String(oGet.call(l, 'sizes') || ''), n = Math.max.apply(null, z.split(/\s+/).map(function (x) { return parseInt(x, 10) || 0; }));
    if (/any/i.test(z) || /svg/i.test(oGet.call(l, 'type') || '') || /\.svg(?:[?#]|$)/i.test(oGet.call(l, 'href'))) n = ICON;
    return n > ICON ? ICON - 1 / n : n || 48; // (one that's large enough already is as good as a far bigger one)
  }
  function drawIcons() {
    var links = [].filter.call(document.querySelectorAll('link[rel~="icon" i]'), function (l) {
      var m = oGet.call(l, 'media'); return oGet.call(l, 'href') && (l !== ownIcon || oGet.call(l, 'href').indexOf(ICONS) !== 0) && (!m || matchMedia(m).matches); });
    // Only the ones not drawn yet: when a site changes its icon later (an unread count), it's the changed one that counts.
    links = links.filter(function (l) { return !iconWas.has(oGet.call(l, 'href')); }); if (!links.length) return;
    var were = links.map(function (l) { return oGet.call(l, 'href'); }), best = null;
    links.forEach(function (l) { if (!iconBad.has(oGet.call(l, 'href')) && (!best || iconSize(l) > iconSize(best))) best = l; });
    if (!best) { // (none of them loaded: once more a little later, or the site's icon stays as it is)
      if (!iconAgain) { iconAgain = true; setTimeout(function () { iconBad.clear(); iconsSoon(); }, 2000); }
      return;
    }
    var src = oGet.call(best, 'href');
    drawIcon(src).then(function (d) {
      links.forEach(function (l, i) {
        if (oGet.call(l, 'href') !== were[i]) return; // (the site changed it meanwhile: that one gets its turn)
        if (were[i] === d) return void iconWas.set(d, U(d)); // (it's the one the server drew)
        var mine = d + '#' + i + '-' + iconWas.size; if (iconWas.size > 200) iconWas.delete(iconWas.keys().next().value);
        iconWas.set(mine, U(were[i])); oSet.call(l, 'href', mine);
      });
    }, function () { drawn.delete(src); iconBad.add(src); iconsSoon(); });
  }
  // The address of the icon with the globe: the server's, or a data: one drawn here. Fails if it can't be loaded.
  function drawIcon(src) {
    if (drawn.has(src)) return drawn.get(src);
    var p = new Promise(function (done, fail) {
      var img = document.createElement('img'); img.onerror = fail;
      img.onload = function () {
        try {
          // The server's have the globe already, except of the kinds it can't draw on (WebP). A smaller one is a globe alone: no icon there.
          if (src.indexOf(ICONS) === 0) { if (img.naturalWidth === ICON) return done(src); if (img.naturalWidth === 96) return fail(); }
          var c = canvas(), x = c.getContext('2d'), w = img.naturalWidth || ICON, h = img.naturalHeight || ICON, k = ICON / Math.max(w, h);
          x.imageSmoothingQuality = 'high'; x.drawImage(img, (ICON - w * k) / 2, (ICON - h * k) / 2, w * k, h * k);
          globe(x, 92.5, 30, 5, 3);
          done(c.toDataURL('image/png'));
        } catch (e) { fail(e); }
      };
      oSet.call(img, 'src', src);
    });
    if (drawn.size > 20) drawn.clear();
    drawn.set(src, p); return p;
  }
  function canvas() { var c = document.createElement('canvas'); c.width = c.height = ICON; return c; }
  // Only its lines, so the icon shows through between them. Each line has the same thin white edge, which
  // keeps the whole globe visible on any color, blue too.
  function globe(x, m, r, line, edge) {
    x.beginPath(); x.arc(m, m, r, 0, 7);
    x.moveTo(m - r, m); x.lineTo(m + r, m); x.moveTo(m + r * 0.45, m); x.ellipse(m, m, r * 0.45, r, 0, 0, 7);
    x.strokeStyle = '#fff'; x.lineWidth = line + edge * 2; x.stroke();
    x.strokeStyle = '#1677ff'; x.lineWidth = line; x.stroke();
  }

  var bar = null, barKnows = false;
  // The toolbar and its settings panel are the shared chrome-ui.js (also used by the app's start page
  // and the error pages). chrome-ui.js hands itself over through a one-shot setter (set up below,
  // before it loads) so page scripts never get to see it.
  function makeBar() {
    if (!CHROME) return null;
    var ui = CHROME.uiApi(oFetch, UIK);
    return CHROME({
      prefs: { homeButton: C.hb !== 0, lockBar: C.lb === 1, searchEngine: C.se, ddgLite: C.dl === 1, starButton: C.sb !== 0, reduceTransparency: C.rt === 1, barReset: C.rs || 0 },
      api: ui,
      navigate: function (u) { try { location.href = toProxy(u); } catch (x) {} },
      currentUrl: realUrl,
      title: function () { return document.title; },
      home: function () { location.href = C.a + '/'; },
      // Reload by the real address: a bare reload of /login could reach another site open in another tab.
      reload: function () { try { location.href = toProxy(realUrl()); } catch (e) { location.reload(); } },
      signOut: function () { return ui('/logout', {}).catch(function () {}).then(function () { location.href = C.a + '/'; }); },
    });
  }
  // Keep the server's sealed cookie jar (see /__pb/jar) so a restarted server gets your logins back.
  // Also a few seconds after cookies change, so a choice made just before the server sleeps or
  // redeploys isn't lost.
  var backupTimer = 0;
  function soonBackup() { if (!TOPFRAME) return; clearTimeout(backupTimer); backupTimer = setTimeout(backupJar, 3000); }
  var jarAsked = 0, jarOff = false; // jarOff: signed out, so there's nothing left to ask for
  function backupJar() {
    if (jarOff) return;
    jarAsked = Date.now();
    try {
      var v = localStorage.getItem('__pb_jar_v') || '';
      oFetch.call(window, '/__pb/jar?v=' + encodeURIComponent(v), { cache: 'no-store' }).then(function (r) {
        if (r.status === 401) jarOff = true;
        if (r.status === 200) return r.json().then(function (d) { localStorage.setItem('__pb_jar', d.blob); localStorage.setItem('__pb_jar_v', d.v); });
      }).catch(function () {});
    } catch (e) {}
  }
  if (TOPFRAME) {
    setTimeout(backupJar, 3000); setInterval(function () { if (document.visibilityState === 'visible' || Date.now() - jarAsked > 290000) backupJar(); }, 60000); // (every 5 minutes from a tab in the background)
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') jarOff = false; else backupJar(); });
    var start = function () { iconReady = true; iconsSoon(); if (!bar) { try { bar = makeBar(); } catch (e) {} } report(); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
    window.addEventListener('popstate', report); window.addEventListener('hashchange', report);
    window.addEventListener('load', report);
    window.addEventListener('pagehide', function () { remember(realUrl()); }); // (a site may have cleared the list since)
    report();
  }
})();
