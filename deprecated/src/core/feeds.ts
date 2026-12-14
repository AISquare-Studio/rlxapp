/**
 * The data contracts connector widgets render (architecture §5.5, §5.6): what a refresh's output
 * looks like. The core validates refreshes against these; the widgets read them; the fakes produce
 * them. Nothing here is mock data.
 */

export interface FeedItem {
  id: string;
  title: string;
  subtitle?: string;
  time?: string;
  url?: string;
  needsYou: boolean;
  why?: string;
}

/** The Feed schema every connector widget renders (architecture §5.5). */
export interface Feed {
  summary: string;
  items: FeedItem[];
  /**
   * What the refresh cost: each interval fetches with no model turn, and Claude reviews only new
   * items (architecture follow-up 14). `reviewed` is how many new items Claude looked at; 0 means
   * nothing new, so no model turn and no Claude usage.
   */
  reviewed?: number;
}

export interface MailItem {
  id: string;
  from: string;
  subject: string;
  snippet: string;
  time: string;
}

export interface GmailDashboard {
  needsReply: MailItem[];
  importantUnread: MailItem[];
  keySenders: { sender: string; latest: MailItem | null }[];
  digest: { summary: string; drafts: { id: string; to: string; subject: string; body: string }[] };
  meetings: { id: string; time: string; title: string; with: string }[];
}
