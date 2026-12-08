// A test helper: reads a bash script as the shell would split it, enough for the tests to check
// what each scripts/mac-*.sh runs, finds and ends (check-identity.test.mjs). Not a full parser:
// it knows quotes, $(…), ${…}, $((…)), [[ … ]], (( … )), comments, continued lines and the
// separators of a command list. No heredocs and no backticks in code: the scripts use neither,
// and the tests check that.

/**
 * Scans `text` as code. Returns the text with everything that isn't code structure blanked to
 * "_" (quoted text, ${…}, arithmetic, each $(…) as a whole, the inside of [[ … ]]), so its
 * separators are the shell's; the text of each $(…) at this level; and whether a quote or a
 * substitution was still open at the end (the command goes on to the next line).
 */
export function scan(text) {
  let i = 0;
  let open = false;
  const subs = [];
  const at = (s) => text.startsWith(s, i);
  const wordStart = () => i === 0 || /[\s;|&(){}]/.test(text[i - 1]);

  /** Code until `stop` (")" for a $(…)) at this level, or the end. */
  function code(stop, collect) {
    let out = "";
    let test = 0;
    let list = 0;
    while (i < text.length) {
      const c = text[i];
      if (stop && c === stop && !test && !list) return out;
      // name=( … ) and name+=( … ): an array's words, not a subshell.
      if ((c === "(" && text[i - 1] === "=") || (c === ")" && list)) {
        list += c === "(" ? 1 : -1;
        out += "_";
        i++;
        continue;
      }
      if (c === "\\") {
        out += "__".slice(0, Math.min(2, text.length - i));
        i += 2;
      } else if (c === "'") out += single();
      else if (c === '"') out += double(collect);
      else if (at("$((") || (at("((") && wordStart())) out += arith();
      else if (at("$(")) out += sub(collect);
      else if (at("${")) out += braced();
      else if (c === "#" && wordStart()) {
        while (i < text.length && text[i] !== "\n") {
          out += "#";
          i++;
        }
      } else if (at("[[") && wordStart()) {
        test++;
        out += "[[";
        i += 2;
      } else if (test && at("]]")) {
        test--;
        out += "]]";
        i += 2;
      } else {
        // Inside [[ … ]], && || ( ) < > are the test's own, not the command list's.
        out += test && "|&()<>".includes(c) ? "_" : c;
        i++;
      }
    }
    if (stop) open = true;
    return out;
  }
  function single() {
    let out = "'";
    i++;
    while (i < text.length && text[i] !== "'") {
      out += "_";
      i++;
    }
    if (i >= text.length) open = true;
    else {
      out += "'";
      i++;
    }
    return out;
  }
  function double(collect) {
    let out = '"';
    i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === "\\") {
        out += "__".slice(0, Math.min(2, text.length - i));
        i += 2;
      } else if (at("$((")) out += arith();
      else if (at("$(")) out += sub(collect);
      else if (at("${")) out += braced();
      else {
        out += text[i] === "$" ? "$" : "_";
        i++;
      }
    }
    if (i >= text.length) open = true;
    else {
      out += '"';
      i++;
    }
    return out;
  }
  /** A $(…): blanked here as a whole; its text kept for the commands in it. */
  function sub(collect) {
    const start = i;
    i += 2;
    code(")", false);
    if (collect) subs.push(text.slice(start + 2, i));
    if (i < text.length) i++;
    return "_".repeat(i - start);
  }
  function braced() {
    const start = i;
    let depth = 0;
    while (i < text.length) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}" && --depth === 0) break;
      i++;
    }
    if (i >= text.length) open = true;
    else i++;
    return "_".repeat(i - start);
  }
  function arith() {
    const start = i;
    let depth = 0;
    while (i < text.length) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")" && --depth === 0) break;
      i++;
    }
    if (i >= text.length) open = true;
    else i++;
    return "_".repeat(i - start);
  }

  const blanked = code(null, true);
  return { blanked, subs, open };
}

/**
 * The script's code, one entry per command line as the shell reads it: comment lines dropped,
 * a line continued by "\" or by an open quote or substitution joined to the next.
 * Each entry: [its first line's number, its text].
 */
export function codeLines(source) {
  const out = [];
  let held = null;
  source.split("\n").forEach((line, i) => {
    if (held === null && /^\s*(#|$)/.test(line)) return;
    if (held === null) held = { n: i + 1, text: line, continued: false };
    // "\" at the end continues the command: the next line joins it as more words. An open quote
    // or substitution goes on with the line break in it.
    else held.text += (held.continued ? " " : "\n") + line;
    held.continued = /\\$/.test(held.text);
    if (held.continued) held.text = held.text.slice(0, -1);
    else if (!scan(held.text).open) {
      out.push([held.n, held.text]);
      held = null;
    }
  });
  if (held) out.push([held.n, held.text]);
  return out;
}

const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "for", "esac", "in", "!", "time"]);

/** A simple command's words with what only wraps the command taken off: keywords, leading assignments, exec/env/… */
function unwrap(words) {
  let w = words;
  for (;;) {
    const [first] = w;
    if (first === undefined) return w;
    // case WORD in, and name=( … ): no command.
    if (first === "case" || /^[A-Za-z_][A-Za-z0-9_]*\+?=\(/.test(first)) return [];
    if (KEYWORDS.has(first)) w = w.slice(1);
    else if (/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(first) && w.length > 1) w = w.slice(1);
    else if (["exec", "nohup", "command", "builtin"].includes(first)) w = w.slice(1);
    else if (first === "with_timeout") w = w.slice(2);
    else if (first === "env") {
      w = w.slice(1);
      while (w.length > 0 && (/^-[iv]$/.test(w[0]) || w[0] === "-u" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) w = w.slice(w[0] === "-u" ? 2 : 1);
    } else return w;
  }
}

/**
 * Every simple command in a command line, nested $(…) ones included: its words (as written,
 * quotes kept), wrappers and leading assignments taken off. Redirections stay as words.
 */
export function commands(text) {
  const { blanked, subs } = scan(text);
  const out = [];
  let start = 0;
  for (let i = 0; i <= blanked.length; i++) {
    const c = blanked[i];
    const ends =
      i === blanked.length ||
      ";|(){}\n".includes(c) ||
      // & ends a command, but not in a redirection (2>&1, &>file).
      (c === "&" && blanked[i - 1] !== ">" && blanked[i - 1] !== "<" && blanked[i + 1] !== ">");
    if (!ends) continue;
    const words = [];
    const re = /[^\s#]\S*/g;
    const part = blanked.slice(start, i);
    for (let m = re.exec(part); m; m = re.exec(part)) words.push(text.slice(start + m.index, start + m.index + m[0].length));
    const command = unwrap(words);
    if (command.length > 0) out.push(command);
    start = i + 1;
  }
  for (const sub of subs) out.push(...commands(sub));
  return out;
}
