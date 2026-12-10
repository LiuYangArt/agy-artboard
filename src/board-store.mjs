import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  bakeFeedbackPack,
  prepareLocalImagesBatch,
  prepareUploadedImage,
  readFileAsDataUrl,
} from './image-ops.mjs';

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

export function normalizeStatus(status) {
  if (status === 'resolved') return 'resolved';
  if (status === 'sent') return 'sent';
  return 'draft';
}

function rectsOverlapEnough(a, b, minOverlap = 6) {
  const ix1 = Math.max(a.x, b.x);
  const iy1 = Math.max(a.y, b.y);
  const ix2 = Math.min(a.x + a.w, b.x + b.w);
  const iy2 = Math.min(a.y + a.h, b.y + b.h);
  return ix2 - ix1 >= minOverlap && iy2 - iy1 >= minOverlap;
}

function slugifyBoardId(name) {
  const base = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return `${base || 'board'}_${crypto.randomBytes(3).toString('hex')}`;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export class BoardStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.indexPath = path.join(dataDir, 'index.json');
    fs.mkdirSync(this.dataDir, { recursive: true });
    this._ensureIndex();
  }

  _boardDir(boardId) {
    return path.join(this.dataDir, 'boards', boardId);
  }

  _boardJsonPath(boardId) {
    return path.join(this._boardDir(boardId), 'board.json');
  }

  _ensureIndex() {
    let idx = readJsonSafe(this.indexPath, null);
    if (!idx || !Array.isArray(idx.boards) || idx.boards.length === 0) {
      const now = Date.now();
      const def = {
        id: 'default',
        name: '默认画板',
        version: 1,
        nextAnnotationNum: 1,
        viewport: { x: 40, y: 40, scale: 1 },
        images: [],
        strokes: [],
        callouts: [],
        links: [],
        lastPackId: null,
        createdAt: now,
        updatedAt: now,
      };
      writeJsonAtomic(this._boardJsonPath(def.id), def);
      idx = {
        activeBoardId: def.id,
        boards: [{ id: def.id, name: def.name, createdAt: now, updatedAt: now }],
      };
      writeJsonAtomic(this.indexPath, idx);
    }
    return idx;
  }

  getIndex() {
    return this._ensureIndex();
  }

  listBoards() {
    const idx = this.getIndex();
    return {
      activeBoardId: idx.activeBoardId,
      boards: idx.boards,
    };
  }

  listBoardsDetailed() {
    const idx = this.getIndex();
    const boards = idx.boards.map((b) => {
      const data = readJsonSafe(this._boardJsonPath(b.id), null);
      const images = data?.images || [];
      const callouts = data?.callouts || [];
      const strokes = data?.strokes || [];
      const draftCount =
        callouts.filter((c) => normalizeStatus(c.status) === 'draft').length +
        strokes.filter((s) => normalizeStatus(s.status) === 'draft').length;
      const sentCount =
        callouts.filter((c) => normalizeStatus(c.status) === 'sent').length +
        strokes.filter((s) => normalizeStatus(s.status) === 'sent').length;
      const resolvedCount =
        callouts.filter((c) => normalizeStatus(c.status) === 'resolved').length +
        strokes.filter((s) => normalizeStatus(s.status) === 'resolved').length;
      return {
        id: b.id,
        name: b.name,
        shareRef: `ArtBoard:${b.id}`,
        imageCount: images.length,
        draftCount,
        sentCount,
        resolvedCount,
        updatedAt: b.updatedAt,
      };
    });
    return {
      activeBoardId: idx.activeBoardId,
      boards,
    };
  }

  resolveBoardId({ boardId, boardName, createIfMissing = false } = {}) {
    const idx = this.getIndex();
    if (boardId) {
      const cleaned = String(boardId)
        .trim()
        .replace(/^artboard:/i, '')
        .replace(/^#/, '')
        .trim();
      const foundById = idx.boards.find((b) => b.id === cleaned);
      if (foundById) return foundById.id;
      const foundByName = idx.boards.find((b) => b.name.trim().toLowerCase() === cleaned.toLowerCase());
      if (foundByName) return foundByName.id;
    }
    if (boardName) {
      const target = String(boardName)
        .trim()
        .replace(/^artboard:/i, '')
        .replace(/^#/, '')
        .trim()
        .toLowerCase();
      const found = idx.boards.find(
        (b) => b.name.trim().toLowerCase() === target || b.id.toLowerCase() === target,
      );
      if (found) return found.id;
      if (createIfMissing) {
        const created = this.createBoard(boardName);
        return created.id;
      }
    }
    return idx.activeBoardId || idx.boards[0].id;
  }

  setActiveBoard(boardId) {
    const idx = this.getIndex();
    if (!idx.boards.some((b) => b.id === boardId)) {
      throw new Error(`Board not found: ${boardId}`);
    }
    idx.activeBoardId = boardId;
    writeJsonAtomic(this.indexPath, idx);
  }

  createBoard(name) {
    const idx = this.getIndex();
    const cleanName = String(name || '').trim() || `画板 ${idx.boards.length + 1}`;
    const id = slugifyBoardId(cleanName);
    const now = Date.now();
    const board = {
      id,
      name: cleanName,
      version: 1,
      nextAnnotationNum: 1,
      viewport: { x: 40, y: 40, scale: 1 },
      images: [],
      strokes: [],
      callouts: [],
      links: [],
      lastPackId: null,
      createdAt: now,
      updatedAt: now,
    };
    writeJsonAtomic(this._boardJsonPath(id), board);
    idx.boards.push({ id, name: cleanName, createdAt: now, updatedAt: now });
    idx.activeBoardId = id;
    writeJsonAtomic(this.indexPath, idx);
    return board;
  }

  renameBoard(boardId, newName) {
    const cleanName = String(newName || '').trim();
    if (!cleanName) throw new Error('Board name cannot be empty');
    const board = this.getBoard(boardId);
    board.name = cleanName;
    board.version += 1;
    board.updatedAt = Date.now();
    this._saveBoardInternal(board);
    return board;
  }

  deleteBoard(boardId) {
    const idx = this.getIndex();
    if (idx.boards.length <= 1) {
      throw new Error('至少需要保留一个画板');
    }
    const pos = idx.boards.findIndex((b) => b.id === boardId);
    if (pos === -1) throw new Error(`Board not found: ${boardId}`);
    idx.boards.splice(pos, 1);
    if (idx.activeBoardId === boardId) {
      idx.activeBoardId = idx.boards[0].id;
    }
    writeJsonAtomic(this.indexPath, idx);
    try {
      fs.rmSync(this._boardDir(boardId), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {}
    return this.listBoards();
  }

  getBoard(boardId) {
    const resolvedId = boardId || this.getIndex().activeBoardId;
    const board = readJsonSafe(this._boardJsonPath(resolvedId), null);
    if (!board) {
      throw new Error(`Board not found: ${resolvedId}`);
    }
    return board;
  }

  _saveBoardInternal(board) {
    writeJsonAtomic(this._boardJsonPath(board.id), board);
    const idx = this.getIndex();
    const entry = idx.boards.find((b) => b.id === board.id);
    if (entry) {
      entry.name = board.name;
      entry.updatedAt = board.updatedAt;
      writeJsonAtomic(this.indexPath, idx);
    }
  }

  saveViewport(boardId, viewport) {
    const board = this.getBoard(boardId);
    if (viewport && typeof viewport === 'object') {
      board.viewport = {
        x: Number(viewport.x) || 0,
        y: Number(viewport.y) || 0,
        scale: Math.max(0.05, Math.min(20, Number(viewport.scale) || 1)),
      };
      writeJsonAtomic(this._boardJsonPath(board.id), board);
    }
    return { boardId: board.id, viewport: board.viewport, version: board.version };
  }

  _pruneOrphans(board) {
    const imgIds = new Set((board.images || []).map((im) => im.id));
    board.callouts = (board.callouts || [])
      .filter((c) => !c.targetImageId || imgIds.has(c.targetImageId))
      .map((c) => {
        if (Array.isArray(c.groupImageIds)) {
          const filtered = c.groupImageIds.filter((id) => imgIds.has(id));
          return { ...c, groupImageIds: filtered.length >= 2 ? filtered : undefined };
        }
        return c;
      });
    board.strokes = (board.strokes || []).filter(
      (s) => !s.targetImageId || imgIds.has(s.targetImageId),
    );
    const calloutIds = new Set(board.callouts.map((c) => c.id));
    board.links = (board.links || []).filter((l) => {
      if (!l || !imgIds.has(l.toImageId)) return false;
      if (l.fromCalloutId) return calloutIds.has(l.fromCalloutId);
      if (l.fromImageId) return imgIds.has(l.fromImageId) && l.fromImageId !== l.toImageId;
      return false;
    });
  }

  saveBoardState(boardId, patch) {
    const board = this.getBoard(boardId);
    if (patch.viewport && typeof patch.viewport === 'object') {
      board.viewport = {
        x: Number(patch.viewport.x) || 0,
        y: Number(patch.viewport.y) || 0,
        scale: Math.max(0.05, Math.min(20, Number(patch.viewport.scale) || 1)),
      };
    }
    if (Array.isArray(patch.images)) {
      const patchMap = new Map(patch.images.filter((im) => im && im.id).map((im) => [im.id, im]));
      // Preserve all existing disk images; only delete images via deleteImage() or clearBoard('all')
      board.images = board.images.map((orig) => {
        const im = patchMap.get(orig.id);
        if (!im) return orig;
        return {
          ...orig,
          kind: im.kind === 'reference' ? 'reference' : 'output',
          label: typeof im.label === 'string' && im.label.trim() ? im.label.trim() : orig.label,
          x: Number(im.x) || 0,
          y: Number(im.y) || 0,
          width: Math.max(40, Number(im.width) || orig.width),
          height: Math.max(40, Number(im.height) || orig.height),
        };
      });
    }
    if (Array.isArray(patch.strokes)) {
      board.strokes = patch.strokes;
    }
    if (Array.isArray(patch.callouts)) {
      board.callouts = patch.callouts;
    }
    if (Array.isArray(patch.links)) {
      board.links = patch.links;
    }
    if (Number.isInteger(patch.nextAnnotationNum) && patch.nextAnnotationNum >= 1) {
      board.nextAnnotationNum = Math.max(1, Number(patch.nextAnnotationNum));
    }
    this._pruneOrphans(board);
    board.version = (board.version || 1) + 1;
    board.updatedAt = Date.now();
    this._saveBoardInternal(board);
    return board;
  }

  _computeNextPlacement(board, origW, origH, preferredX, preferredY) {
    const targetW = Math.min(560, Math.max(280, origW));
    const aspect = origH / Math.max(1, origW);
    const width = Math.round(targetW);
    const height = Math.round(targetW * aspect);

    if (Number.isFinite(preferredX) && Number.isFinite(preferredY)) {
      return { x: Math.round(preferredX - width / 2), y: Math.round(preferredY - height / 2), width, height };
    }
    if (board.images.length === 0) {
      return { x: 40, y: 40, width, height };
    }
    let maxRight = 40;
    let baseY = 40;
    for (const im of board.images) {
      const right = (im.x || 0) + (im.width || 400);
      if (right > maxRight) {
        maxRight = right;
        baseY = im.y || 40;
      }
    }
    return { x: Math.round(maxRight + 48), y: Math.round(baseY), width, height };
  }

  async pushLocalImages(boardId, items) {
    const board = this.getBoard(boardId);
    const bDir = this._boardDir(board.id);
    const preparedJobs = [];

    for (const item of items) {
      const srcPath = String(item.path || '').trim();
      if (!srcPath || !fs.existsSync(srcPath)) {
        throw new Error(`Image file not found: ${srcPath}`);
      }
      const imgId = makeId('img');
      preparedJobs.push({
        item,
        srcPath,
        imgId,
        inputPath: srcPath,
        originalOutBase: path.join(bDir, 'originals', imgId),
        previewOutBase: path.join(bDir, 'previews', imgId),
      });
    }

    const preps = await prepareLocalImagesBatch({
      dataDir: this.dataDir,
      items: preparedJobs,
    });

    const added = [];
    for (let i = 0; i < preparedJobs.length; i += 1) {
      const { item, srcPath, imgId } = preparedJobs[i];
      const prep = preps[i];
      const placement = this._computeNextPlacement(board, prep.origWidth, prep.origHeight);
      const entry = {
        id: imgId,
        kind: item.kind === 'reference' ? 'reference' : 'output',
        label: String(item.label || path.basename(srcPath)),
        sourcePath: srcPath,
        originalFile: path.relative(bDir, prep.originalPath),
        previewFile: path.relative(bDir, prep.previewPath),
        previewMime: prep.previewMime || 'image/jpeg',
        origWidth: prep.origWidth,
        origHeight: prep.origHeight,
        ...placement,
        createdAt: Date.now(),
      };
      board.images.push(entry);
      added.push(entry);
    }

    if (added.length > 0) {
      board.version = (board.version || 1) + 1;
      board.updatedAt = Date.now();
      this._saveBoardInternal(board);
    }
    return { board, added };
  }

  _makeUniqueLabel(board, rawFilename, defaultExt = '.png') {
    const existing = new Set(board.images.map((i) => String(i.label || '').toLowerCase()));
    const raw = String(rawFilename || '').trim();
    const lower = raw.toLowerCase();
    const isGeneric = !raw || lower === 'image.png' || lower === 'pasted.png' || lower === 'paste.png';
    if (isGeneric) {
      const ext = path.extname(raw) || defaultExt;
      for (let n = 1; n < 9999; n += 1) {
        const cand = `Paste_${String(n).padStart(2, '0')}${ext}`;
        if (!existing.has(cand.toLowerCase())) return cand;
      }
    }
    if (!existing.has(lower)) return raw;
    const ext = path.extname(raw) || defaultExt;
    const stem = raw.slice(0, raw.length - ext.length) || 'Image';
    for (let n = 2; n < 9999; n += 1) {
      const cand = `${stem}_${String(n).padStart(2, '0')}${ext}`;
      if (!existing.has(cand.toLowerCase())) return cand;
    }
    return `${stem}_${Date.now()}${ext}`;
  }

  async uploadImage(boardId, { dataUrl, filename = '', kind = 'reference', x, y }) {
    const board = this.getBoard(boardId);
    const bDir = this._boardDir(board.id);
    const imgId = makeId('img');

    const prep = await prepareUploadedImage({
      dataDir: this.dataDir,
      dataUrl,
      filename,
      originalOutBase: path.join(bDir, 'originals', imgId),
      previewOutBase: path.join(bDir, 'previews', imgId),
    });

    const placement = this._computeNextPlacement(
      board,
      prep.origWidth,
      prep.origHeight,
      Number.isFinite(x) ? x : undefined,
      Number.isFinite(y) ? y : undefined,
    );
    const uniqueLabel = this._makeUniqueLabel(
      board,
      filename,
      path.extname(prep.originalPath) || '.png',
    );
    const entry = {
      id: imgId,
      kind: kind === 'output' ? 'output' : 'reference',
      label: uniqueLabel,
      sourcePath: prep.originalPath,
      originalFile: path.relative(bDir, prep.originalPath),
      previewFile: path.relative(bDir, prep.previewPath),
      previewMime: prep.previewMime || 'image/jpeg',
      origWidth: prep.origWidth,
      origHeight: prep.origHeight,
      ...placement,
      createdAt: Date.now(),
    };
    board.images.push(entry);
    board.version = (board.version || 1) + 1;
    board.updatedAt = Date.now();
    this._saveBoardInternal(board);

    const previewDataUrl = readFileAsDataUrl(prep.previewPath, entry.previewMime);
    return { board, image: entry, previewDataUrl };
  }

  getImagePreview(boardId, imageId) {
    const board = this.getBoard(boardId);
    const img = board.images.find((im) => im.id === imageId);
    if (!img) throw new Error(`Image not found: ${imageId}`);
    const bDir = this._boardDir(board.id);
    const previewPath = path.join(bDir, img.previewFile);
    if (!fs.existsSync(previewPath)) {
      throw new Error(`Preview file missing: ${previewPath}`);
    }
    return {
      imageId: img.id,
      dataUrl: readFileAsDataUrl(previewPath, img.previewMime),
      origWidth: img.origWidth,
      origHeight: img.origHeight,
    };
  }

  getImageOriginalPath(boardId, imageId) {
    const board = this.getBoard(boardId);
    const img = board.images.find((im) => im.id === imageId);
    if (!img) throw new Error(`Image not found: ${imageId}`);
    const bDir = this._boardDir(board.id);
    const originalPath = path.join(bDir, img.originalFile);
    if (!fs.existsSync(originalPath)) {
      throw new Error(`Original image file missing: ${originalPath}`);
    }
    return { image: img, originalPath };
  }

  clearBoard(boardId, scope = 'all') {
    const board = this.getBoard(boardId);
    const bDir = this._boardDir(board.id);

    if (scope === 'all') {
      for (const im of board.images) {
        for (const rel of [im.originalFile, im.previewFile]) {
          try {
            if (rel) fs.unlinkSync(path.join(bDir, rel));
          } catch {}
        }
      }
      board.images = [];
      board.viewport = { x: 40, y: 40, scale: 1 };
    }

    board.strokes = [];
    board.callouts = [];
    board.links = [];
    board.nextAnnotationNum = 1;
    board.version = (board.version || 1) + 1;
    board.updatedAt = Date.now();
    this._saveBoardInternal(board);
    return board;
  }

  deleteImage(boardId, imageId) {
    const board = this.getBoard(boardId);
    const img = board.images.find((im) => im.id === imageId);
    if (!img) return board;
    board.images = board.images.filter((im) => im.id !== imageId);
    this._pruneOrphans(board);
    board.version = (board.version || 1) + 1;
    board.updatedAt = Date.now();
    this._saveBoardInternal(board);

    const bDir = this._boardDir(board.id);
    for (const rel of [img.originalFile, img.previewFile]) {
      try {
        if (rel) fs.unlinkSync(path.join(bDir, rel));
      } catch {}
    }
    return board;
  }

  resolveAnnotations(boardId, { calloutNums, calloutIds, strokeIds, resolveAllOpen = false } = {}) {
    const board = this.getBoard(boardId);
    const numSet = new Set((calloutNums || []).map((n) => Number(n)));
    const cidSet = new Set(calloutIds || []);
    const sidSet = new Set(strokeIds || []);
    let resolvedCallouts = 0;
    let resolvedStrokes = 0;
    const touchedImageIds = new Set();

    for (const c of board.callouts) {
      if (normalizeStatus(c.status) === 'resolved') continue;
      if (resolveAllOpen || numSet.has(Number(c.num)) || cidSet.has(c.id)) {
        c.status = 'resolved';
        resolvedCallouts += 1;
        if (c.targetImageId) touchedImageIds.add(c.targetImageId);
      }
    }
    for (const s of board.strokes) {
      if (normalizeStatus(s.status) === 'resolved') continue;
      if (
        resolveAllOpen ||
        sidSet.has(s.id) ||
        (touchedImageIds.size > 0 && touchedImageIds.has(s.targetImageId))
      ) {
        s.status = 'resolved';
        resolvedStrokes += 1;
      }
    }

    if (resolvedCallouts > 0 || resolvedStrokes > 0) {
      board.version = (board.version || 1) + 1;
      board.updatedAt = Date.now();
      this._saveBoardInternal(board);
    }
    return { board, resolvedCallouts, resolvedStrokes };
  }

  getSavedPack(boardId, packId) {
    const bDir = this._boardDir(boardId);
    const manifestPath = path.join(bDir, 'exports', packId, 'manifest.json');
    return readJsonSafe(manifestPath, null);
  }

  async exportFeedbackPack(
    boardId,
    {
      mode = 'open',
      selectedImageIds = [],
      selectedCalloutIds = [],
      includeSent = false,
      includeResolved = false,
      markAsSent = false,
    } = {},
  ) {
    const board = this.getBoard(boardId);
    const bDir = this._boardDir(board.id);
    const imgMap = new Map(board.images.map((im) => [im.id, im]));
    const selImgSet = new Set(selectedImageIds || []);
    const selCalSet = new Set(selectedCalloutIds || []);

    const isEligible = (status) => {
      const st = normalizeStatus(status);
      if (st === 'draft') return true;
      if (st === 'sent') return Boolean(includeSent);
      if (st === 'resolved') return Boolean(includeResolved);
      return false;
    };

    const getCoveredImagesForGroupCallout = (co) => {
      if (co.targetImageId) return [];
      const box = {
        x: Number(co.x) || 0,
        y: Number(co.y) || 0,
        w: Math.max(1, Number(co.w) || 0),
        h: Math.max(1, Number(co.h) || 0),
      };
      const live = board.images.filter((im) =>
        rectsOverlapEnough(box, { x: im.x, y: im.y, w: im.width, h: im.height }),
      );
      if (live.length >= 2) return live;
      if (Array.isArray(co.groupImageIds) && co.groupImageIds.length >= 2) {
        return co.groupImageIds.map((id) => imgMap.get(id)).filter(Boolean);
      }
      return [];
    };

    let activeCallouts = [];
    let activeStrokes = [];
    const involvedImageIds = new Set();
    const groupCoveredByCalloutId = new Map();
    const groupCoveredImageIds = new Set();

    if (mode === 'selected' && (selImgSet.size > 0 || selCalSet.size > 0)) {
      activeCallouts = board.callouts.filter((c) => {
        if (!isEligible(c.status) && !selCalSet.has(c.id)) return false;
        if (selCalSet.has(c.id)) return true;
        if (c.targetImageId && selImgSet.has(c.targetImageId)) return true;
        const cov = getCoveredImagesForGroupCallout(c);
        return cov.some((im) => selImgSet.has(im.id));
      });
      activeStrokes = board.strokes.filter(
        (s) => isEligible(s.status) && s.targetImageId && selImgSet.has(s.targetImageId),
      );
      for (const id of selImgSet) {
        if (imgMap.has(id)) involvedImageIds.add(id);
      }
      for (const c of activeCallouts) {
        if (c.targetImageId && imgMap.has(c.targetImageId)) {
          involvedImageIds.add(c.targetImageId);
        } else {
          const cov = getCoveredImagesForGroupCallout(c);
          if (cov.length >= 2) {
            groupCoveredByCalloutId.set(c.id, cov);
            for (const im of cov) groupCoveredImageIds.add(im.id);
          }
        }
      }
    } else {
      activeCallouts = board.callouts.filter((c) => isEligible(c.status));
      activeStrokes = board.strokes.filter((s) => isEligible(s.status));
      for (const c of activeCallouts) {
        if (c.targetImageId && imgMap.has(c.targetImageId)) {
          involvedImageIds.add(c.targetImageId);
        } else {
          const cov = getCoveredImagesForGroupCallout(c);
          if (cov.length >= 2) {
            groupCoveredByCalloutId.set(c.id, cov);
            for (const im of cov) groupCoveredImageIds.add(im.id);
          }
        }
      }
      for (const s of activeStrokes) {
        if (s.targetImageId && imgMap.has(s.targetImageId)) involvedImageIds.add(s.targetImageId);
      }
    }

    const activeCalloutIds = new Set(activeCallouts.map((c) => c.id));
    const activeLinks = board.links.filter(
      (l) =>
        imgMap.has(l.toImageId) &&
        ((l.fromCalloutId && activeCalloutIds.has(l.fromCalloutId)) ||
          (l.fromImageId && involvedImageIds.has(l.fromImageId))),
    );
    const linkedRefImageIds = new Set(activeLinks.map((l) => l.toImageId));

    const packId = makeId('pk');
    const outDir = path.join(bDir, 'exports', packId);
    fs.mkdirSync(outDir, { recursive: true });

    // Sort involved single-target images in visual reading order (left-to-right within row bands, then top-to-bottom)
    const sortedInvolved = Array.from(involvedImageIds)
      .map((id) => imgMap.get(id))
      .filter(Boolean)
      .sort((a, b) => {
        const yOverlap = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
        if (yOverlap > Math.min(a.height, b.height) * 0.35) {
          return (a.x || 0) - (b.x || 0);
        }
        return (a.y || 0) - (b.y || 0) || (a.x || 0) - (b.x || 0);
      });

    const spatialTagMap = new Map();
    if (sortedInvolved.length === 2) {
      const [a, b] = sortedInvolved;
      const horiz = Math.abs((b.x || 0) - (a.x || 0)) >= Math.abs((b.y || 0) - (a.y || 0));
      spatialTagMap.set(a.id, horiz ? '左' : '上');
      spatialTagMap.set(b.id, horiz ? '右' : '下');
    } else if (sortedInvolved.length > 2) {
      sortedInvolved.forEach((im, idx) => {
        spatialTagMap.set(im.id, `图${idx + 1}`);
      });
    }

    const colorName = (hex) => {
      const c = String(hex || '').toLowerCase();
      if (c === '#ff3b30') return '红色';
      if (c === '#ffcc00') return '黄色';
      if (c === '#00d4ff') return '青色';
      if (c === '#34c759') return '绿色';
      if (c === '#ffffff') return '白色';
      if (c === '#111111') return '黑色';
      return c || '彩色';
    };

    const bakeItems = [];
    for (const img of sortedInvolved) {
      const origAbs = path.join(bDir, img.originalFile);
      if (!fs.existsSync(origAbs)) continue;
      const imgCallouts = activeCallouts.filter((c) => c.targetImageId === img.id);
      const imgStrokes = activeStrokes.filter((s) => s.targetImageId === img.id);
      // Only bake images that actually have bound callouts or strokes.
      // Clean selected images without annotations are passed by original path reference only (zero re-encoding).
      if (imgCallouts.length === 0 && imgStrokes.length === 0) continue;
      bakeItems.push({
        imageId: img.id,
        label: img.label,
        originalPath: origAbs,
        previewPath: img.previewFile ? path.join(bDir, img.previewFile) : '',
        origWidth: img.origWidth,
        origHeight: img.origHeight,
        strokes: imgStrokes,
        callouts: imgCallouts,
      });
    }

    const groupItems = [];
    for (const [calloutId, covImages] of groupCoveredByCalloutId.entries()) {
      const co = activeCallouts.find((c) => c.id === calloutId);
      if (!co) continue;
      const strokesByImage = {};
      for (const im of covImages) {
        const sts = activeStrokes.filter((s) => s.targetImageId === im.id);
        if (sts.length > 0) strokesByImage[im.id] = sts;
      }
      groupItems.push({
        callout: co,
        images: covImages.map((im) => ({
          imageId: im.id,
          label: im.label,
          originalPath: path.join(bDir, im.originalFile),
          previewPath: im.previewFile ? path.join(bDir, im.previewFile) : '',
          x: im.x,
          y: im.y,
          width: im.width,
          height: im.height,
        })),
        strokesByImage,
      });
    }

    const unboundStrokes = activeStrokes.filter((s) => !s.targetImageId);
    const unboundSketch =
      unboundStrokes.length > 0
        ? {
            images: board.images.map((im) => ({
              imageId: im.id,
              label: im.label,
              originalPath: path.join(bDir, im.originalFile),
              previewPath: im.previewFile ? path.join(bDir, im.previewFile) : '',
              x: im.x,
              y: im.y,
              width: im.width,
              height: im.height,
            })),
            strokes: unboundStrokes,
          }
        : null;

    const baked = await bakeFeedbackPack({
      dataDir: this.dataDir,
      outputDir: outDir,
      items: bakeItems,
      groupItems,
      unboundSketch,
    });

    const cropByCalloutId = new Map((baked.cropFiles || []).map((c) => [c.calloutId, c]));
    const groupByCalloutId = new Map((baked.groupFiles || []).map((g) => [g.calloutId, g]));
    const overviewByImgId = new Map((baked.overviewFiles || []).map((o) => [o.imageId, o]));

    const hasAnnotations = activeCallouts.length > 0 || activeStrokes.length > 0;
    const lines = [];
    lines.push(`[ArtBoard 反馈包 | 画板: ${board.name} (ArtBoard:${board.id}) | Pack: ${packId}]`);
    lines.push(
      hasAnnotations
        ? '请先用 `read_file` 查看以下图片，再按编号修改；改完后调用 `artboard_resolve_annotations` 标记已解决。'
        : '请先用 `read_file` 查看以下选中图片。',
    );
    lines.push('');

    if (activeCallouts.length > 0) {
      lines.push('### 待处理批注');
      const sorted = [...activeCallouts].sort((a, b) => (a.num || 0) - (b.num || 0));
      for (const c of sorted) {
        const target = c.targetImageId ? imgMap.get(c.targetImageId) : null;
        const covImages = groupCoveredByCalloutId.get(c.id) || [];
        if (covImages.length >= 2) {
          const names = covImages.map((im) => `\`${im.label}\``).join('、');
          lines.push(`- **#${c.num}** (跨图组框 · 覆盖 ${covImages.length} 张图: ${names})`);
          lines.push(`  - 意见: ${c.text?.trim() || '（仅框选标注，见组合图）'}`);
          const grp = groupByCalloutId.get(c.id);
          if (grp) {
            lines.push(`  - 组合总览图: \`${grp.path}\``);
          }
          for (const im of covImages) {
            lines.push(`  - 覆盖原图 \`${im.label}\`: \`${path.join(bDir, im.originalFile)}\``);
          }
        } else {
          const posTag = target && spatialTagMap.has(target.id) ? `·${spatialTagMap.get(target.id)}` : '';
          const pct = target
            ? `区域: x=${Math.round(c.x * 100)}%~${Math.round((c.x + c.w) * 100)}%, y=${Math.round(c.y * 100)}%~${Math.round((c.y + c.h) * 100)}%`
            : '画布自由批注';
          lines.push(`- **#${c.num}** (${target ? `图: \`${target.label}\`${posTag}, ` : ''}${pct})`);
          lines.push(`  - 意见: ${c.text?.trim() || '（仅框选/红线标注，见图）'}`);
          const crop = cropByCalloutId.get(c.id);
          if (crop) {
            lines.push(`  - 局部高清图: \`${crop.path}\``);
          }
        }
        const refs = activeLinks
          .filter((l) => l.fromCalloutId === c.id)
          .map((l) => imgMap.get(l.toImageId))
          .filter(Boolean);
        for (const ref of refs) {
          const refPath = path.join(bDir, ref.originalFile);
          lines.push(`  - 关联参考图: \`${ref.label}\` (\`${refPath}\`)`);
        }
      }
      lines.push('');
    }

    if (sortedInvolved.length > 0) {
      lines.push('### 涉及图片（按画布从左到右）');
      for (const im of sortedInvolved) {
        const posTag = spatialTagMap.has(im.id) ? ` [${spatialTagMap.get(im.id)}]` : '';
        const origAbs = path.join(bDir, im.originalFile);
        const ov = overviewByImgId.get(im.id);
        const imStrokes = activeStrokes.filter((s) => s.targetImageId === im.id);
        const imLinks = activeLinks
          .filter((l) => l.fromImageId === im.id)
          .map((l) => imgMap.get(l.toImageId))
          .filter(Boolean);

        lines.push(`- \`${im.label}\`${posTag} (${im.origWidth}×${im.origHeight}, ${im.kind === 'reference' ? '参考图' : 'AI产出'})`);
        if (ov) {
          lines.push(`  - 带批注图: \`${ov.path}\``);
        }
        lines.push(`  - 干净原图: \`${origAbs}\``);
        if (imStrokes.length > 0) {
          const colorCounts = new Map();
          for (const s of imStrokes) {
            const cn = colorName(s.color);
            colorCounts.set(cn, (colorCounts.get(cn) || 0) + 1);
          }
          const summary = Array.from(colorCounts.entries())
            .map(([cn, cnt]) => `${cnt} 条${cn}`)
            .join('、');
          lines.push(`  - 手绘标注: ${summary}`);
        }
        for (const ref of imLinks) {
          lines.push(`  - 连线参考图: \`${ref.label}\` (\`${path.join(bDir, ref.originalFile)}\`)`);
        }
      }
      lines.push('');
    }

    if (baked.sketchFile) {
      lines.push('### 画布自由手绘标注');
      lines.push(`- 共 ${baked.sketchFile.strokeCount} 条画布自由笔划（画在空白处或跨图区域）`);
      lines.push(`- 画布总览图: \`${baked.sketchFile.path}\``);
      lines.push('');
    }

    const uninvolvedImages = board.images.filter(
      (im) =>
        !involvedImageIds.has(im.id) &&
        !groupCoveredImageIds.has(im.id) &&
        !linkedRefImageIds.has(im.id),
    );
    if (uninvolvedImages.length > 0) {
      const sampleNames = uninvolvedImages.slice(0, 6).map((i) => i.label).join('、');
      const more = uninvolvedImages.length > 6 ? ` 等共 ${uninvolvedImages.length} 张` : '';
      lines.push(`*(画板另有 ${uninvolvedImages.length} 张未涉及图片未展开：${sampleNames}${more})*`);
    }

    if (
      activeCallouts.length === 0 &&
      activeStrokes.length === 0 &&
      (baked.overviewFiles || []).length === 0 &&
      (baked.groupFiles || []).length === 0 &&
      involvedImageIds.size === 0
    ) {
      lines.push('当前画板暂无待发送的新批注或选中图片。');
    }

    // Mark exported draft items as 'sent' so subsequent rounds don't re-send them
    let markedSentCount = 0;
    if (markAsSent) {
      const sentCalIds = new Set(activeCallouts.map((c) => c.id));
      const sentStrIds = new Set(activeStrokes.map((s) => s.id));
      for (const c of board.callouts) {
        if (sentCalIds.has(c.id) && normalizeStatus(c.status) === 'draft') {
          c.status = 'sent';
          c.sentPackId = packId;
          markedSentCount += 1;
        }
      }
      for (const s of board.strokes) {
        if (sentStrIds.has(s.id) && normalizeStatus(s.status) === 'draft') {
          s.status = 'sent';
          s.sentPackId = packId;
          markedSentCount += 1;
        }
      }
      if (markedSentCount > 0) {
        board.version = (board.version || 1) + 1;
        board.updatedAt = Date.now();
      }
    }

    const markdown = lines.join('\n');
    const manifest = {
      packId,
      boardId: board.id,
      boardName: board.name,
      shareRef: `ArtBoard:${board.id}`,
      mode,
      createdAt: Date.now(),
      calloutNums: activeCallouts.map((c) => c.num),
      overviewFiles: baked.overviewFiles || [],
      cropFiles: baked.cropFiles || [],
      groupFiles: baked.groupFiles || [],
      sketchFile: baked.sketchFile || null,
      linkedReferences: Array.from(linkedRefImageIds)
        .map((id) => imgMap.get(id))
        .filter(Boolean)
        .map((im) => ({
          imageId: im.id,
          label: im.label,
          path: path.join(bDir, im.originalFile),
        })),
      markdown,
    };

    writeJsonAtomic(path.join(outDir, 'manifest.json'), manifest);
    board.lastPackId = packId;
    this._saveBoardInternal(board);

    return {
      packId,
      boardId: board.id,
      boardName: board.name,
      markdown,
      manifest,
      board,
      openCount: activeCallouts.length,
      strokeCount: activeStrokes.length,
      selectedImageCount: sortedInvolved.length,
      markedSentCount,
      filesCount:
        (baked.overviewFiles?.length || 0) +
        (baked.cropFiles?.length || 0) +
        (baked.groupFiles?.length || 0) +
        (baked.sketchFile ? 1 : 0),
      ignoredImageCount: uninvolvedImages.length,
    };
  }
}
