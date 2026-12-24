'use strict';
/*
 * Proxy Browser: browse any site through this server, either directly (the server's IP)
 * or through an HTTP/HTTPS/SOCKS proxy you enter.
 *
 * Two origins
 *  - The APP (sign-in, settings, start page) is a static page on its own origin (APP_ORIGIN).
 *  - Sites load as normal pages on THIS server's origin, at their real paths, so their scripts,
 *    frames, storage and anti-bot checks behave as they would on the real site.
 *  Settings live behind /__pb/api, which only answers the app's origin and needs a sign-in
 *  token that exists only on the app's origin, so a site you visit can't read or change them.
 *
 * Security
 *  - Sign-in: scrypt-hashed password + 6-digit TOTP code, per-IP lockouts that double.
 *  - Sessions: random 256-bit bearer token, 30-min idle and 12-hour absolute expiry.
 *  - Browsing: a separate HttpOnly cookie, handed over through a one-time launch code.
 *  - Direct mode refuses private/internal addresses (no SSRF into the host's network).
 *  - Request headers that could reveal your IP are never passed on.
 *  - With no PASSWORD_HASH set, the server only answers this computer (localhost).
 */
// The C library's allocator keeps big blocks for reuse once it has seen one freed, separately for every thread. Password
// checks need 16-32 MB each, on whichever of the threads below is free, so every sign-in (a wrong one too) left up to 16 MB
// behind until a 512 MB server ran out. With a fixed limit, big blocks go straight back to the system. It's only read when
// a program starts, so the server starts itself once more with it (the same process, about 20 ms).
if (require.main === module && process.platform === 'linux' && process.execve && !process.env.MALLOC_MMAP_THRESHOLD_) {
  process.execve(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)], { ...process.env, MALLOC_MMAP_THRESHOLD_: '131072' });
}
// Compiled code is kept on disk (filled during `npm ci` by package.json's postinstall), so a cold
// start, e.g. after the free plan's sleep, loads faster. Needs Node 22.1+; skipped otherwise.
try { require('module').enableCompileCache?.(require('path').join(__dirname, '.node-cache')); } catch {}
// DNS lookups, decompression and password checks share Node's thread pool, which has only 4 threads: a
// page with a few slow or dead hosts would hold up everything else. (Read when the pool is first used.)
process.env.UV_THREADPOOL_SIZE ||= '16';
// impit's own threads: one is plenty here, and passing work between several costs more CPU than it saves.
process.env.TOKIO_WORKER_THREADS ||= '1';
const path = require('path');
const express = require('express');
const { PORT, APP_PORT, TOTP_SECRET, ON_RENDER, LOCAL_ONLY, APP_ORIGIN } = require('./lib/config');
const { mountPageScripts } = require('./lib/pagescripts');
const { errorPage } = require('./lib/pages');
const { api, ui } = require('./lib/api');
const { mountLaunch } = require('./lib/launch');
const { mountTabIcons } = require('./lib/tabicons');
const { mountProxied, mountBrowse } = require('./lib/browse');
const { onUpgrade } = require('./lib/websockets');
const { startAdblock } = require('./lib/adblock');
const { warmImpit } = require('./lib/outbound');
const { warmRewrite } = require('./lib/rewrite');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY ? +process.env.TRUST_PROXY || process.env.TRUST_PROXY : (ON_RENDER ? 1 : false));

// The order matters: a request goes to the first of these that takes it. (Addresses under /p/ are nearly all
// of them, and nothing else takes those.)
mountProxied(app);
app.use('/__pb/api', api);
app.use('/__pb/ui', ui);
mountLaunch(app);
mountPageScripts(app);
mountTabIcons(app);
mountBrowse(app);

app.use((req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
  if (req.method === 'GET' && req.path === '/') return errorPage(res, 200, 'Proxy Browser', 'Sites open here after you sign in to the app.', true);
  res.status(404).type('text').send('Not found');
});

const server = app.listen(PORT, LOCAL_ONLY && !ON_RENDER ? '127.0.0.1' : '0.0.0.0', () =>
  console.log(`Proxy Browser sites on port ${PORT}, auth: ${LOCAL_ONLY ? 'local only' : TOTP_SECRET ? 'password + 2FA' : 'password'}, app: ${APP_ORIGIN}`));

// Render's edge keeps connections to us open longer than Node's 5 seconds; reusing one Node had just
// closed gives an occasional 502 (values from Render's troubleshooting guide).
server.keepAliveTimeout = 120000; server.headersTimeout = 125000;
server.on('upgrade', onUpgrade);

startAdblock();

// What only has to be done once is done now, while you're signing in, instead of during the first site
// you open (about half a second on the free plan's share of a CPU). Not at once: the request that
// woke the server goes first.
server.once('listening', () => { setTimeout(() => { try { warmImpit(); } catch {} setTimeout(warmRewrite, 200).unref(); }, 1000).unref(); });

// ---------------- local app server ----------------
// On Render the app is a separate static site. Locally it's served here, on a second port,
// so it still has an origin of its own.
if (!ON_RENDER && !process.env.APP_ORIGIN) {
  const site = express();
  site.disable('x-powered-by');
  site.use((req, res, next) => {
    res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' });
    next();
  });
  site.get('/config.js', (req, res) => res.type('js').send(`window.PB_API=${JSON.stringify(`http://127.0.0.1:${PORT}`)};`));
  site.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'ignore' }));
  site.listen(APP_PORT, '127.0.0.1', () => console.log(`Proxy Browser app on ${APP_ORIGIN}`));
}
