'use strict';
// "Block ads and trackers": which hosts are on the block lists. Two collections are used, each made up of
// several lists: NextDNS's own ad and tracker list and the AdGuard DNS filter. They aren't part of this
// repository: `npm ci` downloads them (node lib/adblock.js), and the server gets them again once they're
// a week old. Each host is kept as a number, so 300,000 of them take ~2.5 MB and a lookup takes microseconds.
const fs = require('fs');
const path = require('path');

// (Not from ./config: that stops the process when the server's password isn't set, and `npm ci` also runs
// where it never is, such as the app's own service on Render.)
const ALLOW_DIRECT = process.env.ALLOW_DIRECT !== 'false';
const FILE = process.env.AD_LISTS_FILE || path.join(__dirname, '..', '.adlists');
const ADGUARD = 'https://adguardteam.github.io/AdGuardSDNSFilter/Filters/filter.txt';
const NEXTDNS = 'https://raw.githubusercontent.com/nextdns/blocklists/HEAD/blocklists/nextdns-recommended.json'; // names its lists and exceptions
const MAX_AGE = 7 * 864e5;

// A 53-bit hash (cyrb53): two different hosts sharing one is not something that happens.
function hash(s, from = 0) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = from; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 4294967296 * (2097151 & b) + (a >>> 0);
}
function has(list, h) {
  let lo = 0, hi = list.length - 1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (list[m] === h) return true; if (list[m] < h) lo = m + 1; else hi = m - 1; }
  return false;
}
// Is the host, or a domain it belongs to, in the list?
function hasDomain(list, host) {
  for (let i = 0; ; i++) { if (has(list, hash(host, i))) return true; i = host.indexOf('.', i); if (i === -1) return false; }
}

// ---- reading the lists ----
const HOST = /^(?=.{4,253}$)[a-z0-9_-]+(\.[a-z0-9_-]+)+$/;
// An AdGuard rule that isn't simply a domain ("||ads-*.example.com^", "-ads1."), as a pattern for host names.
function patternOf(rule) {
  const m = /^(\|\|?)?([a-z0-9._*-]+)(\^?\|?)$/.exec(rule); if (!m || m[2].replace(/[*.]/g, '').length < 3) return null;
  if (m[3] && !m[2].includes('.') && m[1]) return null; // ("||com^" would take out everything under .com)
  return (m[1] === '||' ? '(?:^|\\.)' : m[1] ? '^' : '') + m[2].replace(/\./g, '\\.').replace(/\*+/g, '.*') + (m[3] ? '$' : '');
}
// adguard: the filter's text; nextdns: { hosts: [texts], exclusions: ["*.x.com"] }. (Works through the
// text in turns, so the server can answer others in between.)
async function build(adguard, nextdns) {
  const domains = [], hosts = [], allowed = [], patterns = [], allowPatterns = [], off = new Set();
  const eachLine = async (text, f) => {
    let n = 0;
    for (let i = 0, e; i < text.length; i = e + 1) {
      e = text.indexOf('\n', i); if (e === -1) e = text.length;
      f(text.slice(i, e).trim()); if (++n % 2000 === 0) await new Promise(setImmediate);
    }
  };
  await eachLine(adguard, (line) => {
    if (!line || line[0] === '!' || line[0] === '#') return;
    const allow = line.startsWith('@@'), cut = line.indexOf('$'), opt = cut === -1 ? '' : line.slice(cut + 1);
    const rule = line.slice(allow ? 2 : 0, cut === -1 ? undefined : cut).toLowerCase();
    if (opt && opt !== 'important' && opt !== 'badfilter') return; // (for clients or record types a proxy doesn't have)
    const m = /^\|\|([^*^|]+)\^\|?$/.exec(rule), name = m && HOST.test(m[1]) ? m[1] : null;
    if (opt === 'badfilter') { if (name) off.add(hash(name)); return; } // (takes back the same rule from another list)
    if (name) (allow ? allowed : domains).push(hash(name));
    else { const p = patternOf(rule); if (p) (allow ? allowPatterns : patterns).push(p); }
  });
  const ex = nextdns.exclusions.map((x) => String(x).toLowerCase());
  const exHosts = new Set(ex.filter((x) => !x.startsWith('*.'))), exDomains = ex.filter((x) => x.startsWith('*.')).map((x) => x.slice(1));
  for (const text of nextdns.hosts) await eachLine(text, (line) => { // "0.0.0.0 ads.example.com"
    const m = /^(?:0\.0\.0\.0|127\.0\.0\.1)\s+([^\s#]+)/.exec(line), name = m && m[1].toLowerCase();
    if (name && HOST.test(name) && !/^[\d.]+$/.test(name) && !name.endsWith('.localdomain') && !exHosts.has(name) && !exDomains.some((d) => name.endsWith(d))) hosts.push(hash(name));
  });
  const sorted = (a) => { const t = Float64Array.from(a).sort(); let n = 0; for (let i = 0; i < t.length; i++) if (!i || t[i] !== t[i - 1]) t[n++] = t[i]; return t.slice(0, n); };
  return { made: Date.now(), domains: sorted(domains.filter((h) => !off.has(h))), hosts: sorted(hosts), allowed: sorted(allowed), patterns, allowPatterns };
}
async function download() {
  const get = async (url) => { const r = await fetch(url, { signal: AbortSignal.timeout(30000) }); if (!r.ok) throw new Error(`${url} answered ${r.status}`); return r.text(); };
  const def = JSON.parse(await get(NEXTDNS));
  const urls = def.sources.filter((x) => x.format === 'hosts' && /^https:\/\//.test(x.url)).map((x) => x.url);
  const [adguard, ...hosts] = await Promise.all([ADGUARD, ...urls].map(get));
  const L = await build(adguard, { hosts, exclusions: def.exclusions || [] });
  if (L.domains.length < 10000 || L.hosts.length < 10000) throw new Error('the lists look incomplete');
  return L;
}

// ---- the saved copy: a line of JSON (padded so the numbers after it line up), then the numbers ----
function save(L, file = FILE) {
  let head = JSON.stringify({ made: L.made, n: [L.domains.length, L.hosts.length, L.allowed.length], patterns: L.patterns, allowPatterns: L.allowPatterns });
  head = Buffer.from(head + ' '.repeat(7 - Buffer.byteLength(head) % 8) + '\n');
  const tmp = `${file}.${process.pid}`;
  fs.writeFileSync(tmp, Buffer.concat([head, ...[L.domains, L.hosts, L.allowed].map((t) => Buffer.from(t.buffer, t.byteOffset, t.byteLength))]));
  fs.renameSync(tmp, file);
}
function read(file = FILE) {
  const b = fs.readFileSync(file), at = b.indexOf(10) + 1, head = JSON.parse(b.toString('utf8', 0, at));
  const all = new Float64Array(b.buffer.slice(b.byteOffset + at, b.byteOffset + b.length)), [d, h, a] = head.n;
  if (all.length !== d + h + a) throw new Error('cut short');
  return { made: head.made, patterns: head.patterns, allowPatterns: head.allowPatterns, domains: all.subarray(0, d), hosts: all.subarray(d, d + h), allowed: all.subarray(d + h) };
}

// ---- asking ----
let lists = null, known = new Map(); // host -> blocked? (pages ask for the same few hosts over and over)
function use(L) {
  // Each pattern is only tried on a host that has its longest piece of plain text in it.
  const ready = (list) => list.map((p) => ({ p, re: null, text: p.replace('(?:^|\\.)', '').replace(/[$^]/g, '').split('.*').map((t) => t.replace(/\\/g, '')).sort((a, b) => b.length - a.length)[0] }));
  lists = { ...L, patterns: ready(L.patterns), allowPatterns: ready(L.allowPatterns) }; known = new Map();
}
const fits = (list, host) => list.some((x) => host.includes(x.text) && (x.re || (x.re = new RegExp(x.p))).test(host));
function isAdHost(host) {
  if (!lists) return false;
  host = host.toLowerCase(); if (host.endsWith('.')) host = host.slice(0, -1);
  let v = known.get(host);
  if (v === undefined) {
    v = (hasDomain(lists.domains, host) || has(lists.hosts, hash(host)) || fits(lists.patterns, host))
      && !hasDomain(lists.allowed, host) && !fits(lists.allowPatterns, host);
    if (known.size > 5000) known.clear();
    known.set(host, v);
  }
  return v;
}
// Reads the saved lists, and gets new ones if there are none or they're old. The download isn't part of
// anyone's browsing; it still goes out from the server's own address, so not with ALLOW_DIRECT=false.
function startAdblock() {
  try { use(read()); } catch {}
  const refresh = async () => {
    if (!ALLOW_DIRECT || (lists && Date.now() - lists.made < MAX_AGE)) return;
    try { const L = await download(); use(L); save(L); } catch (e) { console.warn(`Couldn't get the ad and tracker lists (${e.message}); ${lists ? 'using the older ones' : 'nothing is blocked'} for now.`); }
  };
  setTimeout(refresh, 60e3).unref(); setInterval(refresh, 6 * 3600e3).unref(); // (not while the server is busy starting)
}

module.exports = { isAdHost, startAdblock, build, save, read, use };

if (require.main === module) {
  download().then((L) => { save(L); console.log(`Ad and tracker lists: ${L.domains.length + L.hosts.length} hosts and domains, ${L.patterns.length} patterns.`); })
    .catch((e) => console.warn(`Couldn't get the ad and tracker lists (${e.message}). The server tries again a minute after it starts.`)); // (never fails the install)
}
