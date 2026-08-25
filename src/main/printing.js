'use strict';
/* ---------------------------------------------------------------------------
   Raw byte delivery to a dot matrix printer, with no native modules.

   The handoff proposed the `printer` npm package. That is an unmaintained
   node-gyp addon which has to be rebuilt against every Electron ABI and is a
   standing risk to the installer build. Both platforms already expose a clean
   path to the raw spooler, so nothing native is needed:

     Windows  PowerShell + P/Invoke into winspool.drv, sending with datatype
              RAW. No printer share and no admin rights required.
     macOS    lp -o raw. The queue must be added as raw/Generic, otherwise
              CUPS renders the stream as graphics and both the speed and the
              impact are lost.

   The printer name is always passed out of band -- via an environment
   variable on Windows, as an argv element on macOS -- and never interpolated
   into a shell string.
--------------------------------------------------------------------------- */

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const isWindows = () => process.platform === 'win32';

/* --- the Windows spooler script ------------------------------------------- */

const PS_RAW_PRINT = `
$ErrorActionPreference = 'Stop'
trap { Write-Output ("ERROR " + $_.Exception.Message); exit 1 }
$src = @'
using System;
using System.Runtime.InteropServices;
public class TvrsRawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DOCINFO {
    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
  }
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool OpenPrinter(string src, out IntPtr h, IntPtr pd);
  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool ClosePrinter(IntPtr h);
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool StartDocPrinter(IntPtr h, int level,
    [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFO di);
  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool EndDocPrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool StartPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool EndPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool WritePrinter(IntPtr h, IntPtr buf, int count, out int written);

  public static void Send(string printer, byte[] bytes, string docName) {
    IntPtr h;
    if (!OpenPrinter(printer, out h, IntPtr.Zero))
      throw new Exception("Could not open printer '" + printer + "' (error " +
        Marshal.GetLastWin32Error() + ")");
    try {
      DOCINFO di = new DOCINFO();
      di.pDocName = docName;
      di.pDataType = "RAW";
      if (!StartDocPrinter(h, 1, di))
        throw new Exception("StartDocPrinter failed (" + Marshal.GetLastWin32Error() + ")");
      try {
        if (!StartPagePrinter(h))
          throw new Exception("StartPagePrinter failed (" + Marshal.GetLastWin32Error() + ")");
        IntPtr p = Marshal.AllocCoTaskMem(bytes.Length);
        try {
          Marshal.Copy(bytes, 0, p, bytes.Length);
          int written;
          if (!WritePrinter(h, p, bytes.Length, out written))
            throw new Exception("WritePrinter failed (" + Marshal.GetLastWin32Error() + ")");
          if (written != bytes.Length)
            throw new Exception("Short write: " + written + " of " + bytes.Length + " bytes");
        } finally { Marshal.FreeCoTaskMem(p); }
        EndPagePrinter(h);
      } finally { EndDocPrinter(h); }
    } finally { ClosePrinter(h); }
  }
}
'@
Add-Type -TypeDefinition $src -Language CSharp

# Read as bytes. Binary must never travel through the PowerShell pipeline or
# stdin -- the encoding layer mangles it.
if (-not $env:TVRS_PRINTER) { Write-Output 'ERROR no printer name supplied'; exit 1 }
$bytes = [System.IO.File]::ReadAllBytes($env:TVRS_DATA)
[TvrsRawPrinter]::Send($env:TVRS_PRINTER, $bytes, $env:TVRS_DOCNAME)
Write-Output ("SENT " + $bytes.Length)
`;

/* --- process helpers ------------------------------------------------------ */

function run(cmd, args, { input = null, env = null, timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: env ? { ...process.env, ...env } : process.env,
      windowsHide: true,
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${cmd} timed out after ${timeout} ms`));
    }, timeout);

    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(err.trim() || out.trim() || `${cmd} exited with code ${code}`));
    });

    if (input) { child.stdin.write(input); }
    child.stdin.end();
  });
}

/* --- enumeration ---------------------------------------------------------- */

/** Parse `lpstat -e` / `lpstat -p` output into printer names. */
function parseLpstat(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const names = lines.map((l) => {
    const m = l.match(/^printer\s+(\S+)/);
    return m ? m[1] : (l.includes(' ') ? null : l);
  }).filter(Boolean);
  return [...new Set(names)];
}

/**
 * A driver that renders (an inkjet driver, a PDF writer, a vendor GDI driver)
 * will accept a RAW job and then quietly discard or mangle the ESC/P bytes:
 * the spooler reports success and nothing comes out of the printer. Only a
 * text-only / raw driver passes the stream through untouched.
 */
const TEXT_DRIVER = /generic\s*\/?\s*text|text only|raw/i;

/** Whether a Windows driver name passes bytes through untouched. */
const isRawCapableDriver = (driver) => TEXT_DRIVER.test(String(driver || ''));

async function listPrinters() {
  try {
    if (isWindows()) {
      // Ask for the driver too, so a queue that will silently eat the job can
      // be flagged before a form is wasted on it.
      const out = await run('powershell', [
        '-NoProfile', '-NonInteractive', '-Command',
        'Get-Printer | ForEach-Object { $_.Name + "\t" + $_.DriverName }',
      ]);
      return out.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
        const [name, driver = ''] = l.split('\t');
        return { name, driver, rawCapable: isRawCapableDriver(driver) };
      });
    }
    const out = await run('lpstat', ['-e']).catch(() => run('lpstat', ['-p']));
    // CUPS does not expose the driver this cheaply; treat it as unknown.
    return parseLpstat(out).map((name) => ({ name, driver: '', rawCapable: null }));
  } catch (e) {
    const err = new Error(`Could not list printers: ${e.message}`);
    err.cause = e;
    throw err;
  }
}

/* --- delivery ------------------------------------------------------------- */

async function tempFile(prefix, bytes) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tvrs-'));
  const file = path.join(dir, `${prefix}-${crypto.randomBytes(4).toString('hex')}.prn`);
  await fs.writeFile(file, Buffer.from(bytes));
  return { dir, file };
}

async function sendWindows(printerName, bytes, docName) {
  const data = await tempFile('job', bytes);
  try {
    // -EncodedCommand, not -File. Script *files* are subject to PowerShell's
    // execution policy, which a machine or domain policy can enforce even
    // against -ExecutionPolicy Bypass; an encoded command is not a file and so
    // is not blocked. This was the most likely reason a job silently failed to
    // reach the spooler on a managed Windows box.
    const encoded = Buffer.from(PS_RAW_PRINT, 'utf16le').toString('base64');
    const out = await run('powershell', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', encoded,
    ], {
      env: { TVRS_DATA: data.file, TVRS_PRINTER: printerName, TVRS_DOCNAME: docName },
    });
    // The script prints "SENT <n>" only after WritePrinter reports the full
    // byte count, so its absence means the spooler did not take the job.
    const m = /SENT (\d+)/.exec(out || '');
    if (!m) {
      throw new Error(
        `The printer "${printerName}" accepted no job. Windows said: ${out || '(nothing)'}`
      );
    }
    return { written: Number(m[1]), detail: (out || '').trim() };
  } finally {
    await fs.rm(data.dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Send to a CUPS queue.
 *
 * `lp` exiting 0 is not proof the job was accepted -- it prints a "request id
 * is <queue>-<n>" line when the job actually enters the spooler, so that line
 * is the receipt. Without it, treat the send as failed rather than telling the
 * operator it printed.
 */
async function sendMac(printerName, bytes, docName) {
  const args = ['-d', printerName, '-o', 'raw', '-t', docName];
  let out;
  try {
    out = await run('lp', args, { input: Buffer.from(bytes) });
  } catch (e) {
    // Newer CUPS builds can reject the raw filter outright; retry by naming
    // the document format explicitly before giving up.
    if (/raw|document-format|unsupported/i.test(e.message)) {
      out = await run('lp', ['-d', printerName, '-t', docName,
        '-o', 'document-format=application/vnd.cups-raw'],
        { input: Buffer.from(bytes) });
    } else {
      throw e;
    }
  }
  const m = /request id is (\S+)/i.exec(out || '');
  if (!m) {
    throw new Error(
      `The printer "${printerName}" accepted no job. lp said: ${out || '(nothing)'}\n\n` +
      'Check the queue is not paused, and that it was added as a raw queue.'
    );
  }
  return { jobId: m[1], detail: out.trim() };
}

/**
 * Send a raw byte stream to the named printer.
 * @param {string} printerName
 * @param {Uint8Array} bytes
 * @param {string} docName  spooler job label
 */
async function printRaw(printerName, bytes, docName = 'TVRS Invoice') {
  if (!printerName) throw new Error('No printer selected. Choose one in Settings.');
  if (!bytes || !bytes.length) throw new Error('Nothing to print.');
  const receipt = isWindows()
    ? await sendWindows(printerName, bytes, docName)
    : await sendMac(printerName, bytes, docName);
  return { ...receipt, printer: printerName, bytes: bytes.length };
}

/**
 * A short known pattern for checking the path end to end without consuming a
 * TVRS form. Prints its own explanation, then ejects.
 */
function testPattern() {
  const { escp } = require('../shared/escp');
  return escp([
    { x: 20, y: 10, text: 'TVRS INVOICE -- printer test', cpi: 10, align: 'l' },
    { x: 20, y: 18, text: 'If you can read this, raw ESC/P is reaching the printer.', cpi: 12, align: 'l' },
    { x: 20, y: 26, text: '10 cpi ABCDEFGHIJ 0123456789', cpi: 10, align: 'l' },
    { x: 20, y: 34, text: '12 cpi ABCDEFGHIJ 0123456789', cpi: 12, align: 'l' },
    { x: 20, y: 42, text: '15 cpi ABCDEFGHIJ 0123456789', cpi: 15, align: 'l' },
    { x: 200, y: 50, text: 'right edge 200mm', cpi: 12, align: 'r' },
  ], { baselineNudge: 0 });
}

/**
 * Dry run: write the stream to a file instead of a printer, so the bytes can
 * be inspected before any stationery is at risk.
 */
async function printToFile(file, bytes) {
  await fs.writeFile(file, Buffer.from(bytes));
  return file;
}

/** Operator-facing guidance for getting a raw queue working. */
function setupHint() {
  return isWindows()
    ? 'Install the printer with the "Generic / Text Only" driver. The app sends ' +
      'raw bytes straight to the spooler, so no sharing step is needed.'
    : 'Add the printer as a raw queue, otherwise CUPS will render the stream as ' +
      'graphics and lose both the speed and the impact:\n' +
      '  lpadmin -p TVRS -E -v usb://EPSON/LQ-310 -m raw';
}

module.exports = {
  listPrinters, printRaw, printToFile, parseLpstat, setupHint, isWindows,
  testPattern, isRawCapableDriver, PS_RAW_PRINT,
};
