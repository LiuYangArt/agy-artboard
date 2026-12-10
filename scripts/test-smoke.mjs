import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const serverPath = path.join(rootDir, 'dist', 'server.mjs');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'artboard-smoke-'));
const dataDir = path.join(tmpRoot, 'data');
const renderImgPath = path.join(tmpRoot, 'SM_Hatch_Front.png');
const refImgPath = path.join(tmpRoot, 'Ref_Bevel.png');

try {
  // 1. Generate synthetic test images (2400x1600 render + 1200x900 reference) via Pillow
  execFileSync(
    'python',
    [
      '-c',
      `from PIL import Image, ImageDraw
im = Image.new("RGB", (2400, 1600), (36, 42, 54))
d = ImageDraw.Draw(im)
d.rectangle((300, 200, 2100, 1400), fill=(90, 102, 120), outline=(220, 230, 240), width=8)
im.save(r"${renderImgPath}")
ref = Image.new("RGB", (1200, 900), (60, 45, 35))
ImageDraw.Draw(ref).ellipse((200, 150, 1000, 750), fill=(210, 160, 90))
ref.save(r"${refImgPath}")`,
    ],
    { stdio: 'pipe' },
  );

  // 2. Connect to bundled MCP server
  const transport = new StdioClientTransport({
    command: 'node',
    args: [serverPath, `--data-dir=${dataDir}`],
  });
  const client = new Client({ name: 'artboard-smoke', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);

  // 3. Verify tools metadata
  const toolsRes = await client.listTools();
  const toolMap = new Map(toolsRes.tools.map((t) => [t.name, t]));
  const openTool = toolMap.get('artboard_open');
  assert.ok(openTool, 'artboard_open must exist');
  assert.equal(openTool._meta?.ui?.resourceUri, 'ui://artboard/app.html');
  const eps = openTool._meta?.['com.google.antigravity/ui']?.entrypoints || [];
  assert.ok(eps.some((e) => e.type === 'aux_pane'), 'aux_pane entrypoint required');
  assert.ok(eps.some((e) => e.type === 'global'), 'global entrypoint required');
  assert.ok(toolMap.has('artboard_list_boards'), 'artboard_list_boards must exist');
  assert.ok(toolMap.has('artboard_get_feedback'), 'artboard_get_feedback must exist');
  assert.ok(toolMap.has('artboard_resolve_annotations'), 'artboard_resolve_annotations must exist');
  assert.deepEqual(toolMap.get('app_save_board')._meta?.ui?.visibility, ['app']);
  assert.deepEqual(toolMap.get('app_save_viewport')._meta?.ui?.visibility, ['app']);
  assert.deepEqual(toolMap.get('app_copy_image_to_clipboard')._meta?.ui?.visibility, ['app']);

  // 4. Verify UI HTML resource
  const resRead = await client.readResource({ uri: 'ui://artboard/app.html' });
  assert.equal(resRead.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.ok(resRead.contents[0].text.includes('<meta name="color-scheme"'), 'color-scheme meta required');
  assert.ok(resRead.contents[0].text.includes('ab-stage-host'), 'dedicated Konva host required');
  assert.ok(resRead.contents[0].text.includes('ab-delete-board'), 'delete board button required');
  assert.ok(!resRead.contents[0].text.includes('window.confirm('), 'must not use blocked window.confirm');
  assert.ok(!resRead.contents[0].text.includes('window.prompt('), 'must not use blocked window.prompt');
  assert.ok(resRead.contents[0].text.length < 10 * 1024 * 1024, 'HTML must be < 10 MiB');

  // 5. Push render image via artboard_open
  const openRes = await client.callTool({
    name: 'artboard_open',
    arguments: {
      boardName: 'Test_Hatch',
      createIfMissing: true,
      pushImages: [{ path: renderImgPath, label: 'SM_Hatch_Front.png', kind: 'output' }],
    },
  });
  const board = openRes.structuredContent.board;
  assert.equal(board.images.length, 1);
  assert.equal(board.images[0].origWidth, 2400);
  assert.equal(board.images[0].origHeight, 1600);
  const renderImgId = board.images[0].id;

  // Verify preview fetch returns valid data URL
  const prevRes = await client.callTool({
    name: 'app_get_image_preview',
    arguments: { boardId: board.id, imageId: renderImgId },
  });
  assert.ok(prevRes.structuredContent.dataUrl.startsWith('data:image/'), 'preview must be data URL');
  assert.ok(prevRes.structuredContent.dataUrl.length < 500_000, 'preview should be lightweight');

  // 6. Upload reference images via app_upload_image (verify unique Paste_01 / Paste_02 naming)
  const refB64 = `data:image/png;base64,${fs.readFileSync(refImgPath).toString('base64')}`;
  const upRes = await client.callTool({
    name: 'app_upload_image',
    arguments: {
      boardId: board.id,
      dataUrl: refB64,
      filename: 'image.png',
      kind: 'reference',
      x: 800,
      y: 200,
    },
  });
  assert.equal(upRes.structuredContent.image.label, 'Paste_01.png');
  const refImgId = upRes.structuredContent.image.id;

  const upRes2 = await client.callTool({
    name: 'app_upload_image',
    arguments: {
      boardId: board.id,
      dataUrl: refB64,
      filename: 'image.png',
      kind: 'reference',
      x: 1300,
      y: 200,
    },
  });
  assert.equal(upRes2.structuredContent.image.label, 'Paste_02.png');
  const refImgId2 = upRes2.structuredContent.image.id;

  // 7. Save colored brush stroke + numbered callout + callout-link + image-to-image link
  const saveRes = await client.callTool({
    name: 'app_save_board',
    arguments: {
      boardId: board.id,
      nextAnnotationNum: 2,
      strokes: [
        {
          id: 'str_1',
          targetImageId: renderImgId,
          color: '#ffcc00',
          width: 8,
          widthRatio: 0.012,
          points: [0.2, 0.2, 0.35, 0.28, 0.45, 0.25],
          status: 'open',
          createdAt: Date.now(),
        },
      ],
      callouts: [
        {
          id: 'cal_1',
          num: 1,
          targetImageId: renderImgId,
          x: 0.25,
          y: 0.2,
          w: 0.3,
          h: 0.25,
          color: '#ff3b30',
          text: '倒角改硬朗，参考右边金属接缝',
          status: 'open',
          createdAt: Date.now(),
        },
      ],
      links: [
        {
          id: 'lnk_1',
          fromCalloutId: 'cal_1',
          toImageId: refImgId,
          color: '#38bdf8',
        },
        {
          id: 'lnk_2',
          fromImageId: renderImgId,
          toImageId: refImgId2,
          color: '#38bdf8',
        },
      ],
    },
  });
  const savedVersion = saveRes.structuredContent.version;
  assert.ok(savedVersion > 1);

  // 8. Export focus feedback pack and verify baked PNGs + upgraded markdown + draft->sent transition
  const expRes = await client.callTool({
    name: 'app_export_feedback',
    arguments: { boardId: board.id, mode: 'open' },
  });
  const pack = expRes.structuredContent;
  assert.equal(pack.openCount, 1);
  assert.equal(pack.filesCount, 2); // 1 annotated overview + 1 high-res crop
  assert.ok(pack.markdown.includes('#1'), 'markdown must include #1');
  assert.ok(pack.markdown.includes('倒角改硬朗'), 'markdown must include Chinese feedback');
  assert.ok(pack.markdown.includes('Paste_01.png'), 'markdown must include linked callout ref');
  assert.ok(pack.markdown.includes('Paste_02.png'), 'markdown must include image-to-image ref');
  assert.ok(pack.markdown.includes('干净原图'), 'markdown must include clean original path');
  assert.ok(pack.markdown.includes('1 条黄色'), 'markdown must summarize stroke colors');
  assert.equal(pack.board.callouts[0].status, 'sent', 'exported callout must transition to sent');
  assert.equal(pack.board.strokes[0].status, 'sent', 'exported stroke must transition to sent');

  // Second immediate export with no new drafts must NOT re-send already-sent items
  const expAgain = await client.callTool({
    name: 'app_export_feedback',
    arguments: { boardId: board.id, mode: 'open' },
  });
  assert.equal(expAgain.structuredContent.openCount, 0, 'sent items must not re-send');

  // Separate app_save_viewport must NOT overwrite sent statuses or bump version
  const verBeforeVp = pack.board.version;
  await client.callTool({
    name: 'app_save_viewport',
    arguments: { boardId: board.id, viewport: { x: 120, y: 80, scale: 0.75 } },
  });
  const afterVp = await client.callTool({
    name: 'app_get_board',
    arguments: { boardId: board.id },
  });
  assert.equal(afterVp.structuredContent.board.version, verBeforeVp);
  assert.equal(afterVp.structuredContent.board.callouts[0].status, 'sent');

  // 8b. Test multi-image group callout spanning Paste_01 + Paste_02
  await client.callTool({
    name: 'app_save_board',
    arguments: {
      boardId: board.id,
      nextAnnotationNum: 3,
      callouts: [
        ...afterVp.structuredContent.board.callouts,
        {
          id: 'cal_group_2',
          num: 2,
          targetImageId: null,
          groupImageIds: [refImgId, refImgId2],
          x: 600,
          y: 20,
          w: 1100,
          h: 500,
          color: '#00d4ff',
          text: '把这两张参考图的金属质感结合起来',
          status: 'draft',
          createdAt: Date.now(),
        },
      ],
    },
  });
  const grpExp = await client.callTool({
    name: 'app_export_feedback',
    arguments: { boardId: board.id, mode: 'open' },
  });
  assert.equal(grpExp.structuredContent.openCount, 1, 'only new draft group callout #2 should export');
  assert.ok(grpExp.structuredContent.markdown.includes('跨图组框'), 'markdown must mark group callout');
  assert.ok(grpExp.structuredContent.markdown.includes('组合总览图'), 'markdown must include group composite');
  const grpFb = await client.callTool({
    name: 'artboard_get_feedback',
    arguments: { boardId: `ArtBoard:${board.id}`, packId: grpExp.structuredContent.packId },
  });
  assert.equal(grpFb.structuredContent.manifest.groupFiles.length, 1);
  assert.ok(fs.existsSync(grpFb.structuredContent.manifest.groupFiles[0].path), 'group composite PNG must exist');

  // 8c. Test shareable ID resolution + artboard_list_boards
  const listRes = await client.callTool({ name: 'artboard_list_boards', arguments: {} });
  assert.ok(listRes.structuredContent.boards.some((b) => b.shareRef === `ArtBoard:${board.id}`));
  const openByShare = await client.callTool({
    name: 'artboard_open',
    arguments: { boardId: `ArtBoard:${board.id}` },
  });
  assert.equal(openByShare.structuredContent.board.id, board.id);

  // 9. Resolve sent callouts #1 and #2 and verify status transitions to resolved
  const resv = await client.callTool({
    name: 'artboard_resolve_annotations',
    arguments: { boardId: `ArtBoard:${board.id}`, calloutNums: [1, 2], note: '已改硬朗倒角并融合材质' },
  });
  assert.equal(resv.structuredContent.resolvedCallouts, 2);
  assert.equal(resv.structuredContent.resolvedStrokes, 1);

  const finalBoard = await client.callTool({
    name: 'app_get_board',
    arguments: { boardId: board.id },
  });
  assert.ok(finalBoard.structuredContent.board.callouts.every((c) => c.status === 'resolved'));

  // 10. Test unbound canvas stroke baking -> canvas_sketch.png
  await client.callTool({
    name: 'app_save_board',
    arguments: {
      boardId: board.id,
      strokes: [
        ...finalBoard.structuredContent.board.strokes,
        {
          id: 'str_unbound_1',
          targetImageId: null,
          color: '#ff3b30',
          width: 6,
          points: [100, 700, 260, 760, 400, 680],
          status: 'draft',
          createdAt: Date.now(),
        },
      ],
    },
  });
  const sketchExp = await client.callTool({
    name: 'app_export_feedback',
    arguments: { boardId: board.id, mode: 'open' },
  });
  assert.ok(sketchExp.structuredContent.markdown.includes('画布自由手绘标注'), 'unbound stroke section required');
  const sketchFb = await client.callTool({
    name: 'artboard_get_feedback',
    arguments: { boardId: board.id, packId: sketchExp.structuredContent.packId },
  });
  assert.ok(sketchFb.structuredContent.manifest.sketchFile, 'sketchFile must be present');
  assert.ok(fs.existsSync(sketchFb.structuredContent.manifest.sketchFile.path), 'canvas_sketch.png must exist');

  // 10b. Regression: deleting one of two linked images MUST keep the other image and remove only the link
  const linkDelSetup = await client.callTool({
    name: 'app_save_board',
    arguments: {
      boardId: board.id,
      links: [
        {
          id: 'lnk_img_pair',
          fromImageId: refImgId,
          toImageId: refImgId2,
          color: '#38bdf8',
        },
      ],
    },
  });
  assert.ok(linkDelSetup.structuredContent.version > 0);
  // Stale save omitting refImgId2 + including an orphan link must preserve refImgId2 and prune orphan link
  await client.callTool({
    name: 'app_save_board',
    arguments: {
      boardId: board.id,
      images: [{ id: renderImgId, kind: 'output', label: 'SM_Hatch_Front.png', x: 40, y: 40, width: 560, height: 373 }],
      links: [
        { id: 'lnk_img_pair', fromImageId: refImgId, toImageId: refImgId2, color: '#38bdf8' },
        { id: 'lnk_orphan', fromImageId: 'img_deleted_999', toImageId: refImgId2, color: '#38bdf8' },
      ],
    },
  });
  const afterStaleSave = await client.callTool({ name: 'app_get_board', arguments: { boardId: board.id } });
  assert.equal(afterStaleSave.structuredContent.board.images.length, 3, 'saveBoardState must never drop disk images');
  assert.equal(afterStaleSave.structuredContent.board.links.length, 1, 'orphan links must be pruned');

  // Now delete ONLY refImgId -> refImgId2 MUST survive and lnk_img_pair must be removed
  const afterDelOne = await client.callTool({
    name: 'app_delete_image',
    arguments: { boardId: board.id, imageId: refImgId },
  });
  const imgsAfterDel = afterDelOne.structuredContent.board.images.map((i) => i.id);
  assert.ok(!imgsAfterDel.includes(refImgId), 'deleted image must be gone');
  assert.ok(imgsAfterDel.includes(refImgId2), 'linked partner image must NOT be deleted');
  assert.equal(afterDelOne.structuredContent.board.links.length, 0, 'link touching deleted image must be pruned');

  // 11. Test app_clear_board (annotations only -> preserves images; all -> clears images)
  const clrAnno = await client.callTool({
    name: 'app_clear_board',
    arguments: { boardId: board.id, scope: 'annotations' },
  });
  assert.equal(clrAnno.structuredContent.board.images.length, 2);
  assert.equal(clrAnno.structuredContent.board.callouts.length, 0);
  assert.equal(clrAnno.structuredContent.board.strokes.length, 0);
  assert.equal(clrAnno.structuredContent.board.nextAnnotationNum, 1);

  // 11b. Fast-path: exporting selected images with zero annotations must NOT bake duplicate files
  const selIds = clrAnno.structuredContent.board.images.map((i) => i.id);
  const tFastStart = Date.now();
  const selRefExp = await client.callTool({
    name: 'app_export_feedback',
    arguments: { boardId: board.id, mode: 'selected', selectedImageIds: selIds },
  });
  const fastElapsedMs = Date.now() - tFastStart;
  assert.equal(selRefExp.structuredContent.openCount, 0);
  assert.equal(selRefExp.structuredContent.filesCount, 0, 'clean selected images must skip baking');
  assert.equal(selRefExp.structuredContent.selectedImageCount, 2);
  assert.ok(!selRefExp.structuredContent.markdown.includes('带批注图'), 'must not list baked overview for clean images');
  assert.ok(selRefExp.structuredContent.markdown.includes('干净原图'), 'must include clean original path refs');
  assert.ok(fastElapsedMs < 2000, `clean selected export should be near-instant, got ${fastElapsedMs}ms`);

  // 11c. Selected batch export with annotations: only selected image's annotations export & turn sent
  const [imgAId, imgBId] = selIds;
  await client.callTool({
    name: 'app_save_board',
    arguments: {
      boardId: board.id,
      nextAnnotationNum: 3,
      callouts: [
        {
          id: 'cal_batch_a',
          num: 1,
          targetImageId: imgAId,
          x: 0.1,
          y: 0.1,
          w: 0.3,
          h: 0.3,
          color: '#ff3b30',
          text: '只发图A的标注',
          status: 'draft',
          createdAt: Date.now(),
        },
        {
          id: 'cal_batch_b',
          num: 2,
          targetImageId: imgBId,
          x: 0.2,
          y: 0.2,
          w: 0.3,
          h: 0.3,
          color: '#00d4ff',
          text: '图B留待下一批',
          status: 'draft',
          createdAt: Date.now(),
        },
      ],
    },
  });
  const batchExp = await client.callTool({
    name: 'app_export_feedback',
    arguments: { boardId: board.id, mode: 'selected', selectedImageIds: [imgAId] },
  });
  assert.equal(batchExp.structuredContent.openCount, 1, 'only selected image callout should export');
  assert.ok(batchExp.structuredContent.markdown.includes('只发图A的标注'));
  assert.ok(!batchExp.structuredContent.markdown.includes('图B留待下一批'));
  const calA = batchExp.structuredContent.board.callouts.find((c) => c.id === 'cal_batch_a');
  const calB = batchExp.structuredContent.board.callouts.find((c) => c.id === 'cal_batch_b');
  assert.equal(calA.status, 'sent', 'selected image callout must become sent');
  assert.equal(calB.status, 'draft', 'unselected image callout must remain draft');

  const clrAll = await client.callTool({
    name: 'app_clear_board',
    arguments: { boardId: board.id, scope: 'all' },
  });
  assert.equal(clrAll.structuredContent.board.images.length, 0);

  // 12. Test app_delete_board (deletes custom board, switches back to default, blocks deleting last board)
  const deletedBoardDir = path.join(dataDir, 'boards', board.id);
  const delBoardRes = await client.callTool({
    name: 'app_delete_board',
    arguments: { boardId: board.id },
  });
  assert.ok(!delBoardRes.isError, 'deleting non-last board must succeed');
  assert.equal(delBoardRes.structuredContent.boards.length, 1);
  assert.equal(delBoardRes.structuredContent.board.id, 'default');
  assert.ok(!fs.existsSync(deletedBoardDir), 'deleted board directory must be removed from disk');

  const delLastRes = await client.callTool({
    name: 'app_delete_board',
    arguments: { boardId: 'default' },
  });
  assert.equal(delLastRes.isError, true, 'deleting the last remaining board must fail safely');

  await client.close();
  console.log('ALL SMOKE TESTS PASSED');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
