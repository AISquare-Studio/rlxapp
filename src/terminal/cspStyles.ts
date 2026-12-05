/**
 * xterm.js writes some of its CSS inline, which the main window's CSP (`style-src 'self'`, no
 * 'unsafe-inline') blocks:
 * - `<style>` elements it adds (the scrollbar's colours, and all of the DOM renderer's, which
 *   draws when WebGL can't);
 * - `style` attributes its DOM renderer sets with `setAttribute` (24-bit colours, some widths).
 *
 * This applies both through CSSOM, which CSP doesn't govern: each `<style>` is mirrored into a
 * constructed stylesheet adopted by the document, and a `style` attribute that didn't apply is
 * set again as the element's `style.cssText`. Where nothing is blocked (no CSP, or tests),
 * attributes have applied already and are left alone.
 */
export function mirrorInlineStyles(root: HTMLElement): () => void {
  if (typeof CSSStyleSheet === "undefined" || !("adoptedStyleSheets" in document) || typeof MutationObserver === "undefined") {
    return () => undefined;
  }
  const sheets = new Map<HTMLStyleElement, CSSStyleSheet>();
  let owned = new Set<CSSStyleSheet>();
  const syncSheets = () => {
    for (const element of [...sheets.keys()]) if (!root.contains(element)) sheets.delete(element);
    for (const element of root.querySelectorAll("style")) {
      const sheet = sheets.get(element) ?? new CSSStyleSheet();
      sheets.set(element, sheet);
      try {
        sheet.replaceSync(element.textContent ?? "");
      } catch {
        // Not CSS a constructed sheet takes (an @import): left as it is.
      }
    }
    const others = document.adoptedStyleSheets.filter((s) => !owned.has(s));
    owned = new Set(sheets.values());
    document.adoptedStyleSheets = [...others, ...owned];
  };
  const applyAttribute = (element: Element) => {
    if (!(element instanceof HTMLElement)) return;
    const text = element.getAttribute("style");
    // Blocked: the attribute is there, but none of it reached the element's style.
    if (text && element.style.length === 0) element.style.cssText = text;
  };
  const observer = new MutationObserver((records) => {
    let styles = false;
    for (const record of records) {
      if (record.type === "attributes") {
        applyAttribute(record.target as Element);
        continue;
      }
      if (record.target instanceof HTMLStyleElement || record.target.parentNode instanceof HTMLStyleElement) styles = true;
      for (const node of [...record.addedNodes, ...record.removedNodes]) {
        if (node instanceof HTMLStyleElement) styles = true;
      }
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        applyAttribute(node);
        for (const child of node.querySelectorAll("[style]")) applyAttribute(child);
      }
    }
    if (styles) syncSheets();
  });
  observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["style"] });
  syncSheets();
  for (const element of root.querySelectorAll("[style]")) applyAttribute(element);
  return () => {
    observer.disconnect();
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => !owned.has(s));
    owned = new Set();
  };
}
