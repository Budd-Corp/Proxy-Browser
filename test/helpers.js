'use strict';
// Shared by the checks: starts the real server, and a stand-in for the internet that it reaches as an
// HTTP proxy. Nothing here leaves this computer.
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// node:http rather than fetch, which won't send Origin, Cookie or Sec-Fetch-* headers.
function request(url, { method = 'GET', headers = {}, body, onData, signal } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent: false, signal }, (res) => {
      const chunks = [];
      res.on('data', (c) => { chunks.push(c); if (onData) onData(Buffer.concat(chunks).toString('utf8')); });
      res.on('end', () => { const buf = Buffer.concat(chunks); resolve({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8') }); });
      res.on('error', reject);
    });
    req.setTimeout(15000, () => req.destroy(new Error(`No answer from ${url}`)));
    req.on('error', reject);
    req.end(body);
  });
}

// Settings are passed explicitly (blank ones too), so a .env file on this computer changes nothing.
async function startServer(env = {}, root = ROOT) {
  const port = await freePort(), appPort = await freePort();
  const child = spawn(process.execPath, [path.join(root, 'server.js')], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: port, APP_PORT: appPort, PASSWORD_HASH: '', TOTP_SECRET: '', USERNAME_HASH: '', JAR_SECRET: '', APP_ORIGIN: '',
      RENDER: '', ALLOW_DIRECT: '', TRUST_PROXY: '', PB_DEBUG: '', ...env } });
  let log = '';
  const exited = new Promise((r) => child.on('exit', r));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error('The server did not start:\n' + log)); }, 20000);
    const onData = (d) => { log += d; if (/sites on port/.test(log) && /app on http/.test(log)) { clearTimeout(timer); resolve(); } };
    child.stdout.on('data', onData); child.stderr.on('data', onData);
    exited.then((code) => { clearTimeout(timer); reject(new Error(`The server stopped (${code}):\n${log}`)); });
  });
  const base = `http://127.0.0.1:${port}`, appOrigin = `http://127.0.0.1:${appPort}`;
  const api = async (method, route, { token, body, headers } = {}) => {
    const r = await request(`${base}/__pb/api${route}`, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { origin: appOrigin, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
    try { r.json = JSON.parse(r.text); } catch {}
    return r;
  };
  return { port, base, appOrigin, api, pid: child.pid, log: () => log, stop: () => { child.kill(); return exited; } };
}

const cookieHeader = (res) => (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');

// Opens a site the way the app does: asks for a launch code, then follows it. Returns what a tab has.
async function open(server, token, url, cookie = '') {
  const go = (await server.api('POST', '/launch', { token, body: { url } })).json.go;
  const res = await request(go, { headers: { cookie } });
  const to = res.headers.location || (/var d="([^"]+)"/.exec(res.text) || [])[1];
  return { res, to, cookie: cookieHeader(res), addressToken: (/^\/p\/([^/]+)\//.exec(to) || [])[1] };
}

// The stand-in internet. handler(req, res, url) answers every http:// address the server asks for, and
// upgrade(req, socket) every WebSocket (which arrives through CONNECT).
async function startInternet(handler, upgrade) {
  const seen = [];
  const answer = (req, res) => {
    const url = new URL(/^http:/.test(req.url) ? req.url : `http://${req.headers.host}${req.url}`);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { seen.push({ method: req.method, url: url.href, headers: req.headers, body: Buffer.concat(chunks) }); handler(req, res, url); });
  };
  const server = http.createServer(answer);
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  server.on('connect', (req, socket) => { // the tunnelled connection is answered here too
    socket.on('error', () => {});
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    server.emit('connection', socket);
  });
  server.on('upgrade', (req, socket, head) => { seen.push({ method: 'WS', url: req.url, headers: req.headers }); upgrade(req, socket, head); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, seen, last: (part) => seen.filter((x) => x.url.includes(part)).pop(),
    stop: () => { for (const s of sockets) s.destroy(); return new Promise((r) => server.close(r)); } };
}

module.exports = { ROOT, request, startServer, startInternet, open, cookieHeader };
