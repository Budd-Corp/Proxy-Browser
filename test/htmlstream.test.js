'use strict';
// The page scanner on its own: what it changes, what it must leave alone, and that it makes no
// difference where the pieces of a page are cut. The standard's own parser (parse5) is the judge of
// where tags begin and end.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parse } = require('parse5');
const { createStream, rewriteHtmlText } = require('../htmlstream');
const { pageRewriter } = require('../lib/urls');

const T = 't'.repeat(49), P = `/p/${T}/https/site.test`, PAGE = 'https://site.test/dir/page';
const urlByTag = { a: ['href'], img: ['src'], link: ['href'], script: ['src'], iframe: ['src'], form: ['action'], use: ['href', 'xlink:href'], input: ['src'] };
const page = { base: PAGE, pageUrl: PAGE, urlByTag, rewriter: (b) => pageRewriter(T, b), srcdoc: (h) => `[${h}]`, inject: () => '<!--ours-->' };
const part = { ...page, inject: null };
const inPieces = (html, h, size) => { const st = createStream(h); for (let i = 0; i < html.length; i += size) st.write(html.slice(i, i + size)); st.end(); return st.again ? 'again' : st.take(); };

// [as it came, as it should be]
const CASES = [
  ['<a href=/x>', `<a href="${P}/x">`],
  ['<A CLASS=b HREF = \'/x?a=1&amp;b=2&c=3\' id=q>', `<A CLASS=b href="${P}/x?a=1&amp;b=2&amp;c=3" id=q>`],
  ['<a href="&#x2F;x">', `<a href="${P}/x">`],
  ['<a title="a>b" href="/x"class=z>', `<a title="a>b" href="${P}/x"class=z>`],
  ['<img src=/1.png src=/2.png>', `<img src="${P}/1.png" src=/2.png>`], // (only the first counts)
  ['<img src=/a/>', `<img src="${P}/a/">`],
  ['<a href="mailto:a@b" *ngIf="x" [Case]="y">', '<a href="mailto:a@b" *ngIf="x" [Case]="y">'],
  ['<a href="/x" target=_blank>', `<a href="${P}/x" target="_self">`],
  ['<script integrity=x src=/s.js></script>', `<script  src="${P}/s.js"></script>`],
  ['<form>', `<form action="${P}/dir/page">`],
  ['<p style="color:red">&nbsp;&copy; a < b <3', '<p style="color:red">&nbsp;&copy; a < b <3'],
  ['<p style=\'background:url("/b.png")\'>', `<p style="background:url(&quot;${P}/b.png&quot;)">`],
  ['<style>a{b:url(/s.png)}</STYLE >', `<style>a{b:url(${P}/s.png)}</STYLE >`],
  ['<iframe srcdoc="<a href=&quot;/x&quot;>"></iframe>', '<iframe srcdoc="[<a href=&quot;/x&quot;>]"></iframe>'],
  ['<base target=_blank><meta charset=x><meta name=referrer content=y>', ''],
  ['<svg><title><img src=/i.png></title><use xlink:href="/u#1"/></svg>', `<svg><title><img src="${P}/i.png"></title><use xlink:href="${P}/u#1"/></svg>`],
];
// Text that only looks like tags.
const ALONE = ['<script>var a="<a href=/x>";</script>', '<script><!-- <script>"<a href=/x>"</script> <a href=/x> --></script>', '<title><a href=/x></title>', '<textarea><img src=/x></textarea>',
  '<!-- <a href=/x> -->', '<!x <a href=/x', '<?php <a href=/x', '<svg><![CDATA[<a href=/x>]]></svg>', '<a href="/never closed', '<', '</', '<!-', '<!-->', '<!--a--!>', '<div'];

test('changes what it should and nothing else', () => {
  for (const [from, to] of CASES) assert.equal(rewriteHtmlText(from, part), to, from);
  for (const html of ALONE) assert.equal(rewriteHtmlText(html, part), html);
  // (In a frame, the page script settles what a new tab is; a page part has none.)
  for (const t of ['_blank', '_top']) assert.ok(rewriteHtmlText(`<a href="/x" target=${t}>`, { ...page, frame: true }).includes(`target=${t}`));
  assert.ok(rewriteHtmlText('<a href="/x" target=_blank>', { ...part, frame: true }).includes('_self'));
});
test('comes out the same wherever the page is cut', () => {
  const html = `<!DOCTYPE html><html><head><title>x</title></head><body>${CASES.map((c) => c[0]).filter((c) => !/^<base/.test(c)).join('\n')}${ALONE.filter((a) => /-->$|<\/\w+>$/.test(a)).join('\n')}</body></html>`;
  const whole = rewriteHtmlText(html, page);
  for (const size of [1, 2, 3, 5, 7, 16, 61, 500]) assert.equal(inPieces(html, page, size), whole, `pieces of ${size}`);
});
test('the browser finds every address changed, and the same page otherwise', () => {
  const html = `<!DOCTYPE html><html><head></head><body>${CASES.map((c) => c[0]).filter((c) => !/^<base/.test(c)).join('</p></form>')}</body></html>`;
  const shape = (h) => { const names = [], left = []; (function walk(n) { for (const c of n.childNodes || []) { if (c.tagName) names.push(c.tagName); for (const a of c.attrs || []) if (/^(href|src)$/.test(a.name) && a.value.startsWith('/') && !a.value.startsWith(P)) left.push(a.value); walk(c); } })(parse(h)); return { names, left }; };
  const out = shape(rewriteHtmlText(html, page));
  assert.deepEqual(out.names, shape(html).names); assert.deepEqual(out.left, []);
});
test('our part goes at the top of the head, or where one would be', () => {
  for (const [from, to] of [['<!DOCTYPE html><html><head><title>a', '<!DOCTYPE html><html><head><!--ours--><title>a'], ['<html lang=en><body>', '<html lang=en><head><!--ours--></head><body>'],
    ['<!doctype html><p>a', '<!doctype html><!--ours--><p>a'], ['<p>a', '<!--ours--><p>a'], ['', '<!--ours-->'], ['<html><body><head>', '<html><head><!--ours--></head><body><head>']]) assert.equal(rewriteHtmlText(from, page), to);
});
test('a very long unfinished tag or script doesn\'t hold it up', () => {
  const html = `<html><head></head><body><script>${'</ <a '.repeat(300000)}</script><img src="data:,${'x'.repeat(2e6)}"><a href=/x>`, t = Date.now();
  assert.ok(inPieces(html, page, 4096).endsWith(`<a href="${P}/x">`)); assert.ok(Date.now() - t < 5000);
});
