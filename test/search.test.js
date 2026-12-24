'use strict';
// DuckDuckGo ignoring the server's address: how long it gets, and what the error page offers.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const path = require('path');
const { searchWait, searchDown } = require('../lib/sitefixes');

const direct = { proxy: { mode: 'direct' } }, proxied = { proxy: { mode: 'proxy' } };
const late = Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' });

test('a DuckDuckGo timeout from the server\'s own address offers the same search on Bing', () => {
  const at = (u) => searchDown(direct, new URL(u), late);
  assert.equal(at('https://duckduckgo.com/?q=a%26b+c').url, 'https://www.bing.com/search?q=a%26b%20c');
  assert.equal(at('https://html.duckduckgo.com/html/').url, 'https://www.bing.com/');
  assert.equal(at('https://notduckduckgo.com/?q=a'), null);
  assert.equal(searchDown(proxied, new URL('https://duckduckgo.com/?q=a'), late), null);
  assert.equal(searchDown(direct, new URL('https://duckduckgo.com/?q=a'), Object.assign(new Error('x'), { code: 'ENOTFOUND' })), null);
});
test('only DuckDuckGo gets less time, and only without a proxy', () => {
  assert.equal(searchWait(direct, new URL('https://links.duckduckgo.com/d.js')), 10000);
  assert.equal(searchWait(proxied, new URL('https://duckduckgo.com/')), undefined);
  assert.equal(searchWait(direct, new URL('https://example.com/')), undefined);
});
test('the settings offer exactly the search engines the server accepts', () => {
  const ui = require('fs').readFileSync(path.join(__dirname, '../public/assets/chrome-ui.js'), 'utf8');
  const listed = [.../var ENGINES = \{([\s\S]*?)\n  \};/.exec(ui)[1].matchAll(/^\s+(\w+): \['[^']+', '(https:[^']+\/)', '(https:[^']+=)'\],$/gm)];
  assert.deepEqual(listed.map((m) => m[1]).sort(), [...require('../lib/people').ENGINES].sort());
  for (const m of listed) assert.ok(m[3].startsWith(m[2]), m[1]);
});
test('searches start on Bing on Render, on DuckDuckGo elsewhere', () => {
  const engine = (RENDER) => spawnSync(process.execPath, ['-p', 'require("./lib/people").userState("x").prefs.searchEngine + " " + require("./lib/people").userState("x").prefs.bookmarks[0].url'], { cwd: path.join(__dirname, '..'), encoding: 'utf8',
    env: { ...process.env, RENDER, PASSWORD_HASH: 'x', TOTP_SECRET: 'JBSWY3DPEHPK3PXP', APP_ORIGIN: 'https://app.test' } }).stdout.trim();
  assert.equal(engine('true'), 'bing https://www.bing.com/'); assert.equal(engine(''), 'ddg https://duckduckgo.com/');
});
