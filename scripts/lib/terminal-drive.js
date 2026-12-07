// The terminal driver for scripts/mac-terminal-check.sh. The test build (cargo feature
// terminal-drive) evaluates this in its main webview (RLXAPP_TERMINAL_DRIVE,
// src-tauri/src/terminal/drive.rs) against a private tmux server (RLXAPP_TMUX_SOCKET). It drives
// the real UI with DOM events, leaves one note per step (the app's relay writes them to the
// script's file) and waits for the script's go-ahead between steps, so the script measures and
// shoots while nothing else happens.
//
// Steps: Developer › Terminals with no view open, then 1 view, then 10 views (the shown one
// focused, then not: F12), then keystroke latency, then the dark and light window shots.
//
// It changes nothing on this device: storage writes are no-ops for the run (the app keeps its
// settings in localStorage), so the theme is set for this run only.
(async () => {
  // Tauri's IPC, and the object the app's relay reads (src-tauri/src/terminal/drive.rs).
  const internals = window["__TAURI_INTERNALS__"];
  const invoke = (cmd, args) => internals.invoke(cmd, args);
  // The relay calls go(name) for each go-ahead: nothing here polls while the script measures.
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
  const note = async (line) => {
    drive.notes.push(line);
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // The next frame, or null when none comes soon: WebKit draws no frames for a covered window.
  const frame = () => Promise.race([new Promise((resolve) => requestAnimationFrame(() => resolve(performance.now()))), sleep(250).then(() => null)]);
  const until = async (what, find, ms = 20000) => {
    const end = performance.now() + ms;
    for (;;) {
      const found = find();
      if (found) return found;
      if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(50);
    }
  };
  const goAhead = (name) => (given.has(name) ? Promise.resolve() : new Promise((resolve) => waiting.set(name, resolve)));
  const byLabel = (label) => document.querySelector(`button[aria-label="${label}"]`);
  const byText = (selector, text) => [...document.querySelectorAll(selector)].find((el) => el.textContent.trim() === text);

  for (const method of ["setItem", "removeItem", "clear"]) Storage.prototype[method] = () => undefined;

  // What the shown view draws with, for the notes: a blank view in a shot says why here.
  const violations = [];
  document.addEventListener("securitypolicyviolation", (e) => violations.push(`${e.violatedDirective} ${e.blockedURI || e.sample || ""}`.trim()));
  const diagnose = () => {
    const view = document.querySelector('[data-testid="terminal-view"]:not([hidden])');
    const box = (el) => (el ? `${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}` : "none");
    const screen = view?.querySelector(".xterm-screen");
    const probe = document.createElement("canvas");
    return {
      view: box(view),
      screen: box(screen),
      canvases: [...(screen?.querySelectorAll("canvas") ?? [])].map((c) => `${c.className || "canvas"} ${c.width}x${c.height} ${box(c)}`),
      rows: view?.querySelector(".xterm-rows")?.textContent?.length ?? null,
      // Inline styles the DOM renderer set: how many took effect (the CSP blocks the attribute).
      styled: (() => {
        const els = [...(view?.querySelectorAll(".xterm-rows [style]") ?? [])];
        return `${els.filter((el) => el.style.length > 0).length}/${els.length}`;
      })(),
      webgl2: !!probe.getContext("webgl2"),
      inked: drive.inked ?? null,
      adopted: document.adoptedStyleSheets.length,
      violations: [...new Set(violations)].map((v) => `${v} ×${violations.filter((w) => w === v).length}`),
    };
  };

  const settings = async (mode) => {
    (await until("Settings", () => byLabel("Settings"))).click();
    (await until(`the ${mode} theme`, () => document.querySelector(`input[name="theme-mode"][value="${mode}"]`))).click();
    await until(`the ${mode} theme applied`, () => document.querySelector(`input[name="theme-mode"][value="${mode}"]`).checked);
  };
  const terminals = async () => {
    (await until("Developer", () => byLabel("Developer"))).click();
    (await until("the Terminals tab", () => byText("button, [role=tab]", "Terminals"))).click();
    const rows = await until("10 agents", () => {
      const found = [...document.querySelectorAll("button.terms__agent:not([disabled])")];
      return found.length >= 10 ? found : null;
    });
    // It opens and types into these: they must be the check's stand-ins (agent-1 to agent-10
    // on its private server), never anyone's real agents.
    const labels = rows.map((row) => row.querySelector(".terms__label")?.textContent ?? "");
    const strangers = labels.filter((label) => !/^agent-([1-9]|10)$/.test(label));
    if (strangers.length || labels.length !== 10) {
      throw new Error(`not the check's stand-in agents (${labels.join(", ")}): nothing opened or typed`);
    }
    return rows;
  };
  const shownView = () => document.querySelector('[data-testid="terminal-view"]:not([hidden])');
  const show = async (row) => {
    row.click();
    await until("the view's screen", () => {
      const view = shownView();
      return view && !view.querySelector(".term-view__note") && view.querySelector(".xterm-screen") ? view : null;
    });
    await sleep(300);
  };
  // Whether the window draws (a covered window draws nothing, so its idle CPU says less), then
  // the step is ready.
  const ready = async (step) => {
    await note(`window ${step} ${(await frame()) === null ? "covered" : "drawn"}`);
    await note(`ready ${step}`);
  };

  try {
    await settings("dark");
    let rows = await terminals();
    await ready("views-0");
    await goAhead("go-1");

    await show(rows[0]);
    await ready("views-1");
    await goAhead("go-10");

    for (const row of rows.slice(1, 10)) await show(row);
    await show(rows[0]);
    await note(`views ${document.querySelectorAll('[data-testid="terminal-view"]').length}`);
    await ready("views-10");
    await goAhead("go-unfocused");

    // F12: focus back to the app, the terminal still shown.
    shownView().querySelector("textarea").dispatchEvent(new KeyboardEvent("keydown", { key: "F12", code: "F12", bubbles: true, cancelable: true }));
    await sleep(300);
    await note(`focus ${document.activeElement === shownView() ? "frame" : "elsewhere"}`);
    await ready("views-10-unfocused");
    await goAhead("go-latency");

    // Keystroke latency: each key goes in through xterm.js's own input path (an input event on
    // its textarea, as typing makes), then onData, the app's write, tmux, the pane's tty, which
    // echoes it, and back. A second view of the same pane, the driver's own, sees the echo
    // when the shown view does: one control client feeds both from the same %output line.
    const agents = await invoke("terminal_agents");
    const first = agents.find((a) => a.label === rows[0].querySelector(".terms__label").textContent);
    let arrived = null;
    let next = 0;
    const pending = new Map();
    const channel = internals.transformCallback((raw) => {
      // Channel messages carry an index; deliver in order.
      if (!raw || typeof raw.index !== "number" || !("message" in raw)) return;
      pending.set(raw.index, raw.message);
      while (pending.has(next)) {
        const message = pending.get(next);
        pending.delete(next);
        next += 1;
        if (message.kind === "output" && arrived) arrived(performance.now());
      }
    });
    const probe = await invoke("terminal_open", { target: first.target, events: `__CHANNEL__:${channel}` });
    await sleep(500);
    const textarea = shownView().querySelector("textarea");
    textarea.focus();
    const samples = [];
    for (let i = 0; i < 60; i += 1) {
      const echo = new Promise((resolve) => (arrived = resolve));
      const t0 = performance.now();
      textarea.dispatchEvent(new InputEvent("input", { data: "x", inputType: "insertText", bubbles: true }));
      const t1 = await Promise.race([echo, sleep(3000).then(() => null)]);
      arrived = null;
      if (t1 === null) throw new Error(`no echo for key ${i}`);
      const t2 = await frame();
      samples.push([t1 - t0, t2 === null ? null : t2 - t0]);
      await sleep(40 + (i % 5) * 10);
    }
    // Whether WebGL draws: right after a key's echo, read the drawing buffer in the frames that
    // follow (a frame callback runs after xterm.js drew, before the buffer is shown and cleared).
    const drawn = [...shownView().querySelectorAll(".xterm-screen canvas")].find((c) => !c.classList.contains("xterm-link-layer"));
    const gl = drawn?.getContext("webgl2");
    if (gl) {
      const px = new Uint8Array(drawn.width * drawn.height * 4);
      const inked = () => {
        gl.readPixels(0, 0, drawn.width, drawn.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let n = 0;
        for (let i = 0; i < px.length; i += 16) if (Math.abs(px[i] - px[0]) + Math.abs(px[i + 1] - px[1]) + Math.abs(px[i + 2] - px[2]) > 48) n += 1;
        return n;
      };
      const echo = new Promise((resolve) => (arrived = resolve));
      textarea.dispatchEvent(new InputEvent("input", { data: "x", inputType: "insertText", bubbles: true }));
      await Promise.race([echo, sleep(3000)]);
      arrived = null;
      const counts = [];
      for (let f = 0; f < 8; f += 1) counts.push(await Promise.race([new Promise((resolve) => requestAnimationFrame(() => resolve(inked()))), sleep(250).then(() => "no frame")]));
      drive.inked = counts;
    }
    // Ctrl+U erases the typed line, through the app's key handler.
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "u", code: "KeyU", ctrlKey: true, bubbles: true, cancelable: true }));
    await invoke("terminal_close", { view: probe });
    const stats = (xs) => {
      const s = [...xs].sort((a, b) => a - b);
      const at = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
      return { median: +at(0.5).toFixed(1), p95: +at(0.95).toFixed(1), max: +s[s.length - 1].toFixed(1) };
    };
    const frames = samples.map((s) => s[1]).filter((t) => t !== null);
    await note(`result latency ${JSON.stringify({ keys: samples.length, echo: stats(samples.map((s) => s[0])), frames: frames.length, frame: frames.length ? stats(frames) : null })}`);

    // The shots: each theme drawn with WebGL, then again with xterm.js's DOM renderer, its
    // fallback when WebGL is lost (forced here), so both paths are seen in the app.
    const shot = async (name) => {
      shownView().querySelector("textarea")?.blur();
      await sleep(300);
      await note(`diagnose ${name} ${JSON.stringify(diagnose())}`);
      await ready(`shot-${name}`);
      await goAhead(`go-after-${name}`);
    };
    const loseWebgl = async () => {
      const canvas = [...shownView().querySelectorAll(".xterm-screen canvas")].find((c) => !c.classList.contains("xterm-link-layer"));
      canvas?.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
      // xterm.js waits 3 s for the context to come back, then the app drops WebGL.
      await until("the DOM renderer", () => shownView().querySelector(".xterm-rows"), 10000);
      await sleep(300);
    };
    await shot("dark");
    await loseWebgl();
    await shot("dark-dom");

    await settings("light");
    rows = await terminals();
    await show(rows[0]);
    await shot("light");
    await loseWebgl();
    await shot("light-dom");
    await note("done");
  } catch (error) {
    await note(`error ${error && error.message ? error.message : String(error)}`);
  }
})();
