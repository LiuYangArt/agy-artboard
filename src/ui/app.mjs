import Konva from 'konva';
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'ArtBoard', version: '1.0.0' }, {});

const SWATCHES = [
  { color: '#ff3b30', label: '红' },
  { color: '#ffcc00', label: '黄' },
  { color: '#00d4ff', label: '青' },
  { color: '#34c759', label: '绿' },
  { color: '#ffffff', label: '白' },
  { color: '#111111', label: '黑' },
];
const WIDTH_PRESETS = [2, 4, 8, 14];

const ui = {
  board: null,
  boards: [],
  activeBoardId: null,
  tool: 'select', // select | brush | callout | link
  brushColor: '#ff3b30',
  brushWidth: 4,
  historyMode: 'auto', // auto (show sent, hide resolved) | show (show all history) | hide (hide sent & resolved)
  drawerOpen: false,
  sendScope: 'open', // open | selected
  selectedImageIds: new Set(),
  selectedCalloutId: null,
  selectedStrokeId: null,
  selectedLinkId: null,
  linkSource: null, // { type: 'callout' | 'image', id: string } | null
  editingCalloutId: null,
  hostCaps: { message: false, updateModelContext: false },
  isDark: true,
  busy: false,
  dirty: false,
  spaceDown: false,
  undoStack: [],
};

// Preview image cache: `${boardId}:${imageId}` -> HTMLImageElement
const imageCache = new Map();
const imageLoading = new Set();
const previewQueue = [];
let activePreviewFetches = 0;
const MAX_CONCURRENT_PREVIEWS = 4;

// Konva references
let stage = null;
let bgLayer = null;
let contentLayer = null;
let activeLayer = null;
let linksGroup = null;
let imagesGroup = null;
let unboundGroup = null;
let transformer = null;

// DOM references
let rootEl = null;
let stageWrapEl = null;
let stageHostEl = null;
let emptyHintEl = null;
let boardSelectEl = null;
let deleteBoardBtnEl = null;
let subbarEl = null;
let drawerEl = null;
let drawerListEl = null;
let drawerTitleEl = null;
let drawerMetaEl = null;
let scopeBtnEl = null;
let resolvedBtnEl = null;
let popoverEl = null;
let popoverTitleEl = null;
let popoverTextareaEl = null;
let ctxMenuEl = null;
let toastEl = null;
let linkBannerEl = null;
let sendAttachBtnEl = null;
let sendNowBtnEl = null;
let exportCopyBtnEl = null;
let modalBackdropEl = null;
let modalTitleEl = null;
let modalDescEl = null;
let modalInputEl = null;
let modalCancelBtnEl = null;
let modalOkBtnEl = null;
let modalResolver = null;

// Interaction state
let panState = null; // { startX, startY, stageX, stageY, button, moved, hitTarget }
let drawState = null; // { lineNode, worldPoints: [] }
let calloutDragState = null; // { rectNode, startWorld: {x, y}, endWorld: {x, y} }
let linkDragState = null; // { source, startWorld, startClientX, startClientY, moved, arrowNode }
let marqueeState = null; // { mode: 'replace'|'add'|'sub', startWorld, endWorld, startClientX, startClientY, baseSelection, moved, rectNode, badgeGroup, previewGroup }
let multiDragState = null; // { leadId, startX, startY, peers: [{ im, node, startX, startY }] }
let suppressNextStageClick = false;
let saveTimer = null;
let viewportSaveTimer = null;
let pollTimer = null;
let toastTimer = null;
let renderCanvasRaf = 0;

function setSelectedImages(nextIds) {
  ui.selectedImageIds = nextIds instanceof Set ? new Set(nextIds) : new Set(nextIds || []);
  ui.sendScope = ui.selectedImageIds.size > 0 ? 'selected' : 'open';
}

function findImagesIntersectingRect(rect) {
  if (!ui.board) return [];
  const x1 = rect.x;
  const y1 = rect.y;
  const x2 = rect.x + rect.w;
  const y2 = rect.y + rect.h;
  return ui.board.images.filter(
    (im) => x2 >= im.x && x1 <= im.x + im.width && y2 >= im.y && y1 <= im.y + im.height,
  );
}

function getSelectedDraftStats() {
  if (!ui.board || ui.selectedImageIds.size === 0) {
    return { callouts: 0, strokes: 0, total: 0 };
  }
  const selSet = ui.selectedImageIds;
  let callouts = 0;
  for (const c of ui.board.callouts) {
    if (normalizeStatus(c.status) !== 'draft') continue;
    if (c.targetImageId && selSet.has(c.targetImageId)) {
      callouts += 1;
    } else if (!c.targetImageId) {
      const cov = findOverlappingImages({
        x: Number(c.x) || 0,
        y: Number(c.y) || 0,
        w: Math.max(1, Number(c.w) || 0),
        h: Math.max(1, Number(c.h) || 0),
      });
      const groupIds =
        cov.length >= 2
          ? cov.map((im) => im.id)
          : Array.isArray(c.groupImageIds) && c.groupImageIds.length >= 2
            ? c.groupImageIds
            : [];
      if (groupIds.some((id) => selSet.has(id))) {
        callouts += 1;
      }
    }
  }
  let strokes = 0;
  for (const s of ui.board.strokes) {
    if (normalizeStatus(s.status) !== 'draft') continue;
    if (s.targetImageId && selSet.has(s.targetImageId)) {
      strokes += 1;
    }
  }
  return { callouts, strokes, total: callouts + strokes };
}

function getMarqueeTheme(mode) {
  if (mode === 'add') {
    return { stroke: '#34c759', fill: 'rgba(52,199,89,0.14)', badge: '+' };
  }
  if (mode === 'sub') {
    return { stroke: '#ff3b30', fill: 'rgba(255,59,48,0.14)', badge: '−' };
  }
  return { stroke: '#38bdf8', fill: 'rgba(56,189,248,0.14)', badge: '' };
}

function computeMarqueeResult(mode, baseSelection, hitImages) {
  const hitIds = new Set(hitImages.map((im) => im.id));
  if (mode === 'add') {
    const next = new Set(baseSelection);
    for (const id of hitIds) next.add(id);
    return next;
  }
  if (mode === 'sub') {
    const next = new Set(baseSelection);
    for (const id of hitIds) next.delete(id);
    return next;
  }
  return hitIds;
}

function cancelMarquee() {
  if (!marqueeState) return;
  marqueeState = null;
  activeLayer?.destroyChildren();
  activeLayer?.batchDraw();
  updateCursor();
}

function updateMarqueeVisual(state) {
  const s = state.startWorld;
  const end = state.endWorld;
  const x = Math.min(s.x, end.x);
  const y = Math.min(s.y, end.y);
  const w = Math.abs(end.x - s.x);
  const h = Math.abs(end.y - s.y);
  const invScale = 1 / Math.max(0.3, stage?.scaleX() || 1);
  const theme = getMarqueeTheme(state.mode);

  if (!state.previewGroup) {
    state.previewGroup = new Konva.Group({ listening: false });
    activeLayer.add(state.previewGroup);
  }
  if (!state.rectNode) {
    state.rectNode = new Konva.Rect({
      stroke: theme.stroke,
      fill: theme.fill,
      strokeWidth: 1.8 * invScale,
      dash: [6 * invScale, 4 * invScale],
      cornerRadius: 2 * invScale,
      listening: false,
    });
    activeLayer.add(state.rectNode);
  }
  state.rectNode.position({ x, y });
  state.rectNode.size({ width: Math.max(1, w), height: Math.max(1, h) });

  if (theme.badge) {
    if (!state.badgeGroup) {
      const bg = new Konva.Rect({
        width: 18 * invScale,
        height: 18 * invScale,
        fill: theme.stroke,
        cornerRadius: 4 * invScale,
        listening: false,
      });
      const txt = new Konva.Text({
        width: 18 * invScale,
        height: 18 * invScale,
        text: theme.badge,
        fontSize: 13 * invScale,
        fontStyle: 'bold',
        fill: '#ffffff',
        align: 'center',
        verticalAlign: 'middle',
        listening: false,
      });
      state.badgeGroup = new Konva.Group({ listening: false });
      state.badgeGroup.add(bg, txt);
      activeLayer.add(state.badgeGroup);
    }
    state.badgeGroup.position({ x: x + 4 * invScale, y: y + 4 * invScale });
  }

  // Real-time highlight preview on activeLayer (zero full canvas rebuild)
  state.previewGroup.destroyChildren();
  const hitImages = findImagesIntersectingRect({ x, y, w, h });
  for (const im of hitImages) {
    const wasSelected = state.baseSelection.has(im.id);
    let hlStroke = null;
    let hlFill = null;
    let hlDash = undefined;
    if (state.mode === 'replace') {
      hlStroke = '#38bdf8';
      hlFill = 'rgba(56,189,248,0.14)';
    } else if (state.mode === 'add' && !wasSelected) {
      hlStroke = '#34c759';
      hlFill = 'rgba(52,199,89,0.16)';
    } else if (state.mode === 'sub' && wasSelected) {
      hlStroke = '#ff3b30';
      hlFill = 'rgba(255,59,48,0.18)';
      hlDash = [8 * invScale, 5 * invScale];
    }
    if (hlStroke) {
      state.previewGroup.add(
        new Konva.Rect({
          x: im.x,
          y: im.y,
          width: im.width,
          height: im.height,
          stroke: hlStroke,
          fill: hlFill,
          strokeWidth: 3 * invScale,
          dash: hlDash,
          listening: false,
        }),
      );
    }
  }
  activeLayer.batchDraw();
}

function scheduleRenderCanvas() {
  if (renderCanvasRaf) return;
  renderCanvasRaf = window.requestAnimationFrame(() => {
    renderCanvasRaf = 0;
    renderCanvas();
  });
}

function normalizeStatus(status) {
  if (status === 'resolved') return 'resolved';
  if (status === 'sent') return 'sent';
  return 'draft';
}

function shouldShowStatus(status) {
  const st = normalizeStatus(status);
  if (st === 'draft') return true;
  if (st === 'sent') return ui.historyMode !== 'hide';
  return ui.historyMode === 'show';
}

function getHistoryStats() {
  if (!ui.board) return { total: 0, anyVisible: false };
  let total = 0;
  let anyVisible = false;
  for (const c of ui.board.callouts) {
    const st = normalizeStatus(c.status);
    if (st === 'sent' || st === 'resolved') {
      total += 1;
      if (shouldShowStatus(st)) anyVisible = true;
    }
  }
  for (const s of ui.board.strokes) {
    const st = normalizeStatus(s.status);
    if (st === 'sent' || st === 'resolved') {
      total += 1;
      if (shouldShowStatus(st)) anyVisible = true;
    }
  }
  return { total, anyVisible };
}

function distPointToSeg(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx === 0 && dy === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function findStrokeAtWorld(wx, wy) {
  if (!ui.board) return null;
  const tol = 14 / Math.max(0.3, stage?.scaleX() || 1);
  const imgMap = new Map(ui.board.images.map((im) => [im.id, im]));
  for (let i = ui.board.strokes.length - 1; i >= 0; i -= 1) {
    const st = ui.board.strokes[i];
    if (!shouldShowStatus(st.status)) continue;
    const pts = st.points || [];
    if (pts.length < 2) continue;
    const im = st.targetImageId ? imgMap.get(st.targetImageId) : null;
    const toWorld = (idx) =>
      im ? [im.x + pts[idx] * im.width, im.y + pts[idx + 1] * im.height] : [pts[idx], pts[idx + 1]];
    if (pts.length === 2) {
      const [x0, y0] = toWorld(0);
      if (Math.hypot(wx - x0, wy - y0) <= tol) return st;
      continue;
    }
    for (let j = 0; j < pts.length - 3; j += 2) {
      const [x1, y1] = toWorld(j);
      const [x2, y2] = toWorld(j + 2);
      if (distPointToSeg(wx, wy, x1, y1, x2, y2) <= tol) return st;
    }
  }
  return null;
}

const deletingImageIds = new Set();

function getLinkEndpoints(lnk, imgMap, calMap) {
  const ref = imgMap.get(lnk.toImageId);
  if (!ref) return null;
  let r1 = null;
  let isMuted = false;
  if (lnk.fromCalloutId) {
    const co = calMap.get(lnk.fromCalloutId);
    if (!co) return null;
    const coState = normalizeStatus(co.status);
    if (!shouldShowStatus(coState)) return null;
    isMuted = coState === 'resolved' || coState === 'sent';
    r1 = getCalloutWorldRect(co);
  } else if (lnk.fromImageId) {
    const srcImg = imgMap.get(lnk.fromImageId);
    if (!srcImg) return null;
    r1 = { x: srcImg.x, y: srcImg.y, w: srcImg.width, h: srcImg.height };
  } else {
    return null;
  }

  const x1 = r1.x + r1.w / 2;
  const y1 = r1.y + r1.h / 2;
  const x2 = ref.x + ref.width / 2;
  const y2 = ref.y + ref.height / 2;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const targetX = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? ref.x : ref.x + ref.width) : x2;
  const targetY = Math.abs(dx) > Math.abs(dy) ? y2 : (dy > 0 ? ref.y : ref.y + ref.height);
  const startX = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? r1.x + r1.w : r1.x) : x1;
  const startY = Math.abs(dx) > Math.abs(dy) ? y1 : (dy > 0 ? r1.y + r1.h : r1.y);
  return { startX, startY, targetX, targetY, isMuted };
}

function findLinkAtWorld(wx, wy) {
  if (!ui.board || !ui.board.links?.length) return null;
  const tol = 14 / Math.max(0.3, stage?.scaleX() || 1);
  const imgMap = new Map(ui.board.images.map((i) => [i.id, i]));
  const calMap = new Map(ui.board.callouts.map((c) => [c.id, c]));
  for (let i = ui.board.links.length - 1; i >= 0; i -= 1) {
    const lnk = ui.board.links[i];
    const ep = getLinkEndpoints(lnk, imgMap, calMap);
    if (!ep) continue;
    if (distPointToSeg(wx, wy, ep.startX, ep.startY, ep.targetX, ep.targetY) <= tol) {
      return lnk;
    }
  }
  return null;
}

function deleteLinkById(linkId) {
  if (!ui.board || !linkId) return;
  pushUndoSnapshot();
  ui.board.links = ui.board.links.filter((l) => l.id !== linkId);
  if (ui.selectedLinkId === linkId) ui.selectedLinkId = null;
  renderCanvas();
  renderDrawer();
  scheduleSave();
  showToast('已删除参考连线');
}

async function copySelectedImageToClipboard(imageId) {
  if (!ui.board || !imageId) return;
  const img = ui.board.images.find((i) => i.id === imageId);
  if (!img) return;
  try {
    const res = await app.callServerTool({
      name: 'app_copy_image_to_clipboard',
      arguments: { boardId: ui.board.id, imageId },
    });
    const sc = res?.structuredContent;
    if (sc?.ok) {
      showToast(`已复制「${sc.label}」到剪贴板（原图 ${sc.origWidth}×${sc.origHeight}）`);
      return;
    }
    throw new Error(res?.content?.[0]?.text || 'copy failed');
  } catch (err) {
    // Fallback: browser Clipboard API with cached preview PNG
    try {
      const htmlImg = imageCache.get(`${ui.board.id}:${imageId}`);
      if (!htmlImg || !navigator.clipboard?.write || typeof window.ClipboardItem === 'undefined') {
        throw err;
      }
      const c = document.createElement('canvas');
      c.width = htmlImg.naturalWidth || htmlImg.width;
      c.height = htmlImg.naturalHeight || htmlImg.height;
      c.getContext('2d').drawImage(htmlImg, 0, 0);
      const blob = await new Promise((resolve) => c.toBlob(resolve, 'image/png'));
      if (!blob) throw err;
      await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blob })]);
      showToast(`已复制「${img.label}」到剪贴板`);
    } catch {
      showToast(`复制图片失败: ${err?.message || err}`, 3200);
    }
  }
}

async function deleteImageById(imageId) {
  if (!ui.board || !imageId || deletingImageIds.has(imageId)) return;
  deletingImageIds.add(imageId);
  try {
    // Flush any pending edit before deleting so debounced save never races with delete
    await flushSave();
    clearTimeout(saveTimer);
    ui.dirty = false;
    const res = await app.callServerTool({
      name: 'app_delete_image',
      arguments: { boardId: ui.board.id, imageId },
    });
    if (res?.structuredContent?.board) {
      ui.selectedImageIds.delete(imageId);
      ui.undoStack = [];
      applyBoardPayload({ board: res.structuredContent.board }, { preserveViewport: true, force: true });
    }
  } finally {
    deletingImageIds.delete(imageId);
  }
}

function closeModal(result) {
  if (!modalBackdropEl) return;
  modalBackdropEl.classList.add('hidden');
  const resolve = modalResolver;
  modalResolver = null;
  if (resolve) resolve(result);
}

function openConfirmModal({ title, description = '', confirmLabel = '确认', danger = false }) {
  return new Promise((resolve) => {
    if (modalResolver) modalResolver(false);
    modalResolver = resolve;
    modalTitleEl.textContent = title;
    modalDescEl.textContent = description;
    modalDescEl.classList.toggle('hidden', !description);
    modalInputEl.classList.add('hidden');
    modalOkBtnEl.textContent = confirmLabel;
    modalOkBtnEl.className = danger ? 'ab-btn ab-btn-danger' : 'ab-btn ab-btn-primary';
    modalBackdropEl.classList.remove('hidden');
    setTimeout(() => modalOkBtnEl.focus(), 10);
  });
}

function openPromptModal({ title, defaultValue = '', placeholder = '', confirmLabel = '确定' }) {
  return new Promise((resolve) => {
    if (modalResolver) modalResolver(null);
    modalResolver = resolve;
    modalTitleEl.textContent = title;
    modalDescEl.classList.add('hidden');
    modalInputEl.value = defaultValue;
    modalInputEl.placeholder = placeholder;
    modalInputEl.classList.remove('hidden');
    modalOkBtnEl.textContent = confirmLabel;
    modalOkBtnEl.className = 'ab-btn ab-btn-primary';
    modalBackdropEl.classList.remove('hidden');
    setTimeout(() => {
      modalInputEl.focus();
      modalInputEl.select();
    }, 10);
  });
}

async function clearBoardWithScope(scope) {
  if (!ui.board) return;
  if (scope === 'all') {
    const ok = await openConfirmModal({
      title: '清空整个画板',
      description: '将删除当前画板的所有图片、批注和笔划，此操作不可撤销。',
      confirmLabel: '确认清空',
      danger: true,
    });
    if (!ok) return;
  }
  await flushSave();
  const res = await app.callServerTool({
    name: 'app_clear_board',
    arguments: { boardId: ui.board.id, scope },
  });
  if (res?.structuredContent?.board) {
    ui.selectedImageIds.clear();
    ui.selectedCalloutId = null;
    ui.selectedStrokeId = null;
    ui.undoStack = [];
    closePopover();
    applyBoardPayload(
      { board: res.structuredContent.board },
      { preserveViewport: scope !== 'all', force: true },
    );
    showToast(scope === 'all' ? '已清空整个画板' : '已清空所有批注与笔划');
  }
}

function findOverlappingImages(rect, minOverlap = 6) {
  if (!ui.board) return [];
  const res = [];
  for (const im of ui.board.images) {
    const ix1 = Math.max(rect.x, im.x);
    const iy1 = Math.max(rect.y, im.y);
    const ix2 = Math.min(rect.x + rect.w, im.x + im.width);
    const iy2 = Math.min(rect.y + rect.h, im.y + im.height);
    if (ix2 - ix1 >= minOverlap && iy2 - iy1 >= minOverlap) {
      res.push(im);
    }
  }
  return res;
}

async function copyTextSafe(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function uid(prefix) {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}${Date.now().toString(36).slice(-3)}`;
}

function showToast(msg, duration = 2600) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.add('hidden');
  }, duration);
}

function getWorldPointFromClient(clientX, clientY) {
  const rect = stage.container().getBoundingClientRect();
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;
  return {
    x: (sx - stage.x()) / stage.scaleX(),
    y: (sy - stage.y()) / stage.scaleY(),
  };
}

function worldToScreen(wx, wy) {
  return {
    x: wx * stage.scaleX() + stage.x(),
    y: wy * stage.scaleY() + stage.y(),
  };
}

function simplifyRDP(flatPts, epsilon) {
  const n = Math.floor(flatPts.length / 2);
  if (n <= 2) return flatPts;
  const pts = [];
  for (let i = 0; i < n; i += 1) {
    pts.push([flatPts[i * 2], flatPts[i * 2 + 1]]);
  }

  function perpDist(p, a, b) {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    if (dx === 0 && dy === 0) {
      return Math.hypot(p[0] - a[0], p[1] - a[1]);
    }
    const t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy);
    const projX = a[0] + t * dx;
    const projY = a[1] + t * dy;
    return Math.hypot(p[0] - projX, p[1] - projY);
  }

  function rdp(list, eps) {
    let maxD = 0;
    let idx = 0;
    const end = list.length - 1;
    for (let i = 1; i < end; i += 1) {
      const d = perpDist(list[i], list[0], list[end]);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > eps) {
      const left = rdp(list.slice(0, idx + 1), eps);
      const right = rdp(list.slice(idx), eps);
      return left.slice(0, -1).concat(right);
    }
    return [list[0], list[end]];
  }

  const simplified = rdp(pts, epsilon);
  const out = [];
  for (const [x, y] of simplified) {
    out.push(Number(x.toFixed(2)), Number(y.toFixed(2)));
  }
  return out;
}

function findImageAtWorld(wx, wy) {
  if (!ui.board) return null;
  for (let i = ui.board.images.length - 1; i >= 0; i -= 1) {
    const im = ui.board.images[i];
    if (wx >= im.x && wx <= im.x + im.width && wy >= im.y && wy <= im.y + im.height) {
      return im;
    }
  }
  return null;
}

function pushUndoSnapshot() {
  if (!ui.board) return;
  const snap = JSON.stringify({
    images: ui.board.images,
    strokes: ui.board.strokes,
    callouts: ui.board.callouts,
    links: ui.board.links,
    nextAnnotationNum: ui.board.nextAnnotationNum,
  });
  ui.undoStack.push(snap);
  if (ui.undoStack.length > 30) {
    ui.undoStack.shift();
  }
}

function syncNextCalloutNum() {
  if (!ui.board) return;
  if (!ui.board.callouts || ui.board.callouts.length === 0) {
    ui.board.nextAnnotationNum = 1;
    return;
  }
  const maxNum = Math.max(...ui.board.callouts.map((c) => Number(c.num) || 0));
  ui.board.nextAnnotationNum = Math.max(1, maxNum + 1);
}

function findCalloutAtWorld(wx, wy) {
  if (!ui.board) return null;
  for (let i = ui.board.callouts.length - 1; i >= 0; i -= 1) {
    const co = ui.board.callouts[i];
    if (!shouldShowStatus(co.status)) continue;
    const r = getCalloutWorldRect(co);
    // Include badge area above box
    const topPad = 26 / Math.max(0.4, stage?.scaleX() || 1);
    if (wx >= r.x && wx <= r.x + r.w && wy >= r.y - topPad && wy <= r.y + r.h) {
      return co;
    }
  }
  return null;
}

function createLinkBetween(source, targetImg) {
  if (!ui.board || !source || !targetImg) return false;
  if (source.type === 'image' && source.id === targetImg.id) {
    showToast('请选择另一张图片作为参考终点');
    return false;
  }
  const exists = ui.board.links.some((l) =>
    source.type === 'callout'
      ? l.fromCalloutId === source.id && l.toImageId === targetImg.id
      : l.fromImageId === source.id && l.toImageId === targetImg.id,
  );
  if (exists) {
    showToast('这条连线已经存在');
    return false;
  }
  pushUndoSnapshot();
  ui.board.links.push({
    id: uid('lnk'),
    ...(source.type === 'callout' ? { fromCalloutId: source.id } : { fromImageId: source.id }),
    toImageId: targetImg.id,
    color: '#38bdf8',
  });
  scheduleSave();
  showToast(`已连线到「${targetImg.label}」`);
  return true;
}

function performUndo() {
  if (!ui.board || ui.undoStack.length === 0) {
    showToast('没有可撤销的操作');
    return;
  }
  const snap = JSON.parse(ui.undoStack.pop());
  ui.board.images = snap.images;
  ui.board.strokes = snap.strokes;
  ui.board.callouts = snap.callouts;
  ui.board.links = snap.links;
  syncNextCalloutNum();
  closePopover();
  renderCanvas();
  renderDrawer();
  scheduleSave();
  showToast('已撤销');
}

function scheduleViewportSave() {
  if (!ui.board || !stage) return;
  clearTimeout(viewportSaveTimer);
  viewportSaveTimer = setTimeout(async () => {
    if (!ui.board || !stage) return;
    try {
      await app.callServerTool({
        name: 'app_save_viewport',
        arguments: {
          boardId: ui.board.id,
          viewport: { x: stage.x(), y: stage.y(), scale: stage.scaleX() },
        },
      });
    } catch {}
  }, 400);
}

function scheduleSave() {
  if (!ui.board) return;
  ui.dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    flushSave();
  }, 300);
}

async function flushSave() {
  clearTimeout(saveTimer);
  if (!ui.board || !ui.dirty) return;
  ui.dirty = false;
  const b = ui.board;
  try {
    const res = await app.callServerTool({
      name: 'app_save_board',
      arguments: {
        boardId: b.id,
        viewport: { x: stage.x(), y: stage.y(), scale: stage.scaleX() },
        images: b.images,
        strokes: b.strokes,
        callouts: b.callouts,
        links: b.links,
        nextAnnotationNum: b.nextAnnotationNum,
      },
    });
    const sc = res?.structuredContent;
    if (sc && Number.isFinite(sc.version)) {
      b.version = sc.version;
    }
  } catch (err) {
    console.error('[ArtBoard] save failed:', err);
  }
}

function queuePreviewFetch(boardId, imageId) {
  const key = `${boardId}:${imageId}`;
  if (imageCache.has(key) || imageLoading.has(key)) return;
  imageLoading.add(key);
  previewQueue.push({ boardId, imageId, key });
  pumpPreviewQueue();
}

function pumpPreviewQueue() {
  while (activePreviewFetches < MAX_CONCURRENT_PREVIEWS && previewQueue.length > 0) {
    const task = previewQueue.shift();
    activePreviewFetches += 1;
    (async () => {
      try {
        const res = await app.callServerTool({
          name: 'app_get_image_preview',
          arguments: { boardId: task.boardId, imageId: task.imageId },
        });
        const dataUrl = res?.structuredContent?.dataUrl;
        if (dataUrl) {
          await loadHtmlImage(task.key, dataUrl);
          if (ui.board && ui.board.id === task.boardId) {
            scheduleRenderCanvas();
          }
        }
      } catch (err) {
        console.error('[ArtBoard] preview load failed:', err);
      } finally {
        imageLoading.delete(task.key);
        activePreviewFetches -= 1;
        pumpPreviewQueue();
      }
    })();
  }
}

function loadHtmlImage(cacheKey, dataUrl) {
  return new Promise((resolve) => {
    const img = new window.Image();
    img.onload = () => {
      imageCache.set(cacheKey, img);
      resolve(img);
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

function applyBoardPayload(sc, { preserveViewport = false, force = false } = {}) {
  if (!sc || !sc.board) return;
  if (
    !force &&
    ui.board &&
    sc.board.id === ui.board.id &&
    Number.isFinite(sc.board.version) &&
    Number.isFinite(ui.board.version) &&
    sc.board.version < ui.board.version
  ) {
    return;
  }
  const prevBoardId = ui.board?.id;
  ui.board = sc.board;
  if (Array.isArray(sc.boards)) ui.boards = sc.boards;
  if (sc.activeBoardId) ui.activeBoardId = sc.activeBoardId;

  // Clean stale selection
  const validImgIds = new Set(ui.board.images.map((i) => i.id));
  for (const id of Array.from(ui.selectedImageIds)) {
    if (!validImgIds.has(id)) ui.selectedImageIds.delete(id);
  }
  if (ui.selectedCalloutId && !ui.board.callouts.some((c) => c.id === ui.selectedCalloutId)) {
    ui.selectedCalloutId = null;
  }
  if (ui.selectedStrokeId && !ui.board.strokes.some((s) => s.id === ui.selectedStrokeId)) {
    ui.selectedStrokeId = null;
  }
  if (ui.selectedLinkId && !ui.board.links.some((l) => l.id === ui.selectedLinkId)) {
    ui.selectedLinkId = null;
  }

  if (!preserveViewport || prevBoardId !== ui.board.id) {
    const vp = ui.board.viewport || { x: 40, y: 40, scale: 1 };
    stage.position({ x: vp.x || 0, y: vp.y || 0 });
    stage.scale({ x: vp.scale || 1, y: vp.scale || 1 });
    ui.undoStack = [];
  }

  for (const im of ui.board.images) {
    queuePreviewFetch(ui.board.id, im.id);
  }

  renderBoardSelector();
  renderCanvas();
  renderDrawer();
  updateSendButtons();

  if (sc.focusImageId) {
    const target = ui.board.images.find((i) => i.id === sc.focusImageId);
    if (target) {
      fitImageInView(target);
    }
  }
}

function fitImageInView(img) {
  if (!stage || !img) return;
  const sw = stage.width();
  const sh = stage.height();
  const pad = 44;
  const scaleX = (sw - pad * 2) / Math.max(1, img.width);
  const scaleY = (sh - pad * 2) / Math.max(1, img.height);
  const nextScale = Math.max(0.1, Math.min(3.5, Math.min(scaleX, scaleY)));
  const nx = sw / 2 - (img.x + img.width / 2) * nextScale;
  const ny = sh / 2 - (img.y + img.height / 2) * nextScale;
  stage.scale({ x: nextScale, y: nextScale });
  stage.position({ x: nx, y: ny });
  drawGrid();
  stage.batchDraw();
  scheduleViewportSave();
}

function fitAllInView() {
  if (!stage || !ui.board || ui.board.images.length === 0) {
    if (stage) {
      stage.scale({ x: 1, y: 1 });
      stage.position({ x: 40, y: 40 });
      drawGrid();
      stage.batchDraw();
    }
    return;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const im of ui.board.images) {
    minX = Math.min(minX, im.x);
    minY = Math.min(minY, im.y - 26);
    maxX = Math.max(maxX, im.x + im.width);
    maxY = Math.max(maxY, im.y + im.height);
  }
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const sw = stage.width();
  const sh = stage.height();
  const pad = 40;
  const nextScale = Math.max(0.08, Math.min(2.5, Math.min((sw - pad * 2) / bw, (sh - pad * 2) / bh)));
  const nx = sw / 2 - (minX + bw / 2) * nextScale;
  const ny = sh / 2 - (minY + bh / 2) * nextScale;
  stage.scale({ x: nextScale, y: nextScale });
  stage.position({ x: nx, y: ny });
  drawGrid();
  stage.batchDraw();
  scheduleViewportSave();
}

function focusCallout(callout) {
  if (!callout || !ui.board) return;
  if (callout.targetImageId) {
    const im = ui.board.images.find((i) => i.id === callout.targetImageId);
    if (im) {
      const cx = im.x + (callout.x + callout.w / 2) * im.width;
      const cy = im.y + (callout.y + callout.h / 2) * im.height;
      const sw = stage.width();
      const sh = stage.height();
      const scale = Math.max(stage.scaleX(), 1.1);
      stage.scale({ x: scale, y: scale });
      stage.position({ x: sw / 2 - cx * scale, y: sh / 2 - cy * scale });
      drawGrid();
      stage.batchDraw();
      return;
    }
  }
  const sw = stage.width();
  const sh = stage.height();
  const scale = Math.max(stage.scaleX(), 1);
  stage.scale({ x: scale, y: scale });
  stage.position({
    x: sw / 2 - (callout.x + callout.w / 2) * scale,
    y: sh / 2 - (callout.y + callout.h / 2) * scale,
  });
  drawGrid();
  stage.batchDraw();
}

function drawGrid() {
  if (!bgLayer || !stage) return;
  bgLayer.destroyChildren();
  const scale = stage.scaleX();
  let step = 32;
  if (scale < 0.35) step = 128;
  else if (scale < 0.7) step = 64;

  const startX = Math.floor(-stage.x() / scale / step) * step - step;
  const startY = Math.floor(-stage.y() / scale / step) * step - step;
  const endX = startX + stage.width() / scale + step * 3;
  const endY = startY + stage.height() / scale + step * 3;

  const dotColor = ui.isDark ? 'rgba(255,255,255,0.10)' : 'rgba(15,23,42,0.12)';
  const shape = new Konva.Shape({
    listening: false,
    sceneFunc(ctx) {
      ctx.fillStyle = dotColor;
      const r = Math.max(0.8, 1.2 / scale);
      for (let x = startX; x <= endX; x += step) {
        for (let y = startY; y <= endY; y += step) {
          ctx.fillRect(x - r, y - r, r * 2, r * 2);
        }
      }
    },
  });
  bgLayer.add(shape);
  bgLayer.batchDraw();
}

function getCalloutWorldRect(callout) {
  if (!ui.board) return { x: 0, y: 0, w: 60, h: 40 };
  if (callout.targetImageId) {
    const im = ui.board.images.find((i) => i.id === callout.targetImageId);
    if (im) {
      return {
        x: im.x + callout.x * im.width,
        y: im.y + callout.y * im.height,
        w: callout.w * im.width,
        h: callout.h * im.height,
      };
    }
  }
  return { x: callout.x, y: callout.y, w: callout.w, h: callout.h };
}

function renderLinks() {
  if (!linksGroup || !ui.board) return;
  linksGroup.destroyChildren();
  const imgMap = new Map(ui.board.images.map((i) => [i.id, i]));
  const calMap = new Map(ui.board.callouts.map((c) => [c.id, c]));
  const canInteract = ui.tool === 'select' || ui.tool === 'link';

  for (const lnk of ui.board.links) {
    const ep = getLinkEndpoints(lnk, imgMap, calMap);
    if (!ep) continue;
    const isSel = ui.selectedLinkId === lnk.id;
    const arrowColor = isSel ? '#38bdf8' : ep.isMuted ? '#9ca3af' : lnk.color || '#38bdf8';

    if (isSel) {
      linksGroup.add(
        new Konva.Line({
          points: [ep.startX, ep.startY, ep.targetX, ep.targetY],
          stroke: '#38bdf8',
          strokeWidth: 9,
          lineCap: 'round',
          opacity: 0.45,
          listening: false,
        }),
      );
    }

    const arrow = new Konva.Arrow({
      points: [ep.startX, ep.startY, ep.targetX, ep.targetY],
      stroke: arrowColor,
      fill: arrowColor,
      strokeWidth: isSel ? 3.5 : 2.5,
      dash: [8, 5],
      pointerLength: 9,
      pointerWidth: 8,
      opacity: isSel ? 1 : ep.isMuted ? 0.45 : 0.92,
      hitStrokeWidth: 18,
      listening: canInteract,
    });
    if (canInteract) {
      arrow.on('click tap', (e) => {
        if (e.evt.button !== 0) return;
        e.cancelBubble = true;
        closeContextMenu();
        savePopoverText();
        ui.selectedLinkId = lnk.id;
        ui.selectedImageIds.clear();
        ui.selectedCalloutId = null;
        ui.selectedStrokeId = null;
        renderCanvas();
        renderDrawer();
        showToast('已选中连线（按 Delete、双击或右键可删除）', 2000);
      });
      arrow.on('dblclick dbltap', (e) => {
        e.cancelBubble = true;
        deleteLinkById(lnk.id);
      });
    }
    linksGroup.add(arrow);
  }
}

function buildCalloutNode(co, parentImg) {
  const st = normalizeStatus(co.status);
  const isResolved = st === 'resolved';
  const isSent = st === 'sent';
  const isGroup = !parentImg && Array.isArray(co.groupImageIds) && co.groupImageIds.length >= 2;
  const bx = parentImg ? co.x * parentImg.width : co.x;
  const by = parentImg ? co.y * parentImg.height : co.y;
  const bw = parentImg ? co.w * parentImg.width : co.w;
  const bh = parentImg ? co.h * parentImg.height : co.h;
  const col = isSent || isResolved ? '#9ca3af' : co.color || '#ff3b30';
  const isSelected =
    ui.selectedCalloutId === co.id ||
    (ui.linkSource?.type === 'callout' && ui.linkSource.id === co.id);

  const g = new Konva.Group({
    id: `co_${co.id}`,
    x: bx,
    y: by,
    opacity: isResolved ? 0.32 : isSent ? 0.62 : 1,
    draggable: ui.tool === 'select',
  });

  const rect = new Konva.Rect({
    x: 0,
    y: 0,
    width: Math.max(12, bw),
    height: Math.max(12, bh),
    stroke: col,
    strokeWidth: isSelected ? 3 : isGroup ? 2.5 : 2,
    dash: isResolved || isSent || isGroup ? [7, 4] : undefined,
    fill: isSent || isResolved ? 'rgba(156,163,175,0.12)' : `${col}22`,
    cornerRadius: isGroup ? 6 : 3,
  });
  g.add(rect);

  let badgeText = `#${co.num}`;
  if (isGroup) badgeText += ` 组·${co.groupImageIds.length}图`;
  if (isSent) badgeText += ' 已发';
  else if (isResolved) badgeText += ' ✓';
  const badgeW = Math.max(28, badgeText.length * 8.5 + 12);
  const badgeH = 20;
  const badgeY = by > 24 ? -badgeH - 3 : 3;

  const badgeRect = new Konva.Rect({
    x: 0,
    y: badgeY,
    width: badgeW,
    height: badgeH,
    fill: col,
    cornerRadius: 6,
    stroke: '#ffffff',
    strokeWidth: 1.2,
  });
  const badgeLabel = new Konva.Text({
    x: 0,
    y: badgeY + 4,
    width: badgeW,
    align: 'center',
    text: badgeText,
    fontSize: 10.5,
    fontStyle: 'bold',
    fill:
      col.toLowerCase() === '#ffcc00' ||
      col.toLowerCase() === '#ffffff' ||
      col.toLowerCase() === '#9ca3af'
        ? '#111827'
        : '#ffffff',
    listening: false,
  });
  g.add(badgeRect, badgeLabel);

  // On-canvas feedback text preview pill beside badge
  const rawNote = String(co.text || '').trim();
  if (rawNote) {
    const snippet = rawNote.length > 18 ? `${rawNote.slice(0, 18)}…` : rawNote;
    const pillX = badgeW + 4;
    const estW = Math.min(200, Math.max(46, snippet.length * 10 + 14));
    const noteBg = new Konva.Rect({
      x: pillX,
      y: badgeY,
      width: estW,
      height: badgeH,
      fill: ui.isDark ? 'rgba(17,24,39,0.88)' : 'rgba(255,255,255,0.94)',
      stroke: col,
      strokeWidth: 1,
      cornerRadius: 6,
    });
    const noteTxt = new Konva.Text({
      x: pillX + 6,
      y: badgeY + 4,
      width: estW - 12,
      height: 14,
      text: snippet,
      fontSize: 10.5,
      fill: ui.isDark ? '#f3f4f6' : '#111827',
      ellipsis: true,
      wrap: 'none',
      listening: false,
    });
    g.add(noteBg, noteTxt);
  }

  g.on('click tap', (e) => {
    if (ui.tool === 'link') return; // Handled uniformly by link mousedown/mouseup
    e.cancelBubble = true;
    closeContextMenu();
    ui.selectedCalloutId = co.id;
    ui.selectedImageIds.clear();
    renderCanvas();
    openCalloutPopover(co);
  });

  g.on('dragend', () => {
    pushUndoSnapshot();
    if (parentImg) {
      co.x = Math.max(0, Math.min(1 - co.w, g.x() / parentImg.width));
      co.y = Math.max(0, Math.min(1 - co.h, g.y() / parentImg.height));
      g.position({ x: co.x * parentImg.width, y: co.y * parentImg.height });
    } else {
      co.x = Math.round(g.x());
      co.y = Math.round(g.y());
      const cov = findOverlappingImages({ x: co.x, y: co.y, w: co.w, h: co.h });
      co.groupImageIds = cov.length >= 2 ? cov.map((im) => im.id) : undefined;
      renderCanvas();
    }
    renderLinks();
    contentLayer.batchDraw();
    renderDrawer();
    scheduleSave();
  });

  g.on('dragmove', () => {
    if (parentImg) {
      co.x = g.x() / parentImg.width;
      co.y = g.y() / parentImg.height;
    } else {
      co.x = g.x();
      co.y = g.y();
    }
    renderLinks();
  });

  return g;
}

function renderCanvas() {
  if (!stage || !contentLayer) return;
  drawGrid();
  imagesGroup.destroyChildren();
  unboundGroup.destroyChildren();
  transformer.nodes([]);

  const board = ui.board;
  if (!board) return;

  emptyHintEl.classList.toggle('hidden', board.images.length > 0 || board.callouts.length > 0);

  const selectedNodes = [];

  for (const im of board.images) {
    const isSel = ui.selectedImageIds.has(im.id);
    const group = new Konva.Group({
      id: `img_${im.id}`,
      x: im.x,
      y: im.y,
      draggable: ui.tool === 'select',
    });

    // Header pill above image
    const isRef = im.kind === 'reference';
    const headerBg = new Konva.Rect({
      x: 0,
      y: -22,
      width: im.width,
      height: 20,
      fill: ui.isDark ? 'rgba(24,28,36,0.92)' : 'rgba(255,255,255,0.92)',
      stroke: isSel ? '#38bdf8' : ui.isDark ? '#2b3240' : '#d8dee9',
      strokeWidth: 1,
      cornerRadius: [6, 6, 0, 0],
    });
    const tagBg = new Konva.Rect({
      x: 4,
      y: -19,
      width: 44,
      height: 14,
      fill: isRef ? '#0284c7' : '#7c3aed',
      cornerRadius: 4,
      listening: false,
    });
    const tagTxt = new Konva.Text({
      x: 4,
      y: -17,
      width: 44,
      align: 'center',
      text: isRef ? '参考图' : 'AI产出',
      fontSize: 9.5,
      fontStyle: 'bold',
      fill: '#ffffff',
      listening: false,
    });
    const titleTxt = new Konva.Text({
      x: 54,
      y: -17,
      width: Math.max(20, im.width - 80),
      height: 14,
      text: im.label || im.id,
      fontSize: 11,
      fill: ui.isDark ? '#e5e7eb' : '#1f2937',
      ellipsis: true,
      wrap: 'none',
      listening: false,
    });
    const delBtnBg = new Konva.Rect({
      x: im.width - 20,
      y: -20,
      width: 16,
      height: 16,
      cornerRadius: 4,
      fill: 'transparent',
    });
    const delBtnTxt = new Konva.Text({
      x: im.width - 20,
      y: -19,
      width: 16,
      height: 16,
      align: 'center',
      text: '×',
      fontSize: 13,
      fontStyle: 'bold',
      fill: ui.isDark ? '#9ca3af' : '#6b7280',
      listening: false,
    });
    delBtnBg.on('mouseenter', () => {
      delBtnBg.fill('rgba(239,68,68,0.22)');
      delBtnTxt.fill('#ef4444');
      stage.container().style.cursor = 'pointer';
      contentLayer.batchDraw();
    });
    delBtnBg.on('mouseleave', () => {
      delBtnBg.fill('transparent');
      delBtnTxt.fill(ui.isDark ? '#9ca3af' : '#6b7280');
      updateCursor();
      contentLayer.batchDraw();
    });
    delBtnBg.on('mousedown', (e) => {
      e.cancelBubble = true;
    });
    delBtnBg.on('click tap', async (e) => {
      if (e.evt.button !== 0) return;
      e.cancelBubble = true;
      closeContextMenu();
      ui.selectedImageIds.clear();
      await deleteImageById(im.id);
      showToast(`已删除「${im.label}」`);
    });
    group.add(headerBg, tagBg, tagTxt, titleTxt, delBtnBg, delBtnTxt);

    // Image body frame
    const frameRect = new Konva.Rect({
      x: 0,
      y: 0,
      width: im.width,
      height: im.height,
      fill: ui.isDark ? '#181c24' : '#e5e7eb',
      stroke: isSel ? '#38bdf8' : ui.isDark ? '#323a48' : '#cbd5e1',
      strokeWidth: isSel ? 2.5 : 1,
    });
    group.add(frameRect);

    const cacheKey = `${board.id}:${im.id}`;
    const htmlImg = imageCache.get(cacheKey);
    if (htmlImg) {
      const kImg = new Konva.Image({
        x: 0,
        y: 0,
        width: im.width,
        height: im.height,
        image: htmlImg,
        listening: false,
      });
      group.add(kImg);
    } else {
      const loadingTxt = new Konva.Text({
        x: 0,
        y: im.height / 2 - 8,
        width: im.width,
        align: 'center',
        text: '加载预览中…',
        fontSize: 12,
        fill: '#9ca3af',
        listening: false,
      });
      group.add(loadingTxt);
      queuePreviewFetch(board.id, im.id);
    }

    // Bound strokes (selectable in Select mode, listening: false while drawing)
    for (const st of board.strokes) {
      if (st.targetImageId !== im.id) continue;
      const stState = normalizeStatus(st.status);
      if (!shouldShowStatus(stState)) continue;
      const pts = [];
      for (let i = 0; i < st.points.length - 1; i += 2) {
        pts.push(st.points[i] * im.width, st.points[i + 1] * im.height);
      }
      const wRatio = st.widthRatio ?? (st.width || 4) / 640;
      const sw = Math.max(1.5, wRatio * im.width);
      const isStrokeSel = ui.selectedStrokeId === st.id;
      if (isStrokeSel) {
        group.add(
          new Konva.Line({
            points: pts,
            stroke: '#38bdf8',
            strokeWidth: sw + 6,
            lineCap: 'round',
            lineJoin: 'round',
            tension: 0.3,
            opacity: 0.55,
            listening: false,
          }),
        );
      }
      const line = new Konva.Line({
        points: pts,
        stroke: stState === 'sent' || stState === 'resolved' ? '#9ca3af' : st.color || '#ff3b30',
        strokeWidth: sw,
        lineCap: 'round',
        lineJoin: 'round',
        tension: 0.3,
        opacity: stState === 'resolved' ? 0.25 : stState === 'sent' ? 0.48 : 0.92,
        listening: ui.tool === 'select',
        hitStrokeWidth: 16,
      });
      if (ui.tool === 'select') {
        line.on('click tap', (e) => {
          if (e.evt.button !== 0) return;
          e.cancelBubble = true;
          closeContextMenu();
          savePopoverText();
          ui.selectedStrokeId = st.id;
          ui.selectedCalloutId = null;
          ui.selectedLinkId = null;
          ui.selectedImageIds.clear();
          renderCanvas();
          renderDrawer();
          showToast('已选中笔划（按 Delete 或右键可删除）', 1800);
        });
      }
      group.add(line);
    }

    // Bound callouts
    for (const co of board.callouts) {
      if (co.targetImageId !== im.id) continue;
      if (!shouldShowStatus(co.status)) continue;
      group.add(buildCalloutNode(co, im));
    }

    // Events on image group
    group.on('click tap', (e) => {
      if (e.evt.button !== 0 || ui.tool === 'link') return;
      e.cancelBubble = true;
      closeContextMenu();
      savePopoverText();

      if (ui.tool === 'select') {
        ui.selectedCalloutId = null;
        ui.selectedStrokeId = null;
        ui.selectedLinkId = null;
        if (e.evt.shiftKey) {
          const next = new Set(ui.selectedImageIds);
          if (next.has(im.id)) next.delete(im.id);
          else next.add(im.id);
          setSelectedImages(next);
        } else if (e.evt.ctrlKey || e.evt.metaKey) {
          const next = new Set(ui.selectedImageIds);
          next.delete(im.id);
          setSelectedImages(next);
        } else {
          setSelectedImages([im.id]);
        }
        renderCanvas();
        renderDrawer();
      }
    });

    group.on('dblclick dbltap', (e) => {
      e.cancelBubble = true;
      if (ui.tool === 'select') {
        fitImageInView(im);
      }
    });

    group.on('dragstart', () => {
      pushUndoSnapshot();
      closePopover();
      if (ui.selectedImageIds.has(im.id) && ui.selectedImageIds.size > 1) {
        const peers = [];
        for (const other of board.images) {
          if (other.id === im.id || !ui.selectedImageIds.has(other.id)) continue;
          const peerNode = imagesGroup.findOne(`#img_${other.id}`);
          peers.push({ im: other, node: peerNode, startX: other.x, startY: other.y });
        }
        multiDragState = { leadId: im.id, startX: im.x, startY: im.y, peers };
      } else {
        multiDragState = null;
      }
    });

    group.on('dragmove', () => {
      im.x = group.x();
      im.y = group.y();
      if (multiDragState && multiDragState.leadId === im.id) {
        const dx = im.x - multiDragState.startX;
        const dy = im.y - multiDragState.startY;
        for (const peer of multiDragState.peers) {
          peer.im.x = peer.startX + dx;
          peer.im.y = peer.startY + dy;
          peer.node?.position({ x: peer.im.x, y: peer.im.y });
        }
      }
      renderLinks();
    });

    group.on('dragend', () => {
      im.x = Math.round(group.x());
      im.y = Math.round(group.y());
      group.position({ x: im.x, y: im.y });
      if (multiDragState && multiDragState.leadId === im.id) {
        const dx = im.x - multiDragState.startX;
        const dy = im.y - multiDragState.startY;
        for (const peer of multiDragState.peers) {
          peer.im.x = Math.round(peer.startX + dx);
          peer.im.y = Math.round(peer.startY + dy);
          peer.node?.position({ x: peer.im.x, y: peer.im.y });
        }
        multiDragState = null;
      }
      renderLinks();
      contentLayer.batchDraw();
      scheduleSave();
    });

    group.on('transformend', () => {
      const sx = group.scaleX();
      const sy = group.scaleY();
      if (Math.abs(sx - 1) > 0.001 || Math.abs(sy - 1) > 0.001) {
        pushUndoSnapshot();
        im.x = Math.round(group.x());
        im.y = Math.round(group.y());
        im.width = Math.max(80, Math.round(im.width * sx));
        im.height = Math.max(60, Math.round(im.height * sy));
        group.scale({ x: 1, y: 1 });
        renderCanvas();
        scheduleSave();
      }
    });

    imagesGroup.add(group);
    if (isSel && ui.tool === 'select') {
      selectedNodes.push(group);
    }
  }

  // Unbound strokes (selectable & deletable in Select mode)
  for (const st of board.strokes) {
    if (st.targetImageId) continue;
    const stState = normalizeStatus(st.status);
    if (!shouldShowStatus(stState)) continue;
    const sw = st.width || 4;
    const isStrokeSel = ui.selectedStrokeId === st.id;
    if (isStrokeSel) {
      unboundGroup.add(
        new Konva.Line({
          points: st.points,
          stroke: '#38bdf8',
          strokeWidth: sw + 6,
          lineCap: 'round',
          lineJoin: 'round',
          tension: 0.3,
          opacity: 0.55,
          listening: false,
        }),
      );
    }
    const line = new Konva.Line({
      points: st.points,
      stroke: stState === 'sent' || stState === 'resolved' ? '#9ca3af' : st.color || '#ff3b30',
      strokeWidth: sw,
      lineCap: 'round',
      lineJoin: 'round',
      tension: 0.3,
      opacity: stState === 'resolved' ? 0.25 : stState === 'sent' ? 0.48 : 0.92,
      listening: ui.tool === 'select',
      hitStrokeWidth: 16,
    });
    if (ui.tool === 'select') {
      line.on('click tap', (e) => {
        if (e.evt.button !== 0) return;
        e.cancelBubble = true;
        closeContextMenu();
        savePopoverText();
        ui.selectedStrokeId = st.id;
        ui.selectedCalloutId = null;
        ui.selectedImageIds.clear();
        renderCanvas();
        renderDrawer();
        showToast('已选中自由笔划（按 Delete 或右键可删除）', 1800);
      });
    }
    unboundGroup.add(line);
  }

  // Unbound & multi-image group callouts
  for (const co of board.callouts) {
    if (co.targetImageId) continue;
    if (!shouldShowStatus(co.status)) continue;
    unboundGroup.add(buildCalloutNode(co, null));
  }

  renderLinks();

  if (selectedNodes.length === 1) {
    transformer.nodes(selectedNodes);
  }
  contentLayer.batchDraw();
}

function setTool(tool) {
  cancelMarquee();
  savePopoverText();
  ui.tool = tool;
  if (tool !== 'link') {
    ui.linkSource = null;
  }
  if (tool !== 'select') {
    transformer?.nodes([]);
  }
  rootEl.querySelectorAll('[data-tool]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  });
  subbarEl.classList.toggle('hidden', tool !== 'brush');
  updateLinkBanner();
  updateCursor();
  renderCanvas();
}

function updateCursor() {
  if (!stage) return;
  const el = stage.container();
  if (panState) {
    el.style.cursor = 'grabbing';
  } else if (ui.spaceDown) {
    el.style.cursor = 'grab';
  } else if (ui.tool === 'brush' || ui.tool === 'callout') {
    el.style.cursor = 'crosshair';
  } else if (ui.tool === 'link') {
    el.style.cursor = 'pointer';
  } else {
    el.style.cursor = 'default';
  }
}

function updateLinkBanner() {
  if (!linkBannerEl) return;
  if (ui.tool !== 'link') {
    linkBannerEl.classList.add('hidden');
    return;
  }
  linkBannerEl.classList.remove('hidden');
  if (ui.linkSource?.type === 'callout') {
    const co = ui.board?.callouts.find((c) => c.id === ui.linkSource.id);
    linkBannerEl.textContent = `已选起点 #${co?.num ?? '?'}：请点击目标参考图完成连线（Esc 取消）`;
  } else if (ui.linkSource?.type === 'image') {
    const im = ui.board?.images.find((i) => i.id === ui.linkSource.id);
    linkBannerEl.textContent = `已选起点「${im?.label ?? '图片'}」：请点击另一张参考图完成连线（Esc 取消）`;
  } else {
    linkBannerEl.textContent = '连线模式：从 #批注框 或 图片 拖到参考图（或依次点击起点和终点，双击箭头可删除）';
  }
}

function openCalloutPopover(co) {
  if (!co || !popoverEl) return;
  ui.editingCalloutId = co.id;
  const wr = getCalloutWorldRect(co);
  const scr = worldToScreen(wr.x + wr.w, wr.y);
  const maxX = Math.max(8, stageWrapEl.clientWidth - 252);
  const maxY = Math.max(8, stageWrapEl.clientHeight - 140);
  popoverEl.style.left = `${Math.max(8, Math.min(maxX, scr.x + 8))}px`;
  popoverEl.style.top = `${Math.max(8, Math.min(maxY, scr.y))}px`;
  popoverTitleEl.textContent = `批注 #${co.num}`;
  popoverTextareaEl.value = co.text || '';
  popoverEl.classList.remove('hidden');
  setTimeout(() => popoverTextareaEl.focus(), 10);
}

function closePopover() {
  if (!popoverEl) return;
  ui.editingCalloutId = null;
  popoverEl.classList.add('hidden');
}

function savePopoverText() {
  if (!ui.board || !ui.editingCalloutId) return;
  const co = ui.board.callouts.find((c) => c.id === ui.editingCalloutId);
  if (co) {
    const nextText = popoverTextareaEl.value.trim();
    if (co.text !== nextText) {
      co.text = nextText;
      renderCanvas();
      renderDrawer();
      scheduleSave();
    }
  }
  closePopover();
}

function openContextMenu(clientX, clientY, target) {
  if (!ctxMenuEl || !target) return;
  const wrapRect = stageWrapEl.getBoundingClientRect();
  const x = Math.max(6, Math.min(wrapRect.width - 160, clientX - wrapRect.left));
  const y = Math.max(6, Math.min(wrapRect.height - 150, clientY - wrapRect.top));
  ctxMenuEl.style.left = `${x}px`;
  ctxMenuEl.style.top = `${y}px`;
  ctxMenuEl.innerHTML = '';

  const addItem = (label, onClick, danger = false) => {
    const btn = document.createElement('button');
    btn.className = `ab-ctx-item${danger ? ' danger' : ''}`;
    btn.textContent = label;
    btn.onclick = () => {
      closeContextMenu();
      onClick();
    };
    ctxMenuEl.appendChild(btn);
  };

  if (target.type === 'image') {
    const im = target.image;
    addItem('居中放大查看', () => fitImageInView(im));
    addItem('复制图片 (Ctrl+C)', () => copySelectedImageToClipboard(im.id));
    addItem(
      im.kind === 'reference' ? '标记为「AI产出」' : '标记为「参考图」',
      () => {
        pushUndoSnapshot();
        im.kind = im.kind === 'reference' ? 'output' : 'reference';
        renderCanvas();
        scheduleSave();
      },
    );
    addItem(
      '删除此图片',
      async () => {
        await deleteImageById(im.id);
        showToast(`已删除「${im.label}」`);
      },
      true,
    );
  } else if (target.type === 'link') {
    const lnk = target.link;
    addItem('删除此连线', () => deleteLinkById(lnk.id), true);
  } else if (target.type === 'stroke') {
    const st = target.stroke;
    const state = normalizeStatus(st.status);
    if (state !== 'draft') {
      addItem('恢复为待发送', () => {
        pushUndoSnapshot();
        st.status = 'draft';
        renderCanvas();
        renderDrawer();
        scheduleSave();
      });
    }
    if (state !== 'resolved') {
      addItem('标记为已解决（隐藏）', () => {
        pushUndoSnapshot();
        st.status = 'resolved';
        if (ui.selectedStrokeId === st.id) ui.selectedStrokeId = null;
        renderCanvas();
        renderDrawer();
        scheduleSave();
      });
    }
    addItem(
      '删除此笔划',
      () => {
        pushUndoSnapshot();
        ui.board.strokes = ui.board.strokes.filter((s) => s.id !== st.id);
        if (ui.selectedStrokeId === st.id) ui.selectedStrokeId = null;
        renderCanvas();
        renderDrawer();
        scheduleSave();
        showToast('已删除笔划');
      },
      true,
    );
  } else if (target.type === 'clear_menu') {
    addItem('清空所有批注与笔划（保留图片）', () => clearBoardWithScope('annotations'));
    addItem('清空整个画板（含图片）', () => clearBoardWithScope('all'), true);
  } else if (target.type === 'canvas') {
    addItem('适应全部视图 (F)', () => fitAllInView());
    addItem('清空所有批注与笔划（保留图片）', () => clearBoardWithScope('annotations'));
    addItem('清空整个画板（含图片）', () => clearBoardWithScope('all'), true);
  } else if (target.type === 'callout') {
    const co = target.callout;
    const st = normalizeStatus(co.status);
    addItem('编辑批注文字', () => openCalloutPopover(co));
    if (st !== 'draft') {
      addItem('恢复为待发送（重发）', () => {
        pushUndoSnapshot();
        co.status = 'draft';
        renderCanvas();
        renderDrawer();
        updateSendButtons();
        scheduleSave();
      });
    }
    if (st !== 'resolved') {
      addItem('标记为已解决（隐藏）', () => {
        pushUndoSnapshot();
        co.status = 'resolved';
        renderCanvas();
        renderDrawer();
        updateSendButtons();
        scheduleSave();
      });
    }
    addItem(
      '删除批注',
      () => {
        pushUndoSnapshot();
        ui.board.callouts = ui.board.callouts.filter((c) => c.id !== co.id);
        ui.board.links = ui.board.links.filter((l) => l.fromCalloutId !== co.id);
        syncNextCalloutNum();
        renderCanvas();
        renderDrawer();
        updateSendButtons();
        scheduleSave();
      },
      true,
    );
  }

  ctxMenuEl.classList.remove('hidden');
}

function closeContextMenu() {
  if (ctxMenuEl) ctxMenuEl.classList.add('hidden');
}

function renderBoardSelector() {
  if (!boardSelectEl) return;
  boardSelectEl.innerHTML = '';
  for (const b of ui.boards) {
    const opt = document.createElement('option');
    opt.value = b.id;
    opt.textContent = b.name;
    if (ui.board && b.id === ui.board.id) opt.selected = true;
    boardSelectEl.appendChild(opt);
  }
  if (deleteBoardBtnEl) {
    const canDelete = ui.boards.length > 1;
    deleteBoardBtnEl.disabled = !canDelete;
    deleteBoardBtnEl.title = canDelete ? '删除当前画板' : '至少需要保留一个画板';
  }
}

function getEffectiveSendMode() {
  if (ui.selectedImageIds.size === 0) return 'open';
  return ui.sendScope === 'open' ? 'open' : 'selected';
}

function renderDrawer() {
  if (!drawerTitleEl || !drawerListEl || !ui.board) return;
  const draftCal = ui.board.callouts.filter((c) => normalizeStatus(c.status) === 'draft').length;
  const sentCal = ui.board.callouts.filter((c) => normalizeStatus(c.status) === 'sent').length;
  const resolvedCal = ui.board.callouts.filter((c) => normalizeStatus(c.status) === 'resolved').length;
  const draftStr = ui.board.strokes.filter((s) => normalizeStatus(s.status) === 'draft').length;

  drawerTitleEl.textContent = `待发 ${draftCal} · 处理中 ${sentCal} · 已解决 ${resolvedCal}`;
  drawerMetaEl.textContent = `${ui.board.images.length} 图 · ${draftStr} 新笔划`;

  const selCount = ui.selectedImageIds.size;
  const totalDrafts = draftCal + draftStr;
  const effMode = getEffectiveSendMode();
  const selStats = getSelectedDraftStats();
  if (scopeBtnEl) {
    if (selCount > 0) {
      const selSummary = selStats.total > 0 ? `${selCount}图·${selStats.total}标` : `${selCount}图`;
      scopeBtnEl.disabled = totalDrafts === 0;
      scopeBtnEl.textContent = effMode === 'selected' ? `仅发选中 (${selSummary})` : '发全板新增';
      scopeBtnEl.title =
        totalDrafts === 0
          ? '当前无待发标注，将直接发送选中图片引用'
          : '点击可在「仅发选中图及其标注」与「发全画板新增标注」之间切换';
    } else {
      ui.sendScope = 'open';
      scopeBtnEl.disabled = true;
      scopeBtnEl.textContent = '发本轮新增';
      scopeBtnEl.title = '选中图片后自动切为仅发选中，点此可切回发全画板新增';
    }
  }
  if (resolvedBtnEl) {
    const hist = getHistoryStats();
    resolvedBtnEl.disabled = hist.total === 0;
    resolvedBtnEl.textContent =
      hist.total === 0
        ? '历史批注 (0)'
        : hist.anyVisible
          ? `隐藏历史 (${hist.total})`
          : `显示历史 (${hist.total})`;
  }
  updateSendButtons();

  drawerListEl.classList.toggle('hidden', !ui.drawerOpen);
  if (!ui.drawerOpen) return;

  drawerListEl.innerHTML = '';
  const sorted = [...ui.board.callouts].sort((a, b) => (a.num || 0) - (b.num || 0));
  if (sorted.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'ab-drawer-meta';
    empty.textContent = '暂无编号批注。切换到「框选(R)」在单图或多图上拉框即可添加。';
    drawerListEl.appendChild(empty);
    return;
  }

  const imgMap = new Map(ui.board.images.map((i) => [i.id, i]));
  for (const co of sorted) {
    const st = normalizeStatus(co.status);
    if (!shouldShowStatus(st)) continue;
    const row = document.createElement('div');
    row.className = `ab-co-row${st === 'resolved' || st === 'sent' ? ' resolved' : ''}`;

    const badge = document.createElement('span');
    badge.className = 'ab-co-badge';
    badge.style.background = st === 'draft' ? co.color || '#ff3b30' : '#6b7280';
    badge.textContent = `#${co.num}`;
    badge.onclick = () => {
      focusCallout(co);
      openCalloutPopover(co);
    };

    const body = document.createElement('div');
    body.className = 'ab-co-body';
    body.onclick = () => {
      focusCallout(co);
      openCalloutPopover(co);
    };
    const txt = document.createElement('div');
    txt.className = 'ab-co-text';
    const stTag = st === 'sent' ? '[已发·待处理] ' : st === 'resolved' ? '[已解决] ' : '';
    txt.textContent = `${stTag}${co.text || '（无文字，仅框选）'}`;

    const targetImg = co.targetImageId ? imgMap.get(co.targetImageId) : null;
    const grpLabels =
      !targetImg && Array.isArray(co.groupImageIds) && co.groupImageIds.length >= 2
        ? co.groupImageIds.map((id) => imgMap.get(id)?.label).filter(Boolean)
        : [];
    const refs = ui.board.links
      .filter((l) => l.fromCalloutId === co.id)
      .map((l) => imgMap.get(l.toImageId)?.label)
      .filter(Boolean);
    const sub = document.createElement('div');
    sub.className = 'ab-co-sub';
    const loc = targetImg
      ? targetImg.label
      : grpLabels.length >= 2
        ? `跨图组框(${grpLabels.length}图): ${grpLabels.join('、')}`
        : '自由批注';
    sub.textContent = `${loc}${refs.length ? ` → 参考: ${refs.join(', ')}` : ''}`;
    body.append(txt, sub);

    const actions = document.createElement('div');
    actions.className = 'ab-co-actions';

    const toggleBtn = document.createElement('button');
    toggleBtn.className = 'ab-btn ab-btn-icon';
    toggleBtn.title = st === 'draft' ? '标记已解决' : '恢复为待发送';
    toggleBtn.textContent = st === 'draft' ? '✓' : '↺';
    toggleBtn.onclick = () => {
      pushUndoSnapshot();
      co.status = st === 'draft' ? 'resolved' : 'draft';
      renderCanvas();
      renderDrawer();
      scheduleSave();
    };

    const delBtn = document.createElement('button');
    delBtn.className = 'ab-btn ab-btn-icon';
    delBtn.title = '删除';
    delBtn.textContent = '×';
    delBtn.onclick = () => {
      pushUndoSnapshot();
      ui.board.callouts = ui.board.callouts.filter((c) => c.id !== co.id);
      ui.board.links = ui.board.links.filter((l) => l.fromCalloutId !== co.id);
      syncNextCalloutNum();
      renderCanvas();
      renderDrawer();
      scheduleSave();
    };

    actions.append(toggleBtn, delBtn);
    row.append(badge, body, actions);
    drawerListEl.appendChild(row);
  }
}

async function uploadImageFile(file, worldPos) {
  if (!ui.board || !file) return;
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  showToast('正在添加图片…');
  const res = await app.callServerTool({
    name: 'app_upload_image',
    arguments: {
      boardId: ui.board.id,
      dataUrl,
      filename: file.name || '',
      kind: 'reference',
      x: worldPos?.x,
      y: worldPos?.y,
    },
  });
  const sc = res?.structuredContent;
  if (sc?.board && sc?.image) {
    if (sc.previewDataUrl) {
      await loadHtmlImage(`${sc.board.id}:${sc.image.id}`, sc.previewDataUrl);
    }
    applyBoardPayload({ board: sc.board }, { preserveViewport: true });
    showToast(`已添加参考图「${sc.image.label}」`);
  }
}

async function handleExportAndSend(action) {
  if (!ui.board || ui.busy) return;
  ui.busy = true;
  updateSendButtons();
  try {
    await flushSave();
    const mode = getEffectiveSendMode();
    const res = await app.callServerTool({
      name: 'app_export_feedback',
      arguments: {
        boardId: ui.board.id,
        mode,
        selectedImageIds: Array.from(ui.selectedImageIds),
      },
    });
    const pack = res?.structuredContent;
    if (!pack || !pack.markdown) {
      throw new Error('导出反馈包失败');
    }

    if (pack.board) {
      if (pack.markedSentCount > 0) {
        ui.historyMode = 'auto';
        applyBoardPayload({ board: pack.board }, { preserveViewport: true, force: true });
      } else {
        ui.board.lastPackId = pack.board.lastPackId;
      }
    }

    const isRefOnly = pack.openCount === 0 && (pack.strokeCount || 0) === 0;
    const imgCount = pack.selectedImageCount || ui.selectedImageIds.size;
    const annParts = [];
    if (pack.openCount > 0) annParts.push(`${pack.openCount} 批注`);
    if ((pack.strokeCount || 0) > 0) annParts.push(`${pack.strokeCount} 笔划`);
    const annSummary = annParts.join('、') || `${pack.openCount} 批注`;
    const pillLabel = isRefOnly
      ? `ArtBoard · ${pack.boardName} (${imgCount} 图)`
      : mode === 'selected' && imgCount > 0
        ? `ArtBoard · ${pack.boardName} (${imgCount}图·${annSummary})`
        : `ArtBoard · ${pack.boardName} (${annSummary})`;

    if (action === 'attach') {
      await app.updateModelContext({
        content: [
          {
            type: 'text',
            text: pack.markdown,
            _meta: { 'com.google.antigravity/ui': { label: pillLabel } },
          },
        ],
      });
      showToast(
        isRefOnly
          ? `已将 ${imgCount} 张图片引用附到下一条消息`
          : `已附到下一条消息（${imgCount} 图 · ${annSummary}，已标灰防重发）`,
      );
    } else if (action === 'send') {
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: pack.markdown }],
      });
      showToast(
        isRefOnly
          ? `已发送 ${imgCount} 张图片引用给 AI`
          : `已发送给 AI（${imgCount} 图 · ${annSummary}，AI 解决后将自动隐藏）`,
      );
    } else {
      const promptText = `请调用 artboard_get_feedback 读取画板「${pack.boardName}」(ArtBoard:${pack.boardId}) 的最新反馈包 ${pack.packId} 并按编号修改。`;
      const copied = await copyTextSafe(promptText);
      showToast(
        copied
          ? `已导出 ${pack.packId} 并复制口令到剪贴板`
          : `已导出 ${pack.packId}（引用 ID: ArtBoard:${pack.boardId}）`,
        3800,
      );
    }
  } catch (err) {
    showToast(`操作失败: ${err?.message || err}`, 3500);
  } finally {
    ui.busy = false;
    updateSendButtons();
  }
}

function updateSendButtons() {
  if (!sendAttachBtnEl || !sendNowBtnEl || !exportCopyBtnEl) return;
  sendAttachBtnEl.classList.toggle('hidden', !ui.hostCaps.updateModelContext);
  sendNowBtnEl.classList.toggle('hidden', !ui.hostCaps.message);
  exportCopyBtnEl.classList.toggle('hidden', ui.hostCaps.message || ui.hostCaps.updateModelContext);

  const draftCount = ui.board
    ? ui.board.callouts.filter((c) => normalizeStatus(c.status) === 'draft').length +
      ui.board.strokes.filter((s) => normalizeStatus(s.status) === 'draft').length
    : 0;
  const selCount = ui.selectedImageIds.size;
  const isSelMode = getEffectiveSendMode() === 'selected';
  const selStats = isSelMode ? getSelectedDraftStats() : { total: 0 };
  const badge = isSelMode
    ? selStats.total > 0
      ? `选${selCount}图·${selStats.total}标`
      : `选${selCount}图`
    : String(draftCount);
  const nothingToSend = !isSelMode && draftCount === 0;

  sendAttachBtnEl.textContent = `附到消息 (${badge})`;
  sendNowBtnEl.textContent = `发给 AI (${badge})`;
  exportCopyBtnEl.textContent = `导出反馈包 (${badge})`;

  sendAttachBtnEl.disabled = ui.busy || nothingToSend;
  sendNowBtnEl.disabled = ui.busy || nothingToSend;
  exportCopyBtnEl.disabled = ui.busy || nothingToSend;
}

function buildDom() {
  rootEl = document.getElementById('root');
  rootEl.innerHTML = `
    <div class="ab-toolbar">
      <div class="ab-group">
        <select id="ab-board-select" class="ab-select" title="切换画板"></select>
        <button id="ab-new-board" class="ab-btn ab-btn-icon" title="新建画板">+</button>
        <button id="ab-rename-board" class="ab-btn ab-btn-icon" title="重命名当前画板">✎</button>
        <button id="ab-delete-board" class="ab-btn ab-btn-icon ab-btn-icon-danger" title="删除当前画板" aria-label="删除当前画板">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 6h18"/>
            <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/>
            <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
            <path d="M10 11v6"/>
            <path d="M14 11v6"/>
          </svg>
        </button>
        <button id="ab-copy-id" class="ab-btn" title="复制画板共享 ID，可在其他对话直接引用">ID</button>
      </div>
      <div class="ab-sep"></div>
      <div class="ab-group">
        <button class="ab-btn active" data-tool="select" title="选择/框选/移动 (V) · 拖空白框选 · Shift+拖加选 · Ctrl+拖减选 · 右键/中键/空格拖画布">选择</button>
        <button class="ab-btn" data-tool="brush" title="画笔涂鸦 (B)">画笔</button>
        <button class="ab-btn" data-tool="callout" title="框选编号批注 (R)">框选</button>
        <button class="ab-btn" data-tool="link" title="连线批注到参考图 (L)">连线</button>
      </div>
      <div class="ab-sep"></div>
      <div class="ab-group">
        <button id="ab-undo" class="ab-btn ab-btn-icon" title="撤销 (Ctrl+Z)">↶</button>
        <button id="ab-fit" class="ab-btn ab-btn-icon" title="适应全部视图 (F)">⊞</button>
        <button id="ab-clear-btn" class="ab-btn" title="清空批注或清空整个画板">清空</button>
      </div>
      <div class="ab-spacer"></div>
      <div class="ab-group">
        <button id="ab-attach" class="ab-btn" title="把本轮反馈附到你下一条消息">附到消息</button>
        <button id="ab-send" class="ab-btn ab-btn-primary" title="立即发送反馈包给 AI">发给 AI</button>
        <button id="ab-export-copy" class="ab-btn ab-btn-primary hidden" title="导出焦点反馈包并复制口令">导出反馈包</button>
      </div>
    </div>

    <div id="ab-subbar" class="ab-subbar hidden">
      <span class="ab-sub-label">颜色</span>
      <div id="ab-swatches" class="ab-group"></div>
      <input id="ab-color-custom" class="ab-color-input" type="color" value="#ff3b30" title="自定义颜色" />
      <div class="ab-sep"></div>
      <span class="ab-sub-label">粗细</span>
      <div id="ab-widths" class="ab-group"></div>
      <input id="ab-width-range" class="ab-range" type="range" min="1" max="24" value="4" />
      <span id="ab-width-val" class="ab-sub-label">4px</span>
    </div>

    <div id="ab-stage-wrap" class="ab-stage-wrap">
      <div id="ab-stage-host" class="ab-stage-host"></div>
      <div id="ab-link-banner" class="ab-link-banner hidden"></div>
      <div id="ab-empty-hint" class="ab-empty-hint">
        <div class="ab-empty-title">ArtBoard 无限协作画板</div>
        <div class="ab-empty-sub">让 AI 推入渲染图，或按 Ctrl+V 粘贴参考图 / 拖入本地图片。<br/>右键或中键拖拽平移 · 滚轮缩放 · 双击图片居中。</div>
      </div>
      <div id="ab-popover" class="ab-popover hidden">
        <div class="ab-popover-head">
          <span id="ab-popover-title">批注 #1</span>
          <button id="ab-popover-close" class="ab-btn ab-btn-icon" title="关闭并保存">×</button>
        </div>
        <textarea id="ab-popover-text" class="ab-textarea" placeholder="写下修改意见… (Enter 保存，Shift+Enter 换行)"></textarea>
        <div class="ab-popover-actions">
          <button id="ab-popover-del" class="ab-btn">删除</button>
          <button id="ab-popover-save" class="ab-btn ab-btn-primary">保存</button>
        </div>
      </div>
      <div id="ab-ctx-menu" class="ab-ctx-menu hidden"></div>
      <div id="ab-toast" class="ab-toast hidden"></div>
    </div>

    <div id="ab-drawer" class="ab-drawer">
      <div id="ab-drawer-bar" class="ab-drawer-bar">
        <span id="ab-drawer-title" class="ab-drawer-title">待处理批注 (0/0)</span>
        <span id="ab-drawer-meta" class="ab-drawer-meta">0 图</span>
        <div class="ab-spacer"></div>
        <button id="ab-scope-btn" class="ab-btn" disabled title="切换发送全部未处理或仅发送选中图">发全部未处理</button>
        <button id="ab-resolved-btn" class="ab-btn" title="统一显示或隐藏所有历史批注（已发 + 已解决）">历史批注 (0)</button>
      </div>
      <div id="ab-drawer-list" class="ab-drawer-list hidden"></div>
    </div>

    <div id="ab-modal-backdrop" class="ab-modal-backdrop hidden">
      <div class="ab-modal">
        <div id="ab-modal-title" class="ab-modal-title"></div>
        <div id="ab-modal-desc" class="ab-modal-desc hidden"></div>
        <input id="ab-modal-input" class="ab-modal-input hidden" type="text" />
        <div class="ab-modal-actions">
          <button id="ab-modal-cancel" class="ab-btn">取消</button>
          <button id="ab-modal-ok" class="ab-btn ab-btn-primary">确认</button>
        </div>
      </div>
    </div>
  `;

  stageWrapEl = document.getElementById('ab-stage-wrap');
  stageHostEl = document.getElementById('ab-stage-host');
  emptyHintEl = document.getElementById('ab-empty-hint');
  boardSelectEl = document.getElementById('ab-board-select');
  deleteBoardBtnEl = document.getElementById('ab-delete-board');
  subbarEl = document.getElementById('ab-subbar');
  drawerEl = document.getElementById('ab-drawer');
  drawerListEl = document.getElementById('ab-drawer-list');
  drawerTitleEl = document.getElementById('ab-drawer-title');
  drawerMetaEl = document.getElementById('ab-drawer-meta');
  scopeBtnEl = document.getElementById('ab-scope-btn');
  resolvedBtnEl = document.getElementById('ab-resolved-btn');
  popoverEl = document.getElementById('ab-popover');
  popoverTitleEl = document.getElementById('ab-popover-title');
  popoverTextareaEl = document.getElementById('ab-popover-text');
  ctxMenuEl = document.getElementById('ab-ctx-menu');
  toastEl = document.getElementById('ab-toast');
  linkBannerEl = document.getElementById('ab-link-banner');
  sendAttachBtnEl = document.getElementById('ab-attach');
  sendNowBtnEl = document.getElementById('ab-send');
  exportCopyBtnEl = document.getElementById('ab-export-copy');
  modalBackdropEl = document.getElementById('ab-modal-backdrop');
  modalTitleEl = document.getElementById('ab-modal-title');
  modalDescEl = document.getElementById('ab-modal-desc');
  modalInputEl = document.getElementById('ab-modal-input');
  modalCancelBtnEl = document.getElementById('ab-modal-cancel');
  modalOkBtnEl = document.getElementById('ab-modal-ok');

  modalCancelBtnEl.addEventListener('click', () => {
    closeModal(modalInputEl.classList.contains('hidden') ? false : null);
  });
  modalOkBtnEl.addEventListener('click', () => {
    closeModal(modalInputEl.classList.contains('hidden') ? true : modalInputEl.value.trim());
  });
  modalBackdropEl.addEventListener('click', (e) => {
    if (e.target === modalBackdropEl) {
      closeModal(modalInputEl.classList.contains('hidden') ? false : null);
    }
  });
  modalInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      closeModal(modalInputEl.value.trim());
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeModal(null);
    }
  });

  // Tool buttons
  rootEl.querySelectorAll('[data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => setTool(btn.dataset.tool));
  });

  // Swatches
  const swatchesWrap = document.getElementById('ab-swatches');
  const customColorInput = document.getElementById('ab-color-custom');
  function syncSwatchUI() {
    swatchesWrap.querySelectorAll('.ab-swatch').forEach((el) => {
      el.classList.toggle('active', el.dataset.color.toLowerCase() === ui.brushColor.toLowerCase());
    });
    customColorInput.value = ui.brushColor;
  }
  for (const sw of SWATCHES) {
    const b = document.createElement('button');
    b.className = 'ab-swatch';
    b.dataset.color = sw.color;
    b.title = sw.label;
    b.style.background = sw.color;
    b.onclick = () => {
      ui.brushColor = sw.color;
      syncSwatchUI();
    };
    swatchesWrap.appendChild(b);
  }
  customColorInput.addEventListener('input', () => {
    ui.brushColor = customColorInput.value;
    syncSwatchUI();
  });
  syncSwatchUI();

  // Width presets + slider
  const widthsWrap = document.getElementById('ab-widths');
  const widthRange = document.getElementById('ab-width-range');
  const widthVal = document.getElementById('ab-width-val');
  function syncWidthUI() {
    widthsWrap.querySelectorAll('.ab-width-btn').forEach((el) => {
      el.classList.toggle('active', Number(el.dataset.w) === ui.brushWidth);
    });
    widthRange.value = String(ui.brushWidth);
    widthVal.textContent = `${ui.brushWidth}px`;
  }
  for (const w of WIDTH_PRESETS) {
    const b = document.createElement('button');
    b.className = 'ab-width-btn';
    b.dataset.w = String(w);
    b.textContent = String(w);
    b.onclick = () => {
      ui.brushWidth = w;
      syncWidthUI();
    };
    widthsWrap.appendChild(b);
  }
  widthRange.addEventListener('input', () => {
    ui.brushWidth = Number(widthRange.value);
    syncWidthUI();
  });
  syncWidthUI();

  // Board selector & create
  boardSelectEl.addEventListener('change', async () => {
    await flushSave();
    const id = boardSelectEl.value;
    const res = await app.callServerTool({
      name: 'app_get_board',
      arguments: { boardId: id, setActive: true },
    });
    if (res?.structuredContent?.board) {
      applyBoardPayload(res.structuredContent, { preserveViewport: false });
    }
  });

  document.getElementById('ab-new-board').addEventListener('click', async () => {
    await flushSave();
    const name = await openPromptModal({
      title: '新建画板',
      defaultValue: `画板 ${ui.boards.length + 1}`,
      placeholder: '输入画板名称（如：Ruger_Grip）',
      confirmLabel: '创建',
    });
    if (!name) return;
    const res = await app.callServerTool({
      name: 'app_create_board',
      arguments: { name },
    });
    if (res?.structuredContent?.board) {
      applyBoardPayload(res.structuredContent, { preserveViewport: false, force: true });
      showToast(`已新建画板「${res.structuredContent.board.name}」`);
    }
  });

  document.getElementById('ab-rename-board').addEventListener('click', async () => {
    if (!ui.board) return;
    await flushSave();
    const nextName = await openPromptModal({
      title: '重命名画板',
      defaultValue: ui.board.name,
      placeholder: '输入新的画板名称',
      confirmLabel: '保存',
    });
    if (!nextName || nextName.trim() === ui.board.name) return;
    const res = await app.callServerTool({
      name: 'app_rename_board',
      arguments: { boardId: ui.board.id, name: nextName.trim() },
    });
    if (res?.structuredContent?.board) {
      applyBoardPayload(res.structuredContent, { preserveViewport: true, force: true });
      showToast(`已重命名为「${res.structuredContent.board.name}」`);
    }
  });

  deleteBoardBtnEl.addEventListener('click', async () => {
    if (!ui.board) return;
    if (ui.boards.length <= 1) {
      showToast('至少需要保留一个画板');
      return;
    }
    const targetId = ui.board.id;
    const targetName = ui.board.name;
    const imgCount = ui.board.images?.length || 0;
    const coCount = ui.board.callouts?.length || 0;
    const ok = await openConfirmModal({
      title: `删除画板「${targetName}」`,
      description: `将永久删除该画板下的所有图片（${imgCount} 张）、批注（${coCount} 条）及导出记录，此操作不可撤销。`,
      confirmLabel: '确认删除',
      danger: true,
    });
    if (!ok) return;

    // Cancel any pending save/viewport timers for the deleted board so they never race with deletion
    clearTimeout(saveTimer);
    clearTimeout(viewportSaveTimer);
    ui.dirty = false;
    closePopover();
    closeContextMenu();

    try {
      const res = await app.callServerTool({
        name: 'app_delete_board',
        arguments: { boardId: targetId },
      });
      if (res?.isError || !res?.structuredContent?.board) {
        throw new Error(res?.structuredContent?.error || res?.content?.[0]?.text || '删除画板失败');
      }

      // Evict cached preview images & queued fetches belonging to the deleted board
      const prefix = `${targetId}:`;
      for (const k of Array.from(imageCache.keys())) {
        if (k.startsWith(prefix)) imageCache.delete(k);
      }
      for (let i = previewQueue.length - 1; i >= 0; i -= 1) {
        if (previewQueue[i].boardId === targetId) {
          imageLoading.delete(previewQueue[i].key);
          previewQueue.splice(i, 1);
        }
      }

      ui.selectedImageIds.clear();
      ui.selectedCalloutId = null;
      ui.selectedStrokeId = null;
      ui.selectedLinkId = null;
      ui.linkSource = null;
      ui.undoStack = [];
      applyBoardPayload(res.structuredContent, { preserveViewport: false, force: true });
      showToast(`已删除画板「${targetName}」`);
    } catch (err) {
      showToast(`删除画板失败: ${err?.message || err}`, 3400);
    }
  });

  document.getElementById('ab-copy-id').addEventListener('click', async () => {
    if (!ui.board) return;
    const shareRef = `ArtBoard:${ui.board.id}`;
    const ok = await copyTextSafe(shareRef);
    showToast(
      ok
        ? `已复制共享 ID: ${shareRef}（可在其他对话直接粘贴引用）`
        : `画板共享 ID: ${shareRef}`,
      3600,
    );
  });

  document.getElementById('ab-undo').addEventListener('click', performUndo);
  document.getElementById('ab-fit').addEventListener('click', fitAllInView);
  document.getElementById('ab-clear-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    openContextMenu(rect.left, rect.bottom + 4, { type: 'clear_menu' });
  });
  sendAttachBtnEl.addEventListener('click', () => handleExportAndSend('attach'));
  sendNowBtnEl.addEventListener('click', () => handleExportAndSend('send'));
  exportCopyBtnEl.addEventListener('click', () => handleExportAndSend('copy'));

  // Drawer interactions
  document.getElementById('ab-drawer-bar').addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    ui.drawerOpen = !ui.drawerOpen;
    renderDrawer();
    resizeStage();
  });
  scopeBtnEl.addEventListener('click', (e) => {
    e.stopPropagation();
    ui.sendScope = ui.sendScope === 'selected' ? 'open' : 'selected';
    renderDrawer();
  });
  resolvedBtnEl.addEventListener('click', (e) => {
    e.stopPropagation();
    const hist = getHistoryStats();
    if (hist.total === 0) return;
    ui.historyMode = hist.anyVisible ? 'hide' : 'show';
    renderCanvas();
    renderDrawer();
  });

  // Popover buttons
  document.getElementById('ab-popover-close').addEventListener('click', savePopoverText);
  document.getElementById('ab-popover-save').addEventListener('click', savePopoverText);
  document.getElementById('ab-popover-del').addEventListener('click', () => {
    if (!ui.board || !ui.editingCalloutId) return;
    pushUndoSnapshot();
    const id = ui.editingCalloutId;
    ui.board.callouts = ui.board.callouts.filter((c) => c.id !== id);
    ui.board.links = ui.board.links.filter((l) => l.fromCalloutId !== id);
    syncNextCalloutNum();
    closePopover();
    renderCanvas();
    renderDrawer();
    scheduleSave();
  });
  popoverTextareaEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      savePopoverText();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      savePopoverText();
    }
  });
}

function resizeStage() {
  if (!stage || !stageWrapEl) return;
  const w = Math.max(100, stageWrapEl.clientWidth);
  const h = Math.max(100, stageWrapEl.clientHeight);
  stage.size({ width: w, height: h });
  drawGrid();
  stage.batchDraw();
}

function initStage() {
  stage = new Konva.Stage({
    container: stageHostEl,
    width: Math.max(200, stageWrapEl.clientWidth),
    height: Math.max(200, stageWrapEl.clientHeight),
  });

  bgLayer = new Konva.Layer({ listening: false });
  contentLayer = new Konva.Layer();
  activeLayer = new Konva.Layer({ listening: false });

  imagesGroup = new Konva.Group();
  unboundGroup = new Konva.Group();
  linksGroup = new Konva.Group();
  transformer = new Konva.Transformer({
    keepRatio: true,
    rotateEnabled: false,
    enabledAnchors: ['top-left', 'top-right', 'bottom-left', 'bottom-right'],
    borderStroke: '#38bdf8',
    anchorStroke: '#38bdf8',
    anchorFill: '#ffffff',
    anchorSize: 8,
  });

  contentLayer.add(imagesGroup, unboundGroup, linksGroup, transformer);
  stage.add(bgLayer, contentLayer, activeLayer);

  const container = stage.container();

  // Disable native context menu on canvas so right-click drag panning works cleanly
  container.addEventListener('contextmenu', (e) => {
    e.preventDefault();
  });

  // Capture-phase intercept in Select mode for Shift+drag (+add) / Ctrl+drag (-sub) marquee & click,
  // preventing Konva from starting an unintended image drag when marquee starts on top of an image.
  container.addEventListener(
    'mousedown',
    (e) => {
      if (e.target.closest('.ab-popover, .ab-ctx-menu')) return;
      if (e.button !== 0 || ui.spaceDown || ui.tool !== 'select' || !ui.board) return;
      if (!e.shiftKey && !e.ctrlKey && !e.metaKey) return;

      e.stopPropagation();
      e.preventDefault();
      closeContextMenu();
      savePopoverText();

      const wp = getWorldPointFromClient(e.clientX, e.clientY);
      marqueeState = {
        mode: e.shiftKey ? 'add' : 'sub',
        startWorld: wp,
        endWorld: wp,
        startClientX: e.clientX,
        startClientY: e.clientY,
        baseSelection: new Set(ui.selectedImageIds),
        moved: false,
        rectNode: null,
        badgeGroup: null,
        previewGroup: null,
      };
    },
    true,
  );

  // Pointer down: handle right-click pan, middle-click pan, Space+left pan, marquee, brush, callout
  container.addEventListener('mousedown', (e) => {
    if (e.target.closest('.ab-popover, .ab-ctx-menu')) return;
    closeContextMenu();

    // Right-click (2), Middle-click (1), or Space + Left-click (0) => Pan!
    if (e.button === 2 || e.button === 1 || (e.button === 0 && ui.spaceDown)) {
      e.preventDefault();
      const wp = getWorldPointFromClient(e.clientX, e.clientY);
      let hitTarget = null;
      if (e.button === 2 && ui.board) {
        // Check if right-clicked a callout, stroke, image, or empty canvas
        for (let i = ui.board.callouts.length - 1; i >= 0; i -= 1) {
          const co = ui.board.callouts[i];
          if (!shouldShowStatus(co.status)) continue;
          const r = getCalloutWorldRect(co);
          if (wp.x >= r.x && wp.x <= r.x + r.w && wp.y >= r.y && wp.y <= r.y + r.h) {
            hitTarget = { type: 'callout', callout: co };
            break;
          }
        }
        if (!hitTarget) {
          const lnk = findLinkAtWorld(wp.x, wp.y);
          if (lnk) hitTarget = { type: 'link', link: lnk };
        }
        if (!hitTarget) {
          const st = findStrokeAtWorld(wp.x, wp.y);
          if (st) hitTarget = { type: 'stroke', stroke: st };
        }
        if (!hitTarget) {
          const im = findImageAtWorld(wp.x, wp.y);
          if (im) hitTarget = { type: 'image', image: im };
        }
        if (!hitTarget) {
          hitTarget = { type: 'canvas' };
        }
      }
      panState = {
        startX: e.clientX,
        startY: e.clientY,
        stageX: stage.x(),
        stageY: stage.y(),
        button: e.button,
        moved: false,
        hitTarget,
      };
      updateCursor();
      return;
    }

    if (e.button !== 0 || !ui.board) return;

    if (ui.tool === 'select' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      const rect = stage.container().getBoundingClientRect();
      const hitNode = stage.getIntersection({ x: e.clientX - rect.left, y: e.clientY - rect.top });
      if (!hitNode) {
        savePopoverText();
        const wp = getWorldPointFromClient(e.clientX, e.clientY);
        marqueeState = {
          mode: 'replace',
          startWorld: wp,
          endWorld: wp,
          startClientX: e.clientX,
          startClientY: e.clientY,
          baseSelection: new Set(ui.selectedImageIds),
          moved: false,
          rectNode: null,
          badgeGroup: null,
          previewGroup: null,
        };
      }
      return;
    }

    if (ui.tool === 'brush') {
      savePopoverText();
      const wp = getWorldPointFromClient(e.clientX, e.clientY);
      const line = new Konva.Line({
        points: [wp.x, wp.y, wp.x + 0.1, wp.y + 0.1],
        stroke: ui.brushColor,
        strokeWidth: ui.brushWidth / Math.max(0.25, Math.min(2, stage.scaleX())),
        lineCap: 'round',
        lineJoin: 'round',
        tension: 0.3,
        listening: false,
      });
      activeLayer.add(line);
      activeLayer.batchDraw();
      drawState = {
        lineNode: line,
        worldPoints: [wp.x, wp.y],
        strokeWidthWorld: ui.brushWidth / Math.max(0.25, Math.min(2, stage.scaleX())),
      };
      return;
    }

    if (ui.tool === 'callout') {
      savePopoverText();
      const wp = getWorldPointFromClient(e.clientX, e.clientY);
      const rect = new Konva.Rect({
        x: wp.x,
        y: wp.y,
        width: 1,
        height: 1,
        stroke: ui.brushColor,
        strokeWidth: 2 / Math.max(0.4, stage.scaleX()),
        fill: `${ui.brushColor}22`,
        dash: [6, 4],
        listening: false,
      });
      activeLayer.add(rect);
      activeLayer.batchDraw();
      calloutDragState = {
        rectNode: rect,
        startWorld: wp,
        endWorld: wp,
      };
      return;
    }

    if (ui.tool === 'link') {
      savePopoverText();
      const wp = getWorldPointFromClient(e.clientX, e.clientY);
      const hitCo = findCalloutAtWorld(wp.x, wp.y);
      const hitImg = hitCo ? null : findImageAtWorld(wp.x, wp.y);

      if (!hitCo && !hitImg) {
        ui.linkSource = null;
        updateLinkBanner();
        renderCanvas();
        return;
      }

      const source = hitCo
        ? { type: 'callout', id: hitCo.id }
        : { type: 'image', id: hitImg.id };
      const arrow = new Konva.Arrow({
        points: [wp.x, wp.y, wp.x + 1, wp.y + 1],
        stroke: '#38bdf8',
        fill: '#38bdf8',
        strokeWidth: 2.5 / Math.max(0.4, stage.scaleX()),
        dash: [8, 5],
        pointerLength: 9,
        pointerWidth: 8,
        listening: false,
      });
      activeLayer.add(arrow);
      activeLayer.batchDraw();
      linkDragState = {
        source,
        startWorld: wp,
        startClientX: e.clientX,
        startClientY: e.clientY,
        moved: false,
        arrowNode: arrow,
      };
    }
  });

  window.addEventListener('mousemove', (e) => {
    if (panState) {
      const dx = e.clientX - panState.startX;
      const dy = e.clientY - panState.startY;
      if (Math.hypot(dx, dy) > 4) {
        panState.moved = true;
      }
      stage.position({
        x: panState.stageX + dx,
        y: panState.stageY + dy,
      });
      drawGrid();
      stage.batchDraw();
      return;
    }

    if (marqueeState) {
      const wp = getWorldPointFromClient(e.clientX, e.clientY);
      marqueeState.endWorld = wp;
      if (
        !marqueeState.moved &&
        Math.hypot(e.clientX - marqueeState.startClientX, e.clientY - marqueeState.startClientY) > 4
      ) {
        marqueeState.moved = true;
      }
      if (marqueeState.moved) {
        updateMarqueeVisual(marqueeState);
      }
      return;
    }

    if (drawState) {
      const wp = getWorldPointFromClient(e.clientX, e.clientY);
      const pts = drawState.worldPoints;
      const lastX = pts[pts.length - 2];
      const lastY = pts[pts.length - 1];
      if (Math.hypot(wp.x - lastX, wp.y - lastY) >= 2 / Math.max(0.5, stage.scaleX())) {
        pts.push(wp.x, wp.y);
        drawState.lineNode.points(pts);
        activeLayer.batchDraw();
      }
      return;
    }

    if (linkDragState) {
      if (Math.hypot(e.clientX - linkDragState.startClientX, e.clientY - linkDragState.startClientY) > 6) {
        linkDragState.moved = true;
      }
      const wp = getWorldPointFromClient(e.clientX, e.clientY);
      linkDragState.arrowNode.points([
        linkDragState.startWorld.x,
        linkDragState.startWorld.y,
        wp.x,
        wp.y,
      ]);
      activeLayer.batchDraw();
      return;
    }

    if (calloutDragState) {
      const wp = getWorldPointFromClient(e.clientX, e.clientY);
      calloutDragState.endWorld = wp;
      const x = Math.min(calloutDragState.startWorld.x, wp.x);
      const y = Math.min(calloutDragState.startWorld.y, wp.y);
      const w = Math.abs(wp.x - calloutDragState.startWorld.x);
      const h = Math.abs(wp.y - calloutDragState.startWorld.y);
      calloutDragState.rectNode.position({ x, y });
      calloutDragState.rectNode.size({ width: Math.max(2, w), height: Math.max(2, h) });
      activeLayer.batchDraw();
    }
  });

  window.addEventListener('mouseup', (e) => {
    if (panState) {
      const wasRightClickNoDrag = panState.button === 2 && !panState.moved;
      const hitTarget = panState.hitTarget;
      const didMove = panState.moved;
      panState = null;
      updateCursor();
      if (wasRightClickNoDrag && hitTarget) {
        openContextMenu(e.clientX, e.clientY, hitTarget);
      } else if (didMove) {
        scheduleViewportSave();
      }
      return;
    }

    if (marqueeState && ui.board) {
      const state = marqueeState;
      marqueeState = null;
      activeLayer.destroyChildren();
      activeLayer.batchDraw();

      if (state.moved) {
        const x = Math.min(state.startWorld.x, state.endWorld.x);
        const y = Math.min(state.startWorld.y, state.endWorld.y);
        const w = Math.abs(state.endWorld.x - state.startWorld.x);
        const h = Math.abs(state.endWorld.y - state.startWorld.y);
        const hitImages = findImagesIntersectingRect({ x, y, w, h });
        const nextSelection = computeMarqueeResult(state.mode, state.baseSelection, hitImages);
        ui.selectedCalloutId = null;
        ui.selectedStrokeId = null;
        ui.selectedLinkId = null;
        setSelectedImages(nextSelection);
        if (state.mode === 'replace') {
          suppressNextStageClick = true;
          setTimeout(() => {
            suppressNextStageClick = false;
          }, 0);
        }
        renderCanvas();
        renderDrawer();
      } else if (state.mode === 'add' || state.mode === 'sub') {
        // Shift+click toggles image selection; Ctrl+click removes image from selection
        const hitImg = findImageAtWorld(state.startWorld.x, state.startWorld.y);
        if (hitImg) {
          const next = new Set(state.baseSelection);
          if (state.mode === 'add') {
            if (next.has(hitImg.id)) next.delete(hitImg.id);
            else next.add(hitImg.id);
          } else {
            next.delete(hitImg.id);
          }
          ui.selectedCalloutId = null;
          ui.selectedStrokeId = null;
          ui.selectedLinkId = null;
          setSelectedImages(next);
          renderCanvas();
          renderDrawer();
        }
      }
      return;
    }

    if (drawState && ui.board) {
      const raw = drawState.worldPoints;
      const swWorld = drawState.strokeWidthWorld;
      activeLayer.destroyChildren();
      activeLayer.batchDraw();
      drawState = null;

      if (raw.length >= 2) {
        const simplified = simplifyRDP(raw, 1.5 / Math.max(0.5, stage.scaleX()));
        // Find target image using midpoint of stroke
        const midIdx = Math.floor(simplified.length / 4) * 2;
        const targetImg =
          findImageAtWorld(simplified[midIdx], simplified[midIdx + 1]) ||
          findImageAtWorld(simplified[0], simplified[1]);

        pushUndoSnapshot();
        if (targetImg) {
          const normPts = [];
          for (let i = 0; i < simplified.length - 1; i += 2) {
            normPts.push(
              Number(((simplified[i] - targetImg.x) / targetImg.width).toFixed(4)),
              Number(((simplified[i + 1] - targetImg.y) / targetImg.height).toFixed(4)),
            );
          }
          ui.board.strokes.push({
            id: uid('str'),
            targetImageId: targetImg.id,
            color: ui.brushColor,
            width: ui.brushWidth,
            widthRatio: Number((swWorld / targetImg.width).toFixed(5)),
            points: normPts,
            status: 'draft',
            createdAt: Date.now(),
          });
        } else {
          // Ignore accidental single-dot clicks on empty canvas
          let pathLen = 0;
          for (let i = 0; i < simplified.length - 3; i += 2) {
            pathLen += Math.hypot(simplified[i + 2] - simplified[i], simplified[i + 3] - simplified[i + 1]);
          }
          if (pathLen < 4) {
            return;
          }
          ui.board.strokes.push({
            id: uid('str'),
            targetImageId: null,
            color: ui.brushColor,
            width: swWorld,
            points: simplified,
            status: 'draft',
            createdAt: Date.now(),
          });
        }
        renderCanvas();
        renderDrawer();
        scheduleSave();
      }
      return;
    }

    if (linkDragState && ui.board) {
      const state = linkDragState;
      activeLayer.destroyChildren();
      activeLayer.batchDraw();
      linkDragState = null;

      const wp = getWorldPointFromClient(e.clientX, e.clientY);
      const targetImg = findImageAtWorld(wp.x, wp.y);

      if (state.moved) {
        if (targetImg) {
          createLinkBetween(state.source, targetImg);
        } else {
          showToast('请将连线拖到目标参考图上松开');
        }
        ui.linkSource = null;
      } else {
        // Click-click mode
        if (ui.linkSource && targetImg) {
          const sameAsSource =
            ui.linkSource.type === 'image' && ui.linkSource.id === targetImg.id;
          if (!sameAsSource) {
            createLinkBetween(ui.linkSource, targetImg);
            ui.linkSource = null;
          } else {
            ui.linkSource = null;
          }
        } else {
          ui.linkSource = state.source;
        }
      }
      updateLinkBanner();
      renderCanvas();
      renderDrawer();
      return;
    }

    if (calloutDragState && ui.board) {
      const s = calloutDragState.startWorld;
      const end = calloutDragState.endWorld;
      activeLayer.destroyChildren();
      activeLayer.batchDraw();
      calloutDragState = null;

      const x = Math.min(s.x, end.x);
      const y = Math.min(s.y, end.y);
      const w = Math.abs(end.x - s.x);
      const h = Math.abs(end.y - s.y);
      if (w < 8 && h < 8) return;

      const overlapping = findOverlappingImages({ x, y, w, h });
      syncNextCalloutNum();
      const num = ui.board.nextAnnotationNum || 1;
      ui.board.nextAnnotationNum = num + 1;

      pushUndoSnapshot();
      let newCo;
      if (overlapping.length >= 2) {
        newCo = {
          id: uid('cal'),
          num,
          targetImageId: null,
          groupImageIds: overlapping.map((im) => im.id),
          x: Math.round(x),
          y: Math.round(y),
          w: Math.round(Math.max(24, w)),
          h: Math.round(Math.max(24, h)),
          color: ui.brushColor,
          text: '',
          status: 'draft',
          createdAt: Date.now(),
        };
      } else if (overlapping.length === 1) {
        const targetImg = overlapping[0];
        const nx = Math.max(0, Math.min(0.98, (x - targetImg.x) / targetImg.width));
        const ny = Math.max(0, Math.min(0.98, (y - targetImg.y) / targetImg.height));
        const nw = Math.max(0.02, Math.min(1 - nx, w / targetImg.width));
        const nh = Math.max(0.02, Math.min(1 - ny, h / targetImg.height));
        newCo = {
          id: uid('cal'),
          num,
          targetImageId: targetImg.id,
          x: Number(nx.toFixed(4)),
          y: Number(ny.toFixed(4)),
          w: Number(nw.toFixed(4)),
          h: Number(nh.toFixed(4)),
          color: ui.brushColor,
          text: '',
          status: 'draft',
          createdAt: Date.now(),
        };
      } else {
        newCo = {
          id: uid('cal'),
          num,
          targetImageId: null,
          x: Math.round(x),
          y: Math.round(y),
          w: Math.round(Math.max(24, w)),
          h: Math.round(Math.max(24, h)),
          color: ui.brushColor,
          text: '',
          status: 'draft',
          createdAt: Date.now(),
        };
      }
      ui.board.callouts.push(newCo);
      ui.selectedCalloutId = newCo.id;
      renderCanvas();
      renderDrawer();
      openCalloutPopover(newCo);
      scheduleSave();
    }
  });

  // Click empty stage clears selection
  stage.on('click tap', (e) => {
    if (suppressNextStageClick) {
      suppressNextStageClick = false;
      return;
    }
    if (e.target === stage && e.evt.button === 0) {
      savePopoverText();
      closeContextMenu();
      setSelectedImages([]);
      ui.selectedCalloutId = null;
      ui.selectedStrokeId = null;
      ui.selectedLinkId = null;
      renderCanvas();
      renderDrawer();
    }
  });

  // Smooth wheel zoom toward cursor
  stage.on('wheel', (e) => {
    e.evt.preventDefault();
    const oldScale = stage.scaleX();
    const pointer = stage.getPointerPosition();
    if (!pointer) return;
    const mousePointTo = {
      x: (pointer.x - stage.x()) / oldScale,
      y: (pointer.y - stage.y()) / oldScale,
    };
    const factor = e.evt.deltaY < 0 ? 1.12 : 1 / 1.12;
    const newScale = Math.max(0.08, Math.min(12, oldScale * factor));
    stage.scale({ x: newScale, y: newScale });
    stage.position({
      x: pointer.x - mousePointTo.x * newScale,
      y: pointer.y - mousePointTo.y * newScale,
    });
    drawGrid();
    stage.batchDraw();
    scheduleViewportSave();
  });

  // Drag & drop local image files
  stageWrapEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    stageWrapEl.classList.add('drop-active');
  });
  stageWrapEl.addEventListener('dragleave', () => {
    stageWrapEl.classList.remove('drop-active');
  });
  stageWrapEl.addEventListener('drop', async (e) => {
    e.preventDefault();
    stageWrapEl.classList.remove('drop-active');
    const files = Array.from(e.dataTransfer?.files || []).filter((f) => f.type.startsWith('image/'));
    if (files.length === 0) return;
    const wp = getWorldPointFromClient(e.clientX, e.clientY);
    for (let i = 0; i < files.length; i += 1) {
      await uploadImageFile(files[i], { x: wp.x + i * 40, y: wp.y + i * 40 });
    }
  });

  // Clipboard Ctrl+V paste
  window.addEventListener('paste', async (e) => {
    if (document.activeElement && ['TEXTAREA', 'INPUT'].includes(document.activeElement.tagName)) return;
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((it) => it.type.startsWith('image/'));
    if (!imgItem) return;
    e.preventDefault();
    const file = imgItem.getAsFile();
    if (!file) return;
    const rect = stageWrapEl.getBoundingClientRect();
    const wp = getWorldPointFromClient(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const pastedFile = new File([file], '', { type: file.type || 'image/png' });
    await uploadImageFile(pastedFile, wp);
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && !['TEXTAREA', 'INPUT'].includes(document.activeElement?.tagName)) {
      ui.spaceDown = true;
      updateCursor();
      return;
    }
    if (['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement?.tagName)) return;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      performUndo();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      if (ui.board && ui.board.images.length > 0) {
        e.preventDefault();
        ui.selectedCalloutId = null;
        ui.selectedStrokeId = null;
        ui.selectedLinkId = null;
        setSelectedImages(ui.board.images.map((im) => im.id));
        renderCanvas();
        renderDrawer();
      }
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
      const selText = window.getSelection?.()?.toString();
      if (!selText && ui.selectedImageIds.size > 0) {
        e.preventDefault();
        const ids = Array.from(ui.selectedImageIds);
        copySelectedImageToClipboard(ids[ids.length - 1]);
      }
    } else if (e.key.toLowerCase() === 'v') {
      setTool('select');
    } else if (e.key.toLowerCase() === 'b') {
      setTool('brush');
    } else if (e.key.toLowerCase() === 'r') {
      setTool('callout');
    } else if (e.key.toLowerCase() === 'l') {
      setTool('link');
    } else if (e.key.toLowerCase() === 'f') {
      fitAllInView();
    } else if (e.key === 'Escape') {
      cancelMarquee();
      ui.linkSource = null;
      savePopoverText();
      closeContextMenu();
      updateLinkBanner();
      renderCanvas();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (!ui.board) return;
      if (ui.selectedLinkId) {
        deleteLinkById(ui.selectedLinkId);
      } else if (ui.selectedImageIds.size > 0) {
        const ids = Array.from(ui.selectedImageIds);
        (async () => {
          if (ids.length > 1) {
            const ok = await openConfirmModal({
              title: '删除多张图片',
              description: `当前同时选中了 ${ids.length} 张图片，确认全部删除？`,
              confirmLabel: '确认删除',
              danger: true,
            });
            if (!ok) return;
          }
          for (const id of ids) {
            await deleteImageById(id);
          }
          showToast(`已删除 ${ids.length} 张图片`);
        })();
      } else if (ui.selectedCalloutId) {
        pushUndoSnapshot();
        const cid = ui.selectedCalloutId;
        ui.board.callouts = ui.board.callouts.filter((c) => c.id !== cid);
        ui.board.links = ui.board.links.filter((l) => l.fromCalloutId !== cid);
        ui.selectedCalloutId = null;
        syncNextCalloutNum();
        renderCanvas();
        renderDrawer();
        scheduleSave();
      } else if (ui.selectedStrokeId) {
        pushUndoSnapshot();
        const sid = ui.selectedStrokeId;
        ui.board.strokes = ui.board.strokes.filter((s) => s.id !== sid);
        ui.selectedStrokeId = null;
        renderCanvas();
        renderDrawer();
        scheduleSave();
        showToast('已删除笔划');
      }
    }
  });

  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') {
      ui.spaceDown = false;
      updateCursor();
    }
  });

  new ResizeObserver(() => resizeStage()).observe(stageWrapEl);
}

function applyThemeFromContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    ui.isDark = ctx.theme === 'dark';
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  drawGrid();
  renderCanvas();
}

function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    if (
      document.visibilityState !== 'visible' ||
      !ui.board ||
      ui.dirty ||
      panState ||
      marqueeState ||
      multiDragState ||
      drawState ||
      calloutDragState ||
      ui.editingCalloutId
    ) {
      return;
    }
    try {
      const res = await app.callServerTool({
        name: 'app_get_board',
        arguments: { boardId: ui.board.id, ifVersion: ui.board.version },
      });
      const sc = res?.structuredContent;
      if (sc && !sc.unchanged && sc.board) {
        applyBoardPayload(sc, { preserveViewport: true });
      }
    } catch {}
  }, 2500);
}

async function boot() {
  buildDom();
  initStage();

  let receivedInitialResult = false;

  // Register MCP App handlers BEFORE app.connect()
  app.ontoolinput = () => {};
  app.ontoolresult = (result) => {
    receivedInitialResult = true;
    const sc = result?.structuredContent;
    if (sc && sc.board) {
      applyBoardPayload(sc, { preserveViewport: Boolean(ui.board && ui.board.id === sc.board.id) });
    }
  };
  app.onhostcontextchanged = (ctx) => {
    applyThemeFromContext(ctx);
  };

  await app.connect();

  const ctx = app.getHostContext();
  applyThemeFromContext(ctx);

  const caps = app.getHostCapabilities() || {};
  ui.hostCaps = {
    message: Boolean(caps.message),
    updateModelContext: Boolean(caps.updateModelContext),
  };
  updateSendButtons();

  // Fallback initial fetch if host didn't deliver ontoolresult immediately
  setTimeout(async () => {
    if (!receivedInitialResult && !ui.board) {
      try {
        const res = await app.callServerTool({ name: 'app_get_board', arguments: {} });
        if (res?.structuredContent?.board) {
          applyBoardPayload(res.structuredContent, { preserveViewport: false });
        }
      } catch (err) {
        console.error('[ArtBoard] initial load failed:', err);
      }
    }
  }, 450);

  startPolling();
}

boot().catch((err) => {
  console.error('[ArtBoard] boot error:', err);
});
