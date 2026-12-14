//! After a tmux start under the relaxed tmux rule (src/rlx/mod.rs): is the tmux server rlx
//! started its own responsible process? The start's outcome goes to the UI as soon as rlx
//! answers it; the check then runs on its own thread, and its verdict is its own answer
//! ([`Checks::verdict`], the UI's `fleet_checked`).
//!
//! - **One at a time, gating the next.** A check is pending from the moment its start is let go
//!   ([`Checks::begin`], before rlx runs it) until its verdict. Meanwhile another tmux start with
//!   the server down is refused ([`CHECK_PENDING`]): it can't go before the verdict, which may
//!   turn the run strict. A start with the server up goes as ever.
//! - **Narrow doctor only.** The only doctor the app runs is `rlx --json doctor --only
//!   fleet-hosts` ([`actions::doctor_argv`], rlx 6a7c329e8): the fleet hosts' rows alone, no
//!   Keychain, no network, no agent run, nothing written. Never the whole doctor, not even as a
//!   fallback: an rlx without `--only` exits 2, which is a check that failed like any other.
//! - **Strict on anything but own.** A row that says the server is its own: nothing. Anything
//!   else (another owner, no row, a failure, exit 2, no answer within the limit, a check the
//!   window or a quit stopped) turns the run strict and tells the person why.
//! - **No child left.** The window hidden or the app quitting ends the check ([`Checks::stop`]):
//!   its doctor, if one runs, is killed and reaped before that returns; one not started yet
//!   never starts.

use super::actions;
use crate::terminal::backend::{Socket, Status, TerminalBackend};
use crate::terminal::env::ToolEnv;
use crate::terminal::fleet::{self, Stop};
use crate::terminal::tmux::TmuxBackend;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

/// The app's error code for a tmux start refused while a check is pending.
pub const CHECK_PENDING_CODE: &str = "check_pending";

/// What a tmux start with the server down says while a check is pending.
pub const CHECK_PENDING: &str = "rlx.app is still checking who owns the fleet's tmux server after an earlier start. Try again in a moment.";

/// What the person is told when the window was hidden (or the app quit) before the check
/// answered: the check was ended, and nothing says the server is its own.
pub const CHECK_STOPPED: &str = "The window was hidden before rlx doctor answered, so who owns the fleet's tmux server can't be told.";

/// The checks of one run, and the strict tmux rule they may turn on.
#[derive(Default)]
pub struct Checks {
    shared: Arc<Shared>,
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    /// Woken at each verdict.
    settled: Condvar,
}

#[derive(Default)]
struct State {
    /// The relaxed tmux rule is off for the rest of the run: a tmux server rlx started from the
    /// app wasn't shown to be its own responsible process. Set only by a verdict, never
    /// cleared.
    strict: bool,
    /// The check under way, from its start being let go to its verdict.
    pending: Option<(u64, Arc<Stop>)>,
    /// The last id handed out.
    last_id: u64,
    /// The last verdict: its check's id, and what to tell the person (None: nothing).
    verdict: Option<(u64, Option<String>)>,
}

/// Why a tmux start can't begin a check now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Busy {
    /// The run is strict: the tmux rule as ever.
    Strict,
    /// A check is pending ([`CHECK_PENDING`]).
    Pending,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Checks {
    /// The run is strict.
    pub fn strict(&self) -> bool {
        lock(&self.shared.state).strict
    }

    /// A tmux start with the server down is let go: its check is pending from now. Refused
    /// while the run is strict or another check is pending.
    pub fn begin(&self) -> Result<Ticket, Busy> {
        let mut state = lock(&self.shared.state);
        if state.strict {
            return Err(Busy::Strict);
        }
        if state.pending.is_some() {
            return Err(Busy::Pending);
        }
        state.last_id += 1;
        let id = state.last_id;
        let stop = Arc::new(Stop::default());
        state.pending = Some((id, stop.clone()));
        Ok(Ticket {
            id,
            stop,
            shared: self.shared.clone(),
            settled: false,
        })
    }

    /// Check `id`'s verdict, once it is in (it waits while the check is pending): what to tell
    /// the person, or None (the server is its own, there was no server to own, or `id` isn't
    /// the last check).
    pub fn verdict(&self, id: u64) -> Option<String> {
        let mut state = lock(&self.shared.state);
        while state
            .pending
            .as_ref()
            .is_some_and(|(pending, _)| *pending == id)
        {
            state = self
                .shared
                .settled
                .wait(state)
                .unwrap_or_else(|p| p.into_inner());
        }
        state
            .verdict
            .as_ref()
            .filter(|(last, _)| *last == id)
            .and_then(|(_, notice)| notice.clone())
    }

    /// Ends the pending check (the window hidden, the app quitting): its doctor, if one runs,
    /// is killed and reaped before this returns; one not started yet never starts. Its verdict
    /// is [`CHECK_STOPPED`] then.
    pub fn stop(&self) {
        let stop = lock(&self.shared.state)
            .pending
            .as_ref()
            .map(|(_, stop)| stop.clone());
        if let Some(stop) = stop {
            stop.stop();
        }
    }

    /// The pending check's doctor, while one runs (tests).
    #[cfg(test)]
    pub fn doctor_pid(&self) -> Option<u32> {
        lock(&self.shared.state)
            .pending
            .as_ref()
            .and_then(|(_, stop)| stop.pid())
    }
}

/// What the check reads with, owned: it runs on its own thread, past the action's call.
pub struct Probe {
    /// rlx, and the tool environment the action ran with.
    pub rlx: PathBuf,
    pub env: ToolEnv,
    /// The fleet's tmux servers, as the reads ask them.
    pub sockets: Vec<Socket>,
    /// rlx answered the start (else it was let go past the action's limit, still running).
    pub answered: bool,
    /// How long doctor may take: killed past it.
    pub limit: Duration,
}

/// One pending check. Its verdict is given once ([`Ticket::settle`]); a ticket dropped without
/// one (a bug, a panic) settles as a check that didn't answer, so the gate is never held.
pub struct Ticket {
    id: u64,
    stop: Arc<Stop>,
    shared: Arc<Shared>,
    settled: bool,
}

impl Ticket {
    pub fn id(&self) -> u64 {
        self.id
    }

    /// Runs the check on its own thread: the outcome of the start is the caller's to give now. A
    /// thread that can't be started drops the ticket unsettled, which settles it as a check that
    /// didn't answer: the outcome still carries its id, and its verdict is a notice.
    pub fn run(self, probe: Probe) {
        let _ = std::thread::Builder::new()
            .name("rlx-check".into())
            .spawn(move || {
                let notice = self.check(&probe);
                self.settle(notice);
            });
    }

    /// The check itself. A server still down: when rlx answered, it was never started and
    /// there is nothing to own; when rlx didn't, it may start the server yet, later than any
    /// check, so the run turns strict ([`actions::ACTION_SILENT`]). A server that runs: the
    /// narrow doctor's 'fleet host tmux' row ([`Ticket::doctor`]).
    fn check(&self, probe: &Probe) -> Option<String> {
        let tmux = TmuxBackend::new(probe.env.clone(), probe.sockets.clone());
        if tmux.status() != Status::Ready {
            return (!probe.answered).then(|| actions::ACTION_SILENT.to_owned());
        }
        self.doctor(probe)
    }

    /// `rlx --json doctor --only fleet-hosts`, once (a read: killed past its limit, or when the
    /// check is stopped). Its own: None. Anything else: what to tell the person.
    fn doctor(&self, probe: &Probe) -> Option<String> {
        let reply = fleet::run_read_until(
            &probe.rlx,
            &probe.env,
            &actions::doctor_argv(),
            probe.limit,
            &self.stop,
        );
        let said = match reply {
            Some(reply) => actions::tmux_server_is_its_own(reply.code, &reply.stdout),
            None if self.stop.stopped() => Err(CHECK_STOPPED.to_owned()),
            None => Err(actions::DOCTOR_SILENT.to_owned()),
        };
        said.err()
    }

    /// Only the narrow doctor, on its own thread, skipping the server check (tests).
    #[cfg(test)]
    pub fn run_doctor(self, probe: Probe) {
        let _ = std::thread::Builder::new()
            .name("rlx-check".into())
            .spawn(move || {
                let notice = self.doctor(&probe);
                self.settle(notice);
            });
    }

    /// The verdict: a notice turns the run strict, then the check is no longer pending.
    pub fn settle(mut self, notice: Option<String>) {
        self.give(notice);
    }

    fn give(&mut self, notice: Option<String>) {
        if self.settled {
            return;
        }
        self.settled = true;
        let mut state = lock(&self.shared.state);
        if notice.is_some() {
            state.strict = true;
        }
        if state
            .pending
            .as_ref()
            .is_some_and(|(pending, _)| *pending == self.id)
        {
            state.pending = None;
        }
        state.verdict = Some((self.id, notice));
        self.shared.settled.notify_all();
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        self.give(Some(actions::DOCTOR_SILENT.to_owned()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A ticket dropped with no verdict (its thread couldn't start, or a panic) settles as a
    /// check that didn't answer: the run is strict, the verdict a notice, and the gate is free.
    #[test]
    fn a_ticket_dropped_unsettled_is_a_check_that_didn_t_answer() {
        let checks = Checks::default();
        let ticket = checks.begin().expect("none pending");
        let id = ticket.id();
        assert_eq!(checks.begin().err(), Some(Busy::Pending));
        drop(ticket);
        assert_eq!(checks.verdict(id).as_deref(), Some(actions::DOCTOR_SILENT));
        assert!(checks.strict());
        assert_eq!(checks.begin().err(), Some(Busy::Strict));
    }

    /// A settled ticket's verdict is given once: its own, nothing, and the gate is free again.
    #[test]
    fn a_ticket_settled_own_frees_the_gate_and_keeps_the_rule() {
        let checks = Checks::default();
        let ticket = checks.begin().expect("none pending");
        let id = ticket.id();
        ticket.settle(None);
        assert_eq!(checks.verdict(id), None);
        assert!(!checks.strict());
        assert!(checks.begin().is_ok());
    }
}
