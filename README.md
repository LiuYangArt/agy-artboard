# ArtBoard (Antigravity Plugin)

面向美术与视觉评审协作的 **Antigravity App** 无限画布插件（支持右侧边栏与左侧全屏双入口）。AI 可将渲染图/截图直接推上画板；你在画板上像 PureRef 一样缩放看图、贴参考图、画线、框选编号写反馈并连线参考图，一键打包成对 AI 极省 Token 且高精度的反馈包发回对话。

---

## 核心功能

- **PureRef 风格无限画布**：支持**右键拖拽**、中键拖拽、空格+左键拖拽平移，滚轮朝光标缩放，双击图片居中放大，`Ctrl+V` 粘贴剪贴板截图，拖拽本地图片进板。
- **高效视觉批注工具**：
  - `V` **选择/移动**：拖拽与等比缩放图片（绑定在图上的笔划与批注跟着一起移动），点击图片标题栏 `×` 或按 `Delete` 删图/删框/删笔划。
  - `B` **画笔涂鸦**：6 个高对比预设色 + 自定义色盘 + 粗细预设/滑条，动静分层保证 60fps；画在空白处的自由手绘也能选中删除，发送时自动烘焙成画布总览图给 AI。
  - `R` **框选编号批注**：自动分配 `#1`、`#2` 编号并弹出文字框输入意见，画布上直接显示文字预览；**同时框住多张图时自动识别为跨图组框**，导出时自动拼合组合总览图。
  - `L` **参考连线**：支持拖拽或点击，把 `#编号` 批注或某张图连到目标参考图（双击箭头可删除）。
- **三态批注生命周期（不混发、不丢上下文）**：
  - **待发送（亮色）**：发送按钮实时显示本轮新增数（如 `发给 AI (2)`），默认只发送新增批注。
  - **已发送（半透明灰 + `#N 已发`）**：发给 AI 后自动变灰留在板上对照，不混入下一轮（可随时右键恢复重发）。
  - **已解决（自动隐藏）**：AI 修改完成后调用 `artboard_resolve_annotations` 标记已解决，画布自动隐藏并收纳到底部抽屉的 `显示已解决`。
- **AI 友好焦点包**：画布展示用轻量预览图（`<= 1600px`），发送时后台用原图烘焙**带批注总览图 + 框选区高清局部裁切 + 跨图组框拼图 + 干净原图路径**，极大节省上下文并方便直接进行局部重绘或对比。
- **多画板 & 跨会话共享 ID**：顶部支持新建、重命名画板以及一键复制共享 ID（如 `ArtBoard:default`），在任意新对话粘贴即可继续引用同一画板；所有画板数据保存在插件独立数据目录，不污染业务工作区。
- **开箱即用**：仓库内置预构建零依赖产物（`dist/server.mjs` + `dist/app.html` + `dist/image_helper.py`），克隆即用，无需 `npm install`。

---

## 前置条件

1. **Antigravity App**（支持 MCP Apps 侧边栏与全屏入口）。
2. **Node.js 20+**（用于运行本地 MCP 服务）。
3. **Python 3 + Pillow**（推荐安装，用于高质量缩略图预览与原图级批注烘焙/局部裁切；未安装时会自动降级为直出原图）：
   ```bash
   pip install pillow
   ```

---

## 快速安装（二选一）

### 方式一：直接克隆到 Antigravity 插件目录（推荐）

后续更新只需在该目录执行 `git pull`，免重装。

- **Windows（PowerShell）**：
  ```powershell
  git clone https://github.com/LiuYangArt/agy-artboard.git "$env:USERPROFILE\.gemini\config\plugins\artboard"
  ```
- **macOS / Linux**：
  ```bash
  git clone https://github.com/LiuYangArt/agy-artboard.git ~/.gemini/config/plugins/artboard
  ```

### 方式二：使用 `agy` CLI 安装

```bash
git clone https://github.com/LiuYangArt/agy-artboard.git
agy plugin install ./agy-artboard
```

### 启用与打开

1. 安装后**新开一轮对话**（或重启 Antigravity App）即自动加载启用。
2. 点击右侧边栏 **`+` → ArtBoard** 打开侧边协作画板（或从左侧全局栏打开全屏版）。
3. 也可在对话中直接让 AI 调用 `artboard_open` 把渲染图/截图推上画板。

---

## 常用快捷键

| 按键 / 操作 | 功能 |
| :--- | :--- |
| `右键拖拽` / `中键拖拽` / `空格 + 左键拖拽` | 平移无限画布 |
| `滚轮` | 朝光标位置缩放 |
| `双击图片` / `F` | 单图居中放大 / 适应全部视图 |
| `V` / `B` / `R` / `L` | 选择 / 画笔 / 框选批注 / 参考连线 |
| `Ctrl+V` / 拖入文件 | 粘贴剪贴板截图 / 导入本地参考图 |
| `Ctrl+C` | 复制选中图片（原图）到系统剪贴板 |
| `Delete` / `Backspace` | 删除选中的图片、连线、批注框或笔划 |
| `Ctrl+Z` | 撤销 |

---

## 更新与卸载

- **更新（方式一）**：
  ```powershell
  cd "$env:USERPROFILE\.gemini\config\plugins\artboard"
  git pull
  ```
  随后在 Antigravity **Customizations → Installed → ArtBoard → MCP → Restart** 重启 MCP 服务，并关闭再重新打开 ArtBoard 标签页即可。
- **卸载**：在 Customizations 页面禁用/卸载，或直接删除 `~/.gemini/config/plugins/artboard` 目录。

---

## 二次开发与测试

如需修改源码并重新打包单文件产物：

```bash
npm install
npm run build
npm test
agy plugin validate --strict .
```
