// The driver for scripts/mac-fleet-idle.sh. The test build (cargo feature terminal-drive)
// evaluates this in its main webview (RLXAPP_TERMINAL_DRIVE, src-tauri/src/terminal/drive.rs)
// against a private tmux server (RLXAPP_TMUX_SOCKET).
//
// It waits for the fleet sidebar to list the private server's agents. With the script's
// --view terminal (`window.__rlxDriveMode = "terminal"`) it then opens agent-1's view from the
// sidebar and gives its terminal focus, as a click in it does. It notes "ready idle", and then
// stays quiet while the script measures: the relay leaves the webview alone after a "ready" note.
//
// Meanwhile it logs, with times, what the page saw (the window shown or hidden, focused or not,
// and which of the view's parts holds focus: its terminal or its frame) and every fleet call the
// UI made (fleet_read with its request, fleet_watch, fleet_unwatch), and counts, a second at a
// time, the page's rendering work: the frames it asked for (requestAnimationFrame, one a frame),
// WebGL draw calls (xterm.js's renderer) and DOM updates (a mutation batch anywhere in the page).
// What WebKit draws on its own, such as a text field's caret, isn't the page's: the script's GPU
// process trace and WindowServer's CPU see that.
//
// Go-aheads `go-terminal-<n>` and `go-frame-<n>` move focus: to the shown view's terminal (as a
// click in it), or back to its frame (F12, the app's own key). Each notes `ready <go-ahead>` once
// focus is there. When the window shows again (the deck reopens its view) it gives focus back to
// whichever the last go-ahead chose, as a person whose terminal had focus would find it. On the
// script's "report" go-ahead it notes the log and the counts.
//
// It changes nothing on this device: storage writes are no-ops for the run.
(async () => {
  const given = new Set();
  const waiting = new Map();
  let onGo = () => undefined;
  const drive = {
    notes: [],
    go(name) {
      given.add(name);
      waiting.get(name)?.();
      onGo(name);
    },
  };
  window["__rlxDrive"] = drive;
  const note = (line) => drive.notes.push(line);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const goAhead = (name) => (given.has(name) ? Promise.resolve() : new Promise((resolve) => waiting.set(name, resolve)));
  const terminalMode = window["__rlxDriveMode"] === "terminal";

  for (const method of ["setItem", "removeItem", "clear"]) Storage.prototype[method] = () => undefined;

  const shownView = () => document.querySelector('[data-testid="terminal-view"]:not([hidden])');
  const holder = () => {
    const active = document.activeElement;
    if (active?.classList?.contains("xterm-helper-textarea")) return "terminal";
    if (active?.matches?.('[data-testid="terminal-view"]')) return "frame";
    return null;
  };
  const log = [];
  const presence = () => {
    if (document.visibilityState === "hidden") return "hidden";
    const held = holder();
    return `${document.hasFocus() ? "focused" : "background"}${held ? ` (${held})` : ""}`;
  };
  const mark = (what) => log.push({ at: Date.now(), what, presence: presence() });
  document.addEventListener("visibilitychange", () => mark(`visibility ${document.visibilityState}`));
  window.addEventListener("focus", () => mark("focus"));
  window.addEventListener("blur", () => mark("blur"));
  document.addEventListener("focusin", () => mark("focusin"), true);

  // The page's rendering work, a second at a time (epoch seconds → count).
  const counts = { frames: new Map(), draws: new Map(), mutations: new Map() };
  const bump = (map) => {
    const second = Math.floor(Date.now() / 1000);
    map.set(second, (map.get(second) ?? 0) + 1);
  };
  // A frame the page asked for: each requestAnimationFrame callback, once per frame however many
  // ran in it. Only the page's own requests: this asks for none.
  const raf = window.requestAnimationFrame.bind(window);
  let lastFrame = -1;
  window.requestAnimationFrame = (callback) =>
    raf((time) => {
      if (time !== lastFrame) {
        lastFrame = time;
        bump(counts.frames);
      }
      callback(time);
    });
  for (const proto of [window.WebGL2RenderingContext?.prototype, window.WebGLRenderingContext?.prototype]) {
    if (!proto) continue;
    for (const name of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) {
      const original = proto[name];
      if (typeof original !== "function") continue;
      proto[name] = function (...args) {
        bump(counts.draws);
        return original.apply(this, args);
      };
    }
  }
  new MutationObserver(() => bump(counts.mutations)).observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });

  // Tauri 2 sends each command as a fetch of ipc://localhost/<command> (its invoke can't be
  // wrapped: the property is read-only), so the fleet calls are counted there.
  const fetchOriginal = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const command = url.startsWith("ipc:") || url.includes("//ipc.localhost/") ? decodeURIComponent(url.split("/").pop() ?? "") : null;
    if (command === "fleet_read") {
      let request = {};
      try {
        request = JSON.parse(typeof init?.body === "string" ? init.body : "{}").request ?? {};
      } catch {
        request = { unreadable: true };
      }
      mark(`fleet_read ${JSON.stringify(request)}`);
    } else if (command === "fleet_watch" || command === "fleet_unwatch") mark(command);
    else if (command) mark(`ipc ${command}`);
    return fetchOriginal(input, init);
  };

  const until = async (what, find, ms = 60000) => {
    const end = performance.now() + ms;
    for (;;) {
      const found = find();
      if (found) return found;
      if (performance.now() > end) throw new Error(`${what} within ${ms / 1000} s`);
      await sleep(100);
    }
  };
  // The shown view, once it draws the pane (its screen in, no "Connecting…").
  const viewReady = () => until("agent-1's view never showed its screen", () => {
    const view = shownView();
    return view && !view.querySelector(".term-view__note") && view.querySelector(".xterm-screen") && view.querySelector("textarea") ? view : null;
  });
  // Focus where `want` says: the terminal (its textarea, as a click in it gives), or the view's
  // frame (F12 from the terminal, the app's own key; the frame directly if the terminal hadn't it).
  let want = "terminal";
  const place = async () => {
    const view = await viewReady();
    const textarea = view.querySelector("textarea");
    if (want === "terminal") textarea.focus();
    else if (document.activeElement === textarea) textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "F12", code: "F12", bubbles: true, cancelable: true }));
    else view.focus();
    await until(`focus on the view's ${want}`, () => holder() === want, 5000);
    mark(`placed ${want}`);
  };

  try {
    const rows = await until("the fleet sidebar listed no agents", () => {
      const found = [...document.querySelectorAll('button[data-testid="fleet-agent"]')];
      return found.length ? found : null;
    });
    if (terminalMode) {
      // The check's own stand-ins only: it opens and focuses agent-1's view, nobody's real agent.
      const first = rows.find((row) => row.querySelector(".fleet-row__name")?.textContent === "agent-1");
      const labels = rows.map((row) => row.querySelector(".fleet-row__name")?.textContent ?? "");
      if (!first || labels.some((l) => !/^agent-\d+$/.test(l))) throw new Error(`not the check's stand-in agents (${labels.join(", ")}): nothing opened`);
      first.click();
      await place();
      onGo = (name) => {
        const m = /^go-(terminal|frame)-[a-z0-9]+$/.exec(name);
        if (!m) return;
        want = m[1];
        place().then(
          () => note(`ready ${name}`),
          (error) => note(`error ${error instanceof Error ? error.message : String(error)}`),
        );
      };
      // Shown again, the deck reopens the view: focus goes back where the last go-ahead put it.
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") place().catch((error) => mark(`refocus failed: ${error instanceof Error ? error.message : String(error)}`));
      });
    }
    mark("ready");
    note(`ready idle ${terminalMode ? "agent-1's view, its terminal focused" : `${rows.length} agents, no view`}`);
    await goAhead("report");
    const pairs = (map) => [...map.entries()];
    note(`result log ${JSON.stringify(log)}`);
    note(`result counts ${JSON.stringify({ frames: pairs(counts.frames), draws: pairs(counts.draws), mutations: pairs(counts.mutations) })}`);
    note("done");
  } catch (error) {
    note(`error ${error instanceof Error ? error.message : String(error)}`);
  }
})();
