/**
 * A small, safe markdown subset for the text layout: headings, paragraphs, bullet and numbered
 * lists, **bold**, *italic*, `code` and [links](https://…). It turns text into plain tokens that
 * React renders as escaped text. No HTML is ever parsed or produced: a `<b>` in the data stays
 * the four characters "<b>". Links are https or plain text (`safeLink`), and open through the core.
 */
import { safeLink } from "../../core/widgetSpec.ts";

export type MdInline = { kind: "text" | "strong" | "em" | "code"; text: string } | { kind: "link"; text: string; url: string };

export type MdBlock = { kind: "heading"; inlines: MdInline[] } | { kind: "paragraph"; inlines: MdInline[] } | { kind: "list"; ordered: boolean; items: MdInline[][] };

const MAX_TEXT = 4000;
const MAX_BLOCKS = 24;

/** Inline tokens: the first match of each kind wins, left to right. Unmatched markers stay text. */
const INLINE = /(\*\*([^*]+)\*\*)|(\*([^*]+)\*|_([^_]+)_)|(`([^`]+)`)|(\[([^\]]{1,120})\]\(([^)\s]{1,2048})\))/;

export function parseInline(text: string): MdInline[] {
  const out: MdInline[] = [];
  let rest = text;
  for (let guard = 0; rest && guard < 200; guard += 1) {
    const match = INLINE.exec(rest);
    if (!match) break;
    if (match.index > 0) out.push({ kind: "text", text: rest.slice(0, match.index) });
    if (match[2] !== undefined) out.push({ kind: "strong", text: match[2] });
    else if (match[4] !== undefined || match[5] !== undefined) out.push({ kind: "em", text: match[4] ?? match[5] ?? "" });
    else if (match[7] !== undefined) out.push({ kind: "code", text: match[7] });
    else if (match[9] !== undefined) {
      const url = safeLink(match[10]);
      out.push(url ? { kind: "link", text: match[9], url } : { kind: "text", text: match[9] });
    }
    rest = rest.slice(match.index + match[0].length);
  }
  if (rest) out.push({ kind: "text", text: rest });
  return out;
}

export function parseMarkdown(source: string): MdBlock[] {
  // oxlint-disable-next-line no-control-regex
  const text = source.slice(0, MAX_TEXT).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  const blocks: MdBlock[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: MdInline[][] } | null = null;
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", inlines: parseInline(paragraph.join(" ")) });
    paragraph = [];
    if (list) blocks.push({ kind: "list", ...list });
    list = null;
  };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    const numbered = /^\d{1,3}[.)]\s+(.*)$/.exec(line);
    if (!line) {
      flush();
    } else if (heading) {
      flush();
      blocks.push({ kind: "heading", inlines: parseInline(heading[1] ?? "") });
    } else if (bullet || numbered) {
      const ordered = Boolean(numbered);
      if (paragraph.length || (list && list.ordered !== ordered)) flush();
      list ??= { ordered, items: [] };
      list.items.push(parseInline((bullet ?? numbered)?.[1] ?? ""));
    } else {
      if (list) flush();
      paragraph.push(line);
    }
    if (blocks.length >= MAX_BLOCKS) break;
  }
  flush();
  return blocks.slice(0, MAX_BLOCKS);
}
