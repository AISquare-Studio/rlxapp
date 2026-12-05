import { useId, useRef, useState, type FormEvent } from "react";
import { isConnected } from "../core/accounts.ts";
import { connectorLabel } from "../core/connectors.ts";
import { isReadOnly, isSameCodeRequest, requestWhy } from "../core/pairing.ts";
import {
  APPROVE_CHOICE,
  DISCARD_CHOICE,
  PAIR_APPROVE,
  accountNote,
  alreadySentLine,
  STALE_APPROVAL_MS,
  assumedItems,
  closedItems,
  decidedLine,
  openItems,
  sentByRule,
  sentItems,
  staleLine,
  type PendingAnswer,
  type PendingItem,
  type SuggestedAnswer,
} from "../core/pending.ts";
import type { PairingDecider } from "../engine/demo.ts";
import { SendAccountLine } from "../accounts/SendAccountLine.tsx";
import { useSendAccount } from "../accounts/useSendAccount.ts";
import { sendAccount } from "../core/routing.ts";
import { useNow } from "../engine/hooks.ts";
import { useApp } from "../state/context.ts";
import { CenterNav } from "../ui/CenterNav.tsx";
import { MoreMenu, type MenuItem } from "../ui/MoreMenu.tsx";
import { ago } from "../widgets/time.ts";

/**
 * "Pending on you" (owner brief, pending-on-you.md): one list of what waits on the owner, from
 * every source (board questions, blocked tasks, failed handovers, dialogs left open in panes,
 * runs' questions, approvals). Each card takes a suggested answer or free text, always; the
 * answer goes to whoever asked. Below it: what the manager assumed, to confirm or change, then
 * a fold of what's been answered.
 */
export function Pending() {
  const { state, demo, toast } = useApp();
  const now = useNow(30_000);
  const open = openItems(state.pending);
  const sent = sentItems(state.pending);
  const assumed = assumedItems(state.pending);
  const closed = closedItems(state.pending);
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLUListElement>(null);

  // An answered card leaves the list: the keyboard moves on to the next one, never to the page.
  const moveFocus = (index: number) => {
    requestAnimationFrame(() => {
      const cards = list.current?.querySelectorAll<HTMLElement>("[data-testid='pending-card']") ?? [];
      const next = cards[Math.min(index, cards.length - 1)];
      // The next card's first answer (not its ⋯, which comes first in the tab order).
      (next?.querySelector<HTMLElement>(".pending-answers button:not(:disabled), .pending-answers input") ?? heading.current)?.focus();
    });
  };

  const demoItems: MenuItem[] = demo
    ? [
        {
          label: "Skip ahead a day (demo)",
          onSelect: () => {
            demo.advancePendingClock();
            toast("A day passed. The manager went ahead with safe items that were due; only you can decide the rest.", "info");
          },
        },
        {
          label: "Run the manager's pass (demo)",
          onSelect: () => {
            const n = demo.assumeDue();
            toast(n ? `The manager assumed ${n} answer${n === 1 ? "" : "s"}.` : "Nothing is due for the manager to assume.", "info");
          },
        },
        { label: "A new item arrives (demo)", onSelect: () => demo.addPendingItem() },
        // The manager agent (`rlx accounts prefer`) moves the connector of a send on Auto's hold
        // to another account: when the hold ends, nothing is sent, and the card asks again.
        {
          label: "The manager agent changes a held send's account (demo)",
          onSelect: () => {
            const held = state.drafts.find((d) => d.status === "held");
            const on = sendAccount(state.accounts.list, held?.connector ?? "", state.settings.connectorAccounts, Date.now());
            const other = held && on ? state.accounts.list?.find((a) => a.id !== on.account.id && isConnected(a, held.connector)) : undefined;
            if (!held || !other) toast("No send is on hold on an account that could change.", "info");
            else demo.changeRoutingElsewhere("manager", held.connector, other.id);
          },
        },
        // Another surface decides the oldest open approval. Only a paired app device's Approve
        // sends; the terminal's gets rlxd's not_gate, which the terminal shows, not the app.
        {
          // Approved on Desk PC a day and a minute ago, while this app wasn't looking: too old to send unseen.
          label: "Approve on another device yesterday (demo)",
          onSelect: () =>
            void demo.decideApprovalElsewhere("device", "approve", STALE_APPROVAL_MS + 60_000).then((result) => {
              if (!result) toast("No approval is waiting.", "info");
            }),
        },
        ...(["device", "terminal"] as const).flatMap((from) =>
          (["approve", "discard"] as const).map((decision) => ({
            label: `${decision === "approve" ? "Approve" : "Discard"} ${from === "device" ? "on another device" : "in the terminal"} (demo)`,
            onSelect: () =>
              void demo.decideApprovalElsewhere(from, decision).then((result) => {
                if (!result) toast("No approval is waiting.", "info");
                else if (!result.ok && result.error === "not_gate") toast("The terminal was told to approve in rlx.app. Nothing was sent.", "info");
              }),
          })),
        ),
        // Pairing: another device asks, and outsiders decide its request: another paired device,
        // the user at the host's CLI (`rlxd gate approve` with the code), and rlx's TUI (not_gate).
        // They act on another device's request only, never this device's own: nothing in the
        // window confirms this device, even in the preview.
        { label: "A device asks to pair (demo)", onSelect: () => demo.requestPairingElsewhere() },
        // rlx #713: a second copy of this build on this computer: this device can't confirm it.
        { label: "A copy of rlx on this computer asks to pair (demo)", onSelect: () => demo.requestPairingElsewhere({ sameCode: true }) },
        ...PAIRING_DEMO.map(({ from, decision, label }) => ({
          label,
          onSelect: () =>
            void demo.decidePairing(from, decision).then((result) => {
              if (!result) toast("No other device is waiting to pair.", "info");
              else if (!result.ok && result.error === "not_gate") toast("The terminal was told to answer on a paired device. Nothing was paired.", "info");
            }),
        })),
        {
          label: "Enter a wrong code at rlxd gate approve (demo)",
          onSelect: () => {
            const result = demo.enterPairingCode("0000-0000");
            if (!result) toast("No other device is waiting to pair.", "info");
            else if (!result.ok) toast(result.error === "wrong_code" ? `rlxd: wrong code, ${result.triesLeft ?? 0} tries left` : "rlxd: too many wrong codes. Nothing was paired.", "info");
          },
        },
        { label: "Let the pairing request expire (demo)", onSelect: () => void (demo.expirePairing() || toast("No other device is waiting to pair.", "info")) },
      ]
    : [];

  return (
    <div className="pending">
      <CenterNav title="Pending on you" actions={demoItems.length ? <MoreMenu label="More actions for Pending on you" items={demoItems} /> : null} />

      <section className="pending__section" aria-labelledby="pending-open-title">
        <h2 className="section-title" id="pending-open-title" ref={heading} tabIndex={-1}>
          Waiting on you
        </h2>
        {open.length ? (
          <ul className="card-list" ref={list} data-testid="pending-open">
            {open.map((item, index) => (
              <PendingCard key={item.id} item={item} now={now} onAnswered={() => moveFocus(index)} />
            ))}
          </ul>
        ) : (
          <p className="empty-quiet" data-testid="pending-empty">
            Nothing waits on you.
          </p>
        )}
      </section>

      {sent.length ? (
        <section className="pending__section" aria-labelledby="pending-sent-title" data-testid="pending-sent">
          <h2 className="section-title" id="pending-sent-title">
            Sent for you: confirm
          </h2>
          <ul className="card-list">
            {sent.map((item) => (
              <SentCard key={item.id} item={item} now={now} />
            ))}
          </ul>
        </section>
      ) : null}

      {assumed.length ? (
        <section className="pending__section" aria-labelledby="pending-assumed-title" data-testid="pending-assumed">
          <h2 className="section-title" id="pending-assumed-title">
            Assumed: confirm or change
          </h2>
          <p className="muted pending__lead">The manager went ahead with these after they waited. Keep each answer, or change it.</p>
          <ul className="card-list">
            {assumed.map((item) => (
              <AssumedCard key={item.id} item={item} now={now} />
            ))}
          </ul>
        </section>
      ) : null}

      {closed.length ? (
        <details className="fold pending__answered" data-testid="pending-answered">
          <summary>Answered · {closed.length}</summary>
          <ul className="answered-list">
            {closed.map((item) => (
              <AnsweredRow key={item.id} item={item} now={now} paired={state.gateDevices} />
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/** The demo's outsiders for a pairing request, in the Pending ⋯ menu. */
const PAIRING_DEMO: { from: PairingDecider; decision: "approve" | "deny"; label: string }[] = [
  { from: "device", decision: "approve", label: "Approve pairing on another device (demo)" },
  { from: "device", decision: "deny", label: "Deny pairing on another device (demo)" },
  { from: "host", decision: "approve", label: "Approve pairing with rlxd gate approve and its code (demo)" },
  { from: "host", decision: "deny", label: "Deny pairing with rlxd gate deny (demo)" },
  { from: "tui", decision: "approve", label: "Approve pairing in rlx's TUI (demo)" },
];

/** Answers an item and says where the answer went. */
function useAnswer(item: PendingItem, onDone?: () => void) {
  const { core, toast } = useApp();
  return (answer: PendingAnswer) => {
    void core.answerPending(item.id, answer).then(() => {
      const after = core.snapshot().pending.find((i) => i.id === item.id);
      // rlxd refused this device's answer to a pairing request. Same code on one host
      // (`self_confirm`): the card itself says the way, so no toast. Otherwise (it lost the gate
      // role meanwhile): say so, quietly.
      const sameCode = item.pairing && core.snapshot().selfConfirmRefused.includes(item.pairing.requestId);
      if (item.pairing && answer.kind === "choice" && after?.status === "open") {
        if (!sameCode) toast("That answer wasn't taken: this device can't decide pairings right now. Nothing was paired.", "info");
      }
      // A Discard that came after the gate's send under its rule (another device, or this one a
      // moment ago): the host refused it. Say so: it can't recall the send.
      else if (answer.kind === "choice" && answer.label === DISCARD_CHOICE && after?.sourceResolved) toast(alreadySentLine(after.carriedBy?.rule), "info");
      else if (after?.status === "open" && after.note) toast(`Note passed to ${item.asker}. Nothing was sent.`, "info");
      // An Approve the core refused because this window doesn't hold the draft: never a success.
      else if (answer.kind === "choice" && answer.label === APPROVE_CHOICE && after?.status === "open" && item.draftId && !core.snapshot().drafts.some((d) => d.id === item.draftId)) {
        toast("This draft isn't on this device, so nothing was sent.", "info");
      }
      else if (after && after.status !== "open" && after.status !== "assumed") toast(after.delivery ?? "Answered", "success");
      if (after?.status !== "open") onDone?.();
    });
  };
}

function PendingCard({ item, now, onAnswered }: { item: PendingItem; now: number; onAnswered: () => void }) {
  const { state, core, navigate } = useApp();
  const titleId = useId();
  const answer = useAnswer(item, onAnswered);
  const approval = item.kind === "approval";
  // Until this device is paired it answers nothing: the card shows, its answers wait.
  const readOnly = isReadOnly(state.pairing);
  // An approval too old to send unseen, or one that didn't go out because of its account (it
  // changed since, or couldn't be named): one quiet line, and Approve reads "Send now".
  const local = item.draftId ? state.drafts.find((d) => d.id === item.draftId) : undefined;
  const stale = staleLine(item, (then) => ago(now, then)) ?? accountNote(item, local);
  // A draft another window holds: this one can't send it, so its Approve waits (it fails closed).
  const away = approval && item.draftId !== undefined && !local;
  // A send names the account it goes out on; while that can't be said, Approve waits (it fails closed).
  const send = approval && item.draft && !item.pairing ? item.draft : undefined;
  const sent = useSendAccount(send?.connector, send?.account);
  // While rlx can't name the account, the account line above carries it in one calm, present-tense
  // line: we don't also stack a "confirm to send now" over a Send now that can't fire yet (held).
  // The stale/changed line returns once an account can be named, where "confirm to send now" fits.
  const accountUnknown = Boolean(send) && !sent;
  // A send (or a pairing) is decided only by its two answers, never dismissed from a menu.
  const more: MenuItem[] = approval
    ? item.draftId
      ? [{ label: "Edit in Approvals", onSelect: () => navigate({ name: "approvals", tab: "drafts" }) }]
      : []
    : readOnly
      ? []
      : [{ label: "Dismiss", onSelect: () => void core.dismissPending(item.id).then(onAnswered) }];
  return (
    <li className="card pending-card reveal-host" data-testid="pending-card" aria-labelledby={titleId}>
      <div className="pending-card__head">
        <strong id={titleId} className="pending-card__title">
          {item.title}
        </strong>
        {item.ownerOnly ? <span className="badge">Only you can decide</span> : null}
        <span className="pending-card__end">
          <span className="muted pending-card__meta" data-testid="pending-meta">
            {item.asker} · {ago(now, item.createdAt)}
          </span>
          {more.length ? <MoreMenu label={`More actions for ${item.title}`} items={more} /> : null}
        </span>
      </div>
      <p className="pending-card__text">{item.text}</p>
      {send ? <SendAccountLine connector={send.connector} sent={sent} /> : null}
      {stale && !accountUnknown ? (
        <p className="muted pending-card__note" data-testid="pending-stale">
          {stale}
        </p>
      ) : null}
      {away ? (
        <p className="muted pending-card__note" data-testid="pending-draft-away">
          This draft isn't on this device
        </p>
      ) : null}
      {item.draft ? <DraftPreview item={item} /> : null}
      {item.pairing ? (
        <details className="fold" data-testid="pairing-request-why">
          <summary>Why</summary>
          <p className="muted">{requestWhy(item.pairing.device, item.pairing.pin)}</p>
        </details>
      ) : null}
      {item.pairing && (isSameCodeRequest(item, state.pairing) || state.selfConfirmRefused.includes(item.pairing.requestId)) ? (
        // rlx #713: on one host, a device pinned to the asker's own code can't answer it (the same
        // build could be the asker itself). The request stays open for the host's CLI.
        <p className="muted pending-card__self-confirm" data-testid="pairing-self-confirm">
          This device runs the same rlx as {item.pairing.device}, so it can't confirm it. On this computer, run <code>rlxd gate approve {item.pairing.requestId}</code> in a
          terminal and enter the code {item.pairing.device} shows.
        </p>
      ) : (
        <Answers
          item={item}
          primary={item.pairing ? PAIR_APPROVE : approval ? APPROVE_CHOICE : undefined}
          rename={stale ? { [APPROVE_CHOICE]: "Send now" } : undefined}
          onAnswer={answer}
          disabled={readOnly}
          held={away || (send && !sent) ? [APPROVE_CHOICE] : undefined}
        />
      )}
      {item.note ? <p className="muted pending-card__note">Your note: “{item.note}”. Nothing was sent.</p> : null}
    </li>
  );
}

/** A body longer than this, or than three lines, starts folded to three lines. */
const FOLD_CHARS = 180;

/**
 * What an approval would send, all of it a click away: a long body starts folded to three lines
 * with "Show all", so the owner can read the whole send before approving. The tool call's
 * arguments are detail: Developer mode only.
 */
function DraftPreview({ item }: { item: PendingItem }) {
  const { state } = useApp();
  const [all, setAll] = useState(false);
  const bodyId = useId();
  const draft = item.draft;
  if (!draft) return null;
  // The gate's live draft, if the owner edited it since.
  const body = state.drafts.find((d) => d.id === item.draftId)?.body ?? draft.body;
  const long = body.length > FOLD_CHARS || body.split("\n").length > 3;
  return (
    <div className="pending-card__draft" data-testid="pending-draft">
      <span className="badge">{connectorLabel(draft.connector)}</span>
      {draft.subject ? <strong className="pending-card__subject">{draft.subject}</strong> : null}
      <p className={`pending-card__body${long && !all ? " pending-card__body--folded" : ""}`} id={bodyId} data-testid="pending-draft-body">
        {body}
      </p>
      {long ? (
        <button type="button" className="button button--sm button--quiet" aria-expanded={all} aria-controls={bodyId} onClick={() => setAll(!all)}>
          {all ? "Show less" : "Show all"}
        </button>
      ) : null}
      {state.settings.devMode && (draft.tool || draft.args) ? (
        <details className="fold">
          <summary>Tool call</summary>
          <pre className="pending-card__args">{[draft.tool, draft.args ? JSON.stringify(draft.args, null, 2) : ""].filter(Boolean).join("\n")}</pre>
        </details>
      ) : null}
    </div>
  );
}

/**
 * The suggested answers as buttons, and a free-text field that is always there. A suggested
 * answer's description shows on hover and keyboard focus. On an approval, free text is a note:
 * it never sends.
 */
function Answers({
  item,
  primary,
  exclude,
  rename,
  onAnswer,
  disabled = false,
  held,
}: {
  item: PendingItem;
  primary?: string;
  exclude?: string;
  /** A suggested answer's button text, when the card words it otherwise ("Send now"); the answer is the same. */
  rename?: Record<string, string>;
  onAnswer: (answer: PendingAnswer) => void;
  /** Read-only (this device isn't paired): the answers show, and wait. */
  disabled?: boolean;
  /** Answers that wait while something they need is missing: Approve, while this window doesn't hold the draft or the send's account can't be named. */
  held?: string[];
}) {
  const [text, setText] = useState("");
  const [hint, setHint] = useState<SuggestedAnswer | null>(null);
  const hintId = useId();
  const approval = item.kind === "approval";
  const choices = item.suggested.filter((s) => s.label !== exclude);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = text.trim();
    if (!value) return;
    onAnswer({ kind: "text", text: value });
    setText("");
  };
  return (
    <div className="pending-answers">
      {choices.length ? (
        <div className="pending-answers__choices" role="group" aria-label={`Suggested answers to: ${item.title}`}>
          {choices.map((s, i) => (
            <button
              key={s.label}
              type="button"
              className={`button button--sm${s.label === primary ? " button--primary" : ""}`}
              aria-describedby={s.description ? `${hintId}-${i}` : undefined}
              onFocus={() => setHint(s)}
              onBlur={() => setHint(null)}
              onMouseEnter={() => setHint(s)}
              onMouseLeave={() => setHint(null)}
              disabled={disabled || (held?.includes(s.label) ?? false)}
              onClick={() => onAnswer({ kind: "choice", label: s.label })}
            >
              {rename?.[s.label] ?? s.label}
              {s.description ? (
                <span id={`${hintId}-${i}`} hidden>
                  {s.description}
                </span>
              ) : null}
            </button>
          ))}
          {/* The description of the answer under the pointer or focus, beside the answers: nothing jumps. */}
          <span className="muted pending-answers__hint" aria-hidden="true">
            {hint?.description ?? ""}
          </span>
        </div>
      ) : null}
      {/* A pairing request is decided by Approve or Deny alone: a note would reach no one. */}
      {item.pairing ? null : (
        <form className="composer composer--compact" onSubmit={submit}>
          <input
            value={text}
            disabled={disabled}
            onChange={(e) => setText(e.target.value)}
            placeholder={approval ? "Add a note (it won't send)" : choices.length ? "Or type your own answer" : "Your answer"}
            aria-label={approval ? `Note on: ${item.title}` : `Your answer to: ${item.title}`}
          />
          <button type="submit" className={`button button--sm${choices.length ? "" : " button--primary"}`} disabled={disabled || !text.trim()}>
            {approval ? "Add note" : "Reply"}
          </button>
        </form>
      )}
    </div>
  );
}

/**
 * A draft the gate sent under its rule (Auto, a standing approval). It went out once; the host
 * keeps it open, owner-only, until the person has seen it. One quiet line and one action.
 */
function SentCard({ item, now }: { item: PendingItem; now: number }) {
  const { core } = useApp();
  const titleId = useId();
  const at = item.carriedBy?.at ?? item.sourceResolved?.at;
  return (
    <li className="card pending-card reveal-host" data-testid="sent-card" aria-labelledby={titleId}>
      <div className="pending-card__head">
        <strong id={titleId} className="pending-card__title">
          {item.title}
        </strong>
      </div>
      <p className="muted pending-card__note" data-testid="sent-line">
        {sentByRule(item.carriedBy?.rule)}
        {at !== undefined ? ` · ${ago(now, at)}` : ""}
      </p>
      <div className="button-row">
        <button type="button" className="button button--sm button--primary" onClick={() => void core.confirmSent(item.id)}>
          OK
        </button>
      </div>
    </li>
  );
}

function AssumedCard({ item, now }: { item: PendingItem; now: number }) {
  const { state, core, toast } = useApp();
  const readOnly = isReadOnly(state.pairing);
  const [changing, setChanging] = useState(false);
  const change = useRef<HTMLButtonElement>(null);
  // Leaving Change (Cancel or Escape) puts focus back on the Change button.
  const stopChanging = () => {
    setChanging(false);
    requestAnimationFrame(() => change.current?.focus());
  };
  const titleId = useId();
  const answer = useAnswer(item);
  return (
    <li className="card pending-card reveal-host" data-testid="assumed-card" aria-labelledby={titleId}>
      <div className="pending-card__head">
        <strong id={titleId} className="pending-card__title">
          {item.title}
        </strong>
        <span className="pending-card__end">
          <span className="muted pending-card__meta">
            {item.asker} · assumed {ago(now, item.answeredAt ?? item.createdAt)}
          </span>
        </span>
      </div>
      <p className="pending-card__text">{item.text}</p>
      <p className="pending-card__assumed">
        The manager chose <strong>{item.answer}</strong>.
      </p>
      {changing ? (
        <div
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              stopChanging();
            }
          }}
        >
          <Answers item={item} exclude={item.answer} onAnswer={answer} />
          <div className="button-row pending-card__cancel">
            <button type="button" className="button button--sm button--quiet" onClick={stopChanging}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="button-row">
          <button
            type="button"
            className="button button--sm button--primary"
            disabled={readOnly}
            onClick={() => void core.confirmAssumed(item.id).then(() => toast(`Kept “${item.answer ?? ""}”.`, "success"))}
          >
            Keep “{item.answer}”
          </button>
          <button type="button" className="button button--sm" ref={change} disabled={readOnly} onClick={() => setChanging(true)}>
            Change
          </button>
        </div>
      )}
    </li>
  );
}

function AnsweredRow({ item, now, paired }: { item: PendingItem; now: number; paired: readonly string[] }) {
  const when = <span className="muted answered-row__when reveal">{item.answeredAt !== undefined ? ago(now, item.answeredAt) : ""}</span>;
  // A decided approval: one quiet line, what was decided and where, the same on every device.
  const decided = decidedLine(item, paired);
  if (decided) {
    return (
      <li className="answered-row reveal-host" data-testid="answered-row">
        <span className="answered-row__title">{item.title}</span>
        <span className="muted answered-row__delivery" data-testid="answered-decided">
          {decided}
        </span>
        {when}
      </li>
    );
  }
  // A dismissed item had no answer: its delivery line says what became of it.
  const what =
    item.status === "dismissed"
      ? null
      : item.changed
        ? `${item.answer ?? ""} (changed from ${item.previousAnswer ?? "the manager's answer"})`
        : (item.answer ?? "Answered");
  return (
    <li className="answered-row reveal-host" data-testid="answered-row">
      <span className="answered-row__title">{item.title}</span>
      {what ? <span className="answered-row__answer">{what}</span> : null}
      <span className="muted answered-row__delivery" data-testid="answered-delivery">
        {item.delivery}
        {item.answeredBy === "manager-assumed" && !item.changed ? " · the manager's answer" : ""}
      </span>
      {when}
    </li>
  );
}
