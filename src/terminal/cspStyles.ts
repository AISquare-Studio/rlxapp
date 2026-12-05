/**
 * xterm.js writes some of its CSS into `<style>` elements it adds (the scrollbar's colours,
 * and all of the DOM renderer's, which draws when WebGL can't). The main window's CSP
 * (`style-src 'self'`, no 'unsafe-inline') blocks those. This mirrors each one into a
 * constructed stylesheet adopted by the document: CSSOM, which CSP doesn't govern.
 */
export function mirrorInlineStyles(root: HTMLElement): () => void {
  if (typeof CSSStyleSheet === "undefined" || !("adoptedStyleSheets" in document) || typeof MutationObserver === "undefined") {
    return () => undefined;
  }
  const sheets = new Map<HTMLStyleElement, CSSStyleSheet>();
  let owned = new Set<CSSStyleSheet>();
  const sync = () => {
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
  const observer = new MutationObserver(sync);
  observer.observe(root, { childList: true, subtree: true, characterData: true });
  sync();
  return () => {
    observer.disconnect();
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => !owned.has(s));
    owned = new Set();
  };
}
