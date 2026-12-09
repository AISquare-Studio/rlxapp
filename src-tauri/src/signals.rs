//! Ending rlx from outside as its Quit does. On macOS, Cmd-Q, the Dock's Quit, a logout and a
//! restart end in `RunEvent::Exit`, where a dashboards file removed while the window was hidden is
//! put back ([`crate::dashboards::put_back_on_exit`]). A plain SIGTERM (`kill <pid>`, a service
//! manager stopping rlx) or, in the terminal that launched it, Ctrl-C (SIGINT) would end the
//! process at once, without that event: rlx catches them and quits as Quit does instead. A second
//! one while that quit is under way ends the process at once, as an untrapped one would have.
//! SIGKILL (`kill -9`, Force Quit) can't be caught: it still ends the process without the event.
//!
//! Windows: Ctrl-C, and closing the console, in a build that has one (a debug build run from a
//! terminal; a release build has no console). A logout or a shutdown already ends in `Exit`: tao
//! ends the event loop on WM_ENDSESSION. (Windows sends no CTRL_LOGOFF_EVENT or
//! CTRL_SHUTDOWN_EVENT to a process that loads user32, as every one with windows does.)

use std::future::poll_fn;
use std::io;
use std::task::Poll;

#[cfg(unix)]
use tokio::signal::unix::{Signal, SignalKind, signal};
#[cfg(windows)]
use tokio::signal::windows::{CtrlC, CtrlClose, ctrl_c, ctrl_close};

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

    /// Calls `quit` at the first, and ends the process at a second.
    pub async fn quit_on_first(mut self, quit: impl FnOnce()) {
        self.next().await;
        quit();
        std::process::exit(self.next().await);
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
            "signals::tests::unix::sigterm_quits_once_and_a_second_signal_ends_the_process";

        fn send(signal: &str, pid: u32) {
            let sent = Command::new("kill")
                .args([format!("-{signal}"), pid.to_string()])
                .status()
                .expect("kill runs");
            assert!(sent.success(), "kill -{signal} {pid}");
        }

        #[test]
        fn sigterm_quits_once_and_a_second_signal_ends_the_process() {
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
                unreachable!("the second signal ends the process");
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
            if caught {
                // The first: quit is called, and the process goes on (Quit's own work ends it).
                send("TERM", pid);
            }
            let quit = caught && said("quit");
            let alive = quit && child.try_wait().expect("its state").is_none();
            if alive {
                // The second: the process ends at once, as an untrapped SIGINT would have left it.
                send("INT", pid);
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
            assert!(quit, "SIGTERM didn't call quit");
            assert!(alive, "SIGTERM ended the process instead of quitting");
            let status = status.expect("the second signal ended the process");
            use std::os::unix::process::ExitStatusExt;
            assert_eq!(
                (status.code(), status.signal()),
                (Some(130), None),
                "an exit with SIGINT's code, not death by the signal"
            );
        }
    }
}
