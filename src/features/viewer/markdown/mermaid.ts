import { translate } from "@/i18n";
import type { Language } from "@/types";
import { useAppStore } from "@/store/appStore";
import { svgIcon } from "./icons";
import { createSvgCache } from "./mermaidCache";
import { sanitizeSvg } from "./sanitize";

/**
 * Lazy Mermaid rendering.
 *
 * - the library is only imported when a document actually contains a diagram
 * - every render uses a unique id, so several diagrams on one page are safe
 * - theme "base" with themeVariables read from getComputedStyle at render time
 * - re-renders when `data-theme` / `data-mode` change on <html>
 * - failures never throw into React: the source and an error label are shown
 */

interface MermaidModule {
  initialize: (config: Record<string, unknown>) => void;
  render: (
    id: string,
    text: string,
  ) => Promise<{ svg: string; bindFunctions?: (element: Element) => void }>;
}

let loader: Promise<MermaidModule> | null = null;
let instance: MermaidModule | null = null;
let counter = 0;

const containers = new Set<HTMLElement>();
/** Containers that already started (or finished) a render pass. */
const started = new WeakSet<HTMLElement>();
/** Pending visibility watches, one per attached container. */
const visibilityWatches = new WeakMap<HTMLElement, { stop: () => void }>();
/** Prefetch diagrams shortly before they scroll into view once layout settled. */
const NEAR_VIEWPORT_MARGIN = "400px 0px";
let observer: MutationObserver | null = null;
let rerenderTimer: number | null = null;
// Keyed by theme + source, so a theme switch renders afresh while edit/preview
// round trips reuse every unchanged diagram.
const svgCache = createSvgCache(48);
// click/link/callback lines get tooltips wired by bindFunctions after each
// render, which a cached copy would lack; those diagrams are not cached.
const INTERACTIVE_LINE = /^\s*(?:click|link|callback)\b/m;

/** Invalidates the render pass currently running for `container`, if any. */
function bumpVersion(container: HTMLElement): string {
  const version = String(Number(container.dataset.mermaidVersion ?? "0") + 1);
  container.dataset.mermaidVersion = version;
  return version;
}

function showSvg(body: HTMLElement, svg: string): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.className = "md-mermaid__svg";
  wrapper.innerHTML = svg;
  body.replaceChildren(wrapper);
  return wrapper;
}

function currentLanguage(): Language {
  return useAppStore.getState().settings.language;
}

function loadMermaid(): Promise<MermaidModule> {
  if (instance) return Promise.resolve(instance);
  if (!loader) {
    loader = import("mermaid").then((mod) => {
      const api = ((mod as unknown as { default?: MermaidModule }).default ?? mod) as unknown as MermaidModule;
      instance = api;
      return api;
    });
  }
  return loader;
}

function cssVar(style: CSSStyleDeclaration, name: string): string {
  return style.getPropertyValue(name).trim();
}

/** Diagram labels sit one step under body text: 14px at the 16px default. */
const MERMAID_FONT_RATIO = 0.875;

/** Whole-pixel label size that follows the document size setting. */
function diagramFontPx(container: HTMLElement): number {
  const docPx = parseFloat(getComputedStyle(container).fontSize);
  return Math.round((Number.isFinite(docPx) && docPx > 0 ? docPx : 16) * MERMAID_FONT_RATIO);
}

function themeVariables(fontPx: number): Record<string, string> {
  const style = getComputedStyle(document.documentElement);
  const darkMode = document.documentElement.dataset.mode === "dark";
  const bg = cssVar(style, "--bg");
  const text = cssVar(style, "--text");
  const surface = cssVar(style, "--surface");
  const surface2 = cssVar(style, "--surface-2");
  const surface3 = cssVar(style, "--surface-3");
  const border = cssVar(style, "--border");
  const borderStrong = cssVar(style, "--border-strong");
  const accent = cssVar(style, "--accent");
  const accentSoft = cssVar(style, "--accent-soft");
  const text2 = cssVar(style, "--text-2");
  const text3 = cssVar(style, "--text-3");

  return {
    darkMode: darkMode ? "true" : "false",
    background: bg,
    primaryColor: surface2,
    primaryTextColor: text,
    primaryBorderColor: borderStrong,
    secondaryColor: accentSoft,
    secondaryTextColor: text,
    secondaryBorderColor: accent,
    tertiaryColor: surface3,
    tertiaryTextColor: text,
    tertiaryBorderColor: border,
    mainBkg: surface2,
    secondBkg: surface3,
    tertiaryBkg: surface,
    nodeBorder: borderStrong,
    nodeTextColor: text,
    nodeBkg: surface2,
    clusterBkg: surface,
    clusterBorder: border,
    titleColor: text,
    lineColor: text3,
    textColor: text,
    edgeLabelBackground: surface,
    edgeLabelText: text2,
    labelTextColor: text,
    actorBkg: surface2,
    actorBorder: borderStrong,
    actorTextColor: text,
    actorLineColor: text3,
    signalColor: text2,
    signalTextColor: text,
    labelBoxBkgColor: surface2,
    labelBoxBorderColor: borderStrong,
    loopTextColor: text,
    noteBkgColor: accentSoft,
    noteBorderColor: accent,
    noteTextColor: text,
    activationBkgColor: surface3,
    activationBorderColor: borderStrong,
    sequenceNumberColor: surface,
    fontFamily: cssVar(style, "--font-ui"),
    fontSize: fontPx + "px",
  };
}

function pendingElement(): HTMLElement {
  const wrapper = document.createElement("span");
  wrapper.className = "md-mermaid__pending";
  const spinner = document.createElement("span");
  spinner.className = "md-mermaid__spinner";
  spinner.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.textContent = translate(currentLanguage(), "markdown.mermaidLoading");
  wrapper.append(spinner, label);
  return wrapper;
}

function errorElement(source: string, error: unknown): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.className = "md-mermaid__error";

  const head = document.createElement("div");
  head.className = "md-mermaid__error-head";
  head.innerHTML = svgIcon("alertTriangle", 14, "md-mermaid__error-icon");
  const label = document.createElement("span");
  label.textContent = translate(currentLanguage(), "markdown.mermaidError");
  head.append(label);

  const detail = document.createElement("div");
  detail.className = "md-mermaid__error-detail";
  detail.textContent = error instanceof Error ? error.message : String(error ?? "");

  const pre = document.createElement("pre");
  pre.className = "md-mermaid__error-source";
  pre.textContent = source;

  wrapper.append(head, detail, pre);
  return wrapper;
}

async function renderContainer(container: HTMLElement): Promise<void> {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>("[data-mermaid]"));
  if (nodes.length === 0) return;
  stopWatching(container);
  started.add(container);
  // Taken before the (first, slow) library load so a detach during the load
  // also cancels this pass.
  const version = bumpVersion(container);

  let mermaid: MermaidModule;
  try {
    mermaid = await loadMermaid();
  } catch (error) {
    if (container.dataset.mermaidVersion !== version) return;
    for (const node of nodes) {
      const body = node.querySelector<HTMLElement>(".md-mermaid__body");
      const source = node.querySelector<HTMLElement>(".md-mermaid__src")?.textContent ?? "";
      if (!body) continue;
      node.dataset.state = "error";
      body.replaceChildren(errorElement(source, error));
    }
    return;
  }
  if (container.dataset.mermaidVersion !== version) return;

  const fontPx = diagramFontPx(container);
  const variables = themeVariables(fontPx);
  const themeKey = JSON.stringify(variables);
  try {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      themeVariables: variables,
      fontFamily: variables.fontFamily,
      flowchart: { htmlLabels: false, curve: "basis", padding: 12 },
      sequence: { useMaxWidth: true },
      gantt: { useMaxWidth: true },
      er: { useMaxWidth: true },
    });
  } catch {
    // A bad theme config must never break the document.
  }

  for (const node of nodes) {
    if (container.dataset.mermaidVersion !== version) return;
    const body = node.querySelector<HTMLElement>(".md-mermaid__body");
    const source = node.querySelector<HTMLElement>(".md-mermaid__src")?.textContent ?? "";
    if (!body) continue;
    if (node.dataset.state === "done" && node.dataset.renderedSource === source && node.dataset.renderedFont === String(fontPx)) {
      continue;
    }

    const id = "lume-mermaid-" + (++counter);
    const cacheKey = themeKey + "\u0000" + source;
    const cached = svgCache.get(cacheKey, id);
    if (cached !== null) {
      showSvg(body, cached);
      node.dataset.state = "done";
      node.dataset.renderedSource = source;
      node.dataset.renderedFont = String(fontPx);
      continue;
    }

    node.dataset.state = "loading";
    body.replaceChildren(pendingElement());

    try {
      const result = await mermaid.render(id, source);
      if (container.dataset.mermaidVersion !== version) return;
      const svg = sanitizeSvg(result.svg);
      if (!INTERACTIVE_LINE.test(source)) svgCache.set(cacheKey, id, svg);
      const wrapper = showSvg(body, svg);
      if (INTERACTIVE_LINE.test(source)) result.bindFunctions?.(wrapper);
      node.dataset.state = "done";
      node.dataset.renderedSource = source;
      node.dataset.renderedFont = String(fontPx);
    } catch (error) {
      // A failed render leaves Mermaid's scratch element in <body>; remove it
      // even when this pass has been superseded.
      document.getElementById("d" + id)?.remove();
      if (container.dataset.mermaidVersion !== version) return;
      node.dataset.state = "error";
      body.replaceChildren(errorElement(source, error));
    }
  }
}

function rerenderAll(): void {
  for (const container of Array.from(containers)) {
    if (!container.isConnected) {
      containers.delete(container);
      stopWatching(container);
      started.delete(container);
      continue;
    }
    // Force a fresh render pass after a theme change.
    for (const node of Array.from(container.querySelectorAll<HTMLElement>("[data-mermaid]"))) {
      delete node.dataset.renderedSource;
    }
    // Offscreen diagrams have not pulled Mermaid in yet: leave them for their
    // visibility observer so a theme change never loads the library early.
    if (started.has(container)) void renderContainer(container);
    else watchVisibility(container);
  }
}

function ensureObserver(): void {
  if (observer || typeof MutationObserver === "undefined") return;
  observer = new MutationObserver(() => {
    if (rerenderTimer !== null) window.clearTimeout(rerenderTimer);
    rerenderTimer = window.setTimeout(() => {
      rerenderTimer = null;
      rerenderAll();
    }, 160);
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-mode"],
  });
}

function stopWatching(container: HTMLElement): void {
  const watch = visibilityWatches.get(container);
  if (!watch) return;
  visibilityWatches.delete(container);
  watch.stop();
}

/**
 * The nearest scrollable ancestor, if any. Observing against it lets the
 * rootMargin prefetch below the fold; with the viewport as root an ancestor
 * overflow clip hides an offscreen diagram until it is already on screen.
 */
function scrollParentFor(element: HTMLElement): Element | null {
  let parent = element.parentElement;
  while (parent && parent !== document.body && parent !== document.documentElement) {
    const overflowY = getComputedStyle(parent).overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return parent;
    parent = parent.parentElement;
  }
  return null;
}

/**
 * Defers the first Mermaid import until a diagram is near the viewport. A
 * restored long document usually has diagrams below the fold; loading
 * Mermaid + elk (~645 KB, ~75 ms of parse/eval) for them competed with the
 * document that is actually visible. Once one diagram is near, the container
 * renders as before (including theme changes).
 */
function watchVisibility(container: HTMLElement): void {
  if (started.has(container) || visibilityWatches.has(container)) return;
  const nodes = Array.from(container.querySelectorAll<HTMLElement>("[data-mermaid]"));
  if (nodes.length === 0) return;
  if (typeof IntersectionObserver === "undefined") {
    void renderContainer(container);
    return;
  }
  const root = scrollParentFor(nodes[0]);
  let current: IntersectionObserver | null = null;
  let settleTimer: number | null = null;
  const stop = () => {
    current?.disconnect();
    current = null;
    if (settleTimer !== null) {
      window.clearTimeout(settleTimer);
      settleTimer = null;
    }
  };
  const watch = (rootMargin: string) => {
    current?.disconnect();
    current = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        stopWatching(container);
        if (containers.has(container)) void renderContainer(container);
      },
      { root, rootMargin },
    );
    for (const node of nodes) current.observe(node);
  };
  visibilityWatches.set(container, { stop });
  // Watch with no margin first so an on-screen diagram starts immediately.
  // Offscreen diagrams only get the prefetch margin once the layout above
  // them has settled: an unloaded image above can make a far-below diagram
  // look close enough to the viewport to pull Mermaid in during startup.
  watch("0px");
  const first = nodes[0];
  const images = Array.from(container.querySelectorAll("img")).filter(
    (img) =>
      !img.complete &&
      (img.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
  );
  const imagesReady = Promise.all(
    images.map(
      (img) =>
        new Promise<void>((resolve) => {
          const done = () => resolve();
          img.addEventListener("load", done, { once: true });
          img.addEventListener("error", done, { once: true });
        }),
    ),
  );
  const fontsReady = document.fonts?.ready ?? Promise.resolve();
  const timeout = new Promise<void>((resolve) => {
    settleTimer = window.setTimeout(() => {
      settleTimer = null;
      resolve();
    }, 1200);
  });
  void Promise.race([Promise.all([imagesReady, fontsReady]).then(() => undefined), timeout]).then(() => {
    if (settleTimer !== null) {
      window.clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (visibilityWatches.get(container)?.stop === stop && !started.has(container)) {
      watch(NEAR_VIEWPORT_MARGIN);
    }
  });
}

/** Starts rendering every `[data-mermaid]` block inside `container` once near the viewport. */
export function attachMermaid(container: HTMLElement): () => void {
  containers.add(container);
  ensureObserver();
  watchVisibility(container);
  return () => {
    containers.delete(container);
    stopWatching(container);
    started.delete(container);
    // Stop the pass: it would otherwise keep rendering every remaining diagram
    // of a document that is gone (or about to be replaced).
    bumpVersion(container);
  };
}
