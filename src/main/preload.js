'use strict';
/* Context-isolated bridge. The renderer gets a narrow, named API -- never the
   store, the filesystem or child_process. */

const { contextBridge, ipcRenderer } = require('electron');

const call = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('tvrs', {
  settings: {
    all: () => call('settings:all'),
    update: (patch) => call('settings:update', patch),
    resetLayout: () => call('settings:resetLayout'),
  },
  printers: {
    list: () => call('printers:list'),
    hint: () => call('printers:hint'),
  },
  print: {
    invoice: (payload) => call('print:invoice', payload),
    calibration: () => call('print:calibration'),
    test: () => call('print:test'),
    toFile: (payload) => call('print:toFile', payload),
    pdf: (payload) => call('print:pdf', payload),
  },
  register: {
    record: (row) => call('register:record', row),
    list: (filter) => call('register:list', filter),
    get: (invNo) => call('register:get', invNo),
    gaps: () => call('register:gaps'),
    counts: () => call('register:counts'),
    suggestNext: (prefix) => call('register:suggestNext', prefix),
    exportCsv: (filter) => call('register:exportCsv', filter),
  },
  compute: {
    preview: (payload) => call('compute:preview', payload),
  },
});
