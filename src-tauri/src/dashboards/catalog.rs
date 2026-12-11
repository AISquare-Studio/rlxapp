//! The built-in widget catalog: src/core/dashboards/catalog.json, the one list the app's Add
//! widget searches and the agents' tools return. Each entry has an id, title, description,
//! keywords, a default size, how often it repaints, and JSON Schemas for its config and its own
//! state. The checks here are src/core/dashboards/catalog.ts's, with the same messages; both are
//! held to src/core/dashboards/fixtures/configs.json.

use super::spec::{SpecError, describe, has_markup, has_script_url, is_control};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::sync::OnceLock;

/// The catalog file, shared with the UI.
pub const CATALOG_JSON: &str = include_str!("../../../src/core/dashboards/catalog.json");

/// One built-in widget.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    /// A built-in widget's `type`.
    pub id: String,
    pub title: String,
    pub description: String,
    pub keywords: Vec<String>,
    /// "s", "m" or "l": its size when placed without one.
    pub size: String,
    /// "second" or "minute": how often its tile repaints while it shows.
    pub ticks: String,
    /// JSON Schema (the subset this module checks) for its config.
    pub config: Value,
    /// JSON Schema for its own state (a running timer's end, an alarm's last ring).
    pub state: Value,
}

#[derive(Deserialize)]
struct CatalogFile {
    version: u32,
    widgets: Vec<Entry>,
}

fn file() -> &'static CatalogFile {
    static FILE: OnceLock<CatalogFile> = OnceLock::new();
    FILE.get_or_init(|| serde_json::from_str(CATALOG_JSON).expect("catalog.json is valid"))
}

/// The catalog's version.
pub fn version() -> u32 {
    file().version
}

/// Every built-in widget, in catalog order.
pub fn catalog() -> &'static [Entry] {
    &file().widgets
}

pub fn entry(id: &str) -> Option<&'static Entry> {
    catalog().iter().find(|e| e.id == id)
}

/// The entries whose id, title, description or keywords hold every word of `query`, in
/// catalog order. An empty query gives them all.
pub fn search(query: &str) -> Vec<&'static Entry> {
    let words: Vec<String> = query
        .to_lowercase()
        .split_whitespace()
        .map(str::to_owned)
        .collect();
    catalog()
        .iter()
        .filter(|entry| {
            let text = [entry.id.as_str(), &entry.title, &entry.description]
                .into_iter()
                .chain(entry.keywords.iter().map(String::as_str))
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase();
            words.iter().all(|word| text.contains(word.as_str()))
        })
        .collect()
}

// ---- checking a value against its schema ---------------------------------------------------

/// A schema number as JavaScript prints it.
fn number(value: Option<&Value>, fallback: f64) -> f64 {
    value.and_then(Value::as_f64).unwrap_or(fallback)
}

fn show(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e17 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    }
}

/// JavaScript's Number.MAX_SAFE_INTEGER.
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

fn types(schema: &Value) -> Vec<&str> {
    match schema.get("type") {
        Some(Value::String(t)) => vec![t.as_str()],
        Some(Value::Array(list)) => list.iter().filter_map(Value::as_str).collect(),
        _ => vec![],
    }
}

fn expected(kind: &str, schema: &Value) -> String {
    match kind {
        "integer" => format!(
            "a whole number from {} to {}",
            show(number(schema.get("minimum"), 0.0)),
            show(number(schema.get("maximum"), MAX_SAFE))
        ),
        "boolean" => "true or false".into(),
        "string" => "text".into(),
        "array" => "a list".into(),
        "object" => "an object".into(),
        _ => "null".into(),
    }
}

/// `^([01][0-9]|2[0-3]):[0-5][0-9]$`
fn is_time(text: &str) -> bool {
    let b = text.as_bytes();
    b.len() == 5
        && b[2] == b':'
        && b.iter()
            .enumerate()
            .all(|(i, c)| i == 2 || c.is_ascii_digit())
        && (b[0] < b'2' || (b[0] == b'2' && b[1] <= b'3'))
        && b[3] <= b'5'
}

/// `^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9][A-Za-z0-9_+-]*){0,2}$`
fn is_time_zone(text: &str) -> bool {
    let parts: Vec<&str> = text.split('/').collect();
    let rest = |b: &u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'-');
    parts.len() <= 3
        && parts.iter().enumerate().all(|(i, part)| {
            let b = part.as_bytes();
            !b.is_empty()
                && if i == 0 {
                    b[0].is_ascii_alphabetic()
                } else {
                    b[0].is_ascii_alphanumeric()
                }
                && b[1..].iter().all(rest)
        })
}

fn check(value: &Value, schema: &Value, path: &str, errors: &mut Vec<SpecError>) {
    let allowed = types(schema);
    let kind = allowed
        .iter()
        .copied()
        .find(|t| *t != "null")
        .unwrap_or("null");
    if value.is_null() {
        if !allowed.contains(&"null") {
            errors.push(SpecError::new(
                path,
                format!("must be {}, not null", expected(kind, schema)),
            ));
        }
        return;
    }
    match kind {
        "object" => {
            let Some(object) = value.as_object() else {
                errors.push(SpecError::new(
                    path,
                    format!("must be an object, not {}", describe(Some(value))),
                ));
                return;
            };
            let empty = Map::new();
            let properties = schema
                .get("properties")
                .and_then(Value::as_object)
                .unwrap_or(&empty);
            for key in object.keys() {
                if !properties.contains_key(key) {
                    errors.push(SpecError::new(
                        format!("{path}.{key}"),
                        "is not a known key",
                    ));
                }
            }
            for key in required(schema) {
                if !object.contains_key(key) {
                    errors.push(SpecError::new(format!("{path}.{key}"), "is required"));
                }
            }
            for (key, inner) in properties {
                if let Some(item) = object.get(key) {
                    check(item, inner, &format!("{path}.{key}"), errors);
                }
            }
        }
        "boolean" => {
            if !value.is_boolean() {
                errors.push(SpecError::new(
                    path,
                    format!("must be true or false, not {}", describe(Some(value))),
                ));
            }
        }
        "integer" => {
            let min = number(schema.get("minimum"), 0.0);
            let max = number(schema.get("maximum"), MAX_SAFE);
            let ok = value
                .as_f64()
                .is_some_and(|n| n.is_finite() && n.fract() == 0.0 && n >= min && n <= max);
            if !ok {
                errors.push(SpecError::new(
                    path,
                    format!("must be {}", expected(kind, schema)),
                ));
            }
        }
        "string" => {
            let Some(text) = value.as_str() else {
                errors.push(SpecError::new(
                    path,
                    format!("must be text, not {}", describe(Some(value))),
                ));
                return;
            };
            let n = text.chars().count();
            let min_length = schema.get("minLength").and_then(Value::as_u64).unwrap_or(0);
            let max_length = schema.get("maxLength").and_then(Value::as_u64);
            let choices: Option<Vec<&str>> = schema
                .get("enum")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(Value::as_str).collect());
            let format = schema.get("format").and_then(Value::as_str);
            let message = if min_length > 0 && (n as u64) < min_length {
                "can't be empty".to_owned()
            } else if let Some(max) = max_length.filter(|max| n as u64 > *max) {
                format!("is longer than {max} characters")
            } else if text
                .chars()
                .any(|c| is_control(c) || c == '\n' || c == '\t')
            {
                "can't contain control characters".to_owned()
            } else if has_markup(text) {
                "can't contain HTML".to_owned()
            } else if has_script_url(text) {
                "can't contain a script URL".to_owned()
            } else if let Some(choices) = choices.filter(|c| !c.contains(&text)) {
                format!("must be one of {}", choices.join(", "))
            } else if format == Some("time") && !is_time(text) {
                "must be a time like 07:30".to_owned()
            } else if format == Some("time-zone") && !is_time_zone(text) {
                "must be a time zone like Europe/London".to_owned()
            } else {
                return;
            };
            errors.push(SpecError::new(path, message));
        }
        "array" => {
            let Some(items) = value.as_array() else {
                errors.push(SpecError::new(
                    path,
                    format!("must be a list, not {}", describe(Some(value))),
                ));
                return;
            };
            if let Some(max) = schema.get("maxItems").and_then(Value::as_u64)
                && items.len() as u64 > max
            {
                errors.push(SpecError::new(path, format!("has more than {max} items")));
                return;
            }
            if let Some(inner) = schema.get("items") {
                for (i, item) in items.iter().enumerate() {
                    check(item, inner, &format!("{path}[{i}]"), errors);
                }
            }
            let unique = schema.get("uniqueItems").and_then(Value::as_bool) == Some(true);
            let repeated = items
                .iter()
                .enumerate()
                .any(|(i, a)| items[..i].contains(a));
            if unique && repeated {
                errors.push(SpecError::new(path, "can't list the same value twice"));
            }
        }
        _ => errors.push(SpecError::new(
            path,
            format!("must be null, not {}", describe(Some(value))),
        )),
    }
}

fn required(schema: &Value) -> Vec<&str> {
    schema
        .get("required")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

/// The errors of `value` against `schema`, at `path`.
pub fn check_schema(value: &Value, schema: &Value, path: &str) -> Vec<SpecError> {
    let mut errors = Vec::new();
    check(value, schema, path, &mut errors);
    errors
}

/// Integer-valued numbers as integers, all the way down: 10.0 is kept as 10. A config is kept
/// so, and a state written by set_widget_state too (JS has one number type: 3.0 is 3 there).
pub(crate) fn normalized(value: Value) -> Value {
    match value {
        Value::Number(n) => match n.as_f64() {
            Some(f)
                if !n.is_i64()
                    && !n.is_u64()
                    && f.is_finite()
                    && f.fract() == 0.0
                    && f.abs() < 9.0e15 =>
            {
                Value::from(f as i64)
            }
            _ => Value::Number(n),
        },
        Value::Array(items) => Value::Array(items.into_iter().map(normalized).collect()),
        Value::Object(object) => Value::Object(
            object
                .into_iter()
                .map(|(k, v)| (k, normalized(v)))
                .collect(),
        ),
        other => other,
    }
}

fn unknown_type() -> Vec<SpecError> {
    vec![SpecError::new("type", "is not a built-in widget")]
}

/// A built-in's config, checked against its schema, with the defaults of the optional keys it
/// leaves out filled in. A missing config is `{}`.
pub fn check_config(kind: &str, raw: Option<&Value>) -> Result<Value, Vec<SpecError>> {
    let Some(entry) = entry(kind) else {
        return Err(unknown_type());
    };
    let value = raw.cloned().unwrap_or_else(|| Value::Object(Map::new()));
    let errors = check_schema(&value, &entry.config, "config");
    if !errors.is_empty() {
        return Err(errors);
    }
    let Value::Object(mut config) = normalized(value) else {
        return Err(unknown_type());
    };
    let required = required(&entry.config);
    if let Some(properties) = entry.config.get("properties").and_then(Value::as_object) {
        for (key, schema) in properties {
            if !config.contains_key(key)
                && !required.contains(&key.as_str())
                && let Some(default) = schema.get("default")
            {
                config.insert(key.clone(), default.clone());
            }
        }
    }
    Ok(Value::Object(config))
}

/// A built-in's state: absent or null is a fresh one; anything else must fit its schema.
pub fn check_state(kind: &str, raw: Option<&Value>) -> Vec<SpecError> {
    let Some(entry) = entry(kind) else {
        return unknown_type();
    };
    match raw {
        None | Some(Value::Null) => vec![],
        Some(value) => check_schema(value, &entry.state, "state"),
    }
}
