import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

fs.mkdirSync(distDir, { recursive: true });

// 1. Bundle MCP server as self-contained ESM
await esbuild.build({
  entryPoints: [path.join(rootDir, 'src', 'server.mjs')],
  outfile: path.join(distDir, 'server.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  sourcemap: false,
});

// 2. Copy Python Pillow helper into dist/
fs.copyFileSync(
  path.join(rootDir, 'src', 'image_helper.py'),
  path.join(distDir, 'image_helper.py'),
);

// 3. Bundle Konva + MCP Apps browser UI into a single self-contained HTML
const uiBuild = await esbuild.build({
  entryPoints: [path.join(rootDir, 'src', 'ui', 'app.mjs')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  write: false,
});

const jsCode = uiBuild.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
const cssCode = fs.readFileSync(path.join(rootDir, 'src', 'ui', 'styles.css'), 'utf8');

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>ArtBoard</title>
  <style>${cssCode}</style>
</head>
<body>
  <div id="root" class="ab-root"></div>
  <script>${jsCode}</script>
</body>
</html>
`;

const htmlPath = path.join(distDir, 'app.html');
fs.writeFileSync(htmlPath, html, 'utf8');

const serverBytes = fs.statSync(path.join(distDir, 'server.mjs')).size;
const htmlBytes = fs.statSync(htmlPath).size;
const maxHtmlBytes = 10 * 1024 * 1024;
if (htmlBytes > maxHtmlBytes) {
  throw new Error(`dist/app.html exceeds 10 MiB limit (${htmlBytes} bytes)`);
}

console.log(
  `Built dist/server.mjs (${(serverBytes / 1024).toFixed(1)} KB), dist/app.html (${(htmlBytes / 1024).toFixed(1)} KB), dist/image_helper.py`,
);
