'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { escp, calibrationSheet, mmToSixtieths, mmTo180ths } = require('../src/shared/escp');
const { charWidth } = require('../src/shared/layout');

const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join(' ');
const find = (u8, seq) => hex(u8).includes(seq);

test('unit conversion', () => {
  assert.equal(mmToSixtieths(25.4), 60);
  assert.equal(mmTo180ths(25.4), 180);
  assert.equal(mmToSixtieths(0), 0);
  assert.equal(mmToSixtieths(-5), 0);       // clamped, never negative
});

test('preamble carries the 3-part impact settings', () => {
  const out = escp([{ x: 10, y: 10, text: 'A', cpi: 10, align: 'l' }], { pageLengthLines: 33 });
  assert.ok(find(out, '1b 40'), 'ESC @ reset');
  assert.ok(find(out, '1b 32'), 'ESC 2 line spacing');
  assert.ok(find(out, '1b 43 21'), 'ESC C 33 page length');
  assert.ok(find(out, '1b 78 00'), 'ESC x 0 draft');
  assert.ok(find(out, '1b 47'), 'ESC G double-strike for the carbons');
});

test('letter quality and single-strike are selectable', () => {
  const out = escp([{ x: 10, y: 10, text: 'A', cpi: 10, align: 'l' }],
    { draft: false, doubleStrike: false });
  assert.ok(find(out, '1b 78 01'), 'ESC x 1 letter quality');
  assert.ok(find(out, '1b 48'), 'ESC H double-strike off');
});

test('absolute horizontal position is 1/60 inch from the left margin', () => {
  const out = escp([{ x: 25.4, y: 10, text: 'A', cpi: 10, align: 'l' }], { baselineNudge: 0 });
  assert.ok(find(out, '1b 24 3c 00'), 'ESC $ 60 == one inch');
});

test('right-aligned text ends at x, using that field pitch', () => {
  const text = '123,456.78';                     // 10 characters
  const out = escp([{ x: 216, y: 10, text, cpi: 12, align: 'r' }], { baselineNudge: 0 });
  const expected = mmToSixtieths(216 - text.length * charWidth(12));
  const lo = (expected & 0xff).toString(16).padStart(2, '0');
  const hi = ((expected >> 8) & 0xff).toString(16).padStart(2, '0');
  assert.ok(find(out, `1b 24 ${lo} ${hi}`), `ESC $ ${expected}`);
});

test('pitch is emitted per field and not repeated needlessly', () => {
  const out = escp([
    { x: 20, y: 10, text: 'AA', cpi: 12, align: 'l' },
    { x: 60, y: 10, text: 'BB', cpi: 12, align: 'l' },
    { x: 100, y: 10, text: 'CC', cpi: 15, align: 'l' },
  ], { baselineNudge: 0 });
  const h = hex(out);
  assert.equal(h.split('1b 4d').length - 1, 1, 'ESC M once for the two 12 cpi fields');
  assert.equal(h.split('1b 67').length - 1, 1, 'ESC g once for the 15 cpi field');
});

test('ESC J chains in 255ths for feeds beyond one byte', () => {
  const out = escp([{ x: 10, y: 120, text: 'A', cpi: 10, align: 'l' }], { baselineNudge: 0 });
  const target = mmTo180ths(120);
  const feeds = hex(out).match(/1b 4a [0-9a-f]{2}/g) || [];
  const summed = feeds.reduce((a, f) => a + parseInt(f.slice(-2), 16), 0);
  assert.equal(summed, target, 'chained feeds must sum to the absolute target');
  assert.ok(feeds.length > 1, 'a 120 mm feed needs more than one ESC J');
});

test('vertical position is absolute, so row pitch does not accumulate error', () => {
  const rows = [0, 1, 2, 3, 4, 5].map((i) => ({
    x: 20, y: 64.5 + i * 7.67, text: 'R' + i, cpi: 12, align: 'l',
  }));
  const out = escp(rows, { baselineNudge: 0 });
  const feeds = (hex(out).match(/1b 4a [0-9a-f]{2}/g) || [])
    .reduce((a, f) => a + parseInt(f.slice(-2), 16), 0);
  assert.equal(feeds, mmTo180ths(64.5 + 5 * 7.67), 'final cursor equals the last row target');
});

test('fields are printed top to bottom regardless of input order', () => {
  const out = escp([
    { x: 20, y: 90, text: 'LOW', cpi: 10, align: 'l' },
    { x: 20, y: 30, text: 'HIGH', cpi: 10, align: 'l' },
  ], { baselineNudge: 0 });
  const h = hex(out);
  const asciiHigh = '48 49 47 48';   // HIGH
  const asciiLow = '4c 4f 57';       // LOW
  assert.ok(h.indexOf(asciiHigh) < h.indexOf(asciiLow), 'the higher field prints first');
});

test('vertical targets never decrease, so ESC J is only ever asked to feed forward', () => {
  // ESC J cannot feed backwards. The generator sorts by y, which makes the
  // sequence of targets monotonic; this pins that property.
  const rows = [90, 30, 120, 64.5, 10].map((y) => ({
    x: 20, y, text: 'Y' + y, cpi: 12, align: 'l',
  }));
  const out = escp(rows, { baselineNudge: 0 });
  const feeds = (hex(out).match(/1b 4a [0-9a-f]{2}/g) || [])
    .map((f) => parseInt(f.slice(-2), 16));
  assert.ok(feeds.every((n) => n > 0), 'every ESC J operand is a positive forward feed');
  assert.equal(feeds.reduce((a, b) => a + b, 0), mmTo180ths(120),
    'feeds sum to the lowest row on the form');
});

test('same-line fields sweep left to right', () => {
  const out = escp([
    { x: 200, y: 10, text: 'RIGHT', cpi: 10, align: 'l' },
    { x: 20, y: 10, text: 'LEFT', cpi: 10, align: 'l' },
  ], { baselineNudge: 0 });
  const h = hex(out);
  assert.ok(h.indexOf('4c 45 46 54') < h.indexOf('52 49 47 48 54'), 'LEFT before RIGHT');
});

test('each line ends with CR and the form ends with FF', () => {
  const out = escp([{ x: 10, y: 10, text: 'A', cpi: 10, align: 'l' }], { baselineNudge: 0 });
  assert.equal(out[out.length - 1], 0x0c, 'trailing form feed ejects to the next form');
  assert.equal(out[out.length - 2], 0x0d, 'carriage return, no line feed');
});

test('form feed can be suppressed', () => {
  const out = escp([{ x: 10, y: 10, text: 'A', cpi: 10, align: 'l' }],
    { baselineNudge: 0, formFeed: false });
  assert.notEqual(out[out.length - 1], 0x0c);
});

test('empty fields are skipped', () => {
  const out = escp([
    { x: 10, y: 10, text: '', cpi: 10, align: 'l' },
    { x: 10, y: 10, text: null, cpi: 10, align: 'l' },
  ], { baselineNudge: 0 });
  assert.ok(!find(out, '1b 24'), 'nothing positioned, nothing printed');
});

test('calibration offsets shift the whole form', () => {
  const base = escp([{ x: 50, y: 20, text: 'A', cpi: 10, align: 'l' }], { baselineNudge: 0 });
  const shifted = escp([{ x: 50, y: 20, text: 'A', cpi: 10, align: 'l' }],
    { baselineNudge: 0, offsetX: 5, offsetY: 5 });
  assert.notEqual(hex(base), hex(shifted));
  const expected = mmToSixtieths(55);
  assert.ok(find(shifted, `1b 24 ${(expected & 0xff).toString(16).padStart(2, '0')}`));
});

test('non-Latin-1 characters degrade to ? rather than mangled bytes', () => {
  const out = escp([{ x: 10, y: 10, text: 'CAFÉ 中', cpi: 10, align: 'l' }],
    { baselineNudge: 0 });
  assert.ok(find(out, 'c9'), 'E-acute survives as Latin-1');
  assert.ok(find(out, '3f'), 'the CJK character becomes ?');
  assert.ok([...out].every((b) => b <= 0xff));
});

test('calibration sheet spans the reachable width', () => {
  const out = calibrationSheet();
  assert.ok(out.length > 500);
  assert.equal(out[out.length - 1], 0x0c);
  const h = hex(out);
  assert.ok(h.includes('2b 32 30 30'), '+200 mark is present');   // '+200'
});
