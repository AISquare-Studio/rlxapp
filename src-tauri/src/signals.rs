//! Ending rlx from outside as its Quit does. On macOS, Cmd-Q, the Dock's Quit, a logout and a
//! restart end in `RunEvent::Exit`, where a dashboards file removed while the window was hidden is
//! put back ([`crate::dashboards::put_back_on_exit`]). A plain SIGTERM (`kill <pid>`, a service
//! manager stopping rlx) or, in the terminal that launched it, Ctrl-C (SIGINT) would end the
//! process at once, without that event: rlx catches them and quits as Quit does instead. Another
//! one a second or more after the first, while that quit is under way, ends the process at once, as
//! an untrapped one would have; one sooner is the same request arriving twice, and the quit goes
//! on. SIGKILL (`kill -9`, Force Quit) can't be caught: it still ends the process without the
//! event.
//!
//! Windows: Ctrl-C, and closing the console, in a build that has one (a debug build run from a
//! terminal; a release build has no console). A logout or a shutdown already ends in `Exit`: tao
//! ends the event loop on WM_ENDSESSION. (Windows sends no CTRL_LOGOFF_EVENT or
//! CTRL_SHUTDOWN_EVENT to a process that loads user32, as every one with windows does.)

use std::future::poll_fn;
use std::io;
use std::task::Poll;
use std::time::{Duration, Instant};

#[cfg(unix)]
use tokio::signal::unix::{Signal, SignalKind, signal};
#[cfg(windows)]
use tokio::signal::windows::{CtrlC, CtrlClose, ctrl_c, ctrl_close};

/// How long after the first signal another one is still the same request. Ctrl-C in a terminal
/// reaches the whole foreground process group, so a wrapper that launched rlx (and forwards its
/// own Ctrl-C, or sends SIGTERM on it) can deliver a second signal, of either kind, within
/// milliseconds of the first; one sent again by a person whose quit seems stuck comes later. So it
/// is the time that tells them apart, not the kind: "only the same signal repeated forces" would
/// still force on a wrapper that forwards SIGINT, and would never force on Ctrl-C then `kill`.
const SAME_REQUEST: Duration = Duration::from_secs(1);

/// The signals that end rlx as Quit does. Caught from when [`Ends::catch`] returns: none of them
/// ends the process by itself after that.
pub struct Ends {
    #[cfg(unix)]
    term: Signal,
    #[cfg(unix)]
    int: Signal,
    #[cfg(windows)]
    ctrl_c: CtrlC,
    #[cfg(windows)]
    close: CtrlClose,
}

impl Ends {
    /// Catches them from now on. Must run inside a tokio runtime with its I/O driver (Tauri's).
    pub fn catch() -> io::Result<Self> {
        Ok(Self {
            #[cfg(unix)]
            term: signal(SignalKind::terminate())?,
            #[cfg(unix)]
            int: signal(SignalKind::interrupt())?,
            #[cfg(windows)]
            ctrl_c: ctrl_c()?,
            #[cfg(windows)]
            close: ctrl_close()?,
        })
    }

    /// Calls `quit` at the first, and ends the process at the first one [`SAME_REQUEST`] or more
    /// after it. Those sooner are let go: Quit's own work goes on and ends the process.
    pub async fn quit_on_first(mut self, quit: impl FnOnce()) {
        self.next().await;
        let first = Instant::now();
        quit();
        loop {
            let code = self.next().await;
            if first.elapsed() >= SAME_REQUEST {
                std::process::exit(code);
            }
        }
    }

    /// Waits for the next one. Its exit code: the one it would have left untrapped (on Unix 128
    /// plus its number, as a shell reports it).
    async fn next(&mut self) -> i32 {
        poll_fn(|cx| {
            // A stream that has closed (its runtime is going) reads as one that waits.
            #[cfg(unix)]
            {
                if let Poll::Ready(Some(())) = self.term.poll_recv(cx) {
                    return Poll::Ready(128 + 15);
                }
                if let Poll::Ready(Some(())) = self.int.poll_recv(cx) {
                    return Poll::Ready(128 + 2);
                }
            }
            #[cfg(windows)]
            {
                // STATUS_CONTROL_C_EXIT, as Windows ends a process on either.
                const CONTROL_C_EXIT: i32 = 0xC000_013A_u32 as i32;
                if let Poll::Ready(Some(())) = self.ctrl_c.poll_recv(cx) {
                    return Poll::Ready(CONTROL_C_EXIT);
                }
                if let Poll::Ready(Some(())) = self.close.poll_recv(cx) {
                    return Poll::Ready(CONTROL_C_EXIT);
                }
            }
            Poll::Pending
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    // Unix's signals: nothing here sends Windows' Ctrl-C or closes its console.
    #[cfg(unix)]
    mod unix {
        use super::super::*;
        use std::io::{BufRead, BufReader};
        use std::process::{Command, Stdio};
        use std::sync::mpsc;
        use std::time::{Duration, Instant};

        /// Set in the child run of the test below: it catches the signals there, never in the test
        /// binary that runs every other test (Ctrl-C must still end that).
        const CHILD: &str = "RLXAPP_SIGNALS_TEST_CHILD";
        const NAME: &str =
            "signals::tests::unix::a_signal_quits_and_only_one_a_second_later_ends_the_process";

        fn send(signal: &str, pid: u32) {
            let sent = Command::new("kill")
                .args([format!("-{signal}"), pid.to_string()])
                .status()
                .expect("kill runs");
            assert!(sent.success(), "kill -{signal} {pid}");
        }

        #[test]
        fn a_signal_quits_and_only_one_a_second_later_ends_the_process() {
            if std::env::var_os(CHILD).is_some() {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("a runtime");
                runtime.block_on(async {
                    let ends = Ends::catch().expect("caught");
                    println!("rlx-signals: caught");
                    ends.quit_on_first(|| println!("rlx-signals: quit")).await;
                });
                unreachable!("a signal after the window ends the process");
            }
            let mut child = Command::new(std::env::current_exe().expect("this test binary"))
                .args([NAME, "--exact", "--nocapture", "--test-threads=1"])
                .env(CHILD, "1")
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .expect("the child run starts");
            let (tx, lines) = mpsc::channel();
            let stdout = child.stdout.take().expect("its stdout");
            std::thread::spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    let _ = tx.send(line);
                }
            });
            let said = |what: &str| loop {
                match lines.recv_timeout(Duration::from_secs(30)) {
                    Ok(line) if line.contains(&format!("rlx-signals: {what}")) => break true,
                    Ok(_) => continue,
                    Err(_) => break false,
                }
            };
            let pid = child.id();
            let caught = said("caught");
            // The first two, of either kind and milliseconds apart, as Ctrl-C reaching the process
            // group and a wrapper's own SIGTERM would come: one request. quit is called once, and
            // the process goes on (Quit's own work ends it).
            let sent = Instant::now();
            if caught {
                send("INT", pid);
                send("TERM", pid);
            }
            let apart = sent.elapsed();
            let quit = caught && said("quit");
            if quit {
                // The window began when the child took the first, before it said quit.
                std::thread::sleep(SAME_REQUEST + Duration::from_millis(300));
            }
            let alive = quit && child.try_wait().expect("its state").is_none();
            if alive {
                // Past the window: this one ends the process at once, as an untrapped SIGTERM
                // would have left it.
                send("TERM", pid);
            }
            let start = Instant::now();
            let status = loop {
                if let Some(status) = child.try_wait().expect("its state") {
                    break Some(status);
                }
                if start.elapsed() > Duration::from_secs(30) {
                    let _ = child.kill();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(20));
            };
            assert!(caught, "the child never caught the signals");
            assert!(
                apart < SAME_REQUEST / 2,
                "the SIGINT and SIGTERM went {apart:?} apart, not well inside the window"
            );
            assert!(quit, "the signals didn't call quit");
            assert!(
                alive,
                "the SIGTERM milliseconds after the SIGINT ended the process before Quit could"
            );
            let status = status.expect("the SIGTERM after the window ended the process");
            use std::os::unix::process::ExitStatusExt;
            assert_eq!(
                (status.code(), status.signal()),
                (Some(143), None),
                "an exit with SIGTERM's code, not death by the signal"
            );
        }
    }
}
