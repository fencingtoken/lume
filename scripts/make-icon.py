from PIL import Image, ImageDraw, ImageFilter
import numpy as np

S = 2048
OUT = 1024

img = np.zeros((S, S, 4), dtype=np.float32)
top = np.array([30, 34, 46], dtype=np.float32)
bottom = np.array([9, 10, 14], dtype=np.float32)
for y in range(S):
    t = y / (S - 1)
    img[y, :, :3] = top * (1 - t) + bottom * t
img[:, :, 3] = 255

yy, xx = np.mgrid[0:S, 0:S].astype(np.float32)
cx, cy = S * 0.48, S * 0.50
dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
halo = np.clip(1 - dist / (S * 0.46), 0, 1) ** 2.2
warm = np.array([244, 178, 118], dtype=np.float32)
img[:, :, :3] = img[:, :, :3] * (1 - halo[..., None] * 0.24) + warm * (halo[..., None] * 0.24)
base = Image.fromarray(np.clip(img, 0, 255).astype(np.uint8), "RGBA")

mask = Image.new("L", (S, S), 0)
d = ImageDraw.Draw(mask)
r = int(S * 0.175)
mx, my = int(S * 0.47), int(S * 0.50)
d.ellipse((mx - r, my - r, mx + r, my + r), fill=255)
cut_r = int(S * 0.172)
d.ellipse((mx - cut_r + int(S * 0.062), my - cut_r - int(S * 0.050), mx + cut_r + int(S * 0.062), my + cut_r - int(S * 0.050)), fill=0)

grad = np.zeros((S, S, 4), dtype=np.float32)
gt = np.array([255, 247, 233], dtype=np.float32)
gb = np.array([238, 197, 146], dtype=np.float32)
yy2 = np.linspace(0, 1, S)[:, None]
grad[:, :, :3] = gt * (1 - yy2[..., None]) + gb * yy2[..., None]
grad[:, :, 3] = 255
grad_img = Image.fromarray(np.clip(grad, 0, 255).astype(np.uint8), "RGBA")
base.paste(grad_img, (0, 0), mask)

bloom = Image.new("RGBA", (S, S), (0, 0, 0, 0))
bloom.paste(Image.new("RGBA", (S, S), (255, 224, 180, 120)), (0, 0), mask)
bloom = bloom.filter(ImageFilter.GaussianBlur(S * 0.05))
base = Image.alpha_composite(base, bloom)

spark = Image.new("RGBA", (S, S), (0, 0, 0, 0))
sd = ImageDraw.Draw(spark)
sx, sy = int(S * 0.665), int(S * 0.305)
sr = int(S * 0.014)
sd.ellipse((sx - sr, sy - sr, sx + sr, sy + sr), fill=(255, 236, 205, 235))
spark = spark.filter(ImageFilter.GaussianBlur(S * 0.003))
base = Image.alpha_composite(base, spark)

rounded = Image.new("L", (S, S), 0)
rd = ImageDraw.Draw(rounded)
pad = int(S * 0.035)
radius = int(S * 0.225)
rd.rounded_rectangle((pad, pad, S - pad, S - pad), radius=radius, fill=255)
base.putalpha(rounded)

hair = Image.new("RGBA", (S, S), (0, 0, 0, 0))
hd = ImageDraw.Draw(hair)
hd.rounded_rectangle((pad + 3, pad + 3, S - pad - 3, S - pad - 3), radius=radius - 2, outline=(255, 255, 255, 22), width=4)
base = Image.alpha_composite(base, hair)

base = base.resize((OUT, OUT), Image.LANCZOS)
base.save("src-tauri/icons/app-icon.png")
print("icon written", base.size)
