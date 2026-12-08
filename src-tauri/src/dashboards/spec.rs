//! The declarative widget spec's validator: a port of `validateSpec` in src/core/widgetSpec.ts,
//! with the same rules, the same error paths and the same messages. The store gates every spec
//! with it. Both are held to src/core/dashboards/fixtures/specs.json (the TS answers), so they
//! can't drift apart.
//!
//! JavaScript's string rules are kept where they show: lengths count UTF-16 code units, `\s` and
//! `trim()` use JavaScript's whitespace, and the case-insensitive matches are ASCII only.

use serde::Serialize;
use serde_json::{Map, Value};

/// One reason a spec (or a config) fails: where, as a JSON path, and why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct SpecError {
    pub path: String,
    pub message: String,
}

impl SpecError {
    pub(crate) fn new(path: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            message: message.into(),
        }
    }
}

/// "path message; path message": errors in one line, as the TS side writes them.
pub fn error_line(errors: &[SpecError]) -> String {
    errors
        .iter()
        .map(|e| format!("{} {}", e.path, e.message))
        .collect::<Vec<_>>()
        .join("; ")
}

pub const WIDGET_SPEC_VERSION: f64 = 1.0;
pub const LAYOUT_KINDS: [&str; 8] = [
    "list",
    "table",
    "metric",
    "chart",
    "checklist",
    "text",
    "keyValue",
    "progress",
];
pub const WIDGET_ICONS: [&str; 10] = [
    "tasks", "inbox", "chat", "board", "bell", "sparkle", "fleet", "home", "info", "send",
];
pub const MIN_REFRESH_MIN: f64 = 5.0;
pub const MAX_REFRESH_MIN: f64 = 1440.0;
pub const MAX_SPEC_BYTES: usize = 16 * 1024;
const MAX_TITLE: usize = 80;
const MAX_LABEL: usize = 40;
const MAX_TEXT: usize = 200;
const MAX_INPUT_STRING: usize = 500;
const MAX_INPUT_DEPTH: usize = 4;
const MAX_INPUT_KEYS: usize = 32;
const MAX_COLUMNS: usize = 6;
const MAX_FIELDS: usize = 8;
const MAX_URL: usize = 2048;
const CLAUDE_AI_PREFIX: &str = "claude.ai ";
const PROTO_KEYS: [&str; 3] = ["__proto__", "prototype", "constructor"];
/// Keys that ask for markup, code or styling (and any `on…` handler, checked on its own).
const MARKUP_KEYS: [&str; 17] = [
    "html",
    "innerhtml",
    "outerhtml",
    "srcdoc",
    "iframe",
    "script",
    "scripts",
    "js",
    "javascript",
    "code",
    "style",
    "styles",
    "css",
    "stylesheet",
    "class",
    "classname",
    "template",
];

// ---- JavaScript's string rules -----------------------------------------------------------

/// JavaScript's `\s`: WhiteSpace and LineTerminator.
pub(crate) fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// JavaScript's `trim()`.
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(js_space)
}

/// The length JavaScript gives: UTF-16 code units.
pub(crate) fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The validator's CONTROL: C0 controls but tab and newline, DEL, bidi overrides and isolates,
/// zero-width characters and the BOM.
pub(crate) fn is_control(c: char) -> bool {
    matches!(
        c,
        '\u{0}'..='\u{8}'
            | '\u{b}'..='\u{1f}'
            | '\u{7f}'
            | '\u{200b}'..='\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}'
            | '\u{feff}'
    )
}

/// `/<\s*[a-z!/?]/i`: a tag, a comment, a doctype or a processing instruction.
pub(crate) fn has_markup(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    chars.iter().enumerate().any(|(i, &c)| {
        c == '<'
            && chars[i + 1..]
                .iter()
                .find(|c| !js_space(**c))
                .is_some_and(|c| c.is_ascii_alphabetic() || matches!(c, '!' | '/' | '?'))
    })
}

/// Whether `text` carries a script URL, with every whitespace and control character removed
/// first (browsers drop them inside a scheme).
pub fn has_script_url(text: &str) -> bool {
    let squashed: String = text
        .chars()
        .filter(|&c| !(js_space(c) || c <= '\u{1f}' || c == '\u{7f}'))
        .collect::<String>()
        .to_lowercase();
    let scheme_ish = ["javascript:", "vbscript:", "livescript:"]
        .iter()
        .any(|s| squashed.contains(s));
    let data = squashed.strip_prefix("data:").is_some_and(|rest| {
        let letters = rest.chars().take_while(|c| c.is_ascii_lowercase()).count();
        letters > 0 && rest[letters..].starts_with('/')
    });
    scheme_ish
        || data
        || ["file:", "blob:", "filesystem:"]
            .iter()
            .any(|s| squashed.starts_with(s))
}

/// A link rlx may show and open: an absolute https URL with a host and no credentials.
pub fn safe_link(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    if js_len(text) > MAX_URL
        || js_trim(text) != text
        || text.chars().any(is_control)
        || text.chars().any(js_space)
        || has_script_url(text)
    {
        return None;
    }
    let url = url::Url::parse(text).ok()?;
    if url.scheme() != "https"
        || url.host_str().is_none_or(str::is_empty)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    Some(url.to_string())
}

/// `MARKUP_KEY`: ASCII-case-insensitive, as the TS regex is.
fn is_markup_key(key: &str) -> bool {
    MARKUP_KEYS.iter().any(|k| k.eq_ignore_ascii_case(key)) || is_on_handler(key)
}

/// `/^on[a-z]+$/i`.
fn is_on_handler(key: &str) -> bool {
    let bytes = key.as_bytes();
    bytes.len() > 2
        && bytes[..2].eq_ignore_ascii_case(b"on")
        && bytes[2..].iter().all(u8::is_ascii_alphabetic)
}

fn all_ascii(text: &str, ok: impl Fn(u8) -> bool) -> bool {
    text.bytes().all(ok)
}

/// `/^[A-Za-z0-9_-]{1,64}$/`
fn is_id(text: &str) -> bool {
    (1..=64).contains(&text.len())
        && all_ascii(text, |b| {
            b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
        })
}

/// `/^[A-Za-z0-9_.:-]{1,128}$/`
fn is_tool(text: &str) -> bool {
    (1..=128).contains(&text.len())
        && all_ascii(text, |b| {
            b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-')
        })
}

/// `/^[A-Za-z_][A-Za-z0-9_]{0,63}$/`
fn is_path_segment(text: &str) -> bool {
    let bytes = text.as_bytes();
    (1..=64).contains(&bytes.len())
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && all_ascii(text, |b| b.is_ascii_alphanumeric() || b == b'_')
}

/// `/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/`
fn is_input_key(text: &str) -> bool {
    let bytes = text.as_bytes();
    (1..=64).contains(&bytes.len())
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && all_ascii(text, |b| {
            b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')
        })
}

/// Whether `path` is a field path: dotted names, at most 4 deep, nothing reaching a prototype.
pub fn is_field_path(value: Option<&Value>) -> bool {
    let Some(path) = value.and_then(Value::as_str) else {
        return false;
    };
    if js_len(path) > 128 {
        return false;
    }
    let parts: Vec<&str> = path.split('.').collect();
    parts.len() <= MAX_INPUT_DEPTH
        && parts
            .iter()
            .all(|p| is_path_segment(p) && !PROTO_KEYS.contains(p))
}

// ---- the validator -------------------------------------------------------------------------

type Errors = Vec<SpecError>;

/// What the TS side's `describe` says of a value; `None` is JavaScript's undefined.
pub(crate) fn describe(value: Option<&Value>) -> &'static str {
    match value {
        None => "a undefined",
        Some(Value::Null) => "null",
        Some(Value::Array(_)) => "a list",
        Some(Value::Object(_)) => "an object",
        Some(Value::Number(_)) => "a number",
        Some(Value::String(_)) => "a string",
        Some(Value::Bool(_)) => "a boolean",
    }
}

/// A number JavaScript would call an integer.
pub(crate) fn as_integer(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && n.fract() == 0.0)
}

fn join(at: &str, key: &str) -> String {
    if at.is_empty() {
        key.to_owned()
    } else {
        format!("{at}.{key}")
    }
}

#[derive(Default, Clone, Copy)]
struct TextOptions {
    empty: bool,
}

/// Any spec text: no markup, no script URL, no control characters.
fn check_text(
    value: Option<&Value>,
    at: &str,
    errors: &mut Errors,
    max: usize,
    options: TextOptions,
) -> bool {
    let Some(text) = value.and_then(Value::as_str) else {
        errors.push(SpecError::new(
            at,
            format!("must be text, not {}", describe(value)),
        ));
        return false;
    };
    let message = if !options.empty && js_trim(text).is_empty() {
        "can't be empty".to_owned()
    } else if js_len(text) > max {
        format!("is longer than {max} characters")
    } else if has_markup(text) {
        "can't contain HTML".to_owned()
    } else if has_script_url(text) {
        "can't contain a script URL".to_owned()
    } else if text
        .chars()
        .any(|c| is_control(c) || c == '\n' || c == '\t')
    {
        "can't contain control characters".to_owned()
    } else {
        return true;
    };
    errors.push(SpecError::new(at, message));
    false
}

fn check_path(value: Option<&Value>, at: &str, errors: &mut Errors) {
    if !is_field_path(value) {
        errors.push(SpecError::new(
            at,
            "must be a field path like items or cycle.done",
        ));
    }
}

fn check_enum(value: Option<&Value>, at: &str, errors: &mut Errors, allowed: &[&str]) -> bool {
    if value
        .and_then(Value::as_str)
        .is_some_and(|v| allowed.contains(&v))
    {
        return true;
    }
    errors.push(SpecError::new(
        at,
        format!("must be one of {}", allowed.join(", ")),
    ));
    false
}

/// Every object's keys by its shape: the name, the required keys, the optional ones. The TS
/// validator has the same table (`SPEC_KEYS` in src/core/widgetSpec.ts), and a test holds this
/// one to it through src/core/dashboards/fixtures/spec-keys.json: a key one side accepts and
/// the other doesn't fails it, whether or not any spec case uses that key.
pub const SPEC_KEYS: &[(&str, &[&str], &[&str])] = &[
    (
        "spec",
        &[
            "specVersion",
            "id",
            "title",
            "source",
            "refresh",
            "mode",
            "layout",
            "empty",
        ],
        &["icon", "account", "link"],
    ),
    // A pushed widget's data comes from its creator's pushes: it has no refresh of its own (one
    // given is checked, and ignored) and no account to refresh with.
    (
        "spec.pushed",
        &[
            "specVersion",
            "id",
            "title",
            "source",
            "mode",
            "layout",
            "empty",
        ],
        &["icon", "link", "refresh"],
    ),
    ("refresh", &["everyMin"], &[]),
    (
        "source.connector",
        &["kind", "connector", "tool", "input"],
        &[],
    ),
    ("source.agent", &["kind", "agentId"], &[]),
    ("source.pushed", &["kind"], &[]),
    ("labelled", &["label", "field"], &[]),
    (
        "layout.list",
        &["kind", "items", "title"],
        &["subtitle", "link"],
    ),
    ("layout.table", &["kind", "rows", "columns"], &["link"]),
    (
        "layout.metric",
        &["kind", "value"],
        &["delta", "label", "unit", "better"],
    ),
    ("layout.chart", &["kind", "chart", "points", "x", "y"], &[]),
    ("layout.checklist", &["kind", "items", "text", "done"], &[]),
    ("layout.text", &["kind", "text"], &[]),
    ("layout.keyValue", &["kind", "fields"], &[]),
    ("layout.progress", &["kind", "value", "max"], &["label"]),
    ("account.auto", &["kind"], &[]),
    ("account.pinned", &["kind", "account"], &[]),
];

/// An object's keys against its shape: every required key present, no other key.
fn check_keys<'a>(
    value: Option<&'a Value>,
    at: &str,
    errors: &mut Errors,
    shape: &str,
) -> Option<&'a Map<String, Value>> {
    let (required, optional) = SPEC_KEYS
        .iter()
        .find(|(name, ..)| *name == shape)
        .map_or((&[][..], &[][..]), |(_, required, optional)| {
            (*required, *optional)
        });
    let Some(object) = value.and_then(Value::as_object) else {
        let path = if at.is_empty() { "spec" } else { at };
        errors.push(SpecError::new(
            path,
            format!("must be an object, not {}", describe(value)),
        ));
        return None;
    };
    for key in object.keys() {
        if required.contains(&key.as_str()) || optional.contains(&key.as_str()) {
            continue;
        }
        let message = if is_markup_key(key) {
            "is not allowed: widgets have no HTML, scripts or styles"
        } else {
            "is not a known key"
        };
        errors.push(SpecError::new(join(at, key), message));
    }
    for key in required {
        if !object.contains_key(*key) {
            errors.push(SpecError::new(join(at, key), "is required"));
        }
    }
    Some(object)
}

fn check_input(value: &Value, at: &str, errors: &mut Errors, depth: usize) {
    if depth > MAX_INPUT_DEPTH {
        errors.push(SpecError::new(
            at,
            format!("nests deeper than {MAX_INPUT_DEPTH} levels"),
        ));
        return;
    }
    match value {
        Value::Null | Value::Bool(_) => {}
        Value::Number(n) => {
            if !n.as_f64().is_some_and(f64::is_finite) {
                errors.push(SpecError::new(at, "must be a finite number"));
            }
        }
        Value::String(_) => {
            check_text(
                Some(value),
                at,
                errors,
                MAX_INPUT_STRING,
                TextOptions { empty: true },
            );
        }
        Value::Array(items) => {
            if items.len() > MAX_INPUT_KEYS {
                errors.push(SpecError::new(
                    at,
                    format!("has more than {MAX_INPUT_KEYS} items"),
                ));
            }
            for (i, item) in items.iter().take(MAX_INPUT_KEYS).enumerate() {
                check_input(item, &format!("{at}[{i}]"), errors, depth + 1);
            }
        }
        Value::Object(object) => {
            if object.len() > MAX_INPUT_KEYS {
                errors.push(SpecError::new(
                    at,
                    format!("has more than {MAX_INPUT_KEYS} keys"),
                ));
            }
            for (key, inner) in object.iter().take(MAX_INPUT_KEYS) {
                let at = format!("{at}.{key}");
                if PROTO_KEYS.contains(&key.as_str()) || !is_input_key(key) {
                    errors.push(SpecError::new(at, "is not a valid input name"));
                } else if is_markup_key(key) && !is_on_handler(key) {
                    errors.push(SpecError::new(
                        at,
                        "is not allowed: widgets have no HTML, scripts or styles",
                    ));
                } else {
                    check_input(inner, &at, errors, depth + 1);
                }
            }
        }
    }
}

fn is_connector_id(text: &str) -> bool {
    text.starts_with(CLAUDE_AI_PREFIX) && js_len(text) > js_len(CLAUDE_AI_PREFIX)
}

fn check_source(value: Option<&Value>, errors: &mut Errors) {
    let at = "source";
    let Some(object) = value.and_then(Value::as_object) else {
        errors.push(SpecError::new(
            at,
            format!("must be an object, not {}", describe(value)),
        ));
        return;
    };
    match object.get("kind").and_then(Value::as_str) {
        Some("connector") => {
            let Some(source) = check_keys(value, at, errors, "source.connector") else {
                return;
            };
            let connector = source.get("connector");
            match connector.and_then(Value::as_str) {
                Some(id) if is_connector_id(id) && js_len(id) <= 64 => {
                    check_text(
                        connector,
                        "source.connector",
                        errors,
                        64,
                        TextOptions::default(),
                    );
                }
                _ => errors.push(SpecError::new(
                    "source.connector",
                    format!("must be a connector id: {CLAUDE_AI_PREFIX}and its name"),
                )),
            }
            if !source
                .get("tool")
                .and_then(Value::as_str)
                .is_some_and(is_tool)
            {
                errors.push(SpecError::new("source.tool", "must be a tool name"));
            }
            match source.get("input") {
                Some(input @ Value::Object(_)) => check_input(input, "source.input", errors, 1),
                other => errors.push(SpecError::new(
                    "source.input",
                    format!("must be an object, not {}", describe(other)),
                )),
            }
        }
        Some("agent") => {
            let Some(source) = check_keys(value, at, errors, "source.agent") else {
                return;
            };
            if !source
                .get("agentId")
                .and_then(Value::as_str)
                .is_some_and(is_id)
            {
                errors.push(SpecError::new("source.agentId", "must be an agent id"));
            }
        }
        Some("pushed") => {
            check_keys(value, at, errors, "source.pushed");
        }
        _ => errors.push(SpecError::new(
            "source.kind",
            "must be connector, agent or pushed",
        )),
    }
}

/// A table's columns or a key–value layout's fields: 1 to `max` of `{label, field}`.
fn check_labelled(
    value: &Map<String, Value>,
    key: &str,
    max: usize,
    noun: &str,
    errors: &mut Errors,
) {
    let at = format!("layout.{key}");
    let list = match value.get(key) {
        Some(Value::Array(list)) if !list.is_empty() && list.len() <= max => list,
        _ => {
            errors.push(SpecError::new(at, format!("must list 1 to {max} {noun}")));
            return;
        }
    };
    for (i, item) in list.iter().enumerate() {
        let at = format!("{at}[{i}]");
        let Some(item) = check_keys(Some(item), &at, errors, "labelled") else {
            continue;
        };
        check_text(
            item.get("label"),
            &format!("{at}.label"),
            errors,
            MAX_LABEL,
            TextOptions::default(),
        );
        check_path(item.get("field"), &format!("{at}.field"), errors);
    }
}

fn check_layout(value: Option<&Value>, errors: &mut Errors) {
    let at = "layout";
    let Some(object) = value.and_then(Value::as_object) else {
        errors.push(SpecError::new(
            at,
            format!("must be an object, not {}", describe(value)),
        ));
        return;
    };
    let kind = object.get("kind");
    if !check_enum(kind, "layout.kind", errors, &LAYOUT_KINDS) {
        return;
    }
    let path = |key: &str, errors: &mut Errors| {
        check_path(object.get(key), &format!("layout.{key}"), errors);
    };
    let optional_path = |key: &str, errors: &mut Errors| {
        if object.contains_key(key) {
            path(key, errors);
        }
    };
    let label = |key: &str, max: usize, errors: &mut Errors| {
        if object.contains_key(key) {
            check_text(
                object.get(key),
                &format!("layout.{key}"),
                errors,
                max,
                TextOptions::default(),
            );
        }
    };
    match kind.and_then(Value::as_str).unwrap_or_default() {
        "list" => {
            check_keys(value, at, errors, "layout.list");
            path("items", errors);
            path("title", errors);
            optional_path("subtitle", errors);
            optional_path("link", errors);
        }
        "table" => {
            check_keys(value, at, errors, "layout.table");
            path("rows", errors);
            optional_path("link", errors);
            check_labelled(object, "columns", MAX_COLUMNS, "columns", errors);
        }
        "metric" => {
            check_keys(value, at, errors, "layout.metric");
            path("value", errors);
            optional_path("delta", errors);
            label("label", MAX_LABEL, errors);
            label("unit", 12, errors);
            if object.contains_key("better") {
                check_enum(
                    object.get("better"),
                    "layout.better",
                    errors,
                    &["up", "down"],
                );
            }
        }
        "chart" => {
            check_keys(value, at, errors, "layout.chart");
            check_enum(
                object.get("chart"),
                "layout.chart",
                errors,
                &["line", "bar"],
            );
            path("points", errors);
            path("x", errors);
            path("y", errors);
        }
        "checklist" => {
            check_keys(value, at, errors, "layout.checklist");
            path("items", errors);
            path("text", errors);
            path("done", errors);
        }
        "text" => {
            check_keys(value, at, errors, "layout.text");
            path("text", errors);
        }
        "keyValue" => {
            check_keys(value, at, errors, "layout.keyValue");
            check_labelled(object, "fields", MAX_FIELDS, "fields", errors);
        }
        "progress" => {
            check_keys(value, at, errors, "layout.progress");
            path("value", errors);
            match object.get("max") {
                Some(Value::Number(n)) => {
                    if !n.as_f64().is_some_and(|n| n.is_finite() && n > 0.0) {
                        errors.push(SpecError::new(
                            "layout.max",
                            "must be a number above 0, or a field path",
                        ));
                    }
                }
                _ => path("max", errors),
            }
            label("label", MAX_LABEL, errors);
        }
        _ => {}
    }
}

fn check_account(value: Option<&Value>, errors: &mut Errors) {
    let at = "account";
    let Some(object) = value.and_then(Value::as_object) else {
        errors.push(SpecError::new(
            at,
            format!("must be an object, not {}", describe(value)),
        ));
        return;
    };
    match object.get("kind").and_then(Value::as_str) {
        Some("auto") => {
            check_keys(value, at, errors, "account.auto");
        }
        Some("pinned") => {
            if check_keys(value, at, errors, "account.pinned").is_some() {
                check_text(
                    object.get("account"),
                    "account.account",
                    errors,
                    128,
                    TextOptions::default(),
                );
            }
        }
        _ => errors.push(SpecError::new("account.kind", "must be auto or pinned")),
    }
}

/// How many UTF-8 bytes `JSON.stringify` writes for `value`, so a size limit measures the same
/// text here as in the app. serde writes some numbers its own way: `1e20` where JS writes
/// `100000000000000000000`, `1.0` where JS writes `1`.
pub fn json_len(value: &Value) -> usize {
    match value {
        Value::Null => 4,
        Value::Bool(true) => 4,
        Value::Bool(false) => 5,
        Value::Number(n) => n.as_f64().map_or(4, js_number_len),
        Value::String(text) => js_string_len(text),
        Value::Array(items) => {
            2 + items.len().saturating_sub(1) + items.iter().map(json_len).sum::<usize>()
        }
        Value::Object(map) => {
            2 + map.len().saturating_sub(1)
                + map
                    .iter()
                    .map(|(key, value)| js_string_len(key) + 1 + json_len(value))
                    .sum::<usize>()
        }
    }
}

/// A string as `JSON.stringify` writes it: quoted, `"` and `\` and the controls escaped.
fn js_string_len(text: &str) -> usize {
    2 + text
        .chars()
        .map(|c| match c {
            '"' | '\\' | '\u{8}' | '\u{c}' | '\n' | '\r' | '\t' => 2,
            c if u32::from(c) < 0x20 => 6,
            c => c.len_utf8(),
        })
        .sum::<usize>()
}

/// A number as JS writes it (Number::toString): the shortest digits that read back as it, in
/// full from 1e-6 up to below 1e21, otherwise as d.ddde±n; -0 as 0.
fn js_number_len(x: f64) -> usize {
    if x == 0.0 {
        return 1;
    }
    if !x.is_finite() {
        return 4;
    }
    // Rust's `{:e}` gives the same shortest digits: d.ddde<n-1>.
    let text = format!("{:e}", x.abs());
    let (mantissa, exponent) = text.split_once('e').unwrap_or((&text, "0"));
    let k = mantissa.bytes().filter(u8::is_ascii_digit).count();
    let n = exponent.parse::<i64>().unwrap_or(0) + 1;
    let k_i = i64::try_from(k).unwrap_or(i64::MAX);
    let body = if k_i <= n && n <= 21 {
        usize::try_from(n).unwrap_or(usize::MAX)
    } else if 0 < n && n <= 21 {
        k + 1
    } else if -6 < n && n <= 0 {
        2 + usize::try_from(-n).unwrap_or(0) + k
    } else {
        let exponent = (n - 1).unsigned_abs().to_string().len();
        (if k == 1 { 1 } else { k + 1 }) + 2 + exponent
    };
    usize::from(x < 0.0) + body
}

/// The strict validator: every key known, every value of its type and within its limits,
/// nothing that reads as HTML or a script URL, links https only. Never panics.
pub fn validate_spec(spec: &Value) -> Result<(), Vec<SpecError>> {
    if json_len(spec) > MAX_SPEC_BYTES {
        return Err(vec![SpecError::new(
            "spec",
            format!("must be plain JSON under {} KB", MAX_SPEC_BYTES / 1024),
        )]);
    }
    let mut errors = Vec::new();
    let pushed = spec
        .get("source")
        .and_then(|source| source.get("kind"))
        .and_then(Value::as_str)
        == Some("pushed");
    let shape = if pushed { "spec.pushed" } else { "spec" };
    let Some(object) = check_keys(Some(spec), "", &mut errors, shape) else {
        return Err(errors);
    };
    if object.get("specVersion").and_then(Value::as_f64) != Some(WIDGET_SPEC_VERSION) {
        errors.push(SpecError::new("specVersion", "must be 1"));
    }
    if !object
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|id| is_id(id) && id != "host")
    {
        errors.push(SpecError::new("id", "must be 1-64 letters, digits, - or _"));
    }
    check_text(
        object.get("title"),
        "title",
        &mut errors,
        MAX_TITLE,
        TextOptions::default(),
    );
    if object.contains_key("icon") {
        check_enum(object.get("icon"), "icon", &mut errors, &WIDGET_ICONS);
    }
    if object.contains_key("source") {
        check_source(object.get("source"), &mut errors);
    }
    if object.contains_key("refresh")
        && let Some(refresh) = check_keys(object.get("refresh"), "refresh", &mut errors, "refresh")
    {
        let ok = as_integer(refresh.get("everyMin"))
            .is_some_and(|n| (MIN_REFRESH_MIN..=MAX_REFRESH_MIN).contains(&n));
        if !ok {
            errors.push(SpecError::new(
                "refresh.everyMin",
                format!(
                    "must be a whole number of minutes from {MIN_REFRESH_MIN} to {MAX_REFRESH_MIN}"
                ),
            ));
        }
    }
    if object.contains_key("mode") {
        check_enum(object.get("mode"), "mode", &mut errors, &["silent", "loud"]);
    }
    if object.contains_key("account") {
        check_account(object.get("account"), &mut errors);
    }
    if let Some(link) = object.get("link")
        && safe_link(link).is_none()
    {
        errors.push(SpecError::new("link", "must be an https link"));
    }
    if object.contains_key("layout") {
        check_layout(object.get("layout"), &mut errors);
    }
    if object.contains_key("empty") {
        check_text(
            object.get("empty"),
            "empty",
            &mut errors,
            MAX_TEXT,
            TextOptions::default(),
        );
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}
