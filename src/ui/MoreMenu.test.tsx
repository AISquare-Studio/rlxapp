import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import { OPEN_PRS_SPEC } from "../core/widgetExamples.ts";
import { browserPlatform } from "../platform/index.ts";
import { DEFAULT_SETTINGS } from "../state/model.ts";
import { fakeServices } from "../test/fakeServices.ts";
import { Modal } from "./Modal.tsx";
import { MoreMenu } from "./MoreMenu.tsx";
import { openDashboard } from "../test/dashboard.ts";

beforeEach(() => localStorage.clear());

function open(label = "More actions") {
  const trigger = screen.getByRole("button", { name: label });
  fireEvent.click(trigger);
  return { trigger, items: screen.getAllByRole("menuitem") };
}

describe("the ⋯ menu's keyboard (F9)", () => {
  it("jumps to the first and last item with Home and End", () => {
    render(<MoreMenu label="More actions" items={["Pause", "Edit", "Open channel"].map((label) => ({ label, onSelect: () => {} }))} />);
    const { items } = open();
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0]!, { key: "End" });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(items[2]!, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
    // The arrows still wrap.
    fireEvent.keyDown(items[0]!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[2]);
  });

  it("skips disabled items for Home and End", () => {
    render(
      <MoreMenu
        label="More actions"
        items={[
          { label: "Wake now", disabled: true, onSelect: () => {} },
          { label: "Pause", onSelect: () => {} },
          { label: "Edit", onSelect: () => {} },
        ]}
      />,
    );
    const { items } = open();
    fireEvent.keyDown(items[1]!, { key: "End" });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(items[2]!, { key: "Home" });
    expect(document.activeElement).toBe(items[1]);
  });

  it("returns focus to the ⋯ button after a choice, and after Escape", () => {
    const pause = vi.fn<() => void>();
    render(<MoreMenu label="More actions" items={[{ label: "Pause", onSelect: pause }, { label: "Edit", onSelect: () => {} }]} />);
    const first = open();
    fireEvent.click(first.items[0]!);
    expect(pause).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(first.trigger);

    const second = open();
    fireEvent.keyDown(second.items[0]!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(second.trigger);
  });

  it("keeps focus on a widget's ⋯ button after Refresh now", async () => {
    const widgets = [{ id: "w-prs", type: "declarative" as const, spec: OPEN_PRS_SPEC }];
    render(<App platform={browserPlatform} {...fakeServices({ settings: { ...DEFAULT_SETTINGS, widgets }, stepMs: 20 })} />);
    await openDashboard();
    const tile = await screen.findByRole("region", { name: "Open pull requests" });
    await within(tile).findByTestId("decl-turn");
    const trigger = within(tile).getByRole("button", { name: "More actions for Open pull requests" });
    fireEvent.click(trigger);
    fireEvent.click(within(tile).getByRole("menuitem", { name: "Refresh now" }));
    expect(within(tile).queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("gives focus back to the ⋯ button when a dialog one of its items opened closes", () => {
    function Harness() {
      const [editing, setEditing] = useState(false);
      return (
        <>
          <MoreMenu label="More actions" items={[{ label: "Edit", onSelect: () => setEditing(true) }]} />
          {editing ? (
            <Modal
              title="Edit"
              onClose={() => setEditing(false)}
              footer={
                <button type="button" className="button" onClick={() => setEditing(false)}>
                  Cancel
                </button>
              }
            >
              <p>Edit it here.</p>
            </Modal>
          ) : null}
        </>
      );
    }
    render(<Harness />);
    const { trigger } = open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    const dialog = screen.getByRole("dialog", { name: "Edit" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
