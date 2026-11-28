#!/usr/bin/env python3
"""Generate every Lume brand asset from one geometry.

The mark is the product's name made literal: a warm crescent (lume = light)
on a night-ink squircle. This script is the single source of truth for

* the app icon: src-tauri/icons/{app-icon,icon}.png, 32x32.png,
  128x128.png, 128x128@2x.png, icon.icns (macOS) and icon.ico (Windows
  executable and NSIS installer; no Windows Store tiles);
* the QA build icon (teal tile + amber "QA" badge): src-tauri/icons/qa/*;
* the favicon: public/favicon.svg + public/favicon-32.png;
* the in-app <Logo> path data (printed with --print-svg; paste into
  src/ui/Logo.tsx when the geometry changes).

Design rules (v2)
-----------------
* Crescent = outer circle r 1.0 minus inner circle r 0.72 offset (0.36, -0.13).
  Its back is 0.66 r thick (v1: 0.82 r inner, 0.46 r back), so the horns still
  taper but the body survives at 16 px.
* Mark height = 0.62 of the squircle (v1: 0.55, which read as ~52 % in the
  Dock). Optically centred on its bounding box, nudged 2 % right.
* Tile: Apple grid (squircle n = 5, 80.8 % of the artboard, soft contact
  shadow) at 64 px and up. The ink is lifted and blue-shifted (#2c3345 ->
  #131620) so Lume is a night sky, not a second black tile next to Terminal.
* Small masters are drawn, not downscaled: 16 and 32 px use a 14/28 px
  squircle, a pixel-snapped crescent box (10/20 px) whose horn tips are
  hardened by a coverage curve, flat colours, no glow, no rim, no shadow.
* QA: identical mark on a teal tile; an amber "QA" pill from 64 px up. At 16
  and 32 px the tile hue alone separates it.

Usage:  python3 scripts/assets/make-app-icon.py [--print-svg]
Needs numpy + Pillow; iconutil (macOS) for .icns.
The .ico is written by Pillow on any platform.
"""

from __future__ import annotations

import math
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[2]
ICONS = ROOT / "src-tauri" / "icons"
PUBLIC = ROOT / "public"

SUPER_N = 5.0
INNER_R = 0.72
OFFSET = (0.36, -0.13)            # inner circle displacement (right, up)
MARK = 0.62                       # crescent box height / squircle side
NUDGE = (0.022, 0.004)            # optical offset of the box, share of squircle
BAND = 0.335                      # QA badge band top, share of squircle below centre

C = lambda h: np.array([int(h[i:i + 2], 16) for i in (1, 3, 5)], dtype=np.float32)
RELEASE = {"top": C("#2c3345"), "bottom": C("#131620")}
QA = {"top": C("#1f5c5a"), "bottom": C("#0c2a2b")}
CREAM_TOP = C("#fff6e6")
CREAM_BOTTOM = C("#efcc9a")
CREAM_SHADE = C("#d6a873")       # concave face, large sizes only
AMBER = C("#e3a267")              # ink accent token
BADGE_TEXT = C("#2a1a0c")


# ── geometry ────────────────────────────────────────────────────────────────
def crescent_box() -> tuple[float, float, float, float]:
    """Bounding box of the crescent in local units (sampled; runs once)."""
    c = np.linspace(-1.05, 1.05, 1400, dtype=np.float64)
    xx, yy = np.meshgrid(c, c)
    inside = (np.hypot(xx, yy) <= 1.0) & (np.hypot(xx - OFFSET[0], yy - OFFSET[1]) > INNER_R)
    xs = c[np.where(inside.any(axis=0))[0]]
    ys = c[np.where(inside.any(axis=1))[0]]
    return float(xs.min()), float(xs.max()), float(ys.min()), float(ys.max())


BOX = crescent_box()


def place(side: float, mark: float = MARK, nudge=NUDGE, snap: float | None = None):
    """Outer centre, scale for a squircle of 'side' units centred at 0.

    snap: pixel size in these units; the box top/bottom land on pixel edges.
    """
    x0, x1, y0, y1 = BOX
    scale = mark * side / (y1 - y0)
    cx = nudge[0] * side - (x0 + x1) / 2 * scale
    cy = nudge[1] * side - (y0 + y1) / 2 * scale
    if snap:
        top = cy + y0 * scale
        cy += round(top / snap) * snap - top
        left = cx + x0 * scale
        cx += round(left / snap) * snap - left
    return cx, cy, scale


def circle_intersections():
    d = math.hypot(*OFFSET)
    a = (1 - INNER_R ** 2 + d * d) / (2 * d)
    h = math.sqrt(1 - a * a)
    ux, uy = OFFSET[0] / d, OFFSET[1] / d
    px, py = a * ux, a * uy
    return (px + h * uy, py - h * ux), (px - h * uy, py + h * ux)


def squircle_quadrant_beziers():
    """Two cubics approximating one quadrant of |x|^n + |y|^n = 1."""
    m = 2 ** (-1 / SUPER_N)                      # 45 degree point (m, m)
    t = np.linspace(0, 1, 60)

    def err(k1, k2):
        # (1,0) -> (m,m): tangent vertical at start, (-1,1)/sqrt2 at end.
        p0, p3 = np.array([1.0, 0.0]), np.array([m, m])
        p1 = p0 + [0, k1]
        p2 = p3 + np.array([1, -1]) / math.sqrt(2) * k2
        b = ((1 - t) ** 3)[:, None] * p0 + (3 * (1 - t) ** 2 * t)[:, None] * p1 \
            + (3 * (1 - t) * t * t)[:, None] * p2 + (t ** 3)[:, None] * p3
        f = np.abs(b[:, 0]) ** SUPER_N + np.abs(b[:, 1]) ** SUPER_N
        return float(np.abs(f - 1).max()), (p0, p1, p2, p3)

    # Keep the handles inside the unit box so the outline never leaves the viewBox.
    k2_max = (1 - m) * math.sqrt(2)
    best = min((err(k1, k2) for k1 in np.linspace(0.2, 0.7, 51) for k2 in np.linspace(0.02, k2_max, 39)),
               key=lambda r: r[0])
    return best[1]


# ── raster ──────────────────────────────────────────────────────────────────
def spec_for(px: int) -> dict:
    """Per-size master. Small sizes are tuned on the pixel grid, not scaled."""
    if px <= 16:
        return {"side": 14, "mark": 10 / 14, "snap": True, "flat": True}
    if px <= 32:
        return {"side": 28, "mark": 20 / 28, "snap": True, "flat": True}
    return {"side": 0.808 * px, "mark": MARK, "snap": False, "flat": False}


def lerp(a, b, t):
    return a * (1.0 - t[..., None]) + b * t[..., None]


def smoothstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def render(px: int, palette: dict, qa: bool = False) -> Image.Image:
    sp = spec_for(px)
    ss = max(2, min(64, 2048 // px))
    size = px * ss
    side = sp["side"]
    half = side / 2.0
    # Sample centres in final-pixel units, origin at the artboard centre.
    u = (np.arange(size, dtype=np.float32) + 0.5) / ss - px / 2.0
    xx, yy = np.meshgrid(u, u)
    aa = 0.5 / ss                                    # half a supersample

    field = (np.abs(xx) / half) ** SUPER_N + (np.abs(yy) / half) ** SUPER_N
    tile = np.clip(((1.0 - field) * half / SUPER_N) / (2 * aa) + 0.5, 0, 1)

    mark, nudge = sp["mark"], NUDGE
    if qa and px >= 64:
        # Make room for the badge band: smaller mark, lifted 4 % of the tile.
        mark, nudge = 0.58, (NUDGE[0], NUDGE[1] - 0.04)
    cx, cy, scale = place(side, mark, nudge, 1.0 if sp["snap"] else None)
    ix, iy = cx + OFFSET[0] * scale, cy + OFFSET[1] * scale
    d_out = scale - np.hypot(xx - cx, yy - cy)
    d_in = np.hypot(xx - ix, yy - iy) - INNER_R * scale
    moon = np.clip(np.minimum(d_out, d_in) / (2 * aa) + 0.5, 0, 1)

    ramp = np.clip((yy + half) / side, 0, 1)
    body = lerp(palette["top"], palette["bottom"], ramp)
    cream = lerp(CREAM_TOP, CREAM_BOTTOM, ramp)

    if not sp["flat"]:
        # Faint warm pool behind the mark, hairline rim light, shaded concave face.
        glow = np.clip(1 - np.hypot(xx - cx * 0.4, yy - cy * 0.4) / (0.46 * side), 0, 1) ** 2
        body = body + glow[..., None] * (AMBER - body) * 0.10
        rim = smoothstep(0.986, 1.0, field) * (1 - smoothstep(1.0, 1.012, field))
        body = body + (rim * (0.18 * (1 - ramp) + 0.03))[..., None] * (C("#fffaf0") - body)
        face = 1 - smoothstep(0.0, 0.16 * scale, np.maximum(d_in, 0))
        cream = lerp(cream, CREAM_SHADE, face * 0.42)

    if qa and px >= 64:
        band = np.clip((yy - BAND * side) / (2 * aa) + 0.5, 0, 1)
        body = lerp(body, AMBER, band)

    rgb = lerp(body, cream, moon)
    alpha = tile
    img = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8), "RGB").convert("RGBA")
    img.putalpha(Image.fromarray((alpha * 255).astype(np.uint8), "L"))

    if qa and px >= 128:
        draw_badge_text(img, size, side * ss, ss)

    if not sp["flat"]:
        shadow = Image.fromarray((tile * 255).astype(np.uint8), "L").filter(ImageFilter.GaussianBlur(size * 0.022))
        moved = Image.new("L", (size, size), 0)
        moved.paste(shadow, (0, int(size * 0.010)))
        layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        layer.putalpha(moved.point(lambda v: v * 74 // 255))
        img = Image.alpha_composite(layer, img)

    out = img.resize((px, px), Image.BOX)
    if sp["flat"]:
        out = harden(out, px, palette)
    return out


def harden(img: Image.Image, px: int, palette: dict) -> Image.Image:
    """Push half-covered crescent pixels toward ink or cream.

    Box-filtered horns fade over 2-3 px into a smudge; a coverage curve ends
    them on a crisp pixel instead. The tile edge is left alone.
    """
    a = np.asarray(img, dtype=np.float32)
    rgb, alpha = a[..., :3], a[..., 3]
    ramp = np.clip((np.arange(px, dtype=np.float32)[:, None] + 0.5 - px / 2 + spec_for(px)["side"] / 2)
                   / spec_for(px)["side"], 0, 1) * np.ones((1, px), np.float32)
    ink = lerp(palette["top"], palette["bottom"], ramp)
    cream = lerp(CREAM_TOP, CREAM_BOTTOM, ramp)
    span = np.maximum(np.abs(cream - ink).sum(-1), 1)
    t = np.clip((np.abs(rgb - ink).sum(-1)) / span, 0, 1)
    # 16 px needs the hard curve to keep horns; 32 px only trims the fade.
    t = smoothstep(0.18, 0.82, t) if px <= 16 else smoothstep(0.06, 0.94, t)
    rgb = lerp(ink, cream, t)
    return Image.fromarray(np.dstack([rgb, alpha]).clip(0, 255).astype(np.uint8), "RGBA")


def badge_font(px_height: float) -> ImageFont.FreeTypeFont:
    for path in ("/System/Library/Fonts/SFNSRounded.ttf", "/System/Library/Fonts/SFNS.ttf"):
        try:
            font = ImageFont.truetype(path, int(px_height))
            try:
                font.set_variation_by_name("Bold")
            except Exception:
                pass
            return font
        except OSError:
            continue
    return ImageFont.load_default(int(px_height))


def draw_badge_text(img: Image.Image, size: int, side: float, ss: int) -> None:
    band_top = size / 2 + BAND * side
    band_bottom = size / 2 + 0.5 * side
    font = badge_font((band_bottom - band_top) * 0.78)
    draw = ImageDraw.Draw(img)
    cx, cy = size / 2, (band_top + band_bottom) / 2 - side * 0.006
    draw.text((cx, cy), "QA", font=font, fill=tuple(int(v) for v in BADGE_TEXT) + (255,), anchor="mm")


# ── vector (Logo, favicon) ──────────────────────────────────────────────────
def f(v: float) -> str:
    return f"{v:.2f}".rstrip("0").rstrip(".")


def squircle_path(view: float) -> str:
    p0, p1, p2, p3 = squircle_quadrant_beziers()
    h = view / 2
    segs = []
    for sx, sy in ((1, 1), (-1, 1), (-1, -1), (1, -1)):
        quad = [(p0, p1, p2, p3), (p3[::-1], p2[::-1], p1[::-1], p0[::-1])]
        if sx * sy < 0:  # walk mirrored quadrants in reverse to stay continuous
            quad = [tuple(reversed(c)) for c in reversed(quad)]
        for a, b, c, d in quad:
            pts = [(h + sx * q[0] * h, h + sy * q[1] * h) for q in (b, c, d)]
            segs.append("C" + " ".join(f"{f(x)} {f(y)}" for x, y in pts))
    start = (h + h, h)
    return f"M{f(start[0])} {f(start[1])}" + "".join(segs) + "Z"


def crescent_path(view: float, side: float, mark: float) -> str:
    cx, cy, scale = place(side, mark)
    (ax, ay), (bx, by) = circle_intersections()
    tx = lambda x, y: (view / 2 + cx + x * scale, view / 2 + cy + y * scale)
    (x1, y1), (x2, y2) = tx(ax, ay), tx(bx, by)
    ro, ri = scale, INNER_R * scale
    # Outer arc runs the long way round the left; inner arc returns through the
    # inner circle's far side. Spans decide the large-arc flags.
    ia = math.atan2(ay - OFFSET[1], ax - OFFSET[0])
    ib = math.atan2(by - OFFSET[1], bx - OFFSET[0])
    inner_span = (ia - ib) % (2 * math.pi)
    large_inner = 1 if inner_span > math.pi else 0
    return (f"M{f(x1)} {f(y1)}A{f(ro)} {f(ro)} 0 1 0 {f(x2)} {f(y2)}"
            f"A{f(ri)} {f(ri)} 0 {large_inner} 1 {f(x1)} {f(y1)}Z")


def svg_parts(view: float, side: float, mark: float) -> dict:
    return {"tile": squircle_path(view), "moon": crescent_path(view, side, mark)}


def write_favicon() -> None:
    parts = svg_parts(32, 32, 10 / 14)
    hexs = lambda c: "#" + "".join(f"{int(v):02x}" for v in c)
    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <defs>
    <linearGradient id="t" x1="0" y1="0" x2="0" y2="32" gradientUnits="userSpaceOnUse">
      <stop stop-color="{hexs(RELEASE["top"])}"/><stop offset="1" stop-color="{hexs(RELEASE["bottom"])}"/>
    </linearGradient>
    <linearGradient id="m" x1="0" y1="5" x2="0" y2="27" gradientUnits="userSpaceOnUse">
      <stop stop-color="{hexs(CREAM_TOP)}"/><stop offset="1" stop-color="{hexs(CREAM_BOTTOM)}"/>
    </linearGradient>
  </defs>
  <path fill="url(#t)" d="{parts["tile"]}"/>
  <path fill="url(#m)" d="{parts["moon"]}"/>
</svg>
'''
    PUBLIC.mkdir(exist_ok=True)
    (PUBLIC / "favicon.svg").write_text(svg)
    full_bleed(render(32, RELEASE)).save(PUBLIC / "favicon-32.png")


def full_bleed(img: Image.Image) -> Image.Image:
    """Browser tabs have no Dock grid: crop the 28 px squircle to the canvas."""
    return img.crop((2, 2, 30, 30)).resize((32, 32), Image.LANCZOS)


# ── outputs ─────────────────────────────────────────────────────────────────
ICONSET = [(16, 1), (16, 2), (32, 1), (32, 2), (128, 1), (128, 2), (256, 1), (256, 2), (512, 1), (512, 2)]
# Windows icon sizes. No 24 px: spec_for draws the 28 px squircle up to 32 px.
ICO_SIZES = [16, 32, 48, 64, 128, 256]


def write_set(dest: Path, palette: dict, qa: bool, ico: bool = False) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    cache: dict[int, Image.Image] = {}

    def get(px: int) -> Image.Image:
        if px not in cache:
            cache[px] = render(px, palette, qa) if px <= 64 else master.resize((px, px), Image.LANCZOS)
        return cache[px]

    master = render(1024, palette, qa)
    cache[1024] = master
    master.save(dest / "app-icon.png")
    get(512).save(dest / "icon.png")
    get(32).save(dest / "32x32.png")
    get(128).save(dest / "128x128.png")
    get(256).save(dest / "128x128@2x.png")
    if shutil.which("iconutil"):
        with tempfile.TemporaryDirectory() as tmp:
            iconset = Path(tmp) / "icon.iconset"
            iconset.mkdir()
            for pt, scale in ICONSET:
                name = f"icon_{pt}x{pt}{'@2x' if scale == 2 else ''}.png"
                get(pt * scale).save(iconset / name)
            subprocess.run(["iconutil", "-c", "icns", str(iconset), "-o", str(dest / "icon.icns")], check=True)
    else:
        print("iconutil not found: icon.icns not rebuilt (macOS only)")
    if ico:
        # Each size is its own master (the hand-tuned 16/32 px included);
        # Pillow only uses append_images whose size matches an entry of sizes.
        images = [get(px) for px in ICO_SIZES]
        images[-1].save(
            dest / "icon.ico",
            format="ICO",
            sizes=[(px, px) for px in ICO_SIZES],
            append_images=images[:-1],
        )
    print("wrote", dest.relative_to(ROOT))


def main() -> None:
    if "--print-svg" in sys.argv:
        for k, v in svg_parts(24, 24, MARK).items():
            print(f"{k}: {v}")
        return
    # Only the release set gets an .ico: the QA build is macOS-only.
    write_set(ICONS, RELEASE, qa=False, ico=True)
    write_set(ICONS / "qa", QA, qa=True)
    write_favicon()
    print("wrote public/favicon.svg, public/favicon-32.png")


if __name__ == "__main__":
    main()
