# TVRS Invoice — desktop app handoff

Context for whoever picks this up next. Read this before changing anything in
`src/shared/` or `src/shared/layout.js` — several of the numbers in there look
arbitrary and are not.

## What this is

A counter tool for a Colombo gem & jewellery shop. They issue TVRS (Tourist VAT
Refund Scheme) invoices on pre-printed 3-part continuous stationery, on an Epson
LQ-310 dot matrix printer. The operator types the values, the app prints them
into the pre-printed boxes at exact millimetre positions, and every serial
issued is recorded for audit.

It replaces a browser prototype that could not persist the serial register and
could not talk to a printer directly.

## Running it

```bash
npm install
npm start          # Electron app
npm test           # 79 tests, no printer or Electron needed
npm run dist:win   # Windows NSIS installer  (cross-builds from macOS, see below)
npm run dist:mac   # macOS DMG
```

Node 24, Electron 43. There is no build step — the renderer is plain HTML/CSS/JS
loaded straight from `src/renderer/`.

### First run

The app ships with **no shop details** — this repo is public, so the dealer
profile and serial are blank by design. On first launch, open **Settings** and
fill in:

| Field | What it is |
| --- | --- |
| Dealer name, TIN | Pre-printed on the stationery. Shown in the header so the operator can confirm the right book is loaded. Never printed onto the form. |
| Serial prefix | The book currently in the printer, e.g. `AB1234-C`. |
| Next serial | The serial pre-printed on the next blank form. The app advances it after each one recorded. |
| Printer | See the printing section below — the driver matters more than the printer. |
| VAT rate, threshold, refund share | Currently 18%, LKR 50,000 and 80%. All three are printed in the form's own footer. |

`src/renderer/form.jpg` is a scan of the real stationery with the dealer name,
TIN, serial and barcode blanked out. The boxes and rules are intact, which is
all the layout and the preview background need.

## Layout

```
src/
  shared/     escp.js  fields.js  layout.js      pure, loaded by BOTH processes
  main/       index.js store.js printing.js pdf.js settings.js preload.js
  renderer/   index.html app.js styles.css form.jpg
test/         79 tests over the shared logic, the store, and printing
```

**`src/shared/` is load-bearing and must stay shared.** `buildFields()` produces
the positioned field set; the renderer draws the preview from it and the main
process hands the *same array* to the ESC/P generator. Nothing is positioned
twice, so the preview cannot drift from what the printer strikes. If you find
yourself duplicating any of that into the renderer, stop.

## Decisions already made — don't re-litigate

**Printing is text-mode ESC/P, not a rendered page.** A raw byte stream to the
spooler. This is what makes it fast (~500 bytes, ~2 s) and hits hard enough for
ply 3 of the carbon. `src/shared/escp.js` is the generator: `ESC @` reset,
`ESC 2` line spacing, `ESC C` page length, `ESC x` draft, `ESC G` double-strike,
`ESC $` absolute horizontal in 1/60", `ESC J` fine vertical feed in 1/180",
`CR` (never `CR LF`) between field groups, `FF` to eject.

`ESC J` only feeds **forward**. Fields are sorted by `y` so targets are
monotonic; there is an invariant guard that throws rather than clamping if that
ever stops being true, because the failure mode is ink in the wrong box on a
controlled serial.

**Field positions are data, not code.** A JSON layout in `src/shared/layout.js`,
editable from the Settings screen at runtime. IRD revises the stationery
periodically, and this shop will not be the last one.

**No native modules beyond SQLite, and no `electron-rebuild`.** The original
plan called for the `printer` npm package — it is an unmaintained node-gyp addon
and was dropped. Windows goes through PowerShell P/Invoke into `winspool.drv`
with datatype `RAW`; macOS uses `lp -o raw`. Both are in `src/main/printing.js`.

**The serial register matters more than the printing.** TVRS forms are
controlled stationery; every serial, spoiled ones included, must be accounted
for at audit. SQLite (`better-sqlite3`) in `app.getPath('userData')`, one row per
serial, full invoice as a JSON blob on the row. `inv_no` is the primary key, so
recording the same serial twice is an error rather than a silent duplicate.

## Corrections made during the build — these cost time, don't repeat them

**Item row pitch is 6.40 mm, not 7.67 mm.** The original handoff quoted a "4.6 cm"
table body from an annotated photo. That measurement spanned the header bar and
the Total row as well. Measured off the flat scan, six item rows sit across
38.4 mm at 6.40 mm pitch. (The browser prototype's original 6.2 mm was closer
than the "correction".)

**The table is not centred on the sheet.** Columns measured at
19.3 | 41.8 | 118.1 | 128.7 | 158.7 | 184.2 | 213.5 mm. An assumed-centred table
put the left edge at 23 mm and the right at ~218 mm; both were wrong.

**The carriage-reach warning was withdrawn.** With the right edge at 213.5 mm
(not 218), the conventional tractor position — printer column 0 about 12.7 mm
from the paper edge — reaches everything on an 80-column (8", 203.2 mm) LQ-310.
`checkCarriage()` still enforces it and tests pin both the pass at 12.7 mm and
the failure at 5 mm.

**Per-field CPI is required, not a nicety.** The prototype printed everything at
one global 10 CPI. `1,234,567.89` is 12 characters = 30.5 mm at 10 CPI and does
not fit the 29 mm Total box; the Description column holds 34 characters at
12 CPI, not the 44 the prototype allowed. Every field spec carries `w` (measured
box width) and `cpi`, `findOverflows()` catches anything too wide, and the entry
form blocks printing rather than striking across a box rule.

**`better-sqlite3` v13 needs no rebuild.** It ships N-API prebuilds inside the
npm package and picks one by platform at runtime. N-API is ABI-stable across Node
and Electron, so `npmRebuild: false` and the **Windows installer cross-builds
from a Mac**. Two packaging traps found the hard way, both of which fail only on
the target machine:
- electron-builder's `${platform}` macro resolves to the **host**, not the
  target — it shipped the macOS binary inside the Windows app.
- Exclude-then-re-include does **not** resurrect a file — `!prebuilds/*` followed
  by an explicit re-include shipped no binary at all.
Use pure exclusions per target (see `electron-builder.yml`) and verify with
`file` that the shipped `.node` is the right architecture.

## Verified vs. not

Verified: 79 tests pass; the ESC/P byte stream decodes correctly (positions,
per-field pitch switches, forward-only feeds, trailing FF); the packaged app
launches and opens its database on macOS; the PDF is exactly 684×396 pt
(9.5"×5.5"); all four screens work end-to-end driven through real IPC; the
Windows package carries the right `win32-x64.node`.

**Not verified: anything involving a physical printer, and the Windows app has
never been executed on Windows.** There was no printer and no Windows machine
available during the build. Treat the first real print as an experiment.

## The open print issue

The shop reported "selected a printer, pressed print, nothing came out", with no
error dialog. Two fixes went in, neither confirmed:

1. The spooler script now runs via PowerShell `-EncodedCommand` rather than
   `-File`. Script *files* are subject to execution policy, which a domain
   policy can enforce even against `-ExecutionPolicy Bypass`.
2. **The more likely cause.** The app now reads each printer's driver name and
   warns when it is a rendering driver. A rendering driver accepts a RAW job,
   renders it, and no ESC/P reaches the head — the spooler reports success and
   nothing prints. Counter-intuitively **the Epson LQ-310's own ESC/P2 driver is
   the wrong choice**; the printer must be installed as **Generic / Text Only**.

The app no longer reports success it has not verified: Windows must return the
written byte count and macOS a CUPS job id, or it raises the real error.

**Start here:** Settings → *Send a test print*. A red driver warning means it is
the driver; an error message finally gives the real text; "accepted as job N"
with no paper means the queue is paused or offline.

## Still open

- **Calibration has never been run on real stationery.** Coordinates come from
  measuring the scan; scan measurement gets you close, the physical printer gets
  you exact. Print the calibration sheet (Settings → Calibration), measure where
  the marks land, enter the global x/y shift. Do this before any live invoice.
- **The amount-in-words line overlaps the pre-printed barcode** on the real form
  around x = 72–130 mm. Placed at y = 117.4 mm, x = 72 mm; may need moving once
  someone sees it on paper.
- **The macOS build is signed with an Apple *Development* certificate**, which
  runs only on the machine that built it. Shipping it needs a Developer ID
  certificate plus notarisation. The Windows installer is unsigned — SmartScreen
  shows "More info → Run anyway".
- **Auto-update is not wired.** Nothing blocks `electron-updater` later; version
  comes from `app.getVersion()` and there are no hardcoded install paths.
- **The register is keyed to a serial the operator no longer types.** The shop
  asked for the invoice-number field to be removed since it is pre-printed, so
  the app derives it: a starting serial in Settings, auto-advanced after each
  form, shown read-only in the bottom bar with a "change" link for skipped forms.
  Gap detection and duplicate protection depend on it staying accurate.
- **Ambiguity never resolved:** the shop said "only total would be adjustable".
  It may mean typing line totals directly instead of deriving them from
  Value + VAT, or not filling the separate "Invoice Value" box. Ask before
  changing what gets printed.

## Reference

- `src/renderer/form.jpg` — flat scan of the blank stationery, 1306×748 px over
  the 241.3×139.7 mm sheet. It doubles as the preview background (toggleable)
  and is where every coordinate in `layout.js` was measured from. Rules were
  located by collapsing the scan to a 1 px strip and reading the dark bands.
  The dealer name, TIN, serial and barcode are blanked out because this repo is
  public; the geometry is untouched, so measurements still hold.
- Threshold LKR 50,000 and the 80% VAT refund share are printed in the form's
  own footer; both live in Settings because IRD revises them.
- Dealer name, TIN and the invoice serial are **pre-printed on the paper**. The
  app must never print them — there are tests asserting it does not.
- Serial numbers throughout the code and tests (`AB1234-C-…`) are placeholders.
  The real book uses a different prefix; set it in Settings.
