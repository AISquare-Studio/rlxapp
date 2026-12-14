# deprecated/

The general-user rlx.app, kept but out of the build.

## Why

On 2026-12-05 the owner turned rlx.app into a developer app: a GUI clone of rlx's terminal app, with real embedded terminals (tmux now, rlxd later) and dashboards that agents build ([docs/architecture.md](../docs/architecture.md), its opening section). The app had been built for people who don't use a terminal. The owner's words:

> Don't delete all, we will just use the bits we require, mark the rest as deprecated for now, and if in the future we feel the need we can start from there instead of scratch.

So the code, tests, docs and screenshots that served only the general-user app live here, as they were at `rc/0.1.0` commit `50470ba`.

## What is here

Every file keeps its relative path: `src/core/pairing.ts` is now `deprecated/src/core/pairing.ts`.

**Moved whole** (`git mv`, so `git log --follow deprecated/<path>` shows its history):

- **Core:** `src/core/` accounts, routing, pending, pairing, gate, claudeMemory, customHtml and feeds, with their tests; the fake core's seed data (`src/core/fake/seed.ts`).
- **Agents and chat:** `src/accounts/`, `src/agents/`, `src/chat/` and the agents model (`src/state/agents.ts`).
- **Screens:** Agents, Approvals, Channel, Devices, Onboarding, Pairing and Pending, with their tests and the Claude Code memory switch's test.
- **Shell, brand and platform:** NeedsYou, SignOff, the widget host (`src/platform/widgetHost.ts`) and the preview's widget policy (`previewPolicy.ts`).
- **Widgets:** the Custom HTML tile (`AgentWidget.tsx`, `colorScheme.ts`), the Slack, Gmail and generic connector widgets (`ConnectorWidgets.tsx`, `manifest.ts`).
- **Engine fakes:** the host's Pending list, gate and pairing, routing and policy keys (`src/engine/fake/{pending,gate,routing,policy}.ts`).
- **Rust:** the widgets webview and its deny-all proxy (`src-tauri/src/widget_host/`), and the widget isolation probe that the `e2e` cargo feature built (`src-tauri/src/e2e/`).
- **Tests:** the native probe (`e2e/native/probe*.mjs`) and the browser specs for accounts, agents, claude-memory, pairing, pending, routing, widget isolation and the full gallery.
- **Docs:** the gallery's shots of these screens (`docs/gallery/`), and the full architecture draft before the pivot (`docs/architecture-general-user.md`).

**Split files.** Some kept files mixed both apps: the kept part stays at its path in `src/` (with its history), and the file's whole pre-pivot version is here at the same path. They are:

- `src/App.tsx`, `src/App.css` (rules only the deprecated screens matched), `src/main.tsx`;
- `src/core/types.ts` (the `Core` interface), `src/core/fake/FakeCore.ts`, `hosts.ts`, `hostStore.ts`, `src/core/device.ts`, `src/core/host.ts`, `src/core/widgets.ts`;
- `src/engine/types.ts` (the `Engine` interface: accounts, connector sign-in, Pending, the gate, routing, policy, space and service settings), `src/engine/demo.ts`, `runs.ts`, `hooks.ts`, `src/engine/adapter/native.ts`, `src/engine/fake/FakeEngine.ts`, `data.ts`, `widgetData.ts`;
- `src/platform/index.ts`, `src/state/model.ts`, `context.ts`, `AppProvider.tsx`;
- `src/shell/Shell.tsx`, `src/screens/Home.tsx`, `Settings.tsx`, `Runs.tsx`, `src/widgets/AskWidgetFlow.tsx`;
- their tests, and `src/repo.test.ts`, `src/test/fakeServices.ts`;
- `e2e/web/helpers.ts` and the kept browser specs as they were;
- `src-tauri/src/lib.rs`, `build.rs`, `Cargo.toml`, `capabilities/default.json`, and `.github/workflows/ci.yml` (the probe's steps, the `e2e` feature's lint and test, the Network.framework weak-link check).

## Out of every build

Nothing here is compiled, tested, linted or shipped: tsc includes only `src/` (and the node configs), vitest and oxlint exclude `deprecated/**`, the calm lint walks `src/` only, cargo builds `src-tauri/` alone, CI runs no step from here, and the bundle is what `index.html` reaches. `src/repo.test.ts` fails if anything in `src/`, `e2e/`, `scripts/`, CI, the web configs or `src-tauri/` (sources, `build.rs`, `Cargo.toml`, configs, capability) holds a path into `deprecated/` outside a comment: an import, an `include!`, a `#[path]`, a manifest or config path, an HTML `src` or `href`, a CSS `url()`, a script's command (in a shell script, any mention outside a comment counts, quoted or not). Only the exclusion globs in `vite.config.ts` and `.oxlintrc.json` may name it.

## The owner's stored data

The kept app reads and writes the same storage keys (`rlx.fake-host.v1` for the host, `rlx.device.v1` for this device), so the theme survives the update. It changes only the kept keys and writes everything else back as it found it: the agent's and owner's names, send modes, routing choices, the agents, onboarding, notifications and Developer mode, and the widgets of a deprecated kind (after the shown ones). Bringing a piece back finds its data where it left it.

## Bringing a piece back

1. Move it back to the same path: `git mv deprecated/src/screens/Pending.tsx src/screens/Pending.tsx`. Its relative imports resolve again.
2. Bring back what it needs. If that is a file here, move it too. If it is part of a split file, copy the part you need from the pre-pivot version here (for example the Pending parts of `deprecated/src/core/types.ts` and `deprecated/src/core/fake/FakeCore.ts`) into the kept file.
3. Bring back its tests the same way, and its CSS from `deprecated/src/App.css`.
   - **For the Rust widget host** (`src-tauri/src/widget_host/`, and the probe in `src-tauri/src/e2e/`), also restore from the pre-pivot `deprecated/src-tauri/` files: the tauri features `unstable` and `macos-proxy`, the `objc2-foundation` dependency and the `e2e` feature in `Cargo.toml`; the Network.framework weak link and the `widgets_*` (and `e2e_canary`) entries in `build.rs`'s `COMMANDS`; the `allow-widgets-*` grants in `capabilities/default.json`, with the permission list in `lib.rs`'s capability test; the scheme, state and handlers in `lib.rs`; and the probe's CI steps in `.github/workflows/ci.yml`.
4. Run `npm run typecheck`, `npm run lint`, `npm test` and `npm run e2e:web`; `src/repo.test.ts` tells you if anything still points here.
5. When nothing else uses the pre-pivot copy of a split file, delete it from here.

The general-user architecture, with the reasoning behind each piece, is [docs/architecture-general-user.md](docs/architecture-general-user.md).
