'use strict';
// Which addresses may be connected to: DNS lookups, and refusing private and internal ones.
const dns = require('dns');
const net = require('net');

// IPv6 written any way (::ffff:7f00:1 is 127.0.0.1, ::a9fe:a9fe is 169.254.169.254) is read
// in full, and addresses that carry an IPv4 address inside are checked as that address.
function v6Groups(v) {
  v = v.toLowerCase().replace(/%.*$/, '');
  const dot = /(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (dot) { const [a, b, c, d] = dot[1].split('.').map(Number); v = v.slice(0, -dot[1].length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16); }
  const [head, tail] = v.split('::');
  const h = head ? head.split(':') : [], t = tail !== undefined && tail ? tail.split(':') : [];
  const fill = v.includes('::') ? 8 - h.length - t.length : 0;
  const g = [...h, ...Array(Math.max(0, fill)).fill('0'), ...t].map((x) => parseInt(x || '0', 16));
  return g.length === 8 && g.every((x) => x >= 0 && x <= 0xffff) ? g : null;
}
const v4Of = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const g = v6Groups(ip);
  if (!g) return true; // can't read it: don't connect
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0 || g[5] === 0xffff)) return isPrivateIp(v4Of(g[6], g[7])) || g[5] === 0; // ::/96, ::ffff:0:0/96
  if (g[0] === 0x64 && g[1] === 0xff9b) return true;            // NAT64
  if (g[0] === 0x2002) return isPrivateIp(v4Of(g[1], g[2]));   // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return true;               // Teredo
  if (g[0] === 0x100 && !g[1] && !g[2] && !g[3]) return true;   // discard
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0 || (g[0] & 0xff00) === 0xff00;
}
// The lookup for Node's own connections: the same checked (and remembered) addresses as impit's check.
const lookupFor = (s) => (host, opts, cb) => {
  publicAddrs(host, s.u.prefs.freshDns).then((all) => {
    const addrs = opts && (opts.family === 4 || opts.family === 6) ? all.filter((a) => a.family === opts.family) : all;
    if (!addrs.length) throw Object.assign(new Error(`No address for ${host}`), { code: 'ENOTFOUND' });
    return addrs;
  }).then((addrs) => (opts && opts.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family)), cb);
};

function blockedTarget(s, url) {
  if (s.proxy.mode !== 'direct') return null;
  const h = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(h) && isPrivateIp(h)) return Object.assign(new Error('Blocked private address'), { code: 'EPRIVATE' });
  if (/^localhost$|\.localhost$|\.internal$|\.local$/i.test(h)) return Object.assign(new Error('Blocked internal host'), { code: 'EPRIVATE' });
  return null;
}

function lookupAll(host) {
  return new Promise((resolve, reject) => dns.lookup(host, { all: true }, (e, a) => (e ? reject(e) : resolve(a))));
}
// A site's addresses, refused if any is private, remembered for a minute per host: a page makes
// dozens of requests to the same hosts, and each lookup otherwise waits its turn on Node's small DNS
// thread pool. Requests that arrive together share one lookup. A failed or blocked lookup isn't
// kept, so it's done again next time. fresh ("Always look up sites from scratch"): nothing remembered.
// (Node connects to exactly these addresses. impit is only checked here: it looks them up itself.)
const DNS_TTL = 60e3, dnsChecks = new Map(); // host -> { exp, p }
function publicAddrs(h, fresh) {
  const now = Date.now(), hit = fresh ? null : dnsChecks.get(h);
  if (hit && hit.exp > now) return hit.p;
  const p = (net.isIP(h) ? Promise.resolve([{ address: h, family: net.isIP(h) }]) : lookupAll(h)).then((addrs) => {
    const bad = addrs.find((a) => isPrivateIp(a.address));
    if (bad) throw Object.assign(new Error(`Blocked private address ${bad.address}`), { code: 'EPRIVATE' });
    return addrs;
  });
  if (fresh) return p;
  dnsChecks.delete(h); dnsChecks.set(h, { exp: now + DNS_TTL, p });
  p.catch(() => { const c = dnsChecks.get(h); if (c && c.p === p) dnsChecks.delete(h); });
  while (dnsChecks.size > 2000) dnsChecks.delete(dnsChecks.keys().next().value);
  return p;
}

module.exports = { v6Groups, lookupFor, publicAddrs, blockedTarget, dnsChecks };
