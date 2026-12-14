/**
 * xterm.js needs a real canvas; this stand-in keeps its seams for jsdom (the key handler, focus,
 * writes). Tests mock "@xterm/xterm" and its addons with these.
 */
export const created: FakeTerminal[] = [];

export class FakeTerminal {
  options: Record<string, unknown>;
  cols = 80;
  rows = 24;
  written = "";
  unicode = { activeVersion: "6" };
  parser = {
    registerCsiHandler: () => ({ dispose() {} }),
    registerDcsHandler: () => ({ dispose() {} }),
    registerOscHandler: () => ({ dispose() {} }),
  };
  textarea: HTMLTextAreaElement | null = null;
  constructor(options: Record<string, unknown>) {
    this.options = { ...options };
    created.push(this);
  }
  open(element: HTMLElement) {
    const textarea = document.createElement("textarea");
    textarea.setAttribute("aria-label", "Terminal input");
    element.appendChild(textarea);
    this.textarea = textarea;
  }
  loadAddon() {}
  attachCustomKeyEventHandler() {}
  onData() {
    return { dispose() {} };
  }
  onBinary() {
    return { dispose() {} };
  }
  focus() {
    this.textarea?.focus();
  }
  blur() {
    this.textarea?.blur();
  }
  write(data: string, done?: () => void) {
    this.written += data;
    done?.();
  }
  reset() {
    this.written = "";
  }
  resize(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
  }
  dispose() {}
}

export class FakeAddon {
  activate() {}
  onContextLoss() {}
  dispose() {}
}
