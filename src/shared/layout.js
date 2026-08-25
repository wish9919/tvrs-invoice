'use strict';
/* ---------------------------------------------------------------------------
   Field layout for the TVRS pre-printed form.

   Every coordinate is millimetres from the TOP-LEFT CORNER OF THE PAPER,
   sprocket strips included -- not from the printed frame.

   A field spec is { x, y, w, cpi, align }:
     x      mm. For align 'l' the text starts here; for 'r' it ENDS here.
     y      mm. Text baseline.
     w      mm. Measured width of the pre-printed box. Used to derive the
            character budget so an over-long value is caught at entry rather
            than discovered as ink across a box rule.
     cpi    characters per inch: 10, 12 or 15. Emitted per field, so different
            columns can run at different pitches on the same line.
     align  'l' | 'r'.

   Sheet and column widths below are MEASURED off the shop's stationery.
   The y values are PROVISIONAL -- derived proportionally, not measured -- and
   are expected to move during the calibration pass. Column x values follow
   from the measured widths assuming the table is centred on the sheet; the
   same calibration pass confirms that assumption.
--------------------------------------------------------------------------- */

const CPI_WIDTHS = { 10: 25.4 / 10, 12: 25.4 / 12, 15: 25.4 / 15 };

/** Width of one character, in mm, at the given pitch. */
function charWidth(cpi) {
  const w = CPI_WIDTHS[cpi];
  if (!w) throw new Error(`Unsupported CPI ${cpi} -- expected 10, 12 or 15`);
  return w;
}

/** How many characters fit the box at its declared pitch. */
function capacity(spec) {
  return Math.floor(spec.w / charWidth(spec.cpi));
}

/* --- geometry measured off the scan of the blank stationery ---------------
   src/renderer/form.jpg, 1306 x 748 px over a 241.3 x 139.7 mm sheet.
   Rules were located by collapsing the scan to a 1 px strip and reading the
   dark bands, so these are measurements rather than estimates.

   Table columns, left to right, from the vertical rules:
     19.3 | 41.8 | 118.1 | 128.7 | 158.7 | 184.2 | 213.5   (194.2 mm overall)
   Item rows, from the horizontal rules: 6 rows at 6.40 mm, first row top
   61.0 mm, then a Total row and an Invoice Value row beneath.
--------------------------------------------------------------------------- */
const PAD = 1.5;              // text inset from a box rule

/** Build a spec from the measured left/right rules of a box. */
const box = (left, right, cpi, align, y) => ({
  x: align === 'r' ? right - PAD : left + PAD,
  w: right - left - PAD * 2,
  cpi,
  align,
  ...(y === undefined ? {} : { y }),
});

const ROW_TOP = 61.0;         // top rule of item row 1
const ROW_PITCH = 6.40;
const BASELINE = 4.6;         // baseline drop inside a 6.4 mm cell

const DEFAULT_LAYOUT = {
  version: 2,

  sheet: { w: 241.3, h: 139.7 },

  rows: 6,
  itemsTop: ROW_TOP + BASELINE,
  itemPitch: ROW_PITCH,

  /* ESC J feeds to the TOP of the character cell. Back off by roughly one
     cell so the baseline lands inside the pre-printed box, not below it. */
  baselineNudge: 3.2,

  /* Printer behaviour -- 3-part stationery needs a hard strike for ply 3. */
  draft: true,
  doubleStrike: true,
  pageLengthLines: 33,        // 33 lines at 1/6" = 5.5"

  /* Tourist block: value boxes run 51.6 -> 92.8 mm, rows at 6.4 mm pitch
     starting 27.45 mm. Name runs at 15 cpi because passport names are long
     and 12 cpi only holds 18 characters in a 38 mm box. */
  fields: {
    name:     box(51.6, 92.8, 15, 'l', 27.45 + BASELINE),
    passport: box(51.6, 92.8, 12, 'l', 33.90 + BASELINE),
    country:  box(51.6, 92.8, 12, 'l', 40.34 + BASELINE),
    arrival:  box(51.6, 92.8, 12, 'l', 46.69 + BASELINE),
    /* The box is only 7.9 mm wide and now carries "Yes"/"No" rather than a
       tick, so it gets a tighter inset than the standard 1.5 mm -- three
       characters at 12 cpi need 6.35 mm. */
    visa:     { x: 128.65, y: 39.2 + 3.8, w: 6.4, cpi: 12, align: 'l' },
    /* Invoice block: labels 145.9 -> 171.9, values 171.9 -> 214.9.
       Four rows between 32.12 and 55.84 mm; the date is the second. */
    invDate:  box(171.9, 214.9, 12, 'l', 38.05 + 4.3),
  },

  /* Invoice No., Dealer's TIN and Dealer's Name are PRE-PRINTED on the
     stationery (the serial carries a barcode). The app must not print them. */

  columns: {
    code:  box(19.3, 41.8, 12, 'l'),
    desc:  box(41.8, 118.1, 12, 'l'),
    qty:   box(118.1, 128.7, 12, 'r'),
    value: box(128.7, 158.7, 12, 'r'),
    vat:   box(158.7, 184.2, 12, 'r'),
    total: box(184.2, 213.5, 12, 'r'),
  },

  /* Total row 99.27 -> 105.71, Invoice Value row 105.80 -> 112.34,
     "Total Invoice Value in words Rs." writing line at about 117.4 mm. */
  totals: {
    value:   box(128.7, 158.7, 12, 'r', 99.27 + BASELINE),
    vat:     box(158.7, 184.2, 12, 'r', 99.27 + BASELINE),
    total:   box(184.2, 213.5, 12, 'r', 99.27 + BASELINE),
    invoice: box(184.2, 213.5, 12, 'r', 105.80 + BASELINE),
    words:   box(72.0, 213.5, 15, 'l', 117.4),
  },
};

/* --- validation ----------------------------------------------------------- */

const SPEC_KEYS = ['x', 'w', 'cpi', 'align'];

function validateSpec(path, spec, sheet, errors) {
  if (!spec || typeof spec !== 'object') {
    errors.push(`${path}: not an object`);
    return;
  }
  for (const k of SPEC_KEYS) {
    if (spec[k] === undefined) errors.push(`${path}.${k}: missing`);
  }
  if (typeof spec.x === 'number') {
    if (spec.x < 0 || spec.x > sheet.w) {
      errors.push(`${path}.x: ${spec.x} mm is off the ${sheet.w} mm sheet`);
    }
  }
  if (spec.y !== undefined && (spec.y < 0 || spec.y > sheet.h)) {
    errors.push(`${path}.y: ${spec.y} mm is off the ${sheet.h} mm sheet`);
  }
  if (!CPI_WIDTHS[spec.cpi]) errors.push(`${path}.cpi: ${spec.cpi} -- expected 10, 12 or 15`);
  if (spec.align !== 'l' && spec.align !== 'r') {
    errors.push(`${path}.align: ${spec.align} -- expected 'l' or 'r'`);
  }
  if (typeof spec.w === 'number' && spec.w <= 0) errors.push(`${path}.w: must be positive`);
}

/**
 * Check a layout object for structural problems.
 * Returns { ok, errors[] } -- errors are operator-facing strings.
 */
function validateLayout(L) {
  const errors = [];
  if (!L || typeof L !== 'object') return { ok: false, errors: ['Layout is not an object'] };

  const sheet = L.sheet || {};
  if (!(sheet.w > 0) || !(sheet.h > 0)) errors.push('sheet: needs positive w and h in mm');

  for (const k of ['rows', 'itemsTop', 'itemPitch', 'baselineNudge']) {
    if (typeof L[k] !== 'number') errors.push(`${k}: must be a number`);
  }
  if (L.rows < 1 || L.rows > 40) errors.push('rows: expected between 1 and 40');

  for (const [name, spec] of Object.entries(L.fields || {})) {
    validateSpec(`fields.${name}`, spec, sheet, errors);
  }
  for (const [name, spec] of Object.entries(L.columns || {})) {
    validateSpec(`columns.${name}`, spec, sheet, errors);
  }
  for (const [name, spec] of Object.entries(L.totals || {})) {
    validateSpec(`totals.${name}`, spec, sheet, errors);
  }

  const lastRow = L.itemsTop + (L.rows - 1) * L.itemPitch;
  if (lastRow > sheet.h) {
    errors.push(`Item rows run to ${lastRow.toFixed(1)} mm, past the ${sheet.h} mm sheet`);
  }

  return { ok: errors.length === 0, errors };
}

/**
 * The Epson LQ-310 is an 80-column printer: 8" (203.2 mm) of carriage travel.
 * Anything beyond that is physically unreachable no matter what the layout says.
 *
 * `originOffset` is D -- the distance from the paper's left edge to the
 * printer's column 0, set by where the paper sits in the tractors.
 * Returns the fields that fall outside the reachable span.
 */
const CARRIAGE_MM = 203.2;

function checkCarriage(L, originOffset = 15) {
  const reach = originOffset + CARRIAGE_MM;
  const out = [];
  const check = (path, spec) => {
    // For a right-aligned field the rightmost ink is at x; for left-aligned
    // it is x plus the full box width.
    const rightmost = spec.align === 'r' ? spec.x : spec.x + spec.w;
    if (rightmost > reach) {
      out.push({ path, rightmost: +rightmost.toFixed(1), reach: +reach.toFixed(1) });
    }
    if (spec.x < originOffset) {
      out.push({ path, leftmost: +spec.x.toFixed(1), origin: originOffset });
    }
  };
  for (const [n, s] of Object.entries(L.fields || {})) check(`fields.${n}`, s);
  for (const [n, s] of Object.entries(L.columns || {})) check(`columns.${n}`, s);
  for (const [n, s] of Object.entries(L.totals || {})) check(`totals.${n}`, s);
  return out;
}

function cloneLayout(L = DEFAULT_LAYOUT) {
  return JSON.parse(JSON.stringify(L));
}

module.exports = {
  DEFAULT_LAYOUT,
  CPI_WIDTHS,
  CARRIAGE_MM,
  charWidth,
  capacity,
  validateLayout,
  checkCarriage,
  cloneLayout,
};
