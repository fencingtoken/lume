import { translate } from "@/i18n";
import type { Language } from "@/types";
import { useAppStore } from "@/store/appStore";
import { svgIcon } from "./icons";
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
let observer: MutationObserver | null = null;
let rerenderTimer: number | null = null;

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

function themeVariables(): Record<string, string> {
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
    fontSize: "14px",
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

  let mermaid: MermaidModule;
  try {
    mermaid = await loadMermaid();
  } catch (error) {
    for (const node of nodes) {
      const body = node.querySelector<HTMLElement>(".md-mermaid__body");
      const source = node.querySelector<HTMLElement>(".md-mermaid__src")?.textContent ?? "";
      if (!body) continue;
      node.dataset.state = "error";
      body.replaceChildren(errorElement(source, error));
    }
    return;
  }

  const version = String(Number(container.dataset.mermaidVersion ?? "0") + 1);
  container.dataset.mermaidVersion = version;

  const variables = themeVariables();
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
    if (node.dataset.state === "done" && node.dataset.renderedSource === source) continue;

    node.dataset.state = "loading";
    body.replaceChildren(pendingElement());

    const id = "lume-mermaid-" + (++counter);
    try {
      const result = await mermaid.render(id, source);
      if (container.dataset.mermaidVersion !== version) return;
      const wrapper = document.createElement("div");
      wrapper.className = "md-mermaid__svg";
      wrapper.innerHTML = sanitizeSvg(result.svg);
      body.replaceChildren(wrapper);
      result.bindFunctions?.(wrapper);
      node.dataset.state = "done";
      node.dataset.renderedSource = source;
    } catch (error) {
      if (container.dataset.mermaidVersion !== version) return;
      node.dataset.state = "error";
      body.replaceChildren(errorElement(source, error));
      const leftover = document.getElementById("d" + id);
      if (leftover) leftover.remove();
    }
  }
}

function rerenderAll(): void {
  for (const container of Array.from(containers)) {
    if (!container.isConnected) {
      containers.delete(container);
      continue;
    }
    // Force a fresh render pass after a theme change.
    for (const node of Array.from(container.querySelectorAll<HTMLElement>("[data-mermaid]"))) {
      delete node.dataset.renderedSource;
    }
    void renderContainer(container);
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

/** Starts rendering every `[data-mermaid]` block inside `container`. */
export function attachMermaid(container: HTMLElement): () => void {
  containers.add(container);
  ensureObserver();
  void renderContainer(container);
  return () => {
    containers.delete(container);
  };
}
