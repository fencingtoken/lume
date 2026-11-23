/**
 * Best-effort in-memory normalization for pptx-preview.
 *
 * The preview library only reads run-level properties (a:r/a:rPr). Decks produced by
 * python-pptx and many exporters put the effective font size, colour and typeface on the
 * paragraph default (a:pPr/a:defRPr), so the library falls back to 18px black for every run.
 * It also lets a shape's theme line reference win over an explicit <a:ln><a:noFill/></a:ln>,
 * which draws a stray Office-blue outline around otherwise borderless shapes.
 *
 * We copy the paragraph defaults into its runs and drop overridden theme line references in a
 * throwaway copy of the package. The workspace file on disk is never modified. Any failure
 * (unsupported XML, serializer differences, enormous file) silently keeps the original bytes.
 */

const A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
const P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main";
const PREVIEW_PART = /^ppt\/(?:slides\/slide|slideLayouts\/slideLayout|slideMasters\/slideMaster)\d+\.xml$/;
const MAX_PREPARE_BYTES = 48 * 1024 * 1024;
const FILL_TAGS = new Set(["noFill", "solidFill", "gradFill", "blipFill", "pattFill", "grpFill"]);
const TYPEFACE_TAGS = new Set(["latin", "ea", "cs", "sym"]);

function directChild(parent: Element, namespace: string, localName: string): Element | null {
  for (let node = parent.firstElementChild; node; node = node.nextElementSibling) {
    if (node.namespaceURI === namespace && node.localName === localName) return node;
  }
  return null;
}

function directChildren(parent: Element, namespace: string, localName: string): Element[] {
  const matches: Element[] = [];
  for (let node = parent.firstElementChild; node; node = node.nextElementSibling) {
    if (node.namespaceURI === namespace && node.localName === localName) matches.push(node);
  }
  return matches;
}

function copyAttributes(from: Element, to: Element): void {
  for (const attribute of Array.from(from.attributes)) {
    if (!to.hasAttribute(attribute.name)) to.setAttribute(attribute.name, attribute.value);
  }
}

function createRunProperties(source: Element): Element {
  const document = source.ownerDocument;
  const target = document.createElementNS(A_NS, "a:rPr");
  copyAttributes(source, target);
  for (const child of Array.from(source.childNodes)) {
    target.appendChild(child.cloneNode(true));
  }
  return target;
}

/** Merge only the visual properties that matter; existing run properties always win. */
function mergeRunProperties(target: Element, source: Element): boolean {
  let changed = false;
  const before = target.attributes.length;
  copyAttributes(source, target);
  if (target.attributes.length !== before) changed = true;

  const existing = new Set(Array.from(target.children).map((child) => child.localName));
  for (const child of Array.from(source.children)) {
    const localName = child.localName;
    if (FILL_TAGS.has(localName)) {
      if (Array.from(existing).some((name) => FILL_TAGS.has(name))) continue;
    } else if (TYPEFACE_TAGS.has(localName)) {
      if (Array.from(existing).some((name) => TYPEFACE_TAGS.has(name))) continue;
    } else {
      continue;
    }
    target.appendChild(child.cloneNode(true));
    existing.add(localName);
    changed = true;
  }
  return changed;
}

/** Give the library the Latin typeface through the only font channel it reads (a:ea). */
function addTypefaceFallback(runProperties: Element): boolean {
  if (directChild(runProperties, A_NS, "ea")) return false;
  const latin = directChild(runProperties, A_NS, "latin");
  const typeface = latin?.getAttribute("typeface");
  if (!latin || !typeface) return false;
  const eastAsian = runProperties.ownerDocument.createElementNS(A_NS, "a:ea");
  eastAsian.setAttribute("typeface", typeface);
  runProperties.appendChild(eastAsian);
  return true;
}

function normalizeRuns(document: Document): boolean {
  let changed = false;
  const paragraphs = document.getElementsByTagNameNS(A_NS, "p");
  for (const paragraph of Array.from(paragraphs)) {
    const paragraphProperties = directChild(paragraph, A_NS, "pPr");
    if (!paragraphProperties) continue;
    const defaults = directChild(paragraphProperties, A_NS, "defRPr");
    if (!defaults) continue;

    const candidates = [
      ...directChildren(paragraph, A_NS, "r"),
      ...directChildren(paragraph, A_NS, "fld"),
    ];
    for (const run of candidates) {
      const existing = directChild(run, A_NS, "rPr");
      if (!existing) {
        const created = createRunProperties(defaults);
        run.insertBefore(created, run.firstChild);
        addTypefaceFallback(created);
        changed = true;
      } else if (mergeRunProperties(existing, defaults) || addTypefaceFallback(existing)) {
        changed = true;
      }
    }
  }
  return changed;
}

/** An explicit <a:ln><a:noFill/> must beat the theme's lnRef; the library merges instead. */
function normalizeBorders(document: Document): boolean {
  let changed = false;
  const shapes = document.getElementsByTagNameNS(P_NS, "sp");
  for (const shape of Array.from(shapes)) {
    const shapeProperties = directChild(shape, P_NS, "spPr");
    const line = shapeProperties ? directChild(shapeProperties, A_NS, "ln") : null;
    if (!line || !directChild(line, A_NS, "noFill")) continue;
    const style = directChild(shape, P_NS, "style");
    const lineReference = style ? directChild(style, A_NS, "lnRef") : null;
    if (style && lineReference) {
      style.removeChild(lineReference);
      changed = true;
    }
  }
  return changed;
}

export async function prepareDeck(buffer: ArrayBuffer): Promise<ArrayBuffer> {
  if (buffer.byteLength > MAX_PREPARE_BYTES) return buffer;
  if (typeof DOMParser === "undefined" || typeof XMLSerializer === "undefined") return buffer;

  try {
    const { default: JSZip } = await import("jszip");
    const archive = await JSZip.loadAsync(buffer);
    const parser = new DOMParser();
    const serializer = new XMLSerializer();
    let changedParts = 0;

    for (const partName of Object.keys(archive.files)) {
      if (!PREVIEW_PART.test(partName)) continue;
      const file = archive.file(partName);
      if (!file) continue;
      const source = await file.async("string");
      const document = parser.parseFromString(source, "application/xml");
      if (document.getElementsByTagName("parsererror").length > 0) continue;

      const runsChanged = normalizeRuns(document);
      const bordersChanged = normalizeBorders(document);
      if (!runsChanged && !bordersChanged) continue;

      archive.file(partName, serializer.serializeToString(document));
      changedParts += 1;
    }

    if (changedParts === 0) return buffer;
    const output = await archive.generateAsync({
      type: "arraybuffer",
      compression: "DEFLATE",
      // Speed matters more than archive size here: the result only lives in memory.
      compressionOptions: { level: 1 },
    });
    return output;
  } catch {
    return buffer;
  }
}
