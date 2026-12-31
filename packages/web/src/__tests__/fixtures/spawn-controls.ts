import { fireEvent, screen, within } from "@testing-library/react";

export function spawnProject() {
  return screen.getByRole("button", { name: "Spawn project" });
}

export function selectSpawnProject(name: string) {
  fireEvent.click(spawnProject());
  fireEvent.click(within(screen.getByRole("dialog", { name: "Projects" })).getByText(name));
}

export function spawnOptions() {
  const trigger = screen.getByRole("button", { name: /^Options/ });
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  return trigger;
}

export function workspaceRadio(name: "Worktree" | "Shared") {
  spawnOptions();
  return screen.getByRole("radio", { name });
}

export function spawnSubmit() {
  return screen.getByRole("button", { name: /^(Spawn|Spawning session)$/ });
}

export function spawnAgentTrigger() {
  return screen.getByRole("button", { name: "Spawn agent" });
}

export function chooseSpawnAccount(name: string | RegExp, provider?: string) {
  const trigger = spawnAgentTrigger();
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("button", { name: /Agent and account/ }));
  const choices = provider ? within(screen.getByRole("group", { name: provider })) : screen;
  fireEvent.click(choices.getByRole("menuitemradio", { name }));
}
