'use strict';
// Shows site scripts their real address.
//
// Every site shares this server's origin, so a script reading location (or window.location,
// document.location, top.location...) would see the proxy's address. Some sites decide things by
// it: Instagram turns off its live-message gateway for any domain that isn't its own. The browser
// won't let location itself be replaced, so scripts are rewritten to use a stand-in that inject.js
// provides:
//   location          -> __pb$location        (every binding named location, consistently renamed)
//   X.location        -> __pb$L(X)            (the stand-in when X is a window or document)
//   X.location = v    -> __pb$S(X, v)         (navigates through the proxy)
// The code is parsed (meriyah), so strings, comments and object keys are left alone. Anything that
// fails to parse is served unchanged.
// The background worker is a fresh Node instance: give it the same compiled-code cache as server.js.
try { require('module').enableCompileCache?.(require('path').join(__dirname, '.node-cache')); } catch {}
const { parse } = require('meriyah');
const crypto = require('crypto');
const vm = require('vm');
const path = require('path');
const { Worker, isMainThread, parentPort } = require('worker_threads');

// Scripts can end up in frames without inject.js (about:blank frames a page fills itself); there
// the helpers fall back to the real location.
const PRELUDE = 'if(!globalThis.__pb$L){Object.defineProperty(globalThis,"__pb$location",{configurable:true,get:function(){return location},set:function(v){location=v}});'
  + 'globalThis.__pb$L=function(o){return o==null?void 0:o.location};globalThis.__pb$S=function(o,v){return o.location=v}}';
const NAME = '__pb$location';
// The parsed form of a script takes many times its size in memory, and the server has 512 MB in
// all: bigger scripts are served as they are.
const MAX_SIZE = 2 * 1024 * 1024;

const SKIP_KEY_PARENTS = new Set(['Property', 'MethodDefinition', 'PropertyDefinition', 'AccessorProperty']);

function rewriteJs(code, opts = {}) {
  if (typeof code !== 'string' || code.indexOf('location') === -1 || code.length > MAX_SIZE) return code;
  let ast = null;
  // Module scripts are fetched in cors mode, classic ones in no-cors: try the likely kind first.
  const tries = opts.module === true ? [true, false] : [false, true];
  let asModule = false;
  for (const module of tries) {
    try { ast = parse(code, { module, next: true, webcompat: true, ranges: true, lexical: false }); asModule = module; break; } catch {}
  }
  if (!ast) return code;
  const edits = []; // { pos, end, text, n } — end === pos for an insertion
  let n = 0;
  const ins = (pos, text) => edits.push({ pos, end: pos, text, n: n++ });
  const rep = (pos, end, text) => edits.push({ pos, end, text, n: n++ });
  // Before an expression: return(a||b).location must not become return__pb$L(...).
  const open = (pos, text) => ins(pos, (/[\w$\u0080-\uffff]/.test(code[pos - 1] || '') ? ' ' : '') + text);
  const targets = new Set(); // x.location where it's assigned to by a pattern: ({ a: x.location } = o)
  let exportsLoc = false;    // export const location = ..., whose exported name has to stay
  const binds = (p) => !!p && (isLoc(p) || [p.left, p.argument, p.value].some(binds) || (p.elements || p.properties || []).some(binds));
  const isLoc = (id) => id && id.type === 'Identifier' && id.name === 'location';
  // x.location, and x["location"] too
  const locMember = (m) => m && m.type === 'MemberExpression' && m.object.type !== 'Super' && (m.computed ? m.property && m.property.type === 'Literal' && m.property.value === 'location' : isLoc(m.property));
  // Where a member access's own ".location" / "?.location" / "[...]" begins. The object's range
  // leaves out any parentheses around it, so this is found from the property backwards.
  const accessAt = (m) => {
    let i = m.computed ? code.lastIndexOf('[', m.property.start) : code.lastIndexOf('.', m.property.start);
    if (code[i - 1] === '.' && m.computed) i--; // ?.[
    if (code[i - 1] === '?') i--;
    return i;
  };
  const hasOptional = (x) => { for (let i = 0; x && i < 64; i++) { if (x.optional) return true; x = x.object || x.callee; } return false; };

  // Where "location" appears in the text: subtrees without it are skipped, which is most of them.
  const hits = []; for (let i = code.indexOf('location'); i !== -1; i = code.indexOf('location', i + 8)) hits.push(i);
  const has = (a, b) => { let lo = 0, hi = hits.length; while (lo < hi) { const m = (lo + hi) >> 1; if (hits[m] < a) lo = m + 1; else hi = m; } return lo < hits.length && hits[lo] < b; };
  const walk = (node, parent, key, chain) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.end - node.start > 8 && !has(node.start, node.end)) return;
    if (node.end - node.start < 8 && node.type !== 'Identifier') return;
    switch (node.type) {
      case 'Identifier':
        if (node.name !== 'location') return;
        if (parent) {
          if (parent.type === 'MemberExpression' && key === 'property' && !parent.computed) return;
          if (SKIP_KEY_PARENTS.has(parent.type) && key === 'key' && !parent.computed) return;
          if (/^(LabeledStatement|BreakStatement|ContinueStatement|MetaProperty|ExportAllDeclaration)$/.test(parent.type)) return;
        }
        rep(node.start, node.end, NAME);
        return;
      case 'Property':
        if (node.shorthand && isLoc(node.key)) {
          rep(node.key.start, node.key.end, 'location: ' + NAME);
          if (node.value && node.value.type === 'AssignmentPattern') walk(node.value.right, node.value, 'right', chain);
          return;
        }
        break;
      case 'ImportSpecifier':
        if (isLoc(node.local)) {
          if (node.imported && node.imported.start === node.local.start) rep(node.local.start, node.local.end, 'location as ' + NAME);
          else rep(node.local.start, node.local.end, NAME);
        }
        return;
      case 'ImportDefaultSpecifier': case 'ImportNamespaceSpecifier':
        if (isLoc(node.local)) rep(node.local.start, node.local.end, NAME);
        return;
      case 'ObjectPattern':
        for (const p of node.properties) if (p.value && p.value.type === 'MemberExpression') targets.add(p.value);
        break;
      case 'ExportNamedDeclaration': {
        const d = node.declaration;
        if (d && (isLoc(d.id) || (d.declarations || []).some((x) => binds(x.id)))) exportsLoc = true;
        break;
      }
      case 'ExportSpecifier':
        if (parent.source) return; // (names in another file, not this one's)
        if (isLoc(node.local)) {
          if (node.exported && node.exported.start === node.local.start) rep(node.local.start, node.local.end, NAME + ' as location');
          else rep(node.local.start, node.local.end, NAME);
        }
        return;
      case 'ChainExpression':
        walk(node.expression, node, 'expression', true);
        return;
      case 'AssignmentExpression':
        if (node.operator === '=' && locMember(node.left) && !hasOptional(node.left)) {
          const obj = node.left.object;
          open(node.left.start, '__pb$S(');
          rep(accessAt(node.left), code.indexOf('=', node.left.end) + 1, ',');
          ins(node.end, ')');
          walk(obj, node.left, 'object', chain);
          walk(node.right, node, 'right', chain);
          return;
        }
        break;
      case 'MemberExpression':
        if (locMember(node)) {
          const asCallee = parent && (parent.type === 'CallExpression' || parent.type === 'NewExpression') && key === 'callee';
          const target = parent && ((parent.type === 'UpdateExpression') || (parent.type === 'UnaryExpression' && parent.operator === 'delete')
            || (parent.type === 'AssignmentExpression' && key === 'left') || (parent.type === 'ForInStatement' && key === 'left') || (parent.type === 'ForOfStatement' && key === 'left')
            || (parent.type === 'TaggedTemplateExpression' && key === 'tag') || parent.type === 'RestElement' || targets.has(node));
          if (!asCallee && !target && !(parent && /Pattern$/.test(parent.type) && key !== 'right')) {
            const obj = node.object;
            open(node.start, '__pb$L(');
            rep(accessAt(node), node.end, ')');
            // Inside an optional chain the stand-in may be undefined where the chain would have
            // stopped: keep the next step optional so it stops there too.
            if (chain && parent && parent.type === 'MemberExpression' && key === 'object' && (node.optional || hasOptional(obj))) {
              if (parent.computed) ins(node.end, '?.');
              else rep(accessAt(parent), parent.property.start, '?.');
            }
            walk(obj, node, 'object', chain);
            return;
          }
        }
        break;
    }
    for (const k in node) {
      if (k === 'type' || k === 'start' || k === 'end' || k === 'range' || k === 'loc') continue;
      const v = node[k];
      if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === 'string') walk(c, node, k, chain); }
      else if (v && typeof v.type === 'string') walk(v, node, k, chain);
    }
  };
  walk(ast, null, null, false);
  if (!edits.length) return code;

  edits.sort((a, b) => a.pos - b.pos || (a.end - a.pos) - (b.end - b.pos) || a.n - b.n);
  let out = '', at = 0;
  for (const e of edits) {
    if (e.pos < at) continue; // overlapping edit (shouldn't happen): keep the first
    out += code.slice(at, e.pos) + e.text;
    at = e.end;
  }
  out += code.slice(at) + (exportsLoc ? `\n;export{${NAME} as location}` : '');
  let p = 0; // end of any "use strict" prologue, which has to stay first
  for (const st of ast.body) { if (st.type === 'ExpressionStatement' && st.directive) p = st.end; else break; }
  ast = null; // let the first parse go before the check below makes another
  // A mistake here would break the whole site, so the result must parse too; if not, the script
  // is served as it came.
  // (V8's own syntax check for classic scripts: far lighter than parsing again here.)
  try { if (asModule) parse(out, { module: true, next: true, webcompat: true }); else new vm.Script(out); } catch { return code; }

  if (opts.prelude) {
    const pAt = p === 0 ? 0 : edits.reduce((d, e) => (e.pos < p ? d + e.text.length - (e.end - e.pos) : d), p);
    out = out.slice(0, pAt) + (p ? ';' : '') + PRELUDE + ';' + out.slice(pAt);
  }
  return out;
}

if (!isMainThread && parentPort) {
  parentPort.on('message', ({ id, code, opts }) => {
    let out = code;
    try { out = rewriteJs(code, opts); } catch {}
    parentPort.postMessage({ id, out });
  });
  return;
}

// ---- main thread: cache + one worker, so big scripts don't stall other requests ----
const SMALL = 64 * 1024; // smaller scripts are quicker to rewrite here than to hand over
const CACHE_MAX = 16 * 1024 * 1024;
const cache = new Map(), size = (v) => v.length + 100; let cacheSize = 0;
function cacheGet(k) { const v = cache.get(k); if (v !== undefined) { cache.delete(k); cache.set(k, v); } return v; }
// (A script that stays as it was is kept as "", not as its text: that can be a piece cut from a page, and would keep the whole page in memory.)
function cachePut(k, code, out) {
  const v = out === code ? '' : out;
  if (v.length > CACHE_MAX / 4) return;
  if (cache.has(k)) cacheSize -= size(cache.get(k)); // two requests rewrote the same script at once
  cache.set(k, v); cacheSize += size(v);
  for (const [ok, ov] of cache) { if (cacheSize <= CACHE_MAX) break; cache.delete(ok); cacheSize -= size(ov); }
}
let worker = null, seq = 0, busy = 0;
const pending = new Map(), inflight = new Map(); // inflight: script's key -> promise
// Scripts go to the worker one at a time, so only one is ever parsed (and copied) at once.
const queue = [];
function pump() {
  while (!busy && queue.length) {
    const id = queue.shift(); const p = pending.get(id); if (!p) continue;
    busy = id;
    try { getWorker().postMessage({ id, code: p.code, opts: p.opts }); } catch { busy = 0; pending.delete(id); clearTimeout(p.t); p.resolve(p.code); }
  }
  idleStop();
}
function getWorker() {
  if (worker) return worker;
  // Its own memory cap: a script too big to parse kills only the worker (the script is then served
  // as it came), never the server. It's stopped after a minute unused, which frees its memory.
  worker = new Worker(path.join(__dirname, 'jsrewrite.js'), { resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16 } });
  worker.unref();
  worker.on('message', ({ id, out }) => {
    const p = pending.get(id); if (p) { pending.delete(id); clearTimeout(p.t); p.resolve(out); }
    if (busy === id) busy = 0; pump();
  });
  // The worker died (most likely a script too big for its memory cap): that script is served as it
  // came and the rest carry on with a new worker.
  // ('error' is followed by 'exit': only the first counts, or it would take the new worker down too.)
  const w = worker;
  const fail = () => {
    if (worker !== w) return;
    worker = null;
    const p = busy && pending.get(busy); if (p) { pending.delete(busy); clearTimeout(p.t); p.resolve(p.code); }
    busy = 0; pump();
  };
  worker.on('error', fail); worker.on('exit', fail);
  return worker;
}
let idleTimer = null;
function idleStop() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (worker && !pending.size) { const w = worker; worker = null; busy = 0; w.terminate().catch(() => {}); } else if (worker) idleStop(); }, 60000);
  idleTimer.unref();
}
// Never fails: on any problem (or if it takes too long) the script is served as it was.
function rewriteJsAsync(code, opts = {}, timeoutMs = 15000) {
  if (typeof code !== 'string' || code.indexOf('location') === -1) return Promise.resolve(code);
  const key = crypto.createHash('sha1').update(opts.prelude ? 'p' : 'n').update(opts.module ? 'm' : 's').update(code).digest('base64');
  const hit = cacheGet(key);
  if (hit !== undefined) return Promise.resolve(hit || code);
  if (inflight.has(key)) return inflight.get(key); // the same script asked for twice at once
  if (code.length < SMALL) { let out = code; try { out = rewriteJs(code, opts); } catch {} cachePut(key, code, out); return Promise.resolve(out); }
  const job = new Promise((resolve) => {
    const id = ++seq;
    const t = setTimeout(() => { pending.delete(id); resolve(code); }, timeoutMs);
    pending.set(id, { resolve: (out) => { cachePut(key, code, out); resolve(out); }, t, code, opts });
    queue.push(id); pump();
  });
  inflight.set(key, job); job.then(() => inflight.delete(key));
  return job;
}

module.exports = { rewriteJs, rewriteJsAsync };
