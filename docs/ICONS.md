# Lume — icon system

Lume's icons are one hand-drawn family, not a coloured icon pack. Every file gets a
refined document silhouette with a single bold type mark; folders share the same
hairline, wash and optical grid. The goal is Apple-like calm: the tree should read as a
quiet index where colour *hints* at type and shape *confirms* it.

- Geometry: `src/assets/icons/fileGlyphs.ts` (pure data, 16×16 grid)
- Renderer: `src/assets/icons/GlyphSvg.tsx` → `src/ui/FileTypeIcon.tsx`
- Mapping: `src/lib/fileIcons.ts` (`fileIconFor(name, isDir, expanded)`)
- Colour: `src/styles/file-icons.css` (light base + `[data-mode="dark"]` overrides)
- App icon: `scripts/make-app-icon.py` → `src-tauri/icons/app-icon.png` → `pnpm tauri icon`

Nothing else draws file icons. If a new surface needs one, render `<FileTypeIcon>`; do
not inline a lucide file icon, or the same file will show two different shapes.

---

## 1. Design principles

1. **One canvas, one hairline.** Every glyph is drawn on the same 16×16 grid with a
   1.4px silhouette stroke, rounded joins, and a 9×12 page body. Nothing is scaled from a
   24px icon set, so nothing turns to mush at 15px.
2. **Silhouette + mark.** The page/folder tells you *it is a file/folder*; the mark tells
   you *which kind*. The mark is the only bold element, in the family colour.
3. **A wash, not a fill.** The body carries a 7–10% tint of the family colour. It gives
   the mark mass on both cream and near-black without turning the tree into a bag of
   stickers.
4. **Restrained colour.** Hues are grouped by meaning (languages cool, documents warm,
   data green/violet, web pink/coral). Green/red/blue are reserved for git status and
   error states, so an icon hue never impersonates a status badge.
5. **Typography for languages, geometry for formats.** Languages use a single-letter
   monogram (T, J, R, P, G) set slightly heavier than the format marks; formats use
   pictograms (`{}`, sliders, `#`, `<>`, `±`, `>_`). Word is the one deliberate
   exception — a product initial rather than a language mark — while PowerPoint and
   Excel stay geometric. That split is why the set reads as a system rather than thirty
   stickers.
6. **No emoji, no gradients in glyphs, no motion.** Icons never animate; only opacity
   changes between states.

## 2. The 16px grid

```
0                8                16
┌──────────────────────────────────┐
│   ╭──────────╮                   │   page body: 9.1 × 12.2, r 1.8
│   │          ╲                   │   top-right fold: 3.1 chamfer + crease
│   │           ╲                  │   fold crease at 60/55% opacity
│   │      mark box                │   mark box: 6.2 × 6.4, centred at (8, 9.8)
│   │      (6.2 × 6.4)             │   silhouette stroke: 1.4
│   ╰──────────╯                   │   mark stroke: 1.25–1.7 (per glyph)
└──────────────────────────────────┘
```

- **Page**: `M5.3 1.9 H9.5 L12.6 5.0 V12.3 …` — 1.8 radius bottom, 3.1 fold, vertically
  centred on y = 8.
- **Fold**: one chamfer plus a right-angle crease. At 15px the crease is a whisper; it
  must never read as a second outline.
- **Mark box**: x 4.8–11.2, y 6.6–13.0. Marks are authored inside this box so optical
  weight is comparable across the family.
- **Monograms** (ts/js/rust/py/go) use stroke 1.6–1.7; **formats** 1.25–1.5.
- **Solid marks** (notebook cell, svg anchors, git dots, image sun/mountain in folder
  marks) exist because a 1px hairline disappears at small sizes.
- **Folder**: 10.3 × 11.4, tab shoulder 1.75. Closed and open share the tab; the open
  state swaps in a slanted front panel so the silhouette changes, not just a colour.
- **Optical centring**: pages are centred on x = 8 / y = 8; folders are optically a touch
  lower and wider so they do not look shrunken next to the taller page.

### Size grid

| Surface | Size | Container | Notes |
| --- | --- | --- | --- |
| Explorer tree (files + folders) | **16 px** | 26px rows, 16px slot | largest surface; marks must be readable at a glance |
| Tabs | **15 px** | 28px tab | type colour at rest, full opacity on active tab |
| Search result file headers | **15 px** | 11.5px bold name | must align with the chevron column |
| Quick open rows | **15 px** | 33px rows | active row keeps the type colour, row background signals selection |
| Explorer filter (compat `Icon`) | 13.5 px | flat list | legacy call site; inherits the same geometry |
| Activity rail | **18 px** | 50px rail | lucide, shell-owned (`IconButton iconSize`); sized to stay balanced in the rail |

The family is tuned for **15–16 px**. At 13.5 px it still reads; below 13 px the marks
lose their identity — prefer dropping to the generic `file` glyph rather than shrinking
further.

## 3. Colour tokens

Defined in `src/styles/file-icons.css`. Light values are the base; `[data-mode="dark"]`
lifts and desaturates them for **Ink** and **Slate** so a 1.4px hairline keeps the same
apparent weight. Paper and Linen share the light set.

| Tone | Light | Dark | Used for |
| --- | --- | --- | --- |
| `ts` | `#2f7290` | `#8fc0d8` | TypeScript |
| `js` | `#8a6a12` | `#e5c36b` | JavaScript |
| `rust` | `#a8552b` | `#e59c78` | Rust |
| `py` | `#4f5f9e` | `#a8b0e8` | Python |
| `go` | `#2c7d72` | `#7fd0c2` | Go |
| `code` | `#5b6b7a` | `#9fb0c0` | other languages, src folders |
| `md` | `#b0632c` | `#e3a267` | Markdown, docs folders |
| `text` | `#7f7669` | `#b6aea2` | plain text, LICENSE |
| `pdf` | `#a8404e` | `#e09a9a` | PDF |
| `notebook` | `#4f5f9e` | `#a8b0e8` | Jupyter (shares Python indigo) |
| `json` | `#64791f` | `#c2cd78` | JSON / JSONC / JSONL |
| `yaml` | `#6c5a96` | `#bcb0e8` | YAML |
| `toml` | `#96506f` | `#dda5c0` | TOML |
| `config` | `#776c5f` | `#b3a898` | generic config, Dockerfile, Makefile |
| `lock` | `#86765a` | `#c3b394` | lock files |
| `style` | `#a2407a` | `#dd9ac9` | CSS / SCSS / Less |
| `html` | `#b04f3d` | `#e8907f` | HTML |
| `image` | `#6f5aa8` | `#b8b0ee` | raster images |
| `svg` | `#8a4f96` | `#d4a8dd` | SVG |
| `video` | `#45658a` | `#94b3dc` | MP4 / MOV / WebM video |
| `audio` | `#8e5160` | `#e892ac` | MP3 / WAV / FLAC audio |
| `doc` | `#0069a4` | `#69b7f8` | Word: doc / docx / rtf / pages |
| `slides` | `#8e5848` | `#dd9f8d` | PowerPoint / Keynote: ppt / pptx / key |
| `sheet` | `#4e6b48` | `#9ab993` | Excel / Numbers: xls / xlsx / numbers |
| `patch` | `#3f7a4d` | `#7fbf8f` | `.patch` / `.diff` |
| `shell` | `#2c7d72` | `#7fd0c2` | shell scripts |
| `git` | `#8f6b2a` | `#d8b27c` | `.gitignore`, `.gitattributes`, `.git` folder |
| `archive` | `#86765a` | `#c3b394` | zip / tar / gz |
| `package` | `#776c5f` | `#b3a898` | package/box mark |
| `folder` | `#7f7669` | `#b6aea2` | plain folders |
| `muted` | `#93897c` | `#9a938a` | unknown files |

Wash alphas: `--fi-wash: .07` (files) / `--fi-wash-folder: .10` light; `.10` / `.14` dark.
Fold crease: `--fi-fold-opacity: .6` / `.55`.

Contrast on the theme surfaces is 4.1–6.0:1 for family inks (light) and 7.4–10.4:1
(dark); neutrals sit at 3.3–4.3:1 (light) so they recede behind semantic colours.

**Media pair.** Video takes a cool screen-blue and audio a warmer rosewood. The two share
one semantic family but stay complementary, so a mixed media folder reads at a glance;
the glyph — play head versus beamed notes — carries the exact type. Both are nudged a step
away from the `ts` blue and the `pdf` crimson so a video is not read as code and a note is
not read as a document.

**Office trio.** Word keeps a product blue, PowerPoint a restrained terracotta and Excel a
moss green, each one step off the nearest family ink. The marks carry the identification
at 15px: a W, a presentation screen with a solid bar chart on a stand, and a worksheet
grid with a header band. Archive files use a box with a solid down arrow so `bundle.zip`
never falls back to the generic page.

**Never hardcode a colour in a component.** Extend the token table instead.

## 4. Extension → glyph matrix

| Glyph | Extensions / names | Notes |
| --- | --- | --- |
| `ts` | `ts tsx mts cts` | T monogram |
| `js` | `js jsx mjs cjs` | J monogram |
| `rust` | `rs` | R monogram |
| `py` | `py pyi pyw` | P monogram |
| `go` | `go` | G monogram |
| `code` | `vue svelte astro rb java kt kts swift c h cc cpp cxx hpp cs php lua dart ex exs erl clj cljs hs scala r jl nim zig sol proto graphql gql prisma tf hcl sql pl pm f90 m` | `</>` |
| `md` | `md markdown mdx mdown mkd mdoc` + bare `README` (text glyph, md tone) | M↓ |
| `text` | `txt text log`, `LICENSE*` | three lines |
| `json` | `json jsonc json5 jsonl ndjson webmanifest`; also CSV/TSV (text glyph, json tone) | `{ }` |
| `yaml` | `yaml yml` | two-track sliders |
| `toml` | `toml` | three-track sliders |
| `config` | `ini env conf cfg properties plist xml editorconfig gitconfig npmrc nvmrc yarnrc prettierrc eslintrc babelrc stylelintrc`, `Dockerfile*`, `Makefile*`, `.editorconfig`, `.npmrc`, `.nvmrc`, `.prettierrc`, `.eslintrc`, `.babelrc`, `.dockerignore`, `.env*` | cog |
| `lock` | any `.lock`; `package-lock.json pnpm-lock.yaml yarn.lock Cargo.lock Gemfile.lock composer.lock poetry.lock uv.lock flake.lock go.sum` | padlock |
| `style` | `css scss sass less styl pcss` | `#` |
| `html` | `html htm xhtml` | `<>` |
| `image` | `png jpg jpeg gif webp avif bmp ico tif tiff heic raw` | mountain + sun |
| `svg` | `svg` | bezier + anchors |
| `video` | `mp4 m4v mov webm mkv avi ogv wmv flv mpeg mpg 3gp m2ts mts` | screen + solid play head |
| `audio` | `mp3 m4a aac wav flac ogg oga opus aiff aif wma mid midi amr mka` | beamed eighth notes |
| `doc` | `doc docx docm dot dotx rtf pages odt ott` | W monogram |
| `slides` | `ppt pptx pptm pps ppsx pot potx key odp otp` | screen + stand + solid bar chart |
| `sheet` | `xls xlsx xlsm xlsb xlt xltx numbers ods ots` | worksheet grid with header row |
| `pdf` | `pdf` | stacked pages |
| `notebook` | `ipynb` | 2×2 cells, one executed |
| `patch` | `patch diff rej` | stacked + / − |
| `shell` | `sh bash zsh fish ps1 bat cmd` | `>_` |
| `git` | `.gitignore .gitattributes .gitmodules .gitkeep .gitconfig CODEOWNERS` | branch |
| `archive` | `zip tar gz tgz bz2 xz 7z rar zst` | archive box + solid down arrow |
| `package` | (node_modules folder, reserved for package manifests) | open box |
| `file` | anything else | blank page, muted |

Special names always win over the extension (lock files, git files, README, LICENSE).
Everything else is extension-driven, so the same file is never two different icons in two
surfaces.

## 5. Folder rules

- Plain folders: closed = tabbed folder; expanded = open folder with a slanted front
  panel. Both neutral (`folder` tone) so they structure the tree instead of competing
  with file colours.
- Special folders keep the neutral silhouette but get a tone + a small mark:

| Folder name | Glyph | Tone | Mark |
| --- | --- | --- | --- |
| `src`, `source`, `sources`, `lib` | `folder-src` | code | `<>` |
| `docs`, `doc`, `documentation` | `folder-docs` | md | three lines |
| `assets`, `public`, `static`, `images`, `img` | `folder-assets` | image | mountain + sun (solid) |
| `media`, `videos`, `movies`, `music`, `audio`, `sounds` | `folder-media` | video | solid play head |
| `node_modules` | `folder-package` | muted | cube |
| `.git` | `folder-git` | git | branch |

Marks sit on the front panel of the open folder and are drawn with solid shapes where a
hairline would vanish at 16px.

## 6. Usage rules

```tsx
import { FileTypeIcon } from "@/ui/FileTypeIcon";

<FileTypeIcon name={node.name} isDir={isDir} expanded={expanded} size={16} />
<FileTypeIcon name="package.json" size={15} />
```

- **One API**: `fileIconFor(name, isDir, expanded)` returns `{ glyph, tone }`; the
  component adds the SVG. Do not branch on extensions in feature code.
- **Accessibility**: the SVG is `aria-hidden` and `focusable="false"`. The row, link or
  button owns the accessible name, so icons never need alt text.
- **States are CSS only**: the type colour never changes on hover/selection; only opacity
  (inactive tab 0.78, quick-open rest 0.90) and the row background do. No icon animates;
  `prefers-reduced-motion` is safe by construction.
- **Layout**: the tree reserves a 16px slot (`.explorer-ic`), tabs/search/quick open use
  the SVG as a flex item. Keep the size prop per the table above so marks stay optically
  equal across surfaces.
- **Compat**: `fileIconFor(...).Icon` still renders the bespoke glyph for the one legacy
  call site (explorer filter). New code must use `<FileTypeIcon />`.

## 7. Adding a new file type

1. Pick the closest family. Prefer adding an extension to an existing family
   (`src/lib/fileIcons.ts`) over inventing a glyph.
2. Only if the shape would be ambiguous, add a glyph:
   - add a `GlyphMark` entry to `GLYPHS` in `src/assets/icons/fileGlyphs.ts`
     (page base by default; `frame`/`wash` only for silhouette-owning glyphs like `pdf`);
   - author the mark inside x 4.8–11.2 / y 6.6–13.0, stroke 1.25–1.7, solid shapes for
     anything under ~1.2px;
   - add a tone in `file-icons.css` (light + dark) and a `.file-icon--<tone>` rule;
   - add the tone to `FileTone` and `TONE_IDS` in `fileGlyphs.ts`.
3. Map the extension/name in `fileIcons.ts` (`*_EXT` set or `NAME_SPECIALS`).
4. Verify visually at 15px and 16px on Ink **and** Paper (not just dark), then run
   `pnpm typecheck` and capture a screenshot.
5. Document the row in the matrix above.

## 8. App icon

`scripts/make-app-icon.py` renders the Dock icon from a distance field at 2048px and
downsamples to 1024:

- Apple's icon grid: squircle = 80.8% of the artboard, transparent margin around it.
- Squircle is a superellipse (n = 5) with a baked contact shadow and an inner rim light.
- Ink palette (top `#1a1e28` → bottom `#0a0c10`), warm glow behind the mark; the
  crescent is larger than its visual mass suggests on purpose — its body is ~17% of its
  bounding box, so it survives a 16px Dock render — and it is optically centred on the
  bounding box.
- Cream gradient `#fff8ec` → `#f0d1a6`, concave face shaded toward `#d5aa77`, outer edge
  highlight; no sparkle dot at small sizes.

```bash
python3 scripts/make-app-icon.py                 # writes src-tauri/icons/app-icon.png
pnpm tauri icon src-tauri/icons/app-icon.png     # regenerates .icns/.ico/PNG set
```

Always inspect the result at 16 / 32 / 128 px on both light and dark backgrounds before
committing.

## 9. Verification

```bash
pnpm typecheck
node scripts/shots.mjs docs-ink-zh docs-paper-en   # 1440×900 @2x
```

Check at 2× (deviceScaleFactor 2): tree mark legibility, folder vs file hierarchy,
vertical centring in 26px rows, no truncation of the icon slot, quiet hue balance in both
Ink and Paper, and zero console errors. A rare family is quickest to judge through quick
open (`mod+p`, type the family name) and a zoomed crop of the tree row at 2×.
