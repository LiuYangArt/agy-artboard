import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { BoardStore } from './board-store.mjs';
import { copyImageToSystemClipboard } from './image-ops.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_RESOURCE_URI = 'ui://artboard/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';

function resolveDataDir() {
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val) return val;
    } else if (arg === '--data-dir' && process.argv[i + 1]) {
      const val = process.argv[i + 1].trim();
      if (val) return val;
    }
  }
  if (process.env.ARTBOARD_DATA_DIR) {
    return process.env.ARTBOARD_DATA_DIR;
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'artboard');
}

const DATA_DIR = resolveDataDir();
const store = new BoardStore(DATA_DIR);

let htmlCache = { path: '', mtimeMs: 0, text: '' };
function loadAppHtml() {
  const htmlPath = process.env.ARTBOARD_APP_HTML || path.resolve(__dirname, 'app.html');
  const st = fs.statSync(htmlPath);
  if (htmlCache.path === htmlPath && htmlCache.mtimeMs === st.mtimeMs && htmlCache.text) {
    return htmlCache.text;
  }
  const text = fs.readFileSync(htmlPath, 'utf8');
  htmlCache = { path: htmlPath, mtimeMs: st.mtimeMs, text };
  return text;
}

function makeToolResponse(text, structuredContent, isError = false) {
  const res = {
    content: [{ type: 'text', text: String(text || '') }],
  };
  if (structuredContent !== undefined) {
    res.structuredContent = structuredContent;
  }
  if (isError) {
    res.isError = true;
  }
  return res;
}

const APP_ONLY_META = { ui: { visibility: ['app'] } };
const MODEL_ONLY_META = { ui: { visibility: ['model'] } };

const TOOLS = [
  {
    name: 'artboard_open',
    title: 'ArtBoard',
    description:
      'Open or refresh the ArtBoard infinite-canvas side pane, switch or create a board (accepts shared board IDs like "ArtBoard:<id>"), and optionally push local render/screenshot/reference images onto the canvas.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: {
          type: 'string',
          description: 'Optional board ID or shared reference (e.g. "ArtBoard:default").',
        },
        boardName: { type: 'string', description: 'Optional board name to open or create.' },
        createIfMissing: {
          type: 'boolean',
          description: 'If true and boardName does not exist, create a new board with that name.',
        },
        pushImages: {
          type: 'array',
          description: 'Optional local images to push onto the board.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Absolute local file path to the image.' },
              label: { type: 'string', description: 'Display label for the image card.' },
              kind: {
                type: 'string',
                enum: ['output', 'reference'],
                description: 'Image role: output (AI render) or reference.',
              },
            },
            required: ['path'],
          },
        },
        focusLastPushed: {
          type: 'boolean',
          description: 'If true, focus the viewport on the newly pushed image.',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: APP_RESOURCE_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'ArtBoard' },
          { type: 'global', title: 'ArtBoard' },
        ],
      },
    },
  },
  {
    name: 'artboard_list_boards',
    title: 'List ArtBoard Boards',
    description:
      'List all saved ArtBoard boards with their shareable IDs (ArtBoard:<id>), image counts, and annotation status counts so you can reference boards across conversations.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: MODEL_ONLY_META,
  },
  {
    name: 'artboard_get_feedback',
    title: 'Get ArtBoard Feedback Pack',
    description:
      'Fetch or generate a compact AI-ready visual feedback pack from ArtBoard (accepts shared IDs like "ArtBoard:<id>"), returning numbered callouts, multi-image group composites, baked overview paths, high-resolution crop paths, and clean original paths.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: {
          type: 'string',
          description: 'Optional board ID or shared ref like "ArtBoard:<id>" (defaults to active board).',
        },
        packId: { type: 'string', description: 'Optional previously exported pack ID.' },
        includeSent: {
          type: 'boolean',
          description: 'Whether to include already-sent (in-progress) annotations (default true).',
        },
        includeResolved: {
          type: 'boolean',
          description: 'Whether to include already-resolved annotations (default false).',
        },
      },
      additionalProperties: false,
    },
    _meta: MODEL_ONLY_META,
  },
  {
    name: 'artboard_resolve_annotations',
    title: 'Resolve ArtBoard Annotations',
    description:
      'Mark specified ArtBoard callout numbers/IDs or strokes as resolved after applying visual fixes.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: 'Optional board ID (defaults to active board).' },
        calloutNums: {
          type: 'array',
          items: { type: 'number' },
          description: 'Callout numbers to mark resolved (e.g. [1, 2]).',
        },
        calloutIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Callout IDs to mark resolved.',
        },
        strokeIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Stroke IDs to mark resolved.',
        },
        resolveAllOpen: {
          type: 'boolean',
          description: 'Mark all open annotations on the board as resolved.',
        },
        note: { type: 'string', description: 'Optional short summary of what was fixed.' },
      },
      additionalProperties: false,
    },
    _meta: MODEL_ONLY_META,
  },

  // --- App-only tools (hidden from model) ---
  {
    name: 'app_list_boards',
    description: 'List all boards.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_create_board',
    description: 'Create a new board and switch to it.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_rename_board',
    description: 'Rename a board.',
    inputSchema: {
      type: 'object',
      properties: { boardId: { type: 'string' }, name: { type: 'string' } },
      required: ['boardId', 'name'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_delete_board',
    description: 'Delete a board.',
    inputSchema: {
      type: 'object',
      properties: { boardId: { type: 'string' } },
      required: ['boardId'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_board',
    description: 'Get full board metadata (or unchanged if ifVersion matches).',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        ifVersion: { type: 'number' },
        setActive: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_save_viewport',
    description: 'Persist only the canvas viewport without touching annotations or version.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        viewport: { type: 'object' },
      },
      required: ['boardId', 'viewport'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_save_board',
    description: 'Persist board viewport, images, strokes, callouts, and links.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        viewport: { type: 'object' },
        images: { type: 'array' },
        strokes: { type: 'array' },
        callouts: { type: 'array' },
        links: { type: 'array' },
        nextAnnotationNum: { type: 'number' },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_upload_image',
    description: 'Upload a pasted or dropped image onto the board.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        dataUrl: { type: 'string' },
        filename: { type: 'string' },
        kind: { type: 'string', enum: ['output', 'reference'] },
        x: { type: 'number' },
        y: { type: 'number' },
      },
      required: ['boardId', 'dataUrl'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_image_preview',
    description: 'Fetch a single preview image data URL.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        imageId: { type: 'string' },
      },
      required: ['boardId', 'imageId'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_copy_image_to_clipboard',
    description: 'Copy the full-resolution original image to the OS system clipboard.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        imageId: { type: 'string' },
      },
      required: ['boardId', 'imageId'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_delete_image',
    description: 'Delete an image and its bound annotations from a board.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        imageId: { type: 'string' },
      },
      required: ['boardId', 'imageId'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_clear_board',
    description: 'Clear annotations only or clear the entire board (images + annotations).',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        scope: { type: 'string', enum: ['annotations', 'all'] },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_export_feedback',
    description: 'Bake and export a focus feedback pack for the AI.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        mode: { type: 'string', enum: ['open', 'selected'] },
        selectedImageIds: { type: 'array', items: { type: 'string' } },
        selectedCalloutIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
];

const server = new Server(
  { name: 'artboard', version: '1.0.0' },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_RESOURCE_URI,
      name: 'ArtBoard Canvas UI',
      description: 'Interactive infinite canvas for visual art review and AI feedback.',
      mimeType: APP_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_RESOURCE_URI) {
    throw new Error(`Unknown resource URI: ${request.params.uri}`);
  }
  const html = loadAppHtml();
  return {
    contents: [
      {
        uri: APP_RESOURCE_URI,
        mimeType: APP_MIME_TYPE,
        text: html,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  try {
    switch (name) {
      case 'artboard_open': {
        const boardId = store.resolveBoardId({
          boardId: args.boardId,
          boardName: args.boardName,
          createIfMissing: Boolean(args.createIfMissing),
        });
        store.setActiveBoard(boardId);

        let added = [];
        if (Array.isArray(args.pushImages) && args.pushImages.length > 0) {
          const pushed = await store.pushLocalImages(boardId, args.pushImages);
          added = pushed.added;
        }

        const board = store.getBoard(boardId);
        const boardsList = store.listBoards();
        const openCallouts = board.callouts.filter((c) => c.status !== 'resolved').length;
        const summary =
          added.length > 0
            ? `已打开画板「${board.name}」并推入 ${added.length} 张图片（当前共 ${board.images.length} 张图，${openCallouts} 条待处理批注）。`
            : `已打开画板「${board.name}」（${board.images.length} 张图，${openCallouts} 条待处理批注）。`;

        return makeToolResponse(summary, {
          board,
          boards: boardsList.boards,
          activeBoardId: boardsList.activeBoardId,
          focusImageId:
            args.focusLastPushed !== false && added.length > 0 ? added[added.length - 1].id : null,
        });
      }

      case 'artboard_list_boards': {
        const detailed = store.listBoardsDetailed();
        const lines = detailed.boards.map(
          (b) =>
            `- **${b.name}** (\`${b.shareRef}\`) · ${b.imageCount} 图 · 待发 ${b.draftCount} / 处理中 ${b.sentCount} / 已解决 ${b.resolvedCount}${b.id === detailed.activeBoardId ? ' [当前]' : ''}`,
        );
        return makeToolResponse(lines.join('\n') || '暂无画板。', detailed);
      }

      case 'artboard_get_feedback': {
        const boardId = store.resolveBoardId({ boardId: args.boardId });
        if (args.packId) {
          const saved = store.getSavedPack(boardId, args.packId);
          if (saved) {
            return makeToolResponse(saved.markdown, {
              packId: saved.packId,
              boardId: saved.boardId,
              manifest: saved,
            });
          }
        }
        const pack = await store.exportFeedbackPack(boardId, {
          mode: 'open',
          includeSent: args.includeSent !== false,
          includeResolved: Boolean(args.includeResolved),
          markAsSent: false,
        });
        return makeToolResponse(pack.markdown, {
          packId: pack.packId,
          boardId: pack.boardId,
          openCount: pack.openCount,
          filesCount: pack.filesCount,
          manifest: pack.manifest,
        });
      }

      case 'artboard_resolve_annotations': {
        const boardId = store.resolveBoardId({ boardId: args.boardId });
        const res = store.resolveAnnotations(boardId, {
          calloutNums: args.calloutNums,
          calloutIds: args.calloutIds,
          strokeIds: args.strokeIds,
          resolveAllOpen: Boolean(args.resolveAllOpen),
        });
        const msg = `已在画板「${res.board.name}」标记 ${res.resolvedCallouts} 条批注、${res.resolvedStrokes} 条手绘笔划为已解决。${args.note ? `（${args.note}）` : ''}`;
        return makeToolResponse(msg, {
          boardId: res.board.id,
          version: res.board.version,
          resolvedCallouts: res.resolvedCallouts,
          resolvedStrokes: res.resolvedStrokes,
        });
      }

      case 'app_list_boards': {
        const list = store.listBoards();
        return makeToolResponse('ok', list);
      }

      case 'app_create_board': {
        const board = store.createBoard(args.name);
        const list = store.listBoards();
        return makeToolResponse('ok', {
          board,
          boards: list.boards,
          activeBoardId: list.activeBoardId,
        });
      }

      case 'app_rename_board': {
        const board = store.renameBoard(args.boardId, args.name);
        const list = store.listBoards();
        return makeToolResponse('ok', {
          board,
          boards: list.boards,
          activeBoardId: list.activeBoardId,
        });
      }

      case 'app_delete_board': {
        const list = store.deleteBoard(args.boardId);
        const board = store.getBoard(list.activeBoardId);
        return makeToolResponse('ok', {
          board,
          boards: list.boards,
          activeBoardId: list.activeBoardId,
        });
      }

      case 'app_get_board': {
        const boardId = store.resolveBoardId({ boardId: args.boardId });
        if (args.setActive) {
          store.setActiveBoard(boardId);
        }
        const board = store.getBoard(boardId);
        if (Number.isFinite(args.ifVersion) && board.version === args.ifVersion) {
          return makeToolResponse('unchanged', { unchanged: true, version: board.version });
        }
        const list = store.listBoards();
        return makeToolResponse('ok', {
          unchanged: false,
          board,
          boards: list.boards,
          activeBoardId: list.activeBoardId,
        });
      }

      case 'app_save_viewport': {
        const res = store.saveViewport(args.boardId, args.viewport);
        return makeToolResponse('saved', res);
      }

      case 'app_save_board': {
        const board = store.saveBoardState(args.boardId, args);
        return makeToolResponse('saved', {
          boardId: board.id,
          version: board.version,
          updatedAt: board.updatedAt,
        });
      }

      case 'app_upload_image': {
        const res = await store.uploadImage(args.boardId, {
          dataUrl: args.dataUrl,
          filename: args.filename,
          kind: args.kind,
          x: args.x,
          y: args.y,
        });
        return makeToolResponse('uploaded', {
          board: res.board,
          image: res.image,
          previewDataUrl: res.previewDataUrl,
        });
      }

      case 'app_get_image_preview': {
        const res = store.getImagePreview(args.boardId, args.imageId);
        return makeToolResponse('ok', res);
      }

      case 'app_copy_image_to_clipboard': {
        const { image, originalPath } = store.getImageOriginalPath(args.boardId, args.imageId);
        await copyImageToSystemClipboard({ dataDir: DATA_DIR, imagePath: originalPath });
        return makeToolResponse('copied', {
          ok: true,
          imageId: image.id,
          label: image.label,
          origWidth: image.origWidth,
          origHeight: image.origHeight,
        });
      }

      case 'app_delete_image': {
        const board = store.deleteImage(args.boardId, args.imageId);
        return makeToolResponse('deleted', { board });
      }

      case 'app_clear_board': {
        const board = store.clearBoard(args.boardId, args.scope || 'all');
        return makeToolResponse('cleared', { board });
      }

      case 'app_export_feedback': {
        const pack = await store.exportFeedbackPack(args.boardId, {
          mode: args.mode || 'open',
          selectedImageIds: args.selectedImageIds || [],
          selectedCalloutIds: args.selectedCalloutIds || [],
          includeSent: false,
          includeResolved: false,
          markAsSent: true,
        });
        return makeToolResponse('exported', {
          packId: pack.packId,
          boardId: pack.boardId,
          boardName: pack.boardName,
          markdown: pack.markdown,
          openCount: pack.openCount,
          strokeCount: pack.strokeCount,
          selectedImageCount: pack.selectedImageCount,
          markedSentCount: pack.markedSentCount,
          filesCount: pack.filesCount,
          ignoredImageCount: pack.ignoredImageCount,
          board: pack.board,
        });
      }

      default:
        return makeToolResponse(`Unknown tool: ${name}`, { error: `Unknown tool: ${name}` }, true);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return makeToolResponse(`ArtBoard 错误: ${message}`, { error: message }, true);
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
