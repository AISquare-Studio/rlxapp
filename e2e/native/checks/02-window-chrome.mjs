// Window chrome (owner brief, remote and multi-device §2): on Windows and Linux the window has
// no system title bar (decorations off, src-tauri/src/chrome.rs) and the app draws minimize,
// maximize and close at the right end of its own bar. Maximize works from that button where a
// window manager handles it (Windows; Linux CI's xvfb has none, so there it's logged, not
// asserted). macOS's traffic lights over the bar: CI's window-only capture
// (scripts/mac-window-shot.sh) and scripts/mac-native-check.sh.

export const name = "window-chrome";

const windowCall = (command) => `window.__TAURI_INTERNALS__.invoke("plugin:window|${command}", { label: "main" })`;

export async function run({ session, shot, assert, os }) {
  assert.equal(await session.evaluate(windowCall("is_decorated")), false, "the window has no system title bar");

  const controls = await session.waitFor('[role="group"][aria-label="Window"]');
  const names = await session.execute(
    'return [...arguments[0].querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));',
    [controls],
  );
  assert.deepEqual(names, ["Minimize", "Maximize", "Close"], "the app's own window buttons, in order");

  // At the right end of the bar: the Close button's right edge is within 16 px of the window's.
  const gap = await session.execute(
    'const r = arguments[0].querySelector("[aria-label=Close]").getBoundingClientRect(); return window.innerWidth - r.right;',
    [controls],
  );
  assert.ok(gap >= 0 && gap < 16, `the window buttons sit at the bar's right end (${gap} px from the edge)`);
  const drag = await session.execute('return document.querySelectorAll("[data-tauri-drag-region]").length;');
  assert.ok(drag > 0, "the bar is a drag region");
  await shot("custom-title-bar");

  // Maximize, then restore, from the drawn button.
  const click = (label) => session.execute(`document.querySelector('[role="group"][aria-label="Window"] [aria-label="${label}"]').click();`);
  await click("Maximize");
  await new Promise((resolve) => setTimeout(resolve, 800));
  const maximized = await session.evaluate(windowCall("is_maximized"));
  if (os === "windows") {
    assert.equal(maximized, true, "Maximize maximizes the window");
    await session.waitFor('[role="group"][aria-label="Window"] [aria-label="Restore"]', 5_000);
    await shot("maximized");
    await click("Restore");
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(await session.evaluate(windowCall("is_maximized")), false, "Restore restores it");
  } else {
    console.log(`screens: window-chrome: is_maximized after Maximize = ${maximized} (no window manager under xvfb)`);
  }

  // Linux draws a 1 px frame (a compositor may give an undecorated window no shadow). The edges
  // resize through Tauri's own undecorated-window resizing, so the app draws no handles.
  const framed = await session.execute('return document.querySelector(".window").classList.contains("window--framed");');
  assert.equal(framed, os === "linux" && !maximized, "Linux draws its frame (not while maximized)");
}
