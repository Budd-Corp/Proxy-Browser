'use strict';
// The small rewriters: addresses in CSS and refreshes, site scripts shown their real address, who may frame a page.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pageRewriter, mapRefresh } = require('../lib/urls');
const { charsetOf } = require('../lib/rewrite');
const { frameRefused } = require('../lib/sitefixes');
const { rewriteJs } = require('../jsrewrite');
const { rewriteHtmlText } = require('../htmlstream');

const T = 't'.repeat(49), P = `/p/${T}/https/site.test`, R = pageRewriter(T, 'https://site.test/dir/page');
const quick = (what, f) => { const t = Date.now(); f(); assert.ok(Date.now() - t < 2000, `${what} took ${Date.now() - t} ms`); };

test('addresses in CSS', () => {
  for (const [from, to] of [['a{b:url( /a.png )}', `a{b:url(${P}/a.png)}`], ['url("/Foo_(bar).jpg")', `url("${P}/Foo_(bar).jpg")`], ['url("/a\'b.png")', `url("${P}/a'b.png")`],
    ['@import"/x.css";', `@import "${P}/x.css";`], ['@import url(/x.css);', `@import url(${P}/x.css);`],
    ['@namespace svg url(http://www.w3.org/2000/svg);a{b:url(/c)}', `@namespace svg url(http://www.w3.org/2000/svg);a{b:url(${P}/c)}`],
    ...['url(#a)', 'url("")', 'url("data:image/svg+xml,<svg fill=\'url(#a)\'>")', 'url(/never closed'].map((same) => [same, same])]) assert.equal(R.css(from), to, from);
});
test('the address in a refresh', () => {
  for (const [from, to] of [['5', '5'], ['0;/a', `0;${P}/a`], ['0; url=/a', `0; url=${P}/a`], ['0; /login?url=/x', `0; ${P}/login?url=/x`], ['3;URL=\'/a\';x', `3;URL='${P}/a';x`]]) assert.equal(mapRefresh(from, R.url), to, from);
});
test('made to be slow, and isn\'t', () => {
  quick('url( and spaces', () => R.css('url(' + ' '.repeat(2e5) + '"')); quick('many url(', () => R.css('url('.repeat(2e5))); quick('commas', () => R.srcset('a' + ','.repeat(2e5) + 'b'));
  quick('scripts in a comment in a script', () => rewriteHtmlText('<script><!--' + '<script></script>'.repeat(1e5), { base: 'https://site.test/', pageUrl: 'https://site.test/', urlByTag: {}, rewriter: () => R }));
});
test('a page\'s character set', () => {
  for (const [html, cs] of [['<meta charset=gbk>', 'gbk'], ['<meta charset="utf-16">', 'utf-8'], ['<!-- <meta charset=gbk> --><meta charset=latin1>', 'latin1'], ['', 'utf-8']]) assert.equal(charsetOf('text/html', Buffer.from(html)), cs, html);
});
test('scripts shown the real address still run', () => {
  const run = (code) => new Function('window', '__pb$L', '__pb$S', 'return ' + rewriteJs(`(function(){${code}})()`))({ location: 'real' }, () => 'shown', () => 'went');
  assert.equal(run('return(window||0).location'), 'shown'); assert.equal(run('if(0);else(window||0).location=1;return typeof(window).location'), 'string');
  assert.equal(run('function f(l=window.location){return l}return f()'), 'shown');
  assert.equal(run('var a={};({x:a.location}={x:5});return a.location===5||window.location'), 'shown');
  for (const same of ['export {location} from "./x"', 'export * as location from "./x"']) assert.equal(rewriteJs(same, { module: true }), same);
  assert.match(rewriteJs('export const location=1', { module: true }), /export\{__pb\$location as location\}/);
});
test('sites that refuse to be framed', () => {
  const refused = (name, v) => frameRefused({ [name]: v }, 'https://e.test/', new URL('https://site.test/'));
  for (const v of ['DENY', 'SAMEORIGIN, SAMEORIGIN', 'sameorigin, allowall']) assert.equal(refused('x-frame-options', v), true, v);
  for (const v of ['frame-ancestors \'self\'', 'frame-ancestors *, frame-ancestors \'none\'', 'frame-ancestors;']) assert.equal(refused('content-security-policy', v), true, v);
  for (const v of ['default-src \'self\'', 'frame-ancestors https://*', 'frame-ancestors \'self\' e.test']) assert.equal(refused('content-security-policy', v), false, v);
});
