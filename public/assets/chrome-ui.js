/* The toolbar and the settings panel, shared by every place Proxy Browser draws them:
 * the app's start page, proxied pages (inject.js) and the server's error pages.
 * One script, one look. Each place hands it an adapter for the few things that differ:
 *   api(path, body)  -> Promise<json>   (GET when body is undefined) settings calls: /state /prefs /proxy /test /clear-cookies
 *   navigate(url)    open an address (already a full http(s) address)
 *   currentUrl()     the real address of this page ('' on the start page)
 *   title()          the page's title, for new favorites
 *   home()           go to the start page (leave out on the start page itself: hides the Home button)
 *   back() forward() reload()   optional; history and a plain reload by default
 *   signOut()        end the session, then leave
 *   prefs            what's known of the prefs at start (the server's value wins once /state is read)
 *   onPrefs(prefs)   called whenever the prefs change    onTest(result)  after a connection test
 *   mount            where to put the toolbar (default: the page's <body>)
 * It registers itself as window.__PB_CHROME (the caller takes it and removes it).
 * Everything lives in a closed shadow root and reacts only to real user events (isTrusted). */
(function (g) {
  'use strict';
  if (g.top !== g) return; // never in a frame

  var CSS = `
:host{all:initial;color-scheme:light dark;
--bar:light-dark(#fbfaf7,#1c1e22);--field:light-dark(#e6e2da,#2a2d33);--hover:light-dark(#ebe7df,#2c2f35);
--ink:light-dark(#17181b,#ece8e1);--mute:light-dark(#66625b,#9d988f);--line:light-dark(#d6d1c7,#3a3d44);
--acc:light-dark(#c93a22,#ff7a5c);--accInk:light-dark(#fff,#1a0b06);
--ok:light-dark(#1f8a4c,#4fd08a);--warn:light-dark(#a86a00,#f0b545);--bad:light-dark(#c0262d,#ff8a8a);
--glass:light-dark(rgb(251 250 247/.62),rgb(28 30 34/.55));--glass2:light-dark(rgb(251 250 247/.78),rgb(28 30 34/.74));--blur:blur(18px) saturate(1.6);--press:light-dark(rgb(23 24 27/.14),rgb(255 255 255/.2));
-webkit-text-size-adjust:100%;text-size-adjust:100%;
--fieldT:light-dark(rgb(23 24 27/.07),rgb(255 255 255/.09));--sz:34px;--gap:4px;--ico:18px}
.solid{--glass:var(--bar);--glass2:var(--bar);--blur:none;--fieldT:var(--field)}
@media (prefers-reduced-transparency:reduce){.bar,#ov{--glass:var(--bar);--glass2:var(--bar);--blur:none;--fieldT:var(--field)}}
*{box-sizing:border-box;font:14px/1.3 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
[hidden]{display:none!important}
svg{width:var(--ico);height:var(--ico);fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;flex:none}
.bar{display:flex;align-items:center;gap:var(--gap);background:var(--glass);-webkit-backdrop-filter:var(--blur);backdrop-filter:var(--blur);color:var(--ink);border:1px solid var(--line);border-radius:999px;padding:var(--gap);box-shadow:0 4px 18px #0004;max-width:calc(100vw/var(--k) - 24px);touch-action:none;pointer-events:auto;scale:var(--k);transform-origin:0 100%}
.bar.moved{transform-origin:0 0}
.bar.drag{cursor:grab}.bar.dragging,.bar.dragging *{cursor:grabbing}
.bar button{all:unset;box-sizing:border-box;cursor:pointer;flex:none;width:var(--sz);height:var(--sz);display:grid;place-items:center;border-radius:999px;color:inherit}
.bar button:hover{background:var(--hover)}.bar button:active{background:var(--press)}
/* inside the address pill the pill's own tint is about as light as --hover, so its buttons need a stronger one */
.omni button:hover{background:var(--press)}.omni button:active{background:var(--press)}
.bar button:focus-visible,.pn .x:focus-visible,.pn .b:focus-visible,.sw:focus-visible,.pn input:focus-visible,.pn select:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
.rest{display:contents}.min .rest{display:none}.nohome #home{display:none}
.omni{cursor:text;display:flex;align-items:center;min-width:0;height:var(--sz);border-radius:999px;background:var(--fieldT);padding:0 2px 0 0}
.bar .host{cursor:text;flex:1 1 auto;width:auto;min-width:0;max-width:min(38vw/var(--k),300px);height:var(--sz);padding:0 8px 0 14px;display:block;line-height:var(--sz);font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;place-items:unset;border-radius:999px}
.bar .host:hover,.bar .host:active{background:transparent}
.host.empty{color:var(--mute)}
form{display:none;flex:1;min-width:0}form input{all:unset;box-sizing:border-box;cursor:text;width:min(60vw/var(--k),420px);max-width:100%;height:var(--sz);padding:0 14px;font:14px/var(--sz) system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink)}
form input::placeholder{color:var(--mute);opacity:1}
.editing .host,.editing #star{display:none!important}.editing form{display:flex}
.bar #star{display:none;cursor:pointer;width:30px;height:30px;margin:2px 0}.canstar #star{display:grid}#star.on{color:var(--acc)}#star.on svg{fill:currentColor}
.bar:not(.canstar) .host{padding-right:14px}
.toast{position:fixed;left:50%;bottom:calc(64px*var(--k));transform:translateX(-50%);scale:var(--k);transform-origin:0 100%;background:var(--ink);color:var(--bar);padding:9px 14px;border-radius:10px;max-width:90vw;box-shadow:0 4px 18px #0006;z-index:3}
#ov{position:fixed;inset:0;display:flex;justify-content:flex-end;background:#0006;z-index:2;pointer-events:auto}
.pn{flex:none;width:min(440px,100%/var(--k));height:calc(100%/var(--k));scale:var(--k);transform-origin:100% 0;overflow:auto;background:var(--glass2);-webkit-backdrop-filter:var(--blur);backdrop-filter:var(--blur);color:var(--ink);padding:16px 20px 28px;border-left:1px solid var(--line);animation:in .18s ease-out}
@keyframes in{from{transform:translateX(24px);opacity:0}}
@media (prefers-reduced-motion:reduce){.pn{animation:none}.sw,.sw::after{transition:none!important}}
.pn h2{font-size:22px;margin:0;font-weight:650}.pn h3{font-size:18px;margin:40px 0 4px;padding-top:24px;border-top:1px solid var(--line);font-weight:700;color:var(--ink)}.pn h3.first{margin-top:24px}
.hd{display:flex;align-items:center;gap:8px;justify-content:space-between}
.pn .x{all:unset;box-sizing:border-box;cursor:pointer;width:34px;height:34px;display:grid;place-items:center;border-radius:999px}.pn .x:hover{background:var(--hover)}
.mu{color:var(--mute)}.sm{font-size:13px;margin:3px 0}.warn{color:var(--warn)}
.pn label{display:block;margin:12px 0 4px;color:var(--mute);font-size:13px}.pn label.t{color:var(--ink);font-size:15px;font-weight:600;margin:0}
.pn input[type=text],.pn input[type=password],.pn select{all:unset;box-sizing:border-box;display:block;width:100%;height:38px;padding:0 12px;background:var(--field);border-radius:10px;border:1px solid transparent;color:var(--ink);font-size:14px}
.pn select{line-height:36px}
.pn input[type=text]:focus,.pn input[type=password]:focus,.pn select:focus{border-color:var(--acc)}
.rw{display:flex;gap:8px}.rw>div{flex:1}.rw .pt{flex:0 0 84px}.rw .ty{flex:0 0 104px}
.sg{display:flex;gap:4px;background:var(--field);border-radius:12px;padding:4px;margin:14px 0 4px}.sg .b{flex:1}
.pn .b{all:unset;box-sizing:border-box;cursor:pointer;padding:9px 14px;border-radius:10px;background:var(--bar);text-align:center;color:var(--ink);border:1px solid var(--line);min-height:38px;display:inline-grid;place-items:center}
.pn .b:hover{border-color:var(--mute)}.sg .b{border-color:transparent;background:transparent}.sg .b[aria-checked=true]{background:var(--bar);border-color:var(--line);font-weight:600;box-shadow:0 1px 3px #0003}
.pn .b.pri{background:var(--acc);color:var(--accInk);border-color:var(--acc);font-weight:600}.pn .b.dg{color:var(--bad)}.pn .b:disabled{opacity:.5;cursor:default}
.ac{display:flex;gap:8px;margin:14px 0;flex-wrap:wrap}.rs{margin:8px 0;min-height:20px;word-break:break-word}.rs.bad{color:var(--bad)}.rs:not(:empty){background:var(--field);border-radius:12px;padding:12px 14px}.rs b{display:block;font-size:20px;font-variant-numeric:tabular-nums}
.op{display:flex;gap:16px;align-items:flex-start;justify-content:space-between;margin-top:18px}.op>div{flex:1}.op p{margin:4px 0 0}.op .b{margin-top:10px}
.pn input.sw{all:unset;box-sizing:border-box;cursor:pointer;flex:0 0 46px;width:46px;height:26px;border-radius:999px;background:var(--field);border:1px solid var(--line);position:relative;transition:background .15s}
.pn input.sw::after{content:"";position:absolute;left:3px;top:3px;width:18px;height:18px;border-radius:50%;background:var(--mute);transition:left .15s,background .15s}
.pn input.sw:checked{background:var(--acc);border-color:var(--acc)}.pn input.sw:checked::after{left:23px;background:var(--accInk)}.pn input.sw:disabled{opacity:.5;cursor:default}
.pn .skip{margin-top:12px}.tt{margin-top:12px;color:var(--ok);min-height:18px}
.pn .acct{margin-top:10px}
`;

  var ICON = {
    globe: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 4 6 4 9s-1 6-4 9M12 3c-3 3-4 6-4 9s1 6 4 9"/></svg>',
    home: '<svg viewBox="0 0 24 24"><path d="M4 11l8-7 8 7M6 10v10h4v-6h4v6h4V10"/></svg>',
    back: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>',
    fwd: '<svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg>',
    reload: '<svg viewBox="0 0 24 24"><path d="M19 12a7 7 0 1 1-2.1-5M19 4v4h-4"/></svg>',
    star: '<svg viewBox="0 0 24 24"><path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.9l-5.2 2.8 1-5.9L3.5 9.7l5.9-.8z"/></svg>',
    gear: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 0 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 0 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  };
  var RTC_ON = 'Hides your real IP. Calls won\'t work.';
  var RTC_OFF = 'Pages can see your real IP.';
  var IMP_ON = 'Fewer captchas and rate limits.';
  var IMP_OFF = 'Expect captchas and rate limits.';
  var IMP_NA = 'Not available on this server.';

  function opt(id, pref, title, help, extra) {
    return '<div class="op"><div><label class="t" for="' + id + '">' + title + '</label>' + help + (extra || '') + '</div>' +
      '<input type="checkbox" role="switch" class="sw" id="' + id + '" data-p="' + pref + '" disabled></div>';
  }
  // Where searches go: name, start page, and the address a search is added to. (lib/people.js lists the same ones.)
  var ENGINES = {
    ddg: ['DuckDuckGo', 'https://duckduckgo.com/', 'https://duckduckgo.com/?q='],
    google: ['Google', 'https://www.google.com/', 'https://www.google.com/search?q='],
    bing: ['Bing', 'https://www.bing.com/', 'https://www.bing.com/search?q='],
    brave: ['Brave Search', 'https://search.brave.com/', 'https://search.brave.com/search?q='],
    ecosia: ['Ecosia', 'https://www.ecosia.org/', 'https://www.ecosia.org/search?q='],
    kagi: ['Kagi', 'https://kagi.com/', 'https://kagi.com/search?q='],
    startpage: ['Startpage', 'https://www.startpage.com/', 'https://www.startpage.com/sp/search?query='],
    qwant: ['Qwant', 'https://www.qwant.com/', 'https://www.qwant.com/?q='],
    yahoo: ['Yahoo', 'https://search.yahoo.com/', 'https://search.yahoo.com/search?p='],
    yandex: ['Yandex', 'https://yandex.com/', 'https://yandex.com/search/?text='],
    mojeek: ['Mojeek', 'https://www.mojeek.com/', 'https://www.mojeek.com/search?q='],
  };
  var SET_HTML = '<div class="pn" role="dialog" aria-modal="true" aria-label="Settings">' +
    '<div class="hd"><h2>Settings</h2><button class="x" id="sx" aria-label="Close settings"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>' +
    '<p class="sm mu" id="sw"></p><p class="sm warn" id="se" role="alert"></p>' +
    '<h3 class="first">Connection</h3>' +
    '<div class="sg" role="radiogroup" aria-label="Mode"><button class="b" id="m-direct" role="radio" data-m="direct">Server\'s IP</button><button class="b" id="m-proxy" role="radio" data-m="proxy">My proxy</button></div>' +
    '<p class="sm mu" id="mh"></p>' +
    '<div id="pf"><label for="pp">Paste a proxy address <span>(fills the fields)</span></label><input id="pp" type="text" spellcheck="false" autocapitalize="off" placeholder="socks5://user:pass@host:1080">' +
    '<div class="rw"><div class="ty"><label for="pt">Type</label><select id="pt"><option value="socks5">SOCKS5</option><option value="http">HTTP</option><option value="https">HTTPS</option><option value="socks4">SOCKS4</option></select></div>' +
    '<div><label for="ph">Host</label><input id="ph" type="text" spellcheck="false" autocapitalize="off" placeholder="203.0.113.7"></div>' +
    '<div class="pt"><label for="po">Port</label><input id="po" type="text" inputmode="numeric" placeholder="1080"></div></div>' +
    '<div class="rw"><div><label for="pu">Username <span>(optional)</span></label><input id="pu" type="text" autocomplete="off" spellcheck="false" autocapitalize="off"></div>' +
    '<div><label for="pw">Password</label><input id="pw" type="password" autocomplete="new-password"></div></div></div>' +
    '<div class="ac"><button class="b pri" id="sv">Save and test</button><button class="b" id="ts">Test again</button></div><div class="rs" id="rs" aria-live="polite"></div>' +
    '<h3>Privacy</h3>' +
    opt('ab', 'blockAds', 'Block ads and trackers', '<p class="sm mu">Turn it off if a site looks broken.</p>') +
    opt('rtc', 'webrtcMask', 'WebRTC Masking', '<p class="sm mu" id="rtch"></p>') +
    opt('imp', 'impersonate', 'Browser Impersonation', '<p class="sm mu" id="imph"></p>',
      '<label for="skip" class="skip">Connect without it to (comma-separated)</label><input id="skip" type="text" spellcheck="false" autocomplete="off" placeholder="x.com, twitter.com" disabled>') +
    opt('ra', 'realAddress', 'Show every site its real address', '<p class="sm mu">Can fix some sites, but they load slower at first.</p>',
      '<label for="ras" class="skip">Always for these sites (comma-separated)</label><input id="ras" type="text" spellcheck="false" autocomplete="off" placeholder="e.g. example.com" disabled>') +
    '<h3>Speed</h3>' +
    opt('sp', 'streamPages', 'Stream pages', '<p class="sm mu">Pages appear sooner. Turn it off if a site looks broken.</p>') +
    opt('fd', 'freshDns', 'Always look up sites from scratch', '<p class="sm mu">Slower. No effect with your own proxy.</p>') +
    '<h3>Compatibility</h3>' +
    opt('cp', 'classicParser', 'Classic page parsing', '<p class="sm mu">Slower, but can fix broken sites.</p>') +
    '<h3>Appearance</h3>' +
    opt('fv', 'favicons', 'Show site icons', '') +
    opt('rt', 'reduceTransparency', 'Reduce transparency', '') +
    '<h3>Toolbar</h3>' +
    opt('hb', 'homeButton', 'Home button', '') +
    opt('sb', 'starButton', 'Favorite button', '') +
    opt('lb', 'lockBar', 'Lock toolbar position', '', '<button class="b" id="rb">Reset toolbar position</button>') +
    '<h3>Search</h3>' +
    '<label for="eng">Search with</label><select id="eng" disabled>' +
      Object.keys(ENGINES).map(function (k) { return '<option value="' + k + '">' + ENGINES[k][0] + '</option>'; }).join('') + '</select>' +
    opt('dl', 'ddgLite', 'Lightweight DuckDuckGo', '<p class="sm mu">Faster, no JavaScript.</p>') +
    '<h3>Account</h3><div class="acct"><p class="sm mu" id="who"></p><p class="sm mu" id="sess"></p>' +
    '<div class="ac"><button class="b" id="cc">Clear site cookies</button><button class="b dg" id="lo">Sign out</button></div>' +
    '<div class="tt" id="tt" role="status"></div></div></div>';

  // The favorites with one search engine's start page changed to another's: in the same place, and a name
  // you gave it stays. null when there's nothing to change.
  function swapEngine(list, from, to) {
    var a = ENGINES[from], b = ENGINES[to];
    if (!a || !b || a === b || !Array.isArray(list) || list.some(function (x) { return norm(x.url) === norm(b[1]); })) return null;
    var i = list.findIndex(function (x) { return norm(x.url) === norm(a[1]); }); if (i < 0) return null;
    list = list.slice(); list[i] = { title: list[i].title === a[0] ? b[0] : list[i].title, url: b[1] }; return list;
  }
  function norm(u) { // for "is this page a favorite": DuckDuckGo's two start pages count as one
    try {
      var x = new URL(u);
      if (/(^|\.)duckduckgo\.com$/.test(x.hostname) && /^\/(html\/?)?$/.test(x.pathname) && !x.search) return 'ddg';
      return x.href;
    } catch (e) { return String(u); }
  }

  function create(A) {
    var P = Object.assign({ homeButton: true, lockBar: false, searchEngine: 'ddg', ddgLite: false, starButton: true, favicons: true, reduceTransparency: false, realAddress: false, realAddressSites: [], classicParser: false, streamPages: true, freshDns: false, blockAds: true, bookmarks: null, barReset: 0 }, A.prefs || {});
    var cur = '', ov = null, mode = 'direct', proxy = {}, onKey = null, canImp = true, toastT = 0, starBusy = false;
    var store = A.store || (function () { try { return g.localStorage; } catch (e) { return null; } })();
    var sget = function (k) { try { return store && store.getItem(k); } catch (e) { return null; } };
    var sset = function (k, v) { try { if (store) { v === null ? store.removeItem(k) : store.setItem(k, v); } } catch (e) {} };
    var call = function (path, body) { return A.api(path, body); };

    var host = document.createElement('pb-toolbar');
    host.style.cssText = 'all:initial;color-scheme:light dark;position:fixed;z-index:2147483647;pointer-events:none;--k:1;left:calc(12px*var(--k));bottom:calc(12px*var(--k));';
    var root = host.attachShadow({ mode: 'closed' });
    try { var sh = new CSSStyleSheet(); sh.replaceSync(CSS); root.adoptedStyleSheets = [sh]; }
    catch (e) { var st0 = document.createElement('style'); st0.textContent = CSS; root.appendChild(st0); } // (the app's CSP allows only the constructed form)
    var wrap = document.createElement('div');
    wrap.innerHTML = '<div class="bar" part="bar">' +
      '<button id="min" title="Hide toolbar" aria-label="Hide toolbar">' + ICON.globe + '</button>' +
      '<span class="rest">' +
      '<button id="home" title="Start page" aria-label="Start page">' + ICON.home + '</button>' +
      '<button id="back" title="Back" aria-label="Back">' + ICON.back + '</button>' +
      '<button id="fwd" title="Forward" aria-label="Forward">' + ICON.fwd + '</button>' +
      '<button id="reload" title="Reload" aria-label="Reload">' + ICON.reload + '</button>' +
      '<div class="omni"><button id="addr" class="host" title="Go to another address"></button>' +
      '<form id="f"><input id="in" type="text" inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="Search or enter address" aria-label="Address"></form>' +
      '<button id="star" title="Add to favorites" aria-label="Add to favorites" aria-pressed="false">' + ICON.star + '</button></div>' +
      '<button id="set" title="Settings" aria-label="Settings">' + ICON.gear + '</button>' +
      '</span></div><div class="toast" id="toast" role="status" hidden></div>';
    while (wrap.firstChild) root.appendChild(wrap.firstChild);
    var $ = function (id) { return root.getElementById(id); };
    var box = root.querySelector('.bar');
    var T = function (fn) { return function (e) { if (e && e.isTrusted) fn(e); }; };
    var stop = function (e) { e.stopPropagation(); };
    // (Pages act on a paste, a right click or the wheel wherever it happens, and stop it from working in the address box or settings.)
    ['keydown', 'keyup', 'keypress', 'beforeinput', 'input', 'click', 'pointerdown', 'mousedown', 'touchstart', 'touchmove', 'focusin',
      'paste', 'copy', 'cut', 'contextmenu', 'wheel'].forEach(function (t) { host.addEventListener(t, stop); });
    try { if (g.sessionStorage.getItem('__pb_bar') === 'min') box.classList.add('min'); } catch (e) {}

    function toast(t) {
      var el = $('toast'); el.textContent = t; el.hidden = false; clearTimeout(toastT);
      toastT = setTimeout(function () { el.hidden = true; }, 3500);
    }
    var quiet = function (e) { return e && e.message === 'signed out'; };

    // ---------- toolbar ----------
    $('min').onclick = T(function () { box.classList.toggle('min'); fixSoon(); try { g.sessionStorage.setItem('__pb_bar', box.classList.contains('min') ? 'min' : ''); } catch (e) {} });
    $('home').onclick = T(function () { A.home && A.home(); });
    $('back').onclick = T(function () { A.back ? A.back() : g.history.back(); });
    $('fwd').onclick = T(function () { A.forward ? A.forward() : g.history.forward(); });
    $('reload').onclick = T(function () { A.reload ? A.reload() : g.location.reload(); });
    $('set').onclick = T(function () { openSettings(); });
    $('addr').onclick = T(function () { box.classList.add('editing'); fixSoon(); $('in').value = cur; $('in').focus(); $('in').select(); });
    $('in').addEventListener('blur', function () { setTimeout(function () { box.classList.remove('editing'); fixSoon(); }, 150); });
    $('in').addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.preventDefault(); $('in').blur(); $('addr').focus(); } });
    $('f').addEventListener('submit', function (e) {
      e.preventDefault(); if (!e.isTrusted && e.isTrusted !== undefined) return;
      var u = normalize($('in').value); if (!u) return;
      $('in').blur(); A.navigate(u);
    });
    $('star').onclick = T(function () { toggleStar(); });
    function normalize(input) {
      var s = String(input).trim(); if (!s) return '';
      if (/^https?:\/\//i.test(s)) return s;
      if (!/\s/.test(s) && /^[^/?#@]+\.(?:[a-z\u00a1-\uffff]{2,}|xn--[a-z0-9-]+)(:\d+)?([/?#].*)?$/i.test(s)) return 'https://' + s;
      if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?([/?#]\S*)?$/.test(s)) return 'http://' + s; // (few of those have a certificate)
      var e = ENGINES[P.searchEngine] || ENGINES.ddg;
      return (e === ENGINES.ddg && P.ddgLite ? 'https://html.duckduckgo.com/html/?q=' : e[2]) + encodeURIComponent(s);
    }

    // ---------- favorites ----------
    var starred = null, starredOf = null; // the favorites' addresses, worked out again when the list changes
    function isStarred() {
      if (!cur || !P.bookmarks) return false;
      if (starredOf !== P.bookmarks) { starredOf = P.bookmarks; starred = new Set(starredOf.map(function (b) { return norm(b.url); })); }
      return starred.has(norm(cur));
    }
    function paintBar() {
      box.classList.toggle('nohome', P.homeButton === false || !A.home);
      box.classList.toggle('drag', !P.lockBar);
      box.classList.toggle('solid', !!P.reduceTransparency); if (ov) ov.classList.toggle('solid', !!P.reduceTransparency);
      box.classList.toggle('canstar', P.starButton !== false && !!cur);
      var on = isStarred(), s = $('star');
      s.classList.toggle('on', on); s.setAttribute('aria-pressed', String(on));
      var t = on ? 'Remove from favorites' : 'Add to favorites'; s.title = t; s.setAttribute('aria-label', t);
      var a = $('addr');
      try { var x = new URL(cur); a.textContent = x.host + (x.pathname.length > 1 ? x.pathname : ''); a.classList.remove('empty'); }
      catch (e) { a.textContent = 'Search or enter address'; a.classList.add('empty'); }
      fixSoon();
    }
    function toggleStar() {
      if (starBusy || !cur) return;
      var url = cur;
      starBusy = true;
      var have = P.bookmarks ? Promise.resolve() : call('/state').then(function (d) { setPrefs(d.prefs); });
      have.then(function () {
        var list = (P.bookmarks || []).slice(), key = norm(url), i = -1;
        list.forEach(function (b, n) { if (i < 0 && norm(b.url) === key) i = n; });
        if (i >= 0) list = list.filter(function (b) { return norm(b.url) !== key; });
        else {
          var h = ''; try { h = new URL(url).hostname.replace(/^www\./, ''); } catch (e) {}
          list.push({ title: String((A.title && A.title()) || h).replace(/\s+/g, ' ').trim().slice(0, 80) || h, url: url });
        }
        return call('/prefs', { bookmarks: list }).then(function (d) { setPrefs(d.prefs); toast(i >= 0 ? 'Removed from favorites' : 'Added to favorites'); });
      }).catch(function (e) { if (!quiet(e)) toast(e.message); }).then(function () { starBusy = false; });
    }

    // ---------- the toolbar's size ----------
    // Some sites have the browser zoom the whole page to fit the screen (Wikipedia is always 1120 pixels wide on
    // a tablet), and the toolbar with it. This cancels that zoom (--k), so it's the same size on every site.
    // Zooming in by hand still works on it: from then on it stays as it was until the window changes.
    var vv = g.visualViewport, k = 1, byHand = false, wide = g.outerWidth;
    function fitSize() {
      if (g.outerWidth !== wide) { wide = g.outerWidth; byHand = false; }
      if (byHand || !vv || !vv.scale) return;
      var n = Math.min(4, Math.max(0.25, 1 / vv.scale)); if (Math.abs(n - 1) < 0.02) n = 1;
      if (Math.abs(n - k) < 0.005) return;
      k = n; host.style.setProperty('--k', k.toFixed(4)); if (custom) loadPos();
    }
    var hands = function (e) { if (e.type === 'gesturestart' || (e.type === 'wheel' ? e.ctrlKey : e.touches.length > 1)) byHand = true; };
    ['touchstart', 'wheel', 'gesturestart'].forEach(function (t) { g.addEventListener(t, hands, { capture: true, passive: true }); });
    if (vv) vv.addEventListener('resize', fitSize);

    // ---------- moving the toolbar ----------
    // Until it's moved it sits bottom-left. After that its place is kept as fractions of the window
    // (so it survives rotation) and always clamped to stay on screen.
    var POSKEY = '__pb_bar_pos', custom = false;
    function setPos(l, t) {
      var r = box.getBoundingClientRect();
      l = Math.min(Math.max(0, l), Math.max(0, g.innerWidth - r.width)); t = Math.min(Math.max(0, t), Math.max(0, g.innerHeight - r.height));
      host.style.left = l + 'px'; host.style.top = t + 'px'; host.style.bottom = 'auto'; box.classList.add('moved'); custom = true;
    }
    function resetPos() { custom = false; box.classList.remove('moved'); host.style.left = host.style.bottom = 'calc(12px*var(--k))'; host.style.top = 'auto'; sset(POSKEY, null); }
    function savePos() { var r = box.getBoundingClientRect(); sset(POSKEY, JSON.stringify({ x: +(r.left / g.innerWidth).toFixed(4), y: +(r.top / g.innerHeight).toFixed(4) })); }
    function loadPos() {
      var p = null; try { p = JSON.parse(sget(POSKEY)); } catch (e) {}
      if (p && typeof p.x === 'number' && typeof p.y === 'number') setPos(p.x * g.innerWidth, p.y * g.innerHeight);
    }
    function fixSoon() { setTimeout(function () { if (custom) { var r = box.getBoundingClientRect(); setPos(r.left, r.top); } }, 0); }
    // "Reset toolbar position" asks every browser to reset once (barReset is when).
    function checkReset(stamp) {
      var seen = +(sget('__pb_bar_rs') || 0);
      if (stamp > seen) { sset('__pb_bar_rs', String(stamp)); if (custom || sget(POSKEY)) resetPos(); }
    }
    var drag = null, swallow = false;
    var noSelect = function (e) { e.preventDefault(); };
    function move(e) {
      if (!drag || e.pointerId !== drag.id) return;
      var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.on) { if (Math.abs(dx) + Math.abs(dy) < 6) return; drag.on = true; box.classList.add('dragging'); document.addEventListener('selectstart', noSelect, true); try { box.setPointerCapture(e.pointerId); } catch (x) {} }
      setPos(drag.l + dx, drag.t + dy); e.preventDefault();
    }
    function endDrag(e) {
      if (!drag || e.pointerId !== drag.id) return;
      var was = drag.on; drag = null; box.classList.remove('dragging');
      g.removeEventListener('pointermove', move, true); g.removeEventListener('pointerup', endDrag, true); g.removeEventListener('pointercancel', endDrag, true);
      document.removeEventListener('selectstart', noSelect, true);
      if (was) { swallow = true; setTimeout(function () { swallow = false; }, 80); savePos(); }
    }
    box.addEventListener('pointerdown', function (e) {
      if (P.lockBar || e.button > 0 || box.classList.contains('editing')) return;
      var r = box.getBoundingClientRect(); drag = { id: e.pointerId, x: e.clientX, y: e.clientY, l: r.left, t: r.top, on: false };
      g.addEventListener('pointermove', move, true); g.addEventListener('pointerup', endDrag, true); g.addEventListener('pointercancel', endDrag, true);
    });
    // A drag that ends over a button must not press it.
    box.addEventListener('click', function (e) { if (swallow) { e.stopPropagation(); e.preventDefault(); } }, true);
    g.addEventListener('resize', function () { fitSize(); var p = null; try { p = JSON.parse(sget(POSKEY)); } catch (e) {} if (p) loadPos(); else fixSoon(); });
    var mount = A.mount || null;
    function attach() { var m = mount || document.body || document.documentElement; if (!host.isConnected || (mount && host.parentNode !== mount)) m.appendChild(host); }
    attach(); if (!mount) setInterval(attach, 2000); // some sites rebuild <body>

    // ---------- prefs ----------
    function setPrefs(p) {
      if (!p) return;
      Object.assign(P, p);
      checkReset(P.barReset || 0);
      paintBar(); if (ov) showPrefs();
      if (A.onPrefs) A.onPrefs(P);
    }
    function refresh() { return call('/state').then(function (d) { setPrefs(d.prefs); return d; }).catch(function () {}); }

    // ---------- settings ----------
    function sq(id) { return ov.querySelector('#' + id); }
    function note(t) { sq('tt').textContent = t || ''; }
    function err(t) { sq('se').textContent = t || ''; }
    function setMode(m) {
      mode = m;
      ['direct', 'proxy'].forEach(function (k) { sq('m-' + k).setAttribute('aria-checked', String(k === m)); });
      sq('pf').hidden = m !== 'proxy';
      sq('mh').textContent = m === 'direct' ? '' : 'Sites see your proxy\'s IP.';
    }
    function fillProxy() {
      if (proxy.mode !== 'proxy') return;
      sq('pt').value = proxy.type; sq('ph').value = proxy.host; sq('po').value = proxy.port; sq('pu').value = proxy.user || '';
      sq('pw').value = ''; sq('pw').placeholder = proxy.hasPass ? 'Saved (leave blank to keep)' : '';
    }
    function showPrefs() {
      var rtc = P.webrtcMask !== false;
      sq('rtc').checked = rtc; sq('rtc').disabled = false;
      sq('rtch').textContent = rtc ? RTC_ON : RTC_OFF; sq('rtch').className = 'sm ' + (rtc ? 'mu' : 'warn');
      var imp = P.impersonate !== false && canImp;
      sq('imp').checked = imp; sq('imp').disabled = !canImp; sq('skip').disabled = !canImp;
      sq('imph').textContent = !canImp ? IMP_NA : imp ? IMP_ON : IMP_OFF; sq('imph').className = 'sm ' + (imp ? 'mu' : 'warn');
      if (root.activeElement !== sq('skip')) sq('skip').value = (P.impersonateSkip || []).join(', ');
      sq('hb').checked = P.homeButton !== false; sq('sb').checked = P.starButton !== false; sq('lb').checked = !!P.lockBar; sq('dl').checked = !!P.ddgLite;
      sq('eng').value = ENGINES[P.searchEngine] ? P.searchEngine : 'ddg'; sq('eng').disabled = false;
      sq('fv').checked = P.favicons !== false; sq('rt').checked = !!P.reduceTransparency; sq('ra').checked = P.realAddress === true; sq('cp').checked = !!P.classicParser; sq('sp').checked = P.streamPages !== false; sq('fd').checked = !!P.freshDns; sq('ab').checked = P.blockAds !== false;
      if (root.activeElement !== sq('ras')) sq('ras').value = (P.realAddressSites || []).join(', ');
      ['hb', 'sb', 'lb', 'dl', 'fv', 'rt', 'ra', 'cp', 'sp', 'fd', 'ab'].forEach(function (k) { sq(k).disabled = false; }); sq('ras').disabled = false;
      sq('hb').closest('.op').hidden = !A.home;
    }
    function savePref(body) {
      return call('/prefs', body).then(function (d) { setPrefs(d.prefs); return d; }).catch(function (e) { if (!quiet(e)) err(e.message); showPrefs(); }); // (the switches go back to how things are)
    }
    function test() {
      sq('rs').className = 'rs'; sq('rs').textContent = 'Testing the connection\u2026'; sq('ts').disabled = true; sq('sv').disabled = true;
      return call('/test', {}).then(function (r) {
        var rs = sq('rs'); rs.textContent = '';
        if (A.onTest) A.onTest(r);
        if (!r.ok) { rs.className = 'rs bad'; rs.textContent = r.error; return; }
        var b = document.createElement('b'); b.textContent = r.ip; rs.appendChild(b);
        rs.appendChild(document.createTextNode([[r.city, r.country].filter(Boolean).join(', '), r.org, r.ms + ' ms'].filter(Boolean).join(' \u00b7 ')));
        if (r.ips && r.ips.length > 1) {
          var w = document.createElement('p'); w.className = 'sm warn';
          w.textContent = 'Your exit IP changes between connections (' + r.ips.join(', ') + '). Sign-ins that take more than one step, like a password then a 2FA code, can fail when the code arrives from a different IP. Use a proxy with sticky sessions.';
          rs.appendChild(w);
        }
      }).catch(function (e) { if (quiet(e)) return; sq('rs').className = 'rs bad'; sq('rs').textContent = e.message; })
        .then(function () { sq('ts').disabled = false; sq('sv').disabled = false; });
    }
    function build() {
      ov = document.createElement('div'); ov.id = 'ov'; ov.hidden = true; ov.innerHTML = SET_HTML; ov.classList.toggle('solid', !!P.reduceTransparency); root.appendChild(ov);
      ov.addEventListener('click', function (e) {
        if (!e.isTrusted) return;
        var t = e.target.closest ? (e.target.closest('button') || e.target) : e.target;
        if (e.target === ov || t === sq('sx')) return closeSettings();
        if (t.getAttribute && t.getAttribute('data-m')) { typed = true; return setMode(t.getAttribute('data-m')); }
        if (t === sq('ts')) return test();
        if (t === sq('sv')) {
          var body = mode === 'direct' ? { mode: 'direct' } : { mode: 'proxy', type: sq('pt').value, host: sq('ph').value.trim(), port: sq('po').value.trim(), user: sq('pu').value, pass: sq('pw').value };
          err(''); return call('/proxy', body).then(function (d) { proxy = d.proxy; fillProxy(); return test(); })
            .catch(function (x) { if (quiet(x)) return; sq('rs').className = 'rs bad'; sq('rs').textContent = x.message; });
        }
        if (t === sq('rb')) { resetPos(); return savePref({ resetBar: true }).then(function () { note('Toolbar position reset.'); }); }
        if (t === sq('cc')) return call('/clear-cookies', {}).then(function () { note('Site cookies cleared. Each browser also clears sites\' stored data the next time it opens a site.'); }).catch(function (x) { if (!quiet(x)) err(x.message); });
        if (t === sq('lo')) return Promise.resolve(A.signOut && A.signOut()).catch(function () {});
      });
      ov.addEventListener('change', function (e) {
        if (!e.isTrusted) return;
        var t = e.target, k = t.getAttribute && t.getAttribute('data-p');
        if (k) { var b = {}; b[k] = t.checked; note(''); return savePref(b).then(function () { if (k === 'webrtcMask' || k === 'impersonate' || k === 'realAddress' || k === 'classicParser' || k === 'blockAds' || k === 'streamPages') note('Reload open pages to apply.'); }); }
        if (t === sq('eng')) {
          // (its start page among your favorites goes along)
          var change = { searchEngine: t.value }, moved = swapEngine(P.bookmarks, P.searchEngine, t.value); if (moved) change.bookmarks = moved;
          note(''); return savePref(change);
        }
        if (t === sq('skip')) return savePref({ impersonateSkip: t.value.split(/[\s,]+/).filter(Boolean) });
        if (t === sq('ras')) return savePref({ realAddressSites: t.value.split(/[\s,]+/).filter(Boolean) }).then(function () { note('Reload open pages to apply.'); });
      });
      ov.addEventListener('keydown', function (e) { if (e.key === 'Enter' && (e.target === sq('skip') || e.target === sq('ras'))) { e.preventDefault(); e.target.blur(); } });
      ov.addEventListener('input', function (e) {
        if (!e.isTrusted) return;
        if (sq('pf').contains(e.target)) typed = true;
        if (e.target !== sq('pp')) return;
        // Accepts scheme://user:pass@host:port, host:port, or the sellers' host:port:user:pass.
        var v = sq('pp').value.trim(), m; if (!v) return;
        if ((m = /^(socks5h?|socks4a?|https?):\/\/(?:([^:@]*)(?::([^@]*))?@)?(\[[^\]]+\]|[^:\/\s]+):(\d{1,5})\/?$/i.exec(v))) {
          sq('pt').value = m[1].toLowerCase().replace(/h$|a$/, ''); sq('pu').value = plain(m[2]);
          sq('pw').value = plain(m[3]); sq('ph').value = m[4].replace(/^\[|\]$/g, ''); sq('po').value = m[5];
        } else if ((m = /^([^:\s]+):(\d{1,5})(?::([^:\s]*):(.*))?$/.exec(v))) {
          sq('ph').value = m[1]; sq('po').value = m[2]; if (m[3] !== undefined) { sq('pu').value = m[3]; sq('pw').value = m[4]; }
        } else return;
        setMode('proxy'); sq('pp').value = ''; note('Filled in from the pasted address');
      });
      ov.addEventListener('submit', function (e) { e.preventDefault(); });
    }
    function focusables() { return [].slice.call(ov.querySelectorAll('button,input,select')).filter(function (x) { return !x.disabled && !x.closest('[hidden]'); }); }
    function closeSettings() {
      if (!ov || ov.hidden) return;
      ov.hidden = true; document.removeEventListener('keydown', onKey, true);
      if (opener && opener.focus) { try { opener.focus(); } catch (e) {} }
    }
    var opener = null, typed = false; // typed: something was filled in since the panel opened
    function plain(v) { try { return decodeURIComponent(v || ''); } catch (e) { return v; } } // (a password may have a bare % in it)
    function openSettings(msg) {
      if (!ov) build();
      opener = root.activeElement;
      ov.hidden = false; note(''); err(msg || ''); sq('rs').textContent = ''; sq('rs').className = 'rs';
      onKey = function (e) {
        if (!e.isTrusted) return;
        if (e.key === 'Escape') { e.stopPropagation(); closeSettings(); return; }
        if (e.key !== 'Tab') return;
        var f = focusables(); if (!f.length) return;
        var a = root.activeElement, i = f.indexOf(a);
        if (e.shiftKey && i <= 0) { e.preventDefault(); e.stopPropagation(); f[f.length - 1].focus(); }
        else if (!e.shiftKey && (i === f.length - 1 || i < 0)) { e.preventDefault(); e.stopPropagation(); f[0].focus(); }
      };
      document.addEventListener('keydown', onKey, true);
      sq('sx').focus(); showPrefs();
      sq('sw').textContent = 'Loading\u2026'; typed = false;
      call('/state').then(function (d) {
        sq('sw').textContent = '';
        proxy = d.proxy; canImp = d.canImpersonate !== false; sq('m-direct').hidden = !d.allowDirect;
        if (!typed) { setMode(d.proxy.mode === 'proxy' || !d.allowDirect ? 'proxy' : 'direct'); fillProxy(); } // (a slow answer doesn't undo what's been filled in)
        setPrefs(d.prefs);
        sq('who').textContent = 'Signed in as ' + (d.username || 'owner') + (d.owner ? ' (owner)' : '');
        sq('sess').textContent = d.localOnly ? 'Local only: no password is set.'
          : 'Signs out after ' + d.idleMinutes + ' idle minutes.';
        test();
      }).catch(function (e) {
        sq('sw').textContent = ''; if (!quiet(e)) err('Settings can\'t be loaded here (' + e.message + ').');
        if (!typed) setMode('direct');
      });
    }

    // ---------- start ----------
    fitSize(); loadPos(); checkReset(P.barReset || 0); paintBar();
    if (!P.bookmarks && P.starButton !== false) refresh(); // learn which pages are favorites (only the star shows it)
    g.document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible' && cur) refresh(); });
    return {
      update: function (u) { if (cur === (u || '')) return; cur = u || ''; paintBar(); },
      openSettings: openSettings, closeSettings: closeSettings, setPrefs: setPrefs, prefs: function () { return P; }, normalize: normalize,
    };
  }

  // The settings calls of the pages on the server's own address (/__pb/ui): the browse cookie plus
  // the per-session key. `fetchFn` is the page's original fetch (inject.js patches window.fetch).
  create.uiApi = function (fetchFn, key) {
    return function (path, body) {
      return fetchFn.call(g, '/__pb/ui' + path, { method: body ? 'POST' : 'GET', cache: 'no-store', credentials: 'same-origin',
        headers: { 'x-pb-ui': key || '', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { if (!r.ok) throw new Error(d.error || ('Error ' + r.status)); return d; }); });
    };
  };
  create.swapEngine = swapEngine;
  g.__PB_CHROME = create;
})(window);
