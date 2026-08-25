'use strict';
/* ---------------------------------------------------------------------------
   Renderer. Owns entry, preview, register, invoices and settings.

   The preview is drawn from the SAME field set the main process hands to the
   printer -- compute:preview and print:invoice both run buildFields() over the
   same layout. Nothing is positioned twice, so the preview cannot drift from
   the paper.
--------------------------------------------------------------------------- */

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const money = (n) => Number(n || 0).toLocaleString('en-LK',
  { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const CARRIAGE_MM = 203.2;
const today = () => new Date().toISOString().slice(0, 10);

async function ipc(promise) {
  const r = await promise;
  if (!r || !r.ok) {
    const e = new Error(r?.error || 'Unknown error');
    e.code = r?.code;
    e.details = r?.details;
    throw e;
  }
  return r.data;
}

const state = {
  settings: null,
  layout: null,
  preview: null,
  metrics: {},
  printers: [],
  dirty: false,
  lastIssued: null,
  serial: null,      // pre-printed serial on the form in the printer
};

/* ============================ feedback ============================ */

let toastTimer;
function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = kind;
  t.dataset.show = 'true';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.dataset.show = 'false'; }, 4200);
}

function dialog(title, bodyNode, actions = [{ label: 'Close' }]) {
  $('dlgTitle').textContent = title;
  const body = $('dlgBody');
  body.replaceChildren(typeof bodyNode === 'string' ? el('pre', null, bodyNode) : bodyNode);
  const bar = $('dlgActions');
  bar.replaceChildren();
  for (const a of actions) {
    const b = el('button', 'act' + (a.kind != null ? (a.kind ? ' ' + a.kind : '') : ' ghost'), a.label);
    b.type = 'button';
    b.addEventListener('click', async () => {
      $('dlg').close();
      if (a.onClick) { try { await a.onClick(); } catch (e) { toast(e.message, 'bad'); } }
    });
    bar.appendChild(b);
  }
  const dlg = $('dlg');
  dlg.showModal();
  setTimeout(() => bar.lastChild?.focus(), 40);
}

const notify = (title, msg) => dialog(title, msg);

/* ============================== entry ============================== */

function buildItemRows() {
  const tb = $('itemRows');
  tb.replaceChildren();
  for (let i = 0; i < state.layout.rows; i++) {
    const tr = el('tr');
    tr.dataset.row = String(i);
    tr.innerHTML =
      `<td class="n">${i + 1}</td>` +
      `<td><input data-f="code" data-i="${i}" data-cap="columns.code"></td>` +
      `<td><input data-f="desc" data-i="${i}" data-cap="columns.desc"></td>` +
      `<td class="num"><input data-f="qty" data-i="${i}" data-cap="columns.qty"></td>` +
      `<td class="num"><input data-f="val" data-i="${i}" inputmode="decimal"></td>` +
      `<td><span class="calc" id="vat${i}">&mdash;</span></td>` +
      `<td><span class="calc" id="tot${i}">&mdash;</span></td>`;
    tb.appendChild(tr);
  }
  $('itemsHint').textContent =
    `${state.layout.rows} rows — the number of rules pre-printed on the form.`;
  applyCapacities();
}

/**
 * Derive maxlength from the layout's measured box widths rather than
 * hardcoding it. The prototype hardcoded 44 for Description against a box that
 * only holds 34 characters at 12 cpi.
 */
function applyCapacities() {
  const cap = (pathStr) => {
    const [group, name] = pathStr.split('.');
    const spec = state.layout[group]?.[name];
    return spec ? Math.floor(spec.w / (25.4 / spec.cpi)) : null;
  };
  for (const input of document.querySelectorAll('[data-cap]')) {
    const n = cap(input.dataset.cap);
    if (n) input.maxLength = n;
  }
  for (const box of document.querySelectorAll('[data-capfor]')) {
    const input = $(box.dataset.capfor);
    if (input?.maxLength > 0) {
      const used = input.value.length;
      box.textContent = `${used}/${input.maxLength}`;
      box.classList.toggle('over', used >= input.maxLength);
    }
  }
}

function readEntry() {
  const items = [];
  for (let i = 0; i < state.layout.rows; i++) {
    const g = (f) => document.querySelector(`[data-f="${f}"][data-i="${i}"]`)?.value.trim() || '';
    items.push({ code: g('code'), desc: g('desc'), qty: g('qty'), val: g('val') });
  }
  return {
    name: $('fName').value.trim(),
    passport: $('fPassport').value.trim(),
    country: $('fCountry').value.trim(),
    arrival: $('fArrival').value,
    visa: $('fVisa').checked,
    invNo: state.serial || '',
    invDate: $('fInvDate').value,
    vatRate: parseFloat($('fVat').value) || 0,
    items,
  };
}

function fillEntry(data) {
  $('fName').value = data.name || '';
  $('fPassport').value = data.passport || '';
  $('fCountry').value = data.country || '';
  $('fArrival').value = data.arrival || '';
  $('fVisa').checked = data.visa !== false;
  $('fInvDate').value = data.invDate || today();
  if (data.vatRate != null) $('fVat').value = data.vatRate;
  for (let i = 0; i < state.layout.rows; i++) {
    const it = (data.items || [])[i] || {};
    for (const f of ['code', 'desc', 'qty', 'val']) {
      const n = document.querySelector(`[data-f="${f}"][data-i="${i}"]`);
      if (n) n.value = it[f] ?? '';
    }
  }
  render();
}

/**
 * Work out which serial the next form carries.
 *
 * The number is pre-printed on the stationery, so the operator never types it.
 * It still has to be recorded: the register's gap detection and its refusal to
 * reuse a serial both key off it.
 */
async function refreshSerial() {
  let next = null;
  try {
    next = await ipc(window.tvrs.register.suggestNext(state.settings.serialPrefix));
  } catch { /* nothing recorded yet */ }
  state.serial = next || state.settings.nextSerial || null;
  $('dSerial').textContent = state.serial || 'not set';
  $('dSerial').title = state.serial
    ? 'Pre-printed on the form. Recorded, never printed.'
    : 'Set the starting serial in Settings.';
  return state.serial;
}

function changeSerial() {
  const body = el('div');
  body.appendChild(el('p', 'hint',
    'The serial pre-printed on the form now in the printer. Change it if a form ' +
    'was skipped or taken out of order -- the register tracks the sequence from here.'));
  const input = el('input');
  input.value = state.serial || '';
  input.placeholder = 'AB1234-C-470386';
  body.appendChild(input);
  dialog('Serial on the next form', body, [
    { label: 'Cancel' },
    {
      label: 'Use this serial', kind: '', onClick: async () => {
        const v = input.value.trim();
        if (!v) throw new Error('Enter the serial printed on the form.');
        await saveSettings({ nextSerial: v });
        state.serial = v;
        $('dSerial').textContent = v;
        render();
      },
    },
  ]);
  setTimeout(() => input.focus(), 60);
}

async function newInvoice({ keepTourist = false } = {}) {
  const data = keepTourist ? readEntry() : {};
  fillEntry({
    name: keepTourist ? data.name : '',
    passport: keepTourist ? data.passport : '',
    country: keepTourist ? data.country : '',
    arrival: keepTourist ? data.arrival : '',
    visa: true,
    invNo: '',
    invDate: today(),
    vatRate: state.settings.vatRate,
    items: [],
  });
  clearInvalid();
  state.dirty = false;
  updateStatusChips();
  await refreshSerial();
  render();
  $('fName').focus();
}

/* ---- validation ---- */

function clearInvalid() {
  for (const n of document.querySelectorAll('.invalid')) n.classList.remove('invalid');
}

/**
 * Check before anything is committed to paper. A TVRS form is controlled
 * stationery -- a missing passport number discovered after printing costs a
 * serial, not just a reprint.
 */
function validate() {
  clearInvalid();
  const problems = [];
  const req = [
    ['fName', 'Tourist name'], ['fPassport', 'Passport number'],
    ['fCountry', 'Country'], ['fArrival', 'Date of arrival'],
    ['fInvDate', 'Invoice date'],
  ];
  for (const [id, label] of req) {
    if (!$(id).value.trim()) { $(id).classList.add('invalid'); problems.push(`${label} is required.`); }
  }
  if (!state.serial) {
    problems.push('No serial set. Use "change" beside the serial in the bar below, or ' +
      'set the starting serial in Settings.');
  }
  const p = state.preview;
  if (!p || !p.items.some((i) => i.used)) problems.push('Add at least one item.');
  if (p?.overflows.length) {
    problems.push(`${p.overflows.length} value(s) are wider than their pre-printed boxes.`);
  }
  if (p?.unreachable?.length) {
    problems.push(`${p.unreachable.length} field(s) fall outside the print head's reach.`);
  }
  if (!state.settings.printerName) {
    problems.push('No printer selected. Pick one in Settings, or use "Save PDF" to ' +
      'produce the form as a file instead.');
  }
  return problems;
}

/* ---- font metrics: make the preview match real character advance ---- */

function metricsFor(cpi) {
  if (state.metrics[cpi]) return state.metrics[cpi];
  const probe = el('span');
  probe.style.cssText =
    'position:absolute;visibility:hidden;white-space:pre;font-family:var(--mono);font-size:10mm';
  probe.textContent = 'M'.repeat(10);
  document.body.appendChild(probe);
  const advancePx = probe.getBoundingClientRect().width / 10;
  probe.remove();

  const ruler = el('div');
  ruler.style.cssText = 'position:absolute;visibility:hidden;width:100mm';
  document.body.appendChild(ruler);
  const pxPerMm = ruler.getBoundingClientRect().width / 100;
  ruler.remove();

  const advanceMm = advancePx / pxPerMm;
  state.metrics[cpi] = { fontMm: 10 * ((25.4 / cpi) / advanceMm) };
  return state.metrics[cpi];
}

/* ---- preview ---- */

function drawGuides() {
  const L = state.layout;
  const g = $('guides');
  g.replaceChildren();
  const box = (x, y, w, h, label) => {
    const d = el('div');
    d.style.cssText = `left:${x}mm;top:${y}mm;width:${w}mm;height:${h}mm`;
    if (label) { d.className = 'hdr'; d.textContent = label; d.style.border = '0'; }
    g.appendChild(d);
  };
  const BH = 6.3;
  for (const [name, s] of Object.entries(L.fields)) {
    const x = s.align === 'r' ? s.x - s.w : s.x;
    box(x - 1.5, s.y - 4.6, s.w + 3, BH);
    box(x - 1.5, s.y - 9, 30, 4, name);
  }
  for (const [name, s] of Object.entries(L.columns)) {
    const x = s.align === 'r' ? s.x - s.w : s.x;
    box(x - 1.5, L.itemsTop - 4.6, s.w + 3, L.rows * L.itemPitch);
    box(x - 1.5, L.itemsTop - 9.4, 26, 4, name);
  }
  for (let i = 1; i < L.rows; i++) box(21.5, L.itemsTop - 4.6 + i * L.itemPitch, 195, 0.01);
  for (const [name, s] of Object.entries(L.totals)) {
    const x = s.align === 'r' ? s.x - s.w : s.x;
    box(x - 1.5, s.y - 4.6, s.w + 3, BH);
    box(x - 1.5, s.y - 9, 30, 4, name);
  }
}

/**
 * Show or hide the scan of the blank stationery behind the typed values.
 *
 * With the real form visible the drawn box guides are redundant and just add
 * noise, so they step aside for it.
 */
function applyFormImage(on) {
  $('paper').dataset.form = String(!!on);
  const guides = $('btnGuides');
  if (on && guides.getAttribute('aria-pressed') === 'true') {
    guides.setAttribute('aria-pressed', 'false');
    $('guides').style.display = 'none';
  }
}

function drawReachOverlay() {
  const paper = $('paper');
  paper.querySelectorAll('.reach').forEach((n) => n.remove());
  if ($('btnReach').getAttribute('aria-pressed') !== 'true') return;
  const origin = Number(state.settings.originOffset) || 0;
  const limit = origin + CARRIAGE_MM;
  const sheetW = state.layout.sheet.w;
  if (limit < sheetW) {
    const d = el('div', 'reach');
    d.style.left = `${limit}mm`;
    d.style.width = `${sheetW - limit}mm`;
    d.title = `Beyond the print head's reach (${limit.toFixed(1)} mm)`;
    paper.appendChild(d);
  }
  if (origin > 0) {
    const d = el('div', 'reach');
    d.style.left = '0';
    d.style.width = `${origin}mm`;
    d.title = `Left of the printer's first column (${origin} mm)`;
    paper.appendChild(d);
  }
}

function paintPreview(p) {
  const paper = $('paper');
  paper.querySelectorAll('.fld').forEach((n) => n.remove());
  const over = new Set(p.overflows.map((o) => o.path));
  const ox = Number(state.settings.offsetX) || 0;
  const oy = Number(state.settings.offsetY) || 0;
  for (const f of p.fields) {
    const d = el('div', 'fld' + (f.align === 'r' ? ' r' : '') + (over.has(f.path) ? ' over' : ''));
    d.style.left = `${f.x + ox}mm`;
    d.style.top = `${f.y + oy - 3}mm`;
    d.style.fontSize = `${metricsFor(f.cpi).fontMm}mm`;
    d.textContent = f.text;
    d.title = f.path;
    paper.appendChild(d);
  }
  drawReachOverlay();
}

function updateStatusChips() {
  const s = state.settings;
  const pc = $('hPrinter');
  if (s.printerName) { pc.textContent = s.printerName; pc.className = 'chip ok'; }
  else { pc.textContent = 'No printer'; pc.className = 'chip warn'; }

  const st = $('hStatus');
  if (state.dirty) { st.textContent = 'Unsaved'; st.className = 'chip dirty'; }
  else if (state.lastIssued) { st.textContent = `Issued ${state.lastIssued}`; st.className = 'chip ok'; }
  else { st.textContent = 'Ready'; st.className = 'chip'; }
}

async function render() {
  const data = readEntry();
  let p;
  try {
    p = await ipc(window.tvrs.compute.preview(data));
  } catch (e) { return toast(e.message, 'bad'); }
  state.preview = p;
  applyCapacities();

  p.items.forEach((it, i) => {
    const v = $('vat' + i); const t = $('tot' + i);
    if (v) v.textContent = it.used ? money(it.vat) : '—';
    if (t) t.textContent = it.used ? money(it.total) : '—';
    const tr = document.querySelector(`tr[data-row="${i}"]`);
    if (tr) tr.classList.toggle('filled', it.used);
  });

  $('tValue').textContent = money(p.totals.value);
  $('tVat').textContent = money(p.totals.vat);
  $('tTotal').textContent = money(p.totals.total);

  const e = p.eligibility;
  const flag = $('elig');
  flag.className = 'dock-elig ' + (e.eligible ? 'ok' : 'no');
  flag.replaceChildren();
  if (e.eligible) {
    flag.appendChild(el('span', 't', `Eligible — refund about LKR ${money(e.refund)}`));
    flag.appendChild(el('small', null,
      `${Math.round(e.refundShare * 100)}% of VAT paid, in cash at the airport`));
  } else {
    flag.appendChild(el('span', 't',
      `Not eligible — LKR ${money(e.shortfall)} short`));
    flag.appendChild(el('small', null,
      `Value excluding VAT must reach LKR ${money(e.threshold)}`));
  }

  const warn = $('overflowFlag');
  warn.replaceChildren();
  if (p.overflows.length) {
    const d = el('div', 'flag no');
    d.appendChild(el('span', null,
      'These values are wider than their pre-printed boxes and would print across the rules:'));
    const ul = el('ul');
    for (const o of p.overflows) {
      ul.appendChild(el('li', null,
        `${o.path} — ${o.length} chars (${o.mm} mm) in a box holding ${o.max} (${o.boxMm} mm)`));
    }
    d.appendChild(ul);
    warn.appendChild(d);
  }
  if (p.unreachable?.length) {
    const d = el('div', 'flag warn');
    d.innerHTML = `<b>${p.unreachable.length}</b> field(s) fall outside the print head&rsquo;s ` +
      `8&Prime; travel at the current origin (${state.settings.originOffset} mm). Move the ` +
      `paper left in the tractors until the origin is at least 15 mm.`;
    warn.appendChild(d);
  }

  paintPreview(p);
  updateStatusChips();
}

function fit() {
  const scaler = $('scaler');
  const paper = $('paper');
  if (!scaler.parentElement) return;
  const avail = scaler.parentElement.clientWidth;
  scaler.style.transform = 'scale(1)';
  const natural = paper.getBoundingClientRect().width;
  const s = Math.min(1, avail / (natural || 1));
  scaler.style.transform = `scale(${s})`;
  scaler.style.height = `${paper.offsetHeight * s}px`;
}

/* ========================== issue workflow ========================== */

/**
 * Print and record are ONE action.
 *
 * Keeping them apart lets an operator print a form, get distracted by the
 * customer, and never record the serial -- which silently breaks the audit
 * trail that is the whole reason this app exists. "Print only" stays available
 * for reprints, and records nothing by design.
 */
async function issueInvoice() {
  const problems = validate();
  if (problems.length) {
    const ul = el('ul');
    for (const p of problems) ul.appendChild(el('li', null, p));
    const body = el('div');
    body.appendChild(el('p', null, 'Fix these before printing:'));
    body.appendChild(ul);
    document.querySelector('.invalid')?.focus();
    return dialog('Not ready to print', body);
  }

  const data = readEntry();
  const p = state.preview;
  const body = el('div');
  const c = el('div', 'confirm');
  const line = (k, v, cls) => {
    const d = el('div', cls);
    d.append(el('span', null, k), el('span', null, v));
    c.appendChild(d);
  };
  line('Serial', data.invNo);
  line('Tourist', data.name);
  line('Passport', data.passport);
  line('Items', String(p.items.filter((i) => i.used).length));
  line('VAT', money(p.totals.vat));
  line('Invoice total', money(p.totals.total), 'big');
  body.appendChild(c);
  body.appendChild(el('p', 'hint',
    `Prints to ${state.settings.printerName}, then records serial ${data.invNo} ` +
    'in the register. Make sure the form is loaded and aligned.'));

  dialog('Print and record this invoice?', body, [
    { label: 'Cancel' },
    {
      label: 'Print & record', kind: '', onClick: async () => {
        let receipt;
        try {
          receipt = await ipc(window.tvrs.print.invoice(data));
        } catch (e) {
          return dialog('Printing failed', `${e.message}\n\nNothing was recorded — ` +
            'the serial is still available to use.');
        }
        try {
          await ipc(window.tvrs.register.record({ invNo: data.invNo, status: 'issued', data }));
          state.lastIssued = data.invNo;
          state.dirty = false;
          await refreshSerial();
          updateStatusChips();
          toast(`Printed (${receipt.jobId ? 'job ' + receipt.jobId : receipt.bytes + ' bytes'}) ` +
            `and recorded ${data.invNo}`, 'good');
        } catch (e) {
          // Printed but not recorded: the audit trail is now the problem, so
          // say so loudly rather than showing a passing toast.
          dialog('Printed, but NOT recorded', el('div', 'flag no',
            `The form printed, but the serial could not be recorded: ${e.message}\n\n` +
            'Record it manually from the Register tab so the sequence stays accounted for.'));
        }
      },
    },
  ]);
}

/**
 * PDF output. Deliberately has no printer requirement: it is how the form gets
 * checked when there is no dot matrix attached, and how the shop keeps a
 * digital copy of what was issued.
 */
async function savePdf() {
  const data = readEntry();
  if (!state.preview?.fields.length) {
    return notify('Nothing to save', 'Fill in the invoice first.');
  }
  let r;
  try {
    r = await ipc(window.tvrs.print.pdf({ ...data, guides: true }));
  } catch (e) { return notify('Could not save PDF', e.message); }
  if (r.canceled) return;

  // Offer to record. Without this the register cannot be exercised at all on a
  // machine with no dot matrix attached, and a shop keeping a PDF copy of a
  // real sale still needs the serial accounted for.
  if (!data.invNo) {
    return toast(`PDF saved (${Math.round(r.bytes / 1024)} KB) — no serial, nothing recorded`, 'good');
  }
  const body = el('div');
  body.appendChild(el('p', null,
    `PDF saved (${Math.round(r.bytes / 1024)} KB).`));
  body.appendChild(el('p', 'hint',
    `Record serial ${data.invNo} as issued? Only do this if the form was actually ` +
    'produced for a customer — the register is the audit record.'));
  dialog('PDF saved', body, [
    { label: 'Do not record' },
    {
      label: 'Record as issued', kind: '', onClick: async () => {
        try {
          await ipc(window.tvrs.register.record({ invNo: data.invNo, status: 'issued', data }));
          state.lastIssued = data.invNo;
          state.dirty = false;
          await refreshSerial();
          updateStatusChips();
          toast(`Recorded ${data.invNo}`, 'good');
        } catch (e) {
          notify(e.code === 'DUPLICATE_SERIAL' ? 'Serial already recorded' : 'Could not record',
            e.message);
        }
      },
    },
  ]);
}

async function printOnly() {
  const problems = validate().filter((p) => !/required|at least one item/i.test(p));
  if (problems.length) return notify('Cannot print', problems.join('\n'));
  try {
    const r = await ipc(window.tvrs.print.invoice(readEntry()));
    toast(`Sent ${r.bytes} bytes${r.jobId ? ' as job ' + r.jobId : ''} — nothing recorded`, 'good');
  } catch (e) { notify('Could not print', e.message); }
}

/* ============================== register ============================== */

async function loadRegister() {
  const counts = await ipc(window.tvrs.register.counts());
  const stats = $('regStats');
  stats.replaceChildren();
  for (const [label, v] of [['Recorded', counts.total], ['Issued', counts.issued],
    ['Spoiled', counts.spoiled]]) {
    const d = el('div');
    d.appendChild(el('b', null, String(v || 0)));
    d.appendChild(document.createTextNode(label));
    stats.appendChild(d);
  }

  const gaps = await ipc(window.tvrs.register.gaps());
  const gf = $('gapFlag');
  gf.replaceChildren();
  const withGaps = gaps.filter((g) => g.missing.length);
  if (!gaps.length) {
    gf.appendChild(el('div', 'flag warn', 'Nothing recorded yet.'));
  } else if (!withGaps.length) {
    gf.appendChild(el('div', 'flag ok',
      `Sequence complete — every serial from ${gaps[0].from} to ${gaps[gaps.length - 1].to} accounted for.`));
  } else {
    const d = el('div', 'flag no');
    d.appendChild(el('span', null, 'Serials missing from the sequence:'));
    const ul = el('ul');
    for (const g of withGaps) {
      ul.appendChild(el('li', null,
        `${g.prefix}: ${g.missing.length} missing (${g.missing.slice(0, 12).join(', ')}` +
        `${g.missing.length > 12 ? ', …' : ''})`));
    }
    d.appendChild(ul);
    gf.appendChild(d);
  }

  const rows = await ipc(window.tvrs.register.list({
    q: $('regQ').value.trim(), status: $('regStatus').value,
    from: $('regFrom').value, to: $('regTo').value,
  }));
  const tb = $('regRows');
  tb.replaceChildren();
  if (!rows.length) {
    const tr = el('tr');
    const td = el('td', 'empty', 'No forms recorded yet.');
    td.colSpan = 7;
    tr.appendChild(td);
    return tb.appendChild(tr);
  }
  for (const r of rows) {
    const tr = el('tr', r.status === 'spoiled' ? 'spoiled' : null);
    for (const c of [r.inv_no, r.status, r.inv_date || '—',
      r.status === 'spoiled' ? 'SPOILED' : (r.name || '—'),
      r.passport || '—', r.country || '—']) tr.appendChild(el('td', null, c));
    tr.appendChild(el('td', 'r', money(r.total)));
    tb.appendChild(tr);
  }
}

/* ============================== invoices ============================== */

async function loadInvoices() {
  const rows = await ipc(window.tvrs.register.list({ q: $('invQ').value.trim(), status: 'issued' }));
  const tb = $('invRows');
  tb.replaceChildren();
  const withData = rows.filter((r) => r.invoice);
  if (!withData.length) {
    const tr = el('tr');
    const td = el('td', 'empty', 'No invoices stored yet.');
    td.colSpan = 7;
    tr.appendChild(td);
    return tb.appendChild(tr);
  }
  for (const r of withData) {
    const items = (r.invoice.items || []).filter((i) => i.code || i.desc || i.val);
    const tr = el('tr');
    for (const c of [r.inv_no, r.inv_date || '—', r.name || '—', r.country || '—',
      String(items.length)]) tr.appendChild(el('td', null, c));
    tr.appendChild(el('td', 'r', money(r.total)));

    const td = el('td', 'r');
    const view = el('button', 'link', 'View');
    view.addEventListener('click', () => showInvoice(r));
    const dup = el('button', 'link', 'Duplicate');
    dup.style.marginLeft = '10px';
    dup.addEventListener('click', () => {
      fillEntry({ ...r.invoice, invNo: '', invDate: today() });
      selectView('entry');
      state.dirty = true;
      updateStatusChips();
      refreshSerial();
      toast(`Copied from ${r.inv_no} — check the serial in the bar below`);
    });
    td.append(view, dup);
    tr.appendChild(td);
    tb.appendChild(tr);
  }
}

function showInvoice(r) {
  const d = r.invoice;
  const lines = [
    `Serial      ${r.inv_no}`,
    `Date        ${r.inv_date || '—'}`,
    `Recorded    ${r.issued_at}`,
    '',
    `Tourist     ${d.name || '—'}`,
    `Passport    ${d.passport || '—'}`,
    `Country     ${d.country || '—'}`,
    `Arrival     ${d.arrival || '—'}`,
    `Visit visa  ${d.visa ? 'yes' : 'no'}`,
    '',
    'Items',
    ...(d.items || []).filter((i) => i.code || i.desc || i.val)
      .map((i) => `  ${(i.code || '').padEnd(10)}${(i.desc || '').padEnd(36)}` +
        `${String(i.qty || '').padStart(4)}  ${money(i.val).padStart(14)}`),
    '',
    `VAT rate    ${d.vatRate}%`,
    `Value       ${money(d.totals?.value)}`,
    `VAT         ${money(d.totals?.vat)}`,
    `Total       ${money(d.totals?.total)}`,
  ].join('\n');

  dialog(`Invoice ${r.inv_no}`, lines, [
    { label: 'Close' },
    {
      label: 'Reprint', kind: '', onClick: async () => {
        await ipc(window.tvrs.print.invoice({ ...d, invNo: r.inv_no }));
        toast(`Reprinted ${r.inv_no} — already in the register`, 'good');
      },
    },
  ]);
}

/* ============================== settings ============================== */

async function loadSettings() {
  const s = await ipc(window.tvrs.settings.all());
  state.settings = s;
  state.layout = s.layout;

  // A fresh install has no dealer profile yet -- say so rather than rendering
  // an empty " · TIN " that looks broken.
  const dealer = [s.dealer.name, s.dealer.tin && `TIN ${s.dealer.tin}`]
    .filter(Boolean).join(' · ');
  $('hDealer').textContent = dealer || 'No dealer set — open Settings';
  $('hDealer').style.opacity = dealer ? '' : '0.75';
  $('sDealerName').value = s.dealer.name;
  $('sDealerTin').value = s.dealer.tin;
  $('sPrefix').value = s.serialPrefix || '';
  $('sNextSerial').value = s.nextSerial || '';
  $('sVat').value = s.vatRate;
  $('sThreshold').value = s.threshold;
  $('sRefund').value = Math.round(s.refundShare * 100);
  $('sDraft').checked = !!s.layout.draft;
  $('sDouble').checked = !!s.layout.doubleStrike;
  $('offX').value = s.offsetX;
  $('offY').value = s.offsetY;
  $('offOrigin').value = s.originOffset;
  if (!$('fVat').value) $('fVat').value = s.vatRate;
  $('layoutBox').value = JSON.stringify(s.layout, null, 2);

  const paper = $('paper');
  paper.style.width = `${s.layout.sheet.w}mm`;
  paper.style.height = `${s.layout.sheet.h}mm`;
  $('paperLabel').textContent = `Form preview — ${s.layout.sheet.w} × ${s.layout.sheet.h} mm`;
  $('printerHint').textContent = await ipc(window.tvrs.printers.hint());

  const showForm = s.showFormImage !== false;      // on unless turned off
  $('btnForm').setAttribute('aria-pressed', String(showForm));
  applyFormImage(showForm);
  if (showForm) {
    $('btnGuides').setAttribute('aria-pressed', 'false');
    $('guides').style.display = 'none';
  }
  updateStatusChips();
}

async function loadPrinters() {
  const sel = $('sPrinter');
  const current = state.settings.printerName;
  sel.replaceChildren(el('option', null, '— none selected —'));
  sel.firstChild.value = '';
  try {
    const printers = await ipc(window.tvrs.printers.list());
    for (const p of printers) {
      const o = el('option', null,
        p.driver ? `${p.name}  —  ${p.driver}` : p.name);
      o.value = p.name;
      if (p.name === current) o.selected = true;
      sel.appendChild(o);
    }
    if (!printers.length) {
      const o = el('option', null, '(no printers found on this machine)');
      o.disabled = true;
      sel.appendChild(o);
    }
    state.printers = printers;
    warnAboutDriver();
  } catch (e) {
    const o = el('option', null, `(could not list printers: ${e.message})`);
    o.disabled = true;
    sel.appendChild(o);
  }
}

/**
 * The failure that looks like nothing happening: the spooler accepts the job,
 * the driver renders it, and no ink reaches the paper. Say so before a form is
 * loaded rather than after.
 */
function warnAboutDriver() {
  const out = $('printerResult');
  if (!out) return;
  const chosen = (state.printers || []).find((p) => p.name === state.settings.printerName);
  if (!chosen || chosen.rawCapable !== false) { out.replaceChildren(); return; }
  out.replaceChildren(el('div', 'flag no',
    `"${chosen.name}" uses the ${chosen.driver} driver, which renders pages. It will ` +
    'accept the job and then discard the raw ESC/P, so nothing prints. Add the ' +
    'printer again using the "Generic / Text Only" driver and select that one.'));
}

async function saveSettings(patch) {
  state.settings = await ipc(window.tvrs.settings.update(patch));
  state.layout = state.settings.layout;
  return state.settings;
}

/* ============================== views ============================== */

function selectView(name) {
  for (const b of document.querySelectorAll('nav button')) {
    b.setAttribute('aria-selected', String(b.dataset.view === name));
  }
  for (const v of document.querySelectorAll('.view')) {
    v.dataset.active = String(v.dataset.view === name);
  }
  if (name === 'register') loadRegister().catch((e) => toast(e.message, 'bad'));
  if (name === 'invoices') loadInvoices().catch((e) => toast(e.message, 'bad'));
  if (name === 'settings') loadPrinters().catch(() => {});
  if (name === 'entry') fit();
}

/* ============================== wiring ============================== */

function wire() {
  for (const b of document.querySelectorAll('nav button')) {
    b.addEventListener('click', () => selectView(b.dataset.view));
  }

  $('entryForm').addEventListener('input', (e) => {
    state.dirty = true;
    e.target.classList.remove('invalid');
    render();
  });

  // Enter moves to the next field instead of doing nothing -- this is a
  // keyboard-driven counter tool, not a web form.
  $('entryForm').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return;
    e.preventDefault();
    const inputs = [...$('entryForm').querySelectorAll('input:not([type=checkbox])')];
    const i = inputs.indexOf(e.target);
    (inputs[i + 1] || inputs[0]).focus();
  });

  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'p') { e.preventDefault(); issueInvoice(); }
    else if (mod && e.key.toLowerCase() === 'n') { e.preventDefault(); newInvoice(); }
    else if (mod && '1234'.includes(e.key)) {
      e.preventDefault();
      selectView(['entry', 'register', 'invoices', 'settings'][Number(e.key) - 1]);
    }
  });

  for (const id of ['offX', 'offY', 'offOrigin']) {
    $(id).addEventListener('change', async () => {
      await saveSettings({
        offsetX: parseFloat($('offX').value) || 0,
        offsetY: parseFloat($('offY').value) || 0,
        originOffset: parseFloat($('offOrigin').value) || 0,
      });
      render();
    });
  }

  $('btnForm').addEventListener('click', async (e) => {
    const on = e.target.getAttribute('aria-pressed') === 'true';
    e.target.setAttribute('aria-pressed', String(!on));
    applyFormImage(!on);
    await saveSettings({ showFormImage: !on });
  });

  $('btnGuides').addEventListener('click', (e) => {
    const on = e.target.getAttribute('aria-pressed') === 'true';
    e.target.setAttribute('aria-pressed', String(!on));
    $('guides').style.display = on ? 'none' : 'block';
  });
  $('btnReach').addEventListener('click', (e) => {
    const on = e.target.getAttribute('aria-pressed') === 'true';
    e.target.setAttribute('aria-pressed', String(!on));
    drawReachOverlay();
  });

  $('btnSerial').addEventListener('click', changeSerial);

  $('btnIssue').addEventListener('click', issueInvoice);
  $('btnPdf').addEventListener('click', savePdf);

  // A modal blocks the whole page. Without a way out other than the buttons,
  // clicking the dimmed area does nothing and the app reads as frozen -- which
  // is exactly how it was reported. Backdrop click and Escape both dismiss.
  $('dlg').addEventListener('click', (e) => { if (e.target === $('dlg')) $('dlg').close(); });
  $('btnPrintOnly').addEventListener('click', printOnly);
  $('btnNew').addEventListener('click', () => {
    if (!state.dirty) return newInvoice();
    dialog('Start a new invoice?', 'The current entry has not been recorded.', [
      { label: 'Cancel' },
      { label: 'Keep tourist details', onClick: () => newInvoice({ keepTourist: true }) },
      { label: 'Clear everything', kind: 'danger', onClick: () => newInvoice() },
    ]);
  });

  $('btnCal').addEventListener('click', async () => {
    try {
      await ipc(window.tvrs.print.calibration());
      toast('Calibration sheet sent — measure where the marks land', 'good');
    } catch (e) { notify('Could not print', e.message); }
  });

  $('btnPrn').addEventListener('click', async () => {
    try {
      const r = await ipc(window.tvrs.print.toFile(readEntry()));
      if (!r.canceled) toast(`Wrote ${r.bytes} bytes to ${r.file}`, 'good');
    } catch (e) { notify('Could not save', e.message); }
  });

  for (const id of ['regQ', 'regStatus', 'regFrom', 'regTo']) {
    $(id).addEventListener('input', () => loadRegister().catch(() => {}));
  }
  $('invQ').addEventListener('input', () => loadInvoices().catch(() => {}));

  $('btnCsv').addEventListener('click', async () => {
    const r = await ipc(window.tvrs.register.exportCsv({
      q: $('regQ').value.trim(), status: $('regStatus').value,
      from: $('regFrom').value, to: $('regTo').value,
    }));
    if (!r.canceled) toast(`${r.rows} rows exported`, 'good');
  });

  $('btnSpoil').addEventListener('click', () => {
    const body = el('div');
    body.appendChild(el('p', 'hint',
      'A spoiled form still consumes a controlled serial and must be accounted for at audit.'));
    const input = el('input');
    input.placeholder = 'Serial on the spoiled form';
    body.appendChild(input);
    dialog('Record a spoiled form', body, [
      { label: 'Cancel' },
      {
        label: 'Record as spoiled', kind: 'danger', onClick: async () => {
          const invNo = input.value.trim();
          if (!invNo) throw new Error('Enter the serial from the spoiled form.');
          await ipc(window.tvrs.register.record({ invNo, status: 'spoiled', data: {} }));
          await loadRegister();
          toast(`${invNo} recorded as spoiled`, 'good');
        },
      },
    ]);
    setTimeout(() => input.focus(), 60);
  });

  /* --- settings --- */
  const bindSetting = (id, build) => $(id).addEventListener('change', async () => {
    try { await saveSettings(build()); await loadSettings(); render(); toast('Saved'); }
    catch (e) { toast(e.message, 'bad'); }
  });
  const dealer = () => ({ dealer: { name: $('sDealerName').value, tin: $('sDealerTin').value } });
  bindSetting('sDealerName', dealer);
  bindSetting('sDealerTin', dealer);
  bindSetting('sPrefix', () => ({ serialPrefix: $('sPrefix').value.trim() || null }));
  bindSetting('sNextSerial', () => ({ nextSerial: $('sNextSerial').value.trim() || null }));
  bindSetting('sVat', () => ({ vatRate: parseFloat($('sVat').value) || 0 }));
  bindSetting('sThreshold', () => ({ threshold: parseFloat($('sThreshold').value) || 0 }));
  bindSetting('sRefund', () => ({ refundShare: (parseFloat($('sRefund').value) || 0) / 100 }));
  $('sPrinter').addEventListener('change', async () => {
    await saveSettings({ printerName: $('sPrinter').value || null });
    warnAboutDriver();
    updateStatusChips();
    toast($('sPrinter').value ? `Printer set to ${$('sPrinter').value}` : 'Printer cleared');
  });
  for (const [id, key] of [['sDraft', 'draft'], ['sDouble', 'doubleStrike']]) {
    $(id).addEventListener('change', async () => {
      await saveSettings({ layout: { ...state.layout, [key]: $(id).checked } });
      await loadSettings();
      toast('Saved');
    });
  }
  $('btnRefreshPrinters').addEventListener('click', () => loadPrinters());

  $('btnTestPrint').addEventListener('click', async () => {
    const out = $('printerResult');
    out.replaceChildren(el('div', 'flag warn', 'Sending…'));
    try {
      const r = await ipc(window.tvrs.print.test());
      out.replaceChildren(el('div', 'flag ok',
        `Accepted by ${r.printer}` + (r.jobId ? ` as job ${r.jobId}` : '') +
        (r.written ? ` (${r.written} bytes written)` : '') +
        '. If nothing comes out of the printer, the queue is paused or is not a raw queue.'));
    } catch (e) {
      out.replaceChildren(el('div', 'flag no', e.message));
    }
  });

  $('btnApplyLayout').addEventListener('click', async () => {
    const status = $('layoutStatus');
    status.replaceChildren();
    let parsed;
    try { parsed = JSON.parse($('layoutBox').value); }
    catch (e) { return status.appendChild(el('div', 'flag no', `Not valid JSON — ${e.message}`)); }
    try {
      await saveSettings({ layout: parsed });
      await loadSettings();
      buildItemRows();
      drawGuides();
      await render();
      fit();
      status.appendChild(el('div', 'flag ok', 'Layout applied.'));
    } catch (e) {
      const d = el('div', 'flag no');
      d.appendChild(el('span', null, 'Layout rejected:'));
      const ul = el('ul');
      for (const line of (e.details || [e.message])) ul.appendChild(el('li', null, line));
      d.appendChild(ul);
      status.appendChild(d);
    }
  });

  $('btnResetLayout').addEventListener('click', async () => {
    state.settings = await ipc(window.tvrs.settings.resetLayout());
    await loadSettings();
    buildItemRows();
    drawGuides();
    await render();
    fit();
    toast('Layout reset to defaults');
  });

  window.addEventListener('resize', fit);
}

/* ============================== start ============================== */

(async function start() {
  await loadSettings();
  buildItemRows();
  wire();
  $('fInvDate').value = today();
  drawGuides();
  await render();
  fit();
  loadPrinters().catch(() => {});
  await refreshSerial();
  render();
})();
