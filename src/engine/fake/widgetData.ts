/**
 * Mock results of the example widgets' pinned reads (src/core/widgetExamples.ts), and the mock
 * WidgetAuthor's choice of example. `round` counts "new data arrives" demos: each one changes
 * every result a little, so a refresh after it finds new data and one without it finds none.
 * Every person and link here is a placeholder.
 */
import { EXAMPLE_SPECS, OPEN_PRS_SPEC, TOOLS } from "../../core/widgetExamples.ts";
import type { WidgetSpec } from "../../core/widgetSpec.ts";
import { AGENT_WIDGET_HTML } from "./data.ts";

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

/**
 * A bar chart as agent-written HTML for a chart spec: the spec's own mapping (its points, label
 * and value fields) baked in as JSON, so it draws that spec's data. Text by textContent only.
 */
function chartHtml(mapping: { points: string; x: string; y: string }): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
:root{font-family:system-ui,sans-serif;color:var(--rlx-foreground);background:transparent}
body{margin:0;padding:4px 2px;font-size:13px}
.row{display:grid;grid-template-columns:96px 1fr 28px;gap:8px;align-items:center;margin:6px 0}
.bar{height:10px;border-radius:5px;background:var(--rlx-panel);overflow:hidden;display:flex}
.fill{background:var(--rlx-primary)}
.n{text-align:right;font-variant-numeric:tabular-nums}
</style></head><body><div id="chart">Waiting for data…</div>
<script>
var M=${JSON.stringify(mapping)};
function get(o,p){return p.split('.').reduce(function(a,k){return a&&typeof a==='object'?a[k]:undefined},o)}
function applyTheme(t){for(var k in t){document.documentElement.style.setProperty('--rlx-'+k,t[k]);}}
function render(d){var pts=get(d,M.points);pts=Array.isArray(pts)?pts:[];var max=1;
pts.forEach(function(p){max=Math.max(max,Number(get(p,M.y))||0)});
var c=document.getElementById('chart');c.textContent='';
pts.forEach(function(p){var v=Number(get(p,M.y))||0;var row=document.createElement('div');row.className='row';
var name=document.createElement('span');name.textContent=String(get(p,M.x)==null?'':get(p,M.x));
var bar=document.createElement('div');bar.className='bar';var f=document.createElement('div');f.className='fill';f.style.width=(v/max*100)+'%';bar.appendChild(f);
var n=document.createElement('span');n.className='n';n.textContent=v;row.appendChild(name);row.appendChild(bar);row.appendChild(n);c.appendChild(row);});}
function onMessage(m){if(!m||m.v!==1)return;if(m.type==='init'||m.type==='theme'){applyTheme(m.theme||{});}if(m.type==='data'){render(m.data);}}
window.addEventListener('message',function(e){var m=e.data;if(m&&m.type==='init'&&e.ports&&e.ports[0]){var port=e.ports[0];
port.onmessage=function(ev){onMessage(ev.data)};onMessage(m);port.postMessage({type:'ready',v:1});}});
</script></body></html>`;
}

/**
 * The Custom HTML version the mock agent offers for a spec, when it has one that draws that
 * spec's data: the repo chart for open pull requests, a bar chart for a chart spec. Others get
 * no HTML offer (offering one is the agent's choice).
 */
export function htmlFor(spec: WidgetSpec): string | undefined {
  if (spec.id === OPEN_PRS_SPEC.id) return AGENT_WIDGET_HTML;
  if (spec.layout.kind === "chart") return chartHtml({ points: spec.layout.points, x: spec.layout.x, y: spec.layout.y });
  return undefined;
}
