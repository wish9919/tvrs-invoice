'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

// pdf.js pulls in electron for BrowserWindow; formHtml itself is pure.
const orig = Module._load;
Module._load = function (r, ...a) {
  if (r === 'electron') return { BrowserWindow: function () {} };
  return orig.call(this, r, ...a);
};
const { formHtml } = require('../src/main/pdf');
Module._load = orig;

const { buildFields } = require('../src/shared/fields');
const { DEFAULT_LAYOUT } = require('../src/shared/layout');

const sample = () => buildFields({
  name: 'JANE SMITH', passport: 'P123', country: 'UK', invDate: '2026-08-20',
  vatRate: 18, items: [{ code: 'GEM-01', desc: 'Sapphire', qty: '1', val: '250000' }],
}, DEFAULT_LAYOUT).fields;

test('page is sized to the stationery, not a paper standard', () => {
  const h = formHtml(sample(), DEFAULT_LAYOUT);
  assert.ok(h.includes(`size: ${DEFAULT_LAYOUT.sheet.w}mm ${DEFAULT_LAYOUT.sheet.h}mm`));
  assert.ok(h.includes('margin: 0'));
});

test('every field is positioned in millimetres', () => {
  const fields = sample();
  const h = formHtml(fields, DEFAULT_LAYOUT);
  assert.equal((h.match(/class="f"/g) || []).length, fields.length);
  assert.ok(/left:[\d.]+mm;top:[\d.]+mm/.test(h));
});

test('right-aligned fields are offset left by their own width', () => {
  const f = [{ path: 'totals.total', x: 216, y: 111, w: 26, cpi: 12, align: 'r', text: '123,456.78' }];
  const h = formHtml(f, DEFAULT_LAYOUT);
  const expected = 216 - 10 * (25.4 / 12);   // 10 chars at 12 cpi
  assert.ok(h.includes(`left:${expected.toFixed(3)}mm`), `expected left:${expected.toFixed(3)}mm`);
});

test('calibration offsets shift the rendered page', () => {
  const f = [{ path: 'name', x: 50, y: 20, w: 47, cpi: 12, align: 'l', text: 'X' }];
  assert.ok(formHtml(f, DEFAULT_LAYOUT, { offsetX: 5 }).includes('left:55.000mm'));
});

test('guides can be turned off', () => {
  const withG = formHtml(sample(), DEFAULT_LAYOUT, { guides: true });
  const without = formHtml(sample(), DEFAULT_LAYOUT, { guides: false });
  assert.ok((withG.match(/class="g"/g) || []).length > 10);
  assert.equal((without.match(/class="g"/g) || []).length, 0);
});

test('field text is HTML-escaped', () => {
  const f = [{ path: 'name', x: 10, y: 10, w: 47, cpi: 12, align: 'l', text: '<script>&"' }];
  const h = formHtml(f, DEFAULT_LAYOUT);
  assert.ok(h.includes('&lt;script&gt;&amp;&quot;'));
  assert.ok(!h.includes('<script>&"'));
});

test('the PDF renders the same field set the printer receives', () => {
  const fields = sample();
  const h = formHtml(fields, DEFAULT_LAYOUT);
  for (const f of fields) assert.ok(h.includes(f.text.replace(/&/g, '&amp;')), `missing ${f.text}`);
});
