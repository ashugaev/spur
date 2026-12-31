import { expect, makeWorkingSession, mockSessions, test } from "./fixtures.js";

const PROJECT = {
  id: "sp",
  name: "Spur",
  configured: true,
  prefix: "spur",
  path: "/tmp/spur",
};
const CATALOG = [
  "frontend-integration",
  "product-documentation",
  "browser-verification",
  "runtime-regression",
].map((name) => ({ name, description: "", color: "#58a6ff" }));
const TARGET = CATALOG[3].name;

test.use({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true });

test("a repeated tap cannot select the option below a removed retired tag", async ({ page }) => {
  const retired = "retired-tag";
  let session = makeWorkingSession({
    id: "spur-mobile-tags",
    project: PROJECT.id,
    slots: { title: "Mobile tags", links: [], tags: [retired] },
  });
  await mockSessions(page, () => [session], [PROJECT]);
  await page.route("**/api/tags", (route) => route.fulfill({ json: { tags: CATALOG } }));
  await page.route(`**/api/sessions/${session.id}`, (route) => route.fulfill({ json: session }));
  const held = Promise.withResolvers<undefined>();
  const mutations: unknown[] = [];
  await page.route(`**/api/sessions/${session.id}/tags`, async (route) => {
    mutations.push(route.request().postDataJSON());
    await held.promise;
    session = { ...session, slots: { links: [], tags: [] } };
    await route.fulfill({ json: session });
  });

  try {
    await page.goto(`/sessions/${session.id}`);
    await page.getByRole("button", { name: "Tags · 1" }).tap();
    const dialog = page.getByRole("dialog", { name: "Tags" });
    const removed = dialog.getByRole("checkbox", { name: retired });
    const following = dialog.getByRole("checkbox", { name: CATALOG[0].name });
    const original = await removed.boundingBox();
    const next = await following.boundingBox();
    if (!original || !next) throw new Error("Tag options have no touch targets");
    const x = original.x + original.width / 2;
    const y = original.y + original.height / 2;
    await page.touchscreen.tap(x, y);
    await expect.poll(() => mutations).toEqual([{ remove: [retired] }]);
    await page.touchscreen.tap(x, y);
    await expect(following).not.toBeChecked();
    await expect(removed).toBeDisabled();
    await expect(removed).not.toBeChecked();
    expect(Math.abs(((await following.boundingBox())?.y ?? -1) - next.y)).toBeLessThan(1);
    held.resolve(undefined);
    await expect(dialog.getByText("0 selected")).toBeVisible();
    expect(mutations).toEqual([{ remove: [retired] }]);
  } finally {
    held.resolve(undefined);
  }
});

for (const theme of ["dark", "light"] as const) {
  for (const selectedCount of [0, 3]) {
    test(`${theme} keeps the same touch target with ${selectedCount} initially selected`, async ({
      page,
    }, testInfo) => {
      let session = makeWorkingSession({
        id: "spur-mobile-tags",
        project: PROJECT.id,
        slots: {
          title: "Mobile tags",
          links: [],
          tags: CATALOG.slice(0, selectedCount).map((tag) => tag.name),
        },
      });
      await page.addInitScript((value) => localStorage.setItem("spur:theme", value), theme);
      await mockSessions(page, () => [session], [PROJECT]);
      await page.route("**/api/tags", (route) => route.fulfill({ json: { tags: CATALOG } }));
      await page.route(`**/api/sessions/${session.id}`, (route) =>
        route.fulfill({ json: session }),
      );
      const firstSave = Promise.withResolvers<undefined>();
      const mutations: { add?: string[]; remove?: string[] }[] = [];
      await page.route(`**/api/sessions/${session.id}/tags`, async (route) => {
        const change = route.request().postDataJSON() as (typeof mutations)[number];
        mutations.push(change);
        if (mutations.length === 1) await firstSave.promise;
        const tags = [...new Set([...(session.slots?.tags ?? []), ...(change.add ?? [])])].filter(
          (tag) => !change.remove?.includes(tag),
        );
        session = { ...session, slots: { links: [], ...session.slots, tags } };
        await route.fulfill({ json: session });
      });

      try {
        await page.goto(`/sessions/${session.id}`);
        if (selectedCount) {
          await page.getByRole("button", { name: `Tags · ${selectedCount}` }).tap();
        } else {
          await page.getByRole("button", { name: "Task actions" }).tap();
          await page.getByText("Add tag", { exact: true }).tap();
        }
        await expect
          .poll(() => page.evaluate(() => document.documentElement.dataset.theme ?? "dark"))
          .toBe(theme);
        const dialog = page.getByRole("dialog", { name: "Tags" });
        const option = dialog.getByRole("checkbox", { name: TARGET });
        await expect(option).toBeVisible();
        await option.scrollIntoViewIfNeeded();
        const before = await option.boundingBox();
        if (!before) throw new Error("Tag checkbox has no touch target");
        const x = before.x + before.width / 2;
        const y = before.y + before.height / 2;
        await page.touchscreen.tap(x, y);
        await expect(option).toBeChecked();
        await expect.poll(() => mutations.length).toBe(1);
        await expect(dialog.getByText(`${selectedCount + 1} selected`)).toBeVisible();
        const after = await option.boundingBox();
        expect(Math.abs((after?.y ?? -1) - before.y)).toBeLessThan(1);
        await page.screenshot({ path: testInfo.outputPath("held-save.png") });
        await page.touchscreen.tap(x, y);
        await expect(option).not.toBeChecked();
        const afterRemoval = await option.boundingBox();
        expect(Math.abs((afterRemoval?.y ?? -1) - before.y)).toBeLessThan(1);
        expect(mutations).toEqual([{ add: [TARGET] }]);
        firstSave.resolve(undefined);
        await expect.poll(() => mutations).toEqual([{ add: [TARGET] }, { remove: [TARGET] }]);
        await expect(dialog.getByText(`${selectedCount} selected`)).toBeVisible();
        await option.tap();
        await expect(option).toBeChecked();
        const chips = dialog.getByRole("group", { name: "Selected tags" });
        await chips.scrollIntoViewIfNeeded();
        await expect(chips).toBeInViewport({ ratio: 1 });
        await expect
          .poll(() => mutations)
          .toEqual([{ add: [TARGET] }, { remove: [TARGET] }, { add: [TARGET] }]);
      } finally {
        firstSave.resolve(undefined);
      }
    });
  }
}
