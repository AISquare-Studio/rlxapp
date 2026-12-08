//! An rlxd screen (`pty.screen`'s reply, a `pty.snapshot`'s data) as what a fresh terminal
//! must be written to show it, the way [`crate::terminal::tmux::screen::seed`] does for tmux.
//!
//! rlxd's `text` is byte for byte what `tmux capture-pane -e -p` prints for the same screen:
//! SGR in tmux's forms and order, trailing spaces dropped, a newline after every row, history
//! first when asked for. So the rows go out as tmux's seed writes them, each after an SGR
//! reset, and a view shows an rlxd agent as it shows a tmux one.
//!
//! A screen carries no terminal modes yet, and no main screen under an alternate one ([`seed`]
//! says what a follow-up does with rlx 0.11.0 #95's). Until then a view opened (or redrawn)
//! after its program set them is a fresh terminal's: rlxd still encodes `keys` as the
//! program's modes need, but the view doesn't send mouse events while a program tracks the
//! mouse, output inside a scroll region draws wrong, and the main screen isn't restored when
//! the program leaves the alternate one, each until the program sets or redraws it again.

use crate::terminal::tmux;
use crate::terminal::tmux::screen::Facts;
use rlxd_client::proto::PtyScreen;

/// History lines a view is given when it opens, as tmux's ([`super::super::tmux::screen::SEED_HISTORY`]).
pub use crate::terminal::tmux::screen::SEED_HISTORY;

/// The rows `screen.text` holds: its history (when asked for), then the screen's rows.
pub fn rows(screen: &PtyScreen) -> Vec<&str> {
    let text = screen.text.strip_suffix('\n').unwrap_or(&screen.text);
    text.split('\n').collect()
}

/// What a fresh terminal of `screen.cols` x `screen.rows` must be written to show it, written
/// by tmux's seed ([`tmux::screen::seed`]) as it writes a pane: its history, its screen (on
/// the alternate screen when the program is), the modes, then the cursor.
///
/// rlxd at the 9a98bf14 pin sends no modes and no main screen under an alternate one, so
/// [`facts`] gives a fresh terminal's modes and nothing goes under the alternate screen. rlx
/// 0.11.0 #95 adds them (opt-in `include_modes`): a follow-up fills [`facts`]' mode fields
/// from the reply's `modes` and passes its `main_screen` as tmux's seed is given
/// `capture-pane -a`, here and nowhere else.
pub fn seed(screen: &PtyScreen) -> String {
    let none: [&str; 0] = [];
    tmux::screen::seed(&facts(screen), &rows(screen), &none)
}

/// `screen` as the facts tmux's seed reads: its size, its cursor and the screen in use, and
/// every mode as a fresh terminal has it (rlxd sends none yet: [`seed`]).
fn facts(screen: &PtyScreen) -> Facts {
    Facts {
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
        ..Facts::default()
    }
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
