'use strict';
// Pages the server makes itself (errors, the tab lookup), and the headers every proxied reply gets.
const { LOCAL_ONLY, APP_ORIGIN } = require('./config');
const { rand } = require('./people');
const { browseSession, isLoopback } = require('./sessions');
const { P_RE } = require('./urls');
const { chromeSrc } = require('./pagescripts');
const { iconHref } = require('./tabicons');

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Reloading, reopening or going back to a page asks for its real path (say /direct/inbox) with nothing
// that says which site it was on, and the server only knows the site this person used last. Every tab
// keeps its own list of path -> site (inject.js, in sessionStorage), so a top-level page load gets a
// tiny page first that looks the path up in that tab and continues to the right site. A plain link to
// a path on the same site (no reload) keeps the site its Referer names.
function tabLookupPage(req, res, s, guess, fromReferer) {
  const nonce = rand(16);
  res.set({ 'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin' });
  const cfg = JSON.stringify({ t: s.token, g: guess, r: fromReferer, a: APP_ORIGIN }).replace(/</g, '\\u003c');
  res.type('html').send(`<!DOCTYPE html><meta charset="utf-8"><title>Opening…</title><script nonce="${nonce}">(function(){
var c=${cfg},k=location.pathname+location.search,m={},t='navigate';
try{m=JSON.parse(sessionStorage.getItem('__pb_tab')||'{}')||{}}catch(e){}
try{t=performance.getEntriesByType('navigation')[0].type}catch(e){}
var o=(c.r&&t==='navigate')?c.g:(m[k]||c.g);
if(!o||!/^https?:\\/\\/[^/]+$/.test(o)){location.replace(c.a+'/');return}
location.replace('/p/'+c.t+'/'+o.replace('://','/')+k+location.hash)})()</script>`);
}

function proxiedHeaders(req, res) {
  // Pages may only load from this server (i.e. through the proxy). Anything that slips past
  // rewriting is blocked instead of leaking a direct request from your own IP. Other sites
  // can't frame these pages (they carry your logged-in sessions).
  res.set({
    'Content-Security-Policy': "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; form-action 'self'; base-uri 'self'; frame-ancestors 'self'",
    'Referrer-Policy': 'same-origin', 'X-Robots-Tag': 'noindex, nofollow',
  });
}
// link: true for a link to the app, or { href, text }.
function errorPage(res, status, title, detail, link) {
  const to = link === true ? { href: APP_ORIGIN + '/', text: 'Open Proxy Browser' } : link;
  // With a browse session, the page gets the same toolbar as every site (type another address, go
  // home or back). Not inside frames or for scripted requests, and not for a refused visitor.
  let bar = '', icon = '';
  try {
    const req = res.req, dest = req && req.headers['sec-fetch-dest'];
    const s = req && (!dest || dest === 'document') && !(LOCAL_ONLY && !isLoopback(req)) ? browseSession(req) : null;
    if (s) {
      const m = P_RE.exec(req.originalUrl || '');
      const pf = s.u.prefs;
      if (m) try { icon = `<link rel="icon" href="${esc(iconHref(s, new URL('/favicon.ico', `${m[2]}://${m[3]}`).href))}">`; } catch {}
      const cfg = JSON.stringify({ a: APP_ORIGIN, k: s.uiKey, t: s.token, u: m ? `${m[2]}://${m[3]}${m[4] || '/'}` : '',
        p: { homeButton: pf.homeButton, lockBar: pf.lockBar, searchEngine: pf.searchEngine, ddgLite: pf.ddgLite, starButton: pf.starButton, reduceTransparency: pf.reduceTransparency, barReset: pf.barReset } }).replace(/</g, '\\u003c');
      bar = `<script src="${chromeSrc()}"></script><script>(function(){var c=${cfg},mk=window.__PB_CHROME;try{delete window.__PB_CHROME}catch(e){}if(!mk)return;
function prox(u){var x;try{x=new URL(u)}catch(e){return u}return '/p/'+c.t+'/'+x.protocol.slice(0,-1)+'/'+x.host+x.pathname+x.search+x.hash}
var api=mk.uiApi(window.fetch,c.k),ui=mk({api:api,prefs:c.p,
navigate:function(u){location.href=prox(u)},currentUrl:function(){return c.u},title:function(){return ''},
home:function(){location.href=c.a+'/'},reload:function(){if(c.u)location.href=prox(c.u);else location.reload()},
signOut:function(){return api('/logout',{}).catch(function(){}).then(function(){location.href=c.a+'/'})}});ui.update(c.u)})()</script>`;
    }
  } catch { bar = ''; }
  res.status(status).type('html').send(`<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title>${icon}
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:90vh;background:light-dark(#efece6,#14161a);color:light-dark(#17181b,#e9e6df)}div{max-width:30em;padding:24px}h1{font-size:22px;margin:0 0 8px}p{color:light-dark(#66625b,#b7b2a8)}a{color:light-dark(#c93a22,#ff7a5c)}</style>
<div><h1>${esc(title)}</h1><p>${esc(detail)}</p>${to ? `<p><a href="${esc(to.href)}">${esc(to.text)}</a></p>` : ''}</div>${bar}`);
}

module.exports = { tabLookupPage, proxiedHeaders, errorPage };
