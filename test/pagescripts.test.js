'use strict';
// The page scripts are sent without their comment lines (lib/pagescripts.js): what's left has to be the same program.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseScript } = require('meriyah');
const { slim } = require('../lib/pagescripts');

for (const name of ['inject.js', 'chrome-ui.js']) {
  test(`${name} without its comments is the same program`, () => {
    const full = fs.readFileSync(path.join(__dirname, '..', 'public', 'assets', name), 'utf8'), sent = slim(full);
    assert.deepEqual(parseScript(sent, { next: true }), parseScript(full, { next: true }));
    assert.ok(sent.length < full.length);
  });
}
test('text in `...` keeps lines that look like comments', () => {
  assert.equal(slim('/* a */\nlet a = `x\n// y\n`;\n  // z\nlet b;'), 'let a = `x\n// y\n`;\nlet b;');
});
