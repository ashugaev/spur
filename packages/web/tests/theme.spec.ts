import {
  test,
  expect,
  type Page,
  mockSessions,
  mockTagCatalog,
  gotoMocked,
  makeWorkingSession,
  type ProjectInfo,
} from "./fixtures.js";

type FirstFrame = { dataTheme: string | null; colorScheme: string };

function recordFirstFrame() {
  requestAnimationFrame(() => {
    (window as typeof window & { firstThemeFrame?: FirstFrame }).firstThemeFrame = {
      dataTheme: document.documentElement.getAttribute("data-theme"),
      colorScheme: document.documentElement.style.colorScheme,
    };
  });
}

async function prepare(
  page: Parameters<typeof mockSessions>[0],
  stored: string | null,
  os: "light" | "dark",
) {
  await page.emulateMedia({ colorScheme: os });
  await page.addInitScript((value) => {
    if (value === null) localStorage.removeItem("spur:theme");
    else localStorage.setItem("spur:theme", value);
  }, stored);
  await page.addInitScript(recordFirstFrame);
  await mockTagCatalog(page);
  await mockSessions(page, []);
  await page.goto("/");
}

/** Theme lives in the footer ⋮ menu as a three-way radio group. */
async function openTheme(page: Page) {
  await page.getByRole("button", { name: /^More/ }).click();
  return page.getByRole("radiogroup", { name: "Theme" });
}

test("served HTML runs the theme bootstrap in head before hydration", async ({ page }) => {
  const response = await page.request.get("/");
  const html = await response.text();
  const bootstrap = html.indexOf('localStorage.getItem("spur:theme")');
  const headClose = html.indexOf("</head>");
  expect(bootstrap).toBeGreaterThan(-1);
  expect(headClose).toBeGreaterThan(bootstrap);
});

for (const [stored, os, expected] of [
  [null, "light", "light"],
  ["auto", "dark", "dark"],
  ["light", "dark", "light"],
  ["dark", "light", "dark"],
] as const) {
  test(`first frame resolves ${stored ?? "absent/Auto"} with OS ${os} to ${expected}`, async ({
    page,
  }) => {
    await prepare(page, stored, os);
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as typeof window & { firstThemeFrame?: FirstFrame }).firstThemeFrame,
        ),
      )
      .toEqual({ dataTheme: expected === "light" ? "light" : null, colorScheme: expected });
    await expect(page.locator("html")).toHaveCSS("color-scheme", expected);
  });
}

test("Auto follows an OS change in an open tab; fixed mode ignores later changes", async ({
  page,
}) => {
  await prepare(page, "auto", "light");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).not.toHaveAttribute("data-theme");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  const group = await openTheme(page);
  await expect(group.getByRole("radio", { name: "Auto" })).toHaveAttribute("aria-checked", "true");
  await group.getByRole("radio", { name: "Light" }).click();
  await page.emulateMedia({ colorScheme: "light" });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
});

test("persisted Auto resolves the changed OS before the first frame on reload", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.addInitScript(recordFirstFrame);
  await mockTagCatalog(page);
  await mockSessions(page, []);
  await page.goto("/");
  const group = await openTheme(page);
  await group.getByRole("radio", { name: "Dark" }).click();
  await group.getByRole("radio", { name: "Auto" }).click();
  expect(await page.evaluate(() => localStorage.getItem("spur:theme"))).toBe("auto");

  for (const os of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: os });
    await page.reload();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as typeof window & { firstThemeFrame?: FirstFrame }).firstThemeFrame,
        ),
      )
      .toEqual({ dataTheme: os === "light" ? "light" : null, colorScheme: os });
    expect(await page.evaluate(() => localStorage.getItem("spur:theme"))).toBe("auto");
  }
});

test("stored Light and the project filter survive reload", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("spur:theme", "light"));
  await mockTagCatalog(page);
  const projects: ProjectInfo[] = [{ id: "test-project", name: "test-project" }];
  await gotoMocked(page, "/?project=test-project", [makeWorkingSession()], projects);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.getByRole("button", { name: /^Project filter:/ })).toHaveAccessibleName(
    "Project filter: test-project",
  );
});

for (const mode of ["auto", "light", "dark"] as const) {
  for (const os of ["light", "dark"] as const) {
    test(`${mode} menu with OS ${os} has one selection`, async ({ page }) => {
      await prepare(page, mode, os);
      const group = await openTheme(page);
      await expect(page.getByRole("checkbox", { name: "Auto theme" })).toHaveCount(0);
      for (const [name, value] of [
        ["Auto", "auto"],
        ["Light", "light"],
        ["Dark", "dark"],
      ] as const) {
        await expect(group.getByRole("radio", { name })).toHaveAttribute(
          "aria-checked",
          String(mode === value),
        );
      }
      await expect(page.locator("html")).toHaveCSS("color-scheme", mode === "auto" ? os : mode);
    });
  }
}

test("segmented theme fits the 240px menu, stores each pick, and Escape restores focus", async ({
  page,
}) => {
  await prepare(page, "light", "dark");
  const trigger = page.getByRole("button", { name: /^More/ });
  const group = await openTheme(page);
  const box = (await group.boundingBox())!;
  expect(box.width).toBe(218);
  expect(box.height).toBe(23);
  for (const [name, stored] of [
    ["Dark", "dark"],
    ["Auto", "auto"],
    ["Light", "light"],
  ] as const) {
    await group.getByRole("radio", { name }).click();
    expect(await page.evaluate(() => localStorage.getItem("spur:theme"))).toBe(stored);
    await expect(group).toBeVisible();
  }
  await group.getByRole("radio", { name: "Dark" }).focus();
  await page.keyboard.press("Escape");
  await expect(group).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("keyboard reaches Auto, Light, and Dark in order", async ({ page }) => {
  await prepare(page, "auto", "light");
  const trigger = page.getByRole("button", { name: /^More/ });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const group = page.getByRole("radiogroup", { name: "Theme" });
  // Tab order: Cron jobs (the menu's one stop), then the checked radio only.
  await page.keyboard.press("Tab");
  await expect(page.getByRole("menuitem", { name: "Cron jobs" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(group.getByRole("radio", { name: "Auto" })).toBeFocused();
  // Arrows move and select, as a radio group does.
  await page.keyboard.press("ArrowRight");
  await expect(group.getByRole("radio", { name: "Light" })).toBeFocused();
  await expect(group.getByRole("radio", { name: "Light" })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowRight");
  await expect(group.getByRole("radio", { name: "Dark" })).toBeFocused();
  await expect(group.getByRole("radio", { name: "Dark" })).toHaveAttribute("aria-checked", "true");
  expect(await page.evaluate(() => localStorage.getItem("spur:theme"))).toBe("dark");
});

test("hover opens, click pins, and focus leaving the menu dismisses it", async ({ page }) => {
  await prepare(page, "auto", "dark");
  const trigger = page.getByRole("button", { name: /^More/ });
  const menu = page.getByRole("menu", { name: "More" });
  await trigger.hover();
  await expect(menu).toBeVisible();
  await page.mouse.move(10, 10);
  await expect(menu).toBeHidden();

  await trigger.click();
  await page.mouse.move(10, 10);
  await expect(menu).toBeVisible();
  await page.getByRole("radio", { name: "Auto" }).focus();
  await page.getByRole("button", { name: /^Project filter:/ }).focus();
  await expect(menu).toBeHidden();
});

test.describe("touch theme menu", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("tap outside dismisses the pinned menu", async ({ page }) => {
    await prepare(page, "auto", "dark");
    await page.getByRole("button", { name: /^More/ }).tap();
    const menu = page.getByRole("menu", { name: "More" });
    await expect(menu).toBeVisible();
    await page.touchscreen.tap(10, 10);
    await expect(menu).toBeHidden();
  });
});
