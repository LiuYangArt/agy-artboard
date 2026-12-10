import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getHelperScriptPath() {
  const sameDir = path.resolve(__dirname, 'image_helper.py');
  if (fs.existsSync(sameDir)) return sameDir;
  const srcFallback = path.resolve(__dirname, '..', 'src', 'image_helper.py');
  if (fs.existsSync(srcFallback)) return srcFallback;
  throw new Error('image_helper.py not found');
}

// Persistent Python Pillow worker (eliminates ~300-500ms cold-start per request)
const WORKER_IDLE_MS = 5 * 60 * 1000;
const WORKER_REQ_TIMEOUT_MS = 45_000;

let workerProc = null;
let workerStdoutBuf = '';
let workerIdleTimer = null;
let workerReqSeq = 0;
const pendingWorkerReqs = new Map();

function stopPythonWorker() {
  clearTimeout(workerIdleTimer);
  workerIdleTimer = null;
  if (workerProc) {
    const proc = workerProc;
    workerProc = null;
    try {
      proc.stdin?.end();
    } catch {}
    try {
      proc.kill();
    } catch {}
  }
}

function resetWorkerIdleTimer() {
  clearTimeout(workerIdleTimer);
  if (pendingWorkerReqs.size > 0) return;
  workerIdleTimer = setTimeout(() => {
    if (pendingWorkerReqs.size === 0) {
      stopPythonWorker();
    }
  }, WORKER_IDLE_MS);
  workerIdleTimer.unref?.();
}

function rejectAllPending(err) {
  for (const [id, entry] of pendingWorkerReqs.entries()) {
    clearTimeout(entry.timer);
    pendingWorkerReqs.delete(id);
    entry.reject(err);
  }
}

function ensurePythonWorker() {
  if (workerProc && !workerProc.killed && workerProc.exitCode === null) {
    return workerProc;
  }

  const scriptPath = getHelperScriptPath();
  const proc = spawn('python', ['-u', scriptPath, '--worker'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    windowsHide: true,
  });

  workerProc = proc;
  workerStdoutBuf = '';
  let stderrTail = '';

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    workerStdoutBuf += chunk;
    let nl = workerStdoutBuf.indexOf('\n');
    while (nl !== -1) {
      const line = workerStdoutBuf.slice(0, nl).trim();
      workerStdoutBuf = workerStdoutBuf.slice(nl + 1);
      if (line) {
        try {
          const parsed = JSON.parse(line);
          const reqId = parsed._id;
          const entry = pendingWorkerReqs.get(reqId);
          if (entry) {
            clearTimeout(entry.timer);
            pendingWorkerReqs.delete(reqId);
            if (parsed.ok) {
              entry.resolve(parsed);
            } else {
              entry.reject(new Error(parsed.error || 'image_helper failed'));
            }
          }
        } catch (parseErr) {
          // Ignore malformed noise line unless we have no idea what failed
          stderrTail = `${stderrTail}\n${parseErr.message}`.slice(-1000);
        }
      }
      nl = workerStdoutBuf.indexOf('\n');
    }
    resetWorkerIdleTimer();
  });

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    stderrTail = `${stderrTail}${chunk}`.slice(-1000);
  });

  proc.on('error', (err) => {
    if (workerProc === proc) workerProc = null;
    rejectAllPending(err);
  });

  proc.on('exit', (code, signal) => {
    if (workerProc === proc) workerProc = null;
    clearTimeout(workerIdleTimer);
    workerIdleTimer = null;
    if (pendingWorkerReqs.size > 0) {
      const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : '';
      rejectAllPending(new Error(`image_helper worker exited (${code ?? signal})${detail}`));
    }
  });

  return proc;
}

process.once('exit', stopPythonWorker);

async function runPythonHelperOneShot(dataDir, payload) {
  const tmpDir = path.join(dataDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const cmdFile = path.join(tmpDir, `cmd_${crypto.randomBytes(8).toString('hex')}.json`);
  fs.writeFileSync(cmdFile, JSON.stringify(payload), 'utf8');

  try {
    const scriptPath = getHelperScriptPath();
    const { stdout } = await execFileAsync('python', [scriptPath, cmdFile], {
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30_000,
    });
    const parsed = JSON.parse(stdout.trim());
    if (!parsed.ok) {
      throw new Error(parsed.error || 'image_helper failed');
    }
    return parsed;
  } finally {
    try {
      fs.unlinkSync(cmdFile);
    } catch {}
  }
}

async function runPythonHelper(dataDir, payload) {
  try {
    const proc = ensurePythonWorker();
    const reqId = ++workerReqSeq;
    clearTimeout(workerIdleTimer);
    const line = `${JSON.stringify({ ...payload, _id: reqId })}\n`;

    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingWorkerReqs.delete(reqId);
        stopPythonWorker();
        reject(new Error('image_helper worker timed out'));
      }, WORKER_REQ_TIMEOUT_MS);

      pendingWorkerReqs.set(reqId, { resolve, reject, timer });
      proc.stdin.write(line, 'utf8', (err) => {
        if (err) {
          clearTimeout(timer);
          pendingWorkerReqs.delete(reqId);
          reject(err);
        }
      });
    });
  } catch (workerErr) {
    // Fallback once to one-shot CLI in case the persistent pipe broke mid-flight
    return runPythonHelperOneShot(dataDir, payload);
  }
}

function guessExtFromDataUrl(dataUrl, fallbackName = '') {
  const header = String(dataUrl || '').slice(0, 64).toLowerCase();
  if (header.includes('image/jpeg') || header.includes('image/jpg')) return '.jpg';
  if (header.includes('image/webp')) return '.webp';
  if (header.includes('image/png')) return '.png';
  const ext = path.extname(fallbackName || '').toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) return ext;
  return '.png';
}

function fallbackPrepareLocal({ inputPath, originalOutBase, previewOutBase, err }) {
  const ext = ['.png', '.jpg', '.jpeg', '.webp'].includes(path.extname(inputPath).toLowerCase())
    ? path.extname(inputPath).toLowerCase()
    : '.png';
  const originalPath = originalOutBase + ext;
  const previewPath = previewOutBase + ext;
  fs.mkdirSync(path.dirname(originalPath), { recursive: true });
  fs.mkdirSync(path.dirname(previewPath), { recursive: true });
  fs.copyFileSync(inputPath, originalPath);
  fs.copyFileSync(inputPath, previewPath);
  return {
    ok: true,
    origWidth: 1024,
    origHeight: 1024,
    previewWidth: 1024,
    previewHeight: 1024,
    originalPath,
    previewPath,
    previewMime: ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png',
    previewBytes: fs.statSync(previewPath).size,
    fallback: true,
    warning: String(err?.message || err || ''),
  };
}

export async function prepareLocalImage({
  dataDir,
  inputPath,
  originalOutBase,
  previewOutBase,
  maxPreviewSide = 1600,
}) {
  try {
    return await runPythonHelper(dataDir, {
      action: 'prepare_image',
      inputPath,
      originalOutBase,
      previewOutBase,
      maxPreviewSide,
    });
  } catch (err) {
    return fallbackPrepareLocal({ inputPath, originalOutBase, previewOutBase, err });
  }
}

export async function prepareLocalImagesBatch({ dataDir, items, maxPreviewSide = 1600 }) {
  if (!items || items.length === 0) return [];
  if (items.length === 1) {
    return [await prepareLocalImage({ dataDir, ...items[0], maxPreviewSide })];
  }
  try {
    const res = await runPythonHelper(dataDir, {
      action: 'prepare_images_batch',
      items: items.map((it) => ({
        inputPath: it.inputPath,
        originalOutBase: it.originalOutBase,
        previewOutBase: it.previewOutBase,
        maxPreviewSide,
      })),
    });
    if (Array.isArray(res.results) && res.results.length === items.length) {
      return res.results;
    }
    throw new Error('prepare_images_batch returned mismatched count');
  } catch (err) {
    return items.map((it) => fallbackPrepareLocal({ ...it, err }));
  }
}

export async function prepareUploadedImage({
  dataDir,
  dataUrl,
  filename,
  originalOutBase,
  previewOutBase,
  maxPreviewSide = 1600,
}) {
  const ext = guessExtFromDataUrl(dataUrl, filename);
  const b64 = String(dataUrl).includes(',') ? String(dataUrl).split(',', 2)[1] : String(dataUrl);
  const buf = Buffer.from(b64, 'base64');

  // Decode base64 in Node and hand a temp file path to the Python worker instead of serializing
  // megabytes of base64 text through JSON over stdin.
  const tmpDir = path.join(dataDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmpInputPath = path.join(tmpDir, `up_${crypto.randomBytes(8).toString('hex')}${ext}`);
  fs.writeFileSync(tmpInputPath, buf);

  try {
    return await runPythonHelper(dataDir, {
      action: 'prepare_image',
      inputPath: tmpInputPath,
      extHint: ext,
      originalOutBase,
      previewOutBase,
      maxPreviewSide,
    });
  } catch (err) {
    const originalPath = originalOutBase + ext;
    const previewPath = previewOutBase + ext;
    fs.mkdirSync(path.dirname(originalPath), { recursive: true });
    fs.mkdirSync(path.dirname(previewPath), { recursive: true });
    fs.writeFileSync(originalPath, buf);
    fs.writeFileSync(previewPath, buf);
    return {
      ok: true,
      origWidth: 1024,
      origHeight: 1024,
      previewWidth: 1024,
      previewHeight: 1024,
      originalPath,
      previewPath,
      previewMime: ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png',
      previewBytes: buf.length,
      fallback: true,
      warning: String(err.message || err),
    };
  } finally {
    try {
      fs.unlinkSync(tmpInputPath);
    } catch {}
  }
}

export async function bakeFeedbackPack({
  dataDir,
  outputDir,
  items,
  groupItems = [],
  unboundSketch = null,
  maxOverviewSide = 2048,
  maxCropSide = 1600,
}) {
  if (
    (!items || items.length === 0) &&
    (!groupItems || groupItems.length === 0) &&
    (!unboundSketch || !unboundSketch.strokes || unboundSketch.strokes.length === 0)
  ) {
    return { ok: true, overviewFiles: [], cropFiles: [], groupFiles: [], sketchFile: null };
  }
  return runPythonHelper(dataDir, {
    action: 'bake_feedback',
    outputDir,
    items: items || [],
    groupItems: groupItems || [],
    unboundSketch,
    maxOverviewSide,
    maxCropSide,
  });
}

export function readFileAsDataUrl(filePath, mimeHint = '') {
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mime =
    mimeHint ||
    (ext === '.jpg' || ext === '.jpeg'
      ? 'image/jpeg'
      : ext === '.webp'
        ? 'image/webp'
        : 'image/png');
  return `data:${mime};base64,${buf.toString('base64')}`;
}

export async function copyImageToSystemClipboard({ dataDir, imagePath }) {
  if (!imagePath || !fs.existsSync(imagePath)) {
    throw new Error(`Image file not found: ${imagePath}`);
  }

  let targetPath = imagePath;
  let tempPngPath = null;
  const ext = path.extname(imagePath).toLowerCase();

  try {
    // Convert .webp (or non-PNG/JPEG formats) to a temp PNG so OS clipboard tools decode reliably
    if (ext === '.webp' || !['.png', '.jpg', '.jpeg', '.bmp', '.gif'].includes(ext)) {
      const tmpDir = path.join(dataDir, 'tmp');
      fs.mkdirSync(tmpDir, { recursive: true });
      tempPngPath = path.join(tmpDir, `clip_${crypto.randomBytes(6).toString('hex')}.png`);
      await execFileAsync(
        'python',
        [
          '-c',
          'import sys; from PIL import Image, ImageOps; im = ImageOps.exif_transpose(Image.open(sys.argv[1])); im.save(sys.argv[2], "PNG")',
          imagePath,
          tempPngPath,
        ],
        { env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, timeout: 15_000 },
      );
      targetPath = tempPngPath;
    }

    if (process.platform === 'win32') {
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type -AssemblyName System.Drawing',
        '$p = $env:ARTBOARD_CLIP_PATH',
        '$bytes = [System.IO.File]::ReadAllBytes($p)',
        '$srcMs = New-Object System.IO.MemoryStream(,$bytes)',
        '$img = [System.Drawing.Image]::FromStream($srcMs)',
        '$bmp = New-Object System.Drawing.Bitmap($img)',
        '$pngMs = New-Object System.IO.MemoryStream',
        '$bmp.Save($pngMs, [System.Drawing.Imaging.ImageFormat]::Png)',
        '$pngMs.Position = 0',
        '$data = New-Object System.Windows.Forms.DataObject',
        '$data.SetImage($bmp)',
        '$data.SetData("PNG", $false, $pngMs)',
        '[System.Windows.Forms.Clipboard]::SetDataObject($data, $true)',
        '$img.Dispose()',
        '$srcMs.Dispose()',
      ].join('; ');
      await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript],
        {
          env: { ...process.env, ARTBOARD_CLIP_PATH: targetPath },
          timeout: 15_000,
        },
      );
      return { ok: true, platform: 'win32' };
    }

    if (process.platform === 'darwin') {
      const escaped = targetPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const cls = ext === '.jpg' || ext === '.jpeg' ? 'JPEG picture' : '«class PNGf»';
      await execFileAsync(
        'osascript',
        ['-e', `set the clipboard to (read (POSIX file "${escaped}") as ${cls})`],
        { timeout: 15_000 },
      );
      return { ok: true, platform: 'darwin' };
    }

    // Linux fallback: wl-copy or xclip
    try {
      await execFileAsync('sh', ['-c', 'wl-copy --type image/png < "$1"', '_', targetPath], {
        timeout: 15_000,
      });
    } catch {
      await execFileAsync('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-i', targetPath], {
        timeout: 15_000,
      });
    }
    return { ok: true, platform: process.platform };
  } finally {
    if (tempPngPath) {
      try {
        fs.unlinkSync(tempPngPath);
      } catch {}
    }
  }
}
