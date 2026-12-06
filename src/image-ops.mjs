import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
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

async function runPythonHelper(dataDir, payload) {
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

function guessExtFromDataUrl(dataUrl, fallbackName = '') {
  const header = String(dataUrl || '').slice(0, 64).toLowerCase();
  if (header.includes('image/jpeg') || header.includes('image/jpg')) return '.jpg';
  if (header.includes('image/webp')) return '.webp';
  if (header.includes('image/png')) return '.png';
  const ext = path.extname(fallbackName || '').toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) return ext;
  return '.png';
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
    // Graceful fallback if Python/PIL fails: copy file directly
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
      warning: String(err.message || err),
    };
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
  try {
    return await runPythonHelper(dataDir, {
      action: 'prepare_image',
      inputBase64: dataUrl,
      originalOutBase,
      previewOutBase,
      maxPreviewSide,
    });
  } catch (err) {
    const ext = guessExtFromDataUrl(dataUrl, filename);
    const originalPath = originalOutBase + ext;
    const previewPath = previewOutBase + ext;
    fs.mkdirSync(path.dirname(originalPath), { recursive: true });
    fs.mkdirSync(path.dirname(previewPath), { recursive: true });
    const b64 = String(dataUrl).includes(',') ? String(dataUrl).split(',', 2)[1] : String(dataUrl);
    const buf = Buffer.from(b64, 'base64');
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
