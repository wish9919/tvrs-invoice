'use strict';
const test = require('node:test');
const assert = require('node:assert');
const f = require('../src/shared/fields');
const { DEFAULT_LAYOUT, cloneLayout, capacity } = require('../src/shared/layout');

test('amountInWords boundaries', () => {
  assert.equal(f.amountInWords(0), 'Zero Rupees Only');
  assert.equal(f.amountInWords(1), 'One Rupees Only');
  assert.equal(f.amountInWords(19), 'Nineteen Rupees Only');
  assert.equal(f.amountInWords(20), 'Twenty Rupees Only');
  assert.equal(f.amountInWords(21), 'Twenty One Rupees Only');
  assert.equal(f.amountInWords(100), 'One Hundred Rupees Only');
  assert.equal(f.amountInWords(105), 'One Hundred Five Rupees Only');
  assert.equal(f.amountInWords(1000), 'One Thousand Rupees Only');
  assert.equal(f.amountInWords(1e6), 'One Million Rupees Only');
  assert.equal(f.amountInWords(50000), 'Fifty Thousand Rupees Only');
});

test('amountInWords carries cents', () => {
  assert.equal(f.amountInWords(1.5), 'One Rupees and Fifty Cents Only');
  assert.equal(f.amountInWords(0.01), 'Zero Rupees and One Cents Only');
  assert.equal(f.amountInWords(348100.25),
    'Three Hundred Forty Eight Thousand One Hundred Rupees and Twenty Five Cents Only');
});

test('cents rounding does not drift', () => {
  // 0.1 + 0.2 style float error must not produce 'and Zero Cents'
  assert.equal(f.amountInWords(0.30000000000000004), 'Zero Rupees and Thirty Cents Only');
});

test('VAT and totals', () => {
  const items = f.computeItems([{ code: 'A', desc: 'x', qty: '1', val: '100000' }], 18);
  assert.equal(items[0].vat, 18000);
  assert.equal(items[0].total, 118000);
  const t = f.computeTotals(items);
  assert.equal(t.value, 100000);
  assert.equal(t.vat, 18000);
  assert.equal(t.total, 118000);
});

test('blank rows are excluded from totals', () => {
  const items = f.computeItems(
    [{ code: 'A', desc: 'x', val: '100' }, { code: '', desc: '', val: '' }], 18);
  assert.equal(items[1].used, false);
  assert.equal(f.computeTotals(items).value, 100);
});

test('eligibility uses the configured threshold', () => {
  const under = f.eligibility({ value: 49999, vat: 9000, total: 0 }, {});
  assert.equal(under.eligible, false);
  assert.equal(under.shortfall, 1);
  assert.equal(under.refund, 0);

  const over = f.eligibility({ value: 50000, vat: 9000, total: 0 }, {});
  assert.equal(over.eligible, true);
  assert.equal(over.refund, 7200);            // 80% of VAT

  const custom = f.eligibility({ value: 60000, vat: 1000, total: 0 },
    { threshold: 75000, refundShare: 0.5 });
  assert.equal(custom.eligible, false);
});

test('the invoice number and dealer details are never printed', () => {
  const r = f.buildFields({
    name: 'X', invNo: 'AB1234-C-470386', dealerTin: '123456789',
    dealerName: 'EXAMPLE GEM AND JEWELLERY (PVT) LTD',
    items: [], vatRate: 18,
  }, DEFAULT_LAYOUT);
  const texts = r.fields.map((x) => x.text).join('|');
  assert.ok(!texts.includes('470386'), 'pre-printed serial must not be printed');
  assert.ok(!texts.includes('123456789'), 'pre-printed TIN must not be printed');
  assert.ok(!texts.includes('EXAMPLE'), 'pre-printed dealer name must not be printed');
});

test('item rows are capped at the number of rules on the form', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ code: 'C' + i, desc: 'd', val: '10' }));
  const r = f.buildFields({ items, vatRate: 18 }, DEFAULT_LAYOUT);
  const rows = new Set(r.fields.filter((x) => x.path.startsWith('item'))
    .map((x) => x.path.split('.')[0]));
  assert.equal(rows.size, DEFAULT_LAYOUT.rows);
});

test('row y positions follow itemPitch', () => {
  const r = f.buildFields({
    items: [{ code: 'A', val: '1' }, { code: 'B', val: '1' }], vatRate: 18,
  }, DEFAULT_LAYOUT);
  const y0 = r.fields.find((x) => x.path === 'item0.code').y;
  const y1 = r.fields.find((x) => x.path === 'item1.code').y;
  assert.ok(Math.abs((y1 - y0) - DEFAULT_LAYOUT.itemPitch) < 1e-9);
});

test('overflow is detected against the measured box width', () => {
  const r = f.buildFields({
    items: [{ code: 'G', desc: 'Blue Sapphire 3.2ct oval cut certified', val: '1' }],
    vatRate: 18,
  }, DEFAULT_LAYOUT);
  const over = f.findOverflows(r.fields);
  const desc = over.find((o) => o.path === 'item0.desc');
  assert.ok(desc, 'a 38-character description must not fit the 73 mm description box');
  assert.equal(desc.max, capacity(DEFAULT_LAYOUT.columns.desc));
});

test('a value that fits reports no overflow', () => {
  const r = f.buildFields({
    name: 'JANE SMITH', items: [{ code: 'G1', desc: 'Sapphire', val: '250000' }], vatRate: 18,
  }, DEFAULT_LAYOUT);
  assert.deepEqual(f.findOverflows(r.fields), []);
});

test('the prototype description limit of 44 would have overflowed', () => {
  // Guards the finding that drove the layout schema change.
  const wide = 'x'.repeat(44);
  const r = f.buildFields({ items: [{ code: 'A', desc: wide, val: '1' }], vatRate: 18 },
    DEFAULT_LAYOUT);
  assert.ok(f.findOverflows(r.fields).some((o) => o.path === 'item0.desc'));
});

test('rows scale when the layout declares a different count', () => {
  const L = cloneLayout();
  L.rows = 3;
  const items = Array.from({ length: 6 }, (_, i) => ({ code: 'C' + i, val: '1' }));
  const r = f.buildFields({ items, vatRate: 18 }, L);
  const rows = new Set(r.fields.filter((x) => x.path.startsWith('item'))
    .map((x) => x.path.split('.')[0]));
  assert.equal(rows.size, 3);
});

test('dates render dd/mm/yyyy and tolerate blanks', () => {
  assert.equal(f.fmtDate('2026-08-20'), '20/08/2026');
  assert.equal(f.fmtDate(''), '');
  assert.equal(f.fmtDate(null), '');
  assert.equal(f.fmtDate('garbage'), '');
});

test('the visit-visa box carries Yes or No, not a tick', () => {
  const yes = f.buildFields({ visa: true, items: [], vatRate: 18 }, DEFAULT_LAYOUT)
    .fields.find((x) => x.path === 'visa');
  const no = f.buildFields({ visa: false, items: [], vatRate: 18 }, DEFAULT_LAYOUT)
    .fields.find((x) => x.path === 'visa');
  assert.equal(yes.text, 'Yes');
  assert.equal(no.text, 'No');
});

test('"Yes" fits the measured visit-visa box', () => {
  const r = f.buildFields({ visa: true, items: [], vatRate: 18 }, DEFAULT_LAYOUT);
  assert.deepEqual(f.findOverflows(r.fields).filter((o) => o.path === 'visa'), []);
});
