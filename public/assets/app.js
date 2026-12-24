{
  'use strict';
  const $ = (id) => document.getElementById(id);
  const API = String(window.PB_API || '').replace(/\/+$/, '');
  const st = { token: '', proxy: { mode: 'direct' }, prefs: {} };
  // The sign-in token lives only on this (the app's) origin; sites you browse can't read it.
  const store = {
    get() { try { return localStorage.getItem('pb_token') || ''; } catch { return ''; } },
    set(v) { try { v ? localStorage.setItem('pb_token', v) : localStorage.removeItem('pb_token'); } catch {} },
  };

  // ---------- API ----------
  async function api(path, body, opt) {
    const headers = {};
    if (body) headers['content-type'] = 'application/json';
    if (st.token) headers.authorization = 'Bearer ' + st.token;
    let r;
    try {
      r = await fetch(API + '/__pb/api' + path, { method: body ? 'POST' : 'GET', headers, cache: 'no-store',
        credentials: 'omit', keepalive: !!(opt && opt.keepalive), body: body ? JSON.stringify(body) : undefined });
    } catch { throw new Error('Can\'t reach the server. It may be waking up, so try again in a few seconds.'); }
    let data = {}; try { data = await r.json(); } catch {}
    if (r.status === 401 && path !== '/login') { st.token = ''; store.set(''); showLogin('Your session ended. Sign in again.'); throw new Error('signed out'); }
    if (!r.ok) throw new Error(data.error || `Error ${r.status}`);
    return data;
  }
  function toast(msg) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 3200); }

  // ---------- sign-in ----------
  function showLogin(msg, needsTotp = true) {
    if (chrome) chrome.closeSettings();
    editing = false; items = []; closePop(false);
    $('app').hidden = true; $('login').hidden = false; $('codeWrap').hidden = !needsTotp;
    $('code').required = false; $('loginErr').textContent = msg || '';
    // Not focused by script: browsers only offer saved logins on a field the person clicks or taps
    // into, so a field that already has focus wouldn't show the password manager's list.
    if (msg) $('password').focus();
  }
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('loginBtn'); btn.disabled = true; $('loginErr').textContent = '';
    try {
      const d = await api('/login', { username: $('username').value, password: $('password').value, code: $('code').value.replace(/\s/g, '') });
      $('username').value = ''; $('password').value = ''; $('code').value = '';
      enter(d);
    } catch (err) { $('loginErr').textContent = err.message; $('code').value = ''; }
    finally { btn.disabled = false; }
  });

  // ---------- prefs kept here too ----------
  // The server forgets everything when it restarts, so this copy (per person, in this browser) is
  // sent back, but only when the server says its prefs are fresh (d.prefsFresh: nothing changed since
  // it started). Otherwise the server's value wins (the page toolbar changes them too) and is stored here.
  const lk = (k) => (st.profile ? `${k}:${st.profile}` : k);
  const PREF_KEYS = [ // [pref, stored as, localStorage name]
    ['webrtcMask', 'bool', 'pb_webrtc_mask'], ['impersonate', 'bool', 'pb_impersonate'], ['impersonateSkip', 'json', 'pb_impersonate_skip'],
    ['homeButton', 'bool', 'pb_pref_homeButton'], ['lockBar', 'bool', 'pb_pref_lockBar'], ['searchEngine', 'json', 'pb_pref_searchEngine'], ['ddgLite', 'bool', 'pb_pref_ddgLite'],
    ['starButton', 'bool', 'pb_pref_starButton'], ['favicons', 'bool', 'pb_pref_favicons'], ['reduceTransparency', 'bool', 'pb_pref_reduceTransparency'], ['realAddress', 'bool', 'pb_pref_realAddressV2'], ['realAddressSites', 'json', 'pb_pref_realAddressSitesV2'], ['classicParser', 'bool', 'pb_pref_classicParser'], ['streamPages', 'bool', 'pb_pref_streamPages'], ['freshDns', 'bool', 'pb_pref_freshDns'], ['blockAds', 'bool', 'pb_pref_blockAds'],
    ['bookmarks', 'json', 'pb_pref_bookmarks']];
  function readPref([k, kind, name]) {
    try {
      const v = localStorage.getItem(lk(name));
      if (v === null) return undefined;
      return kind === 'bool' ? v === '1' : JSON.parse(v);
    } catch { return undefined; }
  }
  function writePref([k, kind, name], v) {
    try { localStorage.setItem(lk(name), kind === 'bool' ? (v ? '1' : '0') : JSON.stringify(v)); } catch {}
  }
  function storePrefs(p) { for (const d of PREF_KEYS) if (p[d[0]] !== undefined) writePref(d, p[d[0]]); }
  function mergePrefs(d) {
    // The site list once started as instagram.com; a list saved under the old name isn't brought back.
    try { localStorage.removeItem(lk('pb_pref_realAddressSites')); } catch {}
    const prefs = { ...(d.prefs || {}) }, resend = {};
    for (const def of PREF_KEYS) {
      const k = def[0], mine = readPref(def);
      if (k === 'impersonate' && d.canImpersonate === false) continue;
      if (d.prefsFresh && mine !== undefined && JSON.stringify(mine) !== JSON.stringify(prefs[k])) { resend[k] = mine; prefs[k] = mine; }
    }
    // Once: favorites started with DuckDuckGo whatever you searched with. Now it's your search engine.
    let done = true; try { done = !!localStorage.getItem(lk('pb_search_favorite')); } catch {}
    if (!done) {
      const first = (prefs.bookmarks || [])[0];
      const moved = first && first.url === 'https://duckduckgo.com/' && window.__PB_CHROME && window.__PB_CHROME.swapEngine(prefs.bookmarks, 'ddg', prefs.searchEngine);
      if (moved) resend.bookmarks = prefs.bookmarks = moved;
      try { localStorage.setItem(lk('pb_search_favorite'), '1'); } catch {}
    }
    storePrefs(prefs);
    if (Object.keys(resend).length) api('/prefs', resend).then((r) => chrome && chrome.setPrefs(r.prefs)).catch(() => {});
    return prefs;
  }

  // ---------- the toolbar and settings (shared with sites and error pages: chrome-ui.js) ----------
  let chrome = null;
  function makeChrome(prefs) {
    chrome = window.__PB_CHROME({
      mount: $('app'), prefs,
      // (When cookies were cleared is kept here as well: a server that has restarted since would take the old ones back.)
      api: (path, body) => api(path, body).then((d) => { if (d.cleared) try { localStorage.setItem(lk('pb_cleared'), String(d.cleared)); } catch {} return d; }),
      navigate: (u) => go(u),
      currentUrl: () => '',
      title: () => '',
      signOut: async () => {
        try { await api('/logout', {}); } catch {}
        st.token = ''; store.set(''); chrome.closeSettings(); showLogin('Signed out.');
      },
      onPrefs: (p) => { storePrefs(p); st.prefs = { ...p }; renderQuick(); },
      onTest: showTest,
    });
    delete window.__PB_CHROME;
  }

  function enter(d) {
    Object.assign(st, { token: d.token, proxy: d.proxy, profile: d.profile || '' });
    store.set(d.token);
    st.prefs = mergePrefs(d);
    if (!chrome) makeChrome(st.prefs); else chrome.setPrefs(st.prefs);
    renderQuick();
    $('login').hidden = true; $('app').hidden = false;
    if (st.proxy.mode === 'none') { setPill('warn', 'Set a proxy'); chrome.openSettings('Choose how sites should connect: this server\'s IP is turned off, so enter a proxy.'); }
    else runTest();
  }

  // ---------- browsing ----------
  async function go(input) {
    const u = chrome.normalize(input); if (!u) return;
    try { new URL(u); } catch { toast('That address doesn\'t look right'); return; }
    $('progress').hidden = false;
    let cleared = 0; try { cleared = +localStorage.getItem(lk('pb_cleared')) || 0; } catch {}
    try { const r = await api('/launch', { url: u, cleared }); location.href = r.go; }
    catch (err) { $('progress').hidden = true; if (err.message !== 'signed out') toast(err.message); }
  }
  window.addEventListener('pageshow', () => { $('progress').hidden = true; });

  // ---------- favorites on the start page ----------
  const ICON = {
    pencil: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4"/></svg>',
    check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  };
  const bookmarks = () => (st.prefs && Array.isArray(st.prefs.bookmarks) ? st.prefs.bookmarks : []);
  let editing = false, items = [], nextId = 1, saving = false;
  const shown = () => (editing ? items : bookmarks());
  const letter = (t) => ((t || '').trim().match(/[\p{L}\p{N}]/u) || ['•'])[0].toUpperCase();
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
  // What a typed address means (adds https:// when no scheme), or null when it isn't one.
  function cleanUrl(v) {
    let s = String(v || '').trim(); if (!s) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
    try { const u = new URL(s); return (/^https?:$/.test(u.protocol) && (u.hostname.includes('.') || u.hostname === 'localhost')) && u.href.length <= 2048 ? u.href : null; }
    catch { return null; }
  }
  const announce = (t) => { $('qlive').textContent = ''; setTimeout(() => { $('qlive').textContent = t; }, 30); };
  // DuckDuckGo's start page honours "Lightweight DuckDuckGo".
  function bookmarkTarget(url) {
    try {
      const u = new URL(url);
      if (/^(www\.)?duckduckgo\.com$/.test(u.hostname) && u.pathname === '/' && !u.search) return st.prefs.ddgLite ? 'https://html.duckduckgo.com/html/' : 'https://duckduckgo.com/';
    } catch {}
    return url;
  }

  // Site icons: the server fetches them (GET /favicon); shown here from blob: URLs, kept for this visit.
  const icons = new Map(), iconSrc = new Map(); // origin -> Promise<blob url | ''>; origin -> the url once loaded
  function iconFor(url) {
    let o; try { o = new URL(url).origin; } catch { return Promise.resolve(''); }
    if (!icons.has(o)) {
      icons.set(o, fetch(API + '/__pb/api/favicon?url=' + encodeURIComponent(o), { headers: { authorization: 'Bearer ' + st.token }, credentials: 'omit' })
        .then((r) => (r.ok ? r.blob() : null)).then((b) => (b && b.size ? URL.createObjectURL(b) : '')).catch(() => '').then((u) => { iconSrc.set(o, u); return u; }));
    }
    return icons.get(o);
  }
  function makeFav(b) {
    const f = document.createElement('span'); f.className = 'fav'; f.setAttribute('aria-hidden', 'true');
    f.textContent = letter(b.title || hostOf(b.url));
    const put = (src) => {
      if (!src) return;
      const im = new Image(); im.alt = ''; im.draggable = false;
      im.onload = () => { f.textContent = ''; f.classList.add('img'); f.append(im); };
      im.src = src; // on error the letter stays
    };
    let o = ''; try { o = new URL(b.url).origin; } catch {}
    if (iconSrc.get(o)) put(iconSrc.get(o)); else iconFor(b.url).then(put);
    return f;
  }
  function tool(id, cls, svg, label) {
    const w = document.createElement('div'); w.className = 'chipw tool'; w.setAttribute('role', 'listitem');
    const c = document.createElement('button'); c.type = 'button'; c.id = id; c.className = 'chip ' + cls; c.innerHTML = svg + '<span></span>'; c.lastChild.textContent = label;
    w.append(c); return w;
  }
  function renderQuick(focusSel) {
    const q = $('quick'); q.textContent = '';
    const fav = st.prefs.favicons !== false;
    document.documentElement.classList.toggle('rt', !!st.prefs.reduceTransparency);
    q.classList.toggle('cz', editing); $('qhelpw').classList.toggle('on', editing); $('qhelpw').inert = !editing;
    for (const b of shown()) {
      const w = document.createElement('div'); w.className = 'chipw'; w.setAttribute('role', 'listitem');
      if (editing) w.dataset.id = b.id;
      const el = document.createElement('button'); el.type = 'button'; el.className = 'chip'; el.dataset.url = b.url; el.title = b.url;
      if (fav) { el.classList.add('hasfav'); el.append(makeFav(b)); }
      const t = document.createElement('span'); t.textContent = b.title; el.append(t); w.append(el);
      if (editing) {
        const p = document.createElement('button'); p.type = 'button'; p.className = 'pen'; p.innerHTML = ICON.pencil;
        p.setAttribute('aria-label', 'Edit ' + b.title); p.setAttribute('aria-haspopup', 'dialog'); w.append(p);
      }
      q.append(w);
    }
    if (editing && items.length < 50) q.append(tool('addChip', '', ICON.plus, 'Add'));
    q.append(editing ? tool('customize', 'done', ICON.check, 'Done') : tool('customize', 'ghost', ICON.pencil, 'Customize'));
    if (editing) $('customize').setAttribute('aria-label', 'Done customizing');
    if (pop) placePop();
    if (focusSel) { const e = q.querySelector(focusSel); if (e) e.focus(); }
  }
  const q$ = $('quick');
  q$.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.id === 'customize') return editing ? finish() : startEdit();
    if (b.id === 'addChip') return openPop(null);
    if (b.classList.contains('pen')) return openPop(b.parentElement.dataset.id);
    if (b.classList.contains('chip') && !editing) go(bookmarkTarget(b.dataset.url));
  });
  q$.addEventListener('contextmenu', (e) => { if (editing) e.preventDefault(); });
  $('pill').addEventListener('click', () => chrome && chrome.openSettings());
  function setPill(cls, text) { const p = $('pill'); p.className = 'pill ' + cls; $('pillText').textContent = text; }
  function showTest(r) {
    if (!r || !r.ok) { setPill('bad', `${st.proxy.mode === 'proxy' ? st.proxy.type.toUpperCase() + ' proxy' : 'Server IP'} · not working`); return; }
    const label = st.proxy.mode === 'proxy' ? `${st.proxy.type.toUpperCase()} proxy` : 'Server IP';
    const where = [r.city, r.country].filter(Boolean).join(', ');
    if (r.ips && r.ips.length > 1) setPill('warn', [label, where, 'IP changes'].filter(Boolean).join(' · '));
    else setPill('ok', [label, where, r.ip].filter(Boolean).join(' · '));
  }
  async function runTest() {
    setPill('', 'Testing…');
    try { showTest(await api('/test', {})); }
    catch (err) { if (err.message !== 'signed out') setPill('bad', 'Not connected'); }
  }

  // ---------- customize mode ----------
  // Edits stay in `items` until Done, which saves them (also saved if the page is hidden mid-edit).
  const listOut = () => items.map((it) => ({ title: (it.title || '').trim().slice(0, 80) || hostOf(it.url), url: it.url }));
  const changed = () => JSON.stringify(listOut()) !== JSON.stringify(bookmarks().map((b) => ({ title: b.title, url: b.url })));
  function startEdit() {
    items = bookmarks().map((b) => ({ id: nextId++, title: b.title, url: b.url }));
    editing = true; renderQuick('#customize'); announce('Customize mode. Use the pencil on a favorite to edit it.');
  }
  async function finish() {
    if (saving) return;
    if (pop) { if (!popSubmit()) closePop(false); }
    if (!changed()) { editing = false; items = []; renderQuick('#customize'); return; }
    saving = true; $('customize').disabled = true;
    try {
      const r = await api('/prefs', { bookmarks: listOut() });
      st.prefs = { ...st.prefs, bookmarks: r.prefs.bookmarks }; storePrefs(st.prefs);
      editing = false; items = []; chrome.setPrefs(r.prefs); renderQuick('#customize');
    } catch (err) { if (err.message !== 'signed out') toast('Couldn\'t save: ' + err.message); const c = $('customize'); if (c) c.disabled = false; }
    saving = false;
  }
  function saveQuiet() {
    if (!editing || !changed() || saving) return;
    api('/prefs', { bookmarks: listOut() }, { keepalive: true }).then((r) => { st.prefs = { ...st.prefs, bookmarks: r.prefs.bookmarks }; storePrefs(st.prefs); }).catch(() => {});
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveQuiet(); });
  window.addEventListener('pagehide', saveQuiet);

  // The edit popover: a small card by the chip, for renaming, changing the address or deleting.
  let pop = null; // { el, id (null = new), t, u, err }
  function openPop(id) {
    if (pop && pop.id === id) return closePop(true);
    closePop(false);
    const it = id == null ? { title: '', url: '' } : items.find((x) => String(x.id) === String(id)); if (!it) return;
    const el = document.createElement('form'); el.className = 'pop'; el.setAttribute('role', 'dialog'); el.noValidate = true;
    el.setAttribute('aria-label', id == null ? 'Add favorite' : 'Edit favorite');
    el.innerHTML = '<label for="popT">Name</label><input id="popT" type="text" maxlength="80" autocomplete="off" placeholder="Name">' +
      '<label for="popU">Address</label><input id="popU" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="example.com">' +
      '<p class="err" id="popErr" role="alert"></p><div class="pop-act"><button type="button" class="danger" id="popDel">Delete</button><span class="grow"></span>' +
      '<button type="button" id="popCancel">Cancel</button><button type="submit" class="primary">Save</button></div>';
    pop = { el, id, t: el.querySelector('#popT'), u: el.querySelector('#popU'), err: el.querySelector('#popErr') };
    pop.t.value = it.title; pop.u.value = it.url; el.querySelector('#popDel').hidden = id == null;
    $('app').append(el); placePop(); pop.t.focus();
    el.addEventListener('submit', (e) => { e.preventDefault(); popSubmit(); });
    el.addEventListener('click', (e) => {
      if (e.target.id === 'popCancel') closePop(true);
      else if (e.target.id === 'popDel') {
        const i = items.findIndex((x) => String(x.id) === String(id)); items.splice(i, 1); closePop(false);
        const n = items[Math.min(i, items.length - 1)];
        renderQuick(n ? `[data-id="${n.id}"] .pen` : '#addChip'); announce('Deleted');
      }
    });
    pop.u.addEventListener('input', () => { pop.u.removeAttribute('aria-invalid'); pop.err.textContent = ''; });
  }
  function popSubmit() {
    if (!pop) return false;
    const url = cleanUrl(pop.u.value);
    if (!url) {
      if (!pop.u.value.trim() && pop.id == null && !pop.t.value.trim()) return false;
      pop.u.setAttribute('aria-invalid', 'true'); pop.err.textContent = pop.u.value.trim() ? 'That doesn\'t look like a web address (like example.com).' : 'Enter the address.';
      pop.u.focus(); return false;
    }
    const title = pop.t.value.trim() || hostOf(url); let id = pop.id;
    if (id == null) { if (items.length >= 50) { pop.err.textContent = 'You can keep up to 50 favorites.'; return false; } id = nextId++; items.push({ id, title, url }); }
    else { const it = items.find((x) => String(x.id) === String(id)); it.title = title; it.url = url; }
    closePop(false); renderQuick(`[data-id="${id}"] .pen`); return true;
  }
  function closePop(back) {
    if (!pop) return;
    const { el, id } = pop; pop = null; el.remove();
    if (back) { const e = $('quick').querySelector(id == null ? '#addChip' : `[data-id="${id}"] .pen`); if (e) e.focus(); }
  }
  function placePop() {
    const { el, id } = pop;
    const a = $('quick').querySelector(id == null ? '#addChip' : `[data-id="${id}"] .chip`); if (!a) return;
    const r = a.getBoundingClientRect(), w = Math.min(320, window.innerWidth - 16);
    el.style.width = w + 'px'; const h = el.offsetHeight;
    let top = r.bottom + 8; if (top + h > window.innerHeight - 8 && r.top - h - 8 >= 8) top = r.top - h - 8;
    el.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px'; el.style.top = Math.max(8, top) + 'px';
  }
  window.addEventListener('resize', () => pop && placePop()); $('quick').addEventListener('scroll', () => pop && placePop());
  document.addEventListener('keydown', (e) => { if (pop && e.key === 'Escape') { e.preventDefault(); closePop(true); } });
  document.addEventListener('pointerdown', (e) => { if (pop && !pop.el.contains(e.target) && !e.target.closest('.pen, #addChip')) closePop(false); }, true);

  // Reordering: press and hold (touch) or drag (mouse) a chip; Alt + Left/Right from the keyboard.
  // While dragging, the lifted chip only moves with a transform (set once per frame); the chips' boxes
  // are measured at the start and after each reorder, never per pointer move; the others glide with FLIP.
  const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let dg = null;
  const slots = (skip) => [...$('quick').children].filter((n) => n !== skip && (n.dataset.id || n.classList.contains('ph')));
  const measure = (d) => { d.list = slots(d.w); d.rects = d.list.map((n) => n.getBoundingClientRect()); d.stale = false; };
  function flip(d, fn) {
    const els = d.list, before = els.map((n) => n.getBoundingClientRect());
    els.forEach((n) => n.getAnimations().forEach((a) => a.cancel())); fn();
    measure(d); // layout positions, with no animation in them
    if (reduceMotion()) return;
    els.forEach((n, i) => { const a = d.rects[i], dx = before[i].left - a.left, dy = before[i].top - a.top;
      if (dx || dy) n.animate([{ transform: `translate3d(${dx}px,${dy}px,0)` }, { transform: 'none' }], { duration: 170, easing: 'cubic-bezier(.2,.7,.3,1)' }); });
  }
  function arm() {
    const d = dg; if (!d || d.armed) return; d.armed = true; clearTimeout(d.timer);
    const w = d.w, r = w.getBoundingClientRect(); d.r0 = r; d.px = d.x; d.py = d.y;
    const ph = document.createElement('div'); ph.className = 'chipw ph'; ph.style.width = r.width + 'px'; ph.style.height = r.height + 'px';
    w.before(ph); d.ph = ph; w.style.width = r.width + 'px'; w.style.height = r.height + 'px';
    w.style.left = r.left + 'px'; w.style.top = r.top + 'px'; w.classList.add('lift');
    measure(d);
    try { navigator.vibrate && navigator.vibrate(8); } catch {}
  }
  function frame() {
    const d = dg; if (!d) return; d.raf = 0;
    d.w.style.transform = `translate3d(${d.px - d.x}px,${d.py - d.y}px,0)`;
  }
  // Moves the placeholder where the pointer is: past a chip's middle, or to either end of the list.
  function steer(d) {
    if (d.stale) measure(d);
    const x = d.px, y = d.py, ph = d.ph, inR = (r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    const pi = d.list.indexOf(ph);
    if (inR(d.rects[pi])) return;
    const hi = d.rects.findIndex((r, i) => i !== pi && inR(r));
    if (hi >= 0) {
      const hit = d.list[hi], r = d.rects[hi], after = x > r.left + r.width / 2;
      if (after ? hit.nextSibling !== ph : hit.previousSibling !== ph) flip(d, () => (after ? hit.after(ph) : hit.before(ph)));
      return;
    }
    const first = d.list[0], last = d.list[d.list.length - 1], fr = d.rects[0], lr = d.rects[d.rects.length - 1];
    if (y < fr.top) { if (first !== ph) flip(d, () => first.before(ph)); }
    else if (y > lr.bottom || (y >= lr.top && x > lr.right)) { if (last !== ph) flip(d, () => last.after(ph)); }
  }
  q$.addEventListener('pointerdown', (e) => {
    if (!editing || e.button > 0 || dg) return;
    const chip = e.target.closest('.chip'), w = chip && chip.parentElement; if (!w || !w.dataset.id) return;
    closePop(false);
    dg = { id: e.pointerId, w, x: e.clientX, y: e.clientY, px: e.clientX, py: e.clientY, armed: false, touch: e.pointerType !== 'mouse', timer: 0, raf: 0, stale: false };
    try { q$.setPointerCapture(e.pointerId); } catch {}
    if (dg.touch) dg.timer = setTimeout(arm, 250); else { e.preventDefault(); chip.focus({ preventScroll: true }); }
  });
  q$.addEventListener('pointermove', (e) => {
    const d = dg; if (!d || e.pointerId !== d.id) return;
    if (!d.armed) {
      const m = Math.hypot(e.clientX - d.x, e.clientY - d.y);
      if (d.touch) { if (m > 12) { clearTimeout(d.timer); dg = null; } return; } // moved before the hold: not a drag
      if (m < 4) return; arm();
    }
    d.px = e.clientX; d.py = e.clientY;
    if (!d.raf) d.raf = requestAnimationFrame(frame);
    steer(d);
  });
  q$.addEventListener('scroll', () => { if (dg) dg.stale = true; });
  window.addEventListener('resize', () => { if (dg) dg.stale = true; });
  function endDrag(e) {
    const d = dg; if (!d || e.pointerId !== d.id) return;
    dg = null; clearTimeout(d.timer); cancelAnimationFrame(d.raf);
    try { q$.releasePointerCapture(e.pointerId); } catch {}
    if (!d.armed) return;
    const w = d.w, from = w.getBoundingClientRect();
    d.ph.replaceWith(w); w.classList.remove('lift'); ['width', 'height', 'left', 'top', 'transform'].forEach((k) => w.style.removeProperty(k));
    if (!reduceMotion()) { const a = w.getBoundingClientRect(), dx = from.left - a.left, dy = from.top - a.top;
      if (dx || dy) w.animate([{ transform: `translate3d(${dx}px,${dy}px,0)` }, { transform: 'none' }], { duration: 140, easing: 'ease-out' }); }
    const order = [...$('quick').querySelectorAll('[data-id]')].map((n) => n.dataset.id), was = items.map((x) => String(x.id));
    if (order.join() !== was.join()) { items = order.map((id) => items.find((x) => String(x.id) === id)); announce(`Moved to position ${order.indexOf(w.dataset.id) + 1} of ${items.length}`); }
    const c = w.querySelector('.chip'); if (c) c.focus({ preventScroll: true });
  }
  q$.addEventListener('pointerup', endDrag); q$.addEventListener('pointercancel', endDrag);
  q$.addEventListener('keydown', (e) => {
    if (!editing || !e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    const chip = e.target.closest && e.target.closest('.chip'), w = chip && chip.parentElement; if (!w || !w.dataset.id) return;
    e.preventDefault();
    const i = items.findIndex((x) => String(x.id) === w.dataset.id), j = i + (e.key === 'ArrowLeft' ? -1 : 1);
    if (j < 0 || j >= items.length) return;
    [items[i], items[j]] = [items[j], items[i]]; renderQuick(`[data-id="${w.dataset.id}"] .chip`); announce(`Moved to position ${j + 1} of ${items.length}`);
  });

  // ---------- boot ----------
  // The app never runs inside someone else's frame (it can't send X-Frame-Options as a static site).
  if (window.top !== window) { document.body.textContent = 'Proxy Browser can\'t be shown inside another page.'; throw new Error('framed'); }
  if (!API) showLogin('This app isn\'t configured: config.js is missing the server address.');
  else {
    st.token = store.get();
    api('/state').then((d) => (d.authed ? enter(d) : showLogin('', d.needsTotp))).catch((e) => {
      if (e.message !== 'signed out') showLogin(e.message);
    });
  }
}
