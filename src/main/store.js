'use strict';
/* ---------------------------------------------------------------------------
   Persistent store: the serial register and the full record of every invoice.

   TVRS forms are controlled stationery. Every serial issued -- spoiled ones
   included -- has to be accounted for at audit, so this is the one piece of
   state that must survive a restart. The browser prototype held it in memory
   and lost it on tab close.

   One row per serial. The audit-facing columns are indexed; the full invoice
   rides along as a JSON blob so the shop gets a searchable, reprintable
   history without a second store.
--------------------------------------------------------------------------- */

const Database = require('better-sqlite3');
const path = require('node:path');

const SCHEMA_VERSION = 1;

/**
 * Split 'AB1234-C-470386' into a prefix and a numeric tail.
 *
 * The serial is pre-printed and barcoded, and is not a plain integer, so gap
 * detection runs per prefix group over the numeric tail.
 */
function parseSerial(invNo) {
  const s = String(invNo || '').trim();
  const m = s.match(/^(.*?)(\d+)\s*$/);
  if (!m) return { prefix: s, seq: null };
  return { prefix: m[1].replace(/[-\s]+$/, ''), seq: parseInt(m[2], 10) };
}

class Store {
  constructor(file) {
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS register (
        inv_no    TEXT PRIMARY KEY,
        prefix    TEXT NOT NULL,
        seq       INTEGER,
        status    TEXT NOT NULL CHECK (status IN ('issued','spoiled')),
        inv_date  TEXT,
        issued_at TEXT NOT NULL,
        name      TEXT,
        passport  TEXT,
        country   TEXT,
        total     REAL NOT NULL DEFAULT 0,
        invoice   TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_register_seq  ON register(prefix, seq);
      CREATE INDEX IF NOT EXISTS idx_register_date ON register(inv_date);
      CREATE TABLE IF NOT EXISTS settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    const row = this.db.prepare('SELECT version FROM schema_version LIMIT 1').get();
    if (!row) {
      this.db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(SCHEMA_VERSION);
    }
  }

  /* --- settings ----------------------------------------------------------- */

  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return fallback; }
  }

  setSetting(key, value) {
    this.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(key, JSON.stringify(value));
  }

  allSettings() {
    const out = {};
    for (const r of this.db.prepare('SELECT key, value FROM settings').all()) {
      try { out[r.key] = JSON.parse(r.value); } catch { /* skip corrupt row */ }
    }
    return out;
  }

  /* --- register ----------------------------------------------------------- */

  /**
   * Record a serial as consumed. The primary key makes double-recording the
   * same serial an error rather than a silent duplicate -- an audit guarantee
   * the prototype's array push did not have.
   */
  record({ invNo, status = 'issued', invDate, name, passport, country, total = 0, invoice = null }) {
    const { prefix, seq } = parseSerial(invNo);
    const existing = this.get(invNo);
    if (existing) {
      const err = new Error(`Serial ${invNo} is already recorded as ${existing.status}.`);
      err.code = 'DUPLICATE_SERIAL';
      err.existing = existing;
      throw err;
    }
    this.db.prepare(`
      INSERT INTO register (inv_no, prefix, seq, status, inv_date, issued_at,
                            name, passport, country, total, invoice)
      VALUES (@inv_no, @prefix, @seq, @status, @inv_date, @issued_at,
              @name, @passport, @country, @total, @invoice)
    `).run({
      inv_no: String(invNo).trim(),
      prefix,
      seq,
      status,
      inv_date: invDate || null,
      issued_at: new Date().toISOString(),
      name: name || null,
      passport: passport || null,
      country: country || null,
      total: Number(total) || 0,
      invoice: invoice ? JSON.stringify(invoice) : null,
    });
    return this.get(invNo);
  }

  get(invNo) {
    const r = this.db.prepare('SELECT * FROM register WHERE inv_no = ?').get(String(invNo).trim());
    return r ? hydrate(r) : null;
  }

  /**
   * @param {{q?:string, status?:string, from?:string, to?:string, limit?:number}} f
   */
  list(f = {}) {
    const where = [];
    const params = {};
    if (f.status) { where.push('status = @status'); params.status = f.status; }
    if (f.from) { where.push('inv_date >= @from'); params.from = f.from; }
    if (f.to) { where.push('inv_date <= @to'); params.to = f.to; }
    if (f.q) {
      where.push('(inv_no LIKE @q OR name LIKE @q OR passport LIKE @q OR country LIKE @q)');
      params.q = `%${f.q}%`;
    }
    const sql =
      'SELECT * FROM register' +
      (where.length ? ' WHERE ' + where.join(' AND ') : '') +
      ' ORDER BY prefix, seq DESC, issued_at DESC' +
      ' LIMIT @limit';
    params.limit = Math.min(Number(f.limit) || 500, 5000);
    return this.db.prepare(sql).all(params).map(hydrate);
  }

  /** Highest serial recorded in a prefix group -- drives the next-serial suggestion. */
  lastSerial(prefix = null) {
    const sql = prefix
      ? 'SELECT * FROM register WHERE prefix = ? AND seq IS NOT NULL ORDER BY seq DESC LIMIT 1'
      : 'SELECT * FROM register WHERE seq IS NOT NULL ORDER BY issued_at DESC LIMIT 1';
    const r = prefix ? this.db.prepare(sql).get(prefix) : this.db.prepare(sql).get();
    return r ? hydrate(r) : null;
  }

  /**
   * Suggest the next serial: last recorded + 1, padded to the same width.
   * The serial is pre-printed, so this is a keystroke saver the operator can
   * overwrite -- never an assignment.
   */
  suggestNext(prefix = null) {
    const last = this.lastSerial(prefix);
    if (!last || last.seq == null) return null;
    const { seq } = parseSerial(last.inv_no);
    const tail = String(last.inv_no).match(/(\d+)\s*$/)[1];
    const next = String(seq + 1).padStart(tail.length, '0');
    return last.inv_no.slice(0, last.inv_no.length - tail.length) + next;
  }

  /**
   * Missing serials between the lowest and highest recorded in each prefix
   * group. This is the actual audit question -- "can you account for every
   * form in the book?" -- and the prototype could not answer it at all.
   */
  gaps() {
    const groups = this.db.prepare(`
      SELECT prefix, MIN(seq) AS lo, MAX(seq) AS hi, COUNT(*) AS n
      FROM register WHERE seq IS NOT NULL GROUP BY prefix
    `).all();

    const out = [];
    for (const g of groups) {
      const present = new Set(
        this.db.prepare('SELECT seq FROM register WHERE prefix = ? AND seq IS NOT NULL')
          .all(g.prefix).map((r) => r.seq)
      );
      const missing = [];
      for (let s = g.lo; s <= g.hi; s++) if (!present.has(s)) missing.push(s);
      out.push({
        prefix: g.prefix,
        from: g.lo,
        to: g.hi,
        recorded: g.n,
        expected: g.hi - g.lo + 1,
        missing,
      });
    }
    return out;
  }

  counts() {
    return this.db.prepare(`
      SELECT
        COUNT(*)                                        AS total,
        SUM(CASE WHEN status = 'issued'  THEN 1 ELSE 0 END) AS issued,
        SUM(CASE WHEN status = 'spoiled' THEN 1 ELSE 0 END) AS spoiled
      FROM register
    `).get();
  }

  /** CSV for the audit-facing register. */
  exportCsv(filter = {}) {
    const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const head = ['Invoice No', 'Status', 'Invoice Date', 'Recorded At',
      'Tourist', 'Passport', 'Country', 'Total LKR'];
    const rows = this.list({ ...filter, limit: 5000 }).map((r) => [
      r.inv_no, r.status, r.inv_date, r.issued_at,
      r.status === 'spoiled' ? 'SPOILED' : r.name, r.passport, r.country,
      r.total.toFixed(2),
    ]);
    return [head, ...rows].map((r) => r.map(esc).join(',')).join('\r\n');
  }

  close() { this.db.close(); }
}

function hydrate(r) {
  let invoice = null;
  if (r.invoice) { try { invoice = JSON.parse(r.invoice); } catch { invoice = null; } }
  return { ...r, invoice };
}

module.exports = { Store, parseSerial, SCHEMA_VERSION };
