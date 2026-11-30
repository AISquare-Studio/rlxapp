import type { ConnectorId } from "../core/connectors.ts";
import { sendAccountLine, type SendAccount } from "../core/routing.ts";

/** A send card's one quiet line: "From slot 2 · Slack (Team workspace)", or that the account is unknown. */
export function SendAccountLine({ connector, sent }: { connector: ConnectorId; sent: SendAccount | null }) {
  return (
    <p className="muted send-account" data-testid="send-account" data-known={sent ? "true" : "false"}>
      {sendAccountLine(sent, connector)}
    </p>
  );
}
