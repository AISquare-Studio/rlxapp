// The driver for scripts/mac-fleet-idle.sh. The test build (cargo feature terminal-drive)
// evaluates this in its main webview (RLXAPP_TERMINAL_DRIVE, src-tauri/src/terminal/drive.rs)
// against a private tmux server (RLXAPP_TMUX_SOCKET).
//
// It does nothing to the UI. It waits for the fleet sidebar to list the private server's agents,
// notes "ready idle", and then stays quiet while the script measures: the relay leaves the
// webview alone after a "ready" note. Meanwhile it logs, with times, what the page saw (the
// window shown or hidden, focused or not) and every fleet call the UI made (fleet_read with its
// request, fleet_watch, fleet_unwatch). On the script's "report" go-ahead it notes that log.
//
// It changes nothing on this device: storage writes are no-ops for the run.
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

  try {
    const end = performance.now() + 60000;
    while (!document.querySelector('button[data-testid="fleet-agent"]')) {
      if (performance.now() > end) throw new Error("the fleet sidebar listed no agents within 60 s");
      await sleep(100);
    }
    mark("ready");
    note(`ready idle ${Date.now()}`);
    await goAhead("report");
    note(`result log ${JSON.stringify(log)}`);
    note("done");
  } catch (error) {
    note(`error ${error instanceof Error ? error.message : String(error)}`);
  }
})();
