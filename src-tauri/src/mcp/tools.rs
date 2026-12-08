//! The dashboard tools: their names, descriptions and input schemas, and what each does with
//! the store. Reads read the file again first (another process may have written it); writes go
//! through [`Dashboards::apply_with`] as this agent, so the store's own checks, caps and
//! messages apply, and a refusal is its sentence. There is no delete or discard tool, and none
//! that answers a request: an agent can only ask, and the person decides in the app.

use super::identity::Identity;
use crate::dashboards::catalog;
use crate::dashboards::spec;
use crate::dashboards::store::{
    self, Body, Dashboards, NewWidget, Op, PendingAction, Size, StoreFile, Widget,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Writes one agent may make in [`WRITE_WINDOW`].
pub const MAX_WRITES: usize = 60;
pub const WRITE_WINDOW: Duration = Duration::from_secs(60);
/// One data push per widget this often.
pub const PUSH_EVERY: Duration = Duration::from_secs(5);

/// What a refused call says: a short code, and the store's (or the server's) sentence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub code: &'static str,
    pub message: String,
}

impl Refusal {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// The store said no: its sentence, as it is.
    fn store(message: String) -> Self {
        Self::new("refused", message)
    }
}

type Answer = Result<Value, Refusal>;

/// One tool as tools/list shows it.
pub struct ToolDef {
    pub name: &'static str,
    pub description: &'static str,
    pub schema: fn() -> Value,
    pub read_only: bool,
}

const SIZE: &str = "s (one column), m (two) or l (the whole row)";

fn size_schema() -> Value {
    json!({ "type": "string", "enum": ["s", "m", "l"], "description": SIZE })
}

fn id_schema(what: &str) -> Value {
    json!({ "type": "string", "description": what })
}

fn object(properties: Value, required: &[&str]) -> Value {
    json!({ "type": "object", "properties": properties, "required": required, "additionalProperties": false })
}

/// Every tool, in the order tools/list gives them. A test holds the names to the documented set
/// (docs/architecture.md "Agent tools").
pub const TOOLS: &[ToolDef] = &[
    ToolDef {
        name: "catalog_search",
        description: "Search rlx's built-in widgets (clock, timer, stopwatch, pomodoro, alarm). Every word of the query must match an entry's id, title, description or keywords; no query lists them all. Each entry is as the catalog keeps it: id, title, description, keywords, its default size, and JSON Schemas for its config and its state.",
        schema: || {
            object(
                json!({ "query": { "type": "string", "description": "Words to match; leave out for every entry." } }),
                &[],
            )
        },
        read_only: true,
    },
    ToolDef {
        name: "dashboards_list",
        description: "List the dashboards: id, name, how many widgets each places, and when it last changed.",
        schema: || object(json!({}), &[]),
        read_only: true,
    },
    ToolDef {
        name: "dashboard_get",
        description: "One dashboard: its placements in order, each with its size and its widget (a built-in's type and config, or a declarative widget's spec; a pushed widget's data is summarised as pushed_at and data_bytes), and any delete requests waiting on the person.",
        schema: || {
            object(
                json!({ "id": id_schema("The dashboard's id (d_…).") }),
                &["id"],
            )
        },
        read_only: true,
    },
    ToolDef {
        name: "dashboard_create",
        description: "Make an empty dashboard. Names are 1 to 60 characters and unique, ignoring case.",
        schema: || {
            object(
                json!({ "name": { "type": "string", "description": "Its name." } }),
                &["name"],
            )
        },
        read_only: false,
    },
    ToolDef {
        name: "dashboard_rename",
        description: "Rename a dashboard.",
        schema: || {
            object(
                json!({ "id": id_schema("The dashboard's id (d_…)."), "name": { "type": "string" } }),
                &["id", "name"],
            )
        },
        read_only: false,
    },
    ToolDef {
        name: "dashboard_clone",
        description: "Copy a dashboard under a new name. Its placements are copied; the widgets are shared with the original unless duplicate_widgets is true (then each placed widget is copied too, fresh, and the copies are yours).",
        schema: || {
            object(
                json!({
                    "id": id_schema("The dashboard to copy (d_…)."),
                    "name": { "type": "string", "description": "The copy's name." },
                    "duplicate_widgets": { "type": "boolean", "default": false }
                }),
                &["id", "name"],
            )
        },
        read_only: false,
    },
    ToolDef {
        name: "widget_create",
        description: "Make a widget: a built-in ({builtin: {type, config}}, its config checked against the catalog entry's schema, defaults filled in, required keys such as an alarm's time must be given) or a declarative one ({spec}, through rlx's strict spec validator; try spec_validate first). For a widget that shows data you push, give the spec source {\"kind\": \"pushed\"} (no refresh needed), then call widget_push_data. Give dashboard_id to place it at the end of that dashboard; otherwise it waits in the person's Newly created.",
        schema: || {
            object(
                json!({
                    "builtin": {
                        "type": "object",
                        "properties": {
                            "type": { "type": "string", "description": "A catalog id: clock, timer, stopwatch, pomodoro or alarm." },
                            "config": { "type": "object", "description": "Its settings, by the entry's config schema; defaults fill the rest." }
                        },
                        "required": ["type"],
                        "additionalProperties": false
                    },
                    "spec": { "type": "object", "description": "A declarative widget spec (specVersion 1)." },
                    "dashboard_id": id_schema("Place it on this dashboard (d_…)."),
                    "size": size_schema()
                }),
                &[],
            )
        },
        read_only: false,
    },
    ToolDef {
        name: "widget_update",
        description: "Change a widget: a built-in by config (a partial config: the keys you give are merged onto its current config), a declarative widget by its whole new spec. The merge is one level deep: each key you give replaces that key's whole value, arrays and objects included. A key can't be removed (null isn't a valid value); to put one back to its default, give the default (catalog_search lists each entry's schema with its defaults). A pushed widget keeps its data while its source stays pushed.",
        schema: || {
            object(
                json!({
                    "id": id_schema("The widget's id (w_…)."),
                    "config": { "type": "object", "description": "Built-ins: the keys to change." },
                    "spec": { "type": "object", "description": "Declarative widgets: the whole new spec." }
                }),
                &["id"],
            )
        },
        read_only: false,
    },
    ToolDef {
        name: "widget_place",
        description: "Put a widget on a dashboard, at the end or at order (0 is first), in a size (its default when left out). A widget can be on many dashboards, once each.",
        schema: || {
            object(
                json!({
                    "widget_id": id_schema("The widget (w_…)."),
                    "dashboard_id": id_schema("The dashboard (d_…)."),
                    "size": size_schema(),
                    "order": { "type": "integer", "minimum": 0, "description": "Its place: 0 is first." }
                }),
                &["widget_id", "dashboard_id"],
            )
        },
        read_only: false,
    },
    ToolDef {
        name: "widget_move",
        description: "Move a widget to another place on a dashboard (0 is first; past the end is last).",
        schema: || {
            object(
                json!({
                    "widget_id": id_schema("The widget (w_…)."),
                    "dashboard_id": id_schema("The dashboard (d_…)."),
                    "to": { "type": "integer", "minimum": 0 }
                }),
                &["widget_id", "dashboard_id", "to"],
            )
        },
        read_only: false,
    },
    ToolDef {
        name: "widget_resize",
        description: "Resize a widget's tile on one dashboard.",
        schema: || {
            object(
                json!({
                    "widget_id": id_schema("The widget (w_…)."),
                    "dashboard_id": id_schema("The dashboard (d_…)."),
                    "size": size_schema()
                }),
                &["widget_id", "dashboard_id", "size"],
            )
        },
        read_only: false,
    },
    ToolDef {
        name: "widget_unplace",
        description: "Take a widget off a dashboard. The widget stays in the store (the person finds it under Newly created › Unplaced); nothing is deleted.",
        schema: || {
            object(
                json!({
                    "widget_id": id_schema("The widget (w_…)."),
                    "dashboard_id": id_schema("The dashboard (d_…).")
                }),
                &["widget_id", "dashboard_id"],
            )
        },
        read_only: false,
    },
    ToolDef {
        name: "widget_push_data",
        description: "Send the data a pushed widget shows (a widget whose spec source is {\"kind\": \"pushed\"} and that you made). It replaces the last push; the spec's layout maps its fields. At most 64 KB as JSON, nested at most 32 levels (arrays and objects inside each other), and one push per widget every 5 seconds.",
        schema: || {
            object(
                json!({
                    "widget_id": id_schema("The widget (w_…)."),
                    "data": { "description": "Any JSON: what the spec's layout reads." }
                }),
                &["widget_id", "data"],
            )
        },
        read_only: false,
    },
    ToolDef {
        name: "request_delete_dashboard",
        description: "Ask the person to delete a dashboard. This only asks: the request waits on that dashboard in the app, and nothing is deleted unless the person chooses Delete there. Its widgets stay in the store either way.",
        schema: || object(json!({ "id": id_schema("The dashboard (d_…).") }), &["id"]),
        read_only: false,
    },
    ToolDef {
        name: "request_discard_widget",
        description: "Ask the person to discard a widget (remove it from the store and every dashboard). This only asks: nothing is removed unless the person chooses Delete in the app.",
        schema: || object(json!({ "id": id_schema("The widget (w_…).") }), &["id"]),
        read_only: false,
    },
    ToolDef {
        name: "spec_validate",
        description: "Check a declarative widget spec without saving anything: valid, or the validator's messages (each a path and what's wrong).",
        schema: || {
            object(
                json!({ "spec": { "description": "The spec to check." } }),
                &["spec"],
            )
        },
        read_only: true,
    },
];

/// What [`Tools::call`] needs: the store, who is calling, and the limits so far.
pub struct Tools {
    store: Dashboards,
    identity: Identity,
    limits: Mutex<Limits>,
}

/// One agent's writes in the last minute, and when it last pushed to each widget.
#[derive(Default)]
struct Limits {
    writes: VecDeque<Instant>,
    pushes: HashMap<String, Instant>,
}

impl Limits {
    fn check(&mut self, push: Option<&str>, now: Instant) -> Result<(), Refusal> {
        while self
            .writes
            .front()
            .is_some_and(|at| now.duration_since(*at) >= WRITE_WINDOW)
        {
            self.writes.pop_front();
        }
        if self.writes.len() >= MAX_WRITES {
            let wait = self
                .writes
                .front()
                .map_or(WRITE_WINDOW, |at| WRITE_WINDOW - now.duration_since(*at));
            return Err(Refusal::new(
                "slow_down",
                format!(
                    "Slow down: at most {MAX_WRITES} changes a minute. Nothing was changed; try again in {} s.",
                    wait.as_secs().max(1)
                ),
            ));
        }
        if let Some(widget) = push
            && let Some(at) = self.pushes.get(widget)
            && now.duration_since(*at) < PUSH_EVERY
        {
            let wait = PUSH_EVERY - now.duration_since(*at);
            return Err(Refusal::new(
                "slow_down",
                format!(
                    "Slow down: one data push per widget every {} seconds. Nothing was saved; try again in {} s.",
                    PUSH_EVERY.as_secs(),
                    wait.as_secs().max(1)
                ),
            ));
        }
        Ok(())
    }

    fn note(&mut self, push: Option<&str>, now: Instant) {
        self.writes.push_back(now);
        if let Some(widget) = push {
            self.pushes.insert(widget.to_owned(), now);
        }
    }
}

// ---- inputs ----------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Query {
    #[serde(default)]
    query: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ById {
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Name {
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rename {
    id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Clone {
    id: String,
    name: String,
    #[serde(default)]
    duplicate_widgets: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Builtin {
    #[serde(rename = "type")]
    widget_type: String,
    #[serde(default)]
    config: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Create {
    #[serde(default)]
    builtin: Option<Builtin>,
    #[serde(default)]
    spec: Option<Value>,
    #[serde(default)]
    dashboard_id: Option<String>,
    #[serde(default)]
    size: Option<Size>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Update {
    id: String,
    #[serde(default)]
    config: Option<Value>,
    #[serde(default)]
    spec: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Place {
    widget_id: String,
    dashboard_id: String,
    #[serde(default)]
    size: Option<Size>,
    #[serde(default)]
    order: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Move {
    widget_id: String,
    dashboard_id: String,
    to: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Resize {
    widget_id: String,
    dashboard_id: String,
    size: Size,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Unplace {
    widget_id: String,
    dashboard_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Push {
    widget_id: String,
    data: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Validate {
    spec: Value,
}

/// A place on a dashboard, as the schema says: 0 (first) or more. Past the end is last.
fn place(key: &str, at: i64) -> Result<(), Refusal> {
    if at < 0 {
        return Err(Refusal::new(
            "invalid_input",
            format!(
                "That tool's input isn't valid: {key} is a place on the dashboard, 0 (first) or more."
            ),
        ));
    }
    Ok(())
}

fn input<T: serde::de::DeserializeOwned>(args: &Map<String, Value>) -> Result<T, Refusal> {
    serde_json::from_value(Value::Object(args.clone())).map_err(|e| {
        Refusal::new(
            "invalid_input",
            format!("That tool's input isn't valid: {e}."),
        )
    })
}

// ---- answers ---------------------------------------------------------------------------------

/// A widget as the tools show it: as stored, but a pushed widget's data summarised (its size and
/// when it came), so a read stays small; and why it isn't shown, when it fails today's checks.
fn widget_out(widget: &Widget, problem: Option<&String>) -> Value {
    let mut out = serde_json::to_value(widget).unwrap_or(Value::Null);
    if let (
        Body::Declarative {
            state: Some(state), ..
        },
        Some(map),
    ) = (&widget.body, out.as_object_mut())
    {
        map.insert(
            "state".into(),
            json!({
                "pushed_at": state.get("pushedAt"),
                "data_bytes": state.get("data").map_or(0, spec::json_len),
            }),
        );
    }
    if let (Some(problem), Some(map)) = (problem, out.as_object_mut()) {
        map.insert("problem".into(), Value::String(problem.clone()));
    }
    out
}

impl Tools {
    pub fn new(store: Dashboards, identity: Identity) -> Self {
        Self {
            store,
            identity,
            limits: Mutex::new(Limits::default()),
        }
    }

    /// Runs one tool. `None` when there's no tool by that name.
    pub fn call(&self, name: &str, args: &Map<String, Value>) -> Option<Answer> {
        let answer = match name {
            "catalog_search" => self.catalog_search(args),
            "dashboards_list" => self.dashboards_list(args),
            "dashboard_get" => self.dashboard_get(args),
            "spec_validate" => spec_validate(args),
            "dashboard_create" => input::<Name>(args).and_then(|i| {
                self.write(None, |_| Ok(vec![Op::CreateDashboard { name: i.name }]))
                    .map(|(id, rev)| json!({ "id": id, "rev": rev }))
            }),
            "dashboard_rename" => input::<Rename>(args).and_then(|i| {
                let id = i.id.clone();
                self.write(None, |_| {
                    Ok(vec![Op::RenameDashboard {
                        id: i.id,
                        name: i.name,
                    }])
                })
                .map(|(_, rev)| json!({ "id": id, "rev": rev }))
            }),
            "dashboard_clone" => input::<Clone>(args).and_then(|i| {
                self.write(None, |_| {
                    Ok(vec![Op::CloneDashboard {
                        id: i.id,
                        name: i.name,
                        duplicate_widgets: i.duplicate_widgets,
                    }])
                })
                .map(|(id, rev)| json!({ "id": id, "rev": rev }))
            }),
            "widget_create" => self.widget_create(args),
            "widget_update" => self.widget_update(args),
            "widget_place" => input::<Place>(args).and_then(|i| {
                if let Some(order) = i.order {
                    place("order", order)?;
                }
                let at = json!({ "widget_id": i.widget_id, "dashboard_id": i.dashboard_id });
                self.write(None, |_| {
                    let mut ops = vec![Op::PlaceWidget {
                        dashboard_id: i.dashboard_id.clone(),
                        widget_id: i.widget_id.clone(),
                        size: i.size,
                    }];
                    if let Some(to) = i.order {
                        ops.push(Op::MoveWidget {
                            dashboard_id: i.dashboard_id,
                            widget_id: i.widget_id,
                            to,
                        });
                    }
                    Ok(ops)
                })
                .map(|(_, rev)| with_rev(at, rev))
            }),
            "widget_move" => input::<Move>(args).and_then(|i| {
                place("to", i.to)?;
                let at = json!({ "widget_id": i.widget_id, "dashboard_id": i.dashboard_id });
                self.write(None, |_| {
                    Ok(vec![Op::MoveWidget {
                        dashboard_id: i.dashboard_id,
                        widget_id: i.widget_id,
                        to: i.to,
                    }])
                })
                .map(|(_, rev)| with_rev(at, rev))
            }),
            "widget_resize" => input::<Resize>(args).and_then(|i| {
                let at = json!({ "widget_id": i.widget_id, "dashboard_id": i.dashboard_id });
                self.write(None, |_| {
                    Ok(vec![Op::ResizeWidget {
                        dashboard_id: i.dashboard_id,
                        widget_id: i.widget_id,
                        size: i.size,
                    }])
                })
                .map(|(_, rev)| with_rev(at, rev))
            }),
            "widget_unplace" => input::<Unplace>(args).and_then(|i| {
                let at = json!({ "widget_id": i.widget_id, "dashboard_id": i.dashboard_id });
                self.write(None, |_| {
                    Ok(vec![Op::UnplaceWidget {
                        dashboard_id: i.dashboard_id,
                        widget_id: i.widget_id,
                    }])
                })
                .map(|(_, rev)| with_rev(at, rev))
            }),
            "widget_push_data" => input::<Push>(args).and_then(|i| {
                let widget = i.widget_id.clone();
                self.write(Some(&widget), |_| {
                    Ok(vec![Op::PushData {
                        id: i.widget_id,
                        data: i.data,
                    }])
                })
                .map(|(_, rev)| json!({ "widget_id": widget, "rev": rev }))
            }),
            "request_delete_dashboard" => input::<ById>(args).and_then(|i| {
                self.request(
                    PendingAction::DeleteDashboard,
                    i.id,
                    "delete that dashboard",
                )
            }),
            "request_discard_widget" => input::<ById>(args).and_then(|i| {
                self.request(PendingAction::DeleteWidget, i.id, "discard that widget")
            }),
            _ => return None,
        };
        Some(answer)
    }

    /// One write as this agent: the identity first (a write needs a fleet agent), then the
    /// limits, then the store, which builds the ops from the file as it is under its lock.
    fn write(
        &self,
        push: Option<&str>,
        build: impl FnOnce(&StoreFile) -> Result<Vec<Op>, String>,
    ) -> Result<(Option<String>, u64), Refusal> {
        let actor = self
            .identity
            .actor()
            .map_err(|message| Refusal::new("not_a_fleet_agent", message))?;
        let mut limits = self.limits.lock().unwrap_or_else(|p| p.into_inner());
        limits.check(push, Instant::now())?;
        let applied = self
            .store
            .apply_with(&actor, build)
            .map_err(Refusal::store)?;
        limits.note(push, Instant::now());
        Ok((applied.id, applied.view.rev))
    }

    fn request(&self, action: PendingAction, target: String, what: &str) -> Answer {
        let (id, rev) = self.write(None, |_| Ok(vec![Op::RequestDelete { action, target }]))?;
        Ok(json!({
            "request_id": id,
            "status": "waiting",
            "message": format!("Asked. This only asks: nothing is deleted unless the person using rlx chooses to {what} in the app."),
            "rev": rev,
        }))
    }

    fn catalog_search(&self, args: &Map<String, Value>) -> Answer {
        let query = input::<Query>(args)?.query.unwrap_or_default();
        Ok(json!({ "version": catalog::version(), "entries": catalog::search(&query) }))
    }

    fn dashboards_list(&self, args: &Map<String, Value>) -> Answer {
        input::<Empty>(args)?;
        self.store.read_fresh().map_err(Refusal::store)?;
        let view = self.store.view();
        let dashboards: Vec<Value> = view
            .dashboards
            .iter()
            .map(|d| {
                json!({
                    "id": d.id,
                    "name": d.name,
                    "widgets": d.placements.len(),
                    "updated_at": d.updated_at,
                })
            })
            .collect();
        Ok(json!({ "dashboards": dashboards }))
    }

    fn dashboard_get(&self, args: &Map<String, Value>) -> Answer {
        let id = input::<ById>(args)?.id;
        self.store.read_fresh().map_err(Refusal::store)?;
        let view = self.store.view();
        let dashboard = view
            .dashboards
            .iter()
            .find(|d| d.id == id)
            .ok_or_else(|| Refusal::store("That dashboard isn't there any more.".into()))?;
        let placements: Vec<Value> = dashboard
            .placements
            .iter()
            .map(|p| {
                let widget = view.widgets.iter().find(|w| w.id == p.widget_id);
                json!({
                    "order": p.order,
                    "size": p.size,
                    "widget": widget.map(|w| widget_out(w, view.problems.get(&w.id))),
                })
            })
            .collect();
        let shown: Vec<&str> = dashboard
            .placements
            .iter()
            .map(|p| p.widget_id.as_str())
            .collect();
        let requests: Vec<&store::Pending> = view
            .pending
            .iter()
            .filter(|p| match p.action {
                PendingAction::DeleteDashboard => p.target == dashboard.id,
                PendingAction::DeleteWidget => shown.contains(&p.target.as_str()),
            })
            .collect();
        Ok(json!({
            "id": dashboard.id,
            "name": dashboard.name,
            "created_at": dashboard.created_at,
            "updated_at": dashboard.updated_at,
            "placements": placements,
            "requests": requests,
        }))
    }

    fn widget_create(&self, args: &Map<String, Value>) -> Answer {
        let i = input::<Create>(args)?;
        let widget = match (i.builtin, i.spec) {
            (Some(b), None) => NewWidget::Builtin {
                widget_type: b.widget_type,
                config: b.config,
            },
            (None, Some(spec)) => NewWidget::Declarative { spec },
            _ => {
                return Err(Refusal::new(
                    "invalid_input",
                    "Give either builtin ({type, config}) or spec, not both.",
                ));
            }
        };
        let placed = i.dashboard_id.clone();
        let (id, rev) = self.write(None, |_| {
            Ok(vec![Op::AddWidget {
                widget,
                dashboard_id: i.dashboard_id,
                size: i.size,
            }])
        })?;
        Ok(json!({ "id": id, "dashboard_id": placed, "rev": rev }))
    }

    fn widget_update(&self, args: &Map<String, Value>) -> Answer {
        let i = input::<Update>(args)?;
        let id = i.id.clone();
        let (_, rev) = self.write(None, |file| {
            // A partial config: merged onto the current one, under the store's lock, so a change
            // another process made a moment ago isn't lost (the store replaces the whole config).
            let config = match (i.config, file.widgets.iter().find(|w| w.id == i.id)) {
                (
                    Some(Value::Object(partial)),
                    Some(Widget {
                        body:
                            Body::Builtin {
                                config: Value::Object(current),
                                ..
                            },
                        ..
                    }),
                ) => {
                    let mut merged = current.clone();
                    merged.extend(partial);
                    Some(Value::Object(merged))
                }
                (config, _) => config,
            };
            Ok(vec![Op::UpdateWidget {
                id: i.id,
                config,
                spec: i.spec,
            }])
        })?;
        Ok(json!({ "id": id, "rev": rev }))
    }
}

fn with_rev(mut at: Value, rev: u64) -> Value {
    if let Some(map) = at.as_object_mut() {
        map.insert("rev".into(), rev.into());
    }
    at
}

fn spec_validate(args: &Map<String, Value>) -> Answer {
    let spec = input::<Validate>(args)?.spec;
    let errors = spec::validate_spec(&spec).err().unwrap_or_default();
    Ok(json!({
        "valid": errors.is_empty(),
        "errors": errors.iter().map(|e| json!({ "path": e.path, "message": e.message })).collect::<Vec<_>>(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sixty_writes_a_minute_then_a_calm_slow_down() {
        let mut limits = Limits::default();
        let start = Instant::now();
        for _ in 0..MAX_WRITES {
            limits.check(None, start).expect("within the limit");
            limits.note(None, start);
        }
        let refused = limits.check(None, start).expect_err("the 61st");
        assert_eq!(refused.code, "slow_down");
        assert!(
            refused.message.starts_with("Slow down:"),
            "{}",
            refused.message
        );
        // A minute after the first, there's room again.
        limits
            .check(None, start + WRITE_WINDOW)
            .expect("a minute later");
    }

    #[test]
    fn one_push_per_widget_every_five_seconds() {
        let mut limits = Limits::default();
        let start = Instant::now();
        limits.check(Some("w_a"), start).expect("first");
        limits.note(Some("w_a"), start);
        let refused = limits
            .check(Some("w_a"), start + Duration::from_secs(4))
            .expect_err("too soon");
        assert_eq!(refused.code, "slow_down");
        limits
            .check(Some("w_b"), start + Duration::from_secs(1))
            .expect("another widget");
        limits
            .check(Some("w_a"), start + PUSH_EVERY)
            .expect("five seconds on");
    }
}
