//! The agents' tool server as an agent meets it: the built binary started with `mcp`, spoken to
//! over stdin and stdout (MCP's JSON-RPC lines), on a temp store dir (RLXAPP_DASHBOARDS_DIR, which
//! the debug build honours), with a fake rlx for the identity lookup. Never the app's data dir,
//! never a real rlx. As on a person's machine, the app has run first and made the store's file
//! (only the app makes it). The fake rlx is a shell script, so the tests that need a fleet agent
//! run on Unix; the rest run everywhere.
#![cfg_attr(not(unix), allow(dead_code, unused_imports))]

use rlxapp_lib::dashboards::store::{
    AGENT_REFUSED, Actor, Dashboards, NOT_THERE, Op, PUT_BACK, PendingAction, StoreFile,
};
use rlxapp_lib::dashboards::{WATCH_EVERY, Watcher};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The documented tools (docs/architecture.md "Agent tools"), and no others.
const TOOLS: [&str; 16] = [
    "catalog_search",
    "dashboard_clone",
    "dashboard_create",
    "dashboard_get",
    "dashboard_rename",
    "dashboards_list",
    "request_delete_dashboard",
    "request_discard_widget",
    "spec_validate",
    "widget_create",
    "widget_move",
    "widget_place",
    "widget_push_data",
    "widget_resize",
    "widget_unplace",
    "widget_update",
];

/// The fleet rows the fake rlx lists: two agents of one project.
const ROW: &str = "agt_coder1";
const OTHER_ROW: &str = "agt_coder2";
const ACTOR: &str = "agent:prj_one.coder-1";

struct TempDir(PathBuf);

impl TempDir {
    /// A temp dir whose store the app has made (an empty store, as at a first run).
    fn new(name: &str) -> Self {
        let dir = Self::bare(name);
        drop(app(&dir));
        dir
    }

    /// A temp dir with no store: the app has never run there.
    fn bare(name: &str) -> Self {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "rlxapp-mcp-{name}-{}-{}",
            std::process::id(),
            COUNT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("bin")).expect("temp dir");
        Self(dir)
    }

    fn store(&self) -> PathBuf {
        self.0.join("store")
    }

    fn file(&self) -> StoreFile {
        let bytes = std::fs::read(self.store().join("dashboards.json")).expect("the store file");
        serde_json::from_slice(&bytes).expect("the store file parses")
    }

    /// The store dir's entries, sorted.
    fn entries(&self) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(self.store())
            .map(|entries| {
                entries
                    .flatten()
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    /// The rlx calls the fake rlx saw, one per line.
    fn rlx_calls(&self) -> Vec<String> {
        std::fs::read_to_string(self.0.join("rlx.log"))
            .unwrap_or_default()
            .lines()
            .map(str::to_owned)
            .collect()
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The app's store on `dir`'s store dir, as the app opens it (it makes the file).
fn app(dir: &TempDir) -> Dashboards {
    Dashboards::open(
        dir.store(),
        Box::new(rlxapp_lib::dashboards::store::unix_ms),
        None,
    )
}

/// A stand-in rlx: logs each call and prints the listings (rlx 0.10.2.1's shapes, trimmed).
/// `every` makes it an rlx with `fleet ls --every-project`; without it that call fails, as an
/// rlx without the option does.
#[cfg(unix)]
fn fake_rlx(dir: &TempDir, every: bool) {
    use std::os::unix::fs::PermissionsExt;
    let rows = json!([
        { "agent": { "id": ROW, "project_id": "prj_one", "label": "coder-1" }, "state": "live" },
        { "agent": { "id": OTHER_ROW, "project_id": "prj_one", "label": "coder-2" }, "state": "live" }
    ]);
    let listing = json!({ "project": { "id": "prj_one", "codename": "app" }, "name": "App", "codename": "app", "agents": rows });
    let projects = json!([
        { "id": "prj_zero", "codename": null, "name": "Not in the fleet" },
        { "id": "prj_one", "codename": "app", "name": "App" }
    ]);
    std::fs::write(dir.0.join("listing.json"), listing.to_string()).expect("listing");
    std::fs::write(dir.0.join("projects.json"), projects.to_string()).expect("projects");
    let every_line = json!({ "kind": "project", "project": listing }).to_string();
    std::fs::write(
        dir.0.join("every.json"),
        format!("{every_line}\n{{\"kind\":\"synced\",\"projects\":1}}\n"),
    )
    .expect("every");
    let d = dir.0.display();
    let every_case = if every {
        format!("  *--every-project*) cat '{d}/every.json' ;;")
    } else {
        "  *--every-project*) echo '{\"error\":\"no such option\"}'; exit 2 ;;".to_owned()
    };
    let script = format!(
        "#!/bin/sh\necho \"$*\" >> '{d}/rlx.log'\ncase \"$*\" in\n{every_case}\n  \"--json project list\") cat '{d}/projects.json' ;;\n  \"--json fleet ls --all --project prj_one\") cat '{d}/listing.json' ;;\n  *) echo '{{}}'; exit 1 ;;\nesac\n"
    );
    let path = dir.0.join("bin/rlx");
    std::fs::write(&path, script).expect("fake rlx");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
}

/// The server under test, and a minimal MCP client for it.
struct Client {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    next: u64,
}

impl Client {
    /// `rlxapp mcp` on `dir`'s store, as fleet row `row` (none: not a fleet agent), with only the
    /// fake rlx's dir and the system's on PATH, and HOME in the temp dir (so no real rlx is
    /// found anywhere).
    fn start(dir: &TempDir, row: Option<&str>) -> Self {
        let mut command = Command::new(env!("CARGO_BIN_EXE_rlxapp"));
        command
            .arg("mcp")
            .env("RLXAPP_DASHBOARDS_DIR", dir.store())
            .env("HOME", &dir.0)
            .env("USERPROFILE", &dir.0)
            .env(
                "PATH",
                std::env::join_paths([dir.0.join("bin"), "/usr/bin".into(), "/bin".into()])
                    .expect("PATH"),
            )
            .env_remove("RLX_HOME")
            .env_remove("AISQUARE_HOME")
            .env_remove("AISQUARE_FLEET_AGENT")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        if let Some(row) = row {
            command.env("AISQUARE_FLEET_AGENT", row);
        }
        let mut child = command.spawn().expect("rlxapp mcp starts");
        let stdin = child.stdin.take();
        let stdout = BufReader::new(child.stdout.take().expect("stdout"));
        let mut client = Self {
            child,
            stdin,
            stdout,
            next: 1,
        };
        let init = client.request(
            "initialize",
            json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "rlxapp-test", "version": "0" } }),
        );
        let result = &init["result"];
        assert_eq!(result["protocolVersion"], "2025-06-18", "{init}");
        assert_eq!(result["serverInfo"]["name"], "rlx-dashboards");
        assert!(result["capabilities"]["tools"].is_object());
        client.send(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
        client
    }

    fn send(&mut self, message: Value) {
        let stdin = self.stdin.as_mut().expect("stdin open");
        writeln!(stdin, "{message}").expect("write");
        stdin.flush().expect("flush");
    }

    /// One request and its response (notifications on the way are skipped).
    fn request(&mut self, method: &str, params: Value) -> Value {
        let id = self.next;
        self.next += 1;
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        loop {
            let mut line = String::new();
            let read = self.stdout.read_line(&mut line).expect("read");
            assert!(read > 0, "the server closed stdout during {method}");
            let message: Value = serde_json::from_str(&line).expect("a JSON-RPC line");
            if message["id"] == id {
                return message;
            }
        }
    }

    /// Sends a tools/call without waiting for its answer; its request id.
    fn send_call(&mut self, name: &str, args: Value) -> u64 {
        let id = self.next;
        self.next += 1;
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": name, "arguments": args } }));
        id
    }

    /// The responses to `ids`, in whatever order they come, by id.
    fn responses(&mut self, ids: &[u64]) -> std::collections::HashMap<u64, Value> {
        let mut got = std::collections::HashMap::new();
        while got.len() < ids.len() {
            let mut line = String::new();
            let read = self.stdout.read_line(&mut line).expect("read");
            assert!(read > 0, "the server closed stdout");
            let message: Value = serde_json::from_str(&line).expect("a JSON-RPC line");
            if let Some(id) = message["id"].as_u64().filter(|id| ids.contains(id)) {
                got.insert(id, message);
            }
        }
        got
    }

    fn tools(&mut self) -> Vec<Value> {
        let listed = self.request("tools/list", json!({}));
        listed["result"]["tools"].as_array().expect("tools").clone()
    }

    /// A tool call's result (an MCP result; a tool error is a result too).
    fn call(&mut self, name: &str, args: Value) -> Value {
        let response = self.request("tools/call", json!({ "name": name, "arguments": args }));
        assert!(response.get("error").is_none(), "{name}: {response}");
        response["result"].clone()
    }

    /// A call that must succeed: its structured answer.
    fn ok(&mut self, name: &str, args: Value) -> Value {
        let result = self.call(name, args);
        assert_ne!(result["isError"], true, "{name} refused: {result}");
        let text = result["content"][0]["text"].as_str().expect("text");
        let value: Value = serde_json::from_str(text).expect("the text is the JSON");
        assert_eq!(value, result["structuredContent"]);
        value
    }

    /// A call that must be refused: its code and its sentence (the text, as it is).
    fn refused(&mut self, name: &str, args: Value) -> (String, String) {
        let result = self.call(name, args);
        assert_eq!(
            result["isError"], true,
            "{name} should be refused: {result}"
        );
        let text = result["content"][0]["text"]
            .as_str()
            .expect("text")
            .to_owned();
        assert_eq!(result["structuredContent"]["message"], text.as_str());
        let code = result["structuredContent"]["code"]
            .as_str()
            .expect("code")
            .to_owned();
        (code, text)
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        // Closing stdin ends the server.
        drop(self.stdin.take());
        let start = std::time::Instant::now();
        while start.elapsed() < std::time::Duration::from_secs(5) {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn pushed_spec(title: &str) -> Value {
    json!({
        "specVersion": 1,
        "id": "build-status",
        "title": title,
        "source": { "kind": "pushed" },
        "mode": "silent",
        "layout": { "kind": "list", "items": "builds", "title": "name", "subtitle": "state" },
        "empty": "No builds yet."
    })
}

#[test]
fn tools_list_is_exactly_the_documented_set_with_no_delete_or_resolve() {
    let dir = TempDir::new("list");
    let mut client = Client::start(&dir, None);
    let tools = client.tools();
    let mut names: Vec<&str> = tools
        .iter()
        .map(|t| t["name"].as_str().expect("name"))
        .collect();
    names.sort_unstable();
    assert_eq!(names, TOOLS);
    for tool in &tools {
        let name = tool["name"].as_str().expect("name");
        assert!(
            !name.starts_with("delete")
                && !name.starts_with("discard")
                && !name.contains("resolve"),
            "{name}"
        );
        assert_eq!(tool["inputSchema"]["type"], "object", "{name}");
        assert_eq!(tool["annotations"]["destructiveHint"], false, "{name}");
    }
    // No tool answers a request, by any name.
    let response = client.request(
        "tools/call",
        json!({ "name": "resolve_pending", "arguments": { "id": "p_x", "confirm": true } }),
    );
    assert!(response.get("error").is_some(), "{response}");
}

#[test]
fn writes_need_a_fleet_agent_and_reads_do_not() {
    let dir = TempDir::new("no-agent");
    let mut client = Client::start(&dir, None);
    assert_eq!(
        client.ok("dashboards_list", json!({}))["dashboards"],
        json!([])
    );
    assert_eq!(
        client.ok("catalog_search", json!({}))["entries"]
            .as_array()
            .map(Vec::len),
        Some(5)
    );
    let rev = dir.file().rev;
    let (code, text) = client.refused("dashboard_create", json!({ "name": "Ops" }));
    assert_eq!(code, "not_a_fleet_agent");
    assert!(
        text.starts_with("Run this from an rlx fleet agent"),
        "{text}"
    );
    assert_eq!(dir.file().rev, rev, "nothing written");
    assert!(dir.rlx_calls().is_empty(), "no rlx call without a row id");
}

#[cfg(unix)]
#[test]
fn a_row_rlx_does_not_list_is_refused_and_the_failure_stands_a_minute() {
    let dir = TempDir::new("unknown-row");
    fake_rlx(&dir, false);
    let mut client = Client::start(&dir, Some("agt_nobody"));
    let (code, text) = client.refused("dashboard_create", json!({ "name": "Ops" }));
    assert_eq!(code, "not_a_fleet_agent");
    assert!(
        text.starts_with("rlx doesn't list the fleet agent agt_nobody"),
        "{text}"
    );
    assert!(
        text.ends_with("This server asks rlx again in 60 s."),
        "{text}"
    );
    let asked = dir.rlx_calls().len();
    // The failure stands for a minute: more writes cost no more listings.
    for _ in 0..3 {
        let (code, text) = client.refused("dashboard_create", json!({ "name": "Ops" }));
        assert_eq!(code, "not_a_fleet_agent");
        assert!(text.contains("This server asks rlx again in"), "{text}");
    }
    assert_eq!(
        dir.rlx_calls().len(),
        asked,
        "no listing while the failure stands"
    );
    assert_eq!(
        client.ok("dashboards_list", json!({}))["dashboards"],
        json!([]),
        "reads still work"
    );
}

#[cfg(unix)]
#[test]
fn the_agent_is_looked_up_once_from_rlxs_listing_and_recorded_as_project_dot_label() {
    let dir = TempDir::new("identity");
    fake_rlx(&dir, false);
    let mut client = Client::start(&dir, Some(ROW));
    client.ok("dashboard_create", json!({ "name": "One" }));
    client.ok("dashboard_create", json!({ "name": "Two" }));
    // An rlx without --every-project: the project list, then the fleet project's listing; once.
    assert_eq!(
        dir.rlx_calls(),
        [
            "--json fleet ls --all --every-project",
            "--json project list",
            "--json fleet ls --all --project prj_one"
        ]
    );
    let created = client.ok(
        "widget_create",
        json!({ "builtin": { "type": "stopwatch" } }),
    )["id"]
        .clone();
    let file = dir.file();
    let widget = file
        .widgets
        .iter()
        .find(|w| json!(w.id) == created)
        .expect("made");
    assert_eq!(widget.created_by.to_string(), ACTOR);
    assert_eq!(dir.rlx_calls().len(), 3, "kept for the process's life");

    // An rlx with the one-shot listing: one call.
    let every = TempDir::new("identity-every");
    fake_rlx(&every, true);
    let mut client = Client::start(&every, Some(OTHER_ROW));
    client.ok("dashboard_create", json!({ "name": "One" }));
    assert_eq!(every.rlx_calls(), ["--json fleet ls --all --every-project"]);
    assert_eq!(every.file().dashboards.len(), 1);
}

#[cfg(unix)]
#[test]
fn every_tool_does_its_job_and_refuses_with_the_stores_own_words() {
    let dir = TempDir::new("tools");
    fake_rlx(&dir, false);
    let mut client = Client::start(&dir, Some(ROW));

    // The catalog, as the store's catalog JSON has it.
    let all = client.ok("catalog_search", json!({}));
    assert_eq!(all["entries"].as_array().map(Vec::len), Some(5));
    let alarm = client.ok("catalog_search", json!({ "query": "alarm" }));
    assert_eq!(alarm["entries"][0]["id"], "alarm");
    assert_eq!(alarm["entries"][0]["config"]["required"], json!(["time"]));
    assert!(alarm["entries"][0]["state"].is_object());
    assert_eq!(
        client.ok("catalog_search", json!({ "query": "spaceship" }))["entries"],
        json!([])
    );
    let (code, _) = client.refused("catalog_search", json!({ "words": "x" }));
    assert_eq!(code, "invalid_input");

    // Dashboards: create, rename, clone.
    let ops = client.ok("dashboard_create", json!({ "name": "Ops" }))["id"]
        .as_str()
        .expect("id")
        .to_owned();
    let (code, text) = client.refused("dashboard_create", json!({ "name": "ops" }));
    assert_eq!(
        (code.as_str(), text.as_str()),
        ("refused", "There's already a dashboard called “ops”.")
    );
    client.ok(
        "dashboard_rename",
        json!({ "id": ops, "name": "Operations" }),
    );
    let (_, text) = client.refused(
        "dashboard_rename",
        json!({ "id": "d_missing", "name": "X" }),
    );
    assert_eq!(text, "That dashboard isn't there any more.");
    let (_, text) = client.refused("dashboard_create", json!({ "name": "  " }));
    assert_eq!(text, "A dashboard needs a name.");

    // Widgets: a built-in (checked against its schema), a pushed declarative one.
    let (_, text) = client.refused("widget_create", json!({ "builtin": { "type": "alarm" } }));
    assert_eq!(
        text,
        "The Alarm settings aren't valid: config.time is required"
    );
    let (code, _) = client.refused(
        "widget_create",
        json!({ "builtin": { "type": "timer" }, "spec": pushed_spec("x") }),
    );
    assert_eq!(code, "invalid_input");
    let pomodoro = client.ok(
        "widget_create",
        json!({ "builtin": { "type": "pomodoro", "config": { "workMinutes": 50 } }, "dashboard_id": ops, "size": "m" }),
    );
    let pomodoro = pomodoro["id"].as_str().expect("id").to_owned();
    let mut bad = pushed_spec("Builds");
    bad["layout"]["kind"] = json!("carousel");
    let (code, text) = client.refused("widget_create", json!({ "spec": bad }));
    assert_eq!(code, "refused");
    assert!(
        text.starts_with("The widget description isn't valid: layout.kind must be one of"),
        "{text}"
    );
    let builds = client.ok("widget_create", json!({ "spec": pushed_spec("Builds") }))["id"]
        .as_str()
        .expect("id")
        .to_owned();

    // A partial config is merged onto the current one.
    client.ok(
        "widget_update",
        json!({ "id": pomodoro, "config": { "breakMinutes": 10 } }),
    );
    let file = dir.file();
    let stored = serde_json::to_value(file.widgets.iter().find(|w| w.id == pomodoro).expect("w"))
        .expect("json");
    assert_eq!(
        stored["config"],
        json!({ "workMinutes": 50, "breakMinutes": 10 })
    );
    let (_, text) = client.refused(
        "widget_update",
        json!({ "id": pomodoro, "config": { "breakMinutes": 0 } }),
    );
    assert!(
        text.starts_with("The Pomodoro settings aren't valid:"),
        "{text}"
    );
    let (_, text) = client.refused(
        "widget_update",
        json!({ "id": builds, "config": { "x": 1 } }),
    );
    assert_eq!(text, "A declarative widget changes by its spec.");
    client.ok(
        "widget_update",
        json!({ "id": builds, "spec": pushed_spec("CI builds") }),
    );

    // Placing, moving, resizing, unplacing. A place is 0 (first) or more, as the schema says.
    let (code, text) = client.refused(
        "widget_place",
        json!({ "widget_id": builds, "dashboard_id": ops, "order": -1 }),
    );
    assert_eq!(code, "invalid_input");
    assert_eq!(
        text,
        "That tool's input isn't valid: order is a place on the dashboard, 0 (first) or more."
    );
    assert_eq!(dir.file().dashboards[0].placements.len(), 1, "not placed");
    let at = client.ok(
        "widget_place",
        json!({ "widget_id": builds, "dashboard_id": ops, "order": 0 }),
    );
    assert_eq!(at["widget_id"], builds.as_str());
    let (_, text) = client.refused(
        "widget_place",
        json!({ "widget_id": builds, "dashboard_id": ops }),
    );
    assert_eq!(text, "That widget is already on this dashboard.");
    let order: Vec<String> = dir.file().dashboards[0]
        .placements
        .iter()
        .map(|p| p.widget_id.clone())
        .collect();
    assert_eq!(order, [builds.clone(), pomodoro.clone()], "placed first");
    let rev = dir.file().rev;
    let (code, text) = client.refused(
        "widget_move",
        json!({ "widget_id": builds, "dashboard_id": ops, "to": -1 }),
    );
    assert_eq!(code, "invalid_input");
    assert_eq!(
        text,
        "That tool's input isn't valid: to is a place on the dashboard, 0 (first) or more."
    );
    assert_eq!(dir.file().rev, rev, "nothing written");
    client.ok(
        "widget_move",
        json!({ "widget_id": builds, "dashboard_id": ops, "to": 9 }),
    );
    client.ok(
        "widget_resize",
        json!({ "widget_id": builds, "dashboard_id": ops, "size": "l" }),
    );
    let (code, _) = client.refused(
        "widget_resize",
        json!({ "widget_id": builds, "dashboard_id": ops, "size": "xl" }),
    );
    assert_eq!(code, "invalid_input");
    let copy = client.ok("dashboard_clone", json!({ "id": ops, "name": "Ops copy" }))["id"]
        .as_str()
        .expect("id")
        .to_owned();
    client.ok(
        "widget_unplace",
        json!({ "widget_id": builds, "dashboard_id": copy }),
    );
    let (_, text) = client.refused(
        "widget_unplace",
        json!({ "widget_id": builds, "dashboard_id": copy }),
    );
    assert_eq!(text, "That widget isn't on this dashboard.");
    let (_, text) = client.refused(
        "dashboard_clone",
        json!({ "id": "d_missing", "name": "Copy" }),
    );
    assert_eq!(text, "That dashboard isn't there any more.");

    // Pushed data: at most 64 KB, then one push per widget every 5 s.
    let (code, text) = client.refused(
        "widget_push_data",
        json!({ "widget_id": builds, "data": "x".repeat(64 * 1024) }),
    );
    assert_eq!(
        (code.as_str(), text.as_str()),
        ("refused", "That data is over 64 KB, so it wasn't saved.")
    );
    let (_, text) = client.refused(
        "widget_push_data",
        json!({ "widget_id": pomodoro, "data": {} }),
    );
    assert_eq!(
        text,
        "Only a widget whose source is pushed takes pushed data."
    );
    let data = json!({ "builds": [{ "name": "main", "state": "passed" }] });
    client.ok(
        "widget_push_data",
        json!({ "widget_id": builds, "data": data }),
    );
    let (code, text) = client.refused(
        "widget_push_data",
        json!({ "widget_id": builds, "data": {} }),
    );
    assert_eq!(code, "slow_down");
    assert!(
        text.starts_with("Slow down: one data push per widget every 5 seconds."),
        "{text}"
    );
    let file = dir.file();
    let stored = serde_json::to_value(file.widgets.iter().find(|w| w.id == builds).expect("w"))
        .expect("json");
    assert_eq!(
        stored["state"]["data"], data,
        "the first push, kept with the widget"
    );

    // dashboard_get: placements with their widgets (pushed data summarised), and waiting requests.
    let got = client.ok("dashboard_get", json!({ "id": ops }));
    assert_eq!(got["name"], "Operations");
    assert_eq!(got["placements"][1]["widget"]["id"], builds.as_str());
    assert_eq!(got["placements"][1]["size"], "l");
    assert_eq!(got["placements"][1]["widget"]["created_by"], ACTOR);
    assert!(
        got["placements"][1]["widget"]["state"]["data_bytes"]
            .as_u64()
            .is_some_and(|n| n > 0)
    );
    assert!(
        got["placements"][1]["widget"]["state"]
            .get("data")
            .is_none()
    );
    let (_, text) = client.refused("dashboard_get", json!({ "id": "d_missing" }));
    assert_eq!(text, "That dashboard isn't there any more.");

    // Deletes are only requests.
    let asked = client.ok("request_delete_dashboard", json!({ "id": copy }));
    assert_eq!(asked["status"], "waiting");
    assert!(
        asked["message"]
            .as_str()
            .expect("message")
            .contains("only asks")
    );
    let again = client.ok("request_delete_dashboard", json!({ "id": copy }));
    assert_eq!(again["request_id"], asked["request_id"], "asked once");
    let discard = client.ok("request_discard_widget", json!({ "id": pomodoro }));
    assert_eq!(discard["status"], "waiting");
    let (_, text) = client.refused("request_discard_widget", json!({ "id": "w_missing" }));
    assert_eq!(text, "That widget isn't there any more.");
    let listed = client.ok("dashboards_list", json!({}));
    assert_eq!(
        listed["dashboards"].as_array().map(Vec::len),
        Some(2),
        "nothing deleted"
    );
    assert_eq!(
        listed["dashboards"][0],
        json!({ "id": ops, "name": "Operations", "widgets": 2, "updated_at": listed["dashboards"][0]["updated_at"] })
    );
    let got = client.ok("dashboard_get", json!({ "id": ops }));
    assert_eq!(
        got["requests"].as_array().map(Vec::len),
        Some(1),
        "the discard request, on the dashboard showing it"
    );
    assert_eq!(dir.file().widgets.len(), 2);

    // Only the app's own command (the person's Delete, `resolve_pending` as the user) deletes.
    let app = Dashboards::open(
        dir.store(),
        Box::new(rlxapp_lib::dashboards::store::unix_ms),
        None,
    );
    let request = asked["request_id"].as_str().expect("id").to_owned();
    let agent = Actor::agent("prj_one.coder-1").expect("label");
    assert_eq!(
        app.apply(
            Op::ResolvePending {
                id: request.clone(),
                confirm: true
            },
            &agent
        ),
        Err(AGENT_REFUSED.into())
    );
    assert_eq!(
        app.apply(Op::DeleteDashboard { id: copy.clone() }, &agent),
        Err(AGENT_REFUSED.into())
    );
    app.apply(
        Op::ResolvePending {
            id: request,
            confirm: true,
        },
        &Actor::User,
    )
    .expect("the person's Delete");
    let listed = client.ok("dashboards_list", json!({}));
    assert_eq!(
        listed["dashboards"].as_array().map(Vec::len),
        Some(1),
        "deleted by the person"
    );
    let pending = &dir.file().pending;
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].action, PendingAction::DeleteWidget);

    // A dry run of the validator.
    assert_eq!(
        client.ok("spec_validate", json!({ "spec": pushed_spec("Fine") })),
        json!({ "valid": true, "errors": [] })
    );
    let checked = client.ok("spec_validate", json!({ "spec": { "specVersion": 1 } }));
    assert_eq!(checked["valid"], false);
    assert!(checked["errors"].as_array().is_some_and(|e| {
        e.iter()
            .any(|e| e["path"] == "id" && e["message"] == "is required")
    }));
    assert!(
        dir.file().widgets.iter().all(|w| w.id != "Fine"),
        "a dry run writes nothing"
    );
}

#[cfg(unix)]
#[test]
fn only_the_agent_that_made_a_pushed_widget_can_push_to_it() {
    let dir = TempDir::new("creator");
    fake_rlx(&dir, false);
    let mut maker = Client::start(&dir, Some(ROW));
    let widget = maker.ok("widget_create", json!({ "spec": pushed_spec("Mine") }))["id"].clone();
    let mut other = Client::start(&dir, Some(OTHER_ROW));
    let (code, text) = other.refused(
        "widget_push_data",
        json!({ "widget_id": widget, "data": { "builds": [] } }),
    );
    assert_eq!(
        (code.as_str(), text.as_str()),
        (
            "refused",
            "Only the agent that made this widget can push its data."
        )
    );
    maker.ok(
        "widget_push_data",
        json!({ "widget_id": widget, "data": { "builds": [] } }),
    );
}

/// `[[…[0]…]]`: `levels` arrays deep.
fn nested(levels: usize) -> Value {
    (0..levels).fold(json!(0), |inside, _| Value::Array(vec![inside]))
}

#[cfg(unix)]
#[test]
fn a_push_nested_too_deep_is_refused_and_the_store_always_reads_back() {
    let dir = TempDir::new("deep");
    fake_rlx(&dir, false);
    let mut client = Client::start(&dir, Some(ROW));
    client.ok("dashboard_create", json!({ "name": "Ops" }));
    let widget = client.ok("widget_create", json!({ "spec": pushed_spec("Deep") }))["id"].clone();
    // 120 levels: a request the server reads, which four levels down in the file would make it
    // unreadable for the next process to open it.
    let (code, text) = client.refused(
        "widget_push_data",
        json!({ "widget_id": widget, "data": nested(120) }),
    );
    assert_eq!(code, "refused");
    assert!(
        text.starts_with("That data nests deeper than 32 levels"),
        "{text}"
    );
    client.ok(
        "widget_push_data",
        json!({ "widget_id": widget, "data": nested(32) }),
    );
    drop(client);
    // The file reads back, and a fresh server (or the app) sees everything: nothing set aside.
    assert_eq!(dir.file().dashboards.len(), 1);
    let mut fresh = Client::start(&dir, None);
    assert_eq!(
        fresh.ok("dashboards_list", json!({}))["dashboards"][0]["name"],
        "Ops"
    );
    let names: Vec<String> = std::fs::read_dir(dir.store())
        .expect("store dir")
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.contains(".bad-"))
        .collect();
    assert!(names.is_empty(), "nothing set aside: {names:?}");
}

#[test]
fn the_server_never_sets_an_unreadable_file_aside_it_refuses_until_the_app_does() {
    let dir = TempDir::new("unreadable");
    std::fs::create_dir_all(dir.store()).expect("store dir");
    let file = dir.store().join("dashboards.json");
    std::fs::write(&file, b"{ a newer rlx's file").expect("a file this rlx can't read");
    let mut client = Client::start(&dir, None);
    let (code, text) = client.refused("dashboards_list", json!({}));
    assert_eq!(code, "refused");
    assert!(
        text.starts_with("Your dashboards file was changed in a way this rlx can't read"),
        "{text}"
    );
    assert_eq!(
        std::fs::read(&file).expect("still there"),
        b"{ a newer rlx's file",
        "left exactly as it is"
    );
    let aside = std::fs::read_dir(dir.store())
        .expect("store dir")
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().contains(".bad-"))
        .count();
    assert_eq!(aside, 0, "setting it aside is the app's");
}

#[cfg(unix)]
#[test]
fn sixty_writes_a_minute_then_slow_down_and_nothing_is_written() {
    let dir = TempDir::new("rate");
    fake_rlx(&dir, false);
    let mut client = Client::start(&dir, Some(ROW));
    let id = client.ok("dashboard_create", json!({ "name": "D0" }))["id"].clone();
    for n in 1..60 {
        client.ok(
            "dashboard_rename",
            json!({ "id": id, "name": format!("D{n}") }),
        );
    }
    let rev = dir.file().rev;
    assert_eq!(rev, 60);
    let (code, text) = client.refused("dashboard_rename", json!({ "id": id, "name": "One more" }));
    assert_eq!(code, "slow_down");
    assert!(
        text.starts_with("Slow down: at most 60 changes a minute."),
        "{text}"
    );
    assert_eq!(dir.file().rev, rev, "nothing written");
    assert_eq!(dir.file().dashboards[0].name, "D59");
    // Reads aren't limited.
    client.ok("dashboards_list", json!({}));
}

/// Calls an agent sends one after another without waiting for the answers apply in the order it
/// sent them: each one's rev is higher than the one before, and the last one sent is what stays.
/// Five rounds of ten (51 writes, inside the 60 a minute), since calls run at once reorder only
/// sometimes.
#[cfg(unix)]
#[test]
fn calls_sent_without_waiting_apply_in_the_order_they_were_sent() {
    let dir = TempDir::new("in-order");
    fake_rlx(&dir, false);
    let mut client = Client::start(&dir, Some(ROW));
    let pomodoro = client.ok(
        "widget_create",
        json!({ "builtin": { "type": "pomodoro" } }),
    )["id"]
        .as_str()
        .expect("id")
        .to_owned();
    for round in 0..5 {
        let ids: Vec<u64> = (20..30)
            .map(|minutes| {
                client.send_call(
                    "widget_update",
                    json!({ "id": pomodoro, "config": { "workMinutes": minutes + round } }),
                )
            })
            .collect();
        let answers = client.responses(&ids);
        let revs: Vec<u64> = ids
            .iter()
            .map(|id| {
                let result = &answers[id]["result"];
                assert_ne!(result["isError"], true, "{result}");
                result["structuredContent"]["rev"].as_u64().expect("rev")
            })
            .collect();
        assert!(
            revs.windows(2).all(|w| w[0] < w[1]),
            "applied out of order: {revs:?}"
        );
        let file = dir.file();
        let stored = serde_json::to_value(&file.widgets[0]).expect("json");
        assert_eq!(
            stored["config"]["workMinutes"],
            29 + round,
            "the last one sent"
        );
    }
}

/// The app's store and two tool servers write 3 × 40 times at once: 120 changes, a file that
/// parses, a rev each, and the app's view shows them all.
#[cfg(unix)]
#[test]
fn the_app_and_two_tool_servers_writing_at_once_lose_nothing() {
    let dir = TempDir::new("concurrent");
    fake_rlx(&dir, false);
    let heard = std::sync::Arc::new(std::sync::Mutex::new(0_usize));
    let h = heard.clone();
    let app = std::sync::Arc::new(Dashboards::open(
        dir.store(),
        Box::new(rlxapp_lib::dashboards::store::unix_ms),
        Some(Box::new(move |view: &rlxapp_lib::dashboards::View| {
            *h.lock().expect("heard") = view.widgets.len();
        })),
    ));
    let main = app
        .apply(
            Op::CreateDashboard {
                name: "Main".into(),
            },
            &Actor::User,
        )
        .expect("Main")
        .id
        .expect("id");
    let mut clients: Vec<Client> = [ROW, OTHER_ROW]
        .iter()
        .map(|row| Client::start(&dir, Some(row)))
        .collect();
    // Each server's identity first, so the writes below all race.
    for client in &mut clients {
        client.ok("dashboards_list", json!({}));
    }
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
    let servers: Vec<_> = clients
        .into_iter()
        .enumerate()
        .map(|(n, mut client)| {
            let (main, barrier) = (main.clone(), barrier.clone());
            std::thread::spawn(move || {
                barrier.wait();
                (0..40)
                    .map(|i| {
                        let spec = json!({ "specVersion": 1, "id": format!("s{n}-{i}"), "title": format!("Server {n} #{i}"), "source": { "kind": "pushed" }, "mode": "silent", "layout": { "kind": "text", "text": "t" }, "empty": "-" });
                        client.ok("widget_create", json!({ "spec": spec, "dashboard_id": main }))["rev"].as_u64().expect("rev")
                    })
                    .collect::<Vec<u64>>()
            })
        })
        .collect();
    let in_app = {
        let (app, main, barrier) = (app.clone(), main.clone(), barrier.clone());
        std::thread::spawn(move || {
            barrier.wait();
            (0..40)
                .map(|_| {
                    let op: Op = serde_json::from_value(json!({ "op": "add_widget", "dashboard_id": main, "widget": { "kind": "builtin", "type": "clock" } })).expect("op");
                    app.apply(op, &Actor::User).expect("the app's write").view.rev
                })
                .collect::<Vec<u64>>()
        })
    };
    let mut revs: Vec<u64> = servers
        .into_iter()
        .flat_map(|s| s.join().expect("server"))
        .collect();
    revs.extend(in_app.join().expect("app"));
    assert_eq!(revs.len(), 120);
    let file = dir.file();
    assert_eq!(file.widgets.len(), 120, "every change kept");
    assert_eq!(file.dashboards[0].placements.len(), 120);
    assert_eq!(file.rev, 121, "Main, then 120");
    revs.sort_unstable();
    revs.dedup();
    assert_eq!(revs.len(), 120, "each change its own rev");
    // The app's view shows them (its watcher's look: one sync).
    app.sync();
    assert_eq!(app.view().widgets.len(), 120);
    assert_eq!(*heard.lock().expect("heard"), 120, "and it announced them");
    let lock_only: Vec<_> = std::fs::read_dir(dir.store())
        .expect("dir")
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|name| name.contains(".tmp-"))
        .collect();
    assert!(lock_only.is_empty(), "no temp file left: {lock_only:?}");
}

#[test]
fn the_server_uses_the_dir_the_app_uses() {
    // The debug build honours RLXAPP_DASHBOARDS_DIR as the app does (dir_override, one function
    // for both); the release resolver is held to Tauri's app_data_dir in the unit tests.
    let dir = TempDir::new("dir");
    app(&dir)
        .apply(
            Op::CreateDashboard {
                name: "Made in the app".into(),
            },
            &Actor::User,
        )
        .expect("the app's");
    let mut client = Client::start(&dir, None);
    assert_eq!(
        client.ok("dashboards_list", json!({}))["dashboards"][0]["name"],
        "Made in the app"
    );
}

/// Only the app makes the store's file. Before the app has ever run (no dir, no file), the
/// server refuses every read and write with one calm sentence and makes nothing: no dir, no file,
/// no lock, no temp file.
#[cfg(unix)]
#[test]
fn before_the_app_has_run_the_server_refuses_and_makes_nothing() {
    let dir = TempDir::bare("no-store");
    fake_rlx(&dir, false);
    let mut client = Client::start(&dir, Some(ROW));
    for (name, args) in [
        ("dashboards_list", json!({})),
        ("dashboard_get", json!({ "id": "d_x" })),
        ("dashboard_create", json!({ "name": "Agent made" })),
    ] {
        let (code, text) = client.refused(name, args);
        assert_eq!(
            (code.as_str(), text.as_str()),
            ("refused", NOT_THERE),
            "{name}"
        );
    }
    // What doesn't touch the store still works.
    client.ok("catalog_search", json!({}));
    assert_eq!(
        client.ok("spec_validate", json!({ "spec": pushed_spec("Fine") })),
        json!({ "valid": true, "errors": [] })
    );
    drop(client);
    assert!(!dir.store().exists(), "no dir: the app makes it");
}

/// The window shows (`dashboards::window_shown`): the watcher looks again, and reads at once.
fn show(watcher: &Watcher, app: &Dashboards) {
    watcher.set_shown(true);
    app.sync();
}

/// Waits up to `limit` for the store's file; how long it took.
fn file_back(dir: &TempDir, limit: Duration) -> Duration {
    let start = Instant::now();
    while !dir.store().join("dashboards.json").exists() {
        assert!(
            start.elapsed() < limit,
            "not put back in {limit:?}: {:?}",
            dir.entries()
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    start.elapsed()
}

/// The file is removed outside rlx while the app runs, with Main and Mine. An agent's tool server
/// started after that (it never saw the file) tries a create: refused, and nothing is written.
/// The app puts the file back with what it had, within one look of its watcher while the window
/// shows, or as soon as the window shows; the agent's retry then works, and the file and the app
/// end with Main, Mine and the agent's dashboard. Real tool server processes; the app's store and
/// watcher as the app wires them (`dashboards::install`), at the app's own interval.
#[cfg(unix)]
#[test]
fn a_file_removed_outside_rlx_is_put_back_by_the_app_and_never_made_by_a_tool_server() {
    let dir = TempDir::bare("put-back");
    fake_rlx(&dir, false);
    let shown = Arc::new(Mutex::new(Vec::<String>::new()));
    let s = shown.clone();
    let app = Arc::new(Dashboards::open(
        dir.store(),
        Box::new(rlxapp_lib::dashboards::store::unix_ms),
        Some(Box::new(move |view: &rlxapp_lib::dashboards::View| {
            *s.lock().expect("shown") = view.dashboards.iter().map(|d| d.name.clone()).collect();
        })),
    ));
    let watched = app.clone();
    let watcher = Watcher::start(WATCH_EVERY, move || {
        watched.sync();
    });
    show(&watcher, &app);
    for name in ["Main", "Mine"] {
        app.apply(Op::CreateDashboard { name: name.into() }, &Actor::User)
            .expect("the person's");
    }
    let names = |file: &StoreFile| -> Vec<String> {
        file.dashboards.iter().map(|d| d.name.clone()).collect()
    };
    let mut expected = vec!["Main".to_owned(), "Mine".to_owned()];
    for (hidden, made) in [(false, "Agent made"), (true, "Made while hidden")] {
        if hidden {
            watcher.set_shown(false);
        } else {
            // Just after a look, so the agent's call comes well before the next one.
            let looks = watcher.looks();
            while watcher.looks() == looks {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        std::fs::remove_file(dir.store().join("dashboards.json")).expect("removed outside rlx");
        let entries = dir.entries();
        let mut client = Client::start(&dir, Some(ROW));
        let (code, text) = client.refused("dashboard_create", json!({ "name": made }));
        assert_eq!((code.as_str(), text.as_str()), ("refused", NOT_THERE));
        assert_eq!(dir.entries(), entries, "nothing written");
        if hidden {
            // Hidden, the app doesn't look: however long, the agent is refused and nothing is
            // written.
            let looks = watcher.looks();
            std::thread::sleep(WATCH_EVERY * 2);
            let (_, text) = client.refused("dashboard_create", json!({ "name": made }));
            assert_eq!(text, NOT_THERE);
            assert_eq!(dir.entries(), entries, "nothing written while hidden");
            assert_eq!(watcher.looks(), looks, "no look while hidden");
            show(&watcher, &app);
            assert!(
                dir.store().join("dashboards.json").exists(),
                "put back as the window shows"
            );
        } else {
            let took = file_back(&dir, WATCH_EVERY * 2);
            assert!(took <= WATCH_EVERY + Duration::from_millis(500), "{took:?}");
        }
        assert_eq!(
            names(&dir.file()),
            expected,
            "put back with what the app had"
        );
        assert_eq!(app.view().notice.as_deref(), Some(PUT_BACK));
        // The agent's retry adds to it.
        client.ok("dashboard_create", json!({ "name": made }));
        expected.push(made.to_owned());
        assert_eq!(names(&dir.file()), expected);
        app.sync();
        let in_app: Vec<String> = app
            .view()
            .dashboards
            .iter()
            .map(|d| d.name.clone())
            .collect();
        assert_eq!(in_app, expected);
        assert_eq!(*shown.lock().expect("shown"), expected, "the app shows it");
        app.apply(Op::AckNotice, &Actor::User).expect("OK");
    }
    let file = dir.file();
    assert_eq!(
        names(&file),
        ["Main", "Mine", "Agent made", "Made while hidden"]
    );
    let tmp: Vec<String> = dir
        .entries()
        .into_iter()
        .filter(|n| n.contains(".tmp-"))
        .collect();
    assert!(tmp.is_empty(), "{tmp:?}");
}
