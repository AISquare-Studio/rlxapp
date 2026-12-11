/**
 * Mock results of the example widgets' pinned reads (src/core/widgetExamples.ts), and the mock
 * WidgetAuthor's choice of example. `round` counts "new data arrives" demos: each one changes
 * every result a little, so a refresh after it finds new data and one without it finds none.
 * Every person and link here is a placeholder.
 */
import { EXAMPLE_SPECS, OPEN_PRS_SPEC, TOOLS } from "../../core/widgetExamples.ts";
import type { WidgetSpec } from "../../core/widgetSpec.ts";

export function pinnedResult(tool: string, round: number): unknown {
  switch (tool) {
    case TOOLS.pulls: {
      const items = [
        { title: "Pricing page: annual toggle", repo: "web", author: "Lena Fischer", url: "https://github.com/example/web/pull/412" },
        { title: "Rate-limit the export endpoint", repo: "api", author: "Tom Okafor", url: "https://github.com/example/api/pull/198" },
        { title: "Offline drafts on iOS", repo: "mobile", author: "Aiko Tanaka", url: "https://github.com/example/mobile/pull/77" },
        { title: "Quick-start: connectors page", repo: "docs", author: "Priya Nair", url: "https://github.com/example/docs/pull/53" },
      ];
      if (round > 0) items.unshift({ title: `Launch checklist fixes (${round})`, repo: "web", author: "Lena Fischer", url: `https://github.com/example/web/pull/${420 + round}` });
      return { total: items.length, items };
    }
    case TOOLS.threads:
      return {
        senders: [
          { name: "Tom Okafor", unread: 5 + round },
          { name: "Board Office", unread: 3 },
          { name: "Lena Fischer", unread: 2 },
          { name: "Northwind", unread: 2 },
          { name: "Newsletters", unread: 1 },
        ],
      };
    case TOOLS.deals:
      return { count: 12 + round, change: 3 + round, currency: "USD" };
    case TOOLS.issues:
      return {
        issues: [
          { title: "Sign off the pricing copy", completed: true },
          { title: "Reply to Tom on clause 7", completed: round > 0 },
          { title: "Outline the Q4 deck", completed: false },
          { title: "Book the Northwind call", completed: false },
        ],
      };
    case TOOLS.cycle:
      return { cycle: { name: "Cycle 42", completed: 18 + round, scope: 30 } };
    case TOOLS.deployments:
      return {
        deployments: [
          { service: "web", status: "Live", when: "09:42", url: "https://github.com/example/web/deployments" },
          { service: "api", status: round > 0 ? "Live" : "Rolling out", when: "09:15", url: "https://github.com/example/api/deployments" },
          { service: "worker", status: "Live", when: "Yesterday", url: "https://github.com/example/worker/deployments" },
        ],
      };
    case TOOLS.contacts:
      return {
        days: [
          { day: "Mon", signups: 31 },
          { day: "Tue", signups: 44 },
          { day: "Wed", signups: 38 },
          { day: "Thu", signups: 52 },
          { day: "Fri", signups: 47 + round * 5 },
        ],
      };
    case TOOLS.release:
      return { release: { version: "2.4.0", status: round > 0 ? "Release candidate" : "In progress", freeze: "Thu, 14:00", owner: "Priya Nair" } };
    case TOOLS.file:
      return {
        content: [
          "## This week",
          "- **Pricing**: copy sign-off by Thursday",
          "- Press kit goes to *three* outlets",
          `- Beta invites: ${120 + round * 10} sent`,
          "",
          "Owner: Priya. Details in [the launch doc](https://docs.example.com/launch-plan).",
        ].join("\n"),
      };
    default:
      return {};
  }
}

/** The GTM agent's notes, as its run's output carries them (a text widget can show them). */
export const PIPELINE_NOTES = [
  "## Pipeline",
  "- **Northwind**: intro call today",
  "- Two deals have had no reply in 5 days",
  "",
  "Next: follow up with *Aiko* on the intro.",
].join("\n");

/** Which example a request reads as: the mock WidgetAuthor's whole "model". */
const PICKS: [RegExp, string][] = [
  [/unread|sender|inbox/i, "unread-by-sender"],
  [/deal|pipeline value|revenue/i, "deals-this-week"],
  [/checklist|to-?do|today/i, "todays-checklist"],
  [/sprint|cycle|progress/i, "sprint-progress"],
  [/deploy/i, "recent-deploys"],
  [/signup|sign-up|growth/i, "signups-this-week"],
  [/release|version/i, "next-release"],
  [/launch plan|doc|notes from drive/i, "launch-plan"],
  [/pipeline notes|gtm/i, "pipeline-notes"],
];

export function exampleFor(request: string): WidgetSpec {
  const id = PICKS.find(([pattern]) => pattern.test(request))?.[1];
  return structuredClone(EXAMPLE_SPECS.find((s) => s.id === id) ?? OPEN_PRS_SPEC);
}
