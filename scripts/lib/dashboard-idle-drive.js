// The driver for scripts/mac-dashboard-idle.sh. The test build (cargo feature terminal-drive)
// evaluates this in its main webview (RLXAPP_TERMINAL_DRIVE, src-tauri/src/terminal/drive.rs)
// against a private tmux server (RLXAPP_TMUX_SOCKET) and a dashboards store in a temp dir
// (RLXAPP_DASHBOARDS_DIR).
//
// It waits for the fleet sidebar, opens the dashboard "Main" from the sidebar as a person would,
// waits for its tiles, notes "ready idle", and then stays quiet while the script measures.
// Meanwhile it logs, with times, what the page saw (shown or hidden, focused or not), every
// IPC call the UI made, and each repaint of the tiles (a mutation batch under the grid). On the
// script's "report" go-ahead it notes that log.
//
// It changes nothing on this device: storage writes are no-ops for the run (the store is the
// script's temp dir).
(async () => {
  const given = new Set();
  const waiting = new Map();
  const drive = {
    notes: [],
    go(name) {
      given.add(name);
      waiting.get(name)?.();
    },
  };
  window["__rlxDrive"] = drive;
  const note = (line) => drive.notes.push(line);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const goAhead = (name) => (given.has(name) ? Promise.resolve() : new Promise((resolve) => waiting.set(name, resolve)));

  for (const method of ["setItem", "removeItem", "clear"]) Storage.prototype[method] = () => undefined;

  const log = [];
  const presence = () => (document.visibilityState === "hidden" ? "hidden" : document.hasFocus() ? "focused" : "background");
  const mark = (what) => log.push({ at: Date.now(), what, presence: presence() });
  document.addEventListener("visibilitychange", () => mark(`visibility ${document.visibilityState}`));
  window.addEventListener("focus", () => mark("focus"));
  window.addEventListener("blur", () => mark("blur"));

  // Tauri 2 sends each command as a fetch of ipc://localhost/<command>.
  const fetchOriginal = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const command = url.startsWith("ipc:") || url.includes("//ipc.localhost/") ? decodeURIComponent(url.split("/").pop() ?? "") : null;
    if (command) mark(`ipc ${command}`);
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

  try {
    await until("the fleet sidebar listed no agents", () => document.querySelector('button[data-testid="fleet-agent"]'));
    const main = await until("no dashboard Main in the sidebar", () =>
      [...document.querySelectorAll('ul[aria-labelledby="dashboards-head"] button')].find((b) => b.textContent?.trim() === "Main"),
    );
    main.click();
    const grid = await until("the dashboard's tiles never showed", () => document.querySelector('[data-testid="dash-grid"]') ?? document.querySelector(".dash-empty"));
    // Each repaint of a tile is one mutation batch under the grid.
    new MutationObserver(() => mark("repaint")).observe(grid, { subtree: true, childList: true, characterData: true });
    const tiles = grid.querySelectorAll(".widget").length;
    mark(`ready ${tiles} tiles`);
    note(`ready idle ${tiles}`);
    await goAhead("report");
    note(`result log ${JSON.stringify(log)}`);
    note("done");
  } catch (error) {
    note(`error ${error instanceof Error ? error.message : String(error)}`);
  }
})();
