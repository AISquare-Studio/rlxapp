// A test helper: reads a bash script as the shell would split it, enough for the tests to check
// what each scripts/mac-*.sh runs (check-identity.test.mjs). Not a full parser: it knows quotes,
// $(…) (in ${…} and arithmetic too), ${…}, $((…)), [[ … ]], (( … )), comments, continued lines,
// case items, function definitions, redirections and the separators of a command list. It
// reports backticks and heredocs rather than reading them: the tests allow neither.

/**
 * Scans `text` as code. Returns the text with everything that isn't code structure blanked to
 * "_" (quoted text, ${…}, arithmetic, each $(…) as a whole, the inside of [[ … ]]), so its
 * separators are the shell's; the text of each $(…) at this level, those inside ${…} and
 * arithmetic included; whether a quote or a substitution was still open at the end (the command
 * goes on to the next line); and whether it holds a backtick or a heredoc.
 */
export function scan(text) {
  let i = 0;
  let open = false;
  let backticks = false;
  let heredocs = false;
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
      else if (c === "`") out += backtick();
      else if (at("$((") || (at("((") && wordStart())) out += arith(collect);
      else if (at("$(")) out += sub(collect);
      else if (at("${")) out += braced(collect, false);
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
        // << and <<-, not a here-string's <<<.
        if (!test && at("<<") && !at("<<<") && text[i - 1] !== "<") heredocs = true;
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
      } else if (text[i] === "`") out += backtick();
      else if (at("$((")) out += arith(collect);
      else if (at("$(")) out += sub(collect);
      else if (at("${")) out += braced(collect, true);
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
  /** A `…`: noted, and blanked to its closing backtick. */
  function backtick() {
    const start = i;
    backticks = true;
    i++;
    while (i < text.length && text[i] !== "`") i += text[i] === "\\" ? 2 : 1;
    if (i >= text.length) open = true;
    else i++;
    return "_".repeat(i - start);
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
  /** A ${…}: blanked as a whole; a $(…) in it is code all the same. */
  function braced(collect, quoted) {
    const start = i;
    let depth = 1;
    i += 2;
    while (i < text.length && depth > 0) {
      const c = text[i];
      if (c === "\\") i += 2;
      else if (c === '"') double(collect);
      // In "…", a ' inside ${…} is a plain character.
      else if (c === "'" && !quoted) single();
      else if (c === "`") backtick();
      else if (at("$((")) arith(collect);
      else if (at("$(")) sub(collect);
      else if (at("${")) braced(collect, quoted);
      else {
        if (c === "{") depth++;
        else if (c === "}") depth--;
        i++;
      }
    }
    if (depth > 0) open = true;
    return "_".repeat(Math.min(i, text.length) - start);
  }
  /** $((…)) and ((…)): blanked as a whole; a $(…) in it is code all the same. */
  function arith(collect) {
    const start = i;
    if (text[i] === "$") i++;
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (at("$(") && !at("$((")) sub(collect);
      else if (at("${")) braced(collect, false);
      else if (c === "`") backtick();
      else {
        if (c === "(") depth++;
        else if (c === ")") depth--;
        i++;
        if (depth === 0) break;
      }
    }
    if (depth > 0) open = true;
    return "_".repeat(Math.min(i, text.length) - start);
  }

  const blanked = code(null, true);
  return { blanked, subs, open, backticks, heredocs };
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

const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "time"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
// A redirection word: >file, 2>&1, &>file, <<<"$x", or a bare operator whose target is the next word.
const REDIRECTION = /^(\d*(>>?|<<?<?|>&|<&|<>)|&>>?)/;
const BARE_REDIRECTION = /^(\d*(>>?|<|<<<|>&|<&|<>)|&>>?)$/;

/** The state a script's command lines share: the case items being read, the functions defined. */
export function readState() {
  return { cases: 0, pattern: false, patternWords: 0, defined: new Set() };
}

/** A simple command's words with what only frames it taken off: keywords, leading assignments, with_timeout N. */
function unwrap(words) {
  let w = words;
  for (;;) {
    const [first] = w;
    if (first === undefined) return w;
    // for NAME in …, and name=( … ): no command.
    if (first === "for" || first === "select" || /^[A-Za-z_][A-Za-z0-9_]*\+?=\(/.test(first)) return [];
    if (KEYWORDS.has(first)) w = w.slice(1);
    else if (ASSIGNMENT.test(first) && w.length > 1) w = w.slice(1);
    // The lib's with_timeout runs the command it is given.
    else if (first === "with_timeout") w = w.slice(2);
    else return w;
  }
}

/** The words without redirections (and their targets). */
function withoutRedirections(words) {
  const out = [];
  for (let k = 0; k < words.length; k++) {
    if (BARE_REDIRECTION.test(words[k])) k++;
    else if (!REDIRECTION.test(words[k])) out.push(words[k]);
  }
  return out;
}

/**
 * Every simple command in a command line, nested $(…) ones included: its words as written
 * (quotes kept), redirections, keywords, leading assignments and with_timeout N taken off. A
 * case item's pattern is no command, and a function definition's name goes to state.defined.
 * Pass one state (readState) for all of a script's lines, so a case or a definition that spans
 * lines reads right.
 */
export function commands(text, state = readState()) {
  const { blanked, subs } = scan(text);
  const out = [];
  const isOperator = (k) => {
    const c = blanked[k];
    if (c === "&") return blanked[k - 1] !== ">" && blanked[k - 1] !== "<" && blanked[k + 1] !== ">";
    // { and } are the shell's only as words of their own (a group, a function's body), not
    // inside a word, as in brace expansion: "$w"/{a,b}.
    if (c === "{" || c === "}") return (k === 0 || /[\s;|&()]/.test(blanked[k - 1])) && (k + 1 >= blanked.length || /[\s;|&()<>]/.test(blanked[k + 1]));
    return ";|()\n".includes(c);
  };
  const tokens = [];
  for (let i = 0; i < blanked.length; ) {
    const c = blanked[i];
    if (c === " " || c === "\t") i++;
    else if (c === "#") while (i < blanked.length && blanked[i] !== "\n") i++;
    else if (isOperator(i)) {
      const op = [";;&", ";;", ";&", "||", "&&", "|&"].find((o) => blanked.startsWith(o, i)) ?? c;
      tokens.push({ op });
      i += op.length;
    } else {
      const start = i;
      while (i < blanked.length && !/\s/.test(blanked[i]) && !isOperator(i)) i++;
      tokens.push({ word: text.slice(start, i) });
    }
  }

  let current = [];
  const flush = () => {
    const words = withoutRedirections(current);
    current = [];
    if (words[0] === "function") {
      if (words[1]) state.defined.add(words[1].replace(/\(\)$/, ""));
      return;
    }
    if (words[0] === "esac") {
      state.cases--;
      return;
    }
    const command = unwrap(words);
    if (command.length > 0) out.push(command);
  };
  for (let k = 0; k < tokens.length; k++) {
    const { word, op } = tokens[k];
    if (state.pattern) {
      // A case item's pattern, up to its ")"; or the esac that ends the case.
      if (word === "esac" && state.patternWords === 0) {
        state.cases--;
        state.pattern = false;
      } else if (op === ")") {
        state.pattern = false;
        state.patternWords = 0;
      } else if (op !== "\n" && !(op === "(" && state.patternWords === 0)) state.patternWords++;
      continue;
    }
    if (word !== undefined) {
      if (word === "in" && current.length === 2 && current[0] === "case") {
        current = [];
        state.cases++;
        state.pattern = true;
        state.patternWords = 0;
      } else current.push(word);
      continue;
    }
    // name() { …: a definition.
    if (op === "(" && current.length === 1 && tokens[k + 1]?.op === ")") {
      state.defined.add(current[0]);
      current = [];
      k++;
      continue;
    }
    flush();
    if ((op === ";;" || op === ";&" || op === ";;&") && state.cases > 0) {
      state.pattern = true;
      state.patternWords = 0;
    }
  }
  flush();
  for (const sub of subs) out.push(...commands(sub, { ...readState(), defined: state.defined }));
  return out;
}
