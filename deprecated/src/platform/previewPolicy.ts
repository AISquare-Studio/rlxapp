/**
 * The browser preview's widget policy. The app reads its policy from the Rust core
 * (`widgets_policy`); the preview has no core, so it mirrors the core's OS matrix
 * (src-tauri/src/widget_host/proxy.rs) for one OS row: this browser's OS, or the one named by
 * `?os=` in the URL (or `rlxPreviewOs`, which the browser checks set). `macos-local` previews
 * macOS once task #36 lands: eligible, with the local-network residual and its warning.
 *
 * In the preview, agent-written HTML renders inline in a sandboxed iframe (see ./index.ts).
 */
import type { WidgetPolicy } from "./widgetHost.ts";

export const PREVIEW_OSES = ["macos", "windows", "linux", "macos-local"] as const;
export type PreviewOs = (typeof PREVIEW_OSES)[number];

/** The Rust core's reasons, word for word (proxy.rs's MACOS_DNS_PREFETCH and LINUX_UNMEASURED). */
const MACOS_DNS_PREFETCH = "WebKit resolves dns-prefetch names outside the deny-all proxy (measured on macOS 26.7), so macOS gets declarative widgets only";
const LINUX_UNMEASURED = "the Linux proxy is unmeasured: nothing attaches a widgets webview there (WebKitGTK can't place one)";

const common = { widgetWebview: false, builtins: "main", agentWidgets: { on: true } } as const;

export const PREVIEW_POLICIES: Record<PreviewOs, WidgetPolicy> = {
  macos: { ...common, eligibility: { eligible: false, reason: MACOS_DNS_PREFETCH }, residual: "dns-prefetch-leak" },
  windows: { ...common, eligibility: { eligible: true }, residual: null },
  linux: { ...common, eligibility: { eligible: false, reason: LINUX_UNMEASURED }, residual: null },
  "macos-local": { ...common, eligibility: { eligible: true }, residual: "local-network" },
};

function isPreviewOs(value: unknown): value is PreviewOs {
  return typeof value === "string" && (PREVIEW_OSES as readonly string[]).includes(value);
}

/** The OS row the preview shows: the seed, then `?os=`, then this browser's OS. */
export function previewOs(): PreviewOs {
  const seeded = (globalThis as { rlxPreviewOs?: unknown }).rlxPreviewOs;
  if (isPreviewOs(seeded)) return seeded;
  const query = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("os");
  if (isPreviewOs(query)) return query;
  const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/Windows/i.test(agent)) return "windows";
  if (/Mac OS X|Macintosh/i.test(agent)) return "macos";
  return "linux";
}
