'use strict';
// Moving to a new address: brings the site logins this browser kept for the old one.
//
// Browsers keep storage per address, so only a page on the old address can read what's there. /__pb/move
// on the new server (MOVE_FROM) opens the same page on the old one (MOVE_TO), which hands over the sealed
// cookie copy and the sites' localStorage with postMessage. Each side only talks to the one address in its
// settings, and nothing is sent before a click. Both servers need the same JAR_SECRET.
const express = require('express');
const { rand, jarKey, importJar } = require('./people');
const { browseSession } = require('./sessions');
const { errorPage } = require('./pages');

const originOf = (name) => {
  const v = process.env[name]; if (!v) return '';
  try { const u = new URL(v); if (/^https?:$/.test(u.protocol)) return u.origin; } catch {}
  console.error(`${name} isn't an address like https://my-browser-pages.onrender.com, so moving is off.`); return '';
};
const MOVE_FROM = originOf('MOVE_FROM'), MOVE_TO = originOf('MOVE_TO');

function movePage(res, title, detail, button, script) {
  const nonce = rand(16);
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` });
  res.type('html').send(`<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<style nonce="${nonce}">:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:90vh;background:light-dark(#efece6,#14161a);color:light-dark(#17181b,#e9e6df)}div{max-width:30em;padding:24px}h1{font-size:22px;margin:0 0 8px}p{color:light-dark(#66625b,#b7b2a8)}button{font:inherit;padding:8px 16px}</style>
<div><h1>${title}</h1><p>${detail}</p><button id="go">${button}</button><p id="say" role="status"></p></div>
<script nonce="${nonce}">(function(){var go=document.getElementById('go'),say=function(t){document.getElementById('say').textContent=t};
${script}})()</script>`);
}

// On the new server: receives, and keeps what the old one sends.
function receivePage(req, res) {
  if (!browseSession(req)) return errorPage(res, 401, 'Sign in first', 'Sign in to the app and open any site, then come back to this address.', true);
  movePage(res, 'Bring your site logins here', `This opens ${MOVE_FROM} in a new tab, where you confirm. For sites you used there, the logins from there replace the ones here.`, 'Continue', `
var from=${JSON.stringify(MOVE_FROM)},w=null,busy=false;
go.onclick=function(){w=window.open(from+'/__pb/move','_blank');say(w?'Waiting for the other tab. The old server can take a minute to wake up.':'Your browser blocked the new tab. Allow it and try again.')};
addEventListener('message',function(e){
  if(!w||e.source!==w||e.origin!==from||busy||!e.data||e.data.pbMove!==1)return;
  busy=true;say('Moving…');
  fetch('/__pb/move',{method:'POST',body:String(e.data.jar||''),headers:{'content-type':'text/plain'}}).then(function(r){return r.json()}).then(function(d){
    if(d.error){busy=false;say(d.error);return}
    // Only once the sealed copy has opened: then it's the same person's.
    var s=e.data.store||{},missed=0;
    Object.keys(s).forEach(function(k){if(k.indexOf('__pb_')!==0)try{localStorage.setItem(k,String(s[k]))}catch(x){missed++}});
    go.hidden=true;say('Done: cookies of '+d.sites+(d.sites===1?' site':' sites')+' moved.'+(missed?' Some stored data didn\\'t fit.':'')+' You can close both tabs. Reload sites that are open.');
  }).catch(function(){busy=false;say('That didn\\'t work. Try again.')});
});`);
}
const receive = [(req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const s = browseSession(req);
  if (!s) return res.status(401).json({ error: 'You\'re signed out. Sign in, open any site, and try again.' });
  if (!jarKey(s.uid)) return res.status(400).json({ error: 'This server has no JAR_SECRET.' });
  req.pb = s; next();
}, express.text({ limit: '4mb', type: () => true }), (req, res) => {
  const sites = importJar(req.pb.uid, req.pb.u, req.body);
  if (sites === null) return res.status(400).json({ error: 'The old copy didn\'t open. Both servers need the same JAR_SECRET, the same person has to be signed in, and it can\'t be over 30 days old.' });
  res.json({ sites });
}];

// On the old server: hands over what this browser kept for it.
function sendPage(req, res) {
  movePage(res, 'Send your site logins?', `This sends the site logins this browser kept here to ${MOVE_TO}.`, 'Send', `
var to=${JSON.stringify(MOVE_TO)},jar=null;try{jar=localStorage.getItem('__pb_jar')}catch(e){}
if(!window.opener){go.hidden=true;say('Start at '+to+'/__pb/move instead.')}
else if(!jar){go.hidden=true;say('This browser has no saved logins for this address. Use the browser you used it with.')}
go.onclick=function(){var s={};
  for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);if(k.indexOf('__pb_')!==0)s[k]=localStorage.getItem(k)}
  window.opener.postMessage({pbMove:1,jar:jar,store:s},to);go.hidden=true;say('Sent. Go back to the other tab.')};`);
}

function mountMove(app) {
  if (MOVE_FROM) { app.get('/__pb/move', receivePage); app.post('/__pb/move', receive); }
  else if (MOVE_TO) app.get('/__pb/move', sendPage);
}

module.exports = { mountMove };
