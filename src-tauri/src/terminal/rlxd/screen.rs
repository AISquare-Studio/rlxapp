//! An rlxd screen (`pty.screen`'s reply, a `pty.snapshot`'s data) as what a fresh terminal
//! must be written to show it, the way [`crate::terminal::tmux::screen::seed`] does for tmux.
//!
//! The app asks for every screen with `keep_trailing_spaces` and `include_modes` (rlx 0.11.0
//! #92 and #95; [`super::screen_params`] and [`super::subscribe_params`]). Then rlxd's `text`
//! is byte for byte what `tmux capture-pane -e -p -N` prints for the same screen: SGR in
//! tmux's forms and order, each row's trailing spaces kept (so a cell an SGR coloured at a
//! row's end is kept), a newline after every row, history first when asked for. Its `modes`
//! are what tmux's formats say of a pane, and its `main_screen` what `capture-pane -a`
//! prints. So the screen goes out through tmux's seed, as a pane's does, and a view shows an
//! rlxd agent as it shows a tmux one.
//!
//! An rlxd from before #92 and #95 ignores both params: its text drops trailing spaces, and
//! with no `modes` the view starts with a fresh terminal's ([`facts`]).

use crate::terminal::tmux;
use crate::terminal::tmux::screen::Facts;
use rlxd_client::proto::{PtyMainScreen, PtyScreen};

/// History lines a view is given when it opens, as tmux's ([`super::super::tmux::screen::SEED_HISTORY`]).
pub use crate::terminal::tmux::screen::SEED_HISTORY;

/// The rows `text` holds (a screen's `text`, or its main screen's): its history (when asked
/// for), then the screen's rows.
fn lines(text: &str) -> Vec<&str> {
    let text = text.strip_suffix('\n').unwrap_or(text);
    text.split('\n').collect()
}

/// The rows `screen.text` holds: its history (when asked for), then the screen's rows.
pub fn rows(screen: &PtyScreen) -> Vec<&str> {
    lines(&screen.text)
}

/// The main screen under the alternate one, when the program is on that and rlxd said it.
fn main_screen(screen: &PtyScreen) -> Option<&PtyMainScreen> {
    match &screen.main_screen {
        Some(Some(main)) if screen.alternate => Some(main),
        _ => None,
    }
}

/// What a fresh terminal of `screen.cols` x `screen.rows` must be written to show it, written
/// by tmux's seed ([`tmux::screen::seed`]) as it writes a pane: its history, its screen (on
/// the alternate screen when the program is, over the main screen rlxd gave, as tmux's seed
/// is given `capture-pane -a`), the modes, then the cursor.
pub fn seed(screen: &PtyScreen) -> String {
    let main = main_screen(screen).map_or_else(Vec::new, |main| lines(&main.text));
    tmux::screen::seed(&facts(screen), &rows(screen), &main)
}

/// `screen` as the facts tmux's seed reads: its size, its cursor and the screen in use, and
/// the modes rlxd said the program set, each into the fact of the tmux format rlxd-proto
/// names for it (`mouse.any` is 1003, `#{mouse_all_flag}`). With no `modes` (an rlxd from
/// before #95), every mode is a fresh terminal's.
///
/// Three of rlxd's modes have no fact, as tmux's seed reads no format for them:
/// `bracketed_paste` (`#{bracket_paste_flag}`), `focus_events` (1004 in
/// `#{pane_private_modes}`) and `extended_keys` (`#{pane_key_mode}`). None changes what the
/// view does: a paste goes to rlxd as a paste, and rlxd brackets it for a program that asked;
/// named keys go by tmux's names, and rlxd encodes them for the program's keys mode; and the
/// view drops the focus reports xterm.js would send (src/terminal/keys.ts `dataInput`).
fn facts(screen: &PtyScreen) -> Facts {
    let mut facts = Facts {
        cols: screen.cols,
        rows: screen.rows,
        cursor_x: screen.cursor.x,
        cursor_y: screen.cursor.y,
        cursor_visible: screen.cursor.visible,
        alternate: screen.alternate,
        history: screen.history,
        wrap: true,
        region_top: 0,
        region_bottom: screen.rows.saturating_sub(1),
        saved_cursor: main_screen(screen)
            .and_then(|main| main.cursor)
            .map(|at| (at.x, at.y)),
        ..Facts::default()
    };
    if let Some(modes) = &screen.modes {
        let [top, bottom] = modes.scroll_region;
        facts.region_top = top;
        facts.region_bottom = bottom;
        facts.wrap = modes.wrap;
        facts.insert = modes.insert;
        facts.origin = modes.origin;
        facts.keypad_cursor = modes.cursor_keys_app;
        facts.keypad = modes.keypad_app;
        facts.mouse_standard = modes.mouse.standard;
        facts.mouse_button = modes.mouse.button;
        facts.mouse_all = modes.mouse.any;
        facts.mouse_sgr = modes.mouse.sgr;
        facts.mouse_utf8 = modes.mouse.utf8;
    }
    facts
}

/// Why a PTY's program ended, for the view: its exit status, the signal that ended it, or
/// rlxd's own reason (`screen_failed`, or one this app doesn't know).
pub fn ended(status: Option<u32>, signal: Option<u32>, error: Option<&str>) -> String {
    match (error, signal, status) {
        (Some(error), _, _) => format!("rlxd ended the agent's program ({error})."),
        (None, Some(signal), _) => format!("The agent's program ended (signal {signal})."),
        (None, None, Some(status)) => format!("The agent's program ended (exit status {status})."),
        (None, None, None) => "The agent's program ended.".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(text: &str, rows: u16, alternate: bool, visible: bool) -> PtyScreen {
        serde_json::from_value(serde_json::json!({
            "pty_id": "0123456789abcdef0123456789abcdef",
            "text": text, "cursor": {"x": 4, "y": 1, "visible": visible},
            "cols": 10, "rows": rows, "alternate": alternate, "history": 2,
            "exited": false, "seq": 9
        }))
        .unwrap()
    }

    #[test]
    fn a_seed_writes_history_then_screen_then_the_cursor_as_tmux_s_does() {
        // Two history lines and a three-row screen, as pty.screen {scrollback} gives them.
        let s = screen("h1\nh2\n\u{1b}[31mred\ntwo\nthree\n", 3, false, true);
        assert_eq!(rows(&s), ["h1", "h2", "\x1b[31mred", "two", "three"]);
        assert_eq!(
            seed(&s),
            "h1\x1b[0m\r\nh2\x1b[0m\r\n\x1b[31mred\x1b[0m\r\ntwo\x1b[0m\r\nthree\x1b[0m\x1b[2;5H"
        );
    }

    #[test]
    fn a_seed_puts_the_alternate_screen_over_the_history_and_hides_the_cursor() {
        let s = screen("h1\na1\na2\na3\n", 3, true, false);
        assert_eq!(
            seed(&s),
            "h1\x1b[0m\x1b[?1049h\x1b[H\x1b[2Ja1\x1b[0m\r\na2\x1b[0m\r\na3\x1b[0m\x1b[?25l\x1b[2;5H"
        );
    }

    /// `screen` with `extra`'s keys too: `modes` and `main_screen`, as `include_modes` adds.
    fn with(screen: &PtyScreen, extra: serde_json::Value) -> PtyScreen {
        let mut value = serde_json::to_value(screen).unwrap();
        for (key, v) in extra.as_object().unwrap() {
            value[key] = v.clone();
        }
        serde_json::from_value(value).unwrap()
    }

    fn modes(region: [u16; 2], flags: bool, any: bool) -> serde_json::Value {
        serde_json::json!({
            "scroll_region": region, "wrap": !flags, "insert": flags, "origin": flags,
            "cursor_keys_app": flags, "keypad_app": flags,
            "mouse": {"standard": flags, "button": flags, "any": any, "sgr": flags, "utf8": flags},
            "bracketed_paste": flags, "focus_events": flags, "extended_keys": u8::from(flags) * 2
        })
    }

    #[test]
    fn rlxd_s_modes_are_the_facts_tmux_s_formats_give() {
        let s = screen("a\nb\nc\nd\n", 4, false, true);
        // Every mode on, the region rows 1 to 2: as list-panes says it of a pane in the same
        // state (FACTS_FORMAT's order, mouse_all_flag for rlxd's mouse.any).
        let on = with(
            &s,
            serde_json::json!({"modes": modes([1, 2], true, true), "main_screen": null}),
        );
        let pane = Facts::parse("%3 @2 10 4 4 1 1 0 2 1 1 1 0 1 1 2 1 1 1 1 1").unwrap();
        let (mut got, mut want) = (facts(&on), pane.clone());
        (got.pane_id, got.window_id, want.pane_id, want.window_id) = Default::default();
        assert_eq!(got, want);
        assert_eq!(seed(&on), tmux::screen::seed(&pane, &rows(&on), &[]));
        assert!(seed(&on).contains("\x1b[2;3r\x1b[?7l\x1b[4h\x1b[?1h\x1b=\x1b[?1000h"));
        // Every mode off, the region the whole screen: nothing to set, as a fresh terminal.
        let off = with(
            &s,
            serde_json::json!({"modes": modes([0, 3], false, false), "main_screen": null}),
        );
        assert_eq!(facts(&off), facts(&s));
        assert_eq!(
            seed(&off),
            "a\x1b[0m\r\nb\x1b[0m\r\nc\x1b[0m\r\nd\x1b[0m\x1b[2;5H"
        );
    }

    /// A fresh terminal's modes for `rows` rows, but for `key` (dotted, as `mouse.sgr`), which
    /// has its other value: every bool rlxd says, one at a time.
    fn one_hot(rows: u16, key: &str) -> serde_json::Value {
        let mut fresh = modes([0, rows - 1], false, false);
        let value = fresh
            .pointer_mut(&format!("/{}", key.replace('.', "/")))
            .unwrap_or_else(|| panic!("no {key} in rlxd's modes"));
        *value = serde_json::Value::Bool(!value.as_bool().unwrap());
        fresh
    }

    #[test]
    fn each_of_rlxd_s_modes_alone_is_its_own_fact_and_sets_only_its_own_mode() {
        // Each bool rlxd says, set alone (wrap is on in a fresh terminal: alone, it is off): its
        // facts are what list-panes says of a pane with only that format's flag flipped, and
        // the seed sets that mode and no other. The modes with no format set nothing.
        let cases = [
            ("wrap", Some(("#{wrap_flag}", "\x1b[?7l"))),
            ("insert", Some(("#{insert_flag}", "\x1b[4h"))),
            ("origin", Some(("#{origin_flag}", "\x1b[?6h"))),
            (
                "cursor_keys_app",
                Some(("#{keypad_cursor_flag}", "\x1b[?1h")),
            ),
            ("keypad_app", Some(("#{keypad_flag}", "\x1b="))),
            (
                "mouse.standard",
                Some(("#{mouse_standard_flag}", "\x1b[?1000h")),
            ),
            (
                "mouse.button",
                Some(("#{mouse_button_flag}", "\x1b[?1002h")),
            ),
            ("mouse.any", Some(("#{mouse_all_flag}", "\x1b[?1003h"))),
            ("mouse.sgr", Some(("#{mouse_sgr_flag}", "\x1b[?1006h"))),
            ("mouse.utf8", Some(("#{mouse_utf8_flag}", "\x1b[?1005h"))),
            ("bracketed_paste", None),
            ("focus_events", None),
        ];
        let codes: Vec<&str> = cases.iter().filter_map(|c| c.1.map(|f| f.1)).collect();
        let s = screen("a\nb\nc\nd\n", 4, false, true);
        // A pane in a fresh terminal's state, as list-panes gives it (FACTS_FORMAT's order).
        let fresh: Vec<&str> = "%3 @2 10 4 4 1 1 0 2 0 0 0 1 0 0 3 0 0 0 0 0"
            .split(' ')
            .collect();
        let format: Vec<&str> = tmux::screen::FACTS_FORMAT.split(' ').collect();
        for (key, fact) in cases {
            let alone = with(
                &s,
                serde_json::json!({"modes": one_hot(4, key), "main_screen": null}),
            );
            let mut row = fresh.clone();
            if let Some((flag, _)) = fact {
                let at = format.iter().position(|f| *f == flag).unwrap();
                row[at] = if row[at] == "1" { "0" } else { "1" };
            }
            let mut want = Facts::parse(&row.join(" ")).unwrap();
            (want.pane_id, want.window_id) = Default::default();
            assert_eq!(facts(&alone), want, "{key} alone");
            let out = seed(&alone);
            for code in &codes {
                let own = fact.is_some_and(|f| f.1 == *code);
                assert_eq!(out.contains(code), own, "{key} alone, {code:?}: {out:?}");
            }
        }
    }

    #[test]
    fn mouse_any_is_1003_alone() {
        // rlxd's mouse.any is 1003 (every move), tmux's #{mouse_all_flag}: clicks (1000) and
        // drags (1002) stay off unless the program set them too.
        let s = screen("a\n", 1, false, true);
        let moves = with(
            &s,
            serde_json::json!({"modes": modes([0, 0], false, true), "main_screen": null}),
        );
        let out = seed(&moves);
        assert!(out.contains("\x1b[?1003h"), "{out:?}");
        assert!(
            !out.contains("\x1b[?1000h") && !out.contains("\x1b[?1002h"),
            "{out:?}"
        );
    }

    #[test]
    fn the_main_screen_goes_under_the_alternate_one_with_the_cursor_it_saved() {
        let s = screen("h1\na1\na2\na3\n", 3, true, true);
        let fresh = modes([0, 2], false, false);
        let saved = with(
            &s,
            serde_json::json!({"modes": fresh, "main_screen": {"text": "$ vim  \n\n\n", "cursor": {"x": 6, "y": 0}}}),
        );
        assert_eq!(
            seed(&saved),
            "h1\x1b[0m\r\n$ vim  \x1b[0m\r\n\x1b[0m\r\n\x1b[0m\x1b[1;7H\x1b[?1049h\x1b[H\x1b[2J\
             a1\x1b[0m\r\na2\x1b[0m\r\na3\x1b[0m\x1b[2;5H"
        );
        // `?47h` and `?1047h` save no cursor: the main screen goes under, the cursor as it is.
        let unsaved = with(
            &s,
            serde_json::json!({"modes": fresh, "main_screen": {"text": "m1\nm2\nm3\n", "cursor": null}}),
        );
        assert!(
            seed(&unsaved)
                .starts_with("h1\x1b[0m\r\nm1\x1b[0m\r\nm2\x1b[0m\r\nm3\x1b[0m\x1b[?1049h")
        );
        // Not on the alternate screen, there is none (rlxd says null), and nothing goes under.
        let main = screen("h1\na1\na2\na3\n", 3, false, true);
        let none = with(
            &main,
            serde_json::json!({"modes": fresh, "main_screen": null}),
        );
        assert_eq!(seed(&none), seed(&main));
    }

    #[test]
    fn the_end_says_why() {
        assert_eq!(
            ended(Some(3), None, None),
            "The agent's program ended (exit status 3)."
        );
        assert_eq!(
            ended(Some(143), Some(15), None),
            "The agent's program ended (signal 15)."
        );
        assert_eq!(
            ended(Some(1), None, Some("screen_failed")),
            "rlxd ended the agent's program (screen_failed)."
        );
    }
}
