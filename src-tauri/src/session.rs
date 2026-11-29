//! SSH sessions (owner brief, remote and multi-device §3): the transport the app's SSH client
//! implements, rlx on the host built over it, and a fake of the transport.
//!
//! The shape follows what the real client does with russh:
//! - [`SshTransport::connect`] runs the handshake, checking the host key against known_hosts
//!   under a [`HostKeyPolicy`], and returns a [`Connection`];
//! - the connection authenticates (ssh-agent, ~/.ssh keys and ~/.ssh/config identities first,
//!   then a password held as a [`Secret`]), runs commands, and opens direct-streamlocal
//!   channels to Unix sockets on the host, as VS Code Remote-SSH does. Nothing on the host is
//!   exposed on a TCP port;
//! - [`RemoteRlx`] is rlx on the host, over any connection: detect (the four outcomes), start,
//!   upgrade, and the channel to rlxd's socket. The handoff addendum's per-device pairing runs
//!   over the same connection's `exec`.
//!
//! The real transport (russh) needs rlxd (rlx 0.10.3), so it isn't here yet. Until then the
//! UI runs on the TypeScript fake behind the FakeEngine (src/core/fake/FakeSsh.ts), which keeps
//! the same rules (known hosts keyed by host and port, no password kept) and the same supported
//! protocol range (a test keeps the two ranges equal).

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::ops::RangeInclusive;
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use zeroize::Zeroizing;

/// The rlxd protocol versions this app speaks, negotiated in rlxd's `hello {protocol_version}`.
/// A range, so slightly older hosts keep working; a release that drops one shows outcome 2
/// ("isn't supported") for it. Shown in About (src/core/sessions.ts mirrors it).
pub const SUPPORTED_PROTOCOLS: RangeInclusive<u32> = 1..=1;

/// The port when the owner doesn't name one.
pub const DEFAULT_PORT: u16 = 22;

/// The commands rlx runs for the app over a session. Provisional: rlx 0.10.3's handoff
/// addendum (detection and start, §3) names them; these follow its draft.
pub mod commands {
    /// Prints one JSON object: `{installed, version, running, protocol: {min, max}, socket}`.
    pub const DETECT: &str = "rlx where --json";
    /// Starts rlxd and what a session needs; prints `{"progress": N}` lines.
    pub const START: &str = "rlx start --json";
    /// Upgrades rlx in place; prints `{"progress": N}` lines.
    pub const UPGRADE: &str = "rlx upgrade --json";
}

/// Where to connect. Never holds a password.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Target {
    pub host: String,
    pub port: u16,
    pub username: String,
}

impl Target {
    /// What known_hosts keys a host's key by: the host AND its port.
    pub fn host_id(&self) -> HostId {
        HostId {
            host: self.host.clone(),
            port: self.port,
        }
    }
}

/// A host as known_hosts names it: `host` on port 22, `[host]:port` on any other port. Two
/// ports on one host are two hosts: trusting one never trusts the other.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HostId {
    pub host: String,
    pub port: u16,
}

impl fmt::Display for HostId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.port == DEFAULT_PORT {
            write!(f, "{}", self.host)
        } else {
            write!(f, "[{}]:{}", self.host, self.port)
        }
    }
}

/// A password, for one `authenticate` call. Zeroed when dropped, and it has no `Debug` or
/// `Display`, so it can't reach a log by formatting:
///
/// ```compile_fail,E0277
/// let secret = rlxapp_lib::session::Secret::new(String::from("hunter2"));
/// println!("{secret:?}");
/// ```
pub struct Secret(Zeroizing<String>);

impl Secret {
    pub fn new(value: String) -> Self {
        Self(Zeroizing::new(value))
    }

    /// For the transport's auth request only.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

/// What the handshake accepts for the host's key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKeyPolicy {
    /// Only a key known_hosts already holds for this host and port.
    KnownOnly,
    /// The owner confirmed this fingerprint (a new or changed key): accept exactly it and
    /// record it in known_hosts for this host and port.
    Trust { fingerprint: String },
}

/// A key the policy didn't accept: the UI asks the owner (trust on first use, as ssh does).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKeyCheck {
    New {
        fingerprint: String,
    },
    Changed {
        fingerprint: String,
        previous: String,
    },
}

/// How a connection authenticated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Auth {
    Agent,
    Key,
    Config,
    Password,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SshError {
    /// The host's key needs the owner's confirm; connect again with `HostKeyPolicy::Trust`.
    HostKey(HostKeyCheck),
    /// No agent, key or config identity worked and no password was given: ask for one.
    NeedsPassword,
    /// The password was wrong.
    Denied,
    /// The call needs an authenticated connection.
    NotAuthenticated,
    Unreachable(String),
    /// A command's output wasn't what rlx prints.
    Protocol(String),
}

/// A command's end: its exit status (None when a signal ended it and SSH reported no status)
/// and its stdout.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecOutput {
    pub status: Option<u32>,
    pub stdout: String,
}

/// The app's SSH client: one handshake per connection.
pub trait SshTransport {
    type Connection: Connection;

    /// Connects and checks the host key under `policy`. A key the policy doesn't accept fails
    /// with `SshError::HostKey`, before anything authenticates.
    fn connect(
        &self,
        target: &Target,
        policy: HostKeyPolicy,
    ) -> impl Future<Output = Result<Self::Connection, SshError>> + Send;
}

/// One SSH connection to a host.
pub trait Connection: Send {
    /// A direct-streamlocal channel: a byte stream to a Unix socket on the host.
    type Stream: Send;

    /// ssh-agent, ~/.ssh keys and ~/.ssh/config identities first; then `password`, if given.
    /// The password is borrowed for this call; no implementation keeps it.
    fn authenticate(
        &mut self,
        password: Option<&Secret>,
    ) -> impl Future<Output = Result<Auth, SshError>> + Send;

    /// Runs a command as the host user. `on_line` sees each stdout line as it arrives.
    fn exec(
        &mut self,
        command: &str,
        on_line: &mut (dyn FnMut(&str) + Send),
    ) -> impl Future<Output = Result<ExecOutput, SshError>> + Send;

    /// Opens a direct-streamlocal channel to `socket` on the host.
    fn open_streamlocal(
        &mut self,
        socket: &str,
    ) -> impl Future<Output = Result<Self::Stream, SshError>> + Send;

    fn close(self) -> impl Future<Output = Result<(), SshError>> + Send;
}

/// The four outcomes of connecting (owner brief §3), each with its own UI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Detect {
    /// 1. rlx runs and speaks a supported protocol: connect and show everything.
    Supported {
        version: String,
        protocol: u32,
        socket: String,
    },
    /// 2. rlx runs but shares no protocol with the app: "This rlx (vX) isn't supported.
    ///    Upgrade rlx on the host.", with "Upgrade on host" behind a confirm.
    Unsupported { version: String },
    /// 3. rlx is installed but not running: start it, with progress and no error.
    Stopped { version: String },
    /// 4. No rlx: "No active rlx instances found on <host>."
    NotFound,
}

/// What `rlx where --json` prints.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Found {
    pub installed: bool,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub protocol: Option<ProtocolRange>,
    #[serde(default)]
    pub socket: String,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
pub struct ProtocolRange {
    pub min: u32,
    pub max: u32,
}

/// The newest protocol both sides speak.
pub fn negotiate(host: ProtocolRange) -> Option<u32> {
    let high = host.max.min(*SUPPORTED_PROTOCOLS.end());
    let low = host.min.max(*SUPPORTED_PROTOCOLS.start());
    (low <= high).then_some(high)
}

/// Classifies what the host reported (None: no rlx, the command wasn't found).
pub fn classify(found: Option<&Found>) -> Detect {
    match found {
        None => Detect::NotFound,
        Some(f) if !f.installed => Detect::NotFound,
        Some(f) if !f.running => Detect::Stopped {
            version: f.version.clone(),
        },
        Some(f) => match f.protocol.and_then(negotiate) {
            Some(protocol) => Detect::Supported {
                version: f.version.clone(),
                protocol,
                socket: f.socket.clone(),
            },
            None => Detect::Unsupported {
                version: f.version.clone(),
            },
        },
    }
}

/// The shell's "command not found".
const NOT_FOUND: u32 = 127;

/// rlx on a host, over an authenticated connection.
pub struct RemoteRlx<C: Connection> {
    connection: C,
}

impl<C: Connection> RemoteRlx<C> {
    pub fn new(connection: C) -> Self {
        Self { connection }
    }

    pub async fn detect(&mut self) -> Result<Detect, SshError> {
        let out = self.connection.exec(commands::DETECT, &mut |_| {}).await?;
        match out.status {
            Some(NOT_FOUND) => return Ok(Detect::NotFound),
            Some(0) => {}
            other => {
                return Err(SshError::Protocol(format!(
                    "`{}` ended with status {other:?}",
                    commands::DETECT
                )));
            }
        }
        let found: Found = serde_json::from_str(out.stdout.trim())
            .map_err(|error| SshError::Protocol(format!("`{}`: {error}", commands::DETECT)))?;
        Ok(classify(Some(&found)))
    }

    /// Outcome 3: starts rlx, reporting its progress lines.
    pub async fn start(&mut self, progress: &mut (dyn FnMut(u8) + Send)) -> Result<(), SshError> {
        self.run(commands::START, progress).await
    }

    /// Outcome 2's "Upgrade on host", after the owner's confirm.
    pub async fn upgrade(&mut self, progress: &mut (dyn FnMut(u8) + Send)) -> Result<(), SshError> {
        self.run(commands::UPGRADE, progress).await
    }

    /// The channel to rlxd's socket (outcome 1's `socket`).
    pub async fn open_rlxd(&mut self, socket: &str) -> Result<C::Stream, SshError> {
        self.connection.open_streamlocal(socket).await
    }

    pub async fn close(self) -> Result<(), SshError> {
        self.connection.close().await
    }

    async fn run(
        &mut self,
        command: &str,
        progress: &mut (dyn FnMut(u8) + Send),
    ) -> Result<(), SshError> {
        let mut on_line = |line: &str| {
            #[derive(Deserialize)]
            struct Progress {
                progress: u8,
            }
            if let Ok(p) = serde_json::from_str::<Progress>(line) {
                progress(p.progress.min(100));
            }
        };
        let out = self.connection.exec(command, &mut on_line).await?;
        match out.status {
            Some(0) => Ok(()),
            other => Err(SshError::Protocol(format!(
                "`{command}` ended with status {other:?}"
            ))),
        }
    }
}

/// One scripted host of the fake.
#[derive(Debug, Clone)]
pub struct FakeHost {
    pub fingerprint: String,
    /// Authenticates without a password (agent, key or config), or None: password only.
    pub keyless: Option<Auth>,
    /// What `rlx where --json` reports; None: no rlx on the host.
    pub found: Option<Found>,
    /// What `rlx upgrade` installs.
    pub upgrade_to: Found,
}

#[derive(Debug, Default)]
struct FakeState {
    /// Hosts by name; every port reaches the same host.
    hosts: HashMap<String, FakeHost>,
    known: HashMap<HostId, String>,
}

/// A transport over scripted hosts: no network. It accepts any non-empty password except
/// "wrong", and keeps none.
#[derive(Debug, Default, Clone)]
pub struct FakeSshTransport {
    state: Arc<Mutex<FakeState>>,
}

impl FakeSshTransport {
    pub fn with_host(self, name: &str, host: FakeHost) -> Self {
        self.lock().hosts.insert(name.to_owned(), host);
        self
    }

    /// A key this device already trusts for `host` on `port`.
    pub fn knowing(self, host: &str, port: u16, fingerprint: &str) -> Self {
        let id = HostId {
            host: host.to_owned(),
            port,
        };
        self.lock().known.insert(id, fingerprint.to_owned());
        self
    }

    pub fn known(&self, id: &HostId) -> Option<String> {
        self.lock().known.get(id).cloned()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, FakeState> {
        self.state.lock().expect("fake ssh state")
    }
}

impl SshTransport for FakeSshTransport {
    type Connection = FakeConnection;

    async fn connect(
        &self,
        target: &Target,
        policy: HostKeyPolicy,
    ) -> Result<FakeConnection, SshError> {
        let mut state = self.lock();
        let host = state
            .hosts
            .get(&target.host)
            .cloned()
            .ok_or_else(|| SshError::Unreachable(target.host.clone()))?;
        let id = target.host_id();
        let previous = state.known.get(&id).cloned();
        match (policy, previous) {
            (_, Some(known)) if known == host.fingerprint => {}
            (HostKeyPolicy::Trust { fingerprint }, _) if fingerprint == host.fingerprint => {
                state.known.insert(id, fingerprint);
            }
            (_, Some(previous)) => {
                return Err(SshError::HostKey(HostKeyCheck::Changed {
                    fingerprint: host.fingerprint,
                    previous,
                }));
            }
            (_, None) => {
                return Err(SshError::HostKey(HostKeyCheck::New {
                    fingerprint: host.fingerprint,
                }));
            }
        }
        Ok(FakeConnection {
            state: Arc::clone(&self.state),
            host: target.host.clone(),
            authenticated: false,
        })
    }
}

/// A fake connection: runs rlx's commands against the scripted host.
#[derive(Debug)]
pub struct FakeConnection {
    state: Arc<Mutex<FakeState>>,
    host: String,
    authenticated: bool,
}

/// A fake direct-streamlocal channel: where it leads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FakeStream {
    pub host: String,
    pub socket: String,
}

impl FakeConnection {
    fn host(&self) -> FakeHost {
        self.state.lock().expect("fake ssh state").hosts[&self.host].clone()
    }

    fn set_found(&self, found: Found) {
        if let Some(host) = self
            .state
            .lock()
            .expect("fake ssh state")
            .hosts
            .get_mut(&self.host)
        {
            host.found = Some(found);
        }
    }

    fn signed_in(&self) -> Result<FakeHost, SshError> {
        if self.authenticated {
            Ok(self.host())
        } else {
            Err(SshError::NotAuthenticated)
        }
    }
}

fn progress_lines(on_line: &mut (dyn FnMut(&str) + Send), steps: &[u8]) {
    for pct in steps {
        on_line(&format!("{{\"progress\": {pct}}}"));
    }
}

impl Connection for FakeConnection {
    type Stream = FakeStream;

    async fn authenticate(&mut self, password: Option<&Secret>) -> Result<Auth, SshError> {
        let auth = match (self.host().keyless, password.map(Secret::expose)) {
            (Some(auth), _) => auth,
            (None, None) => return Err(SshError::NeedsPassword),
            (None, Some(p)) if p.is_empty() || p == "wrong" => return Err(SshError::Denied),
            (None, Some(_)) => Auth::Password,
        };
        self.authenticated = true;
        Ok(auth)
    }

    async fn exec(
        &mut self,
        command: &str,
        on_line: &mut (dyn FnMut(&str) + Send),
    ) -> Result<ExecOutput, SshError> {
        let host = self.signed_in()?;
        let ok = |stdout: String| ExecOutput {
            status: Some(0),
            stdout,
        };
        match (command, host.found) {
            (_, None) => Ok(ExecOutput {
                status: Some(NOT_FOUND),
                stdout: String::new(),
            }),
            (commands::DETECT, Some(found)) => Ok(ok(fake_where(&found))),
            (commands::START, Some(mut found)) => {
                progress_lines(on_line, &[25, 50, 75, 100]);
                found.running = true;
                self.set_found(found);
                Ok(ok(String::new()))
            }
            (commands::UPGRADE, Some(_)) => {
                progress_lines(on_line, &[20, 40, 60, 80, 100]);
                self.set_found(host.upgrade_to);
                Ok(ok(String::new()))
            }
            (other, _) => Err(SshError::Protocol(format!("the fake can't run `{other}`"))),
        }
    }

    async fn open_streamlocal(&mut self, socket: &str) -> Result<FakeStream, SshError> {
        self.signed_in()?;
        Ok(FakeStream {
            host: self.host.clone(),
            socket: socket.to_owned(),
        })
    }

    async fn close(self) -> Result<(), SshError> {
        Ok(())
    }
}

fn fake_where(found: &Found) -> String {
    let protocol = found
        .protocol
        .map(|p| serde_json::json!({ "min": p.min, "max": p.max }));
    serde_json::json!({
        "installed": found.installed,
        "version": found.version,
        "running": found.running,
        "protocol": protocol,
        "socket": found.socket,
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    /// The fake's futures never wait, so polling once finishes them.
    fn run<F: Future>(future: F) -> F::Output {
        let mut future = pin!(future);
        match future
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        {
            Poll::Ready(value) => value,
            Poll::Pending => panic!("the fake transport never waits"),
        }
    }

    const SOCKET: &str = "/run/user/1000/rlx/rlxd.sock";
    const KEY: &str = "SHA256:fake";

    fn target(host: &str, port: u16) -> Target {
        Target {
            host: host.into(),
            port,
            username: "sam".into(),
        }
    }

    fn found(version: &str, protocol: (u32, u32), running: bool) -> Found {
        Found {
            installed: true,
            version: version.into(),
            running,
            protocol: Some(ProtocolRange {
                min: protocol.0,
                max: protocol.1,
            }),
            socket: SOCKET.into(),
        }
    }

    fn host(keyless: Option<Auth>, found: Option<Found>) -> FakeHost {
        FakeHost {
            fingerprint: KEY.into(),
            keyless,
            found,
            upgrade_to: self::found("0.10.3", (1, 1), true),
        }
    }

    fn signed_in(ssh: &FakeSshTransport, name: &str) -> RemoteRlx<FakeConnection> {
        let mut conn = run(ssh.connect(&target(name, 22), HostKeyPolicy::KnownOnly)).unwrap();
        run(conn.authenticate(None)).unwrap();
        RemoteRlx::new(conn)
    }

    #[test]
    fn classifies_the_four_outcomes_and_negotiates_the_newest_shared_protocol() {
        assert_eq!(
            classify(Some(&found("0.10.3", (0, 1), true))),
            Detect::Supported {
                version: "0.10.3".into(),
                protocol: 1,
                socket: SOCKET.into()
            }
        );
        assert_eq!(
            classify(Some(&found("0.9.2", (0, 0), true))),
            Detect::Unsupported {
                version: "0.9.2".into()
            }
        );
        assert_eq!(
            classify(Some(&found("0.10.3", (1, 1), false))),
            Detect::Stopped {
                version: "0.10.3".into()
            }
        );
        assert_eq!(classify(None), Detect::NotFound);
        assert_eq!(negotiate(ProtocolRange { min: 1, max: 9 }), Some(1));
        assert_eq!(negotiate(ProtocolRange { min: 2, max: 3 }), None);
    }

    #[test]
    fn a_new_host_key_fails_the_handshake_until_the_owner_trusts_exactly_it() {
        let ssh = FakeSshTransport::default().with_host("devbox", host(Some(Auth::Agent), None));
        let t = target("devbox", 22);
        let new = SshError::HostKey(HostKeyCheck::New {
            fingerprint: KEY.into(),
        });
        assert_eq!(
            run(ssh.connect(&t, HostKeyPolicy::KnownOnly)).err(),
            Some(new.clone())
        );
        let other = HostKeyPolicy::Trust {
            fingerprint: "SHA256:other".into(),
        };
        assert_eq!(run(ssh.connect(&t, other)).err(), Some(new));
        let trust = HostKeyPolicy::Trust {
            fingerprint: KEY.into(),
        };
        assert!(run(ssh.connect(&t, trust)).is_ok());
        assert!(run(ssh.connect(&t, HostKeyPolicy::KnownOnly)).is_ok());
    }

    #[test]
    fn trust_is_keyed_by_host_and_port() {
        let ssh = FakeSshTransport::default()
            .with_host("devbox", host(Some(Auth::Agent), None))
            .knowing("devbox", 22, KEY);
        assert!(run(ssh.connect(&target("devbox", 22), HostKeyPolicy::KnownOnly)).is_ok());
        let on_2222 = run(ssh.connect(&target("devbox", 2222), HostKeyPolicy::KnownOnly));
        assert!(matches!(
            on_2222,
            Err(SshError::HostKey(HostKeyCheck::New { .. }))
        ));
        assert_eq!(
            target("devbox", 2222).host_id().to_string(),
            "[devbox]:2222"
        );
        assert_eq!(target("devbox", 22).host_id().to_string(), "devbox");
        assert_eq!(ssh.known(&target("devbox", 2222).host_id()), None);
    }

    #[test]
    fn a_changed_host_key_is_reported_with_the_previous_one() {
        let ssh = FakeSshTransport::default()
            .with_host("devbox", host(Some(Auth::Key), None))
            .knowing("devbox", 22, "SHA256:old");
        assert_eq!(
            run(ssh.connect(&target("devbox", 22), HostKeyPolicy::KnownOnly)).err(),
            Some(SshError::HostKey(HostKeyCheck::Changed {
                fingerprint: KEY.into(),
                previous: "SHA256:old".into()
            }))
        );
    }

    #[test]
    fn the_password_is_the_fallback_and_the_connection_keeps_none() {
        let ssh = FakeSshTransport::default()
            .with_host("pw", host(None, Some(found("0.10.3", (1, 1), true))))
            .knowing("pw", 22, KEY);
        let mut conn = run(ssh.connect(&target("pw", 22), HostKeyPolicy::KnownOnly)).unwrap();
        assert_eq!(
            run(conn.exec(commands::DETECT, &mut |_| {})).err(),
            Some(SshError::NotAuthenticated)
        );
        assert_eq!(run(conn.authenticate(None)), Err(SshError::NeedsPassword));
        let wrong = Secret::new("wrong".into());
        assert_eq!(run(conn.authenticate(Some(&wrong))), Err(SshError::Denied));
        let right = Secret::new("correct horse".into());
        assert_eq!(run(conn.authenticate(Some(&right))), Ok(Auth::Password));
        drop(right);
        assert!(!format!("{conn:?} {ssh:?}").contains("correct horse"));
    }

    #[test]
    fn remote_rlx_detects_starts_and_upgrades_over_the_connection() {
        let ssh = FakeSshTransport::default()
            .with_host(
                "sleepy",
                host(Some(Auth::Config), Some(found("0.10.3", (1, 1), false))),
            )
            .with_host(
                "legacy",
                host(Some(Auth::Key), Some(found("0.9.2", (0, 0), true))),
            )
            .with_host("bare", host(Some(Auth::Agent), None))
            .knowing("sleepy", 22, KEY)
            .knowing("legacy", 22, KEY)
            .knowing("bare", 22, KEY);

        let mut sleepy = signed_in(&ssh, "sleepy");
        assert!(matches!(run(sleepy.detect()), Ok(Detect::Stopped { .. })));
        let mut seen = Vec::new();
        run(sleepy.start(&mut |pct| seen.push(pct))).unwrap();
        assert_eq!(seen, [25, 50, 75, 100]);
        let Ok(Detect::Supported { socket, .. }) = run(sleepy.detect()) else {
            panic!("sleepy runs after start");
        };
        assert_eq!(
            run(sleepy.open_rlxd(&socket)),
            Ok(FakeStream {
                host: "sleepy".into(),
                socket: SOCKET.into()
            })
        );
        run(sleepy.close()).unwrap();

        let mut legacy = signed_in(&ssh, "legacy");
        assert!(matches!(
            run(legacy.detect()),
            Ok(Detect::Unsupported { .. })
        ));
        run(legacy.upgrade(&mut |_| {})).unwrap();
        assert!(matches!(run(legacy.detect()), Ok(Detect::Supported { .. })));

        assert_eq!(run(signed_in(&ssh, "bare").detect()), Ok(Detect::NotFound));
    }
}
