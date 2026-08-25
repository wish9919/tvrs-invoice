'use strict';
/* ---------------------------------------------------------------------------
   ESC/P byte generation -- text mode, exact positioning.

   This is a TEXT-mode stream, not a rendered page. That is what makes the
   print fast (~2 s) and the impact hard enough to carry through to ply 3 of
   the 3-part stationery.

     ESC @        reset
     ESC 2        line spacing 1/6"
     ESC C n      page length, n lines
     ESC x n      0 = draft, 1 = letter quality
     ESC G / H    double-strike on / off
     ESC P/M/g    10 / 12 / 15 cpi
     ESC $ nL nH  absolute horizontal position, 1/60" from the left margin
     ESC J n      feed n/180" with no carriage return
     CR           return to left margin, no feed
     FF           eject to the next form

   Vertical placement uses ESC J rather than line feeds so fields land on exact
   millimetre coordinates instead of snapping to line cells. ESC J only feeds
   FORWARD -- see the guard in escp().
--------------------------------------------------------------------------- */

const { charWidth } = require('./layout');

const ESC = 0x1b;
const CR = 0x0d;
const FF = 0x0c;

const CPI_COMMAND = { 10: 0x50 /* P */, 12: 0x4d /* M */, 15: 0x67 /* g */ };

const mmToSixtieths = (mm) => Math.max(0, Math.round((mm / 25.4) * 60));
const mmTo180ths = (mm) => Math.max(0, Math.round((mm / 25.4) * 180));

/**
 * Encode one character to a single byte. The LQ-310 prints the PC437-ish
 * codepage; anything outside Latin-1 is not representable, so it is replaced
 * rather than silently emitted as a mangled multi-byte sequence.
 */
function encodeChar(ch) {
  const code = ch.codePointAt(0);
  return code <= 0xff ? code : 0x3f; // '?'
}

/**
 * Generate the byte stream for a set of positioned fields.
 *
 * @param {Array<{x:number,y:number,text:string,cpi:number,align:'l'|'r',path?:string}>} fields
 * @param {{offsetX?:number, offsetY?:number, draft?:boolean, doubleStrike?:boolean,
 *          pageLengthLines?:number, baselineNudge?:number, formFeed?:boolean}} opts
 * @returns {Uint8Array}
 */
function escp(fields, opts = {}) {
  const {
    offsetX = 0,
    offsetY = 0,
    draft = true,
    doubleStrike = true,
    pageLengthLines = 33,
    baselineNudge = 3.2,
    formFeed = true,
  } = opts;

  const b = [];
  const push = (...n) => b.push(...n);
  const write = (s) => { for (const ch of s) b.push(encodeChar(ch)); };

  push(ESC, 0x40);                                  // reset
  push(ESC, 0x32);                                  // 1/6" line spacing
  push(ESC, 0x43, pageLengthLines & 0xff);          // page length
  push(ESC, 0x78, draft ? 0x00 : 0x01);             // draft / LQ
  push(ESC, doubleStrike ? 0x47 : 0x48);            // double-strike for the carbons

  // Group fields by vertical position so one pass of the head serves a whole line.
  const groups = new Map();
  for (const f of fields) {
    if (f.text === '' || f.text == null) continue;
    const y = Math.round((f.y + offsetY) * 10) / 10;
    if (!groups.has(y)) groups.set(y, []);
    groups.get(y).push(f);
  }

  let cursor = 0;        // current vertical position, 1/180"
  let activeCpi = null;  // avoid re-emitting the pitch command needlessly

  const ys = [...groups.keys()].sort((a, c) => a - c);

  for (const y of ys) {
    const target = mmTo180ths(y - baselineNudge);

    // Invariant guard. Fields are sorted by y, so target is monotonically
    // non-decreasing and this cannot trigger today -- the prototype's
    // Math.max() clamp here was defensive for the same reason. It is kept
    // because ESC J physically cannot feed backwards: if a future change
    // reorders the pass, the failure mode is ink in the wrong box on a
    // controlled serial, which is worth failing loudly for.
    if (target < cursor) {
      const paths = groups.get(y).map((f) => f.path || f.text).join(', ');
      throw new Error(
        `Layout error: the row at ${y} mm sits above the print head, which has ` +
        `already fed to ${(cursor / 180 * 25.4).toFixed(1)} mm. The paper cannot ` +
        `feed backwards. Check the y coordinates for: ${paths}`
      );
    }

    let delta = target - cursor;
    while (delta > 0) {
      const n = Math.min(255, delta);
      push(ESC, 0x4a, n);
      delta -= n;
    }
    cursor = target;

    // Resolve each field's start position, then print left to right so the
    // head sweeps once.
    const placed = groups.get(y)
      .map((f) => {
        const cpi = f.cpi || 10;
        const start = f.align === 'r'
          ? (f.x + offsetX) - f.text.length * charWidth(cpi)
          : (f.x + offsetX);
        return { start, text: f.text, cpi };
      })
      .sort((a, c) => a.start - c.start);

    for (const f of placed) {
      if (f.cpi !== activeCpi) {
        push(ESC, CPI_COMMAND[f.cpi]);
        activeCpi = f.cpi;
      }
      const h = mmToSixtieths(f.start);
      push(ESC, 0x24, h & 0xff, (h >> 8) & 0xff);
      write(f.text);
    }

    push(CR);
  }

  if (formFeed) push(FF);
  return Uint8Array.from(b);
}

/**
 * A printed millimetre ruler for the calibration pass. Prints on real
 * stationery; the operator measures where the marks actually land and enters
 * the difference as the global shift.
 *
 * Deliberately starts at 20 mm and stops at 200 mm: at the recommended tractor
 * position (column 0 ~15 mm from the paper edge) that whole span is reachable,
 * so a mark that fails to print means the paper is loaded wrong.
 */
function calibrationSheet(opts = {}) {
  const { lines = 30, lineSpacing = 4.2333, from = 20, to = 200, step = 20 } = opts;
  const fields = [];
  for (let line = 0; line < lines; line++) {
    const y = (line + 1) * lineSpacing;
    fields.push({ x: 4, y, text: String(line + 1).padStart(2, '0'), cpi: 10, align: 'l' });
    for (let col = from; col <= to; col += step) {
      fields.push({ x: col, y, text: '+' + col, cpi: 12, align: 'l' });
    }
  }
  return escp(fields, { ...opts, baselineNudge: 0, offsetX: 0, offsetY: 0 });
}

module.exports = { escp, calibrationSheet, mmToSixtieths, mmTo180ths, encodeChar };
