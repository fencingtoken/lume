import { animationsDone, baseUrl, frames, getBrowser, quiet, shot, until, gotoApp } from "./harness.mjs";
import { mkdir } from "node:fs/promises";

const base = baseUrl;
const shots = process.env.LUME_SHOTS ?? ".screenshots";
const results = [];
const errors = [];

await mkdir(shots, { recursive: true });
const browser = await getBrowser();

/* ------------------------------------------------------------------ */
/* Suite 1: real browser mock backend (no PTY) — hide/reopen + chrome   */
/* ------------------------------------------------------------------ */

const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
});
const page = await context.newPage();
page.on("pageerror", (error) => errors.push("mock: " + String(error)));
page.on("console", (message) => {
  if (message.type() === "error") errors.push("mock: " + message.text());
});

async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    const line = String(error).split("\n")[0];
    results.push({ name, ok: false, error: line });
    console.log("FAIL " + name + " :: " + line);
  }
}

async function openScene(query) {
  await gotoApp(page, base + "/?" + query);
  await quiet(page);
}

async function panelState() {
  return await page.evaluate(() => {
    const root = document.querySelector(".terminal-root");
    const section = document.querySelector(".app-terminal");
    const railGlyph = document.querySelector(".activity-rail svg[data-terminal-glyph]");
    return {
      root: Boolean(root),
      visible: root?.getAttribute("data-panel-visible") ?? null,
      sessions: root?.getAttribute("data-session-count") ?? null,
      mode: root?.getAttribute("data-terminal-mode") ?? null,
      sectionDisplay: section ? getComputedStyle(section).display : "missing",
      sectionHidden: section?.getAttribute("data-hidden") ?? null,
      probe: root?.dataset.probe ?? null,
      railGlyph: Boolean(railGlyph),
      xtermNodes: document.querySelectorAll(".xterm").length,
    };
  });
}

async function waitForDrawerHidden() {
  await page.waitForFunction(
    () => {
      const section = document.querySelector(".app-terminal");
      return Boolean(section) && getComputedStyle(section).display === "none";
    },
    undefined,
    { timeout: 4000 },
  );
}

async function waitForDrawerOpen() {
  await page.waitForFunction(
    () => {
      const section = document.querySelector(".app-terminal");
      const root = document.querySelector(".terminal-root");
      return (
        Boolean(section) &&
        getComputedStyle(section).display !== "none" &&
        root?.getAttribute("data-panel-visible") === "true"
      );
    },
    undefined,
    { timeout: 4000 },
  );
}

await openScene("scene=docs&theme=ink&lang=en");

await step("activity rail uses the custom terminal glyph", async () => {
  const state = await panelState();
  if (!state.railGlyph) throw new Error("custom terminal glyph is not in the activity rail");
  const railBox = await page.locator('.activity-rail button[aria-label="Terminal"]').boundingBox();
  if (!railBox || railBox.width < 20) throw new Error("terminal rail button is not visible");
});

await step("activity rail opens the desktop-only drawer", async () => {
  const railButton = page.locator('.activity-rail button[aria-label="Terminal"]');
  const before = await railButton.boundingBox();
  await railButton.click();
  await waitForDrawerOpen();
  // The drawer opens beside the rail: the rail keeps its height and the
  // button stays under the pointer that clicked it.
  const geometry = await page.evaluate(() => ({
    rail: document.querySelector(".activity-rail").getBoundingClientRect().toJSON(),
    drawer: document.querySelector(".app-terminal").getBoundingClientRect().toJSON(),
  }));
  const after = await railButton.boundingBox();
  if (!before || !after || Math.abs(after.y - before.y) > 0.5) {
    throw new Error("terminal rail button moved: " + JSON.stringify({ before, after }));
  }
  if (geometry.drawer.left < geometry.rail.right - 0.5) {
    throw new Error("drawer starts under the rail: " + JSON.stringify(geometry));
  }
  const state = await panelState();
  if (state.mode !== "desktop-only") throw new Error("expected desktop-only mode, got " + state.mode);
  if (state.sectionHidden !== "false") throw new Error("drawer still marked hidden: " + state.sectionHidden);
  const text = await page.locator(".terminal-desktop-only").innerText();
  if (!/desktop app/i.test(text) || !/mock backend/i.test(text)) {
    throw new Error("desktop-only copy missing: " + JSON.stringify(text));
  }
  if (state.xtermNodes !== 0) throw new Error("browser mock mounted a fake shell");
  const layout = await page.evaluate(() => {
    const root = document.querySelector(".terminal-root");
    const card = document.querySelector(".terminal-desktop-only");
    const hide = document.querySelector(".terminal-root button[data-terminal-hide]");
    return {
      rootDisplay: root ? getComputedStyle(root).display : "missing",
      cardCenter: card ? card.getBoundingClientRect().x + card.getBoundingClientRect().width / 2 : 0,
      hideWidth: hide ? hide.getBoundingClientRect().width : 0,
    };
  });
  if (layout.rootDisplay !== "flex") throw new Error("terminal root is not styled: " + layout.rootDisplay);
  if (layout.hideWidth < 8) throw new Error("terminal header buttons are not laid out");
  if (Math.abs(layout.cardCenter - 720) > 40) {
    throw new Error("desktop-only state is not centered: " + layout.cardCenter);
  }
});

await step("hiding the panel keeps it mounted", async () => {
  await page.evaluate(() => {
    const root = document.querySelector(".terminal-root");
    if (root) root.dataset.probe = "kept";
  });
  await page.locator(".terminal-root button[data-terminal-hide]").click();
  await waitForDrawerHidden();
  const state = await panelState();
  if (!state.root) throw new Error("terminal panel was unmounted on hide");
  if (state.visible !== "false") throw new Error("panel still marked visible: " + state.visible);
  if (state.probe !== "kept") throw new Error("terminal panel node was replaced on hide");
});

await step("Meta+J reopens the same mounted panel", async () => {
  await page.mouse.move(720, 420);
  await page.keyboard.press("Meta+J");
  await waitForDrawerOpen();
  const state = await panelState();
  if (state.probe !== "kept") throw new Error("panel remounted across hide/reopen");
  if (state.xtermNodes !== 0) throw new Error("browser mock mounted a fake shell after reopen");
});

await step("ink theme: the drawer is dark and its copy stays readable", async () => {
  await page.mouse.move(720, 420);
  await frames(page);
  const colors = await page.evaluate(() => {
    const parse = (value) => (value.match(/[\d.]+/g) ?? []).map(Number);
    const opaque = (element) => {
      for (let node = element; node; node = node.parentElement) {
        const rgba = parse(getComputedStyle(node).backgroundColor);
        if (rgba.length >= 3 && (rgba[3] ?? 1) > 0.5) return rgba;
      }
      return [255, 255, 255];
    };
    const luminance = ([r, g, b]) => {
      const lin = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const card = document.querySelector(".terminal-desktop-only");
    const title = card?.querySelector("h1, h2, h3, strong, p") ?? card;
    const bg = luminance(opaque(document.querySelector(".app-terminal")));
    const fg = luminance(parse(getComputedStyle(title).color));
    const [hi, lo] = fg > bg ? [fg, bg] : [bg, fg];
    return { theme: document.documentElement.dataset.theme, bg, contrast: (hi + 0.05) / (lo + 0.05) };
  });
  if (colors.theme !== "ink") throw new Error("theme=" + colors.theme);
  if (colors.bg > 0.1) throw new Error("ink drawer background is not dark: luminance " + colors.bg.toFixed(3));
  if (colors.contrast < 4.5) throw new Error("desktop-only copy contrast " + colors.contrast.toFixed(2) + " < 4.5");
  await shot(page, { path: shots + "/terminal-ink.png" });
});

await step("drawer height survives hide and reopen", async () => {
  const height = await page.evaluate(() => {
    const drawer = document.querySelector(".app-terminal");
    return drawer ? drawer.getBoundingClientRect().height : 0;
  });
  if (height < 140 || height > 640) throw new Error("terminal height out of range: " + height);
});

await openScene("scene=docs&theme=paper&lang=zh");

await step("paper theme renders the Chinese desktop-only state", async () => {
  await page.keyboard.press("Meta+J");
  await waitForDrawerOpen();
  const state = page.locator(".terminal-desktop-only");
  await state.waitFor({ timeout: 3000 });
  const text = await state.innerText();
  if (!text.includes("桌面")) throw new Error("missing Chinese copy: " + JSON.stringify(text));
  await page.mouse.move(720, 420);
  await frames(page);
  await shot(page, { path: shots + "/terminal-paper.png" });
});

await step("hide and reopen keeps the panel node in place", async () => {
  await page.evaluate(() => {
    const root = document.querySelector(".terminal-root");
    if (root) root.dataset.probe = "paper-kept";
  });
  await page.locator(".terminal-root button[data-terminal-hide]").click();
  await waitForDrawerHidden();
  await page.keyboard.press("Meta+J");
  await waitForDrawerOpen();
  const state = await panelState();
  if (state.probe !== "paper-kept") throw new Error("panel remounted in paper theme");
});

await context.close();

/* ------------------------------------------------------------------ */
/* Suite 2: mocked Tauri IPC + event bridge — real xterm, fake PTY      */
/* ------------------------------------------------------------------ */

/**
 * Minimal Tauri 2 IPC/event bridge installed before any app module runs.
 * This lets the real terminal panel, xterm, tabs and hide logic execute in
 * Chromium while PTY bytes are injected through the same event contract the
 * Rust backend uses.
 */
function installTauriMock() {
  const callbacks = new Map();
  const listeners = new Map();
  const invokes = [];
  const sessions = new Map();
  let nextCallbackId = 1;
  let nextSessionId = 1;

  const workspace = {
    id: "/mock/workspace",
    name: "workspace",
    path: "/mock/workspace",
    isGit: true,
    gitBranch: "main",
    gitRoot: "/mock/workspace",
    addedAt: Date.now(),
    lastOpenedAt: Date.now(),
    ignore: [],
    available: true,
  };

  const settings = {
    theme: "ink",
    language: "en",
    codeFontSize: 13,
    codeFontFamily: "jetbrains",
    docFontSize: 16,
    wordWrap: true,
    lineNumbers: true,
    docWidth: "wide",
    showOutline: false,
    sidebarWidth: 288,
    outlineWidth: 260,
    ignorePatterns: [],
    showIgnored: false,
    reduceMotion: false,
    terminalHeight: 260,
  };

  const persisted = {
    settings: settings,
    workspaces: [workspace],
    session: {
      activeWorkspaceId: workspace.id,
      tabs: [],
      activeTabByWorkspace: {},
      expanded: {},
      reading: {},
      sidebarView: "files",
      sidebarOpen: true,
      outlineOpen: false,
      terminalOpen: true,
    },
  };

  function registerCallback(callback, once) {
    const id = nextCallbackId++;
    callbacks.set(id, function (data) {
      if (once) callbacks.delete(id);
      if (typeof callback === "function") callback(data);
    });
    return id;
  }

  function unregisterCallback(id) {
    callbacks.delete(id);
  }

  function emit(event, payload) {
    const ids = listeners.get(event) || [];
    for (const id of ids.slice()) {
      const callback = callbacks.get(id);
      if (callback) callback({ event: event, id: id, payload: payload });
    }
  }

  function gitInfo() {
    return {
      root: workspace.path,
      branch: "main",
      upstream: null,
      ahead: 0,
      behind: 0,
      dirty: false,
      head: "0000000000000000000000000000000000000000",
      headShort: "0000000",
      remote: null,
    };
  }

  async function invoke(cmd, args) {
    const a = args || {};
    invokes.push({ cmd: cmd, args: a });
    switch (cmd) {
      case "state_load":
        return persisted;
      case "state_save":
        return undefined;
      case "workspace_open":
        return workspace;
      case "workspace_close":
        return undefined;
      case "set_app_language":
        return undefined;
      case "git_info":
        return gitInfo();
      case "git_status":
        return [];
      case "git_status_and_info":
        return { info: gitInfo(), status: [] };
      case "fs_list_dir":
        return [];
      case "fs_file_index":
        return [];
      case "search_text":
        return { hits: [], truncated: false, filesScanned: 0 };
      case "terminal_create": {
        const id = "mock-pty-" + nextSessionId;
        nextSessionId += 1;
        sessions.set(id, { cwd: a.cwd || null, cols: a.cols, rows: a.rows });
        return {
          id: id,
          shell: "/bin/zsh",
          cwd: a.cwd || workspace.path,
          cols: a.cols,
          rows: a.rows,
        };
      }
      case "terminal_write":
        return undefined;
      case "terminal_resize":
        return undefined;
      case "terminal_close":
        sessions.delete(a.id);
        return undefined;
      case "plugin:event|listen": {
        if (!listeners.has(a.event)) listeners.set(a.event, []);
        listeners.get(a.event).push(a.handler);
        return a.handler;
      }
      case "plugin:event|unlisten": {
        const ids = listeners.get(a.event) || [];
        const index = ids.indexOf(a.eventId);
        if (index >= 0) ids.splice(index, 1);
        unregisterCallback(a.eventId);
        return undefined;
      }
      default:
        return undefined;
    }
  }

  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { windowLabel: "main", label: "main" },
    },
    plugins: {},
    invoke: invoke,
    transformCallback: registerCallback,
    unregisterCallback: unregisterCallback,
    convertFileSrc: function (path) {
      return "lume://localhost" + path;
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: function (_event, id) {
      unregisterCallback(id);
    },
  };
  window.__lumeTerminalMock = {
    calls: function () {
      return invokes.slice();
    },
    sessions: function () {
      return Array.from(sessions.entries()).map(function (entry) {
        return { id: entry[0], cwd: entry[1].cwd, cols: entry[1].cols, rows: entry[1].rows };
      });
    },
    emit: emit,
    emitOutput: function (id, text) {
      const bytes = new TextEncoder().encode(text);
      let binary = "";
      for (let index = 0; index < bytes.length; index += 1) {
        binary += String.fromCharCode(bytes[index]);
      }
      emit("lume://terminal-output", { id: id, data: btoa(binary) });
    },
    emitExit: function (id, code) {
      emit("lume://terminal-exit", { id: id, code: code });
    },
  };
}

const ptyContext = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
});
await ptyContext.addInitScript(installTauriMock);
const ptyPage = await ptyContext.newPage();
ptyPage.on("pageerror", (error) => errors.push("pty: " + String(error)));
ptyPage.on("console", (message) => {
  if (message.type() === "error") errors.push("pty: " + message.text());
});

const ptySteps = [];
async function ptyStep(name, fn) {
  try {
    await fn();
    ptySteps.push({ name: name, ok: true });
    console.log("PASS pty: " + name);
  } catch (error) {
    const line = String(error).split("\n")[0];
    ptySteps.push({ name: name, ok: false, error: line });
    console.log("FAIL pty: " + name + " :: " + line);
  }
}


async function ptyCalls(command) {
  return ptyPage.evaluate((cmd) => {
    const calls = window.__lumeTerminalMock.calls();
    return calls.filter((call) => call.cmd === cmd);
  }, command);
}

async function ptySessions() {
  return ptyPage.evaluate(() => window.__lumeTerminalMock.sessions());
}

async function waitForActiveOutput(expected) {
  await ptyPage.waitForFunction(
    (text) => {
      const active = document.querySelector(".terminal-session.is-active .xterm-rows");
      return Boolean(active && active.textContent && active.textContent.includes(text));
    },
    expected,
    { timeout: 5000 },
  );
}

async function waitForSessionCount(count) {
  await ptyPage.waitForFunction(
    (expected) => {
      const root = document.querySelector(".terminal-root");
      return root && root.getAttribute("data-session-count") === String(expected);
    },
    count,
    { timeout: 5000 },
  );
}

async function waitForCallCount(command, count) {
  await ptyPage.waitForFunction(
    (payload) => {
      return (
        window.__lumeTerminalMock
          .calls()
          .filter((call) => call.cmd === payload[0]).length >= payload[1]
      );
    },
    [command, count],
    { timeout: 6000 },
  );
}

await gotoApp(ptyPage, base + "/");

await ptyStep("drawer restores with one live session", async () => {
  await ptyPage.waitForSelector(".terminal-root", { timeout: 8000 });
  await waitForSessionCount(1);
  await ptyPage.waitForSelector(".terminal-session .xterm", { timeout: 8000 });
  // data-session-count is optimistic (TerminalPanel seeds the "terminal-1" tab
  // before any PTY exists) and the xterm node is mounted before startSession()
  // awaits document.fonts.ready plus one frame and only then calls
  // terminal_create. Reading the call right after the node raced that create;
  // wait for the IPC call itself, as the "New tab" step below already does.
  await waitForCallCount("terminal_create", 1);
  const creates = await ptyCalls("terminal_create");
  if (creates.length !== 1) throw new Error("expected 1 terminal_create, got " + creates.length);
  const tabs = await ptyPage.locator(".terminal-tab").allInnerTexts();
  if (tabs.length !== 1 || !tabs[0].includes("Terminal 1")) {
    throw new Error("unexpected tabs: " + JSON.stringify(tabs));
  }
  const visible = await ptyPage.evaluate(() => {
    const root = document.querySelector(".terminal-root");
    return root?.getAttribute("data-panel-visible");
  });
  if (visible !== "true") throw new Error("drawer is not visible after restore");
});

await ptyStep("PTY output is written into the active xterm", async () => {
  const sessions = await ptySessions();
  await ptyPage.evaluate(
    (id) => window.__lumeTerminalMock.emitOutput(id, "hello from pty\r\n"),
    sessions[0].id,
  );
  await waitForActiveOutput("hello from pty");
});

await ptyStep("typing sends terminal_write to the active PTY", async () => {
  await ptyPage.locator(".terminal-session.is-active .terminal-host").click();
  await ptyPage.keyboard.type("echo hi");
  let writes;
  await until(async () => {
    writes = await ptyCalls("terminal_write");
    if (writes.length === 0) throw new Error("no terminal_write calls");
  });
});

await ptyStep("New tab creates a second independent session", async () => {
  await ptyPage.locator('.terminal-root button[aria-label="New terminal"]').click();
  await waitForSessionCount(2);
  await ptyPage.waitForSelector(".terminal-session .xterm >> nth=1", { timeout: 8000 });
  await waitForCallCount("terminal_create", 2);
  const creates = await ptyCalls("terminal_create");
  if (creates.length !== 2) throw new Error("expected 2 terminal_create, got " + creates.length);
  const tabs = await ptyPage.locator(".terminal-tab").allInnerTexts();
  if (tabs.length !== 2 || !tabs[1].includes("Terminal 2")) {
    throw new Error("unexpected tabs: " + JSON.stringify(tabs));
  }
  const sessions = await ptySessions();
  await ptyPage.evaluate(
    (id) => window.__lumeTerminalMock.emitOutput(id, "second session output\r\n"),
    sessions[1].id,
  );
  await waitForActiveOutput("second session output");
  const firstOutput = await ptyPage.evaluate(() => {
    const first = document.querySelector('.terminal-session[data-session="terminal-1"] .xterm-rows');
    return first ? first.textContent : "";
  });
  if (!firstOutput || !firstOutput.includes("hello from pty")) {
    throw new Error("inactive first session lost its scrollback");
  }
  await ptyPage.mouse.move(720, 420);
  await frames(ptyPage);
  await shot(ptyPage, { path: shots + "/terminal-tabs-ink.png" });
});

await ptyStep("switching tabs keeps every xterm mounted", async () => {
  await ptyPage.locator(".terminal-tab__select").first().click();
  await waitForActiveOutput("hello from pty");
  const xterms = await ptyPage.locator(".terminal-session .xterm").count();
  if (xterms !== 2) throw new Error("expected 2 mounted xterms, got " + xterms);
});

await ptyStep("hiding the drawer keeps both shells alive", async () => {
  await ptyPage.locator(".terminal-root button[data-terminal-hide]").click();
  await ptyPage.waitForFunction(
    () => {
      const section = document.querySelector(".app-terminal");
      return Boolean(section) && getComputedStyle(section).display === "none";
    },
    undefined,
    { timeout: 4000 },
  );
  const sessions = await ptySessions();
  if (sessions.length !== 2) throw new Error("sessions were destroyed on hide: " + sessions.length);
  const closes = await ptyCalls("terminal_close");
  if (closes.length !== 0) throw new Error("hide called terminal_close " + closes.length + " times");
  const xterms = await ptyPage.locator(".terminal-session .xterm").count();
  if (xterms !== 2) throw new Error("xterm instances were disposed on hide");
  await ptyPage.evaluate(
    (id) => window.__lumeTerminalMock.emitOutput(id, "written while hidden\r\n"),
    sessions[0].id,
  );
});

await ptyStep("Meta+J reopens and flushes output written while hidden", async () => {
  await ptyPage.keyboard.press("Meta+J");
  await ptyPage.waitForFunction(
    () => {
      const section = document.querySelector(".app-terminal");
      return Boolean(section) && getComputedStyle(section).display !== "none";
    },
    undefined,
    { timeout: 4000 },
  );
  await waitForActiveOutput("written while hidden");
  const creates = await ptyCalls("terminal_create");
  if (creates.length !== 2) throw new Error("reopen spawned a new shell: " + creates.length);
});

await ptyStep("closing one tab kills only that shell", async () => {
  const sessions = await ptySessions();
  const secondId = sessions[1] ? sessions[1].id : null;
  await ptyPage.locator(".terminal-tab__close").nth(1).click();
  await waitForSessionCount(1);
  await waitForCallCount("terminal_close", 1);
  const closes = await ptyCalls("terminal_close");
  if (closes.length !== 1) throw new Error("expected 1 terminal_close, got " + closes.length);
  if (closes[0].args.id !== secondId) throw new Error("wrong session closed: " + closes[0].args.id);
  const remaining = await ptySessions();
  if (remaining.length !== 1 || remaining[0].id === secondId) {
    throw new Error("remaining session is wrong: " + JSON.stringify(remaining));
  }
  const tabs = await ptyPage.locator(".terminal-tab").allInnerTexts();
  if (tabs.length !== 1 || !tabs[0].includes("Terminal 1")) {
    throw new Error("neighbour tab did not become active: " + JSON.stringify(tabs));
  }
});

await ptyStep("closing the last tab shows the empty state", async () => {
  await ptyPage.locator(".terminal-tab__close").first().click();
  await waitForSessionCount(0);
  await waitForCallCount("terminal_close", 2);
  const empty = await ptyPage.locator(".terminal-empty").innerText();
  if (!/No terminal sessions/i.test(empty)) throw new Error("empty state copy missing: " + empty);
  const closes = await ptyCalls("terminal_close");
  if (closes.length !== 2) throw new Error("expected 2 terminal_close calls, got " + closes.length);
  await ptyPage.mouse.move(720, 420);
  await frames(ptyPage);
  await shot(ptyPage, { path: shots + "/terminal-empty-ink.png" });
  await ptyPage.locator(".terminal-empty button").click();
  await waitForSessionCount(1);
  await waitForCallCount("terminal_create", 3);
  const tabs = await ptyPage.locator(".terminal-tab").allInnerTexts();
  if (!tabs[0] || !tabs[0].includes("Terminal 3")) {
    throw new Error("new session after empty state is wrong: " + JSON.stringify(tabs));
  }
});

await ptyStep("resizing the window forwards terminal_resize", async () => {
  const before = (await ptyCalls("terminal_resize")).length;
  await ptyPage.setViewportSize({ width: 1200, height: 820 });
  await waitForCallCount("terminal_resize", before + 1);
  const after = (await ptyCalls("terminal_resize")).length;
  if (after <= before) throw new Error("no terminal_resize after viewport change");
  await ptyPage.setViewportSize({ width: 1440, height: 900 });
  await waitForCallCount("terminal_resize", after + 1);
});

await ptyStep("exit event shows the banner and restart respawns", async () => {
  const sessions = await ptySessions();
  await ptyPage.evaluate(
    (id) => window.__lumeTerminalMock.emitExit(id, 0),
    sessions[0].id,
  );
  const banner = ptyPage.locator(".terminal-banner");
  await banner.waitFor({ timeout: 4000 });
  const text = await banner.innerText();
  if (!/Process exited/i.test(text) || !/Exit code 0/i.test(text)) {
    throw new Error("exit banner copy missing: " + JSON.stringify(text));
  }
  const before = (await ptyCalls("terminal_create")).length;
  await banner.locator("button").click();
  await waitForCallCount("terminal_create", before + 1);
  await ptyPage.locator(".terminal-banner").waitFor({ state: "detached", timeout: 4000 });
});

await ptyStep("a click with 1px jitter while output scrolls selects no text", async () => {
  // The drawer is already open; wait out any residual motion and make sure
  // the text grid (not the viewer sliding behind it) is under the pointer.
  await animationsDone(ptyPage);
  const point = await until(
    async () => {
      const found = await ptyPage.evaluate(() => {
        const host = document.querySelector(".terminal-session.is-active .terminal-host");
        if (!host) return null;
        const rect = host.getBoundingClientRect();
        const x = rect.left + Math.min(300, rect.width - 40);
        const y = rect.bottom - 30;
        const target = document.elementFromPoint(x, y);
        return target && target.closest && target.closest(".xterm-screen") ? { x, y } : null;
      });
      if (!found) throw new Error("terminal grid is not under the pointer yet");
      return found;
    },
    { timeout: 4000 },
  );
  const sessions = await ptySessions();
  // The restart above spawned a new PTY while the exited one is still in the
  // mock's map; the active terminal is listening to the newest session.
  const id = sessions[sessions.length - 1].id;
  const emit = (text) =>
    ptyPage.evaluate(([sessionId, data]) => window.__lumeTerminalMock.emitOutput(sessionId, data), [id, text]);
  const waitRow = async (expected) => {
    try {
      await waitForActiveOutput(expected);
    } catch (error) {
      const state = await ptyPage.evaluate(() => {
        const session = document.querySelector(".terminal-session.is-active");
        return {
          rows: session?.querySelector(".xterm-rows")?.textContent ?? null,
          overlay: session?.querySelector(".terminal-overlay")?.textContent ?? null,
          banner: session?.querySelector(".terminal-banner")?.textContent ?? null,
          status: session?.querySelector(".terminal-status")?.getAttribute("data-status") ?? null,
        };
      });
      throw new Error(
        "waiting for " + JSON.stringify(expected) + " failed: " + JSON.stringify(state) + " sessions=" + JSON.stringify(await ptySessions()),
      );
    }
  };
  await emit("$ seq 1 40\r\n" + Array.from({ length: 40 }, (_, i) => "output line " + (i + 1) + "\r\n").join(""));
  await waitRow("output line 40");
  await frames(ptyPage);
  await ptyPage.evaluate(() => {
    window.__lumeTerminalCopied = null;
    document.addEventListener("copy", (event) => {
      window.__lumeTerminalCopied = event.clipboardData ? event.clipboardData.getData("text/plain") : null;
    });
  });
  const copySelection = async () => {
    await ptyPage.evaluate(() => {
      window.__lumeTerminalCopied = null;
      document.execCommand("copy");
    });
    return ptyPage.evaluate(() => window.__lumeTerminalCopied);
  };

  // Put the mouse on the prompt line, press, and let the "command" keep
  // printing while the button is held: the grid scrolls under the pointer.
  // Without the click slop xterm records the press on one buffer row and a
  // 1px jitter on the row now under the pointer, selecting every line between.
  await ptyPage.mouse.move(point.x, point.y);
  await ptyPage.mouse.down();
  await emit(Array.from({ length: 40 }, (_, i) => "more output " + (i + 1) + "\r\n").join(""));
  await waitRow("more output 40");
  await frames(ptyPage);
  await ptyPage.mouse.move(point.x + 1, point.y + 1);
  await frames(ptyPage);
  const whilePressed = await ptyPage.locator(".terminal-session.is-active .xterm-selection > div").count();
  await ptyPage.mouse.up();
  await frames(ptyPage);
  const afterRelease = await ptyPage.locator(".terminal-session.is-active .xterm-selection > div").count();
  const copied = await copySelection();
  if (whilePressed !== 0 || afterRelease !== 0 || copied) {
    throw new Error(
      "jitter click during streaming selected text: rows " +
        whilePressed +
        "/" +
        afterRelease +
        ", copied " +
        JSON.stringify((copied || "").slice(0, 80)),
    );
  }

  // A real drag still selects; only sub-slop moves are swallowed.
  const rows = await ptyPage.evaluate(() => {
    const divs = Array.from(document.querySelectorAll(".terminal-session.is-active .xterm-rows > div"));
    const box = (needle) => {
      const div = divs.find((node) => (node.textContent || "").includes(needle));
      if (!div) return null;
      const rect = div.getBoundingClientRect();
      return { left: rect.left, y: rect.top + rect.height / 2 };
    };
    return { from: box("more output 38"), to: box("more output 40") };
  });
  if (!rows.from || !rows.to) throw new Error("streamed rows not found for drag check");
  await ptyPage.mouse.move(rows.from.left + 2, rows.from.y);
  await ptyPage.mouse.down();
  await ptyPage.mouse.move(rows.to.left + 200, rows.to.y, { steps: 6 });
  await ptyPage.mouse.up();
  await frames(ptyPage);
  const dragged = await copySelection();
  if (!dragged || !dragged.includes("more output 38") || !dragged.includes("more output 40")) {
    throw new Error("real drag no longer selects the output: " + JSON.stringify((dragged || "").slice(0, 80)));
  }

  // Double-click still selects a word.
  await ptyPage.mouse.dblclick(rows.from.left + 60, rows.from.y);
  await frames(ptyPage);
  const word = await copySelection();
  if (word !== "output") throw new Error("double-click word selection broke: " + JSON.stringify(word));
});

await ptyStep("terminal find follows new output and drops stale matches on Clear", async () => {
  const sessions = await ptySessions();
  const id = sessions[sessions.length - 1].id;
  const emit = (text) =>
    ptyPage.evaluate(([sessionId, data]) => window.__lumeTerminalMock.emitOutput(sessionId, data), [id, text]);
  const count = () => ptyPage.locator(".cm-search-count").innerText();
  const selectedRows = () =>
    ptyPage.evaluate(
      () =>
        Array.from(document.querySelectorAll(".terminal-session.is-active .xterm-selection > div")).filter(
          (node) => node.getBoundingClientRect().height > 0,
        ).length,
    );
  await emit("search alpha here\r\nsearch beta here\r\n");
  await waitForActiveOutput("search beta here");
  await frames(ptyPage);
  // The real (PTY) toolbar exposes Find, not only Cmd+F.
  const findButton = ptyPage.locator('.terminal-root button[aria-label="Find"]');
  if ((await findButton.count()) !== 1) throw new Error("terminal toolbar has no Find button");
  await findButton.click();
  await ptyPage.waitForSelector(".lm-find__input", { timeout: 3000 });
  await ptyPage.locator(".lm-find__input").fill("search");
  await until(async () => {
    const text = await count();
    if (text !== "1/2") throw new Error("find count did not settle to 1/2: " + text);
    if ((await selectedRows()) === 0) throw new Error("first match is not highlighted");
  });
  await ptyPage.keyboard.press("Enter");
  await until(async () => {
    const text = await count();
    if (text !== "2/2") throw new Error("Enter did not step to the second match: " + text);
  });
  // New output arrives while the card is open: count and current match follow it.
  await emit("search gamma here\r\n");
  await until(
    async () => {
      const text = await count();
      if (text !== "2/3") throw new Error("find did not follow new output: " + text);
      if ((await selectedRows()) === 0) throw new Error("current match lost its highlight on new output");
    },
    { timeout: 4000 },
  );
  // Clear drops the buffer: matches, count and highlight must go with it.
  await ptyPage.locator('.terminal-root button[aria-label="Clear"]').click();
  await until(
    async () => {
      const text = await count();
      if (text !== "No matches") throw new Error("find kept stale matches after Clear: " + text);
      if ((await selectedRows()) !== 0) throw new Error("old match highlight survived Clear");
    },
    { timeout: 4000 },
  );
  await ptyPage.locator(".lm-find__input").fill("");
  await frames(ptyPage);
  await ptyPage.locator('.lm-find__btn[aria-label="Close"]').click();
  await ptyPage.waitForSelector(".lm-find__input", { state: "detached", timeout: 2000 });
});

await ptyStep("Clear forgets the old selection before find seeds from it", async () => {
  const sessions = await ptySessions();
  const id = sessions[sessions.length - 1].id;
  await ptyPage.evaluate(([sessionId, data]) => window.__lumeTerminalMock.emitOutput(sessionId, data), [
    id,
    "copy me now\r\nsecond row\r\n",
  ]);
  await waitForActiveOutput("copy me now");
  await frames(ptyPage);
  const row = await ptyPage.evaluate(() => {
    const div = Array.from(document.querySelectorAll(".terminal-session.is-active .xterm-rows > div")).find((node) =>
      (node.textContent || "").includes("copy me now"),
    );
    if (!div) return null;
    const rect = div.getBoundingClientRect();
    return { left: rect.left, y: rect.top + rect.height / 2 };
  });
  if (!row) throw new Error("row to select not found");
  await ptyPage.mouse.move(row.left + 2, row.y);
  await ptyPage.mouse.down();
  await ptyPage.mouse.move(row.left + 70, row.y, { steps: 5 });
  await ptyPage.mouse.up();
  await frames(ptyPage);
  // Clear while a single-line selection exists. The toolbar action must hand
  // keyboard focus back to the shell (WebKit leaves it on <body> otherwise).
  await ptyPage.locator('.terminal-root button[aria-label="Clear"]').click();
  await frames(ptyPage);
  await until(async () => {
    const focused = await ptyPage.evaluate(() => document.activeElement?.className || document.activeElement?.tagName || "");
    if (!focused.includes("xterm-helper-textarea")) throw new Error("Clear left keyboard focus outside the terminal: " + focused);
  });
  // Meta+F is pressed with the terminal focused and must not seed from the
  // selection that Clear just dropped.
  await ptyPage.keyboard.press("Meta+f");
  await ptyPage.waitForSelector(".lm-find__input", { timeout: 3000 });
  const seeded = await ptyPage.locator(".lm-find__input").inputValue();
  if (seeded !== "") throw new Error("find was seeded from a selection cleared with the buffer: " + JSON.stringify(seeded));
  await ptyPage.keyboard.press("Escape");
  await ptyPage.waitForSelector(".lm-find__input", { state: "detached", timeout: 2000 });
});

await ptyStep("Meta+A selects the whole terminal buffer", async () => {
  const sessions = await ptySessions();
  const id = sessions[sessions.length - 1].id;
  let text = "";
  for (let i = 1; i <= 30; i += 1) text += "select all row " + i + "\r\n";
  await ptyPage.evaluate(([sessionId, data]) => window.__lumeTerminalMock.emitOutput(sessionId, data), [id, text]);
  await waitForActiveOutput("select all row 30");
  await frames(ptyPage);
  await ptyPage.evaluate(() => {
    window.__lumeTerminalCopied = null;
    document.addEventListener("copy", (event) => {
      window.__lumeTerminalCopied = event.clipboardData ? event.clipboardData.getData("text/plain") : null;
    });
  });
  // Focus the terminal on a text row, then Cmd+A.
  await ptyPage.locator(".terminal-session.is-active .terminal-host").click({ position: { x: 300, y: 100 } });
  await ptyPage.keyboard.press("Meta+a");
  await frames(ptyPage);
  const selected = await ptyPage.locator(".terminal-session.is-active .xterm-selection > div").count();
  if (selected === 0) throw new Error("Meta+A did not highlight the terminal buffer");
  await ptyPage.evaluate(() => {
    window.__lumeTerminalCopied = null;
    document.execCommand("copy");
  });
  const copied = await ptyPage.evaluate(() => window.__lumeTerminalCopied);
  if (!copied || !copied.includes("select all row 1") || !copied.includes("select all row 30")) {
    throw new Error("Meta+A selection is incomplete: " + JSON.stringify((copied || "").slice(0, 80)) + " len " + (copied || "").length);
  }
});

await ptyStep("the active terminal tab scrolls into view when the strip overflows", async () => {
  const tabInfo = () =>
    ptyPage.evaluate(() => {
      const strip = document.querySelector(".terminal-tabs");
      const tab = document.querySelector(".terminal-tab.is-active");
      if (!strip || !tab) return null;
      const view = strip.getBoundingClientRect();
      const rect = tab.getBoundingClientRect();
      return {
        tabs: document.querySelectorAll(".terminal-tab").length,
        scrollLeft: Math.round(strip.scrollLeft),
        scrollWidth: strip.scrollWidth,
        clientWidth: strip.clientWidth,
        visible: rect.left >= view.left - 1 && rect.right <= view.right + 1,
        label: tab.textContent,
      };
    });
  for (let count = 2; count <= 11; count += 1) {
    await ptyPage.locator('.terminal-root button[aria-label="New terminal"]').click();
    await until(async () => {
      const info = await tabInfo();
      if (!info || info.tabs !== count) throw new Error("tab " + count + " did not appear: " + JSON.stringify(info));
    });
  }
  await until(
    async () => {
      const info = await tabInfo();
      if (!info) throw new Error("tab strip missing");
      if (info.scrollWidth <= info.clientWidth) throw new Error("strip did not overflow: " + JSON.stringify(info));
      if (!info.visible) throw new Error("new active tab is off-screen: " + JSON.stringify(info));
    },
    { timeout: 4000 },
  );
  // Selecting the first tab scrolls it back into view too.
  const firstLabel = (await ptyPage.locator(".terminal-tab").first().innerText()).trim();
  await ptyPage.locator(".terminal-tab__select").first().click();
  await until(async () => {
    const info = await tabInfo();
    if (!info || !(info.label || "").includes(firstLabel)) throw new Error("first tab did not become active: " + JSON.stringify(info));
    if (!info.visible) throw new Error("selected tab is off-screen: " + JSON.stringify(info));
  });
});

await ptyStep("no PTY-suite console errors", async () => {
  const ptyErrors = errors.filter((entry) => entry.startsWith("pty: "));
  if (ptyErrors.length) throw new Error(ptyErrors.slice(0, 4).join(" | "));
});

await ptyContext.close();

const allResults = results.concat(ptySteps);
const failures = allResults.filter((entry) => !entry.ok);
console.log("");
console.log(
  "SUMMARY " +
    JSON.stringify(
      { total: allResults.length, failed: failures.length, results: allResults, errors: errors.slice(0, 8) },
      null,
      2,
    ),
);
await browser.close();
// Mock-suite page errors have no dedicated step, so they fail the run here.
process.exitCode = failures.length || errors.length ? 1 : 0;