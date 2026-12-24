'use strict';
// Rewritten files are cached in the browser by an address with a tag of the code that rewrote them. If a
// file with rewriting code is left out of that tag, browsers keep using what the old code made.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ROOT, startServer, open } = require('./helpers');

const js = (dir) => (fs.existsSync(path.join(ROOT, dir)) ? fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith('.js')).map((f) => path.join(dir, f)) : []);
// Every server file, except the ones that never touch what a site sends.
const CODE = [...js('.'), ...js('lib')].filter((f) => !['auth.js', 'setup.js'].includes(f));

test('a change to any server file changes the address tag', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-tag-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const f of [...js('.'), ...js('lib'), 'package.json', 'package-lock.json']) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.copyFileSync(path.join(ROOT, f), path.join(dir, f)); }
  fs.cpSync(path.join(ROOT, 'public'), path.join(dir, 'public'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  const tag = async () => {
    const server = await startServer({}, dir);
    try { return (await open(server, (await server.api('GET', '/state')).json.token, 'http://site.test/')).addressToken.slice(43); } finally { await server.stop(); }
  };
  const seen = new Set([await tag()]);
  assert.ok(seen.has(await tag()), 'the tag stays the same while nothing changes');
  for (const f of CODE) {
    fs.appendFileSync(path.join(dir, f), '\n// changed\n');
    const now = await tag();
    assert.ok(!seen.has(now), `${f} isn't part of the tag`); seen.add(now);
  }
});
