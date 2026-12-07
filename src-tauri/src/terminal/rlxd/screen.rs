//! An rlxd screen (`pty.screen`'s reply, a `pty.snapshot`'s data) as what a fresh terminal
//! must be written to show it, the way [`crate::terminal::tmux::screen::seed`] does for tmux.
//!
//! rlxd's `text` is byte for byte what `tmux capture-pane -e -p` prints for the same screen:
//! SGR in tmux's forms and order, trailing spaces dropped, a newline after every row, history
//! first when asked for. So the rows go out as tmux's seed writes them, each after an SGR
//! reset, and a view shows an rlxd agent as it shows a tmux one.
//!
//! A screen carries no modes (mouse reporting, keypad, scroll region): rlxd honours them for
//! input itself (`keys` are encoded as the program's modes need), and a program that sets them
//! again is followed as it does.

use rlxd_client::proto::PtyScreen;

/// History lines a view is given when it opens, as tmux's ([`super::super::tmux::screen::SEED_HISTORY`]).
pub use crate::terminal::tmux::screen::SEED_HISTORY;

/// The rows `screen.text` holds: its history (when asked for), then the screen's rows.
pub fn rows(screen: &PtyScreen) -> Vec<&str> {
    let text = screen.text.strip_suffix('\n').unwrap_or(&screen.text);
    text.split('\n').collect()
}

/// What a fresh terminal of `screen.cols` x `screen.rows` must be written to show it: its
/// history, its screen (on the alternate screen when the program is), then the cursor.
pub fn seed(screen: &PtyScreen) -> String {
    let lines = rows(screen);
    let split = lines.len().saturating_sub(usize::from(screen.rows));
    let (history, visible) = lines.split_at(split);
    let mut out = String::with_capacity(screen.text.len() + 64);
    let mut first = true;
    let mut put = |out: &mut String, line: &str| {
        if !first {
            out.push_str("\x1b[0m\r\n");
        }
        first = false;
        out.push_str(line);
    };
    for line in history {
        put(&mut out, line);
    }
    if screen.alternate {
        // The main screen under it is not in a screen: the alternate one goes over the history.
        out.push_str("\x1b[0m\x1b[?1049h\x1b[H\x1b[2J");
        for (i, line) in visible.iter().enumerate() {
            if i > 0 {
                out.push_str("\x1b[0m\r\n");
            }
            out.push_str(line);
        }
    } else {
        for line in visible {
            put(&mut out, line);
        }
    }
    out.push_str("\x1b[0m");
    if !screen.cursor.visible {
        out.push_str("\x1b[?25l");
    }
    out.push_str(&format!(
        "\x1b[{};{}H",
        screen.cursor.y + 1,
        screen.cursor.x + 1
    ));
    out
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
