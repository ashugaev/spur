import { test, expect, type Page, mockSessions, type ProjectInfo } from "./fixtures.js";
import { chooseSpawnProject } from "./fixtures/spawn-controls.js";

const DEFAULT_PROJECTS: ProjectInfo[] = [{ id: "my-project", name: "my-project" }];

async function openSpawnSlashMenu(page: Page) {
  await mockSessions(page, [], DEFAULT_PROJECTS);
  await page.route("**/api/preflight", (route) =>
    route.fulfill({ json: { branch: "feature/slash-fixture" } }),
  );
  await page.route("**/api/projects/my-project/slash-commands?agent=claude", (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        agent: "claude",
        commands: [
          {
            id: "compact",
            label: "/compact",
            insertText: "/compact",
            detail: "Summarize the chat",
            source: "built-in",
            kind: "command",
          },
          {
            id: "review",
            label: "/review",
            insertText: "/review",
            detail: "Run the review flow",
            source: "built-in",
            kind: "command",
          },
        ],
        skills: [
          {
            id: "planner",
            label: "$planner",
            insertText: "$planner",
            detail: "Plan the work",
            source: "user",
            kind: "skill",
          },
        ],
        agents: [],
      }),
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: /spawn session/i }).click();
  await chooseSpawnProject(page, "my-project");
  const prompt = page.getByRole("textbox", { name: "Prompt..." });
  await prompt.fill("/");
  const suggestions = page.getByRole("listbox", { name: "Slash suggestions" });
  await expect(suggestions).toBeVisible();
  return { prompt, suggestions };
}

// D7f: Slash suggestions search
test.describe("D7f: Slash suggestions search", () => {
  test("filters suggestions as the active slash token changes", async ({ page }) => {
    const { prompt, suggestions } = await openSpawnSlashMenu(page);
    await expect(suggestions.getByRole("option")).toHaveCount(3);

    await prompt.fill("/planner");
    await expect(suggestions.getByRole("option")).toHaveCount(1);
    await expect(suggestions.getByRole("option", { name: "$planner", exact: true })).toBeVisible();
    await expect(suggestions.getByRole("option", { name: "/compact", exact: true })).toHaveCount(0);

    await prompt.fill("/");
    await expect(suggestions.getByRole("option")).toHaveCount(3);
  });

  test("keeps favorites pinned to the top within the filtered results", async ({ page }) => {
    const { prompt, suggestions } = await openSpawnSlashMenu(page);

    await suggestions.getByRole("option", { name: "/review", exact: true }).hover();
    await suggestions.getByRole("button", { name: "Add favorite /review" }).click();
    const favorites = suggestions.getByRole("group", { name: "Favorites" });
    await expect(favorites.getByRole("option", { name: "/review", exact: true })).toBeVisible();

    await prompt.fill("/review");
    await expect(favorites.getByRole("option", { name: "/review", exact: true })).toBeVisible();
    await expect(suggestions.getByRole("option").first()).toHaveAccessibleName("/review");
    await expect(suggestions.getByRole("option")).toHaveCount(1);
  });
});
