import { describe, expect, it } from "vitest";
import { actorName } from "./select.ts";

/** Who made a change, as the screens say it. */
describe("actorName", () => {
  const projects = [
    { id: "prj_dc5f4552fdab5ebd667b3a52", codename: "rlx-app" },
    { id: "prj_preview_app", codename: null },
  ];

  it("says You for the person", () => {
    expect(actorName("user", projects)).toBe("You");
  });

  it("shows a fleet agent's label, and its project's codename when the fleet lists the project", () => {
    expect(actorName("agent:prj_dc5f4552fdab5ebd667b3a52.coder-tools", projects)).toBe("coder-tools (rlx-app)");
    // A project without a codename, or one the fleet doesn't list: the label alone, never the id.
    expect(actorName("agent:prj_preview_app.helper", projects)).toBe("helper");
    expect(actorName("agent:prj_0123456789abcdef.coder.2", projects)).toBe("coder.2");
    expect(actorName("agent:prj_dc5f4552fdab5ebd667b3a52.coder-tools")).toBe("coder-tools");
  });

  it("shows any other label as it is", () => {
    expect(actorName("agent:helper", projects)).toBe("helper");
    expect(actorName("agent:project.label", projects)).toBe("project.label");
  });
});
