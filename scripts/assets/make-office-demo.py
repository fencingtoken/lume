from PIL import Image, ImageDraw, ImageFont
from docx import Document
from docx.shared import Pt, Inches, RGBColor
from docx.enum.text import WD_ALIGN_PARAGRAPH
from pptx import Presentation
from pptx.util import Inches as PInches, Pt as PPt
from pptx.dml.color import RGBColor as PRGB
from pptx.enum.text import PP_ALIGN
import zipfile, os, io

OUT = "public/demo"
os.makedirs(OUT, exist_ok=True)

def font(path, size):
    try:
        return ImageFont.truetype(path, size)
    except Exception:
        return ImageFont.load_default()

GEORGIA = "/System/Library/Fonts/Supplemental/Georgia.ttf"
HELV = "/System/Library/Fonts/Helvetica.ttc"

# ---------- PDF (Pillow) ----------
W, H = 1240, 1754
CREAM = (250, 247, 240)
INK = (32, 30, 28)
MUTED = (120, 112, 101)
ACCENT = (176, 99, 44)
pages = []

def new_page():
    img = Image.new("RGB", (W, H), CREAM)
    return img, ImageDraw.Draw(img)

img, d = new_page()
d.rectangle((0, 0, W, 18), fill=ACCENT)
d.text((96, 170), "LUME", font=font(HELV, 24), fill=MUTED)
d.text((92, 250), "A quiet reading", font=font(GEORGIA, 86), fill=INK)
d.text((92, 350), "room for code", font=font(GEORGIA, 86), fill=INK)
d.text((92, 450), "and documents.", font=font(GEORGIA, 86), fill=ACCENT)
d.line((96, 620, 1144, 620), fill=(226, 216, 201), width=2)
d.text((96, 680), "PDF preview · rendered locally by pdf.js", font=font(HELV, 26), fill=MUTED)
d.text((96, 740), "No upload. No network. Workspace-scoped.", font=font(HELV, 26), fill=MUTED)
# page footer
d.text((96, 1640), "Lume 0.1 · product brief", font=font(HELV, 20), fill=MUTED)
d.text((1000, 1640), "1 / 3", font=font(HELV, 20), fill=MUTED)
pages.append(img)

img, d = new_page()
d.text((96, 110), "01 · Why read-only", font=font(HELV, 22), fill=ACCENT)
d.text((92, 170), "The bottleneck moved", font=font(GEORGIA, 58), fill=INK)
d.text((92, 240), "from writing to reading.", font=font(GEORGIA, 58), fill=INK)
body = [
    ("AI agents now produce more code and documents than a team can review in an editor.", 300),
    ("What is missing is not another IDE. It is a calm surface that shows exactly what changed,", 370),
    ("renders the docs properly, and gets out of the way.", 440),
]
for text, y in body:
    d.text((96, y), text, font=font(HELV, 27), fill=MUTED)
d.line((96, 560, 1144, 560), fill=(226, 216, 201), width=2)
items = [
    ("Read, never edit", "No write command exists in the IPC surface."),
    ("Local first", "Your files never leave the machine."),
    ("Instant", "Open a folder; the README is already there."),
]
y = 630
for title, desc in items:
    d.ellipse((100, y + 6, 116, y + 22), fill=ACCENT)
    d.text((140, y), title, font=font(GEORGIA, 34), fill=INK)
    d.text((140, y + 48), desc, font=font(HELV, 24), fill=MUTED)
    y += 150
d.text((96, 1640), "Lume 0.1 · product brief", font=font(HELV, 20), fill=MUTED)
d.text((1000, 1640), "2 / 3", font=font(HELV, 20), fill=MUTED)
pages.append(img)

img, d = new_page()
d.text((96, 110), "02 · The review surface", font=font(HELV, 22), fill=ACCENT)
d.text((92, 170), "One place to read", font=font(GEORGIA, 58), fill=INK)
d.text((92, 240), "what the agent produced.", font=font(GEORGIA, 58), fill=INK)
rows = [
    ("Workspaces", "Folders stay isolated, with their own tabs and history."),
    ("Markdown", "Mermaid, KaTeX, tables and local images render in place."),
    ("Diffs", "Split or unified, with syntax highlighting and commit context."),
    ("Artifacts", "Images, notebooks, HTML, Office documents and archives."),
]
y = 360
for i, (title, desc) in enumerate(rows):
    d.rectangle((96, y, 1144, y + 230), fill=(255, 253, 248), outline=(230, 221, 208), width=2)
    d.text((130, y + 38), f"0{i + 1}", font=font(HELV, 22), fill=ACCENT)
    d.text((210, y + 30), title, font=font(GEORGIA, 38), fill=INK)
    d.text((210, y + 96), desc, font=font(HELV, 24), fill=MUTED)
    y += 270
d.text((96, 1640), "Lume 0.1 · product brief", font=font(HELV, 20), fill=MUTED)
d.text((1000, 1640), "3 / 3", font=font(HELV, 20), fill=MUTED)
pages.append(img)

pages[0].save(os.path.join(OUT, "lume-overview.pdf"), save_all=True, append_images=pages[1:], resolution=150)
print("pdf ok")

# ---------- DOCX ----------
doc = Document()
styles = doc.styles
normal = styles["Normal"]
normal.font.name = "Georgia"
normal.font.size = Pt(11)
normal.paragraph_format.space_after = Pt(8)

for section in doc.sections:
    section.top_margin = Inches(1)
    section.bottom_margin = Inches(1)
    section.left_margin = Inches(1)
    section.right_margin = Inches(1)

title = doc.add_heading("Lume — Product Brief", level=0)
title.runs[0].font.color.rgb = RGBColor(0xB0, 0x63, 0x2C)

sub = doc.add_paragraph("A quiet, read-only reading room for code, docs and AI artifacts.")
sub.runs[0].italic = True
sub.runs[0].font.color.rgb = RGBColor(0x6D, 0x65, 0x5A)

doc.add_heading("Why read-only", level=1)
doc.add_paragraph(
    "AI agents now produce more code and documents than a team can review in an editor. "
    "What is missing is not another IDE: it is a calm surface that shows exactly what changed, "
    "renders the docs properly, and gets out of the way."
)
for text in [
    "Read, never edit — no write command exists in the IPC surface.",
    "Local first — files never leave the machine.",
    "Instant — open a folder and the README is already there.",
]:
    p = doc.add_paragraph(text, style="List Bullet")
    p.runs[0].font.size = Pt(11)

doc.add_heading("What it can read", level=1)
table = doc.add_table(rows=1, cols=3)
table.style = "Light Grid Accent 1"
header = table.rows[0].cells
for cell, label in zip(header, ["Surface", "Formats", "Mode"]):
    cell.text = label
    for run in cell.paragraphs[0].runs:
        run.bold = True
for surface, formats, mode in [
    ("Documents", "Markdown, Mermaid, KaTeX", "Rendered"),
    ("Code", "60+ languages, diffs", "Read-only"),
    ("Artifacts", "PDF, DOCX, PPTX, ZIP, images, notebooks", "Preview"),
]:
    cells = table.add_row().cells
    cells[0].text = surface
    cells[1].text = formats
    cells[2].text = mode

doc.add_heading("A note on restraint", level=1)
doc.add_paragraph(
    "Every feature must answer one question: does it make reading better? "
    "If not, it does not belong in Lume."
)
doc.save(os.path.join(OUT, "spec.docx"))
print("docx ok")

# ---------- PPTX ----------
prs = Presentation()
prs.slide_width = PInches(13.333)
prs.slide_height = PInches(7.5)

def bg(slide, color):
    fill = slide.background.fill
    fill.solid()
    fill.fore_color.rgb = color

# slide 1
s = prs.slides.add_slide(prs.slide_layouts[6])
bg(s, PRGB(0x0E, 0x10, 0x15))
tb = s.shapes.add_textbox(PInches(0.9), PInches(1.7), PInches(8.6), PInches(1.6))
p = tb.text_frame.paragraphs[0]
p.text = "Lume"
p.font.size = PPt(80)
p.font.name = "Georgia"
p.font.color.rgb = PRGB(0xF6, 0xEF, 0xE3)
tb2 = s.shapes.add_textbox(PInches(0.95), PInches(3.4), PInches(9), PInches(1.2))
p2 = tb2.text_frame.paragraphs[0]
p2.text = "Read what matters."
p2.font.size = PPt(34)
p2.font.name = "Georgia"
p2.font.color.rgb = PRGB(0xE3, 0xA2, 0x67)
# crescent-ish orb
shape = s.shapes.add_shape(9, PInches(10.2), PInches(1.5), PInches(2.1), PInches(2.1))
shape.fill.solid(); shape.fill.fore_color.rgb = PRGB(0xF6, 0xE8, 0xD2)
shape.line.fill.background()
cut = s.shapes.add_shape(9, PInches(10.75), PInches(1.15), PInches(2.1), PInches(2.1))
cut.fill.solid(); cut.fill.fore_color.rgb = PRGB(0x0E, 0x10, 0x15)
cut.line.fill.background()
foot = s.shapes.add_textbox(PInches(0.95), PInches(6.4), PInches(9), PInches(0.6))
fp = foot.text_frame.paragraphs[0]
fp.text = "Lume · read-only review surface"
fp.font.size = PPt(14)
fp.font.name = "Helvetica"
fp.font.color.rgb = PRGB(0x9A, 0x96, 0x8D)

# slide 2
s = prs.slides.add_slide(prs.slide_layouts[6])
bg(s, PRGB(0xF4, 0xEF, 0xE6))
tb = s.shapes.add_textbox(PInches(0.9), PInches(0.7), PInches(11.5), PInches(1.2))
p = tb.text_frame.paragraphs[0]
p.text = "The bottleneck moved"
p.font.size = PPt(52); p.font.name = "Georgia"; p.font.color.rgb = PRGB(0x2B, 0x26, 0x21)
tb2 = s.shapes.add_textbox(PInches(0.95), PInches(1.65), PInches(11.5), PInches(0.9))
p2 = tb2.text_frame.paragraphs[0]
p2.text = "from writing to reading."
p2.font.size = PPt(38); p2.font.name = "Georgia"; p2.font.color.rgb = PRGB(0xB0, 0x63, 0x2C)
body = s.shapes.add_textbox(PInches(0.95), PInches(2.9), PInches(11.3), PInches(3.4))
tf = body.text_frame
tf.word_wrap = True
for i, line in enumerate([
    "Read, never edit — no write command exists.",
    "Local first — nothing leaves this machine.",
    "Instant — open a folder and start reading.",
]):
    para = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
    para.text = line
    para.font.size = PPt(24)
    para.font.name = "Helvetica"
    para.font.color.rgb = PRGB(0x6D, 0x65, 0x5A)
    para.space_after = PPt(18)

# slide 3
s = prs.slides.add_slide(prs.slide_layouts[6])
bg(s, PRGB(0x15, 0x18, 0x1F))
tb = s.shapes.add_textbox(PInches(0.9), PInches(0.7), PInches(11), PInches(1))
p = tb.text_frame.paragraphs[0]
p.text = "One reading surface."
p.font.size = PPt(44); p.font.name = "Georgia"; p.font.color.rgb = PRGB(0xF6, 0xEF, 0xE3)
cards = [
    ("Workspaces", "Folders stay isolated, with their own tabs."),
    ("Documents", "Markdown, PDF, Office and archives."),
    ("Review", "Diffs, history and shipped artifacts."),
]
for i, (title, desc) in enumerate(cards):
    left = PInches(0.9 + i * 4.0)
    shape = s.shapes.add_shape(5, left, PInches(2.2), PInches(3.6), PInches(3.4))
    shape.fill.solid(); shape.fill.fore_color.rgb = PRGB(0x1B, 0x1F, 0x27)
    shape.line.color.rgb = PRGB(0x33, 0x38, 0x44)
    t = s.shapes.add_textbox(left + PInches(0.3), PInches(2.5), PInches(3.0), PInches(0.8))
    tp = t.text_frame.paragraphs[0]
    tp.text = title
    tp.font.size = PPt(22); tp.font.name = "Georgia"; tp.font.color.rgb = PRGB(0xE3, 0xA2, 0x67)
    d2 = s.shapes.add_textbox(left + PInches(0.3), PInches(3.2), PInches(3.0), PInches(1.8))
    dp = d2.text_frame.paragraphs[0]
    dp.text = desc
    dp.font.size = PPt(15); dp.font.name = "Helvetica"; dp.font.color.rgb = PRGB(0xA2, 0x9C, 0x92)
    d2.text_frame.word_wrap = True

prs.save(os.path.join(OUT, "deck.pptx"))
print("pptx ok")

# ---------- ZIP ----------
# Nested folders, explicit/duplicate folder entries and archive junk are part of
# the fixture on purpose: the archive viewer synthesizes folders, merges
# duplicates and hides __MACOSX / AppleDouble / .DS_Store entries.
with zipfile.ZipFile(os.path.join(OUT, "bundle.zip"), "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("README.md", "# Lume review bundle\n\nArtifacts produced by the agent, packaged for review.\n\n- product brief\n- architecture notes\n- sample source\n")
    z.writestr("docs/notes.md", "## Review notes\n\n1. Diff first.\n2. Docs second.\n3. Everything else is noise.\n")
    z.writestr("docs/guide/keyboard.md", "# Keyboard\n\nEvery surface is reachable without a mouse.\n")
    z.writestr("docs/guide/shortcuts/cheatsheet.md", "| Keys | Action |\n| --- | --- |\n| Cmd+P | Quick open |\n| Cmd+Shift+F | Search |\n")
    z.writestr("docs/empty-folder/", "")
    # Duplicate folder entry: JSZip exposes both, the tree must merge them.
    z.writestr("docs/", "")
    z.writestr("src/demo.ts", "export function read(runtime: string) {\n  return runtime === \"lume\" ? \"quiet\" : \"noisy\";\n}\n")
    z.writestr("src/components/Button.tsx", "export function Button({ label }: { label: string }) {\n  return <button type=\"button\">{label}</button>;\n}\n")
    z.writestr("src/components/icons/moon.tsx", "export function MoonIcon() {\n  return <svg viewBox=\"0 0 16 16\" />;\n}\n")
    z.writestr("data/checklist.csv", "item,status\nread diff,done\nread docs,done\nclose tab,done\n")
    with open(os.path.join(OUT, "lume-cover.png"), "rb") as f:
        z.writestr("assets/cover.png", f.read())
    z.writestr("assets/raw/", "")
    # Archive junk the previewer must hide.
    z.writestr("__MACOSX/._README.md", b"\x00\x05\x16\x07")
    z.writestr("__MACOSX/._docs/notes.md", b"\x00\x05\x16\x07")
    z.writestr(".DS_Store", b"\x00\x00\x00\x01Bud1")
print("zip ok", os.path.getsize(os.path.join(OUT, "bundle.zip")), "bytes")
