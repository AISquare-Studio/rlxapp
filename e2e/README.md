# Native end-to-end tests

These test the built app, not the web UI on Vite. (The widget isolation probe that also ran here measured the general-user app's widgets webview; both are kept in [deprecated/](../deprecated/README.md).)

**Screen checks** run on Windows and Linux: the built app under [tauri-driver](https://v2.tauri.app/develop/tests/webdriver/), with msedgedriver for WebView2 and WebKitWebDriver for WebKitGTK. One file per check in `e2e/native/checks/`: the main window, and the window chrome (no system title bar, the app's own minimize/maximize/close at the right end, maximize from that button on Windows, Linux's resize edges). macOS has no WebDriver for WKWebView, so `scripts/mac-native-check.sh` covers the window, second launch, menu, close, reopen and quit there (and asserts the app has no tray or login item: the tray belongs to the rlx service).

```sh
npm run e2e:build      # tauri build --debug --no-bundle, with the e2e config overlay
npm run e2e            # the screen checks (Windows/Linux)
xvfb-run --auto-servernum npm run e2e   # Linux without a display
```

The screen checks need `tauri-driver` on PATH (`cargo install tauri-driver --locked`). On Windows they also need an msedgedriver that matches the WebView2 runtime: put it on PATH or set `TAURI_NATIVE_DRIVER`. CI installs both.

On Windows, msedgedriver can't launch the app itself. It passes its debugging arguments through `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`, and WebView2 ignores that variable because the app (wry) always sets its own browser arguments. So the test build opens a WebView2 debugging port on 9222 in its own arguments: `npm run e2e:build` merges `src-tauri/tauri.e2e.conf.json` over the config, and a test keeps that overlay equal to the product window otherwise. The runner starts the app and attaches msedgedriver to it through tauri-driver (`ms:edgeOptions.debuggerAddress`), which is Microsoft's documented way to automate a running WebView2 app. Product builds never open the port.

Output: `e2e/screenshots/<os>-<check>--<shot>.png`, from the screen checks and `scripts/mac-native-check.sh`.

CI uploads them as the artifact `e2e-screenshots-<os>`. `scripts/screenshot-gallery.sh --run <run-id>` downloads those artifacts and builds the PR gallery.

## Adding a screen check

Add one file to `native/checks/`. Files run in name order, each against a fresh launch of the app:

```js
// native/checks/20-settings.mjs
export const name = "settings";

export async function run({ session, shot, shotElement, assert }) {
  const button = await session.waitFor('[data-testid="nav-settings"]');
  await session.execute("arguments[0].click()", [button]);
  await session.waitFor('[data-testid="settings-screen"]');
  assert.equal(await session.title(), "rlx");
  await shot("settings"); // → e2e/screenshots/<os>-settings--settings.png
}
```

`session` (`native/webdriver.mjs`) has `waitFor(css)`, `find(css)`, `execute(script, args)`, `evaluate(expression)` (which awaits a promise in the page, e.g. a Tauri `invoke`), `title()`, `screenshot()` and `elementScreenshot(element)`.
