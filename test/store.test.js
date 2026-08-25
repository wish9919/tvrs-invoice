'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Store, parseSerial } = require('../src/main/store');

const mk = () => new Store(':memory:');

test('parseSerial splits the real stationery format', () => {
  assert.deepEqual(parseSerial('AB1234-C-470386'), { prefix: 'AB1234-C', seq: 470386 });
  assert.deepEqual(parseSerial('  AB1234-C-470386 '), { prefix: 'AB1234-C', seq: 470386 });
  assert.deepEqual(parseSerial('000123'), { prefix: '', seq: 123 });
  assert.deepEqual(parseSerial('NOSEQ'), { prefix: 'NOSEQ', seq: null });
});

test('a recorded serial survives and round-trips its invoice blob', () => {
  const s = mk();
  const invoice = { items: [{ code: 'G1', desc: 'Sapphire', val: 250000 }], vatRate: 18 };
  s.record({ invNo: 'AB1234-C-470386', invDate: '2026-08-20', name: 'JANE SMITH',
    passport: 'P123', country: 'UK', total: 295000, invoice });
  const got = s.get('AB1234-C-470386');
  assert.equal(got.name, 'JANE SMITH');
  assert.equal(got.seq, 470386);
  assert.equal(got.prefix, 'AB1234-C');
  assert.deepEqual(got.invoice.items[0].desc, 'Sapphire');
});

test('the same serial cannot be recorded twice', () => {
  const s = mk();
  s.record({ invNo: 'AB1234-C-470386', total: 1 });
  assert.throws(() => s.record({ invNo: 'AB1234-C-470386', total: 2 }),
    (e) => e.code === 'DUPLICATE_SERIAL');
});

test('spoiled forms are recorded and counted as consumed', () => {
  const s = mk();
  s.record({ invNo: 'AB1234-C-470386', total: 100 });
  s.record({ invNo: 'AB1234-C-470387', status: 'spoiled' });
  const c = s.counts();
  assert.equal(c.total, 2);
  assert.equal(c.issued, 1);
  assert.equal(c.spoiled, 1);
  assert.deepEqual(s.gaps()[0].missing, [], 'a spoiled form is not a gap');
});

test('gap detection finds missing serials in a prefix group', () => {
  const s = mk();
  for (const n of [470386, 470387, 470390]) s.record({ invNo: `AB1234-C-${n}`, total: 1 });
  const g = s.gaps();
  assert.equal(g.length, 1);
  assert.deepEqual(g[0].missing, [470388, 470389]);
  assert.equal(g[0].expected, 5);
  assert.equal(g[0].recorded, 3);
});

test('gaps are scoped per prefix, not across books', () => {
  const s = mk();
  s.record({ invNo: 'AB1234-C-470386', total: 1 });
  s.record({ invNo: '259007-C-000001', total: 1 });
  const g = s.gaps();
  assert.equal(g.length, 2);
  assert.ok(g.every((x) => x.missing.length === 0), 'two books, no gaps within either');
});

test('next-serial suggestion preserves the padding width', () => {
  const s = mk();
  s.record({ invNo: 'AB1234-C-000009', total: 1 });
  assert.equal(s.suggestNext('AB1234-C'), 'AB1234-C-000010');
});

test('no suggestion before anything is recorded', () => {
  assert.equal(mk().suggestNext('AB1234-C'), null);
});

test('search matches serial, name, passport and country', () => {
  const s = mk();
  s.record({ invNo: 'AB1234-C-470386', name: 'JANE SMITH', passport: 'P123', country: 'UK', total: 1 });
  s.record({ invNo: 'AB1234-C-470387', name: 'KLAUS BAUER', passport: 'D999', country: 'GERMANY', total: 1 });
  assert.equal(s.list({ q: 'JANE' }).length, 1);
  assert.equal(s.list({ q: 'D999' }).length, 1);
  assert.equal(s.list({ q: 'GERMANY' }).length, 1);
  assert.equal(s.list({ q: '47038' }).length, 2);
});

test('list filters by status and date range', () => {
  const s = mk();
  s.record({ invNo: 'A-1', inv_date: null, invDate: '2026-08-01', total: 1 });
  s.record({ invNo: 'A-2', invDate: '2026-08-20', status: 'spoiled' });
  assert.equal(s.list({ status: 'spoiled' }).length, 1);
  assert.equal(s.list({ from: '2026-08-10' }).length, 1);
  assert.equal(s.list({ to: '2026-08-10' }).length, 1);
});

test('settings persist as typed values', () => {
  const s = mk();
  s.setSetting('vatRate', 18);
  s.setSetting('dealer', { name: 'EXAMPLE', tin: '123456789' });
  assert.equal(s.getSetting('vatRate'), 18);
  assert.deepEqual(s.getSetting('dealer').tin, '123456789');
  assert.equal(s.getSetting('missing', 'fallback'), 'fallback');
  s.setSetting('vatRate', 15);
  assert.equal(s.getSetting('vatRate'), 15, 'upsert overwrites');
});

test('CSV export quotes correctly and marks spoiled forms', () => {
  const s = mk();
  s.record({ invNo: 'A-1', name: 'SMITH, "JJ"', passport: 'P1', total: 1234.5 });
  s.record({ invNo: 'A-2', status: 'spoiled', name: 'ignored' });
  const csv = s.exportCsv();
  assert.ok(csv.includes('"SMITH, ""JJ"""'), 'embedded quotes and commas escaped');
  assert.ok(csv.includes('"SPOILED"'));
  assert.ok(csv.includes('"1234.50"'));
  assert.equal(csv.split('\r\n').length, 3, 'header plus two rows');
});

test('the register survives reopening the same file', (t) => {
  const os = require('node:os'); const path = require('node:path'); const fs = require('node:fs');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tvrs-')), 'reg.db');
  let s = new Store(file);
  s.record({ invNo: 'AB1234-C-470386', name: 'JANE SMITH', total: 295000 });
  s.close();
  s = new Store(file);
  assert.equal(s.get('AB1234-C-470386').name, 'JANE SMITH',
    'this is the gap the browser prototype had -- it must not come back');
  s.close();
});
