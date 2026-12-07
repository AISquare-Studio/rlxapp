/**
 * "Custom HTML widgets (advanced)": the opt-in for agent-written HTML widgets, which run in the
 * sandboxed widgets webview behind the deny-all proxy (architecture §5.3). Declarative widgets
 * (./widgetSpec.ts) are the default and need none of this.
 *
 * The setting is the host's (rlxd's settings API, through the Engine: `HostSettings.customHtml`)
 * and is off by default. Whether it can do anything on THIS device is the core's widget policy:
 * its eligibility and its measured residual (src-tauri/src/widget_host/proxy.rs):
 * - not eligible (macOS today: WebKit's DNS prefetch leaks; Linux: unmeasured): never here;
 * - eligible with a residual rlx can describe (macOS once task #36 lands: the local network and
 *   this Mac): only after the owner has read and confirmed its warning, which the host records;
 * - eligible with a residual rlx can't describe: never (fail closed);
 * - eligible with none (Windows behind the proxy): yes.
 */
import type { HostSettings } from "../engine/types.ts";
import type { WidgetPolicy } from "../platform/widgetHost.ts";

/** The host's setting: on or off, and the residuals whose warning the owner confirmed. */
export type CustomHtmlSetting = HostSettings["customHtml"];

export const CUSTOM_HTML_DEFAULT: CustomHtmlSetting = { on: false, acceptedResiduals: [] };

/**
 * Residuals an eligible device may have, each with the warning the owner must confirm (owner
 * decision, 2026-11-27). Plain words; no jargon.
 */
export const RESIDUAL_WARNINGS: Record<string, string> = {
  "local-network":
    "Custom HTML widgets can reach devices on your local network (link-local addresses) and services on this Mac, but can't reach the internet.",
};

/**
 * What a Custom HTML widget's sandbox can reach here, in plain words, from the policy's residual:
 * "no network" only where nothing measured gets past the proxy; with a residual, what it can
 * reach. `short` fits a one-line caption; `sentence` stands alone.
 */
export function sandboxReach(residual: string | null | undefined): { short: string; sentence: string } {
  if (!residual) return { short: "no network", sentence: "It has no network access." };
  if (residual === "local-network") {
    return { short: "no internet access; can reach devices on your local network and this Mac", sentence: RESIDUAL_WARNINGS[residual] ?? "" };
  }
  return { short: "no internet access", sentence: "It can't reach the internet." };
}

/** Why a device can't run them, in plain words, keyed by the residual that rules it out. */
const RESIDUAL_REASONS: Record<string, string> = {
  "dns-prefetch-leak": "On a Mac, a custom widget could still send data out through internet name lookups. Until rlx can block that, Macs use rlx's own widgets only.",
};

export type CustomHtmlStatus =
  /** The policy hasn't been read yet. */
  | { kind: "loading" }
  /** This device can't run them, whatever the setting says. `detail` is the core's own words. */
  | { kind: "unavailable"; reason: string; detail: string }
  /** It could, once the owner confirms the residual's warning. */
  | { kind: "needs-confirm"; residual: string; warning: string }
  /** It can; `warning` is the confirmed residual's, if any. */
  | { kind: "available"; warning?: string };

/** What this device could do with Custom HTML widgets, before the owner's setting. */
export function customHtmlStatus(policy: WidgetPolicy | null, setting: CustomHtmlSetting = CUSTOM_HTML_DEFAULT): CustomHtmlStatus {
  if (!policy) return { kind: "loading" };
  if (!policy.eligibility.eligible) {
    const plain = (policy.residual && RESIDUAL_REASONS[policy.residual]) ?? "This device can't run custom widgets yet. rlx draws its own widgets here.";
    return { kind: "unavailable", reason: plain, detail: policy.eligibility.reason };
  }
  if (!policy.agentWidgets.on) {
    return { kind: "unavailable", reason: "This build of rlx keeps custom widgets off.", detail: policy.agentWidgets.reason };
  }
  if (policy.residual === null) return { kind: "available" };
  const warning = RESIDUAL_WARNINGS[policy.residual];
  if (!warning) {
    return {
      kind: "unavailable",
      reason: "rlx can't describe what custom widgets could reach on this device, so they stay off.",
      detail: `unknown residual: ${policy.residual}`,
    };
  }
  return setting.acceptedResiduals.includes(policy.residual) ? { kind: "available", warning } : { kind: "needs-confirm", residual: policy.residual, warning };
}

/** Whether the HTML path is open here: the owner turned it on, and this device can run it. */
export function customHtmlOn(policy: WidgetPolicy | null, setting: CustomHtmlSetting | undefined): boolean {
  return Boolean(setting?.on) && customHtmlStatus(policy, setting).kind === "available";
}
