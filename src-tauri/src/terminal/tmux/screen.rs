//! The bytes between tmux and a view: `%output` decoded, UTF-8 kept whole across lines, and
//! a pane's current screen turned into what a fresh terminal must be written to show it.

/// `%output`'s value as bytes: tmux writes a byte below a space, and `\`, as `\ooo`.
pub fn unescape_output(value: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(value.len());
    let mut i = 0;
    while i < value.len() {
        let b = value[i];
        if b == b'\\' && i + 3 < value.len() + 1 && i + 3 <= value.len() {
            let digits = &value[i + 1..i + 4];
            if digits.iter().all(|d| (b'0'..=b'7').contains(d)) {
                let n = digits
                    .iter()
                    .fold(0u32, |acc, d| acc * 8 + u32::from(d - b'0'));
                out.push((n & 0xff) as u8);
                i += 4;
                continue;
            }
        }
        out.push(b);
        i += 1;
    }
    out
}

/// Text from a byte stream whose UTF-8 sequences may be split between chunks: what is
/// complete becomes text (invalid bytes as U+FFFD), an unfinished sequence waits.
#[derive(Debug, Default)]
pub struct Utf8Carry {
    pending: Vec<u8>,
}

impl Utf8Carry {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let cut = complete_prefix(&self.pending);
        let text = String::from_utf8_lossy(&self.pending[..cut]).into_owned();
        self.pending.drain(..cut);
        text
    }

    pub fn clear(&mut self) {
        self.pending.clear();
    }
}

/// How much of `bytes` ends on a whole character: all of it, unless it ends inside a
/// sequence that could still be completed.
fn complete_prefix(bytes: &[u8]) -> usize {
    let len = bytes.len();
    for back in 1..=3.min(len) {
        let b = bytes[len - back];
        if b & 0xC0 == 0x80 {
            continue; // a continuation byte: look further back for its lead
        }
        let need = match b {
            0xC2..=0xDF => 2,
            0xE0..=0xEF => 3,
            0xF0..=0xF4 => 4,
            _ => return len, // ASCII or not a lead: nothing waits
        };
        return if back < need { len - back } else { len };
    }
    len
}

/// What `list-panes -F` says of a pane, enough to show its screen as tmux has it.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Facts {
    pub pane_id: String,
    pub window_id: String,
    pub cols: u16,
    pub rows: u16,
    pub cursor_x: u16,
    pub cursor_y: u16,
    pub cursor_visible: bool,
    pub alternate: bool,
    pub history: u32,
    pub insert: bool,
    pub keypad_cursor: bool,
    pub keypad: bool,
    pub wrap: bool,
    pub origin: bool,
    pub region_top: u16,
    pub region_bottom: u16,
    /// 1000: clicks (`#{mouse_standard_flag}`).
    pub mouse_standard: bool,
    /// 1002: clicks and drags (`#{mouse_button_flag}`).
    pub mouse_button: bool,
    /// 1003: every move too (`#{mouse_all_flag}`). Not `#{mouse_any_flag}`: that one is on
    /// when ANY of 1000, 1002 or 1003 is, so it would turn on move reports for a pane that
    /// asked for clicks only. rlxd's snapshot calls this mode `mouse.any`.
    pub mouse_all: bool,
    pub mouse_sgr: bool,
    pub mouse_utf8: bool,
    /// While the alternate screen is on: where the cursor goes back to on the main screen
    /// when the program leaves it (DECSC's, saved by `?1049h`), from the screen's top left.
    /// rlxd's screens say it (`main_screen.cursor`); [`FACTS_FORMAT`] doesn't read tmux's
    /// `#{alternate_saved_x}` and `#{alternate_saved_y}`, so a tmux pane's is `None`, and
    /// the cursor goes back to the end of the main screen's last row.
    pub saved_cursor: Option<(u16, u16)>,
}

/// The `-F` format whose rows [`Facts::parse`] reads, space-separated (every field is an id,
/// a number or a flag).
pub const FACTS_FORMAT: &str = "#{pane_id} #{window_id} #{pane_width} #{pane_height} \
#{cursor_x} #{cursor_y} #{cursor_flag} #{alternate_on} #{history_size} #{insert_flag} \
#{keypad_cursor_flag} #{keypad_flag} #{wrap_flag} #{origin_flag} #{scroll_region_upper} \
#{scroll_region_lower} #{mouse_standard_flag} #{mouse_button_flag} #{mouse_all_flag} \
#{mouse_sgr_flag} #{mouse_utf8_flag}";

impl Facts {
    /// `pane_id`'s row among `list-panes` rows.
    pub fn find(rows: &[String], pane_id: &str) -> Option<Self> {
        rows.iter()
            .filter_map(|row| Self::parse(row))
            .find(|facts| facts.pane_id == pane_id)
    }

    pub fn parse(row: &str) -> Option<Self> {
        let f: Vec<&str> = row.split(' ').collect();
        if f.len() != 21 {
            return None;
        }
        let n = |i: usize| f[i].parse::<u16>().ok();
        // A flag this tmux doesn't know expands to nothing: off.
        let flag = |i: usize| f[i] == "1";
        Some(Self {
            pane_id: f[0].to_owned(),
            window_id: f[1].to_owned(),
            cols: n(2)?.max(1),
            rows: n(3)?.max(1),
            cursor_x: n(4)?,
            cursor_y: n(5)?,
            cursor_visible: flag(6),
            alternate: flag(7),
            history: f[8].parse().ok()?,
            insert: flag(9),
            keypad_cursor: flag(10),
            keypad: flag(11),
            wrap: flag(12),
            origin: flag(13),
            region_top: n(14)?,
            region_bottom: n(15)?,
            mouse_standard: flag(16),
            mouse_button: flag(17),
            mouse_all: flag(18),
            mouse_sgr: flag(19),
            mouse_utf8: flag(20),
            saved_cursor: None,
        })
    }
}

/// History lines a view is given when it opens.
pub const SEED_HISTORY: u32 = 2000;

/// What a fresh terminal of `facts.cols` x `facts.rows` must be written to show the pane as
/// tmux has it: its history, its screen (the main one under the alternate one, when that is
/// on, with the cursor it gets back when [`Facts::saved_cursor`] says), the cursor, and the
/// modes that change how later output draws or what the terminal reports (scroll region,
/// origin, wrap, insert, keypad, mouse).
///
/// `lines` is `capture-pane -p -e -N -S -<SEED_HISTORY>`: history, then the screen in use.
/// `saved` is `capture-pane -a -q -p -e -N`: the main screen while the alternate one is on.
pub fn seed<S: AsRef<str>>(facts: &Facts, lines: &[S], saved: &[S]) -> String {
    let rows = usize::from(facts.rows);
    let split = lines.len().saturating_sub(rows);
    let (history, screen) = lines.split_at(split);
    let mut out = String::new();
    let mut first = true;
    let mut put = |out: &mut String, line: &str| {
        if !first {
            out.push_str("\x1b[0m\r\n");
        }
        first = false;
        out.push_str(line);
    };
    for line in history {
        put(&mut out, line.as_ref());
    }
    if facts.alternate {
        for line in saved {
            put(&mut out, line.as_ref());
        }
        out.push_str("\x1b[0m");
        // `?1049h` saves the cursor where it is, and leaving the alternate screen puts it back.
        // Its place counts from the screen's top, which is `saved`'s first row only when
        // `saved` has exactly the screen's rows. After a resize it may have more or fewer: the
        // cursor then stays at the end of its last row, as when the place isn't known.
        if let Some((x, y)) = facts.saved_cursor.filter(|_| saved.len() == rows) {
            out.push_str(&format!("\x1b[{};{}H", y + 1, x + 1));
        }
        out.push_str("\x1b[?1049h\x1b[H\x1b[2J");
        for (i, line) in screen.iter().enumerate() {
            if i > 0 {
                out.push_str("\x1b[0m\r\n");
            }
            out.push_str(line.as_ref());
        }
    } else {
        for line in screen {
            put(&mut out, line.as_ref());
        }
    }
    out.push_str("\x1b[0m");
    // The scroll region homes the cursor, so it goes first.
    let full = facts.region_top == 0 && facts.region_bottom + 1 >= facts.rows;
    if !full && facts.region_bottom > facts.region_top {
        out.push_str(&format!(
            "\x1b[{};{}r",
            facts.region_top + 1,
            facts.region_bottom + 1
        ));
    }
    let mut mode = |on: bool, code: &str| {
        if on {
            out.push_str(code);
        }
    };
    mode(!facts.wrap, "\x1b[?7l");
    mode(facts.insert, "\x1b[4h");
    mode(facts.keypad_cursor, "\x1b[?1h");
    mode(facts.keypad, "\x1b=");
    mode(facts.mouse_standard, "\x1b[?1000h");
    mode(facts.mouse_button, "\x1b[?1002h");
    mode(facts.mouse_all, "\x1b[?1003h");
    mode(facts.mouse_utf8, "\x1b[?1005h");
    mode(facts.mouse_sgr, "\x1b[?1006h");
    mode(!facts.cursor_visible, "\x1b[?25l");
    if facts.origin {
        // Origin mode homes the cursor to the region, and positions are relative to it.
        out.push_str("\x1b[?6h");
        let row = facts.cursor_y.saturating_sub(facts.region_top) + 1;
        out.push_str(&format!("\x1b[{};{}H", row, facts.cursor_x + 1));
    } else {
        out.push_str(&format!(
            "\x1b[{};{}H",
            facts.cursor_y + 1,
            facts.cursor_x + 1
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_is_unescaped_to_bytes() {
        assert_eq!(unescape_output(b"tick 2\\015\\012"), b"tick 2\r\n");
        assert_eq!(unescape_output(b"a\\134b"), b"a\\b");
        assert_eq!(unescape_output(b"\\033[31m"), b"\x1b[31m");
        assert_eq!(unescape_output("é".as_bytes()), "é".as_bytes());
        // A backslash without three octal digits is itself (tmux never writes one).
        assert_eq!(unescape_output(b"x\\9"), b"x\\9");
        assert_eq!(unescape_output(b"x\\"), b"x\\");
    }

    #[test]
    fn utf8_split_between_chunks_stays_whole() {
        let mut carry = Utf8Carry::default();
        let bytes = "a漢字é".as_bytes();
        let mut text = String::new();
        for b in bytes {
            text.push_str(&carry.push(std::slice::from_ref(b)));
        }
        assert_eq!(text, "a漢字é");
        assert_eq!(carry.push(&[0xff, b'x']), "\u{fffd}x");
        assert_eq!(carry.push(&[0xf0, 0x9f]), "");
        assert_eq!(carry.push(&[0x98, 0x80]), "😀");
    }

    fn facts(alternate: bool) -> Facts {
        Facts::parse(&format!(
            "%3 @2 10 3 4 1 1 {} 2 0 0 0 1 0 0 2 0 0 0 1 0",
            u8::from(alternate)
        ))
        .unwrap()
    }

    #[test]
    fn facts_are_read_from_a_list_panes_row() {
        let f = facts(false);
        assert_eq!((f.cols, f.rows, f.cursor_x, f.cursor_y), (10, 3, 4, 1));
        assert_eq!(f.window_id, "@2");
        assert!(f.cursor_visible && f.wrap && f.mouse_sgr && !f.alternate);
        assert_eq!(f.history, 2);
        assert!(Facts::parse("%3 @2 10").is_none());
        let rows = vec!["%1 @1 1 1 0 0 1 0 0 0 0 0 1 0 0 0 0 0 0 0 0".to_owned()];
        assert!(Facts::find(&rows, "%3").is_none());
        assert_eq!(Facts::find(&rows, "%1").unwrap().pane_id, "%1");
    }

    #[test]
    fn a_flag_this_tmux_does_not_know_is_off() {
        // An older tmux expands #{mouse_all_flag} to nothing: the row still has every field.
        let f = Facts::parse("%3 @2 10 3 4 1 1 0 2 0 0 0 1 0 0 2 1 0  1 0").unwrap();
        assert!(f.mouse_standard && !f.mouse_all && f.mouse_sgr);
        let out = seed::<&str>(&f, &[], &[]);
        assert!(out.contains("\x1b[?1000h") && out.contains("\x1b[?1006h"));
        assert!(!out.contains("\x1b[?1003h"));
    }

    #[test]
    fn a_seed_writes_history_then_screen_then_the_cursor() {
        let lines: Vec<String> = ["h1", "h2", "\x1b[31mred", "two", "three"]
            .map(String::from)
            .to_vec();
        let out = seed(&facts(false), &lines, &[]);
        assert_eq!(
            out,
            "h1\x1b[0m\r\nh2\x1b[0m\r\n\x1b[31mred\x1b[0m\r\ntwo\x1b[0m\r\nthree\x1b[0m\x1b[?1006h\x1b[2;5H"
        );
    }

    #[test]
    fn a_seed_puts_the_alternate_screen_over_the_main_one() {
        let lines: Vec<String> = ["h1", "h2", "a1", "a2", "a3"].map(String::from).to_vec();
        let saved: Vec<String> = ["m1", "m2", "m3"].map(String::from).to_vec();
        let out = seed(&facts(true), &lines, &saved);
        assert!(out.starts_with(
            "h1\x1b[0m\r\nh2\x1b[0m\r\nm1\x1b[0m\r\nm2\x1b[0m\r\nm3\x1b[0m\x1b[?1049h\x1b[H\x1b[2Ja1\x1b[0m\r\na2"
        ));
    }

    #[test]
    fn a_seed_puts_the_cursor_where_the_main_screen_saved_it_when_that_is_known() {
        let lines: Vec<String> = ["a1", "a2", "a3"].map(String::from).to_vec();
        let saved: Vec<String> = ["m1", "m2", "m3"].map(String::from).to_vec();
        let mut f = facts(true);
        // Not known (a tmux pane's): `?1049h` saves it after the main screen's last row.
        assert_eq!(f.saved_cursor, None);
        assert!(seed(&f, &lines, &saved).contains("m3\x1b[0m\x1b[?1049h"));
        // Known: it is put there first, so leaving the alternate screen puts it back there.
        f.saved_cursor = Some((2, 0));
        assert!(seed(&f, &lines, &saved).contains("m3\x1b[0m\x1b[1;3H\x1b[?1049h"));
    }

    #[test]
    fn an_alternate_screen_up_after_a_resize_puts_the_cursor_after_the_main_screen() {
        // The pane is 3 rows now; the main screen under the alternate one has 4 (it shrank) or
        // 2 (it grew). Its saved place counts from a top row the view's screen doesn't start
        // at, so the cursor stays after the main screen's last row, as when it isn't known.
        let lines: Vec<String> = ["h1", "a1", "a2", "a3"].map(String::from).to_vec();
        let mut f = facts(true);
        f.saved_cursor = Some((2, 1));
        for saved in [vec!["m1", "m2", "m3", "m4"], vec!["m1", "m2"]] {
            let saved: Vec<String> = saved.into_iter().map(String::from).collect();
            let last = saved.last().unwrap().clone();
            let out = seed(&f, &lines, &saved);
            assert!(
                out.contains(&format!("{last}\x1b[0m\x1b[?1049h")),
                "{} main rows: {out:?}",
                saved.len()
            );
        }
    }
}
