import base64
import json
import os
import re
import shutil
import sys
from io import BytesIO
from PIL import Image, ImageDraw, ImageFont, ImageOps


def safe_name(name: str, max_len: int = 36) -> str:
    stem = os.path.splitext(os.path.basename(name or "image"))[0]
    cleaned = re.sub(r"[^A-Za-z0-9_\-\u4e00-\u9fff]+", "_", stem).strip("_")
    return (cleaned or "image")[:max_len]


def parse_hex_color(hex_str: str, alpha: int = 255):
    s = (hex_str or "#ff3b30").strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    if len(s) != 6:
        return (255, 59, 48, alpha)
    try:
        r = int(s[0:2], 16)
        g = int(s[2:4], 16)
        b = int(s[4:6], 16)
        return (r, g, b, alpha)
    except ValueError:
        return (255, 59, 48, alpha)


def badge_text_color(rgba):
    r, g, b, _ = rgba
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    return (17, 24, 39, 255) if lum > 175 else (255, 255, 255, 255)


def load_font(size: int):
    size = max(12, min(size, 96))
    candidates = [
        r"C:\Windows\Fonts\segoeuib.ttf",
        r"C:\Windows\Fonts\arialbd.ttf",
        r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\seguisb.ttf",
    ]
    for fp in candidates:
        if os.path.exists(fp):
            try:
                return ImageFont.truetype(fp, size=size)
            except Exception:
                pass
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def has_meaningful_alpha(img: Image.Image) -> bool:
    if img.mode in ("RGBA", "LA", "PA"):
        alpha = img.getchannel("A")
        lo, _ = alpha.getextrema()
        return lo < 250
    return False


def handle_prepare_image(cmd: dict) -> dict:
    input_path = cmd.get("inputPath")
    input_b64 = cmd.get("inputBase64")
    original_out_base = cmd["originalOutBase"]
    preview_out_base = cmd["previewOutBase"]
    max_preview = int(cmd.get("maxPreviewSide", 1600))

    os.makedirs(os.path.dirname(original_out_base), exist_ok=True)
    os.makedirs(os.path.dirname(preview_out_base), exist_ok=True)

    raw_bytes = None
    src_ext = ".png"
    if input_path:
        src_ext = os.path.splitext(input_path)[1].lower() or ".png"
        img = Image.open(input_path)
    elif input_b64:
        b64_data = input_b64
        if "," in b64_data and b64_data.startswith("data:"):
            header, b64_data = b64_data.split(",", 1)
            if "jpeg" in header or "jpg" in header:
                src_ext = ".jpg"
            elif "webp" in header:
                src_ext = ".webp"
            else:
                src_ext = ".png"
        raw_bytes = base64.b64decode(b64_data)
        img = Image.open(BytesIO(raw_bytes))
    else:
        raise ValueError("Missing inputPath or inputBase64")

    exif_orientation = None
    try:
        exif = img.getexif()
        if exif:
            exif_orientation = exif.get(274)
    except Exception:
        pass

    img = ImageOps.exif_transpose(img)
    orig_w, orig_h = img.size

    if src_ext not in (".png", ".jpg", ".jpeg", ".webp"):
        src_ext = ".png"
    original_path = original_out_base + src_ext

    if input_path and (exif_orientation in (None, 1)) and os.path.splitext(input_path)[1].lower() in (".png", ".jpg", ".jpeg", ".webp"):
        shutil.copy2(input_path, original_path)
    elif raw_bytes is not None and (exif_orientation in (None, 1)):
        with open(original_path, "wb") as f:
            f.write(raw_bytes)
    else:
        if src_ext in (".jpg", ".jpeg"):
            img.convert("RGB").save(original_path, format="JPEG", quality=92)
        elif src_ext == ".webp":
            img.save(original_path, format="WEBP", quality=92)
        else:
            img.save(original_path, format="PNG")

    orig_size_bytes = os.path.getsize(original_path)
    alpha = has_meaningful_alpha(img)

    if max(orig_w, orig_h) <= max_preview and orig_size_bytes <= 350 * 1024 and src_ext in (".png", ".jpg", ".jpeg", ".webp"):
        preview_ext = src_ext
        preview_path = preview_out_base + preview_ext
        shutil.copy2(original_path, preview_path)
        prev_w, prev_h = orig_w, orig_h
    else:
        preview_img = img.copy()
        if max(orig_w, orig_h) > max_preview:
            preview_img.thumbnail((max_preview, max_preview), Image.Resampling.LANCZOS)
        prev_w, prev_h = preview_img.size
        if alpha:
            preview_ext = ".webp"
            preview_path = preview_out_base + preview_ext
            preview_img.convert("RGBA").save(preview_path, format="WEBP", quality=86)
        else:
            preview_ext = ".jpg"
            preview_path = preview_out_base + preview_ext
            preview_img.convert("RGB").save(preview_path, format="JPEG", quality=86, optimize=True)

    mime_map = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
    }
    return {
        "ok": True,
        "origWidth": orig_w,
        "origHeight": orig_h,
        "previewWidth": prev_w,
        "previewHeight": prev_h,
        "originalPath": original_path,
        "previewPath": preview_path,
        "previewMime": mime_map.get(preview_ext, "image/jpeg"),
        "previewBytes": os.path.getsize(preview_path),
    }


def draw_stroke(draw: ImageDraw.ImageDraw, stroke: dict, W: int, H: int):
    pts = stroke.get("points") or []
    if len(pts) < 2:
        return
    color = parse_hex_color(stroke.get("color", "#ff3b30"), 235)
    width_ratio = stroke.get("widthRatio")
    if width_ratio is None:
        width_ratio = float(stroke.get("width", 4)) / 640.0
    px_w = max(2, int(round(float(width_ratio) * W)))
    r = px_w / 2.0

    coords = [(float(pts[i]) * W, float(pts[i + 1]) * H) for i in range(0, len(pts) - 1, 2)]
    if len(coords) == 1:
        x0, y0 = coords[0]
        draw.ellipse((x0 - r, y0 - r, x0 + r, y0 + r), fill=color)
        return

    for i in range(len(coords) - 1):
        draw.line([coords[i], coords[i + 1]], fill=color, width=px_w)
    for x, y in coords:
        draw.ellipse((x - r, y - r, x + r, y + r), fill=color)


def draw_callout(draw: ImageDraw.ImageDraw, callout: dict, W: int, H: int):
    x1 = float(callout.get("x", 0)) * W
    y1 = float(callout.get("y", 0)) * H
    x2 = x1 + float(callout.get("w", 0.1)) * W
    y2 = y1 + float(callout.get("h", 0.1)) * H
    if x2 < x1:
        x1, x2 = x2, x1
    if y2 < y1:
        y1, y2 = y2, y1

    col_solid = parse_hex_color(callout.get("color", "#ff3b30"), 240)
    col_fill = parse_hex_color(callout.get("color", "#ff3b30"), 34)
    bw = max(3, int(round(min(W, H) * 0.0045)))

    draw.rectangle((x1, y1, x2, y2), fill=col_fill, outline=col_solid, width=bw)

    tag = f"#{callout.get('num', '?')}"
    font_size = max(18, int(round(min(W, H) * 0.026)))
    font = load_font(font_size)
    tb = draw.textbbox((0, 0), tag, font=font)
    tw = tb[2] - tb[0]
    th = tb[3] - tb[1]
    pad_x = max(8, int(font_size * 0.4))
    pad_y = max(4, int(font_size * 0.22))
    pill_w = tw + pad_x * 2
    pill_h = th + pad_y * 2

    bx = max(2, min(x1, W - pill_w - 2))
    by = y1 - pill_h - 4
    if by < 2:
        by = min(y1 + 4, H - pill_h - 2)

    draw.rounded_rectangle(
        (bx, by, bx + pill_w, by + pill_h),
        radius=max(6, pill_h // 3),
        fill=col_solid,
        outline=(255, 255, 255, 220),
        width=max(1, bw // 2),
    )
    txt_col = badge_text_color(col_solid)
    draw.text((bx + pad_x - tb[0], by + pad_y - tb[1]), tag, fill=txt_col, font=font)


def render_group_composite(group_item: dict, output_dir: str, max_side: int = 1600):
    co = group_item.get("callout") or {}
    images = group_item.get("images") or []
    strokes_by_img = group_item.get("strokesByImage") or {}
    if not images:
        return None

    gx1 = float(co.get("x", 0))
    gy1 = float(co.get("y", 0))
    gx2 = gx1 + float(co.get("w", 100))
    gy2 = gy1 + float(co.get("h", 100))

    min_x = gx1
    min_y = gy1 - 28.0
    max_x = gx2
    max_y = gy2
    for im in images:
        ix = float(im.get("x", 0))
        iy = float(im.get("y", 0))
        iw = max(1.0, float(im.get("width", 200)))
        ih = max(1.0, float(im.get("height", 200)))
        min_x = min(min_x, ix)
        min_y = min(min_y, iy - 28.0)
        max_x = max(max_x, ix + iw)
        max_y = max(max_y, iy + ih)

    pad = 28.0
    min_x -= pad
    min_y -= pad
    max_x += pad
    max_y += pad

    span_w = max(1.0, max_x - min_x)
    span_h = max(1.0, max_y - min_y)
    scale = min(2.0, max_side / max(span_w, span_h))
    out_w = max(64, int(round(span_w * scale)))
    out_h = max(64, int(round(span_h * scale)))

    canvas = Image.new("RGBA", (out_w, out_h), (24, 28, 36, 255))
    overlay = Image.new("RGBA", (out_w, out_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    label_font = load_font(max(13, int(round(14 * scale))))

    covered_ids = []
    for im in images:
        orig_path = im.get("originalPath")
        if not orig_path or not os.path.exists(orig_path):
            continue
        covered_ids.append(im.get("imageId"))
        ix = int(round((float(im.get("x", 0)) - min_x) * scale))
        iy = int(round((float(im.get("y", 0)) - min_y) * scale))
        iw = max(16, int(round(float(im.get("width", 200)) * scale)))
        ih = max(16, int(round(float(im.get("height", 200)) * scale)))

        src = Image.open(orig_path)
        src = ImageOps.exif_transpose(src).convert("RGBA")
        resized = src.resize((iw, ih), Image.Resampling.LANCZOS)

        # Draw bound strokes onto this image if any
        im_strokes = strokes_by_img.get(im.get("imageId")) or []
        if im_strokes:
            st_ov = Image.new("RGBA", (iw, ih), (0, 0, 0, 0))
            st_draw = ImageDraw.Draw(st_ov)
            for st in im_strokes:
                draw_stroke(st_draw, st, iw, ih)
            resized = Image.alpha_composite(resized, st_ov)

        canvas.alpha_composite(resized, (ix, iy))

        # Image caption bar above each image
        lbl = str(im.get("label") or im.get("imageId") or "")
        tb = draw.textbbox((0, 0), lbl, font=label_font)
        tw = tb[2] - tb[0]
        th = tb[3] - tb[1]
        bar_y = max(2, iy - th - 10)
        draw.rounded_rectangle(
            (ix, bar_y, min(out_w - 2, ix + tw + 14), bar_y + th + 8),
            radius=5,
            fill=(17, 24, 39, 230),
            outline=(100, 116, 139, 200),
            width=1,
        )
        draw.text((ix + 7 - tb[0], bar_y + 4 - tb[1]), lbl, fill=(243, 244, 246, 255), font=label_font)

    # Draw the group callout box + #N badge on top
    rx1 = (gx1 - min_x) * scale
    ry1 = (gy1 - min_y) * scale
    rx2 = (gx2 - min_x) * scale
    ry2 = (gy2 - min_y) * scale
    col_solid = parse_hex_color(co.get("color", "#ff3b30"), 245)
    col_fill = parse_hex_color(co.get("color", "#ff3b30"), 26)
    bw = max(3, int(round(min(out_w, out_h) * 0.0045)))
    draw.rectangle((rx1, ry1, rx2, ry2), fill=col_fill, outline=col_solid, width=bw)

    tag = f"#{co.get('num', '?')} (组·{len(covered_ids)}图)"
    font_size = max(16, int(round(min(out_w, out_h) * 0.024)))
    badge_font = load_font(font_size)
    tb = draw.textbbox((0, 0), tag, font=badge_font)
    tw = tb[2] - tb[0]
    th = tb[3] - tb[1]
    pad_x = max(8, int(font_size * 0.4))
    pad_y = max(4, int(font_size * 0.22))
    pill_w = tw + pad_x * 2
    pill_h = th + pad_y * 2
    bx = max(2, min(rx1, out_w - pill_w - 2))
    by = ry1 - pill_h - 4
    if by < 2:
        by = min(ry1 + 4, out_h - pill_h - 2)
    draw.rounded_rectangle(
        (bx, by, bx + pill_w, by + pill_h),
        radius=max(6, pill_h // 3),
        fill=col_solid,
        outline=(255, 255, 255, 220),
        width=max(1, bw // 2),
    )
    draw.text((bx + pad_x - tb[0], by + pad_y - tb[1]), tag, fill=badge_text_color(col_solid), font=badge_font)

    composited = Image.alpha_composite(canvas, overlay)
    num = co.get("num", 0)
    out_path = os.path.join(output_dir, f"group_{num}.png")
    composited.convert("RGB").save(out_path, format="PNG", optimize=True)
    return {
        "calloutId": co.get("id"),
        "num": num,
        "path": out_path,
        "width": composited.size[0],
        "height": composited.size[1],
        "coveredImageIds": covered_ids,
    }


def render_unbound_sketch(sketch: dict, output_dir: str, max_side: int = 1600):
    strokes = sketch.get("strokes") or []
    images = sketch.get("images") or []
    if not strokes:
        return None

    min_x = float("inf")
    min_y = float("inf")
    max_x = float("-inf")
    max_y = float("-inf")

    for st in strokes:
        pts = st.get("points") or []
        for i in range(0, len(pts) - 1, 2):
            px, py = float(pts[i]), float(pts[i + 1])
            min_x = min(min_x, px)
            min_y = min(min_y, py)
            max_x = max(max_x, px)
            max_y = max(max_y, py)

    for im in images:
        ix = float(im.get("x", 0))
        iy = float(im.get("y", 0))
        iw = max(1.0, float(im.get("width", 200)))
        ih = max(1.0, float(im.get("height", 200)))
        min_x = min(min_x, ix)
        min_y = min(min_y, iy - 26.0)
        max_x = max(max_x, ix + iw)
        max_y = max(max_y, iy + ih)

    if min_x == float("inf"):
        return None

    pad = 36.0
    min_x -= pad
    min_y -= pad
    max_x += pad
    max_y += pad

    span_w = max(64.0, max_x - min_x)
    span_h = max(64.0, max_y - min_y)
    scale = min(1.5, max_side / max(span_w, span_h))
    out_w = max(64, int(round(span_w * scale)))
    out_h = max(64, int(round(span_h * scale)))

    canvas = Image.new("RGBA", (out_w, out_h), (24, 28, 36, 255))
    overlay = Image.new("RGBA", (out_w, out_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    label_font = load_font(max(12, int(round(13 * scale))))

    for im in images:
        orig_path = im.get("originalPath")
        if not orig_path or not os.path.exists(orig_path):
            continue
        ix = int(round((float(im.get("x", 0)) - min_x) * scale))
        iy = int(round((float(im.get("y", 0)) - min_y) * scale))
        iw = max(16, int(round(float(im.get("width", 200)) * scale)))
        ih = max(16, int(round(float(im.get("height", 200)) * scale)))
        src = Image.open(orig_path)
        src = ImageOps.exif_transpose(src).convert("RGBA")
        resized = src.resize((iw, ih), Image.Resampling.LANCZOS)
        canvas.alpha_composite(resized, (ix, iy))

        lbl = str(im.get("label") or im.get("imageId") or "")
        tb = draw.textbbox((0, 0), lbl, font=label_font)
        tw = tb[2] - tb[0]
        th = tb[3] - tb[1]
        bar_y = max(2, iy - th - 8)
        draw.rounded_rectangle(
            (ix, bar_y, min(out_w - 2, ix + tw + 12), bar_y + th + 6),
            radius=4,
            fill=(17, 24, 39, 220),
            outline=(100, 116, 139, 190),
            width=1,
        )
        draw.text((ix + 6 - tb[0], bar_y + 3 - tb[1]), lbl, fill=(243, 244, 246, 255), font=label_font)

    for st in strokes:
        pts = st.get("points") or []
        if len(pts) < 2:
            continue
        color = parse_hex_color(st.get("color", "#ff3b30"), 240)
        px_w = max(2, int(round(float(st.get("width", 4)) * scale)))
        r = px_w / 2.0
        coords = [((float(pts[i]) - min_x) * scale, (float(pts[i + 1]) - min_y) * scale) for i in range(0, len(pts) - 1, 2)]
        if len(coords) == 1:
            x0, y0 = coords[0]
            draw.ellipse((x0 - r, y0 - r, x0 + r, y0 + r), fill=color)
        else:
            for i in range(len(coords) - 1):
                draw.line([coords[i], coords[i + 1]], fill=color, width=px_w)
            for x, y in coords:
                draw.ellipse((x - r, y - r, x + r, y + r), fill=color)

    composited = Image.alpha_composite(canvas, overlay)
    out_path = os.path.join(output_dir, "canvas_sketch.png")
    composited.convert("RGB").save(out_path, format="PNG", optimize=True)
    return {
        "path": out_path,
        "width": composited.size[0],
        "height": composited.size[1],
        "strokeCount": len(strokes),
    }


def handle_bake_feedback(cmd: dict) -> dict:
    output_dir = cmd["outputDir"]
    items = cmd.get("items") or []
    group_items = cmd.get("groupItems") or []
    unbound_sketch = cmd.get("unboundSketch")
    max_overview = int(cmd.get("maxOverviewSide", 2048))
    max_crop = int(cmd.get("maxCropSide", 1600))
    os.makedirs(output_dir, exist_ok=True)

    overview_files = []
    crop_files = []
    group_files = []
    sketch_file = None

    for idx, item in enumerate(items, start=1):
        orig_path = item["originalPath"]
        label = item.get("label") or f"image_{idx}"
        sname = safe_name(label)
        strokes = item.get("strokes") or []
        callouts = item.get("callouts") or []

        base = Image.open(orig_path)
        base = ImageOps.exif_transpose(base).convert("RGBA")
        W, H = base.size

        if max(W, H) > 4096:
            scale = 4096.0 / max(W, H)
            base = base.resize((int(W * scale), int(H * scale)), Image.Resampling.LANCZOS)
            W, H = base.size

        overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        draw = ImageDraw.Draw(overlay)

        for st in strokes:
            draw_stroke(draw, st, W, H)
        for co in callouts:
            draw_callout(draw, co, W, H)

        composited = Image.alpha_composite(base, overlay)

        # Save overview
        ov_img = composited
        if max(W, H) > max_overview:
            ov_img = composited.copy()
            ov_img.thumbnail((max_overview, max_overview), Image.Resampling.LANCZOS)
        ov_path = os.path.join(output_dir, f"annotated_{idx}_{sname}.png")
        ov_img.convert("RGB").save(ov_path, format="PNG", optimize=True)
        overview_files.append({
            "imageId": item["imageId"],
            "label": label,
            "path": ov_path,
            "width": ov_img.size[0],
            "height": ov_img.size[1],
        })

        # Save high-res crops for each callout (skip redundant crops on tiny images <= 320px)
        skip_small_crops = bool(cmd.get("skipSmallCrops", True))
        if skip_small_crops and max(W, H) <= 320:
            continue
        for co in callouts:
            x1 = float(co.get("x", 0)) * W
            y1 = float(co.get("y", 0)) * H
            x2 = x1 + float(co.get("w", 0.1)) * W
            y2 = y1 + float(co.get("h", 0.1)) * H
            if x2 < x1:
                x1, x2 = x2, x1
            if y2 < y1:
                y1, y2 = y2, y1

            bw = max(1.0, x2 - x1)
            bh = max(1.0, y2 - y1)
            pad_x = max(bw * 0.14, min(W, H) * 0.06, 80.0)
            pad_y = max(bh * 0.14, min(W, H) * 0.06, 80.0)

            cx1 = max(0, int(round(x1 - pad_x)))
            cy1 = max(0, int(round(y1 - pad_y)))
            cx2 = min(W, int(round(x2 + pad_x)))
            cy2 = min(H, int(round(y2 + pad_y)))
            if cx2 - cx1 < 16 or cy2 - cy1 < 16:
                continue

            crop_img = composited.crop((cx1, cy1, cx2, cy2))
            if max(crop_img.size) > max_crop:
                crop_img.thumbnail((max_crop, max_crop), Image.Resampling.LANCZOS)
            num = co.get("num", 0)
            crop_path = os.path.join(output_dir, f"crop_{num}_{sname}.png")
            crop_img.convert("RGB").save(crop_path, format="PNG", optimize=True)
            crop_files.append({
                "calloutId": co.get("id"),
                "num": num,
                "imageId": item["imageId"],
                "label": label,
                "path": crop_path,
                "width": crop_img.size[0],
                "height": crop_img.size[1],
            })

    for g_item in group_items:
        g_res = render_group_composite(g_item, output_dir, max_side=max_crop)
        if g_res:
            group_files.append(g_res)

    if unbound_sketch and (unbound_sketch.get("strokes") or []):
        sketch_file = render_unbound_sketch(unbound_sketch, output_dir, max_side=max_crop)

    return {
        "ok": True,
        "overviewFiles": overview_files,
        "cropFiles": crop_files,
        "groupFiles": group_files,
        "sketchFile": sketch_file,
    }


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Missing command JSON path"}))
        sys.exit(1)
    cmd_path = sys.argv[1]
    try:
        with open(cmd_path, "r", encoding="utf-8") as f:
            cmd = json.load(f)
        action = cmd.get("action")
        if action == "prepare_image":
            res = handle_prepare_image(cmd)
        elif action == "bake_feedback":
            res = handle_bake_feedback(cmd)
        else:
            res = {"ok": False, "error": f"Unknown action: {action}"}
        print(json.dumps(res, ensure_ascii=False))
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
