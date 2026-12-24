'use strict';
// Fixes for services that check which site embeds them (captchas, frames).

// reCAPTCHA reports the address of the page it's embedded in (the "co" parameter) and Google
// refuses addresses the site's key doesn't list ("Invalid domain"). Report the real site instead.
function fixCaptchaHost(target, embedUrl) {
  if (!embedUrl || !/(^|\.)(google\.com|recaptcha\.net)$/i.test(target.hostname) || !/\/recaptcha\//.test(target.pathname)) return;
  const co = target.searchParams.get('co'); if (!co) return;
  let decoded = '';
  try { decoded = Buffer.from(co.replace(/\./g, '=').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } catch { return; }
  let ours; try { ours = new URL(decoded.replace(/:\d+$/, '')); } catch { return; }
  let real; try { real = new URL(embedUrl); } catch { return; }
  if (ours.hostname === real.hostname) return;
  const port = real.port || (real.protocol === 'https:' ? '443' : '80');
  let enc = Buffer.from(`${real.protocol}//${real.hostname}:${port}`).toString('base64');
  if (/[-_]/.test(co)) enc = enc.replace(/\+/g, '-').replace(/\//g, '_');
  target.searchParams.set('co', enc.replace(/=/g, '.'));
}

// Meta's captcha frame (www.fbsbx.com/captcha/...) is told which site embeds it in a "referer"
// parameter the page builds from location.origin, which here is this server. Report the real site.
function fixEmbedReferer(req, target, embedUrl) {
  if (!embedUrl || !/(^|\.)fbsbx\.com$/i.test(target.hostname) || !target.pathname.startsWith('/captcha/')) return;
  const v = target.searchParams.get('referer'); if (!v) return;
  let d = v, levels = 0; // the value may be URL-encoded once or twice on top of the query encoding
  while (levels < 3 && /%[0-9a-f]{2}/i.test(d)) { try { d = decodeURIComponent(d); levels++; } catch { return; } }
  let host; try { host = new URL(d).host; } catch { return; }
  if (host !== req.headers.host) return;
  let out; try { out = new URL(embedUrl).origin; } catch { return; }
  for (let i = 0; i < levels; i++) out = encodeURIComponent(out);
  target.searchParams.set('referer', out);
}

// DuckDuckGo drops connections from many hosting companies' addresses (Render's among them) without a
// word, so a page there only ever ends in a timeout. From the server's own address it gets less time,
// and the error page says what's going on and offers the same search on Bing.
const DDG = /(^|\.)duckduckgo\.com$/i, DDG_WAIT = 10000;
const searchWait = (s, target) => (s.proxy.mode === 'direct' && DDG.test(target.hostname) ? DDG_WAIT : undefined);
function searchDown(s, target, e) {
  if (!searchWait(s, target) || !e || e.code !== 'ETIMEDOUT') return null;
  const q = target.searchParams.get('q');
  return { title: 'DuckDuckGo isn\'t answering', detail: 'It ignores connections from many hosting companies, and probably from this server too. Search with Bing instead (Settings → Search), or connect through your own proxy (Settings → Connection) to use DuckDuckGo.',
    url: 'https://www.bing.com/' + (q ? 'search?q=' + encodeURIComponent(q) : ''), text: q ? 'Search Bing for this' : 'Open Bing' };
}

// Frames: the site's own X-Frame-Options / frame-ancestors rules, applied to the real addresses.
// (They're stripped because every page lives on this server's origin, but a page that refuses to be
// framed by other sites must still refuse here, or a site could frame your logged-in accounts.)
function frameRefused(h, embedder, target) {
  if (!embedder) return false;
  // (A site can send several policies, joined with commas. Each one has to allow it.)
  const rules = [].concat(h['content-security-policy'] || []).join(',').split(',')
    .map((policy) => /(?:^|;)\s*frame-ancestors(?:\s+([^;]*))?(?:;|$)/i.exec(policy)).filter(Boolean);
  if (rules.length) {
    let e; try { e = new URL(embedder); } catch { return false; }
    return rules.some((fa) => !(fa[1] || '').trim().toLowerCase().split(/\s+/).some((src) => {
      if (src === '*') return true;
      if (src === "'self'") return e.origin === target.origin;
      if (/^[a-z][a-z0-9+.-]*:$/.test(src)) return e.protocol === src;
      const m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*\.)?([^/:]+)(?::(\d+|\*))?/.exec(src); if (!m) return false;
      if (m[1] && m[1] + ':' !== e.protocol && !(m[1] === 'http' && e.protocol === 'https:')) return false;
      const host = e.hostname;
      return m[2] ? host.endsWith('.' + m[3]) : m[3] === '*' || host === m[3];
    }));
  }
  // (Sent twice, by the site and by the server in front of it: "SAMEORIGIN, SAMEORIGIN". Values that disagree refuse everyone.)
  const xfo = new Set(String(h['x-frame-options'] || '').toLowerCase().split(',').map((v) => v.trim()).filter(Boolean));
  if (xfo.has('deny') || (xfo.size > 1 && (xfo.has('sameorigin') || xfo.has('allowall')))) return true;
  if (xfo.has('sameorigin')) { try { return new URL(embedder).origin !== target.origin; } catch { return false; } }
  return false;
}

// hCaptcha (Discord, others) is told the embedding page's host name, which here is this server,
// and it refuses site keys that weren't issued for that host. Report the real site instead.
function fixHcaptchaHost(req, target, body, embedUrl) {
  if (!embedUrl || !/(^|\.)hcaptcha\.com$/i.test(target.hostname)) return body;
  const ours = String(req.headers.host || '').replace(/:\d+$/, '');
  let real; try { real = new URL(embedUrl).hostname; } catch { return body; }
  if (!ours || ours === real) return body;
  if (target.searchParams.get('host') === ours) target.searchParams.set('host', real);
  if (body && /x-www-form-urlencoded/i.test(String(req.headers['content-type'] || ''))) {
    const esc = encodeURIComponent(ours).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const t = body.toString('latin1').replace(new RegExp(`(^|&)host=${esc}(?=&|$)`), `$1host=${encodeURIComponent(real)}`);
    return Buffer.from(t, 'latin1');
  }
  return body;
}

module.exports = { searchWait, searchDown, fixCaptchaHost, fixEmbedReferer, frameRefused, fixHcaptchaHost };
