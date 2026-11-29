/**
 * FakeSsh: the SshTransport on scripted hosts, for the preview and the tests. No network, no
 * SSH, no rlx: it mirrors src-tauri/src/session.rs's FakeSshTransport. Known host keys are
 * keyed by host AND port (two ports on one host are two hosts). It accepts any non-empty
 * password except "wrong", and keeps none.
 *
 * The preview's hosts, one per path through the connect flow:
 * - devbox: ssh-agent signs in, rlx 0.10.3 runs (outcome 1), and its own theme (Catppuccin).
 * - legacy: a ~/.ssh key, rlx 0.9.2 speaks protocol 0 (outcome 2; upgrading fixes it).
 * - sleepy: a ~/.ssh/config Host entry, rlx is installed but stopped (outcome 3).
 * - bare: ssh-agent, no rlx at all (outcome 4).
 * - rekeyed: its host key changed since last time; password.
 * - any other host: a new host key, then a password, then outcome 1.
 */
import type { Settings } from "../../state/model.ts";
import { DEFAULT_SSH_PORT, SUPPORTED_PROTOCOLS, type AuthResult, type Detect, type HostKeyCheck, type SshTarget, type SshTransport } from "../sessions.ts";

export interface FakeSshHost {
  fingerprint: string;
  /** Signs in without a password (agent, key or config); absent: password only. */
  keyless?: "agent" | "key" | "config";
  /** What runs there; null: no rlx. */
  rlx: { version: string; protocol: number; running: boolean } | null;
  /** The host's own app settings, on first connect (so switching hosts visibly switches them). */
  settings?: Partial<Settings>;
}

const CURRENT = { version: "0.10.3", protocol: SUPPORTED_PROTOCOLS.max, running: true };

export const FAKE_SSH_HOSTS: Record<string, FakeSshHost> = {
  devbox: { fingerprint: "SHA256:q7Lm2c9vXr4dP0aKf8sT1yE6uBn3hJ5wZgC2oV1iR0M", keyless: "agent", rlx: CURRENT, settings: { family: "catppuccin" } },
  legacy: { fingerprint: "SHA256:Bv3nT8kQ1sW6rY0xL4mP9dF2gH7jZ5cA1eU3oI8tN6K", keyless: "key", rlx: { version: "0.9.2", protocol: SUPPORTED_PROTOCOLS.min - 1, running: true } },
  sleepy: { fingerprint: "SHA256:Xh2kD9pL5tR1vN7mQ3sB8wF0cJ4yG6aE2uK9oT5iZ1H", keyless: "config", rlx: { ...CURRENT, running: false } },
  bare: { fingerprint: "SHA256:Mf6tA1oP8xC3zV5nB9kL2qW7rD4sY0gH6jE1uT3iR8N", keyless: "agent", rlx: null },
  rekeyed: { fingerprint: "SHA256:Pz9sK3dL7vN1xQ5mB2tR8wF4cH6yJ0gA3eU7oI1kT5M", rlx: CURRENT },
};

/** A host as known_hosts keys it: `host` on port 22, `[host]:port` on any other port. */
export function knownHostsId(host: string, port: number): string {
  return port === DEFAULT_SSH_PORT ? host : `[${host}]:${port}`;
}

/** Keys this device already trusts (the fake's known_hosts), on port 22. rekeyed's differs from its key. */
export const FAKE_KNOWN_HOSTS: Record<string, string> = {
  devbox: FAKE_SSH_HOSTS.devbox!.fingerprint,
  legacy: FAKE_SSH_HOSTS.legacy!.fingerprint,
  sleepy: FAKE_SSH_HOSTS.sleepy!.fingerprint,
  bare: FAKE_SSH_HOSTS.bare!.fingerprint,
  rekeyed: "SHA256:Old4kD8pL2tR6vN0mQ9sB3wF5cJ1yG7aE4uK2oT8iZ6",
};

/** A host the script doesn't name: a new key, password only, current rlx. */
function unnamed(host: string): FakeSshHost {
  let hash = 0;
  for (const ch of host) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return { fingerprint: `SHA256:${hash.toString(36).padStart(8, "0")}Fake${host.length}Key`, rlx: CURRENT };
}

export interface FakeSshOptions {
  hosts?: Record<string, FakeSshHost>;
  known?: Record<string, string>;
  /** Milliseconds per step (connecting, detecting, each progress tick); 0 in tests. */
  stepMs?: number;
}

export class FakeSsh implements SshTransport {
  private readonly hosts: Map<string, FakeSshHost>;
  private readonly known: Map<string, string>;
  private readonly stepMs: number;
  /** Targets that signed in, so detect, start and upgrade run inside a session. */
  private readonly signedIn = new Set<string>();

  constructor(options: FakeSshOptions = {}) {
    this.hosts = new Map(Object.entries(structuredClone(options.hosts ?? FAKE_SSH_HOSTS)));
    this.known = new Map(Object.entries(options.known ?? FAKE_KNOWN_HOSTS));
    this.stepMs = options.stepMs ?? 600;
  }

  /** The scripted host (or the default for an unnamed one), for the composition root's seeds. */
  host(name: string): FakeSshHost {
    let host = this.hosts.get(name);
    if (!host) {
      host = unnamed(name);
      this.hosts.set(name, host);
    }
    return host;
  }

  private wait(ms = this.stepMs): Promise<void> {
    return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
  }

  private session(target: SshTarget): FakeSshHost {
    if (!this.signedIn.has(`${target.username}@${target.host}:${target.port}`)) throw new Error(`Not signed in to ${target.host}.`);
    return this.host(target.host);
  }

  async hostKey(target: SshTarget): Promise<HostKeyCheck> {
    await this.wait();
    const { fingerprint } = this.host(target.host);
    const previous = this.known.get(knownHostsId(target.host, target.port));
    if (previous === fingerprint) return { kind: "known" };
    return previous ? { kind: "changed", fingerprint, previous } : { kind: "new", fingerprint };
  }

  async trustHostKey(target: SshTarget, fingerprint: string): Promise<void> {
    await this.wait(0);
    this.known.set(knownHostsId(target.host, target.port), fingerprint);
  }

  async authenticate(target: SshTarget, password?: string): Promise<AuthResult> {
    await this.wait();
    const host = this.host(target.host);
    if (this.known.get(knownHostsId(target.host, target.port)) !== host.fingerprint) throw new Error(`The host key for ${target.host} isn't trusted.`);
    let result: AuthResult;
    if (host.keyless) result = { kind: "ok", method: host.keyless };
    else if (password === undefined) result = { kind: "needs-password" };
    else if (!password || password === "wrong") result = { kind: "denied" };
    else result = { kind: "ok", method: "password" };
    if (result.kind === "ok") this.signedIn.add(`${target.username}@${target.host}:${target.port}`);
    return result;
  }

  async detect(target: SshTarget): Promise<Detect> {
    await this.wait();
    const { rlx } = this.session(target);
    if (!rlx) return { kind: "not-found" };
    if (!rlx.running) return { kind: "stopped", version: rlx.version };
    const supported = rlx.protocol >= SUPPORTED_PROTOCOLS.min && rlx.protocol <= SUPPORTED_PROTOCOLS.max;
    return supported ? { kind: "supported", version: rlx.version, protocol: rlx.protocol } : { kind: "unsupported", version: rlx.version, protocol: rlx.protocol };
  }

  private async progress(onProgress: (pct: number) => void, steps: number[]): Promise<void> {
    for (const pct of steps) {
      await this.wait();
      onProgress(pct);
    }
  }

  async start(target: SshTarget, onProgress: (pct: number) => void): Promise<void> {
    const host = this.session(target);
    if (!host.rlx) throw new Error(`No rlx on ${target.host} to start.`);
    await this.progress(onProgress, [25, 50, 75, 100]);
    host.rlx = { ...host.rlx, running: true };
  }

  async upgrade(target: SshTarget, onProgress: (pct: number) => void): Promise<void> {
    const host = this.session(target);
    await this.progress(onProgress, [20, 40, 60, 80, 100]);
    host.rlx = { ...CURRENT };
  }
}
