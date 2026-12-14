/**
 * SSH sessions (owner brief §3): Saved profiles and Recent sessions to pick from, the New SSH
 * session form, and each step of connecting: the host-key confirm (new or changed key), the
 * password (asked every time, never stored, Enter connects) and the four outcomes.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { DEFAULT_SSH_PORT, knownHostsId, sshAddress, type ConnectState, type RecentSession, type SshProfile, type SshTarget } from "../core/sessions.ts";
import { MoreMenu } from "../ui/MoreMenu.tsx";
import { Modal } from "../ui/Modal.tsx";
import { useSessions } from "./useSessions.ts";

type Step<K extends ConnectState["step"]> = Extract<ConnectState, { step: K }>;

export function SshDialog({ onClose }: { onClose: () => void }) {
  const found = useSessions();
  if (!found) return null;
  const { sessions, snapshot } = found;
  const c = snapshot.connect;
  const close = () => {
    void sessions.cancelConnect();
    onClose();
  };
  const back = () => void sessions.cancelConnect();

  switch (c.step) {
    case "idle":
      return <SshHome onClose={close} />;
    case "checking":
    case "detecting":
      return <Working title="Connecting" label={`Connecting to ${c.label}…`} onCancel={back} />;
    case "starting":
      return <Working title="Starting rlx" label={`Starting rlx on ${c.target.host}…`} pct={c.pct} onCancel={back} />;
    case "upgrading":
      return <Working title="Upgrading rlx" label={`Upgrading rlx on ${c.target.host}…`} pct={c.pct} onCancel={back} />;
    case "host-key":
      return <HostKey step={c} onCancel={back} onTrust={() => void sessions.acceptHostKey()} />;
    case "password":
      // Keyed by retry: a wrong password opens a fresh, focused prompt.
      return <Password key={String(c.retry)} step={c} onCancel={back} onSubmit={(password) => void sessions.submitPassword(password)} />;
    case "unsupported":
      return <Unsupported step={c} onClose={back} onUpgrade={() => void sessions.upgradeOnHost()} />;
    case "not-found":
      return (
        <Outcome title="No rlx found" onClose={back}>
          <p className="error-text" role="alert">
            No active rlx instances found on {c.target.host}.
          </p>
        </Outcome>
      );
    case "failed":
      return (
        <Outcome title="Couldn't connect" onClose={back}>
          <p className="error-text" role="alert">
            {c.message}
          </p>
        </Outcome>
      );
  }
}

const sameTarget = (a: SshTarget, b: SshTarget) => a.host === b.host && a.port === b.port && a.username === b.username;

/**
 * Saved profiles, recent sessions, and the form for a new one. With anything to pick from, the
 * form waits behind "New connection…" and then shows on its own, with Back (calm: one thing at
 * a time, and Connect stays on screen in a 960x640 window). Recent lists only what isn't saved
 * (by user@host:port), so no host shows twice.
 */
function SshHome({ onClose }: { onClose: () => void }) {
  const found = useSessions();
  const formId = useId();
  const profiles = found?.snapshot.profiles ?? [];
  const recent = (found?.snapshot.recent ?? []).filter((r) => !profiles.some((p) => sameTarget(p, r)));
  const hasLists = profiles.length > 0 || recent.length > 0;
  const [formOpen, setFormOpen] = useState(!hasLists);
  const [host, setHost] = useState("");
  const [port, setPort] = useState(String(DEFAULT_SSH_PORT));
  const [username, setUsername] = useState("");
  const [save, setSave] = useState(true);
  const [name, setName] = useState("");
  const body = useRef<HTMLDivElement>(null);
  // After the dialog's own focus (its first control): Host when the form shows, else the first
  // saved or recent session.
  useEffect(() => {
    body.current?.querySelector<HTMLElement>(formOpen ? ".ssh__host input" : ".ssh__pick")?.focus();
  }, [formOpen]);
  if (!found) return null;
  const { sessions } = found;
  const portNumber = Number(port);
  const valid = host.trim() !== "" && username.trim() !== "" && Number.isInteger(portNumber) && portNumber > 0 && portNumber < 65536;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    void sessions.connect({ host, port: portNumber, username }, { saveAs: save ? { name } : null });
  };

  return (
    <Modal
      title="SSH session"
      onClose={onClose}
      footer={
        <>
          {formOpen && hasLists ? (
            <button type="button" className="button" onClick={() => setFormOpen(false)}>
              Back
            </button>
          ) : (
            <button type="button" className="button" onClick={onClose}>
              Cancel
            </button>
          )}
          {formOpen ? (
            <button type="submit" form={formId} className="button button--primary" disabled={!valid}>
              Connect
            </button>
          ) : null}
        </>
      }
    >
      <div className="ssh" ref={body}>
        {profiles.length && !formOpen ? (
          <SessionList title="Saved">
            {profiles.map((p) => (
              <ProfileRow
                key={p.id}
                profile={p}
                onPick={() => void sessions.connect(p, { label: p.name })}
                onForget={() => void sessions.forgetProfile(p.id)}
              />
            ))}
          </SessionList>
        ) : null}
        {recent.length && !formOpen ? (
          <SessionList title="Recent">
            {recent.map((r) => (
              <RecentRow key={`${r.username}@${r.host}:${r.port}`} recent={r} onPick={() => void sessions.connect(r, { label: r.label })} />
            ))}
          </SessionList>
        ) : null}
        {formOpen ? null : (
          <button type="button" className="button ssh__new" onClick={() => setFormOpen(true)}>
            New connection…
          </button>
        )}
        {formOpen ? (
          <form id={formId} className="ssh__form" aria-label="New SSH session" onSubmit={submit}>
            {hasLists ? <h3 className="ssh__heading">New connection</h3> : null}
            <div className="ssh__row">
              <label className="field ssh__host">
                <span>Host</span>
                <input value={host} onChange={(e) => setHost(e.target.value)} autoComplete="off" spellCheck={false} placeholder="hostname" />
              </label>
              <label className="field ssh__port">
                <span>Port</span>
                <input value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" autoComplete="off" />
              </label>
            </div>
            <label className="field">
              <span>Username</span>
              <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" spellCheck={false} />
            </label>
            <label className="check">
              <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
              Save as profile
            </label>
            {save ? (
              <label className="field">
                <span>
                  Profile name <span className="muted">(optional)</span>
                </span>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  autoComplete="off"
                  placeholder={host && username ? sshAddress({ host, port: portNumber, username }) : ""}
                />
              </label>
            ) : null}
          </form>
        ) : null}
      </div>
    </Modal>
  );
}

function SessionList({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="ssh__list" aria-labelledby={id}>
      <h3 className="ssh__heading" id={id}>
        {title}
      </h3>
      <ul className="ssh__items">{children}</ul>
    </section>
  );
}

function ProfileRow({ profile, onPick, onForget }: { profile: SshProfile; onPick: () => void; onForget: () => void }) {
  const detail = useId();
  const address = sshAddress(profile);
  // The address is secondary: revealed on hover and focus, and only when the name isn't it.
  const named = profile.name !== address;
  return (
    <li className="ssh__item">
      <button type="button" className="ssh__pick reveal-host" aria-describedby={named ? detail : undefined} onClick={onPick}>
        <span>{profile.name}</span>
        {named ? (
          <span className="muted reveal" id={detail}>
            {address}
          </span>
        ) : null}
      </button>
      <MoreMenu label={`More actions for ${profile.name}`} items={[{ label: "Forget", onSelect: onForget }]} />
    </li>
  );
}

function RecentRow({ recent, onPick }: { recent: RecentSession; onPick: () => void }) {
  const detail = useId();
  const address = sshAddress(recent);
  const when = new Date(recent.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  return (
    <li className="ssh__item">
      <button type="button" className="ssh__pick reveal-host" aria-describedby={detail} onClick={onPick}>
        <span>{recent.label}</span>
        <span className="muted reveal" id={detail}>
          {recent.label === address ? when : `${address} · ${when}`}
        </span>
      </button>
    </li>
  );
}

/** A step that takes a moment: connecting, starting or upgrading rlx. No error styling. */
function Working({ title, label, pct, onCancel }: { title: string; label: string; pct?: number; onCancel: () => void }) {
  return (
    <Modal
      title={title}
      onClose={onCancel}
      dismissOnBackdrop={false}
      footer={
        <button type="button" className="button" onClick={onCancel}>
          Cancel
        </button>
      }
    >
      <div className="ssh__working" role="status">
        <p>{label}</p>
        <div
          className={`progress${pct === undefined ? "" : " progress--determinate"}`}
          role="progressbar"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
        >
          <div className="progress__bar" style={pct === undefined ? undefined : { width: `${pct}%` }} />
        </div>
      </div>
    </Modal>
  );
}

function HostKey({ step, onCancel, onTrust }: { step: Step<"host-key">; onCancel: () => void; onTrust: () => void }) {
  const changed = step.check.kind === "changed";
  return (
    <Modal
      title={changed ? "Host key changed" : "New host"}
      tone={changed ? "danger" : "default"}
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="button" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className={`button ${changed ? "button--danger" : "button--primary"}`} onClick={onTrust}>
            {changed ? "Trust the new key" : "Trust and connect"}
          </button>
        </>
      }
    >
      <div className="ssh__hostkey">
        {step.check.kind === "changed" ? (
          <>
            <p role="alert">
              The key for <strong>{knownHostsId(step.target)}</strong> has changed since you last connected. Someone may be intercepting the connection. Continue only if
              you know the key changed.
            </p>
            <p className="muted">New key</p>
            <code className="fingerprint">{step.check.fingerprint}</code>
            <details className="ssh__details">
              <summary>Previous key</summary>
              <code className="fingerprint">{step.check.previous}</code>
            </details>
          </>
        ) : (
          <>
            <p>
              This is your first connection to <strong>{knownHostsId(step.target)}</strong>. Check that its key matches:
            </p>
            <code className="fingerprint">{step.check.fingerprint}</code>
          </>
        )}
      </div>
    </Modal>
  );
}

function Password({ step, onCancel, onSubmit }: { step: Step<"password">; onCancel: () => void; onSubmit: (password: string) => void }) {
  const formId = useId();
  const [password, setPassword] = useState("");
  const input = useRef<HTMLInputElement>(null);
  // Type, then Enter connects: the field has focus as soon as the prompt opens.
  useEffect(() => {
    input.current?.focus();
  }, []);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!password) return;
    onSubmit(password);
    setPassword("");
  };
  return (
    <Modal
      title="Password"
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="button" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" form={formId} className="button button--primary" disabled={!password}>
            Connect
          </button>
        </>
      }
    >
      <form id={formId} className="ssh__form" onSubmit={submit}>
        <label className="field">
          <span>
            Password for <strong>{sshAddress(step.target)}</strong>
          </span>
          <input
            ref={input}
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="off"
            aria-describedby={`${formId}-note`}
          />
        </label>
        {step.retry ? (
          <p className="error-text" role="alert">
            That password didn't work. Try again.
          </p>
        ) : null}
        <p className="muted" id={`${formId}-note`}>
          rlx never saves it.
        </p>
      </form>
    </Modal>
  );
}

function Unsupported({ step, onClose, onUpgrade }: { step: Step<"unsupported">; onClose: () => void; onUpgrade: () => void }) {
  const [confirming, setConfirming] = useState(false);
  if (confirming) {
    return (
      <Modal
        title="Upgrade rlx on the host?"
        tone="warning"
        onClose={() => setConfirming(false)}
        footer={
          <>
            <button type="button" className="button" onClick={() => setConfirming(false)}>
              Cancel
            </button>
            <button type="button" className="button button--warning" onClick={onUpgrade}>
              Upgrade
            </button>
          </>
        }
      >
        <p>
          This runs <code>rlx upgrade</code> on <strong>{step.target.host}</strong> over this connection. rlx restarts there, and its agents pause until it's
          back.
        </p>
      </Modal>
    );
  }
  return (
    <Outcome
      title="rlx needs an upgrade"
      onClose={onClose}
      action={
        <button type="button" className="button button--primary" onClick={() => setConfirming(true)}>
          Upgrade on host
        </button>
      }
    >
      <p className="error-text" role="alert">
        This rlx (v{step.version}) isn't supported. Upgrade rlx on the host.
      </p>
    </Outcome>
  );
}

function Outcome({ title, onClose, action, children }: { title: string; onClose: () => void; action?: ReactNode; children: ReactNode }) {
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="button" onClick={onClose}>
            Close
          </button>
          {action}
        </>
      }
    >
      {children}
    </Modal>
  );
}
