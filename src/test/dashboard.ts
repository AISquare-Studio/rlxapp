/** The app opens on the fleet: UI tests of a dashboard go there first, as a person would. */
import { fireEvent, screen, within } from "@testing-library/react";

/** Opens a dashboard from the sidebar's list: "Main", the old Dashboard's, by default. */
export async function openDashboard(name = "Main"): Promise<void> {
  const nav = await screen.findByRole("navigation", { name: "Navigation" });
  const list = await within(nav).findByRole("list", { name: "Dashboards" });
  fireEvent.click(await within(list).findByRole("button", { name }));
  await screen.findByRole("heading", { level: 1, name });
}
