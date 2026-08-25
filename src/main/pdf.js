'use strict';
/* ---------------------------------------------------------------------------
   PDF output.

   The dot matrix is the real target, but a PDF matters for two reasons:
   the shop wants a digital file copy of what was issued, and anyone testing
   the app without an LQ-310 attached has no other way to see the output.

   It renders the SAME field set that is handed to the ESC/P generator, at the
   same millimetre coordinates on a sheet the same size as the stationery, so
   what the PDF shows is what the printer would strike. The pre-printed box
   outlines are drawn optionally, so alignment can be checked on blank paper
   where there is no pre-printed form to hold up to the light.
--------------------------------------------------------------------------- */

const { BrowserWindow } = require('electron');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const MM_PER_IN = 25.4;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/**
 * Build a standalone HTML page positioning every field in millimetres.
 *
 * Character advance is forced to the exact pitch with a per-field scaleX:
 * the page measures its own natural width, then squeezes to the width the
 * printer would occupy. Without that the PDF drifts from the paper by a few
 * millimetres across a long field, which defeats the point.
 */
function formHtml(fields, layout, opts = {}) {
  const { offsetX = 0, offsetY = 0, guides = true } = opts;
  const sheet = layout.sheet;

  const guideBoxes = [];
  if (guides) {
    const add = (x, y, w, h, label) => guideBoxes.push(
      `<div class="g" style="left:${x}mm;top:${y}mm;width:${w}mm;height:${h}mm"></div>` +
      (label ? `<div class="gl" style="left:${x}mm;top:${(y - 3.6).toFixed(2)}mm">${esc(label)}</div>` : ''));
    for (const [n, s] of Object.entries(layout.fields || {})) {
      add(s.align === 'r' ? s.x - s.w : s.x, s.y - 4.6, s.w, 6.3, n);
    }
    for (const [n, s] of Object.entries(layout.columns || {})) {
      add(s.align === 'r' ? s.x - s.w : s.x, layout.itemsTop - 4.6, s.w,
        layout.rows * layout.itemPitch, n);
    }
    for (const [n, s] of Object.entries(layout.totals || {})) {
      add(s.align === 'r' ? s.x - s.w : s.x, s.y - 4.6, s.w, 6.3, n);
    }
  }

  const els = fields.map((f, i) => {
    const cw = MM_PER_IN / f.cpi;
    const widthMm = f.text.length * cw;
    const left = f.align === 'r' ? (f.x + offsetX) - widthMm : (f.x + offsetX);
    return `<div class="f" id="f${i}" data-w="${widthMm.toFixed(3)}" ` +
      `style="left:${left.toFixed(3)}mm;top:${(f.y + offsetY - 3.1).toFixed(3)}mm;` +
      `font-size:${(cw / 0.6).toFixed(3)}mm">${esc(f.text)}</div>`;
  }).join('\n');

  return `<!doctype html><meta charset="utf-8"><style>
  @page { size: ${sheet.w}mm ${sheet.h}mm; margin: 0 }
  *{box-sizing:border-box}
  html,body{margin:0;padding:0;background:#fff}
  .sheet{position:relative;width:${sheet.w}mm;height:${sheet.h}mm;overflow:hidden}
  .f{position:absolute;font-family:"Courier New",Courier,monospace;color:#000;
     white-space:pre;line-height:1;transform-origin:left center}
  .g{position:absolute;border:0.28mm solid #b9aa93}
  .gl{position:absolute;font-family:Helvetica,Arial,sans-serif;font-size:2.1mm;color:#b9aa93}
  </style>
  <div class="sheet">${guideBoxes.join('')}${els}</div>
  <script>
  // Force each field to exactly the width the print head would occupy.
  for (const n of document.querySelectorAll('.f')) {
    const targetMm = parseFloat(n.dataset.w);
    if (!targetMm) continue;
    const probe = document.createElement('div');
    probe.style.cssText = 'position:absolute;visibility:hidden;width:100mm';
    document.body.appendChild(probe);
    const pxPerMm = probe.getBoundingClientRect().width / 100;
    probe.remove();
    const naturalMm = n.getBoundingClientRect().width / pxPerMm;
    if (naturalMm > 0) n.style.transform = 'scaleX(' + (targetMm / naturalMm) + ')';
  }
  document.title = 'ready';
  <\/script>`;
}

/**
 * Render the form to a PDF file.
 * @returns {Promise<number>} bytes written
 */
async function writePdf(file, fields, layout, opts = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tvrs-pdf-'));
  const src = path.join(dir, 'form.html');
  await fs.writeFile(src, formHtml(fields, layout, opts), 'utf8');

  // A plain hidden window, NOT an offscreen one: offscreen rendering plus
  // destroy() crashes the process here, taking the app down after the PDF is
  // written but before anything can report success.
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 800,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  try {
    await win.loadFile(src);
    // Let the width-correction script settle before capturing.
    await new Promise((r) => setTimeout(r, 250));
    const pdf = await win.webContents.printToPDF({
      pageSize: { width: layout.sheet.w / MM_PER_IN, height: layout.sheet.h / MM_PER_IN },
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      printBackground: true,
      preferCSSPageSize: true,
    });
    await fs.writeFile(file, pdf);
    return pdf.length;
  } finally {
    win.destroy();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { writePdf, formHtml };
