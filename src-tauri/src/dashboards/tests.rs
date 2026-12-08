//! The dashboards store's tests. Every store lives in its own temp dir, never the app's data dir.

use super::catalog;
use super::spec::{SPEC_KEYS, SpecError, json_len, validate_spec};
use super::store::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

/// The shared fixtures: every case with the TS answer (src/core/dashboards/parity.test.ts).
const SPEC_FIXTURES: &str = include_str!("../../../src/core/dashboards/fixtures/specs.json");
const CONFIG_FIXTURES: &str = include_str!("../../../src/core/dashboards/fixtures/configs.json");
const SPEC_KEY_FIXTURES: &str =
    include_str!("../../../src/core/dashboards/fixtures/spec-keys.json");

const NOW: u64 = 1_765_186_200_123;

/// A temp dir for one test, removed when it ends.
struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "rlxapp-dashboards-{name}-{}-{}",
            std::process::id(),
            COUNT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        Self(dir)
    }

    fn file(&self) -> PathBuf {
        self.0.join(FILE_NAME)
    }

    /// The dir's files, but the lock every writer takes (it stays, by design).
    fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(&self.0)
            .expect("dir")
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name != LOCK_NAME)
            .collect();
        names.sort();
        names
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o755));
        }
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn open(dir: &TempDir) -> Dashboards {
    Dashboards::open(dir.0.clone(), Box::new(|| NOW), None)
}

/// A store whose clock the test moves, and a count of its announcements.
fn open_watched(dir: &TempDir) -> (Dashboards, Arc<AtomicU64>, Arc<AtomicUsize>) {
    let clock = Arc::new(AtomicU64::new(NOW));
    let heard = Arc::new(AtomicUsize::new(0));
    let (c, h) = (clock.clone(), heard.clone());
    let store = Dashboards::open(
        dir.0.clone(),
        Box::new(move || c.load(Ordering::Relaxed)),
        Some(Box::new(move |_view: &View| {
            h.fetch_add(1, Ordering::Relaxed);
        })),
    );
    (store, clock, heard)
}

fn user() -> Actor {
    Actor::User
}

fn agent() -> Actor {
    Actor::agent("coder-1").expect("label")
}

/// Applies an op given as the UI's JSON.
fn apply(store: &Dashboards, op: Value, actor: &Actor) -> Result<Applied, String> {
    let op: Op = serde_json::from_value(op).expect("op");
    store.apply(op, actor)
}

fn ok(store: &Dashboards, op: Value) -> Applied {
    apply(store, op, &user()).expect("applied")
}

fn made(store: &Dashboards, op: Value) -> String {
    ok(store, op).id.expect("an id")
}

fn refused(store: &Dashboards, op: Value, actor: &Actor) -> String {
    apply(store, op, actor).expect_err("refused")
}

fn create(store: &Dashboards, name: &str) -> String {
    made(store, json!({ "op": "create_dashboard", "name": name }))
}

fn add_builtin(store: &Dashboards, dashboard: &str, widget_type: &str) -> String {
    made(
        store,
        json!({ "op": "add_widget", "dashboard_id": dashboard, "widget": { "kind": "builtin", "type": widget_type } }),
    )
}

/// The examples' "Open pull requests" (src/core/widgetExamples.ts), from the fixtures.
fn example_spec() -> Value {
    fixtures(SPEC_FIXTURES)
        .into_iter()
        .find(|f| f["name"] == "example open-prs")
        .expect("example")["spec"]
        .clone()
}

fn fixtures(text: &str) -> Vec<Value> {
    serde_json::from_str(text).expect("fixtures parse")
}

fn sorted(mut errors: Vec<SpecError>) -> Vec<SpecError> {
    errors.sort_by_key(|e| e.path.clone() + &e.message);
    errors
}

fn errors_of(value: &Value) -> Vec<SpecError> {
    serde_json::from_value(value.clone()).expect("errors")
}

fn read(path: &Path) -> Vec<u8> {
    std::fs::read(path).expect("file")
}

fn placed(view: &View, dashboard: &str) -> Vec<String> {
    view.dashboards
        .iter()
        .find(|d| d.id == dashboard)
        .expect("dashboard")
        .placements
        .iter()
        .map(|p| p.widget_id.clone())
        .collect()
}

// ---- parity with the TS checks ---------------------------------------------------------------

#[test]
fn the_spec_validator_allows_the_same_keys_in_every_object_as_the_ts_one() {
    type Keys = std::collections::BTreeMap<String, (Vec<String>, Vec<String>)>;
    let words = |list: &[&str]| -> Vec<String> {
        let mut list: Vec<String> = list.iter().map(|w| (*w).to_string()).collect();
        list.sort();
        list
    };
    let ours: Keys = SPEC_KEYS
        .iter()
        .map(|(shape, required, optional)| {
            ((*shape).to_string(), (words(required), words(optional)))
        })
        .collect();
    let mut theirs: Keys = serde_json::from_str(SPEC_KEY_FIXTURES).expect("spec-keys.json");
    for (required, optional) in theirs.values_mut() {
        required.sort();
        optional.sort();
    }
    assert_eq!(
        ours, theirs,
        "spec.rs SPEC_KEYS against src/core/widgetSpec.ts SPEC_KEYS"
    );
}

#[test]
fn a_spec_is_measured_as_json_stringify_writes_it() {
    // What node's JSON.stringify writes for each.
    let numbers = [
        (1.0, "1"),
        (1e20, "100000000000000000000"),
        (1e21, "1e+21"),
        (0.1, "0.1"),
        (1e-6, "0.000001"),
        (1e-7, "1e-7"),
        (-0.0, "0"),
        (123.456, "123.456"),
        (-1.5e-9, "-1.5e-9"),
        (9_007_199_254_740_992.0, "9007199254740992"),
        (f64::MAX, "1.7976931348623157e+308"),
        (5e-324, "5e-324"),
        (1.234_567_890_123_456_7e21, "1.2345678901234568e+21"),
        (123_456_789_012_345_680_000.0, "123456789012345680000"),
        (0.000_123, "0.000123"),
        (1.234_567_8e-6, "0.0000012345678"),
        (1.0 / 3.0, "0.3333333333333333"),
    ];
    for (x, js) in numbers {
        assert_eq!(json_len(&json!(x)), js.len(), "{x} as {js}");
    }
    assert_eq!(json_len(&json!(u64::MAX)), "18446744073709552000".len());
    assert_eq!(json_len(&json!(-7)), 2);
    for (text, js) in [
        ("a\"b\\c", r#""a\"b\\c""#),
        ("\u{1}\n\t", r#""\u0001\n\t""#),
        ("é🙂\u{7f}\u{2028}", "\"é🙂\u{7f}\u{2028}\""),
    ] {
        assert_eq!(json_len(&json!(text)), js.len(), "{text:?}");
    }
    let mixed = json!({ "a": [1, 2.5, null, true, false], "b": { "c": "d" }, "e": [], "f": {} });
    assert_eq!(
        json_len(&mixed),
        r#"{"a":[1,2.5,null,true,false],"b":{"c":"d"},"e":[],"f":{}}"#.len()
    );

    // A spec of 1.0s: serde writes each as "1.0", the app as "1". At 16 KB as the app measures
    // it, it is accepted (serde's text is far longer); a byte more is refused.
    let sized = |one: Value, pad: usize| {
        let row = Value::Array(vec![one; 32]);
        let mut input = serde_json::Map::new();
        for key in ["a", "b", "c", "d", "e", "f", "g"] {
            input.insert(key.into(), Value::Array(vec![row.clone(); 32]));
        }
        // Up to three strings of at most 500 characters (the input's limit) pad it.
        for (i, key) in ["p", "q", "r"].into_iter().enumerate() {
            let left = pad.saturating_sub(i * 500).min(500);
            input.insert(key.into(), json!("x".repeat(left)));
        }
        let mut spec = example_spec();
        spec["source"]["input"] = Value::Object(input);
        spec
    };
    let base = serde_json::to_string(&sized(json!(1), 0))
        .expect("json")
        .len();
    assert!(base < 16 * 1024 && 16 * 1024 - base < 1500, "{base}");
    let pad = 16 * 1024 - base;
    let at_limit = sized(json!(1.0), pad);
    assert!(serde_json::to_string(&at_limit).expect("json").len() > 16 * 1024 + 10_000);
    assert_eq!(json_len(&at_limit), 16 * 1024);
    assert_eq!(validate_spec(&at_limit), Ok(()));
    let over = sized(json!(1.0), pad + 1);
    assert_eq!(
        validate_spec(&over).err().map(|e| e[0].message.clone()),
        Some("must be plain JSON under 16 KB".to_string())
    );
}

#[test]
fn a_number_the_app_wrote_reads_back_as_it_was_written() {
    // As JSON.stringify writes them: 17 significant digits, which serde reads 1 ULP off without
    // its float_roundtrip feature (and then writes as 934802809.15045).
    let numbers = "[934802809.1504499,6.178787134922198e+305,0.30000000000000004]";
    let dir = TempDir::new("numbers");
    let store = open(&dir);
    let main = create(&store, "Main");
    let mut spec = example_spec();
    spec["source"]["input"] = json!({ "n": serde_json::from_str::<Value>(numbers).expect("json") });
    let op = format!(
        r#"{{ "op": "add_widget", "dashboard_id": "{main}", "widget": {{ "kind": "declarative", "spec": {spec} }} }}"#
    );
    let id = store
        .apply(serde_json::from_str(&op).expect("op"), &user())
        .expect("applied")
        .id
        .expect("an id");
    let widget = store
        .view()
        .widgets
        .into_iter()
        .find(|w| w.id == id)
        .expect("made");
    let back = serde_json::to_value(&widget).expect("json")["spec"]["source"]["input"]["n"].clone();
    let back: Vec<f64> = back
        .as_array()
        .expect("a list")
        .iter()
        .filter_map(Value::as_f64)
        .collect();
    // Rust's own literals are read correctly: the same doubles, bit for bit.
    assert_eq!(
        back,
        [
            934_802_809.150_449_9,
            6.178_787_134_922_198e305,
            0.300_000_000_000_000_04
        ]
    );
    let file = String::from_utf8(read(&dir.file())).expect("utf-8");
    assert!(
        file.contains("934802809.1504499"),
        "the file keeps the number as written"
    );
}

#[test]
fn the_spec_validator_agrees_with_the_ts_one_on_every_shared_fixture() {
    let cases = fixtures(SPEC_FIXTURES);
    assert!(cases.len() > 500, "{} cases", cases.len());
    let mut differ = Vec::new();
    for case in &cases {
        let expected = errors_of(&case["errors"]);
        let got = sorted(validate_spec(&case["spec"]).err().unwrap_or_default());
        if got != expected {
            differ.push(format!(
                "{}: expected {expected:?}, got {got:?}",
                case["name"]
            ));
        }
    }
    assert!(
        differ.is_empty(),
        "{} of {} differ:\n{}",
        differ.len(),
        cases.len(),
        differ.join("\n")
    );
    let accepted = cases.iter().filter(|c| c["errors"] == json!([])).count();
    assert!(accepted >= 20 && cases.len() - accepted >= 300);
}

#[test]
fn the_config_and_state_checks_agree_with_the_ts_ones_on_every_shared_fixture() {
    let cases = fixtures(CONFIG_FIXTURES);
    assert!(cases.len() > 50);
    for case in &cases {
        let name = &case["name"];
        let widget_type = case["type"].as_str().expect("type");
        let expected = errors_of(&case["errors"]);
        if case["check"] == "state" {
            let got = sorted(catalog::check_state(widget_type, case.get("value")));
            assert_eq!(got, expected, "{name}");
        } else {
            match catalog::check_config(widget_type, case.get("value")) {
                Ok(config) => {
                    assert_eq!(expected, vec![], "{name}: accepted, but TS refused");
                    assert_eq!(config, case["config"], "{name}: defaults");
                }
                Err(errors) => assert_eq!(sorted(errors), expected, "{name}"),
            }
        }
    }
}

#[test]
fn integer_valued_floats_come_back_as_integers() {
    let config = catalog::check_config("timer", Some(&json!({ "minutes": 10.0 }))).expect("ok");
    assert_eq!(
        serde_json::to_string(&config).expect("json"),
        r#"{"minutes":10}"#
    );
}

#[test]
fn the_catalog_lists_the_five_built_ins_and_search_matches_every_word() {
    let ids: Vec<&str> = catalog::catalog().iter().map(|e| e.id.as_str()).collect();
    assert_eq!(ids, ["clock", "timer", "stopwatch", "pomodoro", "alarm"]);
    assert_eq!(catalog::version(), 1);
    let ids =
        |q: &str| -> Vec<String> { catalog::search(q).iter().map(|e| e.id.clone()).collect() };
    assert_eq!(ids("").len(), 5);
    assert_eq!(ids("  "), ids(""));
    assert_eq!(ids("Time Zone"), ["clock"]);
    assert_eq!(ids("countdown"), ["timer"]);
    assert_eq!(ids("focus break"), ["pomodoro"]);
    assert_eq!(ids("ALARM"), ["alarm"]);
    assert!(ids("weather").is_empty());
}

#[test]
fn an_agent_reads_that_an_alarm_needs_a_time_and_is_told_so_when_it_leaves_it_out() {
    // The catalog entry an agent is given lists the time as required (it has a default only for
    // the app's Add form): an alarm the agent didn't time would ring at nine.
    let alarm = catalog::entry("alarm").expect("alarm");
    assert_eq!(alarm.config["required"], json!(["time"]));
    assert_eq!(alarm.config["properties"]["time"]["default"], "09:00");
    let dir = TempDir::new("alarm-time");
    let store = open(&dir);
    let main = create(&store, "Main");
    let before = read(&dir.file());
    let add = |config: Value| json!({ "op": "add_widget", "dashboard_id": main, "widget": { "kind": "builtin", "type": "alarm", "config": config } });
    assert_eq!(
        refused(&store, add(json!({ "label": "Stand-up" })), &agent()),
        "The Alarm settings aren't valid: config.time is required"
    );
    assert_eq!(read(&dir.file()), before);
    let id = apply(&store, add(json!({ "time": "07:30" })), &agent())
        .expect("applied")
        .id
        .expect("an id");
    let widget = store
        .view()
        .widgets
        .into_iter()
        .find(|w| w.id == id)
        .expect("made");
    assert_eq!(
        serde_json::to_value(&widget).expect("json")["config"]["time"],
        "07:30"
    );
}

// ---- round trip ------------------------------------------------------------------------------

#[test]
fn the_store_round_trips_through_its_file() {
    let dir = TempDir::new("round-trip");
    let store = open(&dir);
    let main = create(&store, "Main");
    let clock = made(
        &store,
        json!({ "op": "add_widget", "dashboard_id": main, "widget": { "kind": "builtin", "type": "clock", "config": { "hour12": true, "zone": "Europe/London" } } }),
    );
    let timer = add_builtin(&store, &main, "timer");
    made(
        &store,
        json!({ "op": "add_widget", "dashboard_id": main, "size": "l", "widget": { "kind": "declarative", "spec": example_spec() } }),
    );
    ok(
        &store,
        json!({ "op": "set_widget_state", "id": timer, "state": { "endsAt": NOW + 60_000, "remainingSec": 60 } }),
    );
    ok(
        &store,
        json!({ "op": "resize_widget", "dashboard_id": main, "widget_id": clock, "size": "m" }),
    );
    apply(
        &store,
        json!({ "op": "request_delete", "action": "delete_widget", "target": clock }),
        &agent(),
    )
    .expect("asked");
    let before = store.view();
    drop(store);

    let after = open(&dir).view();
    assert_eq!(
        after.rev, before.rev,
        "rev counts the file's writes, kept in it"
    );
    assert_eq!(after, before);
    assert_eq!(before.dashboards[0].placements.len(), 3);
    assert_eq!(before.pending[0].requested_by, agent());
}

#[test]
fn the_file_has_the_documented_shape() {
    let dir = TempDir::new("shape");
    let store = open(&dir);
    let main = create(&store, "Main");
    let timer = add_builtin(&store, &main, "timer");
    ok(
        &store,
        json!({ "op": "set_widget_state", "id": timer, "state": { "endsAt": null, "remainingSec": 42 } }),
    );
    made(
        &store,
        json!({ "op": "add_widget", "widget": { "kind": "declarative", "spec": example_spec() } }),
    );
    apply(
        &store,
        json!({ "op": "request_delete", "action": "delete_dashboard", "target": main }),
        &agent(),
    )
    .expect("asked");
    let file: Value = serde_json::from_slice(&read(&dir.file())).expect("json");
    let keys = |v: &Value| -> Vec<String> {
        let mut k: Vec<String> = v.as_object().expect("object").keys().cloned().collect();
        k.sort();
        k
    };
    assert_eq!(
        keys(&file),
        [
            "dashboards",
            "migrated",
            "pending",
            "rev",
            "version",
            "widgets"
        ]
    );
    assert_eq!(file["version"], 1);
    assert_eq!(file["rev"], 5, "each of the five writes counted");
    assert_eq!(
        keys(&file["dashboards"][0]),
        ["created_at", "id", "name", "placements", "updated_at"]
    );
    assert_eq!(
        keys(&file["dashboards"][0]["placements"][0]),
        ["order", "size", "widget_id"]
    );
    assert_eq!(file["dashboards"][0]["placements"][0]["size"], "s");
    assert_eq!(
        keys(&file["widgets"][0]),
        [
            "config",
            "created_at",
            "created_by",
            "id",
            "kind",
            "state",
            "type"
        ]
    );
    assert_eq!(file["widgets"][0]["kind"], "builtin");
    assert_eq!(file["widgets"][0]["config"], json!({ "minutes": 5 }));
    assert_eq!(
        keys(&file["widgets"][1]),
        ["created_at", "created_by", "id", "kind", "spec"]
    );
    assert_eq!(file["widgets"][1]["created_by"], "user");
    assert_eq!(
        keys(&file["pending"][0]),
        ["action", "id", "requested_at", "requested_by", "target"]
    );
    assert_eq!(file["pending"][0]["action"], "delete_dashboard");
    assert_eq!(file["pending"][0]["requested_by"], "agent:coder-1");
    assert_eq!(
        file["pending"][0]["requested_at"],
        "2025-12-08T09:30:00.123Z"
    );
}

#[test]
fn the_view_serializes_to_the_shape_the_ui_reads() {
    let dir = TempDir::new("view-shape");
    let store = open(&dir);
    let applied = serde_json::to_value(ok(
        &store,
        json!({ "op": "create_dashboard", "name": "Main" }),
    ))
    .expect("json");
    let mut keys: Vec<&String> = applied["view"].as_object().expect("view").keys().collect();
    keys.sort();
    assert_eq!(
        keys,
        [
            "dashboards",
            "migrated",
            "notice",
            "pending",
            "problems",
            "rev",
            "version",
            "widgets"
        ]
    );
    assert!(applied["id"].as_str().expect("id").starts_with("d_"));
    let none = serde_json::to_value(ok(&store, json!({ "op": "ack_notice" }))).expect("json");
    assert!(none.get("id").is_none(), "no id key when the op made none");
}

// ---- atomic writes ---------------------------------------------------------------------------

#[test]
fn every_write_is_whole_no_temp_file_is_left_and_the_file_always_parses() {
    let dir = TempDir::new("atomic");
    let store = open(&dir);
    let main = create(&store, "Main");
    for widget_type in ["clock", "timer", "stopwatch", "pomodoro"] {
        add_builtin(&store, &main, widget_type);
        let file: StoreFile =
            serde_json::from_slice(&read(&dir.file())).expect("parses after each write");
        assert_eq!(file.dashboards[0].placements.len(), file.widgets.len());
        assert_eq!(dir.names(), [FILE_NAME], "only the file: no temp left");
    }
}

#[test]
fn a_refused_op_leaves_the_file_byte_for_byte_and_says_nothing() {
    let dir = TempDir::new("refused");
    let (store, _clock, heard) = open_watched(&dir);
    let main = create(&store, "Main");
    let bytes = read(&dir.file());
    let rev = store.view().rev;
    let count = heard.load(Ordering::Relaxed);
    for op in [
        json!({ "op": "create_dashboard", "name": "main" }),
        json!({ "op": "add_widget", "dashboard_id": main, "widget": { "kind": "builtin", "type": "timer", "config": { "minutes": 0 } } }),
        json!({ "op": "add_widget", "dashboard_id": "d_missing", "widget": { "kind": "builtin", "type": "clock" } }),
        json!({ "op": "rename_dashboard", "id": main, "name": "" }),
    ] {
        refused(&store, op, &user());
    }
    assert_eq!(read(&dir.file()), bytes);
    assert_eq!(store.view().rev, rev);
    assert_eq!(heard.load(Ordering::Relaxed), count);
    assert_eq!(dir.names(), [FILE_NAME]);
}

#[cfg(unix)]
#[test]
fn a_write_that_fails_changes_nothing_on_disk_or_in_memory() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new("write-fails");
    let store = open(&dir);
    create(&store, "Main");
    let bytes = read(&dir.file());
    let before = store.view();
    std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o500)).expect("chmod");
    let error = refused(
        &store,
        json!({ "op": "create_dashboard", "name": "Later" }),
        &user(),
    );
    std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    assert!(
        error.starts_with("rlx couldn't save your dashboards: "),
        "{error}"
    );
    assert_eq!(store.view(), before);
    assert_eq!(read(&dir.file()), bytes);
    assert_eq!(dir.names(), [FILE_NAME]);
}

#[test]
fn temp_files_a_crashed_write_left_are_removed_on_open() {
    let dir = TempDir::new("temps");
    std::fs::write(dir.0.join(format!("{FILE_NAME}.tmp-1-0")), b"{half").expect("write");
    let store = open(&dir);
    assert_eq!(
        dir.names(),
        [FILE_NAME],
        "the temp file goes; the app makes the store"
    );
    create(&store, "Main");
    assert_eq!(dir.names(), [FILE_NAME]);
}

#[test]
fn every_change_is_announced_once_with_the_new_view() {
    let dir = TempDir::new("announce");
    let seen = Arc::new(std::sync::Mutex::new(Vec::<u64>::new()));
    let s = seen.clone();
    let store = Dashboards::open(
        dir.0.clone(),
        Box::new(|| NOW),
        Some(Box::new(move |view: &View| {
            s.lock().expect("lock").push(view.rev)
        })),
    );
    let main = create(&store, "Main");
    add_builtin(&store, &main, "clock");
    apply(
        &store,
        json!({ "op": "create_dashboard", "name": "Agent's" }),
        &agent(),
    )
    .expect("agent");
    // A request already waiting, and a migration already done, change nothing: no event.
    let target = json!({ "op": "request_delete", "action": "delete_dashboard", "target": main });
    apply(&store, target.clone(), &agent()).expect("asked");
    apply(&store, target, &agent()).expect("asked again");
    assert_eq!(*seen.lock().expect("lock"), [2, 3, 4, 5]);
}

// ---- a file it can't read --------------------------------------------------------------------

#[test]
fn a_corrupt_file_is_kept_aside_and_the_store_starts_empty_and_says_so_once() {
    let dir = TempDir::new("corrupt");
    std::fs::write(dir.file(), b"{ not json").expect("write");
    let store = open(&dir);
    let view = store.view();
    let aside = format!("{FILE_NAME}.bad-{NOW}");
    assert_eq!(
        dir.names(),
        [FILE_NAME.to_owned(), aside.clone()],
        "set aside, not overwritten, and a fresh store made in its place"
    );
    assert_eq!(read(&dir.0.join(&aside)), b"{ not json");
    let fresh: StoreFile = serde_json::from_slice(&read(&dir.file())).expect("the fresh store");
    assert_eq!(fresh, StoreFile::default());
    assert!(view.dashboards.is_empty() && !view.migrated);
    assert_eq!(
        view.notice.as_deref(),
        Some(format!("Your dashboards file couldn't be read, so rlx kept it as {aside} and started fresh.").as_str())
    );
    // Said once: the UI acks it, and it's gone.
    let acked = ok(&store, json!({ "op": "ack_notice" }));
    assert_eq!(acked.view.notice, None);
    // The next write goes to the fresh file; the bad one stays as it was.
    create(&store, "Main");
    assert_eq!(dir.names(), [FILE_NAME.to_owned(), aside.clone()]);
    assert_eq!(read(&dir.0.join(&aside)), b"{ not json");
    let reopened = open(&dir).view();
    assert_eq!(reopened.notice, None);
    assert_eq!(reopened.dashboards.len(), 1);
}

#[test]
fn a_file_from_a_newer_version_or_with_the_wrong_shape_is_kept_aside_too() {
    for (name, text) in [
        ("newer", r#"{"version":2,"dashboards":[]}"#),
        ("shape", r#"{"version":1,"dashboards":{}}"#),
        (
            "actor",
            r#"{"version":1,"widgets":[{"id":"w_a","kind":"builtin","type":"clock","config":{},"created_at":"x","created_by":"someone"}]}"#,
        ),
        ("empty", ""),
    ] {
        let dir = TempDir::new(name);
        std::fs::write(dir.file(), text).expect("write");
        let view = open(&dir).view();
        assert!(view.notice.is_some(), "{name}");
        assert_eq!(
            dir.names(),
            [FILE_NAME.to_owned(), format!("{FILE_NAME}.bad-{NOW}")],
            "{name}"
        );
        assert_eq!(
            std::fs::read_to_string(dir.0.join(format!("{FILE_NAME}.bad-{NOW}"))).expect("kept"),
            text
        );
    }
}

#[test]
fn a_second_bad_file_in_the_same_millisecond_gets_its_own_name() {
    let dir = TempDir::new("bad-twice");
    std::fs::write(dir.0.join(format!("{FILE_NAME}.bad-{NOW}")), b"first").expect("write");
    std::fs::write(dir.file(), b"second").expect("write");
    open(&dir);
    assert_eq!(
        read(&dir.0.join(format!("{FILE_NAME}.bad-{NOW}"))),
        b"first"
    );
    assert_eq!(
        read(&dir.0.join(format!("{FILE_NAME}.bad-{NOW}-1"))),
        b"second"
    );
}

#[cfg(unix)]
#[test]
fn a_bad_file_that_cant_be_set_aside_is_never_written_over() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new("read-only");
    std::fs::write(dir.file(), b"garbage").expect("write");
    std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o500)).expect("chmod");
    let store = open(&dir);
    std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    assert_eq!(store.view().notice.as_deref(), Some(READ_ONLY));
    assert_eq!(
        refused(
            &store,
            json!({ "op": "create_dashboard", "name": "Main" }),
            &user()
        ),
        READ_ONLY
    );
    assert_eq!(read(&dir.file()), b"garbage");
    assert_eq!(dir.names(), [FILE_NAME]);
}

#[test]
fn a_stored_widget_that_fails_todays_checks_is_kept_and_listed_as_a_problem() {
    let dir = TempDir::new("problems");
    let mut spec = example_spec();
    spec["title"] = json!("<b>x</b>");
    let file = json!({
        "version": 1,
        "migrated": true,
        "dashboards": [{ "id": "d_a", "name": "Main", "created_at": "t", "updated_at": "t", "placements": [
            { "widget_id": "w_gone", "order": 0, "size": "s" },
            { "widget_id": "w_bad", "order": 2, "size": "m" },
            { "widget_id": "w_clock", "order": 1, "size": "s" },
            { "widget_id": "w_clock", "order": 3, "size": "s" }
        ] }],
        "widgets": [
            { "id": "w_bad", "kind": "declarative", "spec": spec, "created_at": "t", "created_by": "agent:x" },
            { "id": "w_clock", "kind": "builtin", "type": "clock", "config": { "hour12": "yes" }, "created_at": "t", "created_by": "user" },
            { "id": "w_odd", "kind": "builtin", "type": "weather", "config": {}, "created_at": "t", "created_by": "user" }
        ],
        "pending": []
    });
    std::fs::write(dir.file(), serde_json::to_vec(&file).expect("json")).expect("write");
    let view = open(&dir).view();
    assert_eq!(view.notice, None);
    assert_eq!(view.widgets.len(), 3, "kept");
    assert_eq!(view.problems["w_bad"], "title can't contain HTML");
    assert_eq!(
        view.problems["w_clock"],
        "config.hour12 must be true or false, not a string"
    );
    assert_eq!(view.problems["w_odd"], "type is not a built-in widget");
    // A missing widget's placement and a second placement of one widget are dropped, in order.
    let placements = &view.dashboards[0].placements;
    assert_eq!(
        placements
            .iter()
            .map(|p| (p.widget_id.as_str(), p.order))
            .collect::<Vec<_>>(),
        [("w_clock", 0), ("w_bad", 1)]
    );
}

// ---- caps ------------------------------------------------------------------------------------

#[test]
fn the_51st_dashboard_is_refused_and_nothing_is_written() {
    let dir = TempDir::new("cap-dashboards");
    let store = open(&dir);
    for i in 0..MAX_DASHBOARDS {
        create(&store, &format!("Board {i}"));
    }
    let bytes = read(&dir.file());
    let error = refused(
        &store,
        json!({ "op": "create_dashboard", "name": "One more" }),
        &user(),
    );
    assert_eq!(
        error,
        "You have 50 dashboards, the most rlx keeps. Delete one first."
    );
    let first = store.view().dashboards[0].id.clone();
    assert_eq!(
        refused(
            &store,
            json!({ "op": "clone_dashboard", "id": first, "name": "Copy", "duplicate_widgets": false }),
            &user()
        ),
        error
    );
    assert_eq!(read(&dir.file()), bytes);
    assert_eq!(store.view().dashboards.len(), 50);
}

#[test]
fn the_201st_widget_is_refused_and_so_is_a_clone_that_would_pass_200() {
    let dir = TempDir::new("cap-widgets");
    let store = open(&dir);
    let main = create(&store, "Main");
    for _ in 0..3 {
        add_builtin(&store, &main, "clock");
    }
    for _ in 3..MAX_WIDGETS {
        made(
            &store,
            json!({ "op": "add_widget", "widget": { "kind": "builtin", "type": "stopwatch" } }),
        );
    }
    let bytes = read(&dir.file());
    let error = refused(
        &store,
        json!({ "op": "add_widget", "widget": { "kind": "builtin", "type": "clock" } }),
        &user(),
    );
    assert_eq!(error, "rlx keeps at most 200 widgets. Discard one first.");
    let clone =
        json!({ "op": "clone_dashboard", "id": main, "name": "Copy", "duplicate_widgets": true });
    assert_eq!(refused(&store, clone, &user()), error);
    assert_eq!(read(&dir.file()), bytes);
    // Sharing them adds no widget, so that clone is fine.
    made(
        &store,
        json!({ "op": "clone_dashboard", "id": main, "name": "Copy", "duplicate_widgets": false }),
    );
    assert_eq!(store.view().widgets.len(), 200);
}

#[test]
fn a_spec_over_64_kb_is_refused_before_it_is_validated() {
    let dir = TempDir::new("cap-spec");
    let store = open(&dir);
    let bytes = read(&dir.file());
    let mut spec = example_spec();
    spec["empty"] = json!("x".repeat(65 * 1024));
    let error = refused(
        &store,
        json!({ "op": "add_widget", "widget": { "kind": "declarative", "spec": spec } }),
        &user(),
    );
    assert_eq!(error, "That widget's description is over 64 KB.");
    // Under 64 KB but over the validator's 16 KB: the validator says why.
    let mut spec = example_spec();
    spec["empty"] = json!("x".repeat(20 * 1024));
    let error = refused(
        &store,
        json!({ "op": "add_widget", "widget": { "kind": "declarative", "spec": spec } }),
        &user(),
    );
    assert_eq!(
        error,
        "The widget description isn't valid: spec must be plain JSON under 16 KB"
    );
    assert_eq!(read(&dir.file()), bytes, "nothing written");
}

#[test]
fn a_change_that_would_make_the_file_over_2_mb_is_refused_without_a_partial_write() {
    let dir = TempDir::new("cap-file");
    // Specs just under the validator's 16 KB: about 135 of them pass 2 MB.
    let big = |i: usize| {
        let mut spec = example_spec();
        let mut input = serde_json::Map::new();
        for k in 0..30 {
            input.insert(format!("k{k:02}"), json!("y".repeat(480)));
        }
        spec["source"]["input"] = Value::Object(input);
        spec["id"] = json!(format!("big-{i}"));
        spec
    };
    assert!(validate_spec(&big(0)).is_ok());
    let widgets: Vec<Value> = (0..125)
        .map(|i| json!({ "id": format!("w_{i:010}"), "kind": "declarative", "spec": big(i), "created_at": "t", "created_by": "user" }))
        .collect();
    let file = json!({ "version": 1, "migrated": true, "dashboards": [], "widgets": widgets, "pending": [] });
    std::fs::write(dir.file(), serde_json::to_vec_pretty(&file).expect("json")).expect("write");
    let store = open(&dir);
    let mut added = 0;
    let error = loop {
        match apply(
            &store,
            json!({ "op": "add_widget", "widget": { "kind": "declarative", "spec": big(1000 + added) } }),
            &user(),
        ) {
            Ok(_) => added += 1,
            Err(error) => break error,
        }
        assert!(added < 20, "never refused");
    };
    assert!(added > 0, "the file had room for some");
    assert_eq!(
        error,
        "That change would make the dashboards file larger than 2 MB, so it wasn't made."
    );
    let bytes = read(&dir.file());
    assert!(bytes.len() <= MAX_FILE_BYTES);
    let kept: StoreFile = serde_json::from_slice(&bytes).expect("parses");
    assert_eq!(kept.widgets.len(), 125 + added);
    assert_eq!(store.view().widgets.len(), 125 + added);
}

#[test]
fn the_101st_waiting_request_is_refused() {
    let dir = TempDir::new("cap-pending");
    let store = open(&dir);
    for _ in 0..MAX_PENDING {
        let widget = made(
            &store,
            json!({ "op": "add_widget", "widget": { "kind": "builtin", "type": "clock" } }),
        );
        apply(
            &store,
            json!({ "op": "request_delete", "action": "delete_widget", "target": widget }),
            &agent(),
        )
        .expect("asked");
    }
    let widget = made(
        &store,
        json!({ "op": "add_widget", "widget": { "kind": "builtin", "type": "clock" } }),
    );
    let error = refused(
        &store,
        json!({ "op": "request_delete", "action": "delete_widget", "target": widget }),
        &agent(),
    );
    assert_eq!(
        error,
        "Too many requests are waiting for you. Answer some first."
    );
    assert_eq!(store.view().pending.len(), 100);
}

// ---- validation ------------------------------------------------------------------------------

#[test]
fn names_are_trimmed_at_most_60_characters_without_controls_and_unique_ignoring_case() {
    let dir = TempDir::new("names");
    let store = open(&dir);
    let main = create(&store, "  Main\u{a0}");
    assert_eq!(store.view().dashboards[0].name, "Main");
    let name = |n: &str| {
        refused(
            &store,
            json!({ "op": "create_dashboard", "name": n }),
            &user(),
        )
    };
    assert_eq!(name("   "), "A dashboard needs a name.");
    assert_eq!(
        name(&"x".repeat(61)),
        "A dashboard's name can be at most 60 characters."
    );
    assert_eq!(
        name("a\tb"),
        "A dashboard's name can't contain control characters."
    );
    for bad in [
        "a\u{202e}b",
        "a\u{85}b",
        "a\u{9b}b",
        "a\u{2028}b",
        "a\u{2029}b",
    ] {
        assert_eq!(
            name(bad),
            "A dashboard's name can't contain control characters.",
            "{bad:?}"
        );
    }
    assert_eq!(name("MAIN"), "There's already a dashboard called “MAIN”.");
    create(&store, &"🙂".repeat(60));
    // Renaming to its own name, in another case, is fine; to another's isn't.
    ok(
        &store,
        json!({ "op": "rename_dashboard", "id": main, "name": "main" }),
    );
    let other = create(&store, "Other");
    assert_eq!(
        refused(
            &store,
            json!({ "op": "rename_dashboard", "id": other, "name": " Main " }),
            &user()
        ),
        "There's already a dashboard called “Main”."
    );
    assert_eq!(
        refused(
            &store,
            json!({ "op": "rename_dashboard", "id": "d_gone", "name": "X" }),
            &user()
        ),
        "That dashboard isn't there any more."
    );
}

#[test]
fn built_in_configs_are_checked_and_their_defaults_filled_in() {
    let dir = TempDir::new("configs");
    let store = open(&dir);
    let add = |widget: Value| {
        apply(
            &store,
            json!({ "op": "add_widget", "widget": widget }),
            &user(),
        )
    };
    let id = add(json!({ "kind": "builtin", "type": "pomodoro", "config": { "workMinutes": 50 } }))
        .expect("ok")
        .id
        .expect("id");
    let view = store.view();
    let widget = view.widgets.iter().find(|w| w.id == id).expect("widget");
    assert!(
        matches!(&widget.body, Body::Builtin { config, .. } if *config == json!({ "workMinutes": 50, "breakMinutes": 5 }))
    );
    add(json!({ "kind": "builtin", "type": "alarm", "config": { "time": "07:30", "days": ["mon", "fri"] } })).expect("alarm");
    assert_eq!(
        add(json!({ "kind": "builtin", "type": "alarm" })).expect_err("no time"),
        "The Alarm settings aren't valid: config.time is required"
    );
    assert_eq!(
        add(json!({ "kind": "builtin", "type": "timer", "config": null })).expect_err("null"),
        "The Timer settings aren't valid: config must be an object, not null"
    );
    assert_eq!(
        add(json!({ "kind": "builtin", "type": "weather" })).expect_err("unknown"),
        "There's no built-in widget called “weather”."
    );
    // A new config replaces the old one; a stopped widget starts afresh (a pomodoro keeps its count).
    ok(
        &store,
        json!({ "op": "set_widget_state", "id": id, "state": { "phase": "focus", "endsAt": null, "remainingSec": 100, "done": 1 } }),
    );
    ok(
        &store,
        json!({ "op": "update_widget", "id": id, "config": { "breakMinutes": 10 } }),
    );
    let view = store.view();
    let widget = view.widgets.iter().find(|w| w.id == id).expect("widget");
    assert!(
        matches!(&widget.body, Body::Builtin { config, state: Some(state), .. } if *config == json!({ "workMinutes": 25, "breakMinutes": 10 })
            && *state == json!({ "phase": "focus", "endsAt": null, "remainingSec": 1500, "done": 1 }))
    );
    assert_eq!(
        refused(
            &store,
            json!({ "op": "update_widget", "id": id, "spec": example_spec() }),
            &user()
        ),
        "A built-in widget changes by its config."
    );
}

#[test]
fn state_is_checked_and_null_clears_it() {
    let dir = TempDir::new("state");
    let store = open(&dir);
    let timer = made(
        &store,
        json!({ "op": "add_widget", "widget": { "kind": "builtin", "type": "timer" } }),
    );
    assert_eq!(
        refused(
            &store,
            json!({ "op": "set_widget_state", "id": timer, "state": { "endsAt": "soon", "remainingSec": 1 } }),
            &user()
        ),
        "That widget's state isn't valid: state.endsAt must be a whole number from 0 to 9000000000000000"
    );
    ok(
        &store,
        json!({ "op": "set_widget_state", "id": timer, "state": { "endsAt": null, "remainingSec": 1 } }),
    );
    ok(
        &store,
        json!({ "op": "set_widget_state", "id": timer, "state": null }),
    );
    assert!(matches!(
        &store.view().widgets[0].body,
        Body::Builtin { state: None, .. }
    ));
    let spec = made(
        &store,
        json!({ "op": "add_widget", "widget": { "kind": "declarative", "spec": example_spec() } }),
    );
    assert_eq!(
        refused(
            &store,
            json!({ "op": "set_widget_state", "id": spec, "state": null }),
            &user()
        ),
        "Only built-in widgets have state."
    );
}

#[test]
fn specs_pass_the_validator_on_add_and_on_update() {
    let dir = TempDir::new("specs");
    let store = open(&dir);
    let mut bad = example_spec();
    bad["html"] = json!("<p>hi</p>");
    assert_eq!(
        refused(
            &store,
            json!({ "op": "add_widget", "widget": { "kind": "declarative", "spec": bad } }),
            &agent()
        ),
        "The widget description isn't valid: html is not allowed: widgets have no HTML, scripts or styles"
    );
    let id = apply(
        &store,
        json!({ "op": "add_widget", "widget": { "kind": "declarative", "spec": example_spec() } }),
        &agent(),
    )
    .expect("ok")
    .id
    .expect("id");
    let mut renamed = example_spec();
    renamed["title"] = json!("Reviews");
    apply(
        &store,
        json!({ "op": "update_widget", "id": id, "spec": renamed }),
        &agent(),
    )
    .expect("updated");
    let mut worse = example_spec();
    worse["link"] = json!("javascript:alert(1)");
    assert_eq!(
        refused(
            &store,
            json!({ "op": "update_widget", "id": id, "spec": worse }),
            &agent()
        ),
        "The widget description isn't valid: link must be an https link"
    );
    assert_eq!(
        refused(
            &store,
            json!({ "op": "update_widget", "id": id, "config": {} }),
            &agent()
        ),
        "A declarative widget changes by its spec."
    );
    assert!(
        matches!(&store.view().widgets[0].body, Body::Declarative { spec, .. } if spec["title"] == "Reviews")
    );
}

// ---- placing, moving, sizing, cloning, deleting ---------------------------------------------

#[test]
fn widgets_are_placed_moved_resized_and_taken_off_a_dashboard_but_stay_in_the_store() {
    let dir = TempDir::new("place");
    let (store, clock, _heard) = open_watched(&dir);
    let main = create(&store, "Main");
    let [a, b, c] = ["clock", "timer", "stopwatch"].map(|t| add_builtin(&store, &main, t));
    let spec = made(
        &store,
        json!({ "op": "add_widget", "dashboard_id": main, "widget": { "kind": "declarative", "spec": example_spec() } }),
    );
    let view = store.view();
    let sizes: Vec<Size> = view.dashboards[0]
        .placements
        .iter()
        .map(|p| p.size)
        .collect();
    assert_eq!(
        sizes,
        [Size::S, Size::S, Size::S, Size::M],
        "the catalog's sizes, M for a spec"
    );
    clock.store(NOW + 1000, Ordering::Relaxed);
    ok(
        &store,
        json!({ "op": "move_widget", "dashboard_id": main, "widget_id": c, "to": 0 }),
    );
    assert_eq!(
        placed(&store.view(), &main),
        [c.clone(), a.clone(), b.clone(), spec.clone()]
    );
    assert_eq!(
        store.view().dashboards[0].updated_at,
        "2025-12-08T09:30:01.123Z"
    );
    ok(
        &store,
        json!({ "op": "move_widget", "dashboard_id": main, "widget_id": c, "to": 99 }),
    );
    ok(
        &store,
        json!({ "op": "move_widget", "dashboard_id": main, "widget_id": a, "to": -5 }),
    );
    assert_eq!(
        placed(&store.view(), &main),
        [a.clone(), b.clone(), spec.clone(), c.clone()]
    );
    let orders: Vec<u32> = store.view().dashboards[0]
        .placements
        .iter()
        .map(|p| p.order)
        .collect();
    assert_eq!(orders, [0, 1, 2, 3]);
    ok(
        &store,
        json!({ "op": "resize_widget", "dashboard_id": main, "widget_id": b, "size": "l" }),
    );
    assert_eq!(store.view().dashboards[0].placements[1].size, Size::L);
    ok(
        &store,
        json!({ "op": "unplace_widget", "dashboard_id": main, "widget_id": b }),
    );
    assert_eq!(
        placed(&store.view(), &main),
        [a.clone(), spec.clone(), c.clone()]
    );
    assert_eq!(store.view().widgets.len(), 4, "still in the store");
    assert_eq!(
        refused(
            &store,
            json!({ "op": "unplace_widget", "dashboard_id": main, "widget_id": b }),
            &user()
        ),
        "That widget isn't on this dashboard."
    );
    assert_eq!(
        refused(
            &store,
            json!({ "op": "move_widget", "dashboard_id": main, "widget_id": b, "to": 0 }),
            &user()
        ),
        "That widget isn't on this dashboard."
    );
    assert_eq!(
        refused(
            &store,
            json!({ "op": "place_widget", "dashboard_id": main, "widget_id": a }),
            &user()
        ),
        "That widget is already on this dashboard."
    );
    ok(
        &store,
        json!({ "op": "place_widget", "dashboard_id": main, "widget_id": b, "size": "m" }),
    );
    assert_eq!(placed(&store.view(), &main).last(), Some(&b));
    assert_eq!(
        refused(
            &store,
            json!({ "op": "place_widget", "dashboard_id": main, "widget_id": "w_gone" }),
            &user()
        ),
        "That widget isn't there any more."
    );
}

#[test]
fn a_clone_shares_its_widgets_unless_asked_to_duplicate_them() {
    let dir = TempDir::new("clone");
    let store = open(&dir);
    let main = create(&store, "Main");
    let timer = add_builtin(&store, &main, "timer");
    let clock = add_builtin(&store, &main, "clock");
    ok(
        &store,
        json!({ "op": "resize_widget", "dashboard_id": main, "widget_id": clock, "size": "l" }),
    );
    ok(
        &store,
        json!({ "op": "set_widget_state", "id": timer, "state": { "endsAt": null, "remainingSec": 7 } }),
    );

    let shared = made(
        &store,
        json!({ "op": "clone_dashboard", "id": main, "name": "Shared", "duplicate_widgets": false }),
    );
    let view = store.view();
    assert_eq!(placed(&view, &shared), placed(&view, &main));
    assert_eq!(view.widgets.len(), 2);
    assert_eq!(view.dashboards[1].placements[1].size, Size::L);

    let copied = apply(
        &store,
        json!({ "op": "clone_dashboard", "id": main, "name": "Copied", "duplicate_widgets": true }),
        &agent(),
    )
    .expect("agent may clone")
    .id
    .expect("id");
    let view = store.view();
    let ids = placed(&view, &copied);
    assert_eq!(view.widgets.len(), 4);
    assert!(
        ids.iter()
            .all(|id| ![timer.clone(), clock.clone()].contains(id))
    );
    let copy = view.widgets.iter().find(|w| w.id == ids[0]).expect("copy");
    assert_eq!(copy.created_by, agent());
    assert!(
        matches!(&copy.body, Body::Builtin { widget_type, state: None, .. } if widget_type == "timer"),
        "fresh state"
    );
    assert_eq!(view.dashboards[2].placements[1].size, Size::L);
    assert_eq!(
        refused(
            &store,
            json!({ "op": "clone_dashboard", "id": main, "name": "shared", "duplicate_widgets": false }),
            &user()
        ),
        "There's already a dashboard called “shared”."
    );
}

#[test]
fn deleting_a_dashboard_keeps_its_widgets_and_discarding_a_widget_takes_it_off_every_dashboard() {
    let dir = TempDir::new("delete");
    let store = open(&dir);
    let main = create(&store, "Main");
    let clock = add_builtin(&store, &main, "clock");
    let other = made(
        &store,
        json!({ "op": "clone_dashboard", "id": main, "name": "Other", "duplicate_widgets": false }),
    );
    ok(&store, json!({ "op": "delete_dashboard", "id": main }));
    let view = store.view();
    assert_eq!(view.dashboards.len(), 1);
    assert_eq!(view.widgets.len(), 1, "the widget stays");
    ok(&store, json!({ "op": "discard_widget", "id": clock }));
    let view = store.view();
    assert!(view.widgets.is_empty());
    assert!(placed(&view, &other).is_empty());
    assert_eq!(
        refused(
            &store,
            json!({ "op": "discard_widget", "id": clock }),
            &user()
        ),
        "That widget isn't there any more."
    );
}

// ---- migration -------------------------------------------------------------------------------

#[test]
fn the_old_dashboard_moves_into_main_once_in_order_and_survives_a_reopen() {
    let dir = TempDir::new("migrate");
    let store = open(&dir);
    assert!(!store.view().migrated);
    let mut bad = example_spec();
    bad["script"] = json!("x");
    let old = json!({ "op": "migrate", "widgets": [
        { "type": "clock" },
        { "type": "ask" },
        { "type": "pomodoro" },
        { "type": "declarative", "spec": example_spec() },
        { "type": "declarative", "spec": bad },
        { "type": "slack-digest" },
        { "type": "timer" }
    ] });
    let main = made(&store, old.clone());
    let view = store.view();
    assert!(view.migrated);
    assert_eq!(view.dashboards[0].name, "Main");
    let kinds: Vec<String> = placed(&view, &main)
        .iter()
        .map(|id| {
            match &view
                .widgets
                .iter()
                .find(|w| &w.id == id)
                .expect("widget")
                .body
            {
                Body::Builtin { widget_type, .. } => widget_type.clone(),
                Body::Declarative { .. } => "declarative".into(),
            }
        })
        .collect();
    assert_eq!(kinds, ["clock", "pomodoro", "declarative", "timer"]);
    assert!(view.widgets.iter().all(|w| w.created_by == Actor::User));
    // Once: a second migration changes nothing, in this launch or the next.
    let bytes = read(&dir.file());
    assert_eq!(ok(&store, old.clone()).id, None);
    drop(store);
    let store = open(&dir);
    assert!(store.view().migrated);
    assert_eq!(ok(&store, old).id, None);
    assert_eq!(read(&dir.file()), bytes);
    assert_eq!(store.view().dashboards.len(), 1);
}

#[test]
fn a_migration_into_a_store_with_a_main_names_it_main_2() {
    let dir = TempDir::new("migrate-main-2");
    let store = open(&dir);
    create(&store, "main");
    let id = made(&store, json!({ "op": "migrate", "widgets": [] }));
    let view = store.view();
    assert_eq!(
        view.dashboards
            .iter()
            .find(|d| d.id == id)
            .expect("made")
            .name,
        "Main 2"
    );
}

// ---- the user's confirm ----------------------------------------------------------------------

#[test]
fn an_agent_can_only_ask_to_delete_and_only_the_apps_delete_does_it() {
    let dir = TempDir::new("pending");
    let store = open(&dir);
    let main = create(&store, "Main");
    let clock = add_builtin(&store, &main, "clock");
    for op in [
        json!({ "op": "delete_dashboard", "id": main }),
        json!({ "op": "discard_widget", "id": clock }),
        json!({ "op": "set_widget_state", "id": clock, "state": null }),
        json!({ "op": "migrate", "widgets": [] }),
        json!({ "op": "ack_notice" }),
        json!({ "op": "resolve_pending", "id": "p_any", "confirm": true }),
    ] {
        assert_eq!(refused(&store, op, &agent()), AGENT_REFUSED);
    }
    let request = apply(
        &store,
        json!({ "op": "request_delete", "action": "delete_dashboard", "target": main }),
        &agent(),
    )
    .expect("asked")
    .id
    .expect("id");
    let view = store.view();
    assert_eq!(view.dashboards.len(), 1, "asking deletes nothing");
    assert_eq!(view.pending[0].requested_by, agent());
    assert_eq!(view.pending[0].requested_at, "2025-12-08T09:30:00.123Z");
    // The agent can't answer its own request; the person can.
    let answer = json!({ "op": "resolve_pending", "id": request, "confirm": true });
    assert_eq!(refused(&store, answer.clone(), &agent()), AGENT_REFUSED);
    ok(&store, answer.clone());
    let view = store.view();
    assert!(view.dashboards.is_empty() && view.pending.is_empty());
    assert_eq!(view.widgets.len(), 1, "a deleted dashboard's widgets stay");
    assert_eq!(
        refused(&store, answer, &user()),
        "That request isn't there any more."
    );
}

#[test]
fn keep_drops_the_request_and_deletes_nothing() {
    let dir = TempDir::new("keep");
    let store = open(&dir);
    let widget = made(
        &store,
        json!({ "op": "add_widget", "widget": { "kind": "builtin", "type": "clock" } }),
    );
    let request = apply(
        &store,
        json!({ "op": "request_delete", "action": "delete_widget", "target": widget }),
        &agent(),
    )
    .expect("asked")
    .id
    .expect("id");
    ok(
        &store,
        json!({ "op": "resolve_pending", "id": request, "confirm": false }),
    );
    let view = store.view();
    assert_eq!(view.widgets.len(), 1);
    assert!(view.pending.is_empty());
    let again = apply(
        &store,
        json!({ "op": "request_delete", "action": "delete_widget", "target": widget }),
        &agent(),
    )
    .expect("asked")
    .id
    .expect("id");
    ok(
        &store,
        json!({ "op": "resolve_pending", "id": again, "confirm": true }),
    );
    assert!(
        store.view().widgets.is_empty(),
        "Delete discards the widget"
    );
}

#[test]
fn a_request_already_waiting_is_not_asked_twice_and_a_missing_target_cant_be_asked() {
    let dir = TempDir::new("dedup");
    let store = open(&dir);
    let main = create(&store, "Main");
    let ask = json!({ "op": "request_delete", "action": "delete_dashboard", "target": main });
    let first = apply(&store, ask.clone(), &agent()).expect("asked").id;
    let bytes = read(&dir.file());
    let other = Actor::agent("tester.2").expect("label");
    assert_eq!(apply(&store, ask, &other).expect("asked").id, first);
    assert_eq!(read(&dir.file()), bytes);
    assert_eq!(store.view().pending.len(), 1);
    assert_eq!(
        refused(
            &store,
            json!({ "op": "request_delete", "action": "delete_widget", "target": main }),
            &agent()
        ),
        "That widget isn't there any more."
    );
    assert_eq!(
        refused(
            &store,
            json!({ "op": "request_delete", "action": "delete_dashboard", "target": "d_gone" }),
            &agent()
        ),
        "That dashboard isn't there any more."
    );
}

#[test]
fn deleting_a_target_in_the_app_drops_the_requests_for_it() {
    let dir = TempDir::new("drop-requests");
    let store = open(&dir);
    let main = create(&store, "Main");
    let clock = add_builtin(&store, &main, "clock");
    for (action, target) in [("delete_dashboard", &main), ("delete_widget", &clock)] {
        apply(
            &store,
            json!({ "op": "request_delete", "action": action, "target": target }),
            &agent(),
        )
        .expect("asked");
    }
    ok(&store, json!({ "op": "discard_widget", "id": clock }));
    assert_eq!(store.view().pending.len(), 1);
    ok(&store, json!({ "op": "delete_dashboard", "id": main }));
    assert!(store.view().pending.is_empty());
}

#[test]
fn an_agent_may_build_and_arrange_dashboards() {
    let dir = TempDir::new("agent-ops");
    let store = open(&dir);
    let a = agent();
    let main = apply(
        &store,
        json!({ "op": "create_dashboard", "name": "Ops" }),
        &a,
    )
    .expect("create")
    .id
    .expect("id");
    let widget = apply(&store, json!({ "op": "add_widget", "widget": { "kind": "builtin", "type": "timer", "config": { "minutes": 3 } } }), &a)
        .expect("add")
        .id
        .expect("id");
    assert_eq!(
        store.view().widgets[0].created_by,
        a,
        "unplaced: the app shows it as newly created"
    );
    for op in [
        json!({ "op": "place_widget", "dashboard_id": main, "widget_id": widget }),
        json!({ "op": "resize_widget", "dashboard_id": main, "widget_id": widget, "size": "m" }),
        json!({ "op": "move_widget", "dashboard_id": main, "widget_id": widget, "to": 0 }),
        json!({ "op": "update_widget", "id": widget, "config": { "minutes": 4 } }),
        json!({ "op": "rename_dashboard", "id": main, "name": "Ops 2" }),
        json!({ "op": "unplace_widget", "dashboard_id": main, "widget_id": widget }),
    ] {
        apply(&store, op, &a).expect("allowed");
    }
}

// ---- ids, time, actors, the wire -------------------------------------------------------------

#[test]
fn ids_are_a_prefix_and_ten_base32_characters_all_different() {
    let dir = TempDir::new("ids");
    let store = open(&dir);
    let mut ids = std::collections::HashSet::new();
    for i in 0..40 {
        let id = create(&store, &format!("D{i}"));
        assert!(ids.insert(id.clone()));
        let (prefix, rest) = id.split_at(2);
        assert_eq!(prefix, "d_");
        assert_eq!(rest.len(), 10);
        assert!(
            rest.bytes()
                .all(|b| b.is_ascii_lowercase() || (b'2'..=b'7').contains(&b)),
            "{id}"
        );
    }
    let main = store.view().dashboards[0].id.clone();
    assert!(add_builtin(&store, &main, "clock").starts_with("w_"));
    let request = apply(
        &store,
        json!({ "op": "request_delete", "action": "delete_dashboard", "target": main }),
        &agent(),
    )
    .expect("p");
    assert!(request.id.expect("id").starts_with("p_"));
}

#[test]
fn timestamps_are_rfc_3339_in_utc_with_milliseconds_as_javascript_writes_them() {
    for (ms, text) in [
        (0, "1970-01-01T00:00:00.000Z"),
        (1_765_186_200_123, "2025-12-08T09:30:00.123Z"),
        (951_782_400_000, "2000-02-29T00:00:00.000Z"),
        (1_709_210_096_789, "2024-02-29T12:34:56.789Z"),
        (4_102_444_800_999, "2100-01-01T00:00:00.999Z"),
    ] {
        assert_eq!(timestamp(ms), text);
    }
}

#[test]
fn actors_are_user_or_an_agent_by_its_label() {
    assert_eq!(Actor::parse("user"), Ok(Actor::User));
    assert_eq!(
        Actor::parse("agent:coder-1.a_b"),
        Ok(Actor::Agent("coder-1.a_b".into()))
    );
    for bad in [
        "agent:",
        "agent:a b",
        "agent:<x>",
        "someone",
        "",
        &format!("agent:{}", "a".repeat(65)),
    ] {
        assert_eq!(Actor::parse(bad), Err(BAD_LABEL.to_owned()), "{bad}");
    }
    assert_eq!(
        serde_json::to_value(agent()).expect("json"),
        json!("agent:coder-1")
    );
    assert_eq!(
        serde_json::from_value::<Actor>(json!("user")).expect("user"),
        Actor::User
    );
    assert!(serde_json::from_value::<Actor>(json!("agent:a b")).is_err());
}

#[test]
fn every_op_the_ui_sends_reads_as_an_op() {
    for (text, name) in [
        (
            r#"{"op":"create_dashboard","name":"A"}"#,
            "create_dashboard",
        ),
        (
            r#"{"op":"rename_dashboard","id":"d","name":"A"}"#,
            "rename_dashboard",
        ),
        (
            r#"{"op":"clone_dashboard","id":"d","name":"A","duplicate_widgets":true}"#,
            "clone_dashboard",
        ),
        (r#"{"op":"delete_dashboard","id":"d"}"#, "delete_dashboard"),
        (
            r#"{"op":"add_widget","widget":{"kind":"builtin","type":"clock"}}"#,
            "add_widget",
        ),
        (
            r#"{"op":"add_widget","widget":{"kind":"declarative","spec":{}},"dashboard_id":"d","size":"l"}"#,
            "add_widget",
        ),
        (
            r#"{"op":"update_widget","id":"w","config":{"minutes":3}}"#,
            "update_widget",
        ),
        (
            r#"{"op":"set_widget_state","id":"w","state":null}"#,
            "set_widget_state",
        ),
        (r#"{"op":"discard_widget","id":"w"}"#, "discard_widget"),
        (
            r#"{"op":"place_widget","dashboard_id":"d","widget_id":"w"}"#,
            "place_widget",
        ),
        (
            r#"{"op":"unplace_widget","dashboard_id":"d","widget_id":"w"}"#,
            "unplace_widget",
        ),
        (
            r#"{"op":"move_widget","dashboard_id":"d","widget_id":"w","to":2}"#,
            "move_widget",
        ),
        (
            r#"{"op":"resize_widget","dashboard_id":"d","widget_id":"w","size":"s"}"#,
            "resize_widget",
        ),
        (
            r#"{"op":"request_delete","action":"delete_widget","target":"w"}"#,
            "request_delete",
        ),
        (
            r#"{"op":"resolve_pending","id":"p","confirm":false}"#,
            "resolve_pending",
        ),
        (
            r#"{"op":"migrate","widgets":[{"type":"clock"},{"type":"declarative","spec":{}}]}"#,
            "migrate",
        ),
        (r#"{"op":"ack_notice"}"#, "ack_notice"),
    ] {
        let op: Op = serde_json::from_str(text).unwrap_or_else(|e| panic!("{text}: {e}"));
        assert_eq!(op.name(), name);
    }
    // A config of null is a config of null (refused by the schema), not a missing one.
    let op: Op = serde_json::from_str(
        r#"{"op":"add_widget","widget":{"kind":"builtin","type":"clock","config":null}}"#,
    )
    .expect("op");
    assert!(matches!(
        op,
        Op::AddWidget {
            widget: NewWidget::Builtin {
                config: Some(Value::Null),
                ..
            },
            ..
        }
    ));
    assert!(
        serde_json::from_str::<Op>(
            r#"{"op":"resize_widget","dashboard_id":"d","widget_id":"w","size":"xl"}"#
        )
        .is_err()
    );
    assert!(serde_json::from_str::<Op>(r#"{"op":"drop_tables"}"#).is_err());
}

#[test]
fn the_agent_ops_match_the_ts_list() {
    let types = include_str!("../../../src/core/dashboards/types.ts");
    let start = types
        .find("export const AGENT_OPS")
        .expect("AGENT_OPS in types.ts");
    let list = &types[start..types[start..].find("];").expect("end") + start];
    let ts: Vec<&str> = list.split('"').skip(1).step_by(2).collect();
    assert_eq!(ts, AGENT_OPS);
}

// ---- review fixes: labels, unreadable files, caps, state across an edit, two writers ---------

#[test]
fn an_agent_label_built_directly_is_checked_before_anything_runs() {
    let dir = TempDir::new("bad-label");
    let store = open(&dir);
    create(&store, "Main");
    let bytes = read(&dir.file());
    for label in ["a b", "", "a/b", "agent:x", &"x".repeat(65)] {
        let bad = Actor::Agent(label.to_owned());
        assert_eq!(
            refused(
                &store,
                json!({ "op": "create_dashboard", "name": "Ops" }),
                &bad
            ),
            BAD_LABEL,
            "{label:?}"
        );
    }
    assert_eq!(read(&dir.file()), bytes, "the file stays byte for byte");
    // And so the file always reads back.
    drop(store);
    let again = open(&dir);
    assert_eq!(again.view().notice, None);
    assert_eq!(again.view().dashboards.len(), 1);
}

#[cfg(unix)]
#[test]
fn a_file_that_cant_be_opened_is_left_as_it_is_and_nothing_is_written() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new("unreadable");
    {
        let store = open(&dir);
        create(&store, "Main");
    }
    let healthy = read(&dir.file());
    std::fs::set_permissions(dir.file(), std::fs::Permissions::from_mode(0o000)).expect("chmod");
    if std::fs::read(dir.file()).is_ok() {
        // Running as root: permissions don't stop a read, so there's nothing to test.
        return;
    }
    let store = open(&dir);
    std::fs::set_permissions(dir.file(), std::fs::Permissions::from_mode(0o644)).expect("chmod");
    assert_eq!(store.view().notice.as_deref(), Some(UNREADABLE));
    assert!(store.view().dashboards.is_empty());
    assert_eq!(
        refused(
            &store,
            json!({ "op": "migrate", "widgets": [{ "type": "clock" }] }),
            &user()
        ),
        UNREADABLE
    );
    assert_eq!(read(&dir.file()), healthy, "the healthy file is untouched");
    assert_eq!(dir.names(), [FILE_NAME], "and not set aside");
}

#[test]
fn a_file_over_a_cap_can_still_shrink_but_not_grow() {
    let dir = TempDir::new("over-cap");
    let at = "2025-12-08T09:30:00.123Z";
    let dashboards: Vec<Value> = (0..=MAX_DASHBOARDS)
        .map(|i| json!({ "id": format!("d_{i:010}"), "name": format!("D{i}"), "created_at": at, "updated_at": at, "placements": [] }))
        .collect();
    let file = json!({ "version": 1, "migrated": true, "dashboards": dashboards, "widgets": [], "pending": [] });
    std::fs::write(dir.file(), serde_json::to_vec(&file).expect("json")).expect("write");
    let store = open(&dir);
    assert_eq!(store.view().dashboards.len(), MAX_DASHBOARDS + 1);
    refused(
        &store,
        json!({ "op": "create_dashboard", "name": "One more" }),
        &user(),
    );
    ok(
        &store,
        json!({ "op": "rename_dashboard", "id": "d_0000000000", "name": "Renamed" }),
    );
    ok(
        &store,
        json!({ "op": "delete_dashboard", "id": "d_0000000001" }),
    );
    assert_eq!(store.view().dashboards.len(), MAX_DASHBOARDS);
}

#[test]
fn a_config_edit_keeps_a_running_timer_an_alarms_switch_and_a_pomodoros_count() {
    let dir = TempDir::new("carry-state");
    let store = open(&dir);
    let main = create(&store, "Main");
    let state_of = |store: &Dashboards, id: &str| {
        let view = store.view();
        let widget = view.widgets.iter().find(|w| w.id == id).expect("widget");
        match &widget.body {
            Body::Builtin { state, .. } => state.clone(),
            Body::Declarative { .. } => None,
        }
    };
    // A running timer runs on to its end; a stopped one starts afresh.
    let timer = add_builtin(&store, &main, "timer");
    let running = json!({ "endsAt": 1_765_186_500_000u64, "remainingSec": 300 });
    ok(
        &store,
        json!({ "op": "set_widget_state", "id": timer, "state": running }),
    );
    apply(
        &store,
        json!({ "op": "update_widget", "id": timer, "config": { "minutes": 9 } }),
        &agent(),
    )
    .expect("agent edit");
    assert_eq!(state_of(&store, &timer), Some(running));
    ok(
        &store,
        json!({ "op": "set_widget_state", "id": timer, "state": { "endsAt": null, "remainingSec": 60 } }),
    );
    ok(
        &store,
        json!({ "op": "update_widget", "id": timer, "config": { "minutes": 12 } }),
    );
    assert_eq!(state_of(&store, &timer), None);
    // An alarm the person turned off stays off.
    let alarm = made(
        &store,
        json!({ "op": "add_widget", "dashboard_id": main, "widget": { "kind": "builtin", "type": "alarm", "config": { "time": "09:00" } } }),
    );
    let off = json!({ "on": false, "lastFiredAt": null });
    ok(
        &store,
        json!({ "op": "set_widget_state", "id": alarm, "state": off }),
    );
    apply(
        &store,
        json!({ "op": "update_widget", "id": alarm, "config": { "time": "07:15" } }),
        &agent(),
    )
    .expect("agent edit");
    assert_eq!(state_of(&store, &alarm), Some(off));
    // A stopped pomodoro keeps its count and starts its next focus at the new length.
    let pomodoro = add_builtin(&store, &main, "pomodoro");
    ok(
        &store,
        json!({ "op": "set_widget_state", "id": pomodoro, "state": { "phase": "break", "endsAt": null, "remainingSec": 100, "done": 3 } }),
    );
    ok(
        &store,
        json!({ "op": "update_widget", "id": pomodoro, "config": { "workMinutes": 40, "breakMinutes": 5 } }),
    );
    assert_eq!(
        state_of(&store, &pomodoro),
        Some(json!({ "phase": "focus", "endsAt": null, "remainingSec": 2400, "done": 3 }))
    );
    // A state written with 4.0 is kept as 4, as a config is (JS has one number type).
    ok(
        &store,
        json!({ "op": "set_widget_state", "id": pomodoro, "state": { "phase": "break", "endsAt": null, "remainingSec": 100.0, "done": 4.0 } }),
    );
    assert_eq!(
        state_of(&store, &pomodoro),
        Some(json!({ "phase": "break", "endsAt": null, "remainingSec": 100, "done": 4 }))
    );
    // A count edited to 3.0 by hand in the file is the same count on a config edit, as in the TS
    // store.
    drop(store);
    let text = String::from_utf8(read(&dir.file())).expect("utf-8");
    assert_eq!(text.matches("\"done\": 4").count(), 1);
    std::fs::write(dir.file(), text.replace("\"done\": 4", "\"done\": 3.0")).expect("edit");
    let store = open(&dir);
    ok(
        &store,
        json!({ "op": "update_widget", "id": pomodoro, "config": { "workMinutes": 30, "breakMinutes": 5 } }),
    );
    assert_eq!(
        state_of(&store, &pomodoro),
        Some(json!({ "phase": "focus", "endsAt": null, "remainingSec": 1800, "done": 3 }))
    );
}

#[test]
fn two_writers_at_once_lose_nothing_and_every_change_has_its_own_rev() {
    let dir = TempDir::new("two-writers");
    let revs = Arc::new(std::sync::Mutex::new(Vec::new()));
    let heard = revs.clone();
    let store = Arc::new(Dashboards::open(
        dir.0.clone(),
        Box::new(|| NOW),
        Some(Box::new(move |view: &View| {
            heard.lock().expect("revs").push(view.rev);
        })),
    ));
    let main = create(&store, "Main");
    let writers: Vec<_> = [user(), agent()]
        .into_iter()
        .map(|actor| {
            let (store, main) = (store.clone(), main.clone());
            std::thread::spawn(move || {
                for _ in 0..40 {
                    apply(
                        &store,
                        json!({ "op": "add_widget", "dashboard_id": main, "widget": { "kind": "builtin", "type": "clock" } }),
                        &actor,
                    )
                    .expect("added");
                }
            })
        })
        .collect();
    for writer in writers {
        writer.join().expect("writer");
    }
    assert_eq!(store.view().widgets.len(), 80);
    assert_eq!(store.view().dashboards[0].placements.len(), 80);
    let file: StoreFile = serde_json::from_slice(&read(&dir.file())).expect("the file parses");
    assert_eq!(file.widgets.len(), 80);
    let mut revs = revs.lock().expect("revs").clone();
    assert_eq!(revs.len(), 81, "one announcement per change");
    revs.sort_unstable();
    revs.dedup();
    assert_eq!(revs.len(), 81, "each with its own rev");
}

// ---- pushed data -----------------------------------------------------------------------------

/// The example spec, with a pushed source (and no refresh: a pushed widget has none).
fn pushed_spec() -> Value {
    let mut spec = example_spec();
    spec["source"] = json!({ "kind": "pushed" });
    spec.as_object_mut().expect("spec").remove("refresh");
    spec
}

fn add_pushed(store: &Dashboards, actor: &Actor) -> String {
    apply(
        store,
        json!({ "op": "add_widget", "widget": { "kind": "declarative", "spec": pushed_spec() } }),
        actor,
    )
    .expect("added")
    .id
    .expect("an id")
}

fn push(store: &Dashboards, id: &str, data: Value, actor: &Actor) -> Result<Applied, String> {
    apply(
        store,
        json!({ "op": "push_data", "id": id, "data": data }),
        actor,
    )
}

fn widget_state(store: &Dashboards, id: &str) -> Option<Value> {
    store
        .view()
        .widgets
        .into_iter()
        .find(|w| w.id == id)
        .and_then(|w| match w.body {
            Body::Declarative { state, .. } | Body::Builtin { state, .. } => state,
        })
}

#[test]
fn the_agent_that_made_a_pushed_widget_pushes_its_data_and_the_file_keeps_it_with_the_widget() {
    let dir = TempDir::new("push");
    let store = open(&dir);
    let id = add_pushed(&store, &agent());
    assert_eq!(widget_state(&store, &id), None, "nothing pushed yet");
    let data = json!({ "items": [{ "title": "One", "url": "https://example.com/1" }] });
    push(&store, &id, data.clone(), &agent()).expect("pushed");
    assert_eq!(
        widget_state(&store, &id),
        Some(json!({ "data": data, "pushedAt": "2025-12-08T09:30:00.123Z" }))
    );
    let file: Value = serde_json::from_slice(&read(&dir.file())).expect("json");
    assert_eq!(file["widgets"][0]["state"]["data"], data, "in the store");
    assert!(
        file["widgets"][0]["spec"].get("data").is_none(),
        "not in the spec"
    );
    assert!(store.view().problems.is_empty(), "a pushed spec is valid");
}

/// `[[…[0]…]]`: `levels` arrays deep.
fn nested(levels: usize) -> Value {
    (0..levels).fold(json!(0), |inside, _| Value::Array(vec![inside]))
}

#[test]
fn pushed_data_nests_at_most_32_levels_so_the_file_always_reads_back() {
    let dir = TempDir::new("push-depth");
    let store = open(&dir);
    let main = create(&store, "Main");
    let id = add_pushed(&store, &agent());
    assert_eq!(depth(&nested(MAX_DATA_DEPTH)), MAX_DATA_DEPTH);
    assert_eq!(depth(&json!({ "a": [1, { "b": [] }] })), 4);
    push(&store, &id, nested(MAX_DATA_DEPTH), &agent()).expect("32 levels fit");
    let bytes = read(&dir.file());
    // 124 levels: a request the tool server reads (serde_json's 128, less the envelope), which
    // four levels down in the file would make it unreadable.
    for levels in [MAX_DATA_DEPTH + 1, 124] {
        assert_eq!(
            push(&store, &id, nested(levels), &agent()).expect_err("too deep"),
            DATA_TOO_DEEP
        );
    }
    assert_eq!(read(&dir.file()), bytes, "a refused push writes nothing");
    // The file reads back, in this process and the next: nothing is set aside.
    drop(store);
    let again = open(&dir);
    assert_eq!(again.view().notice, None);
    assert_eq!(again.view().dashboards[0].id, main);
    assert_eq!(dir.names(), [FILE_NAME]);
    // The browser preview's store has the same limit and words.
    let types = include_str!("../../../src/core/dashboards/types.ts");
    assert!(types.contains(&format!("dataDepth: {MAX_DATA_DEPTH},")));
    let fake = include_str!("../../../src/core/fake/dashboards.ts");
    assert!(fake.contains(&format!("refuse(\"{DATA_TOO_DEEP}\")")));
}

#[test]
fn no_write_leaves_a_file_the_store_cant_read_back() {
    let mut file = StoreFile::default();
    encode(&file).expect("an empty store");
    // A state nested past what serde_json reads (an op that let one through): refused.
    file.widgets.push(Widget {
        id: "w_deep0000000".into(),
        body: Body::Declarative {
            spec: pushed_spec(),
            state: Some(json!({ "data": nested(130), "pushedAt": "2026-12-08T10:00:00.000Z" })),
        },
        created_at: "2026-12-08T10:00:00.000Z".into(),
        created_by: agent(),
    });
    assert_eq!(
        encode(&file).expect_err("can't read back"),
        WOULD_NOT_READ_BACK
    );
}

#[test]
fn the_tool_server_never_sets_an_unreadable_file_aside_and_refuses_until_it_reads() {
    let dir = TempDir::new("tools-unreadable");
    std::fs::write(dir.file(), b"{ not a store").expect("a file this rlx can't read");
    let tools = Dashboards::open_for_tools(dir.0.clone(), Box::new(|| NOW));
    assert_eq!(read(&dir.file()), b"{ not a store", "left exactly as it is");
    assert_eq!(dir.names(), [FILE_NAME], "nothing set aside");
    assert_eq!(tools.view().notice, None, "the notice is the app's");
    assert_eq!(tools.read_fresh().expect_err("a read"), CHANGED_UNREADABLE);
    assert_eq!(
        apply(
            &tools,
            json!({ "op": "create_dashboard", "name": "Ops" }),
            &agent()
        )
        .expect_err("a write"),
        CHANGED_UNREADABLE
    );
    assert_eq!(read(&dir.file()), b"{ not a store");
    // The app sets it aside and says so; the tools then read the fresh store.
    let app = open(&dir);
    assert!(app.view().notice.is_some());
    create(&app, "Main");
    assert_eq!(tools.read_fresh(), Ok(true));
    assert_eq!(tools.view().dashboards.len(), 1);
}

#[test]
fn only_the_creator_pushes_only_to_a_pushed_widget_and_at_most_64_kb() {
    let dir = TempDir::new("push-rules");
    let store = open(&dir);
    let id = add_pushed(&store, &agent());
    let other = Actor::agent("prj_x.someone-else").expect("label");
    assert_eq!(
        push(&store, &id, json!({}), &other).expect_err("another agent"),
        NOT_CREATOR
    );
    assert_eq!(
        push(&store, &id, json!({}), &user()).expect_err("the person"),
        NOT_CREATOR
    );
    let connector = made(
        &store,
        json!({ "op": "add_widget", "widget": { "kind": "declarative", "spec": example_spec() } }),
    );
    assert_eq!(
        push(&store, &connector, json!({}), &user()).expect_err("a connector widget"),
        NOT_PUSHED
    );
    let main = create(&store, "Main");
    let timer = add_builtin(&store, &main, "timer");
    assert_eq!(
        push(&store, &timer, json!({}), &user()).expect_err("a built-in"),
        NOT_PUSHED
    );
    // 64 KiB exactly, as JSON.stringify measures it ("x…" is the length plus two quotes).
    let fits = Value::String("x".repeat(MAX_DATA_BYTES - 2));
    assert_eq!(json_len(&fits), MAX_DATA_BYTES);
    push(&store, &id, fits, &agent()).expect("64 KiB fits");
    let bytes = read(&dir.file());
    let over = Value::String("x".repeat(MAX_DATA_BYTES - 1));
    assert_eq!(
        push(&store, &id, over, &agent()).expect_err("one byte over"),
        DATA_TOO_LARGE
    );
    assert_eq!(read(&dir.file()), bytes, "a refused push writes nothing");
}

#[test]
fn a_pushed_widget_keeps_its_data_through_a_spec_edit_and_a_copy_starts_without() {
    let dir = TempDir::new("push-keep");
    let store = open(&dir);
    let id = add_pushed(&store, &agent());
    push(&store, &id, json!({ "items": [] }), &agent()).expect("pushed");
    let mut retitled = pushed_spec();
    retitled["title"] = json!("Renamed");
    apply(
        &store,
        json!({ "op": "update_widget", "id": id, "spec": retitled }),
        &agent(),
    )
    .expect("updated");
    assert!(widget_state(&store, &id).is_some(), "still pushed: kept");

    let main = create(&store, "Main");
    ok(
        &store,
        json!({ "op": "place_widget", "dashboard_id": main, "widget_id": id }),
    );
    let copy = made(
        &store,
        json!({ "op": "clone_dashboard", "id": main, "name": "Copy", "duplicate_widgets": true }),
    );
    let view = store.view();
    let copied = &view
        .dashboards
        .iter()
        .find(|d| d.id == copy)
        .expect("copy")
        .placements[0];
    assert_eq!(
        widget_state(&store, &copied.widget_id),
        None,
        "a copy starts fresh"
    );
    assert_eq!(
        view.widgets
            .iter()
            .find(|w| w.id == copied.widget_id)
            .expect("w")
            .created_by,
        user(),
        "and is the copier's"
    );

    apply(
        &store,
        json!({ "op": "update_widget", "id": id, "spec": example_spec() }),
        &agent(),
    )
    .expect("no longer pushed");
    assert_eq!(widget_state(&store, &id), None, "its pushed data goes");
}

// ---- many processes --------------------------------------------------------------------------

/// Another process's store on the same dir: its own lock handle, its own memory.
fn other(dir: &TempDir) -> Dashboards {
    open(dir)
}

#[test]
fn a_write_reads_the_file_again_first_so_another_stores_write_is_never_lost() {
    let dir = TempDir::new("two-stores");
    let (app, _clock, heard) = open_watched(&dir);
    let tools = other(&dir);
    let main = create(&app, "Main");
    let before = heard.load(Ordering::Relaxed);
    // The tools' store opened before "Main" was made: its write must still keep it.
    apply(
        &tools,
        json!({ "op": "create_dashboard", "name": "Agent's" }),
        &agent(),
    )
    .expect("the agent's");
    // The app's next write starts from the file as the agent left it, and announces that first.
    ok(
        &app,
        json!({ "op": "rename_dashboard", "id": main, "name": "Home" }),
    );
    let names: Vec<String> = app
        .view()
        .dashboards
        .iter()
        .map(|d| d.name.clone())
        .collect();
    assert_eq!(names, ["Home", "Agent's"]);
    let file: StoreFile = serde_json::from_slice(&read(&dir.file())).expect("parses");
    assert_eq!(file.dashboards.len(), 2);
    assert_eq!(file.rev, 3, "three writes, three revs");
    // One announcement: the app's own write's view, which has the agent's in it.
    assert_eq!(heard.load(Ordering::Relaxed), before + 1);
}

#[test]
fn three_stores_writing_at_once_make_every_change_with_its_own_rev() {
    let dir = TempDir::new("three-stores");
    let stores: Vec<Arc<Dashboards>> = (0..3).map(|_| Arc::new(open(&dir))).collect();
    let main = create(&stores[0], "Main");
    let writers: Vec<_> = stores
        .iter()
        .cloned()
        .map(|store| {
            let main = main.clone();
            std::thread::spawn(move || {
                (0..40)
                    .map(|_| {
                        apply(
                            &store,
                            json!({ "op": "add_widget", "dashboard_id": main, "widget": { "kind": "builtin", "type": "clock" } }),
                            &agent(),
                        )
                        .expect("added")
                        .view
                        .rev
                    })
                    .collect::<Vec<u64>>()
            })
        })
        .collect();
    let mut revs: Vec<u64> = writers
        .into_iter()
        .flat_map(|w| w.join().expect("writer"))
        .collect();
    let file: StoreFile = serde_json::from_slice(&read(&dir.file())).expect("the file parses");
    assert_eq!(file.widgets.len(), 120);
    assert_eq!(file.dashboards[0].placements.len(), 120);
    assert_eq!(file.rev, 121);
    revs.sort_unstable();
    revs.dedup();
    assert_eq!(revs.len(), 120, "each write its own rev");
    for store in &stores {
        store.sync();
        assert_eq!(store.view().widgets.len(), 120, "every store sees them all");
    }
}

#[test]
fn sync_takes_in_another_stores_write_once_and_says_so() {
    let dir = TempDir::new("sync");
    let (app, _clock, heard) = open_watched(&dir);
    let tools = other(&dir);
    assert!(!app.sync(), "nothing new");
    let rev = app.view().rev;
    apply(
        &tools,
        json!({ "op": "create_dashboard", "name": "From an agent" }),
        &agent(),
    )
    .expect("written");
    assert!(app.sync(), "the agent's write");
    assert_eq!(app.view().dashboards[0].name, "From an agent");
    assert!(app.view().rev > rev);
    assert_eq!(heard.load(Ordering::Relaxed), 1, "announced once");
    assert!(!app.sync(), "and not again");
    assert_eq!(heard.load(Ordering::Relaxed), 1);
}

#[test]
fn a_file_removed_under_the_app_is_put_back_at_once_and_said_once() {
    let dir = TempDir::new("vanished");
    let (app, _clock, heard) = open_watched(&dir);
    let main = create(&app, "Main");
    let rev = app.view().rev;
    let count = heard.load(Ordering::Relaxed);
    // Another program moves it aside (or deletes it).
    let moved = dir.0.join("moved.json");
    std::fs::rename(dir.file(), &moved).expect("moved");
    let bytes = read(&moved);
    // The app's next look puts what it had back at once, says so in a newer view, and announces
    // it.
    assert!(app.sync(), "the app says so");
    assert_eq!(read(&dir.file()), bytes, "put back as it was");
    let view = app.view();
    assert_eq!(view.dashboards.len(), 1, "what it had stays");
    assert_eq!(view.dashboards[0].id, main);
    assert_eq!(view.notice.as_deref(), Some(PUT_BACK));
    assert!(view.rev > rev, "a newer view");
    assert_eq!(heard.load(Ordering::Relaxed), count + 1, "announced");
    assert!(!app.sync(), "once");
    assert_eq!(read(&moved), bytes, "the moved file is left as it is");
    // OK'd, it's gone; the next change goes to the file as usual.
    ok(&app, json!({ "op": "ack_notice" }));
    create(&app, "Ops");
    assert_eq!(app.view().notice, None);
    assert_eq!(dashboard_names(&open(&dir)), ["Main", "Ops"]);
    // A store with nothing in it yet is put back too, quietly.
    let fresh = TempDir::new("vanished-fresh");
    let store = open(&fresh);
    std::fs::remove_file(fresh.file()).expect("removed");
    assert!(!store.sync(), "nothing to say");
    assert_eq!(store.view().notice, None);
    let file: StoreFile = serde_json::from_slice(&read(&fresh.file())).expect("made again");
    assert_eq!(file, StoreFile::default());
}

#[test]
fn the_app_makes_the_file_when_it_opens_so_a_tool_server_always_has_one() {
    // A first run: no dir, no file. The app makes both, an empty store, and says nothing.
    let parent = TempDir::new("first-run");
    let dir = parent.0.join("data");
    let app = Dashboards::open(dir.clone(), Box::new(|| NOW), None);
    let file: StoreFile =
        serde_json::from_slice(&read(&dir.join(FILE_NAME))).expect("the app made it");
    assert_eq!(file, StoreFile::default());
    assert_eq!(app.view().notice, None);
    assert!(!app.sync(), "what it wrote is what it has");
    // A tool server started now finds it, and its write keeps what the app makes.
    let tools = Dashboards::open_for_tools(dir.clone(), Box::new(|| NOW));
    create(&app, "Main");
    apply(
        &tools,
        json!({ "op": "create_dashboard", "name": "Agent made" }),
        &agent(),
    )
    .expect("a write");
    assert!(app.sync());
    assert_eq!(dashboard_names(&app), ["Main", "Agent made"]);
}

#[test]
fn an_app_that_opens_while_another_process_holds_the_lock_makes_the_file_at_its_first_look() {
    let dir = TempDir::new("first-run-busy");
    let lock = hold_lock(&dir);
    let app = open(&dir);
    assert!(!dir.file().exists(), "open never waits for the lock");
    drop(lock);
    // The page's first read (or the watcher's first look) makes it, quietly.
    assert!(!app.sync(), "nothing to say");
    let file: StoreFile = serde_json::from_slice(&read(&dir.file())).expect("made");
    assert_eq!(file, StoreFile::default());
    assert_eq!(app.view().notice, None);
}

#[test]
fn a_tool_server_that_finds_no_file_refuses_and_makes_nothing() {
    // No dir at all: no dir, file, lock or temp file is made.
    let parent = TempDir::new("tools-no-dir");
    let dir = parent.0.join("data");
    let tools = Dashboards::open_for_tools(dir.clone(), Box::new(|| NOW));
    assert_eq!(tools.read_fresh().expect_err("a read"), NOT_THERE);
    assert_eq!(
        apply(
            &tools,
            json!({ "op": "create_dashboard", "name": "Agent made" }),
            &agent()
        )
        .expect_err("a write"),
        NOT_THERE
    );
    assert!(!dir.exists(), "the dir is the app's to make");
    assert!(parent.names().is_empty());
    // The dir, with its lock, but no file (removed outside rlx while no app runs): the same.
    let dir = TempDir::new("tools-no-file");
    drop(open(&dir));
    std::fs::remove_file(dir.file()).expect("removed");
    let tools = Dashboards::open_for_tools(dir.0.clone(), Box::new(|| NOW));
    assert_eq!(tools.read_fresh().expect_err("a read"), NOT_THERE);
    assert_eq!(
        apply(
            &tools,
            json!({ "op": "create_dashboard", "name": "Agent made" }),
            &agent()
        )
        .expect_err("a write"),
        NOT_THERE
    );
    assert!(dir.names().is_empty(), "nothing written: {:?}", dir.names());
    // The app opens and makes it; the tool server's retry works.
    let app = open(&dir);
    apply(
        &tools,
        json!({ "op": "create_dashboard", "name": "Agent made" }),
        &agent(),
    )
    .expect("the retry");
    assert!(app.sync());
    assert_eq!(dashboard_names(&app), ["Agent made"]);
}

#[test]
fn the_app_puts_a_removed_file_back_at_its_own_next_change_even_one_it_refuses() {
    let dir = TempDir::new("put-back-on-write");
    let app = open(&dir);
    create(&app, "Main");
    std::fs::remove_file(dir.file()).expect("removed");
    // Before any look, the person's change: refused (the name is taken), but the file is back.
    assert_eq!(
        refused(
            &app,
            json!({ "op": "create_dashboard", "name": "main" }),
            &user()
        ),
        "There's already a dashboard called “main”."
    );
    assert_eq!(dashboard_names(&open(&dir)), ["Main"]);
    assert_eq!(app.view().notice.as_deref(), Some(PUT_BACK));
}

#[test]
fn the_app_makes_its_dir_again_when_the_whole_dir_is_removed() {
    let parent = TempDir::new("dir-gone");
    let dir = parent.0.join("data");
    let app = Dashboards::open(dir.clone(), Box::new(|| NOW), None);
    create(&app, "Main");
    std::fs::remove_dir_all(&dir).expect("removed");
    assert!(app.sync());
    assert_eq!(app.view().notice.as_deref(), Some(PUT_BACK));
    let file: StoreFile = serde_json::from_slice(&read(&dir.join(FILE_NAME))).expect("put back");
    assert_eq!(file.dashboards[0].name, "Main");
}

#[test]
fn putting_the_file_back_is_a_write_so_it_waits_for_another_processs_read() {
    let dir = TempDir::new("put-back-lock");
    let app = open(&dir).with_lock_wait(std::time::Duration::from_millis(200));
    create(&app, "Main");
    std::fs::remove_file(dir.file()).expect("removed");
    // A tool server is reading (the shared lock) for longer than the app waits.
    let reader = std::fs::File::options()
        .read(true)
        .write(true)
        .open(dir.0.join(LOCK_NAME))
        .expect("the lock file");
    reader.lock_shared().expect("a reader");
    assert!(!app.sync());
    assert!(!dir.file().exists(), "never written under another's lock");
    drop(reader);
    assert!(app.sync());
    assert_eq!(dashboard_names(&open(&dir)), ["Main"]);
}

#[cfg(unix)]
#[test]
fn a_file_the_app_cant_put_back_yet_is_kept_said_and_tried_again() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new("put-back-later");
    let app = open(&dir);
    create(&app, "Main");
    std::fs::remove_file(dir.file()).expect("removed");
    std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o500)).expect("chmod");
    // It can't write there: what it had stays, and it says so in a newer view.
    let rev = app.view().rev;
    assert!(app.sync());
    assert_eq!(app.view().notice.as_deref(), Some(VANISHED));
    assert_eq!(dashboard_names(&app), ["Main"]);
    assert!(app.view().rev > rev);
    assert!(!app.sync(), "said once");
    // A change waits too, and says why; nothing of it is kept.
    let before = app.view();
    assert_eq!(
        refused(
            &app,
            json!({ "op": "create_dashboard", "name": "Ops" }),
            &user()
        ),
        VANISHED_CHANGE
    );
    assert_eq!(app.view(), before);
    // The next look, once it can, puts it back, and says that.
    std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    assert!(app.sync());
    assert_eq!(app.view().notice.as_deref(), Some(PUT_BACK));
    assert_eq!(dashboard_names(&open(&dir)), ["Main"]);
    // Or the person's next change does it, with the change.
    std::fs::remove_file(dir.file()).expect("removed");
    ok(&app, json!({ "op": "ack_notice" }));
    std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o500)).expect("chmod");
    assert!(app.sync());
    assert_eq!(app.view().notice.as_deref(), Some(VANISHED));
    std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    create(&app, "Ops");
    assert_eq!(app.view().notice.as_deref(), Some(PUT_BACK));
    assert_eq!(dashboard_names(&open(&dir)), ["Main", "Ops"]);
}

/// Another program's `mv restore.json dashboards.json`, landing while the app puts the file
/// back (between its look, which found none, and its write).
fn restore_lands(path: &Path) {
    std::fs::rename(path.with_file_name("restore.json"), path).expect("moved in");
}

/// A store file holding one dashboard, `name`, ready to move in as `restore.json`.
fn restore_in(dir: &TempDir, name: &str) -> Vec<u8> {
    let other = TempDir::new("restore-source");
    create(&open(&other), name);
    let bytes = read(&other.file());
    std::fs::write(dir.0.join("restore.json"), &bytes).expect("restore.json");
    bytes
}

#[test]
fn a_file_moved_in_while_the_app_puts_it_back_is_read_never_written_over() {
    // At a look, at the person's change (which then applies to it), and at a first run's open.
    for by in ["look", "change", "open"] {
        let dir = TempDir::new("put-back-race");
        let app = (by != "open").then(|| {
            let app = open(&dir);
            create(&app, "Main");
            std::fs::remove_file(dir.file()).expect("removed");
            app
        });
        let restored = restore_in(&dir, "Restored");
        BEFORE_LINK.set(Some(restore_lands));
        let app = match app {
            Some(app) if by == "look" => {
                assert!(app.sync());
                app
            }
            Some(app) => {
                create(&app, "Ops");
                app
            }
            None => {
                let app = open(&dir);
                assert!(app.sync(), "its first look reads it");
                app
            }
        };
        assert!(BEFORE_LINK.take().is_none(), "{by}: the put-back ran");
        if by == "change" {
            assert_eq!(dashboard_names(&app), ["Restored", "Ops"]);
            assert_eq!(dashboard_names(&open(&dir)), ["Restored", "Ops"]);
        } else {
            assert_eq!(read(&dir.file()), restored, "{by}: never written over");
            assert_eq!(dashboard_names(&app), ["Restored"]);
        }
        assert_eq!(app.view().notice, None, "{by}: rlx didn't put it back");
        assert_eq!(dir.names(), [FILE_NAME], "{by}: no temp file left");
    }
}

#[test]
fn on_a_filesystem_without_hard_links_the_file_is_put_back_by_renaming() {
    fn unsupported(_: &Path, _: &Path) -> std::io::Result<()> {
        Err(std::io::ErrorKind::Unsupported.into())
    }
    fn denied(_: &Path, _: &Path) -> std::io::Result<()> {
        Err(std::io::ErrorKind::PermissionDenied.into())
    }
    // FAT on macOS says it doesn't support them; on Linux, that it isn't allowed.
    for link in [unsupported, denied] {
        let dir = TempDir::new("no-hard-links");
        let app = open(&dir);
        create(&app, "Main");
        std::fs::remove_file(dir.file()).expect("removed");
        LINK.set(Some(link));
        assert!(app.sync());
        LINK.set(None);
        assert_eq!(app.view().notice.as_deref(), Some(PUT_BACK));
        assert_eq!(dashboard_names(&open(&dir)), ["Main"]);
        assert_eq!(dir.names(), [FILE_NAME]);
    }
}

#[cfg(unix)]
#[test]
fn an_app_that_cant_make_its_dir_or_lock_file_again_says_it_couldnt_put_the_file_back() {
    use std::os::unix::fs::PermissionsExt;
    let mode = |path: &Path, mode| {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).expect("chmod")
    };
    // The whole dir went and its parent is read-only; or the file and the lock file went and
    // the dir is read-only. Noticed at a look, or at the person's change.
    for (dir_gone, by_change) in [(true, false), (false, false), (true, true), (false, true)] {
        let parent = TempDir::new("lock-gone");
        let dir = parent.0.join("data");
        let heard = Arc::new(AtomicUsize::new(0));
        let h = heard.clone();
        let app = Dashboards::open(
            dir.clone(),
            Box::new(|| NOW),
            Some(Box::new(move |_view: &View| {
                h.fetch_add(1, Ordering::Relaxed);
            })),
        );
        create(&app, "Main");
        let locked = if dir_gone {
            std::fs::remove_dir_all(&dir).expect("removed");
            parent.0.clone()
        } else {
            std::fs::remove_file(dir.join(FILE_NAME)).expect("removed");
            std::fs::remove_file(dir.join(LOCK_NAME)).expect("removed");
            dir.clone()
        };
        mode(&locked, 0o500);
        let (rev, count) = (app.view().rev, heard.load(Ordering::Relaxed));
        if by_change {
            let error = refused(
                &app,
                json!({ "op": "create_dashboard", "name": "Ops" }),
                &user(),
            );
            assert_eq!(error, VANISHED_CHANGE);
        } else {
            assert!(!app.sync(), "it can't read or write there");
        }
        assert_eq!(app.view().notice.as_deref(), Some(VANISHED));
        assert!(app.view().rev > rev, "a newer view");
        assert_eq!(heard.load(Ordering::Relaxed), count + 1, "announced once");
        assert!(!app.sync());
        assert_eq!(heard.load(Ordering::Relaxed), count + 1, "said once");
        let before = app.view();
        assert_eq!(
            refused(
                &app,
                json!({ "op": "create_dashboard", "name": "Ops" }),
                &user()
            ),
            VANISHED_CHANGE
        );
        assert_eq!(app.view(), before);
        // Once it can, the next look puts it back.
        mode(&locked, 0o755);
        assert!(app.sync());
        assert_eq!(app.view().notice.as_deref(), Some(PUT_BACK));
        let file: StoreFile = serde_json::from_slice(&read(&dir.join(FILE_NAME))).expect("back");
        assert_eq!(file.dashboards[0].name, "Main");
    }
}

#[cfg(unix)]
#[test]
fn a_file_that_comes_back_unreadable_after_rlx_couldnt_put_it_back_says_so() {
    use std::os::unix::fs::PermissionsExt;
    // Noticed at a look, or at the person's next change.
    for by_change in [false, true] {
        let dir = TempDir::new("vanished-then-unreadable");
        let (app, _clock, heard) = open_watched(&dir);
        create(&app, "Main");
        std::fs::remove_file(dir.file()).expect("removed");
        std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o500)).expect("chmod");
        assert!(app.sync());
        std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        assert_eq!(app.view().notice.as_deref(), Some(VANISHED));
        // Another program writes a file this rlx can't read: "will try again" no longer holds.
        std::fs::write(dir.file(), b"{ hand-edited").expect("unreadable");
        let (rev, count) = (app.view().rev, heard.load(Ordering::Relaxed));
        if by_change {
            let error = refused(
                &app,
                json!({ "op": "create_dashboard", "name": "Ops" }),
                &user(),
            );
            assert_eq!(error, CHANGED_UNREADABLE);
        } else {
            assert!(!app.sync());
        }
        assert_eq!(app.view().notice.as_deref(), Some(CHANGED_UNREADABLE));
        assert!(app.view().rev > rev, "a newer view");
        assert_eq!(heard.load(Ordering::Relaxed), count + 1, "announced");
        assert_eq!(dashboard_names(&app), ["Main"]);
        assert_eq!(read(&dir.file()), b"{ hand-edited", "never written over");
    }
}

#[test]
fn after_a_set_aside_the_tool_server_takes_the_fresh_store_never_its_old_copy() {
    let dir = TempDir::new("stale-copy");
    let app = open(&dir);
    create(&app, "Old");
    let tools = Dashboards::open_for_tools(dir.0.clone(), Box::new(|| NOW));
    assert_eq!(tools.view().dashboards.len(), 1);
    drop(app);
    // A newer rlx writes a file this one can't read: the tool server refuses.
    std::fs::write(dir.file(), b"{ a newer rlx's file").expect("unreadable");
    assert_eq!(tools.read_fresh().expect_err("refused"), CHANGED_UNREADABLE);
    // The app opens, sets it aside and starts fresh, and the person makes "New".
    let app = open(&dir);
    assert!(app.view().notice.is_some());
    create(&app, "New");
    // The tool server takes in the fresh store, never its stale copy, and never writes it back.
    assert_eq!(tools.read_fresh(), Ok(true));
    assert_eq!(dashboard_names(&tools), ["New"]);
    apply(
        &tools,
        json!({ "op": "create_dashboard", "name": "Ops" }),
        &agent(),
    )
    .expect("a write");
    assert_eq!(dashboard_names(&open(&dir)), ["New", "Ops"]);

    // The same if the tool server next looks before the person makes anything: the app made a
    // fresh file in the set-aside's place when it opened, so there is no gap with no file.
    let dir = TempDir::new("stale-copy-fresh");
    let app = open(&dir);
    create(&app, "Old");
    let tools = Dashboards::open_for_tools(dir.0.clone(), Box::new(|| NOW));
    std::fs::write(dir.file(), b"{ a newer rlx's file").expect("unreadable");
    assert!(tools.read_fresh().is_err());
    drop(app);
    let app = open(&dir);
    assert!(
        dir.0.join(format!("{FILE_NAME}.bad-{NOW}")).exists(),
        "set aside"
    );
    assert_eq!(tools.read_fresh(), Ok(true));
    assert!(
        dashboard_names(&tools).is_empty(),
        "the fresh store, not 'Old'"
    );
    assert_eq!(tools.view().notice, None);
    apply(
        &tools,
        json!({ "op": "create_dashboard", "name": "Agent made" }),
        &agent(),
    )
    .expect("a write");
    assert!(app.sync());
    assert_eq!(dashboard_names(&app), ["Agent made"], "never 'Old'");
}

#[test]
fn a_file_whose_count_went_back_never_takes_the_view_rev_back() {
    let dir = TempDir::new("rev-floor");
    let store = open(&dir);
    create(&store, "Main");
    create(&store, "Two");
    let rev = store.view().rev;
    // An older rlx (or a hand edit) writes the file without the count.
    let mut file: Value = serde_json::from_slice(&read(&dir.file())).expect("json");
    file.as_object_mut().expect("file").remove("rev");
    file["dashboards"][1]["name"] = json!("Edited");
    std::fs::write(dir.file(), serde_json::to_vec(&file).expect("bytes")).expect("write");
    assert!(store.reload());
    assert!(store.view().rev > rev, "the view's rev still rises");
    assert_eq!(store.view().dashboards[1].name, "Edited");
    let next = ok(&store, json!({ "op": "create_dashboard", "name": "Three" }));
    assert!(next.view.rev > rev + 1);
}

#[test]
fn a_write_waits_for_another_processs_lock_and_says_so_calmly_when_it_is_held_too_long() {
    let dir = TempDir::new("lock");
    let store = open(&dir).with_lock_wait(std::time::Duration::from_millis(200));
    let bytes = read(&dir.file());
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(dir.0.join(LOCK_NAME))
        .expect("the lock file is beside the store");
    lock.lock().expect("held by another process");
    assert_eq!(
        refused(
            &store,
            json!({ "op": "create_dashboard", "name": "Main" }),
            &user()
        ),
        BUSY
    );
    assert_eq!(read(&dir.file()), bytes, "nothing was written");
    lock.unlock().expect("released");
    create(&store, "Main");
}

#[test]
fn opening_never_waits_for_another_processs_lock_and_leaves_what_it_guards_alone() {
    let dir = TempDir::new("open-lock");
    create(&open(&dir), "Main");
    let lock = std::fs::File::options()
        .read(true)
        .write(true)
        .open(dir.0.join(LOCK_NAME))
        .expect("lock file");
    lock.lock().expect("another process is writing");
    let temp = dir.0.join(format!("{FILE_NAME}.tmp-999-0"));
    std::fs::write(&temp, b"{ half").expect("its temp file");
    // The app's window waits on open: it tries the lock once and goes on.
    let started = std::time::Instant::now();
    drop(open(&dir));
    assert!(
        started.elapsed() < std::time::Duration::from_secs(1),
        "open waited {:?}",
        started.elapsed()
    );
    assert!(temp.exists(), "not a crashed write's: left alone");
    // Nor is a file it can't read set aside while another process holds the lock (that could
    // rename a writer's fresh file): it is left, and the app says so; the tool server doesn't.
    let good = read(&dir.file());
    std::fs::write(dir.file(), b"{ mid-edit").expect("unreadable for now");
    let app = open(&dir);
    assert_eq!(read(&dir.file()), b"{ mid-edit", "left for the next open");
    assert_eq!(app.view().notice.as_deref(), Some(CHANGED_UNREADABLE));
    assert!(app.view().dashboards.is_empty());
    let tools = Dashboards::open_for_tools(dir.0.clone(), Box::new(|| NOW));
    assert_eq!(tools.view().notice, None, "the notice is the app's");
    // A later look can't swallow it, once the lock is free too, while the file stays unreadable.
    lock.unlock().expect("done");
    std::fs::write(dir.file(), b"{ mid-edit, still").expect("unreadable still");
    assert!(!app.sync());
    assert!(!app.reload());
    assert_eq!(app.view().notice.as_deref(), Some(CHANGED_UNREADABLE));
    // Once it reads again, the app takes it in and the notice goes.
    std::fs::write(dir.file(), &good).expect("restored");
    assert!(app.sync());
    assert_eq!(app.view().notice, None);
    assert_eq!(app.view().dashboards.len(), 1);
    drop((app, tools));
    drop(open(&dir));
    assert!(!temp.exists(), "now it is, and it goes");
}

#[cfg(unix)]
#[test]
fn a_read_that_cant_take_the_lock_says_read_and_a_write_says_save() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new("read-only-dir");
    create(&open(&dir), "Main");
    let tools = Dashboards::open_for_tools(dir.0.clone(), Box::new(|| NOW));
    // The lock file can't be opened for writing: a read and a write are both refused.
    let lock = dir.0.join(LOCK_NAME);
    std::fs::set_permissions(&lock, std::fs::Permissions::from_mode(0o444)).expect("chmod");
    let read = tools.read_fresh().expect_err("a read");
    assert!(
        read.starts_with("rlx couldn't read your dashboards:"),
        "{read}"
    );
    let write = apply(
        &tools,
        json!({ "op": "create_dashboard", "name": "Ops" }),
        &agent(),
    )
    .expect_err("a write");
    assert!(
        write.starts_with("rlx couldn't save your dashboards:"),
        "{write}"
    );
    std::fs::set_permissions(&lock, std::fs::Permissions::from_mode(0o644)).expect("chmod");
}

/// Another process holding the store's lock, until the file is dropped.
fn hold_lock(dir: &TempDir) -> std::fs::File {
    let lock = std::fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.0.join(LOCK_NAME))
        .expect("the lock file");
    lock.lock().expect("held by another process");
    lock
}

fn dashboard_names(store: &Dashboards) -> Vec<String> {
    store
        .view()
        .dashboards
        .iter()
        .map(|d| d.name.clone())
        .collect()
}

#[test]
fn the_notice_that_the_file_cant_be_read_goes_when_the_file_does() {
    let dir = TempDir::new("notice-gone");
    std::fs::write(dir.file(), b"{ mid-edit").expect("unreadable");
    let lock = hold_lock(&dir);
    let app = open(&dir);
    assert_eq!(app.view().notice.as_deref(), Some(CHANGED_UNREADABLE));
    drop(lock);
    // The person moves the bad file away: there's nothing left to set aside, so the notice goes,
    // in a view with a higher rev (the page takes only a newer one).
    let rev = app.view().rev;
    std::fs::rename(dir.file(), dir.0.join("moved.json")).expect("moved away");
    assert!(app.sync(), "the view changed");
    assert_eq!(app.view().notice, None);
    assert!(app.view().rev > rev, "a newer view");
    assert!(app.view().dashboards.is_empty());
    // It stays gone through a change, and the moved file is left as it was.
    create(&app, "Main");
    assert_eq!(app.view().notice, None);
    assert_eq!(dashboard_names(&open(&dir)), ["Main"]);
    assert_eq!(read(&dir.0.join("moved.json")), b"{ mid-edit");
}

#[test]
fn in_the_app_a_file_that_turned_unreadable_then_vanished_is_put_back() {
    let dir = TempDir::new("app-unreadable-gone");
    // This launch's open set a file aside (it's beside the store), the person OK'd that, and
    // made "Mine".
    std::fs::write(dir.file(), b"{ a newer rlx's file").expect("unreadable");
    let app = open(&dir);
    assert!(
        dir.0.join(format!("{FILE_NAME}.bad-{NOW}")).exists(),
        "set aside"
    );
    ok(&app, json!({ "op": "ack_notice" }));
    create(&app, "Mine");
    // Another program writes a file this rlx can't read: the app still shows what it had.
    std::fs::write(dir.file(), b"{ hand-edited").expect("unreadable");
    assert!(!app.sync());
    assert_eq!(dashboard_names(&app), ["Mine"]);
    // Then it removes it: the app puts back what it had at once and says so (a newer view).
    let rev = app.view().rev;
    std::fs::remove_file(dir.file()).expect("removed");
    assert!(app.sync());
    assert_eq!(dashboard_names(&app), ["Mine"]);
    assert_eq!(app.view().notice.as_deref(), Some(PUT_BACK));
    assert!(app.view().rev > rev, "a newer view");
    assert_eq!(
        dashboard_names(&open(&dir)),
        ["Mine"],
        "the file is back now"
    );
    create(&app, "Ops");
    assert_eq!(dashboard_names(&open(&dir)), ["Mine", "Ops"]);
}

#[test]
fn a_tool_server_that_missed_the_persons_change_never_writes_without_it() {
    let dir = TempDir::new("tools-missed-change");
    create(&open(&dir), "Old");
    let tools = Dashboards::open_for_tools(dir.0.clone(), Box::new(|| NOW));
    // A newer rlx writes a file this one can't read: the tool server refuses.
    std::fs::write(dir.file(), b"{ a newer rlx's file").expect("unreadable");
    assert_eq!(tools.read_fresh().expect_err("refused"), CHANGED_UNREADABLE);
    // The app restarts, sets it aside (`.bad-<ms>`) and starts fresh; the person makes "New",
    // and the tool server doesn't look.
    let app = open(&dir);
    assert!(
        dir.0.join(format!("{FILE_NAME}.bad-{NOW}")).exists(),
        "set aside"
    );
    create(&app, "New");
    // The file is removed outside rlx. The agent's write is refused, and nothing is written:
    // the tool server never makes a store of its own (it would hold only the agent's change).
    std::fs::remove_file(dir.file()).expect("removed");
    let names = dir.names();
    assert_eq!(
        apply(
            &tools,
            json!({ "op": "create_dashboard", "name": "Agent made" }),
            &agent(),
        )
        .expect_err("refused"),
        NOT_THERE
    );
    assert_eq!(dir.names(), names, "nothing written");
    // The app's next look puts "New" back; the agent's retry keeps it.
    assert!(app.sync());
    apply(
        &tools,
        json!({ "op": "create_dashboard", "name": "Agent made" }),
        &agent(),
    )
    .expect("the retry");
    assert_eq!(dashboard_names(&open(&dir)), ["New", "Agent made"]);
    assert!(app.sync());
    assert_eq!(dashboard_names(&app), ["New", "Agent made"]);
}

#[test]
fn a_file_removed_outside_rlx_loses_nothing_to_an_agents_write() {
    let dir = TempDir::new("tools-removed");
    let app = open(&dir);
    create(&app, "Main");
    create(&app, "Mine");
    // A tool server that read the file, and one started after it went (it never saw it).
    let before = Dashboards::open_for_tools(dir.0.clone(), Box::new(|| NOW));
    assert_eq!(dashboard_names(&before), ["Main", "Mine"]);
    // An unreadable spell first, then the file is removed while the app runs.
    std::fs::write(dir.file(), b"{ hand-edited").expect("unreadable");
    assert_eq!(
        before.read_fresh().expect_err("refused"),
        CHANGED_UNREADABLE
    );
    std::fs::remove_file(dir.file()).expect("removed");
    let after = Dashboards::open_for_tools(dir.0.clone(), Box::new(|| NOW));
    // Neither writes, and neither makes a file.
    for tools in [&before, &after] {
        assert_eq!(
            apply(
                tools,
                json!({ "op": "create_dashboard", "name": "Agent made" }),
                &agent()
            )
            .expect_err("refused"),
            NOT_THERE
        );
    }
    assert!(!dir.file().exists());
    // The app's next look puts what it had back, and the agent's retry adds to it.
    assert!(app.sync());
    assert_eq!(app.view().notice.as_deref(), Some(PUT_BACK));
    apply(
        &after,
        json!({ "op": "create_dashboard", "name": "Agent made" }),
        &agent(),
    )
    .expect("the retry");
    assert_eq!(dashboard_names(&open(&dir)), ["Main", "Mine", "Agent made"]);
    assert!(app.sync());
    assert_eq!(dashboard_names(&app), ["Main", "Mine", "Agent made"]);
    before.read_fresh().expect("it reads");
    assert_eq!(dashboard_names(&before), ["Main", "Mine", "Agent made"]);
}

#[test]
fn a_write_that_lands_while_an_open_without_the_lock_reads_is_seen_at_the_next_sync() {
    let dir = TempDir::new("open-race");
    create(&open(&dir), "Old");
    // Another process's newer file, renamed over the old one as every write is.
    let mut newer: Value = serde_json::from_slice(&read(&dir.file())).expect("json");
    newer["dashboards"][0]["name"] = json!("Newer one");
    newer["rev"] = json!(2);
    std::fs::write(
        dir.0.join("newer.json"),
        serde_json::to_vec_pretty(&newer).expect("bytes"),
    )
    .expect("staged");
    fn land(path: &Path) {
        std::fs::rename(path.with_file_name("newer.json"), path).expect("renamed over");
    }
    let lock = hold_lock(&dir);
    // It lands just after open reads the file.
    AFTER_OPEN_READ.set(Some(land));
    let app = open(&dir);
    assert_eq!(dashboard_names(&app), ["Old"], "read before the write");
    drop(lock);
    assert!(app.sync(), "the write is a change");
    assert_eq!(dashboard_names(&app), ["Newer one"]);
}

// ---- the app's watcher -----------------------------------------------------------------------

#[test]
fn the_watcher_looks_only_while_shown_and_an_agents_write_reaches_the_app_within_a_look() {
    let every = std::time::Duration::from_millis(100);
    let dir = TempDir::new("watch");
    let heard = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let h = heard.clone();
    let app = Arc::new(Dashboards::open(
        dir.0.clone(),
        Box::new(|| NOW),
        Some(Box::new(move |view: &View| {
            let names = view.dashboards.iter().map(|d| d.name.clone()).collect();
            *h.lock().expect("heard") = names;
        })),
    ));
    let watched = app.clone();
    let watcher = super::Watcher::start(every, move || {
        watched.sync();
    });
    let tools = other(&dir);
    let write = |name: &str| {
        apply(
            &tools,
            json!({ "op": "create_dashboard", "name": name }),
            &agent(),
        )
        .expect("the agent's write")
    };

    // Hidden: no look at all, however long.
    write("While hidden");
    std::thread::sleep(every * 4);
    assert_eq!(watcher.looks(), 0, "nothing is read while hidden");
    assert!(heard.lock().expect("heard").is_empty());

    // Shown: the write already there, and a new one, arrive within a look.
    watcher.set_shown(true);
    let start = std::time::Instant::now();
    while heard.lock().expect("heard").is_empty() {
        assert!(start.elapsed() < every * 10, "too slow");
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    write("While shown");
    let start = std::time::Instant::now();
    while heard.lock().expect("heard").len() < 2 {
        assert!(
            start.elapsed() < every * 3,
            "arrives within the look's interval"
        );
        std::thread::sleep(std::time::Duration::from_millis(5));
    }

    // Hidden again: the looks stop.
    watcher.set_shown(false);
    std::thread::sleep(every * 2);
    let looks = watcher.looks();
    std::thread::sleep(every * 4);
    assert_eq!(watcher.looks(), looks, "no look after hiding");
    assert!(looks >= 2, "it did look while shown ({looks})");
}

// ---- the store's dir -------------------------------------------------------------------------

// Not on Windows: see Cargo.toml's dev-dependencies (a mock app can't start in a Windows test
// binary). The rule there is the same `dirs::data_dir()` joined with the identifier.
#[cfg(not(windows))]
#[test]
fn the_tool_server_resolves_the_app_data_dir_exactly_as_tauri_does_for_the_app() {
    use tauri::Manager;
    // The app's own compiled context (its identifier as this build has it, whatever config made
    // it), on Tauri's mock runtime.
    let app = tauri::test::mock_builder()
        .build(crate::context())
        .expect("a mock app");
    assert_eq!(super::identifier(), app.config().identifier);
    let tauris = app.path().app_data_dir().expect("tauri's");
    assert_eq!(tauris, super::data_dir().expect("the server's"));
    assert!(tauris.ends_with(super::identifier()));
    // Shown with --nocapture: a build with another config (`tauri build --config`, which passes
    // TAURI_CONFIG) names its own dir here.
    println!("the app's data dir: {}", tauris.display());
    // The app's config overrides no app dir (Tauri would then go elsewhere).
    let config: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).expect("json");
    assert!(config["app"].get("appDirectoriesOverride").is_none());
}

#[test]
fn a_test_build_takes_the_store_dir_the_variable_names_and_nothing_else() {
    // The rule both the app and the tool server read (dir_override): this is a test build.
    assert_eq!(
        super::dir_named(Some("/tmp/rlxapp-check/store".into())),
        Some(PathBuf::from("/tmp/rlxapp-check/store"))
    );
    assert_eq!(
        super::dir_named(Some("".into())),
        None,
        "empty names nothing"
    );
    assert_eq!(super::dir_named(None), None);
    assert_eq!(super::DIR_VAR, "RLXAPP_DASHBOARDS_DIR");
}

#[test]
fn sandboxed_says_what_the_macos_bundle_config_says() {
    let mac: Value =
        serde_json::from_str(include_str!("../../tauri.macos.conf.json")).expect("json");
    let entitled = mac["bundle"]["macOS"].get("entitlements").is_some();
    assert_eq!(
        super::SANDBOXED,
        entitled,
        "an entitlements file (the App Sandbox) moves the app's data into its container: set SANDBOXED"
    );
}
