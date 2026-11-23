#!/usr/bin/env python3
"""Generate Lume's macOS app icon.

The mark is the product's name made literal: a warm crescent (lume = light)
inside a deep-ink squircle.

Design notes
------------
* Canvas follows Apple's macOS icon grid: the squircle occupies ~82 % of the
  artboard, so Lume sits beside native icons in the Dock without looking
  oversized. A soft contact shadow is baked in.
* The squircle is a superellipse (n = 5), not a rounded rectangle; that is the
  curvature Apple's icon grid uses.
* Palette comes from src/styles/tokens.css (Ink): ink #0e1015 / #15181f,
  accent #e3a267, cream #f4e9d8.
* The crescent is deliberately bold — its body is ~22 % of its bounding box,
  i.e. ~2 px at a 16 px Dock size — so the mark reads as a moon at 16 px
  instead of degrading into a hairline arc. It is optically centred on its
  bounding box, not on the outer circle.

Usage:  python3 scripts/make-app-icon.py
"""

from __future__ import annotations

import math

import numpy as np
from PIL import Image, ImageFilter

SS = 2048          # supersampled working canvas
OUT = 1024         # shipped size
CONTENT = 0.808    # squircle share of the artboard (Apple grid)
SUPER_N = 5.0      # superellipse exponent

# Crescent, in units of the outer radius.
MOON_R = 1.0
MOON_INNER_R = 0.82
MOON_OFFSET = (0.26, -0.09)      # inner circle displacement (right, up)
MOON_BOX = 0.55                  # crescent bounding box as a share of content

# Ink palette (src/styles/tokens.css).
INK_TOP = np.array([26, 30, 40], dtype=np.float32)       # lifted #181c26
INK_BOTTOM = np.array([10, 12, 16], dtype=np.float32)    # #0a0c10
CREAM_TOP = np.array([255, 248, 236], dtype=np.float32)  # #fff8ec
CREAM_BOTTOM = np.array([240, 209, 166], dtype=np.float32)  # #f0d1a6
CREAM_SHADE = np.array([213, 170, 119], dtype=np.float32)   # concave face
WARM = np.array([227, 162, 103], dtype=np.float32)       # #e3a267 accent


def smoothstep(edge0: float, edge1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def grid(size: int) -> tuple[np.ndarray, np.ndarray]:
    coords = np.arange(size, dtype=np.float32) + 0.5
    return np.meshgrid(coords, coords)


def superellipse_mask(size: int, content: float, n: float) -> np.ndarray:
    """Anti-aliased superellipse ('squircle') coverage in [0, 1]."""
    half = content * size / 2.0
    xx, yy = grid(size)
    xx = xx - size / 2.0
    yy = yy - size / 2.0
    field = (np.abs(xx) / half) ** n + (np.abs(yy) / half) ** n
    distance = (1.0 - field) * half  # approximate pixel distance to the edge
    return smoothstep(-0.9, 0.9, distance)


def disk_field(size: int, cx: float, cy: float, radius: float) -> np.ndarray:
    """Signed distance to a disk: positive inside."""
    xx, yy = grid(size)
    return radius - np.hypot(xx - cx, yy - cy)


def disk_mask(size: int, cx: float, cy: float, radius: float) -> np.ndarray:
    return smoothstep(-0.9, 0.9, disk_field(size, cx, cy, radius))


def crescent_local_box() -> tuple[float, float, float, float]:
    """Bounding box of the two-circle crescent in local units.

    Sampling the boolean expression is simpler and safer than solving the
    analytic tangency cases, and it runs once at import.
    """
    res = 600
    coords = np.linspace(-1.05, 1.05, res, dtype=np.float32)
    xx, yy = np.meshgrid(coords, coords)
    outer = np.hypot(xx, yy) <= MOON_R
    inner = np.hypot(xx - MOON_OFFSET[0], yy - MOON_OFFSET[1]) <= MOON_INNER_R
    inside = outer & ~inner
    xs = coords[np.where(inside.any(axis=0))[0]]
    ys = coords[np.where(inside.any(axis=1))[0]]
    return float(xs.min()), float(xs.max()), float(ys.min()), float(ys.max())


def main() -> None:
    size = SS
    content = CONTENT * size
    center = size / 2.0
    xx, yy = grid(size)
    ramp = np.linspace(0.0, 1.0, size, dtype=np.float32)[:, None]

    # ── Squircle body ────────────────────────────────────────────────────────
    shape = superellipse_mask(size, CONTENT, SUPER_N)

    body = np.empty((size, size, 3), dtype=np.float32)
    for channel in range(3):
        body[:, :, channel] = INK_TOP[channel] * (1.0 - ramp) + INK_BOTTOM[channel] * ramp

    # Warm light pooling behind the crescent, so the ink never feels flat.
    glow = np.clip(
        1.0 - np.hypot(xx - (center - 0.03 * content), yy - (center + 0.01 * content)) / (0.48 * content),
        0.0,
        1.0,
    ) ** 2.0
    body += glow[:, :, None] * (WARM - body) * 0.16

    # Top sheen.
    sheen = np.clip((0.42 - ramp) / 0.42, 0.0, 1.0) ** 1.6
    body += sheen[:, :, None] * np.array([255, 246, 232], dtype=np.float32) * 0.030

    # Inner rim light just inside the squircle edge (hairline, brighter at top).
    half = content / 2.0
    radial_x = np.abs(xx - center) / half
    radial_y = np.abs(yy - center) / half
    field = radial_x ** SUPER_N + radial_y ** SUPER_N
    rim = smoothstep(0.988, 1.0, field) * (1.0 - smoothstep(1.0, 1.012, field))
    rim_weight = 0.20 * (1.0 - ramp) + 0.03
    body += (rim * rim_weight)[:, :, None] * (np.array([255, 250, 240], dtype=np.float32) - body)

    # ── Crescent placement ───────────────────────────────────────────────────
    x_min, x_max, y_min, y_max = crescent_local_box()
    box_w = x_max - x_min
    box_h = y_max - y_min
    scale = (MOON_BOX * content) / max(box_w, box_h)
    box_center = ((x_min + x_max) / 2.0, (y_min + y_max) / 2.0)
    # Optical nudge: a hair right of dead centre, as Apple's marks do.
    anchor = (center + 0.022 * content, center + 0.004 * content)
    outer_c = (anchor[0] - box_center[0] * scale, anchor[1] - box_center[1] * scale)
    inner_c = (outer_c[0] + MOON_OFFSET[0] * scale, outer_c[1] + MOON_OFFSET[1] * scale)
    r_out = MOON_R * scale
    r_in = MOON_INNER_R * scale

    outer = disk_mask(size, outer_c[0], outer_c[1], r_out)
    inner = disk_mask(size, inner_c[0], inner_c[1], r_in)
    crescent = np.clip(outer - inner, 0.0, 1.0)

    # ── Crescent shading ─────────────────────────────────────────────────────
    crescent_rgb = np.empty((size, size, 3), dtype=np.float32)
    for channel in range(3):
        crescent_rgb[:, :, channel] = CREAM_TOP[channel] * (1.0 - ramp) + CREAM_BOTTOM[channel] * ramp

    # Concave face falls off toward the inner edge: reads as a lit solid.
    inner_distance = np.hypot(xx - inner_c[0], yy - inner_c[1]) - r_in
    inner_face = 1.0 - smoothstep(0.0, 0.085 * content, np.maximum(inner_distance, 0.0))
    crescent_rgb = crescent_rgb * (1.0 - inner_face[:, :, None] * 0.48) + CREAM_SHADE * (inner_face[:, :, None] * 0.48)

    # Outer edge catches a soft highlight so the thin tips keep some light.
    outer_distance = r_out - np.hypot(xx - outer_c[0], yy - outer_c[1])
    edge_light = 1.0 - smoothstep(0.0, 0.030 * content, np.maximum(outer_distance, 0.0))
    crescent_rgb = crescent_rgb * (1.0 - edge_light[:, :, None] * 0.28) + np.array([255, 252, 246], dtype=np.float32) * (edge_light[:, :, None] * 0.28)

    # ── Composite ────────────────────────────────────────────────────────────
    rgb = body.copy()
    alpha = shape.copy()
    crescent_alpha = crescent * shape
    rgb = rgb * (1.0 - crescent_alpha[:, :, None]) + crescent_rgb * crescent_alpha[:, :, None]
    alpha = np.maximum(alpha, crescent_alpha)

    base = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8), "RGB").convert("RGBA")
    base.putalpha(Image.fromarray(np.clip(alpha * 255.0, 0, 255).astype(np.uint8), "L"))

    # Soft contact shadow under the squircle (Apple icons carry one).
    shadow_img = Image.fromarray(np.clip(shape * 255.0, 0, 255).astype(np.uint8), "L")
    shadow_img = shadow_img.filter(ImageFilter.GaussianBlur(size * 0.022))
    shifted = Image.new("L", (size, size), 0)
    shifted.paste(shadow_img, (0, int(size * 0.010)))
    shadow_alpha = np.asarray(shifted, dtype=np.float32) * (74.0 / 255.0)

    shadow_layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    shadow_layer.putalpha(Image.fromarray(np.clip(shadow_alpha, 0, 255).astype(np.uint8), "L"))
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas = Image.alpha_composite(canvas, shadow_layer)
    canvas = Image.alpha_composite(canvas, base)

    canvas = canvas.resize((OUT, OUT), Image.LANCZOS)
    canvas.save("src-tauri/icons/app-icon.png")
    print("wrote src-tauri/icons/app-icon.png", canvas.size)


if __name__ == "__main__":
    main()