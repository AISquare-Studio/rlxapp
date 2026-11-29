//! SSH sessions (owner brief, remote and multi-device §3): the interface the app's SSH
//! transport implements, and a fake of it.
//!
//! The real transport speaks SSH itself (russh), so Windows needs no OpenSSH, and reaches the
//! host's rlxd socket over a direct-streamlocal channel, as VS Code Remote-SSH does; nothing is
//! exposed on a TCP port. It needs rlxd (rlx 0.10.3), so it isn't here yet. Until then the UI
//! runs on the TypeScript fake behind the FakeEngine (src/core/fake/FakeSsh.ts), which mirrors
//! these types and the supported protocol range (a test keeps the two ranges equal).

use std::collections::HashMap;
use std::ops::RangeInclusive;
use std::sync::Mutex;

/// The rlxd protocol versions this app speaks, negotiated in rlxd's `hello {protocol_version}`.
/// A range, so slightly older hosts keep working; a release that drops one shows case 2
/// ("isn't supported") for it. Shown in About (src/core/sessions.ts mirrors it).
pub const SUPPORTED_PROTOCOLS: RangeInclusive<u32> = 1..=1;

/// The port when the owner doesn't name one.
pub const DEFAULT_PORT: u16 = 22;

/// Where to connect. Never holds a password.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Target {
    pub host: String,
    pub port: u16,
    pub username: String,
}

/// The host's key, checked against known_hosts. A new or changed key needs the owner's confirm
/// (trust on first use, as ssh does).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKey {
    Known,
    New {
        fingerprint: String,
    },
    Changed {
        fingerprint: String,
        previous: String,
    },
}

/// How a connection authenticated. ssh-agent, ~/.ssh keys and ~/.ssh/config Host entries are
/// tried first; the password is the fallback.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Auth {
    Agent,
    Key,
    Config,
    Password,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SshError {
    /// No agent, key or config entry worked and no password was given: ask for one.
    NeedsPassword,
    /// The password was wrong.
    Denied,
    /// The owner hasn't trusted the host's key.
    UntrustedHostKey,
    Unreachable(String),
}

/// What runs on the host, as the detect command reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub version: String,
    pub protocol: u32,
    pub running: bool,
}

/// The four outcomes of connecting (owner brief §3), each with its own UI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Detect {
    /// 1. rlx runs and speaks a supported protocol: connect and show everything.
    Supported { version: String, protocol: u32 },
    /// 2. rlx runs but its protocol is out of range: "This rlx (vX) isn't supported. Upgrade
    ///    rlx on the host.", with "Upgrade on host" behind a confirm.
    Unsupported { version: String, protocol: u32 },
    /// 3. rlx is installed but not running: start it, with progress and no error.
    Stopped { version: String },
    /// 4. No rlx: "No active rlx instances found on <host>."
    NotFound,
}

/// Classifies what the host reported.
pub fn classify(found: Option<&Found>) -> Detect {
    match found {
        None => Detect::NotFound,
        Some(f) if !f.running => Detect::Stopped {
            version: f.version.clone(),
        },
        Some(f) if SUPPORTED_PROTOCOLS.contains(&f.protocol) => Detect::Supported {
            version: f.version.clone(),
            protocol: f.protocol,
        },
        Some(f) => Detect::Unsupported {
            version: f.version.clone(),
            protocol: f.protocol,
        },
    }
}

/// The app's SSH transport. Every call runs inside one authenticated session per target.
pub trait SshTransport {
    /// The host's key against known_hosts.
    fn host_key(&self, target: &Target) -> Result<HostKey, SshError>;
    /// The owner confirmed a new or changed key: known_hosts records it.
    fn trust_host_key(&self, target: &Target, fingerprint: &str) -> Result<(), SshError>;
    /// Tries ssh-agent, ~/.ssh keys and ~/.ssh/config first, then `password` if given. The
    /// password is borrowed for this call only: an implementation never keeps or writes it.
    fn authenticate(&self, target: &Target, password: Option<&str>) -> Result<Auth, SshError>;
    /// What rlx is on the host: installed, its version and protocol, running.
    fn detect(&self, target: &Target) -> Result<Detect, SshError>;
    /// Case 3: starts rlxd (and what the session needs) over the session.
    fn start(&self, target: &Target, progress: &mut dyn FnMut(u8)) -> Result<(), SshError>;
    /// Case 2's "Upgrade on host", after the owner's confirm: `rlx upgrade` over the session.
    fn upgrade(&self, target: &Target, progress: &mut dyn FnMut(u8)) -> Result<(), SshError>;
}

/// One scripted host of the fake.
#[derive(Debug, Clone)]
pub struct FakeHost {
    pub key: String,
    /// Authenticates without a password (agent, key or config), or None: password only.
    pub keyless: Option<Auth>,
    pub found: Option<Found>,
    /// What `rlx upgrade` installs.
    pub upgrade_to: Found,
}

/// A transport over scripted hosts: no network. It accepts any non-empty password except
/// "wrong", and keeps none.
#[derive(Debug, Default)]
pub struct FakeSshTransport {
    hosts: Mutex<HashMap<String, FakeHost>>,
    known: Mutex<HashMap<String, String>>,
    /// Targets that authenticated, so later calls run inside a session.
    sessions: Mutex<Vec<Target>>,
}

impl FakeSshTransport {
    pub fn with_host(self, name: &str, host: FakeHost) -> Self {
        self.hosts
            .lock()
            .expect("hosts")
            .insert(name.to_owned(), host);
        self
    }

    pub fn knowing(self, name: &str, key: &str) -> Self {
        self.known
            .lock()
            .expect("known")
            .insert(name.to_owned(), key.to_owned());
        self
    }

    fn host(&self, target: &Target) -> Result<FakeHost, SshError> {
        self.hosts
            .lock()
            .expect("hosts")
            .get(&target.host)
            .cloned()
            .ok_or_else(|| SshError::Unreachable(target.host.clone()))
    }

    fn in_session(&self, target: &Target) -> Result<FakeHost, SshError> {
        if !self.sessions.lock().expect("sessions").contains(target) {
            return Err(SshError::NeedsPassword);
        }
        self.host(target)
    }

    fn set_found(&self, target: &Target, found: Found) {
        if let Some(host) = self.hosts.lock().expect("hosts").get_mut(&target.host) {
            host.found = Some(found);
        }
    }
}

impl SshTransport for FakeSshTransport {
    fn host_key(&self, target: &Target) -> Result<HostKey, SshError> {
        let key = self.host(target)?.key;
        Ok(match self.known.lock().expect("known").get(&target.host) {
            Some(known) if *known == key => HostKey::Known,
            Some(previous) => HostKey::Changed {
                fingerprint: key,
                previous: previous.clone(),
            },
            None => HostKey::New { fingerprint: key },
        })
    }

    fn trust_host_key(&self, target: &Target, fingerprint: &str) -> Result<(), SshError> {
        self.host(target)?;
        self.known
            .lock()
            .expect("known")
            .insert(target.host.clone(), fingerprint.to_owned());
        Ok(())
    }

    fn authenticate(&self, target: &Target, password: Option<&str>) -> Result<Auth, SshError> {
        if self.host_key(target)? != HostKey::Known {
            return Err(SshError::UntrustedHostKey);
        }
        let host = self.host(target)?;
        let auth = match (host.keyless, password) {
            (Some(auth), _) => auth,
            (None, None) => return Err(SshError::NeedsPassword),
            (None, Some(p)) if p.is_empty() || p == "wrong" => return Err(SshError::Denied),
            (None, Some(_)) => Auth::Password,
        };
        self.sessions.lock().expect("sessions").push(target.clone());
        Ok(auth)
    }

    fn detect(&self, target: &Target) -> Result<Detect, SshError> {
        Ok(classify(self.in_session(target)?.found.as_ref()))
    }

    fn start(&self, target: &Target, progress: &mut dyn FnMut(u8)) -> Result<(), SshError> {
        let host = self.in_session(target)?;
        let mut found = host
            .found
            .ok_or(SshError::Unreachable(target.host.clone()))?;
        for pct in [25, 50, 75, 100] {
            progress(pct);
        }
        found.running = true;
        self.set_found(target, found);
        Ok(())
    }

    fn upgrade(&self, target: &Target, progress: &mut dyn FnMut(u8)) -> Result<(), SshError> {
        let host = self.in_session(target)?;
        for pct in [20, 40, 60, 80, 100] {
            progress(pct);
        }
        self.set_found(target, host.upgrade_to);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(host: &str) -> Target {
        Target {
            host: host.into(),
            port: DEFAULT_PORT,
            username: "sam".into(),
        }
    }

    fn found(version: &str, protocol: u32, running: bool) -> Found {
        Found {
            version: version.into(),
            protocol,
            running,
        }
    }

    fn host(keyless: Option<Auth>, found: Option<Found>) -> FakeHost {
        FakeHost {
            key: "SHA256:fake".into(),
            keyless,
            found,
            upgrade_to: Found {
                version: "0.10.3".into(),
                protocol: 1,
                running: true,
            },
        }
    }

    #[test]
    fn classifies_the_four_outcomes() {
        assert_eq!(
            classify(Some(&found("0.10.3", 1, true))),
            Detect::Supported {
                version: "0.10.3".into(),
                protocol: 1
            }
        );
        assert_eq!(
            classify(Some(&found("0.9.2", 0, true))),
            Detect::Unsupported {
                version: "0.9.2".into(),
                protocol: 0
            }
        );
        assert_eq!(
            classify(Some(&found("0.10.3", 1, false))),
            Detect::Stopped {
                version: "0.10.3".into()
            }
        );
        assert_eq!(classify(None), Detect::NotFound);
    }

    #[test]
    fn a_new_host_key_needs_trust_before_anything_authenticates() {
        let ssh = FakeSshTransport::default().with_host("devbox", host(Some(Auth::Agent), None));
        let t = target("devbox");
        assert_eq!(
            ssh.host_key(&t),
            Ok(HostKey::New {
                fingerprint: "SHA256:fake".into()
            })
        );
        assert_eq!(ssh.authenticate(&t, None), Err(SshError::UntrustedHostKey));
        ssh.trust_host_key(&t, "SHA256:fake").unwrap();
        assert_eq!(ssh.host_key(&t), Ok(HostKey::Known));
        assert_eq!(ssh.authenticate(&t, None), Ok(Auth::Agent));
    }

    #[test]
    fn a_changed_host_key_is_reported_with_the_previous_one() {
        let ssh = FakeSshTransport::default()
            .with_host("devbox", host(Some(Auth::Key), None))
            .knowing("devbox", "SHA256:old");
        assert_eq!(
            ssh.host_key(&target("devbox")),
            Ok(HostKey::Changed {
                fingerprint: "SHA256:fake".into(),
                previous: "SHA256:old".into()
            })
        );
    }

    #[test]
    fn the_password_is_the_fallback_and_is_never_kept() {
        let ssh = FakeSshTransport::default()
            .with_host("pw", host(None, Some(found("0.10.3", 1, true))))
            .knowing("pw", "SHA256:fake");
        let t = target("pw");
        assert_eq!(ssh.authenticate(&t, None), Err(SshError::NeedsPassword));
        assert_eq!(ssh.authenticate(&t, Some("wrong")), Err(SshError::Denied));
        assert_eq!(
            ssh.authenticate(&t, Some("correct horse")),
            Ok(Auth::Password)
        );
        assert!(!format!("{ssh:?}").contains("correct horse"));
    }

    #[test]
    fn starts_a_stopped_rlx_and_upgrades_an_unsupported_one() {
        let ssh = FakeSshTransport::default()
            .with_host(
                "sleepy",
                host(Some(Auth::Config), Some(found("0.10.3", 1, false))),
            )
            .with_host(
                "legacy",
                host(Some(Auth::Key), Some(found("0.9.2", 0, true))),
            )
            .knowing("sleepy", "SHA256:fake")
            .knowing("legacy", "SHA256:fake");
        for name in ["sleepy", "legacy"] {
            let t = target(name);
            assert_eq!(
                ssh.detect(&t),
                Err(SshError::NeedsPassword),
                "{name}: no session yet"
            );
            ssh.authenticate(&t, None).unwrap();
        }
        let mut seen = Vec::new();
        ssh.start(&target("sleepy"), &mut |pct| seen.push(pct))
            .unwrap();
        assert_eq!(seen.last(), Some(&100));
        assert!(matches!(
            ssh.detect(&target("sleepy")),
            Ok(Detect::Supported { .. })
        ));
        assert!(matches!(
            ssh.detect(&target("legacy")),
            Ok(Detect::Unsupported { .. })
        ));
        ssh.upgrade(&target("legacy"), &mut |_| {}).unwrap();
        assert!(matches!(
            ssh.detect(&target("legacy")),
            Ok(Detect::Supported { .. })
        ));
    }
}
