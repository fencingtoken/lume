from PIL import Image, ImageDraw, ImageFilter, ImageFont
import numpy as np

W, H = 1600, 900
img = np.zeros((H, W, 4), dtype=np.float32)
top = np.array([38, 33, 40], dtype=np.float32)
bottom = np.array([10, 11, 15], dtype=np.float32)
for y in range(H):
    t = y / (H - 1)
    img[y, :, :3] = top * (1 - t) + bottom * t
img[:, :, 3] = 255
yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
cx, cy = W * 0.62, H * 0.44
dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
halo = np.clip(1 - dist / (W * 0.5), 0, 1) ** 2.0
warm = np.array([238, 170, 110], dtype=np.float32)
img[:, :, :3] = img[:, :, :3] * (1 - halo[..., None] * 0.3) + warm * (halo[..., None] * 0.3)
base = Image.fromarray(np.clip(img, 0, 255).astype(np.uint8), "RGBA")

mask = Image.new("L", (W, H), 0)
d = ImageDraw.Draw(mask)
r = 200
mx, my = int(W * 0.62), int(H * 0.45)
d.ellipse((mx - r, my - r, mx + r, my + r), fill=255)
d.ellipse((mx - r + 78, my - r - 62, mx + r + 78, my + r - 62), fill=0)
grad = np.zeros((H, W, 4), dtype=np.float32)
gt = np.array([255, 246, 230], dtype=np.float32)
gb = np.array([232, 187, 133], dtype=np.float32)
yy2 = np.linspace(0, 1, H)[:, None]
grad[:, :, :3] = gt * (1 - yy2[..., None]) + gb * yy2[..., None]
grad[:, :, 3] = 255
base.paste(Image.fromarray(np.clip(grad, 0, 255).astype(np.uint8), "RGBA"), (0, 0), mask)

bloom = Image.new("RGBA", (W, H), (0, 0, 0, 0))
bloom.paste(Image.new("RGBA", (W, H), (255, 222, 178, 90)), (0, 0), mask)
base = Image.alpha_composite(base, bloom.filter(ImageFilter.GaussianBlur(70)))

# thin concentric arcs on the left
overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
od = ImageDraw.Draw(overlay)
for i, radius in enumerate([300, 380, 470, 570]):
    alpha = 34 - i * 6
    od.arc((260 - radius, 470 - radius, 260 + radius, 470 + radius), start=-70, end=80, fill=(242, 214, 176, alpha), width=2)
base = Image.alpha_composite(base, overlay)

# wordmark + tagline
overlay2 = Image.new("RGBA", (W, H), (0, 0, 0, 0))
od2 = ImageDraw.Draw(overlay2)
font_path = "/System/Library/Fonts/Supplemental/Georgia.ttf"
font = None
try:
    font = ImageFont.truetype(font_path, 150)
except Exception:
    try:
        font = ImageFont.truetype("/System/Library/Fonts/NewYork.ttf", 150)
    except Exception:
        font = ImageFont.load_default()
try:
    small = ImageFont.truetype(font_path, 28)
except Exception:
    small = ImageFont.load_default()
od2.text((140, 340), "Lume", font=font, fill=(246, 240, 229, 238))
od2.text((146, 520), "A quiet reading room for code and docs.", font=small, fill=(230, 216, 196, 180))
base = Image.alpha_composite(base, overlay2)
base.convert("RGB").save("public/demo/lume-cover.png")
print("cover written", base.size)
