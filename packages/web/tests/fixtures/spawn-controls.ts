import { expect, type Locator, type Page } from "../fixtures.js";
import type { AgentName } from "../../src/lib/agents.js";

export async function chooseSpawnProject(page: Page, displayLabel: string) {
  const trigger = page.getByRole("button", { name: "Spawn project", exact: true });
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
  const projects = page.getByRole("dialog", { name: "Projects", exact: true });
  await projects.getByRole("button", { name: displayLabel, exact: true }).click();
  await expect(projects).toBeHidden();
}

export async function openSpawnOptions(page: Page) {
  const trigger = page.getByRole("button", { name: "Options", exact: true });
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
  return page.getByRole("dialog", { name: "Spawn options", exact: true });
}

export async function openSpawnModelMenu(page: Page, agentLabel = "Spawn agent") {
  const trigger = page.getByRole("button", { name: agentLabel, exact: true });
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
  return page.getByRole("dialog", { name: "Agent, account and model", exact: true });
}

export async function chooseSpawnAgent(page: Page, provider: AgentName, agentLabel?: string) {
  const panel = await openSpawnModelMenu(page, agentLabel);
  const trigger = panel.getByRole("button", { name: "Agent and account", exact: true });
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
  const choices = panel.getByRole("menu", { name: "Agent and account choices", exact: true });
  if (provider === "claude" || provider === "codex") {
    const group = choices.getByRole("group", {
      name: provider === "claude" ? "Claude" : "Codex",
      exact: true,
    });
    await group.getByRole("menuitemradio", { name: /^(Claude|Codex) Auto$/ }).click();
  } else {
    await choices
      .getByRole("menuitemradio", {
        name: provider === "cursor" ? "Cursor No accounts" : "OpenCode No accounts",
        exact: true,
      })
      .click();
  }
  await expect(choices).toBeHidden();
  return panel;
}

export async function closeSpawnPanel(page: Page, panel: Locator) {
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
}
