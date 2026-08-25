'use strict';
const test = require('node:test');
const assert = require('node:assert');
const L = require('../src/shared/layout');

test('the shipped layout is structurally valid', () => {
  const r = L.validateLayout(L.DEFAULT_LAYOUT);
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
});

test('column widths match the rules measured off the scan', () => {
  // Vertical rules at 19.3 | 41.8 | 118.1 | 128.7 | 158.7 | 184.2 | 213.5 mm.
  const c = L.DEFAULT_LAYOUT.columns;
  const PAD = 1.5;
  const total = Object.values(c).reduce((a, s) => a + s.w + PAD * 2, 0);
  assert.ok(Math.abs(total - 194.2) < 0.05, `expected 194.2 mm, got ${total}`);
  assert.ok(Math.abs(c.desc.w + PAD * 2 - 76.3) < 0.05, 'description column is 76.3 mm');
});

test('six item rows at the measured 6.40 mm pitch', () => {
  // The 46 mm on the annotated photo spanned the header bar and Total row too;
  // the rules themselves put six item rows across 38.4 mm.
  const { rows, itemPitch } = L.DEFAULT_LAYOUT;
  assert.equal(rows, 6);
  assert.equal(itemPitch, 6.40);
  assert.ok(Math.abs(rows * itemPitch - 38.4) < 0.05);
});

test('item rows sit between the header bar and the Total row', () => {
  const l = L.DEFAULT_LAYOUT;
  const firstTop = l.itemsTop - 4.6;
  const lastBottom = firstTop + l.rows * l.itemPitch;
  assert.ok(Math.abs(firstTop - 61.0) < 0.05, 'first row top rule at 61.0 mm');
  assert.ok(Math.abs(lastBottom - 99.4) < 0.05, 'last row bottom rule at ~99.3 mm');
  assert.ok(l.totals.value.y > lastBottom, 'the Total row is below the item rows');
  assert.ok(l.totals.invoice.y > l.totals.value.y, 'Invoice Value sits below Total');
});

test('character budgets match the measured boxes', () => {
  const c = L.DEFAULT_LAYOUT.columns;
  assert.equal(L.capacity(c.desc), 34);       // 73 mm at 12 cpi
  assert.equal(L.capacity(c.total), 12);      // fits '1,234,567.89'
  assert.equal(L.capacity(L.DEFAULT_LAYOUT.fields.name), 22);
});

test('money columns fit a 12-character amount', () => {
  const sample = '1,234,567.89';
  for (const k of ['value', 'total']) {
    const spec = L.DEFAULT_LAYOUT.columns[k];
    assert.ok(L.capacity(spec) >= sample.length,
      `${k} holds ${L.capacity(spec)} chars, needs ${sample.length}`);
  }
});

test('10 cpi would not fit the money columns -- this is why pitch is per field', () => {
  const at10 = L.capacity({ w: L.DEFAULT_LAYOUT.columns.total.w, cpi: 10 });
  assert.ok(at10 < '1,234,567.89'.length,
    'the prototype single global 10 cpi overruns the Total box');
});

test('carriage reach: the conventional tractor position now clears the form', () => {
  // Corrected by the scan. The table's right edge measures 213.5 mm, not the
  // ~218 mm estimated from a centred-table assumption, so the standard
  // D = 12.7 mm tractor position reaches everything (215.9 mm of travel).
  assert.deepEqual(L.checkCarriage(L.DEFAULT_LAYOUT, 12.7), []);
});

test('carriage reach: a badly loaded form is still caught', () => {
  const tooFar = L.checkCarriage(L.DEFAULT_LAYOUT, 5);
  assert.ok(tooFar.some((f) => f.path === 'columns.total'),
    'at D = 5 mm the head cannot reach the Total column');
});

test('carriage reach: D = 15 mm clears the whole form', () => {
  assert.deepEqual(L.checkCarriage(L.DEFAULT_LAYOUT, 15), []);
});

test('validation rejects an unsupported pitch', () => {
  const bad = L.cloneLayout();
  bad.fields.name.cpi = 11;
  const r = L.validateLayout(bad);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('cpi')));
});

test('validation rejects coordinates off the sheet', () => {
  const bad = L.cloneLayout();
  bad.fields.name.x = 999;
  assert.ok(L.validateLayout(bad).errors.some((e) => e.includes('off the')));
});

test('validation catches rows running off the bottom of the form', () => {
  const bad = L.cloneLayout();
  bad.itemPitch = 40;
  assert.ok(L.validateLayout(bad).errors.some((e) => e.includes('past the')));
});

test('cloneLayout does not alias the default', () => {
  const c = L.cloneLayout();
  c.fields.name.x = 1;
  assert.notEqual(L.DEFAULT_LAYOUT.fields.name.x, 1);
});
