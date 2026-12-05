/** The app opens on Developer: UI tests of the Dashboard go there first, as a person would. */
import { fireEvent, screen, within } from "@testing-library/react";

export async function openDashboard(): Promise<void> {
  const nav = await screen.findByRole("navigation", { name: "Navigation" });
  fireEvent.click(within(nav).getByRole("button", { name: "Dashboard" }));
  await screen.findByRole("heading", { level: 1, name: "Dashboard" });
}
