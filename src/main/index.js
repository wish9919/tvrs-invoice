'use strict';
/* ---------------------------------------------------------------------------
   Main process: window, storage, printing, IPC.
--------------------------------------------------------------------------- */

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');

const { Store } = require('./store');
const { Settings } = require('./settings');
const printing = require('./printing');
const { writePdf } = require('./pdf');
const { escp, calibrationSheet } = require('../shared/escp');
const { buildFields, findOverflows, eligibility, money, amountInWords } = require('../shared/fields');
const { checkCarriage } = require('../shared/layout');

let store;
let settings;
let win;

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: 'TVRS Invoice',
    backgroundColor: '#EFEBE3',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // External links open in the real browser, never in the app frame.
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(() => {
  const file = path.join(app.getPath('userData'), 'tvrs-register.db');
  store = new Store(file);
  settings = new Settings(store);
  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  // Do NOT close the store here. On macOS the app stays alive with no windows
  // and can be reopened from the dock -- closing the database would leave every
  // IPC call failing against a dead connection in the reopened window.
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  if (store) { store.close(); store = null; }
});

/* --- shared assembly ------------------------------------------------------ */

/**
 * Turn entry data into everything both the preview and the printer need.
 * One code path, so the preview cannot drift from what is actually printed.
 */
function assemble(data) {
  const s = settings.all();
  const layout = s.layout;
  const built = buildFields({ ...data, vatRate: data.vatRate ?? s.vatRate }, layout);
  return {
    ...built,
    layout,
    settings: s,
    overflows: findOverflows(built.fields),
    eligibility: eligibility(built.totals, {
      threshold: s.threshold,
      refundShare: s.refundShare,
    }),
    words: built.totals.total > 0 ? amountInWords(built.totals.total) : '',
    unreachable: checkCarriage(layout, s.originOffset),
  };
}

function bytesFor(data) {
  const a = assemble(data);
  const L = a.layout;
  const s = a.settings;
  return {
    assembled: a,
    bytes: escp(a.fields, {
      offsetX: s.offsetX,
      offsetY: s.offsetY,
      draft: L.draft,
      doubleStrike: L.doubleStrike,
      pageLengthLines: L.pageLengthLines,
      baselineNudge: L.baselineNudge,
    }),
  };
}

/* --- IPC ------------------------------------------------------------------ */

/** Wrap a handler so thrown errors reach the renderer as structured results. */
const handle = (channel, fn) => {
  ipcMain.handle(channel, async (_evt, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (e) {
      return { ok: false, error: e.message, code: e.code || null, details: e.errors || null };
    }
  });
};

function registerIpc() {
  handle('settings:all', () => settings.all());
  handle('settings:update', (patch) => settings.update(patch));
  handle('settings:resetLayout', () => settings.resetLayout());

  handle('printers:list', () => printing.listPrinters());
  handle('printers:hint', () => printing.setupHint());

  handle('compute:preview', (data) => {
    const a = assemble(data);
    // The renderer only needs display data, not the settings blob.
    return {
      fields: a.fields,
      items: a.items,
      totals: a.totals,
      overflows: a.overflows,
      eligibility: a.eligibility,
      words: a.words,
      unreachable: a.unreachable,
      layout: a.layout,
    };
  });

  handle('print:invoice', async (data) => {
    const s = settings.all();
    const { bytes, assembled } = bytesFor(data);
    if (!assembled.fields.length) throw new Error('Nothing to print -- the form is empty.');
    if (assembled.overflows.length) {
      const list = assembled.overflows
        .map((o) => `  ${o.path}: ${o.length} characters, box holds ${o.max}`)
        .join('\n');
      throw new Error(
        'These values are wider than their pre-printed boxes and would print ' +
        `across the box rules:\n${list}\n\nShorten them, or widen the box in Settings.`
      );
    }
    return printing.printRaw(s.printerName, bytes, `TVRS ${data.invNo || ''}`.trim());
  });

  handle('print:test', async () => {
    const s = settings.all();
    return printing.printRaw(s.printerName, printing.testPattern(), 'TVRS Printer Test');
  });

  handle('print:calibration', async () => {
    const s = settings.all();
    await printing.printRaw(s.printerName, calibrationSheet(), 'TVRS Calibration');
    return { ok: true };
  });

  handle('print:toFile', async (data) => {
    const { bytes } = bytesFor(data);
    const name = `tvrs-${String(data.invNo || 'draft').replace(/[^\w-]/g, '')}.prn`;
    const res = await dialog.showSaveDialog(win, {
      title: 'Save raw print stream',
      defaultPath: name,
      filters: [{ name: 'Printer stream', extensions: ['prn'] }],
    });
    if (res.canceled) return { canceled: true };
    await printing.printToFile(res.filePath, bytes);
    return { file: res.filePath, bytes: bytes.length };
  });

  handle('print:pdf', async (data) => {
    const s = settings.all();
    const a = assemble(data);
    if (!a.fields.length) throw new Error('Nothing to save -- the form is empty.');
    const name = `tvrs-${String(data.invNo || 'draft').replace(/[^\w-]/g, '') || 'draft'}.pdf`;
    const res = await dialog.showSaveDialog(win, {
      title: 'Save invoice as PDF',
      defaultPath: name,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (res.canceled) return { canceled: true };
    const bytes = await writePdf(res.filePath, a.fields, a.layout, {
      offsetX: s.offsetX, offsetY: s.offsetY, guides: data.guides !== false,
    });
    return { file: res.filePath, bytes };
  });

  handle('register:record', (row) => {
    const a = assemble(row.data || {});
    return store.record({
      invNo: row.invNo,
      status: row.status || 'issued',
      invDate: row.data?.invDate || null,
      name: row.data?.name || null,
      passport: row.data?.passport || null,
      country: row.data?.country || null,
      total: a.totals.total,
      invoice: row.status === 'spoiled' ? null : { ...row.data, totals: a.totals },
    });
  });

  handle('register:list', (filter) => store.list(filter || {}));
  handle('register:get', (invNo) => store.get(invNo));
  handle('register:gaps', () => store.gaps());
  handle('register:counts', () => store.counts());
  handle('register:suggestNext', (prefix) =>
    store.suggestNext(prefix || settings.get('serialPrefix')));

  handle('register:exportCsv', async (filter) => {
    const csv = store.exportCsv(filter || {});
    const stamp = new Date().toISOString().slice(0, 10);
    const res = await dialog.showSaveDialog(win, {
      title: 'Export serial register',
      defaultPath: `tvrs-register-${stamp}.csv`,
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    });
    if (res.canceled) return { canceled: true };
    await fs.writeFile(res.filePath, csv, 'utf8');
    return { file: res.filePath, rows: csv.split('\r\n').length - 1 };
  });
}

module.exports = { assemble };
