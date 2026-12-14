/**
 * Sessions (owner brief, remote and multi-device §3-4): which host's rlx this window shows.
 * Local is this device's rlx; an SSH session is a host's, reached by the app's own SSH client.
 *
 * Each host is one `HostServices` (its engine and a core over the host's store), so the host's
 * settings (the theme and the Dashboard) follow the session. This device's settings,
 * SSH profiles and recent sessions stay in the window's `DeviceStore` and survive every switch.
 *
 * `SessionController` is the core's session part: state in a snapshot, Promise mutators. The
 * transport is an interface: the real one is the Rust core's `SshTransport` (src-tauri/src/
 * session.rs: russh, a direct-streamlocal channel to rlxd's socket); until rlxd ships, the
 * composition root hands it the fake (./fake/FakeSsh.ts). Nothing here touches the network.
 */
import type { DemoControls } from "../engine/demo.ts";
import type { Engine, Unsubscribe } from "../engine/types.ts";
import type { FleetBackend } from "../fleet/types.ts";
import type { DeviceStore } from "./device.ts";
import type { Core } from "./types.ts";

export const DEFAULT_SSH_PORT = 22;

/**
 * The rlxd protocol versions this app speaks (rlxd's `hello {protocol_version}`). A range, so
 * slightly older hosts keep working. Mirrors SUPPORTED_PROTOCOLS in src-tauri/src/session.rs.
 */
export const SUPPORTED_PROTOCOLS = { min: 1, max: 1 } as const;

export function supportsProtocol(protocol: number): boolean {
  return protocol >= SUPPORTED_PROTOCOLS.min && protocol <= SUPPORTED_PROTOCOLS.max;
}

/** "rlx protocol 1", or "rlx protocols 1 to 2". */
export function protocolRangeLabel(): string {
  const { min, max } = SUPPORTED_PROTOCOLS;
  return min === max ? `rlx protocol ${min}` : `rlx protocols ${min} to ${max}`;
}

export interface SshTarget {
  host: string;
  port: number;
  username: string;
}

export type SessionTarget = { kind: "local" } | ({ kind: "ssh" } & SshTarget);

export const LOCAL: SessionTarget = { kind: "local" };

/** A saved SSH connection. It never holds a password: the app asks every time. */
export interface SshProfile extends SshTarget {
  id: string;
  name: string;
}

export interface RecentSession extends SshTarget {
  /** The profile's name when it was connected, else `user@host`. */
  label: string;
  at: number;
}

/** This device's SSH profiles and recent sessions, as the DeviceStore keeps them. */
export interface DeviceSessions {
  profiles: SshProfile[];
  recent: RecentSession[];
}

export const RECENT_LIMIT = 5;

/** One key per host: a host's store and its session are found by it. */
export function targetKey(target: SessionTarget): string {
  return target.kind === "local" ? "local" : `ssh:${target.username}@${target.host}:${target.port}`;
}

/** A host as known_hosts names it (and the host-key dialog shows it): `host` on port 22, `[host]:port` otherwise. */
export function knownHostsId(target: Pick<SshTarget, "host" | "port">): string {
  return target.port === DEFAULT_SSH_PORT ? target.host : `[${target.host}]:${target.port}`;
}

export function sshAddress(target: SshTarget): string {
  const at = `${target.username}@${target.host}`;
  return target.port === DEFAULT_SSH_PORT ? at : `${at}:${target.port}`;
}

/** The host's key, checked against known_hosts. */
export type HostKeyCheck = { kind: "known" } | { kind: "new"; fingerprint: string } | { kind: "changed"; fingerprint: string; previous: string };

/** How an SSH connection authenticated, or why it didn't. */
export type AuthResult =
  | { kind: "ok"; method: "agent" | "key" | "config" | "password" }
  | { kind: "needs-password" }
  | { kind: "denied" };

/** What runs on the host: the four outcomes of connecting, each with its own UI. */
export type Detect =
  /** 1. Supported: connect and show everything. */
  | { kind: "supported"; version: string; protocol: number }
  /** 2. Running, but its protocol is out of range: upgrade rlx on the host. */
  | { kind: "unsupported"; version: string; protocol: number }
  /** 3. Installed, not running: start it, with progress and no error. */
  | { kind: "stopped"; version: string }
  /** 4. No rlx on the host. */
  | { kind: "not-found" };

/** The app's SSH client (src-tauri/src/session.rs's `SshTransport`, as the UI calls it). */
export interface SshTransport {
  hostKey(target: SshTarget): Promise<HostKeyCheck>;
  /** The owner confirmed a new or changed key: known_hosts records it. */
  trustHostKey(target: SshTarget, fingerprint: string): Promise<void>;
  /**
   * ssh-agent, ~/.ssh keys and ~/.ssh/config Host entries first; then `password`, if given.
   * The password is for this call only: no implementation keeps it.
   */
  authenticate(target: SshTarget, password?: string): Promise<AuthResult>;
  detect(target: SshTarget): Promise<Detect>;
  /** Case 3: starts rlxd (and what the session needs) over the session. */
  start(target: SshTarget, onProgress: (pct: number) => void): Promise<void>;
  /** Case 2's "Upgrade on host", after the owner's confirm: `rlx upgrade` over the session. */
  upgrade(target: SshTarget, onProgress: (pct: number) => void): Promise<void>;
}

/** One host's services: its rlxd (the engine), the core over its store, and its rlx fleet. */
export interface HostServices {
  core: Core;
  engine: Engine;
  /** The fleet shell's backend: rlx's fleet, board and actions. */
  fleet: FleetBackend;
  demo?: DemoControls;
}

export interface Session {
  key: string;
  target: SessionTarget;
  /** "Local", the profile's name, or `user@host`. */
  label: string;
  services: HostServices;
}

/** Where a connection is. Holds no password at any step. */
export type ConnectState =
  | { step: "idle" }
  | { step: "checking"; target: SshTarget; label: string }
  | { step: "host-key"; target: SshTarget; label: string; check: Exclude<HostKeyCheck, { kind: "known" }> }
  | { step: "password"; target: SshTarget; label: string; retry: boolean }
  | { step: "detecting"; target: SshTarget; label: string }
  | { step: "starting"; target: SshTarget; label: string; pct: number }
  | { step: "unsupported"; target: SshTarget; label: string; version: string }
  | { step: "upgrading"; target: SshTarget; label: string; pct: number }
  | { step: "not-found"; target: SshTarget; label: string }
  | { step: "failed"; target: SshTarget; label: string; message: string };

export interface SessionsSnapshot {
  current: Session;
  profiles: SshProfile[];
  recent: RecentSession[];
  connect: ConnectState;
}

/** Save the connection as a profile; `name` is optional (`user@host` when empty). */
export interface SaveAs {
  name?: string;
}

export interface Sessions {
  snapshot(): SessionsSnapshot;
  subscribe(listener: () => void): Unsubscribe;
  /** Switches this window to the local rlx. */
  openLocal(): Promise<void>;
  /**
   * Connects to a host over SSH; resolves when the attempt ends (connected, an outcome shown,
   * or cancelled). Its prompts (host key, password) are answered with the mutators below.
   */
  connect(target: SshTarget, options?: { saveAs?: SaveAs | null; label?: string }): Promise<void>;
  acceptHostKey(): Promise<void>;
  /** Tries the password once. It is never stored, so the next connection asks again. */
  submitPassword(password: string): Promise<void>;
  /** Case 2: runs `rlx upgrade` on the host (the UI confirms first), then connects. */
  upgradeOnHost(): Promise<void>;
  /** Stops a connection in progress, or closes an outcome. */
  cancelConnect(): Promise<void>;
  forgetProfile(id: string): Promise<void>;
  dispose(): void;
}

type Answer = { kind: "accept" } | { kind: "password"; password: string } | { kind: "upgrade" } | { kind: "cancel" };

const IDLE: ConnectState = { step: "idle" };

function sameTarget(a: SshTarget, b: SshTarget): boolean {
  return a.host === b.host && a.port === b.port && a.username === b.username;
}

/** Only the fields a target has: whatever else a caller passes (a password) never gets in. */
export function cleanTarget(target: SshTarget): SshTarget {
  return { host: target.host.trim(), port: Number(target.port) || DEFAULT_SSH_PORT, username: target.username.trim() };
}

export interface SessionControllerOptions {
  device: DeviceStore;
  transport: SshTransport;
  /** Opens a host's services; the controller disposes a host's core when it leaves it. */
  open: (target: SessionTarget) => HostServices;
  now?: () => number;
  newId?: () => string;
}

let profileCounter = 0;

export class SessionController implements Sessions {
  private state: SessionsSnapshot;
  private readonly device: DeviceStore;
  private readonly transport: SshTransport;
  private readonly open: (target: SessionTarget) => HostServices;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly listeners = new Set<() => void>();
  /** The prompt the current attempt waits on, if any. */
  private waiting: ((answer: Answer) => void) | null = null;
  /** Bumped by every new attempt and every cancel: a stale attempt stops at its next step. */
  private attempt = 0;

  constructor(options: SessionControllerOptions) {
    this.device = options.device;
    this.transport = options.transport;
    this.open = options.open;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? (() => `profile-${this.now().toString(36)}-${++profileCounter}`);
    const stored = this.device.sessions();
    this.state = {
      current: { key: targetKey(LOCAL), target: LOCAL, label: "Local", services: this.open(LOCAL) },
      profiles: stored.profiles,
      recent: stored.recent,
      connect: IDLE,
    };
  }

  snapshot = (): SessionsSnapshot => this.state;

  subscribe = (listener: () => void): Unsubscribe => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  dispose(): void {
    this.attempt += 1;
    this.answer({ kind: "cancel" });
    this.state.current.services.core.dispose();
  }

  private set(patch: Partial<SessionsSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private step(id: number, connect: ConnectState): boolean {
    if (id !== this.attempt) return false;
    this.set({ connect });
    return true;
  }

  private ask(): Promise<Answer> {
    return new Promise((resolve) => {
      this.waiting = resolve;
    });
  }

  private answer(answer: Answer): void {
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.(answer);
  }

  private switchTo(target: SessionTarget, label: string): void {
    const key = targetKey(target);
    if (key === this.state.current.key) return;
    const previous = this.state.current;
    const services = this.open(target);
    this.set({ current: { key, target, label, services } });
    previous.services.core.dispose();
  }

  private saveSessions(patch: Partial<DeviceSessions>): void {
    const next = { profiles: this.state.profiles, recent: this.state.recent, ...patch };
    this.device.saveSessions(next);
    const stored = this.device.sessions();
    this.set({ profiles: stored.profiles, recent: stored.recent });
  }

  private saveProfile(target: SshTarget, saveAs: SaveAs): string {
    const name = saveAs.name?.trim() || sshAddress(target);
    const existing = this.state.profiles.find((p) => sameTarget(p, target));
    const profile: SshProfile = { id: existing?.id ?? this.newId(), name, ...target };
    const profiles = existing ? this.state.profiles.map((p) => (p.id === existing.id ? profile : p)) : [...this.state.profiles, profile];
    this.saveSessions({ profiles });
    return name;
  }

  private remember(target: SshTarget, label: string): void {
    const recent = [{ ...target, label, at: this.now() }, ...this.state.recent.filter((r) => !sameTarget(r, target))].slice(0, RECENT_LIMIT);
    this.saveSessions({ recent });
  }

  openLocal(): Promise<void> {
    this.attempt += 1;
    this.answer({ kind: "cancel" });
    this.set({ connect: IDLE });
    this.switchTo(LOCAL, "Local");
    return Promise.resolve();
  }

  async connect(raw: SshTarget, options: { saveAs?: SaveAs | null; label?: string } = {}): Promise<void> {
    const target = cleanTarget(raw);
    if (!target.host || !target.username) return;
    this.answer({ kind: "cancel" });
    const id = ++this.attempt;
    let label = options.label ?? this.state.profiles.find((p) => sameTarget(p, target))?.name ?? sshAddress(target);
    try {
      if (!this.step(id, { step: "checking", target, label })) return;
      const check = await this.transport.hostKey(target);
      if (check.kind !== "known") {
        if (!this.step(id, { step: "host-key", target, label, check })) return;
        if ((await this.ask()).kind !== "accept" || id !== this.attempt) return;
        await this.transport.trustHostKey(target, check.fingerprint);
        if (!this.step(id, { step: "checking", target, label })) return;
      }
      let auth = await this.transport.authenticate(target);
      let retry = false;
      while (auth.kind !== "ok") {
        if (!this.step(id, { step: "password", target, label, retry })) return;
        const reply = await this.ask();
        if (reply.kind !== "password" || id !== this.attempt) return;
        if (!this.step(id, { step: "checking", target, label })) return;
        auth = await this.transport.authenticate(target, reply.password);
        retry = true;
      }
      if (options.saveAs) label = this.saveProfile(target, options.saveAs);
      await this.detectAndConnect(id, target, label);
    } catch (error) {
      this.step(id, { step: "failed", target, label, message: error instanceof Error ? error.message : String(error) });
    }
  }

  private async detectAndConnect(id: number, target: SshTarget, label: string): Promise<void> {
    if (!this.step(id, { step: "detecting", target, label })) return;
    const found = await this.transport.detect(target);
    switch (found.kind) {
      case "supported":
        break;
      case "stopped":
        if (!this.step(id, { step: "starting", target, label, pct: 0 })) return;
        await this.transport.start(target, (pct) => void this.step(id, { step: "starting", target, label, pct }));
        if (id !== this.attempt) return;
        break;
      case "unsupported": {
        if (!this.step(id, { step: "unsupported", target, label, version: found.version })) return;
        if ((await this.ask()).kind !== "upgrade" || id !== this.attempt) return;
        if (!this.step(id, { step: "upgrading", target, label, pct: 0 })) return;
        await this.transport.upgrade(target, (pct) => void this.step(id, { step: "upgrading", target, label, pct }));
        await this.detectAndConnect(id, target, label);
        return;
      }
      case "not-found":
        this.step(id, { step: "not-found", target, label });
        return;
    }
    if (id !== this.attempt) return;
    this.remember(target, label);
    this.switchTo({ kind: "ssh", ...target }, label);
    this.set({ connect: IDLE });
  }

  acceptHostKey(): Promise<void> {
    if (this.state.connect.step === "host-key") this.answer({ kind: "accept" });
    return Promise.resolve();
  }

  submitPassword(password: string): Promise<void> {
    if (this.state.connect.step === "password") this.answer({ kind: "password", password });
    return Promise.resolve();
  }

  upgradeOnHost(): Promise<void> {
    if (this.state.connect.step === "unsupported") this.answer({ kind: "upgrade" });
    return Promise.resolve();
  }

  cancelConnect(): Promise<void> {
    this.attempt += 1;
    this.answer({ kind: "cancel" });
    this.set({ connect: IDLE });
    return Promise.resolve();
  }

  forgetProfile(id: string): Promise<void> {
    this.saveSessions({ profiles: this.state.profiles.filter((p) => p.id !== id) });
    return Promise.resolve();
  }
}
