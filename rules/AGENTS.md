# ArtBoard Visual Review Workflow

- When you render, export, or capture preview images/screenshots for visual art review (or when the user asks to view images on ArtBoard), call `artboard_open` with `pushImages` to place them on the active board and open/refresh the side pane.
- When the user references a shared ArtBoard ID in any conversation (e.g. `ArtBoard:<boardId>`), call `artboard_open(boardId="ArtBoard:<boardId>")` or `artboard_get_feedback(boardId="ArtBoard:<boardId>")` (or `artboard_list_boards` if they only mention a board name) to inspect that board's images and annotations.
- When the user sends an ArtBoard feedback pack (via `sendMessage` or `updateModelContext`) or asks you to check board feedback:
  1. If file paths are not already in the message, call `artboard_get_feedback` first.
  2. Call `read_file` on the listed annotated overview image(s), multi-image group composite(s), high-resolution crop image(s), clean original image(s), and any linked reference image(s) before making edits.
  3. Address each numbered callout (`#1`, `#2`, ...), then call `artboard_resolve_annotations` with the resolved callout numbers/IDs/stroke IDs so the board marks them resolved and auto-hides them from the canvas.
- Keep ArtBoard data inside the plugin's own data directory; never copy ArtBoard temporary exports into the user's asset workspace.
