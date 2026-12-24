# Proxy Browser

A browser inside a web page. Every site loads on the server, so websites see either
**the server's IP** or **a proxy you enter** (HTTP, HTTPS, SOCKS4, SOCKS5, with or without
a login). They never see your own IP. The connection pill at the top shows the exit IP and location.

## How it's put together

- **The app** (sign-in, connection settings, start page) is a static page on its own address.
- **Sites** load as normal pages on the server's address, at their real paths, so their scripts,
  storage and anti-bot checks behave as they do on the real site. A small round toolbar on each page
  goes home, back and forward, takes a new address, stars the page as a favorite, opens settings, and can
  be dragged anywhere (or locked).
- **One toolbar, one settings panel:** `public/assets/chrome-ui.js` draws both, and the same script runs on
  the app's start page, on proxied pages and on the server's error pages. Each place gives it a small adapter
  (how to reach the settings API, how to open an address). The start page lists your favorites (kept on the
  server per person; Customize turns on an edit mode right on the page).
- **Tab icons** are the site's own, with a small outlined globe in the corner on high-resolution screens (at 1x a tab icon is
  too small for one). The server draws them (`lib/tabicons.js`), because Safari only reads the icon a page starts with. Icons a
  site changes later, like an unread count, are drawn in the page, and Safari may not show those.
- **Search engines:** DuckDuckGo, Google, Bing, Brave, Ecosia, Kagi (needs an account), Startpage, Qwant, Yahoo, Yandex and
  Mojeek, in Settings → Search. The one you pick also takes its place among the favorites on the start page.

Keeping these on two different addresses means a site you visit can never reach your sign-in or settings.

**The code:** `server.js` starts the server and connects the parts in `lib/`; the first line of each file there
says what it does. A page goes through `browse.js` (routes) → `proxy.js` (one request) → `outbound.js`
(connections) and `rewrite.js`. After a change, `npm test` checks sign-in, page rewriting, requests, WebSockets
and caching against a stand-in site on your own computer (a few seconds, no internet needed).

## Run it on your computer

```bash
npm install
npm start      # app: http://127.0.0.1:8081, sites load on :8080. Only this computer can open it.
```

If no password is set, the server only answers requests from this computer. To set anything, copy `.env.example` to
`.env` (which git ignores).

## Put it on the internet (Render)

1. On your computer, run `npm install` and then `npm run setup`. Choose a password with at least 12
   characters, then scan the QR code with an authenticator app. To have a password generated for you,
   run `npm run setup -- --random` instead.
2. `render.example.yaml` defines both services. Put your own two names in it, then create a **Blueprint** in Render
   from your copy of this repo, with `render.example.yaml` as the Blueprint Path. (The names become the addresses. If
   your copy is public, leave the file alone and create the two services by hand with the same settings.)
3. On the server, set `USERNAME_HASH`, `PASSWORD_HASH` and `TOTP_SECRET` (all printed by setup), and set
   `APP_ORIGIN` to the app's address. On the app, set `PB_API` to the server's address.
   Without these the server refuses to start.

### Change the address

Render fixes a service's address when the service is created: renaming it later doesn't change it. To get
new addresses, change the two `name:` lines in `render.example.yaml` and create a new Blueprint (or create the services by hand). Copy the environment variables from
the old server (`JAR_SECRET` and any `..._PROFILE_1` ones too), and set `APP_ORIGIN` and `PB_API` to the new
addresses. If you use the opening-hours timer (`.github/workflows/render-schedule.yml`), put the
new services' IDs in the repository secret `RENDER_SERVICES`, then suspend or delete the old
services. Your browser keeps favorites, settings and site logins per address, so they start over, but site logins can be moved:

1. Both servers must run this version and have the same `JAR_SECRET`. On the new server set `MOVE_FROM` to the old
   server's address (where sites load, not the app's); on the old one set `MOVE_TO` to the new server's. Both must be running.
2. In the browser you used the old address with, sign in to the new app, open any site, then open
   `/__pb/move` on the new server's address and follow it. For sites you used at the old address, the logins from
   there replace the new ones. Do this within 30 days of last using the old address.
3. Remove `MOVE_FROM` and `MOVE_TO`, and suspend the old server again. While they're set, a site you open could ask
   the old address for the same data (it would still need your click on "Send").

Cookies and sites' localStorage move. What sites keep in IndexedDB doesn't, so a few may still ask you to sign in.
A site or captcha can also still treat the move as a new visit.

## Change your password or 2FA

1. On your computer, run `npm run setup` (or `npm run setup -- --random`). It prints a new
   `USERNAME_HASH`, `PASSWORD_HASH` and `TOTP_SECRET` and shows a QR code. To set only your username,
   run `npm run setup -- --username-only`. Until `USERNAME_HASH` is set, your username is `owner`.
2. In your authenticator app, delete the old "Proxy Browser" entry and scan the new QR code.
3. In Render, open the server's **Environment** page, replace `PASSWORD_HASH` and `TOTP_SECRET` with the
   new values and save. Render restarts the service, which signs everyone out; sign in with the new
   password and code.

Site logins (cookies) are kept across restarts in a sealed copy your browser holds. It's sealed with
`JAR_SECRET` when that's set (the Blueprint generates one), otherwise with your password and 2FA secret,
in which case changing them signs you out of the sites you use here once.

## Profiles (more people)

Profiles let other people use the proxy with their own sign-in, site cookies and settings. Nobody can
see another person's sites, cookies or settings. Profiles are set only in Render's environment; there's
nothing in the app to add or change them.

1. On your computer, run `npm run setup -- --profile 1` (then `2`, `3`... for more people). It asks for
   their username and password and prints `USERNAME_HASH_PROFILE_1`, `PASSWORD_HASH_PROFILE_1` and
   `JAR_SECRET_PROFILE_1`.
2. Add those to the server's **Environment** page in Render and save. Render restarts the service.

- **2FA:** a profile without `TOTP_SECRET_PROFILE_1` signs in with its password alone, and the app shows
  nothing about 2FA. To add it later, run `npm run setup -- --profile 1 --2fa-only`, have them scan the QR
  code, and add the printed `TOTP_SECRET_PROFILE_1`. Use `--2fa` instead of `--2fa-only` to create a
  profile with 2FA from the start. (The name starts with `TOTP_`, like yours: environment variable names
  can't start with a digit, so `2FA_...` won't work.)
- **Change a password:** run step 1 again for that profile and replace its values. To remove a profile,
  delete its variables.
- **Usernames** are stored only as scrypt hashes too, so the environment doesn't show who uses it.
  They're not case-sensitive.
- **The server logs each profile at startup** ("password + 2FA" or "password only"), and skips one whose
  username is missing or whose 2FA secret is broken, so a typo can't let anyone in.
- **One browser, several people:** every site shares the server's address, so sites' own browser
  storage (not cookies, which stay on the server) would be shared in one browser. When a different person
  opens a site in a browser, that storage is cleared first, so they start clean. Switching back means
  those sites may ask you to sign in again.

## Security

- **Sign-in:** you need your username and password (both stored only as scrypt hashes) and a 6-digit code from an authenticator app.
  A code can't be used twice. After 5 failed tries from one IP, that IP is locked out for 15 minutes,
  and the lockout doubles each time, up to 24 hours. An IP's count is forgotten a day after its last failed try.
  IPv6 addresses count per /64, the block one connection gets. After 50 failed tries from anywhere within 10 minutes, everyone has to wait.
- **Session:** signing in gives the app a random 256-bit token. Only the app's own address holds it,
  and settings changes only work with it. Sessions end after 30 minutes of inactivity or 12 hours.
  You can change these limits with `SESSION_IDLE_MINUTES` and `SESSION_MAX_HOURS`. Signing out, or changing
  the connection, also closes open WebSockets.
- **Isolation:** the settings API accepts only requests from the app's address, so pages you browse
  can't read or change your settings. Browsing uses a separate cookie that can't be read by scripts,
  set through a one-time launch code. Proxied addresses contain a token too, but they only work together
  with that cookie, so an address that leaks (sites report the addresses they load) opens nothing.
  Each browser keeps the same address token when you sign in again, so its cached files are reused. Clearing
  site cookies, or another person signing in there, gives it a new one.
- **Settings on a page:** the toolbar's gear opens the connection settings over the page you're on. Those calls
  go to `/__pb/ui` on the server's own address and need the browse cookie plus a random per-session key that
  is handed to the toolbar script when the page loads and then removed from the page. Requests from another
  origin are refused, and the panel only reacts to real clicks. Because sites share the proxy's address, a
  site written specifically to attack this proxy could still reach these settings (it could read the key
  before the toolbar removes it); ordinary sites can't. The password, 2FA and the app's token are never
  available there.
- **No leaks:** a page can only load from the server, so any address the rewriter misses is blocked
  rather than fetched from your device. Headers that could reveal your IP are never forwarded.
  Another site is told which site you came from, not which page, as in Chrome.
- **No SSRF:** in "Server's IP" mode, private and internal addresses are refused. SOCKS lookups
  happen on the proxy (socks5h/socks4a), so names aren't resolved on the server.
- **Proxy password:** it's kept in server memory only and is never sent back to the app.
- **Service workers are blocked,** so one site can't take over requests for the others.
- **WebRTC Masking (on by default, in Connection settings):** WebRTC contacts servers from your own
  connection, not through the proxy, so a page could learn your real IP from it. With masking on, pages get
  no network addresses from WebRTC, and voice/video calls, screen sharing and other peer-to-peer features
  (Discord calls, Meet) won't connect. Turn it off to use those, knowing pages can then see your real IP.
  Reload open pages after changing it. It covers ordinary pages; one written to get around it could still find
  a way (for example through a frame it has just made), so also turn WebRTC off in your browser if that matters.
- **Browser Impersonation (on by default, in Connection settings):** the server connects to sites the way
  current Chrome does, using [impit](https://github.com/apify/impit): the same TLS handshake (JA4), HTTP/2
  settings and header order, and only the client hints each site asked for. Chrome-based browsers pass their
  own identity through; other browsers (Safari, Firefox) are shown to sites as Chrome on the same kind of
  device, in their headers and to page scripts. Without it, Meta sites answer with "Something went wrong" and
  rate limits. Turn it off if a site misbehaves, or list sites to reach without it under the switch: X
  (x.com, twitter.com) starts on that list, because it rate-limits Chrome-like connections from shared cloud
  IPs such as Render's, where scrapers wear the same disguise. WebSockets still use Node's own connection.
- **Block ads and trackers (on by default, in Privacy settings):** what a page loads from a known ad or
  tracking host is refused on the server, so it costs you no data and the server no work. It uses
  [NextDNS's ad and tracker list](https://github.com/nextdns/blocklists) and the
  [AdGuard DNS filter](https://github.com/AdguardTeam/AdGuardSDNSFilter), about 300,000 hosts together. They're
  downloaded when the app is built and again once they're a week old (only at build time with
  `ALLOW_DIRECT=false`). Pages you open yourself are never blocked. Like any DNS-style blocker it can't
  remove ads that come from the site's own address, such as YouTube's. If a site breaks, turn it off.
- **Real address for site scripts (off by default, in Privacy settings):** every site shares
  the proxy's address, and some check it (Instagram turns off its live messages anywhere but instagram.com).
  For the listed sites the server rewrites page scripts so they see the site's own address. It costs time
  and memory the first time each script loads, so it's off elsewhere unless "Show every site its real
  address" is switched on. Scripts over 2 MB are left as they are.
- **Stream pages (on by default, in Speed settings):** a page is sent on while the server is still
  downloading it, so its top shows sooner. Small pages, pages with module scripts in their head, and sites
  using "real address" or Classic page parsing are still downloaded whole first. If a site looks broken,
  turn this off to do that for every page.
- **Always look up sites from scratch (off by default, in Speed settings):** the server otherwise remembers
  each site's DNS lookup for a minute. With your own proxy the proxy does the lookups, so it has no effect.
- **Classic page parsing (off by default, in Compatibility settings):** only the addresses in a page are
  changed, straight in its text (`htmlstream.js`), and the rest of its markup is passed on as the site wrote it.
  If a site looks broken, switch this on to take the page apart and put it back together with a slower,
  general-purpose parser (htmlparser2) instead.
- **Passkeys can't work here:** a passkey is bound to the site's real domain, and the browser only offers it
  to pages on that domain. Pages here run on the proxy's domain, so sign in with a password, a code or a
  login link instead.
- **Frames:** a site that refuses to be framed (X-Frame-Options, frame-ancestors) still refuses here.
- **Site cookies** are kept on the server in memory and, sealed with AES-256-GCM, in your browser so
  they survive restarts. `PB_DEBUG` logs never include cookies or request bodies. The normal log names no sites you
  visit, except when DuckDuckGo or reCAPTCHA doesn't answer the server.

To force every request through a proxy, set `ALLOW_DIRECT=false`.

## Limits

- All sites share the server's address, cookie jar and storage, so treat sites you open here as trusting
  each other: a page from one site could read another site's localStorage (Discord keeps its login token
  there) or send requests to it with your cookies. Only open sites you trust while you're logged in to others.
- The server sees everything you do through it, decrypted, the same way any web proxy does. Your traffic is
  encrypted between your browser and the server (HTTPS on Render) and between the server and https sites;
  plain http sites, and an HTTP or SOCKS proxy's own login, travel unencrypted on their leg.
- Browser Impersonation matches Chrome's connection, but sites can still notice other things: a datacenter
  IP, deeper script checks in a non-Chrome browser, or a new device and location for your account. The
  Chrome version shown to sites for non-Chrome browsers is `CHROME_MAJOR` in `lib/outbound.js`; raise it as Chrome
  updates, and update `impit` for new Chrome handshakes.
- In direct mode the server checks a site's addresses before connecting with impersonation on, but impit
  looks them up again itself, so a site that switches its DNS to a private address in between could reach
  the server's own network. A host that passed the check isn't looked up again for a minute unless
  "Always look up sites from scratch" is on. Turn Browser Impersonation off for full protection there.
- If your exit IP changes between requests (some proxies rotate it, and a host may have several), sign-ins
  in several steps can fail. The connection test warns about it.
- Sites may still block or challenge datacenter IPs. Use a residential proxy for those.
- DuckDuckGo often doesn't answer hosting companies' addresses, Render's among them: pages there time out. On Render, searches go to
  Bing unless you change it in Settings → Search. DuckDuckGo itself needs your own proxy.
- Files the server has to read whole to rewrite (style sheets, video playlists, some pages, and scripts of
  "real address" sites) are refused over 8 MB, because several at once could use up the memory of a small
  server. Images, videos, downloads and other scripts are passed on at any size.
- Sessions live in memory, so a restart or redeploy signs you out. Render's free plan also sleeps when idle.
