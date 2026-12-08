import { useId, useMemo, useState } from "react";
import { checkConfig, defaultConfig, searchCatalog, type CatalogEntry, type Schema } from "../core/dashboards/catalog.ts";
import { useApp } from "../state/context.ts";
import { Icon, type IconName } from "../ui/Icon.tsx";
import { Modal } from "../ui/Modal.tsx";

const ICONS: Record<string, IconName> = { clock: "clock", timer: "reset", stopwatch: "play", pomodoro: "sparkle", alarm: "bell" };
const DAY_LABELS: [string, string][] = [
  ["mon", "Mon"],
  ["tue", "Tue"],
  ["wed", "Wed"],
  ["thu", "Thu"],
  ["fri", "Fri"],
  ["sat", "Sat"],
  ["sun", "Sun"],
];

/** The system's time zones, for the clock's second zone (none if the webview can't list them). */
function timeZones(): string[] {
  try {
    return (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  } catch {
    return [];
  }
}

/**
 * Add widget: the built-in catalog with a search over titles, descriptions and keywords (the same
 * list agents will search), then the picked widget's settings, drawn from its config schema.
 * In the browser preview, "Ask an agent" is offered too (the app has no agent runs of its own).
 */
export function CatalogDialog({ dashboardId, onClose, onAsk }: { dashboardId: string; onClose: () => void; onAsk?: () => void }) {
  const { core, toast } = useApp();
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<CatalogEntry | null>(null);
  const found = useMemo(() => searchCatalog(query), [query]);

  const add = (entry: CatalogEntry, config: Record<string, unknown>) => {
    core
      .applyDashboards({ op: "add_widget", dashboard_id: dashboardId, widget: { kind: "builtin", type: entry.id, config } })
      .then(() => {
        onClose();
        toast(`Added ${entry.title}`, "success");
      })
      .catch((error: unknown) => toast(error instanceof Error ? error.message : String(error), "warning"));
  };

  if (picked) return <ConfigStep entry={picked} onBack={() => setPicked(null)} onClose={onClose} onAdd={(config) => add(picked, config)} />;

  return (
    <Modal title="Add a widget" onClose={onClose}>
      <label className="field catalog__search">
        <span className="visually-hidden">Search widgets</span>
        <input type="search" placeholder="Search widgets" aria-label="Search widgets" value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      {found.length ? (
        <ul className="catalog" aria-label="Built-in widgets">
          {found.map((entry) => (
            <li key={entry.id}>
              <button type="button" className="catalog__item" onClick={() => setPicked(entry)}>
                <span className="catalog__title">
                  <Icon name={ICONS[entry.id] ?? "grid"} size={16} /> <strong>{entry.title}</strong>
                </span>
                <span className="muted">{entry.description}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted empty-quiet">No built-in widget matches “{query.trim()}”.</p>
      )}
      {onAsk ? (
        <button type="button" className="button catalog__ask" onClick={onAsk}>
          <Icon name="sparkle" size={16} /> Ask an agent to make a widget
        </button>
      ) : null}
    </Modal>
  );
}

/** One built-in's settings, from its schema: a check box, a number, a time, a zone, text or days. */
function ConfigStep({ entry, onBack, onClose, onAdd }: { entry: CatalogEntry; onBack: () => void; onClose: () => void; onAdd: (config: Record<string, unknown>) => void }) {
  const [config, setConfig] = useState<Record<string, unknown>>(() => defaultConfig(entry.id));
  const id = useId();
  const properties = Object.entries(entry.config.properties ?? {});
  const set = (key: string, value: unknown) =>
    setConfig((current) => {
      const next = { ...current };
      if (value === undefined || value === "") delete next[key];
      else next[key] = value;
      return next;
    });
  const checked = checkConfig(entry.id, config);
  const problem = checked.ok ? null : checked.errors.map((e) => `${titleOf(entry, e.path)} ${e.message}`).join("; ");
  return (
    <Modal
      title={`Add ${entry.title}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="button" onClick={onBack}>
            Back
          </button>
          <button type="button" className="button button--primary" disabled={!checked.ok} onClick={() => checked.ok && onAdd(checked.config)}>
            Add
          </button>
        </>
      }
    >
      <p className="muted catalog__about">{entry.description}</p>
      {properties.length === 0 ? <p className="muted empty-quiet">Nothing to set.</p> : null}
      {properties.map(([key, schema]) => (
        <SchemaField key={key} id={`${id}-${key}`} name={key} schema={schema} value={config[key]} onChange={(value) => set(key, value)} />
      ))}
      {problem ? (
        <p className="muted catalog__problem" role="status">
          {problem}
        </p>
      ) : null}
    </Modal>
  );
}

function titleOf(entry: CatalogEntry, path: string): string {
  const key = path.replace(/^config\./, "").replace(/\[\d+\]$/, "");
  return entry.config.properties?.[key]?.title ?? key;
}

function SchemaField({ id, name, schema, value, onChange }: { id: string; name: string; schema: Schema; value: unknown; onChange: (value: unknown) => void }) {
  const label = schema.title ?? name;
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "boolean") {
    return (
      <label className="check catalog__field">
        <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
        <span>{label}</span>
      </label>
    );
  }
  if (type === "integer") {
    return (
      <label className="field field--inline catalog__field" htmlFor={id}>
        <span>{label}</span>
        <input id={id} type="number" min={schema.minimum} max={schema.maximum} value={typeof value === "number" ? value : ""} onChange={(e) => onChange(e.target.value === "" ? undefined : Number(e.target.value))} />
      </label>
    );
  }
  if (type === "array") {
    const days = Array.isArray(value) ? (value as string[]) : [];
    const toggle = (day: string, on: boolean) => onChange(DAY_LABELS.map(([d]) => d).filter((d) => (d === day ? on : days.includes(d))));
    return (
      <fieldset className="field-group catalog__field">
        <legend>{label}</legend>
        <div className="catalog__days">
          {DAY_LABELS.map(([day, short]) => (
            <label key={day} className="check">
              <input type="checkbox" checked={days.includes(day)} onChange={(e) => toggle(day, e.target.checked)} />
              <span>{short}</span>
            </label>
          ))}
        </div>
        {schema.description ? <p className="muted catalog__hint">{schema.description}</p> : null}
      </fieldset>
    );
  }
  const text = typeof value === "string" ? value : "";
  if (schema.format === "time") {
    return (
      <label className="field field--inline catalog__field" htmlFor={id}>
        <span>{label}</span>
        <input id={id} type="time" value={text} onChange={(e) => onChange(e.target.value)} />
      </label>
    );
  }
  const zones = schema.format === "time-zone" ? timeZones() : [];
  return (
    <label className="field catalog__field" htmlFor={id}>
      <span>
        {label} <span className="muted">(optional)</span>
      </span>
      <input id={id} type="text" maxLength={schema.maxLength} placeholder={schema.format === "time-zone" ? "Europe/London" : ""} list={zones.length ? `${id}-zones` : undefined} value={text} onChange={(e) => onChange(e.target.value.trim() === "" ? undefined : e.target.value)} />
      {zones.length ? (
        <datalist id={`${id}-zones`}>
          {zones.map((zone) => (
            <option key={zone} value={zone} />
          ))}
        </datalist>
      ) : null}
    </label>
  );
}
