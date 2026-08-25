'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const p = require('../src/main/printing');

test('lpstat -e output parses to bare names', () => {
  assert.deepEqual(p.parseLpstat('TVRS\nEPSON_LQ_310\n'), ['TVRS', 'EPSON_LQ_310']);
});

test('lpstat -p output parses to names', () => {
  const out = 'printer TVRS is idle.  enabled since Wed 20 Aug\nprinter PDF now printing PDF-1.';
  assert.deepEqual(p.parseLpstat(out), ['TVRS', 'PDF']);
});

test('duplicate destinations collapse', () => {
  assert.deepEqual(p.parseLpstat('TVRS\nTVRS\n'), ['TVRS']);
});

test('printing without a printer name is refused', async () => {
  await assert.rejects(() => p.printRaw('', new Uint8Array([1])), /No printer selected/);
});

test('printing an empty stream is refused', async () => {
  await assert.rejects(() => p.printRaw('TVRS', new Uint8Array([])), /Nothing to print/);
});

test('dry run writes the exact bytes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tvrs-prn-'));
  const file = path.join(dir, 'out.prn');
  const bytes = new Uint8Array([0x1b, 0x40, 0x41, 0x0c]);
  await p.printToFile(file, bytes);
  assert.deepEqual(new Uint8Array(fs.readFileSync(file)), bytes);
});

test('the Windows script never interpolates the printer name into the command', () => {
  // The name arrives via an environment variable, so a name containing quotes
  // or semicolons cannot alter the command.
  assert.ok(p.PS_RAW_PRINT.includes('$env:TVRS_PRINTER'));
  assert.ok(!/\$\{/.test(p.PS_RAW_PRINT), 'no JS template interpolation into the script');
});

test('the Windows script reads bytes from disk, never from stdin', () => {
  // PowerShell mangles binary on the pipeline; ReadAllBytes does not.
  assert.ok(p.PS_RAW_PRINT.includes('[System.IO.File]::ReadAllBytes'));
  assert.ok(p.PS_RAW_PRINT.includes('"RAW"'), 'spooler datatype must be RAW');
});

test('setup hint matches the host platform', () => {
  const hint = p.setupHint();
  assert.ok(p.isWindows() ? /Generic \/ Text Only/.test(hint) : /raw queue/.test(hint));
});

test('the test pattern is a complete, self-explaining ESC/P document', () => {
  const b = p.testPattern();
  assert.equal(b[0], 0x1b); assert.equal(b[1], 0x40);      // ESC @ reset
  assert.equal(b[b.length - 1], 0x0c);                     // form feed
  const text = Buffer.from(b).toString('latin1');
  assert.ok(text.includes('printer test'));
  assert.ok(/10 cpi/.test(text) && /12 cpi/.test(text) && /15 cpi/.test(text));
});

test('text-only drivers are recognised as raw-capable', () => {
  for (const d of ['Generic / Text Only', 'Generic/Text Only', 'GENERIC TEXT ONLY',
    'Raw Queue', 'Epson Raw']) {
    assert.ok(p.isRawCapableDriver(d), `${d} should pass bytes through`);
  }
});

test('rendering drivers are flagged -- they accept the job and eat the bytes', () => {
  // This is the failure that looks like nothing happening: the spooler reports
  // success, the driver renders a page, and no ESC/P reaches the print head.
  for (const d of ['EPSON LQ-310 ESC/P2', 'Microsoft Print to PDF', 'HP LaserJet Pro',
    'Canon Inkjet', '']) {
    assert.equal(p.isRawCapableDriver(d), false, `${d} should be flagged`);
  }
});
