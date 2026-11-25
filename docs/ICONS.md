# Lume — icon system (v3.1 + v4/v5 Office/PDF)

Lume's file icons are one hand-drawn family on a shared 16px grid and a restrained
four-theme palette. v3.1 is the final correction after three rejections: **typographic
families are the letters themselves — no page, no tile, no box of any kind** — while
object families keep a silhouette that is the object (worksheet, slide, archive box,
disk, film/play, note, photo frame, bound notebook, folder).

- Geometry: `src/assets/icons/fileGlyphs.ts` (pure data, 16×16 grid)
- Renderer: `src/assets/icons/GlyphSvg.tsx` → `src/ui/FileTypeIcon.tsx`
- Mapping: `src/lib/fileIcons.ts` (`fileIconFor(name, isDir, expanded)`)
- Colour: `src/styles/file-icons.css` (light base + `[data-mode="dark"]` overrides)
- Brand (app icon, QA icon, favicon, `<Logo>`): `scripts/assets/make-app-icon.py`, see §10

Nothing else draws file icons. If a new surface needs one, render `<FileTypeIcon>`;
do not inline a lucide file icon, or the same file will show two different shapes.

---

## 1. The v3.1 rule

| Family | Treatment |
| --- | --- |
| Typographic | **Letters alone**, drawn in the tone with no container: TS, JS, RS, PY, GO, CO, MD, Aa, HTML/CSS/shell/patch/JSON/YAML/TOML/config/lock/git/package symbols. |
| Object | **A silhouette that is the object**: Word page, Excel worksheet tablet, PowerPoint 16:9 slide, PDF page, ZIP archive box with lid + zipper, DMG disk/drive, installer package box + arrow, video play/film shape, beamed audio note, photo frame, bound notebook, database cylinder, tabbed folder. |

This is why Word is a large blue **W** rather than a blue page with a W: the container
was the problem. Object families are not letters in boxes either — the proportion and
outline carry the meaning (wide slide, square worksheet, lidded box, drive, frame).

The comparison that settled it:

![v3 vs v3.1](../.screenshots/icon-v31-vs-v3-ink.png)

The typographic side lost every page/tile; the object side kept real silhouettes.

## 2. Grid, type and weight

- One 16×16 grid. Typographic marks are Inter at weight **900**, tight tracking,
  optically centred; the mark fills the icon plane (W ≈ 13.6 units, PDF ≈ 8.8,
  two-letter monograms ≈ 10.6).
- Object fields fill 12–15 units with 1.7–2.3 radii and 1.5–2.2 unit internal knocks.
- Marks on object silhouettes are knocked out through an SVG mask, so they show the
  surface behind the icon (cream on Paper/Linen, near-black on Ink/Slate). Typographic
  marks are painted directly in `--file-tone`.
- Folder fields use `fill-opacity: .88`; nothing else is translucent.
- No gradients, emoji, shadows or multi-colour glyphs. One tone per file.

## 3. Office, done as product language

| Type | Shape | Colour |
| --- | --- | --- |
| Word `doc/docx/rtf/pages/odt` | blue portrait page, folded top-right corner with white fold shade + crease, large white W, thin bottom edge | Word blue `#185ABD` / `#3E7FD1` |
| Excel `xls/xlsx/numbers/csv` | green **worksheet tablet** with one white header band and a **dominant white X** (~8–10px at 18px), no grid clutter | Excel green `#107C41` / `#1E9556` |
| PowerPoint `ppt/pptx/key` | wide **16:9 slide**, **large white P** (~8–10px at 18px) + small chart accent, no page behind | PPT orange `#C43E1C` / `#D75A35` |
| PDF | red page, folded corner with white fold shade + crease, white P + DF mark + Acrobat wave, thin bottom edge | PDF red `#B30B00` / `#C92B20` |

v4 changed Office/PDF back to **document objects**, not bare letters: Word and PDF are
blue/red pages with folded corners and white product marks; Excel is a green worksheet
tablet; PowerPoint is a wide slide. This mirrors the real product icons and keeps the
four types recognisable side by side at 18px. The rest of the set remains v3.1.

## 4. Colour tokens

Defined in `src/styles/file-icons.css`. Light is the base; `[data-mode="dark"]` lifts
the inks for Ink and Slate. Paper and Linen use the light set. Typographic marks use
the tone directly; object marks are knocked out.

| Tone | Light | Dark | Used for |
| --- | --- | --- | --- |
| `ts` | `#2f7290` | `#8fc0d8` | TypeScript |
| `js` | `#8a6a12` | `#e5c36b` | JavaScript |
| `rust` | `#a8552b` | `#e59c78` | Rust |
| `py` | `#4f5f9e` | `#a8b0e8` | Python |
| `go` | `#2c7d72` | `#7fd0c2` | Go |
| `code` | `#5b6b7a` | `#9fb0c0` | other code |
| `md` | `#b0632c` | `#e3a267` | Markdown, docs folders |
| `text` | `#7f7669` | `#b6aea2` | plain text, LICENSE, ebooks |
| `pdf` | `#b30b00` | `#c92b20` | PDF, PostScript |
| `notebook` | `#4f5f9e` | `#a8b0e8` | Jupyter |
| `json` | `#64791f` | `#c2cd78` | JSON / source maps |
| `yaml` | `#6c5a96` | `#bcb0e8` | YAML |
| `toml` | `#96506f` | `#dda5c0` | TOML |
| `config` | `#776c5f` | `#b3a898` | config, Dockerfile, Makefile |
| `lock` | `#86765a` | `#c3b394` | lock files |
| `style` | `#a2407a` | `#dd9ac9` | CSS / SCSS / Less |
| `html` | `#b04f3d` | `#e8907f` | HTML |
| `image` | `#6f5aa8` | `#b8b0ee` | images, design/CAD assets, fonts |
| `svg` | `#8a4f96` | `#d4a8dd` | SVG |
| `video` | `#45658a` | `#94b3dc` | movie files |
| `audio` | `#8e5160` | `#e892ac` | audio files |
| `doc` | `#185abd` | `#3e7fd1` | Word files |
| `slides` | `#c43e1c` | `#d75a35` | PowerPoint / Keynote |
| `sheet` | `#107c41` | `#1e9556` | Excel, Numbers, CSV, databases |
| `patch` | `#3f7a4d` | `#7fbf8f` | `.patch` / `.diff` |
| `shell` | `#2c7d72` | `#7fd0c2` | shell scripts |
| `git` | `#8f6b2a` | `#d8b27c` | git files and `.git` |
| `archive` | `#86765a` | `#c3b394` | ZIP/TAR archives, disk images |
| `package` | `#776c5f` | `#b3a898` | installers, binaries, package folders |
| `folder` | `#7f7669` | `#b6aea2` | plain folders |
| `muted` | `#93897c` | `#9a938a` | unknown files |

## 5. Extension matrix (current)

| Glyph | Extensions / names | Shape / mark |
| --- | --- | --- |
| `ts` | `ts tsx mts cts` | TS letters alone |
| `js` | `js jsx mjs cjs` | JS letters alone |
| `rust` | `rs` | RS letters alone |
| `py` | `py pyi pyw` | PY letters alone |
| `go` | `go` | GO letters alone |
| `code` | `vue svelte astro rb java kt kts swift c h cc cpp cxx hpp cs php lua dart ex exs erl clj cljs hs scala r jl nim zig sol proto graphql gql prisma tf hcl sql pl pm f90 m vb fs fsx elm v asm groovy tex sty cls mm glsl hlsl wgsl vert frag cmake bzl nix dhall jsonnet libsonnet rego qml xaml` | CO letters alone |
| `md` | `md markdown mdx mdown mkd mdoc rst adoc qmd rmd`; bare `README` (text glyph, md tone) | MD letters alone |
| `text` | `txt text log srt vtt nfo epub mobi azw3 ics vcf eml bib strings`, `LICENSE*` | three bold bars alone |
| `doc` | `doc docx docm dot dotx rtf pages odt ott` | blue page + folded corner + white W |
| `pdf` | `pdf ps eps` | red page + folded corner + white PDF mark/wave |
| `sheet` | `xls xlsx xlsm xlsb xlt xltx numbers ods ots csv tsv parquet avro orc` | green worksheet tablet + header band + dominant white X |
| `slides` | `ppt pptx pptm pps ppsx pot potx key odp otp` | 16:9 orange slide + large white P + chart accent |
| `archive` | `zip zipx tar gz tgz bz2 xz 7z rar zst jar war nupkg cab arj lz4 lz lzma asar crx cbz cbr xpi txz tbz2 tzst` | lidded archive box + zipper |
| `disk` | `dmg iso img vhd vhdx vmdk qcow2` | drive with slot + down arrow |
| `pkg` | `pkg mpkg exe msi msix msixbundle app appx apk aab ipa deb rpm xip` | package box + down arrow |
| `db` | `db sqlite sqlite2 sqlite3 mdb accdb duckdb sqlite-wal sqlite-shm` | database cylinder |
| `font` | `woff woff2 ttf otf ttc otc eot` | Aa letters alone |
| `video` | `mp4 m4v mov webm mkv avi ogv wmv flv mpeg mpg 3gp m2ts mts` | play/film triangle |
| `audio` | `mp3 m4a aac wav flac ogg oga opus aiff aif wma mid midi amr mka` | beamed note |
| `image` | `png jpg jpeg gif webp avif bmp ico tif tiff heic raw psd ai sketch fig xd afdesign indd jxl heif icns cur stl glb gltf fbx blend dwg obj` | photo frame + mountain |
| `svg` | `svg svgz` | photo frame + vector line |
| `notebook` | `ipynb` | bound notebook |
| `json` | `json jsonc json5 jsonl ndjson webmanifest map tsbuildinfo har geojson topojson avsc` | braces alone |
| `yaml` | `yaml yml` | two sliders alone |
| `toml` | `toml` | three sliders alone |
| `config` | `ini env conf cfg properties plist xml editorconfig gitconfig npmrc nvmrc yarnrc prettierrc eslintrc babelrc stylelintrc pem crt cer csr der p12 pfx mobileprovision entitlements xcscheme storyboard xib resx kml gpx desktop cabal mk ninja bazel code-workspace sublime-project pbxproj xcconfig gradle csproj sln iml vbproj props targets nuspec`, `Dockerfile*`, `Makefile*`, `.env*`, `.editorconfig` etc. | gear alone |
| `lock` | any `.lock` / `.lockb`; package-lock, pnpm-lock, yarn.lock, Cargo.lock, go.sum etc. | padlock alone |
| `style` | `css scss sass less styl pcss` | # alone |
| `html` | `html htm xhtml` | <> alone |
| `patch` | `patch diff rej` | ± alone |
| `shell` | `sh bash zsh fish ps1 bat cmd` | >_ alone |
| `git` | `.gitignore .gitattributes .gitmodules .gitkeep .gitconfig CODEOWNERS` | branch alone |
| `package` | binaries `dll so dylib a lib o class pyc wasm onnx pt pth ckpt safetensors pkl pickle h5 hdf5 tflite mlmodel gguf msgpack`; `node_modules` folder | cube alone / folder cube |
| `file` | anything else | **?** alone (never a blank page) |

Special names always win over the extension (lock files, git files, README, LICENSE).

## 6. Audit: types that used to fall through

Fixed with existing archetypes rather than one-off glyphs:

- **Desktop artifacts**: `.dmg`/`.iso`/`.img`/`.vhd` → disk; `.pkg`/`.mpkg`/`.exe`/`.msi`/`.app`/`.apk`/`.ipa` → installer package; `.zip`, `.tar.gz`, `.7z`, `.rar`, `.jar` → archive box.
- **Data/dev**: `.db`/`.sqlite`/`.duckdb` → database cylinder; `.csv`/`.tsv`/`.parquet` → worksheet; `.woff2`/`.ttf`/`.otf` → Aa; `.map`/`.tsbuildinfo` → braces; `.ps`/`.eps` → PDF; `.svgz` → SVG; `.psd`/`.ai`/`.indd`/`.stl`/`.glb` → image frame; `.onnx`/`.pt`/`.safetensors` → package.
- **Config/tooling**: `.pem`/`.crt`/`.p12`, Xcode/VS project files, `.kml`/`.gpx`, `.bazel`/`.ninja` → gear; `.lockb` → padlock; shader/lang files → CO.
- **Docs/media**: `.rst`/`.qmd`/`.rmd` → MD; `.srt`/`.vtt`/`.epub`/`.mobi` → text; `.ics`/`.vcf` → text; UI strings → text.

Remaining fallbacks are intentionally rare/unknown types (e.g. `.DS_Store`, proprietary 3D/creative formats not listed) and render the **?** glyph, never a blank page. Add a mapping when a real file type shows up repeatedly; do not invent a glyph for a one-off.

## 7. Usage rules

```tsx
import { FileTypeIcon } from "@/ui/FileTypeIcon";

<FileTypeIcon name={node.name} isDir={isDir} expanded={expanded} size={18} />
<FileTypeIcon name="package.json" size={15} />
```

- **One API**: `fileIconFor(name, isDir, expanded)` returns `{ glyph, tone }`; the
  component adds the SVG. Do not branch on extensions in feature code.
- **Sizes**: tree 18px; tabs, search headers and quick open 15px; legacy compat `Icon`
  default 14px. The family is tuned for 15–18px.
- **Accessibility**: the SVG is `aria-hidden` and `focusable="false"`; the row/link owns
  the accessible name.
- **States**: CSS-only opacity changes (inactive tab 0.78, quick-open rest 0.90).
  Nothing animates; `prefers-reduced-motion` is safe.
- **Folders**: tabbed silhouette, open variant swaps the front panel; special folders
  keep a semantic tint + knocked-out mark.

## 8. Adding a new type

1. Prefer mapping the extension to an existing archetype in `src/lib/fileIcons.ts`.
2. Only add a glyph when identity is genuinely ambiguous:
   - typographic family → add `marks` only (no field), tone weight 900;
   - object family → add a filled `field` silhouette + `knock`;
   - add a tone only if no existing tone fits; add it to `FileTone`/`TONE_IDS` and
     `file-icons.css` (light + dark).
3. Verify at 18px **and** 15px on Ink and Paper in the tree and quick open.
4. `pnpm typecheck`; document the row above.

## 9. Verification

Captured on the shared mock (1440×900, deviceScaleFactor 2 unless noted):

- `icon-v5-office-before-after-ink.png` / `-paper.png` — v4 vs v5 xlsx/pptx at 18px/15px/2× (docx/pdf unchanged).
- `icon-v5-office-ink.png` / `-paper.png` — final docx/xlsx/pptx/pdf at 18px, 15px, 2×.
- `icon-v5-tree-ink-2x.png` / `-paper-2x.png`, `icon-v5-tabs-ink.png`, `icon-v5-quickopen-all-*-2x.png`.
- `icon-v4-vs-v3-ink.png` — v3 vs v4 acceptance rows.
- `icon-v4-office-ink.png` / `-paper.png` — docx/xlsx/pptx/pdf at 18px, 15px and 2×.
- `icon-v4-acceptance-ink.png` / `-paper.png` — Office/PDF + ZIP/DMG/PKG/TAR.GZ/DB/TTF/CSV/media/TS/RS/MD at 18px, 15px, 2×.
- `icon-v4-tree-ink-2x.png` / `-paper-2x.png`, `icon-v4-tabs-ink.png`, `icon-v4-quickopen-*-2x.png`.
- `icon-v31-vs-v3-ink.png` — earlier v3 (boxes) vs v3.1 (letters alone) reference.
- `icon-v31-acceptance-ink.png` / `-paper.png` — 18px, 15px, 2×; includes Word/Excel/PPT/PDF/ZIP/DMG/PKG/TAR.GZ/DB/TTF/CSV/MP4/MP3/TS/RS/MD.
- `icon-v31-tree-ink-2x.png`, `icon-v31-tree-paper-2x.png`, `-crop.png`, `-1x.png`.
- `icon-v31-tabs-ink.png`, `icon-v31-tabs-paper.png`.
- `icon-v31-search-ink.png`, `icon-v31-search-paper.png`.
- `icon-v31-quickopen-doc-ink.png`, `icon-v31-quickopen-doc-paper.png`, `icon-v31-quickopen-all-*-2x/1x.png`.

```bash
pnpm typecheck
node scripts/dev/shots.mjs docs-ink-zh docs-paper-zh
```

Acceptance check at 18px: Word **blue page + W**, Excel **green worksheet + grid/X**,
PowerPoint **orange slide + P**, PDF **red page + PDF mark**, ZIP **box**, DMG **drive**,
MP4 **play**, MP3 **note**, TS/RS/MD **letters** are identifiable without reading the filename.

## 10. App icon

One artwork everywhere: a cream crescent on a night-ink squircle. The Dock icon, the
QA icon, the favicon and the in-app `<Logo>` all come from
`scripts/assets/make-app-icon.py`:

```bash
python3 scripts/assets/make-app-icon.py              # needs numpy + Pillow; iconutil for .icns
python3 scripts/assets/make-app-icon.py --print-svg  # path data for src/ui/Logo.tsx
```

Do **not** run `pnpm tauri icon` afterwards: it would replace the hand-tuned 16/32 px
masters with plain downscales.

| Rule | Value |
| --- | --- |
| Crescent | outer r 1.0 minus inner r 0.72 at offset (0.36, -0.13); back 0.66 r thick (v1: 0.82 r inner, 0.46 r) |
| Mark size | crescent box = 62 % of the squircle (v1: 55 %), nudged 2 % right |
| Tile | superellipse n = 5, 80.8 % of the artboard, contact shadow, from 64 px up |
| Ink | `#2c3345` → `#131620`, lifted and blue-shifted so it is not a second Terminal tile |
| Cream | `#fff6e6` → `#efcc9a`; concave-face shade `#d6a873` from 64 px up |
| 16 px master | 14 px squircle, 10 px crescent box snapped to whole pixels, coverage curve hardens the horns; flat colour, no glow/rim/shadow |
| 32 px master | 28 px squircle, 20 px box, lighter coverage curve; flat colour |
| QA | same mark on teal `#1f5c5a` → `#0c2a2b`; amber band with "QA" from 64/128 px up, mark lifted 4 % and 58 % tall |
| Favicon | `public/favicon.svg` (full-bleed squircle, 16 px proportions) + `favicon-32.png` |
| `<Logo>` | same squircle + crescent as SVG, fixed colours (no theme accent), `useId` gradient ids |

Outputs: `src-tauri/icons/{app-icon.png,icon.png,32x32.png,128x128.png,128x128@2x.png,icon.icns,icon.ico}`
and the same set under `src-tauri/icons/qa/` (used by `src-tauri/tauri.qa.conf.json`).
The DMG volume icon reuses `icon.icns` (`scripts/release-dmg.sh`).

Files in `src-tauri/icons/` that nothing references (left over from `pnpm tauri icon`;
they still show the v1 artwork): `64x64.png`, `StoreLogo.png` and the Windows
`Square*Logo.png` set (30, 44, 71, 89, 107, 142, 150, 284, 310).
