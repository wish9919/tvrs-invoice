'use strict';
/* ---------------------------------------------------------------------------
   Invoice maths and the positioned field set.

   Loaded by BOTH the renderer (for the on-screen preview) and the main process
   (for the printed bytes). That is deliberate: in the prototype these lived in
   one script, so preview and print could not disagree. Keeping one module
   shared by both processes preserves that guarantee.
--------------------------------------------------------------------------- */

const { capacity, charWidth } = require('./layout');

const num = (v) => {
  const n = parseFloat(String(v == null ? '' : v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
};

const money = (n) =>
  n.toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function fmtDate(iso) {
  if (!iso) return '';
  const [y, m, d] = String(iso).split('-');
  if (!y || !m || !d) return '';
  return `${d}/${m}/${y}`;
}

/* --- amount in words ------------------------------------------------------ */

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
  'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen',
  'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function under1000(n) {
  let s = '';
  if (n >= 100) {
    s += ONES[Math.floor(n / 100)] + ' Hundred';
    n %= 100;
    if (n) s += ' ';
  }
  if (n >= 20) {
    s += TENS[Math.floor(n / 10)];
    if (n % 10) s += ' ' + ONES[n % 10];
  } else if (n > 0) {
    s += ONES[n];
  }
  return s;
}

function words(n) {
  n = Math.floor(n);
  if (n === 0) return 'Zero';
  const parts = [];
  for (const [v, label] of [[1e9, 'Billion'], [1e6, 'Million'], [1e3, 'Thousand']]) {
    if (n >= v) {
      parts.push(under1000(Math.floor(n / v)) + ' ' + label);
      n %= v;
    }
  }
  if (n > 0) parts.push(under1000(n));
  return parts.join(' ');
}

function amountInWords(total) {
  const rupees = Math.floor(total);
  const cents = Math.round((total - rupees) * 100);
  let s = words(rupees) + ' Rupees';
  if (cents) s += ' and ' + words(cents) + ' Cents';
  return s + ' Only';
}

/* --- totals --------------------------------------------------------------- */

/**
 * @param {Array<{code,desc,qty,val}>} rawItems
 * @param {number} vatRate  percent
 */
function computeItems(rawItems, vatRate) {
  return rawItems.map((r) => {
    const val = num(r.val);
    const vat = val * num(vatRate) / 100;
    return {
      code: String(r.code || '').trim(),
      desc: String(r.desc || '').trim(),
      qty: String(r.qty || '').trim(),
      val,
      vat,
      total: val + vat,
      used: !!(String(r.code || '').trim() || String(r.desc || '').trim() || val),
    };
  });
}

function computeTotals(items) {
  return items.reduce(
    (a, it) => (it.used
      ? { value: a.value + it.val, vat: a.vat + it.vat, total: a.total + it.total }
      : a),
    { value: 0, vat: 0, total: 0 }
  );
}

/**
 * TVRS eligibility. Threshold and refund share come from settings -- IRD
 * revises them, and the values are printed in the form's own footer.
 */
function eligibility(totals, { threshold = 50000, refundShare = 0.8 } = {}) {
  const eligible = totals.value >= threshold;
  return {
    eligible,
    threshold,
    refundShare,
    shortfall: eligible ? 0 : threshold - totals.value,
    refund: eligible ? totals.vat * refundShare : 0,
  };
}

/* --- the positioned field set --------------------------------------------- */

/**
 * Build every field that gets printed, with its coordinate and pitch.
 *
 * Note what is NOT here: the invoice number, the dealer's TIN and the dealer's
 * name. All three are pre-printed on the stationery (the serial carries a
 * barcode). Printing them would double-strike over the existing ink.
 *
 * @param {object} data    { name, passport, country, arrival, visa, invDate, items, vatRate }
 * @param {object} layout
 * @returns {{fields:Array, items:Array, totals:object}}
 */
function buildFields(data, layout) {
  const L = layout;
  const F = L.fields;
  const C = L.columns;
  const T = L.totals;

  const out = [];
  const put = (path, spec, text) => {
    const s = text == null ? '' : String(text);
    if (s === '') return;
    out.push({ path, x: spec.x, y: spec.y, w: spec.w, cpi: spec.cpi, align: spec.align, text: s });
  };

  put('name', F.name, String(data.name || '').trim());
  put('passport', F.passport, String(data.passport || '').trim());
  put('country', F.country, String(data.country || '').trim());
  put('arrival', F.arrival, fmtDate(data.arrival));
  put('visa', F.visa, data.visa ? 'Yes' : 'No');
  put('invDate', F.invDate, fmtDate(data.invDate));

  const items = computeItems(data.items || [], data.vatRate);
  let line = 0;
  for (const it of items) {
    if (!it.used) continue;
    if (line >= L.rows) break;              // the form has only so many rules
    const y = L.itemsTop + line * L.itemPitch;
    const at = (spec) => ({ ...spec, y });
    put(`item${line}.code`, at(C.code), it.code);
    put(`item${line}.desc`, at(C.desc), it.desc);
    put(`item${line}.qty`, at(C.qty), it.qty);
    put(`item${line}.value`, at(C.value), money(it.val));
    put(`item${line}.vat`, at(C.vat), money(it.vat));
    put(`item${line}.total`, at(C.total), money(it.total));
    line++;
  }

  const totals = computeTotals(items);
  if (totals.total > 0) {
    put('totals.value', T.value, money(totals.value));
    put('totals.vat', T.vat, money(totals.vat));
    put('totals.total', T.total, money(totals.total));
    put('totals.invoice', T.invoice, money(totals.total));
    put('totals.words', T.words, amountInWords(totals.total));
  }

  return { fields: out, items, totals };
}

/**
 * Which fields will not fit their pre-printed box.
 *
 * This is the check the prototype could not do: it hardcoded maxlength values
 * (Description at 44 characters against a 76 mm box) that overrun the box
 * rules on real stationery. Catching it at entry costs nothing; catching it at
 * the printer costs a controlled serial.
 */
function findOverflows(fields) {
  const out = [];
  for (const f of fields) {
    if (f.w == null) continue;
    const max = capacity({ w: f.w, cpi: f.cpi });
    if (f.text.length > max) {
      out.push({
        path: f.path,
        text: f.text,
        length: f.text.length,
        max,
        over: f.text.length - max,
        mm: +(f.text.length * charWidth(f.cpi)).toFixed(1),
        boxMm: f.w,
      });
    }
  }
  return out;
}

/** Character budget per named field, for driving maxlength in the entry form. */
function capacities(layout) {
  const out = {};
  for (const group of ['fields', 'columns', 'totals']) {
    for (const [name, spec] of Object.entries(layout[group] || {})) {
      out[`${group}.${name}`] = capacity(spec);
    }
  }
  return out;
}

module.exports = {
  num, money, fmtDate, words, amountInWords,
  computeItems, computeTotals, eligibility,
  buildFields, findOverflows, capacities,
};
