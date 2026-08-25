'use strict';
/* ---------------------------------------------------------------------------
   Operator-editable configuration, held in the same SQLite file as the
   register.

   Nothing here is baked into source. The dealer profile, the VAT rate, the
   TVRS threshold and refund share, the printer choice, the calibration shift
   and the whole field layout are all editable from the Settings screen -- IRD
   revises the scheme and the stationery periodically, and this shop is not
   necessarily the last one to use the app.
--------------------------------------------------------------------------- */

const { DEFAULT_LAYOUT, cloneLayout, validateLayout } = require('../shared/layout');

const DEFAULTS = {
  dealer: {
    // Pre-printed on the stationery. Shown in the app header so the operator
    // can confirm they have the right book; never printed onto the form.
    // Blank by design -- fill these in on the Settings screen for the shop
    // this install belongs to.
    name: '',
    tin: '',
  },
  vatRate: 18,
  threshold: 50000,        // LKR, excl. VAT -- printed in the form footer
  refundShare: 0.8,        // 80% of VAT paid, per the form footer
  printerName: null,
  offsetX: 0,              // calibration shift, mm
  offsetY: 0,
  originOffset: 15,        // mm from the paper edge to printer column 0
  serialPrefix: null,      // active book, for next-serial suggestions
  nextSerial: null,        // serial on the next blank form; advances automatically
  showFormImage: true,     // scan of the blank stationery behind the preview
  layout: null,            // null => DEFAULT_LAYOUT
};

class Settings {
  constructor(store) {
    this.store = store;
  }

  all() {
    const stored = this.store.allSettings();
    const out = { ...DEFAULTS, ...stored };
    out.dealer = { ...DEFAULTS.dealer, ...(stored.dealer || {}) };
    out.layout = stored.layout || cloneLayout(DEFAULT_LAYOUT);
    return out;
  }

  get(key) {
    return this.all()[key];
  }

  /**
   * Persist a patch. The layout is validated before it is stored -- a broken
   * layout would otherwise only surface as ink in the wrong place.
   */
  update(patch) {
    if (patch.layout) {
      const v = validateLayout(patch.layout);
      if (!v.ok) {
        const err = new Error('Layout is not valid:\n' + v.errors.join('\n'));
        err.code = 'INVALID_LAYOUT';
        err.errors = v.errors;
        throw err;
      }
    }
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULTS)) continue;          // ignore unknown keys
      this.store.setSetting(k, v);
    }
    return this.all();
  }

  resetLayout() {
    this.store.setSetting('layout', cloneLayout(DEFAULT_LAYOUT));
    return this.all();
  }
}

module.exports = { Settings, DEFAULTS };
