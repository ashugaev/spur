import {
  test,
  expect,
  makeStoppedSession,
  makeWorkingSession,
  mockSessions,
  gotoMocked,
  type Page,
} from "./fixtures.js";

// Header controls share one row but not one exact pixel — the 17px brand
// glyph sits inside a row of 28px (h-7) controls, so `items-center` offsets
// its bounding-box `y` by roughly half the height difference even though it
// is visually on the same line. A wrapped (multi-row) header would differ by
// a full row height instead, so a generous single-digit tolerance still
// catches real wrapping while tolerating the icon/control height mismatch.
const ROW_BAND_TOLERANCE_PX = 12;

function expectOneRowBand(boxes: ({ y: number } | null)[]) {
  for (const box of boxes) {
    expect(box).not.toBeNull();
  }
  const present = boxes.filter((box): box is { y: number } => box !== null);
  if (present.length !== boxes.length) {
    throw new Error("Expected every header control to have a bounding box");
  }
  const ys = present.map((box) => box.y);
  expect(Math.max(...ys) - Math.min(...ys)).toBeLessThanOrEqual(ROW_BAND_TOLERANCE_PX);
}

// env(safe-area-inset-bottom) is 0 in a desktop browser; an inline value on the
// root overrides the :root token the same way a notched phone would set it.
async function setSafeBottom(page: Page, value: string) {
  await page.evaluate((inset) => {
    document.documentElement.style.setProperty("--safe-bottom", inset);
  }, value);
}

// R1: Mobile (<640px)
test.describe("R1: Mobile viewport", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("header visible at mobile width", async ({ page }) => {
    await mockSessions(page, [makeWorkingSession({ id: "mob-1" })]);
    await page.goto("/");
    await expect(page.getByRole("img", { name: "Spur" })).toBeVisible();
  });

  test("dashboard header bar and main use 8px side padding", async ({ page }) => {
    await mockSessions(page, [makeWorkingSession({ id: "mob-pad" })]);
    await page.goto("/");
    await expect(page.locator("main")).toHaveCSS("padding-left", "8px");
    await expect(page.locator("header > div").first()).toHaveCSS("padding-left", "8px");
  });

  test("Spawn Session button visible on mobile", async ({ page }) => {
    await mockSessions(page, []);
    await page.goto("/");
    await expect(page.getByRole("button", { name: /spawn session/i })).toBeVisible();
  });

  test("busy spawn keeps its mobile width and stops motion when reduced", async ({
    page,
  }, testInfo) => {
    await mockSessions(page, [], [{ id: "my-project", name: "my-project" }]);
    await page.route("**/api/preflight", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ branch: "feature/mobile-loader" }),
      });
    });
    let releaseSpawn: (() => void) | undefined;
    const spawnReady = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    await page.route("**/api/spawn", async (route) => {
      await spawnReady;
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(makeWorkingSession({ id: "mobile-loader" })),
      });
    });
    await page.goto("/");
    await page.getByRole("button", { name: /spawn session/i }).click();
    await page.getByRole("combobox", { name: "Spawn project" }).selectOption("my-project");
    const idleButton = page.getByRole("button", { name: /^spawn$/i });
    const idleBox = await idleButton.boundingBox();

    await page.emulateMedia({ reducedMotion: "reduce" });
    await idleButton.click();
    const busyButton = page.getByRole("button", { name: "Spawning session" });
    const busyBox = await busyButton.boundingBox();
    expect(idleBox?.width).toBe(busyBox?.width);
    expect(idleBox?.height).toBe(busyBox?.height);
    await expect(busyButton.locator(".voice-spinner")).toHaveCSS("animation-name", "none");
    await page.screenshot({ path: testInfo.outputPath("spawn-busy-mobile-reduced.png") });
    releaseSpawn?.();
  });

  test("spawn draft survives mobile close and full reload", async ({ page }) => {
    await mockSessions(page, [], [{ id: "my-project", name: "my-project" }]);
    let settledPreflights = 0;
    await page.route("**/api/preflight", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ branch: "feature/auto-branch" }),
      });
      settledPreflights += 1;
    });
    await page.goto("/");

    await page.getByRole("button", { name: /spawn session/i }).click();
    await page.getByRole("combobox", { name: "Spawn project" }).selectOption("my-project");
    await page.getByPlaceholder("Prompt...").fill("Keep mobile draft");
    await page.getByLabel("branch name").fill("feature/mobile-draft");
    await page.getByLabel("Plan").check();
    await expect.poll(() => settledPreflights).toBe(1);
    await expect(page.getByLabel("branch name")).toHaveValue("feature/mobile-draft");
    await page.getByRole("button", { name: "Close" }).click();

    await page.getByRole("button", { name: /spawn session/i }).click();
    await expect.poll(() => settledPreflights).toBe(1);
    await expect(page.getByPlaceholder("Prompt...")).toHaveValue("Keep mobile draft");
    await expect(page.getByLabel("branch name")).toHaveValue("feature/mobile-draft");
    await page.getByRole("button", { name: "Close" }).click();

    await page.reload();
    await page.getByRole("button", { name: /spawn session/i }).click();
    await expect.poll(() => settledPreflights).toBe(2);
    await expect(page.getByPlaceholder("Prompt...")).toHaveValue("Keep mobile draft");
    await expect(page.getByLabel("branch name")).toHaveValue("feature/mobile-draft");
    await expect(page.getByLabel("Plan")).toBeChecked();
  });

  // Design acceptance criteria 1-3: the header collapses to a single row at
  // every width, the spawn FAB is reachable, and nothing overflows.
  test("header controls share one y-band, the FAB is visible, and there is no horizontal scroll", async ({
    page,
  }) => {
    await mockSessions(page, [makeWorkingSession({ id: "mob-band-1" })]);
    await page.goto("/");

    const glyph = page.getByRole("img", { name: "Spur" });
    const filtersTrigger = page.getByRole("button", { name: "Filters" });
    const searchInput = page.getByPlaceholder("Filter...");
    const shepherd = page.getByRole("button", { name: "Spawn Shepherd" });
    const fab = page.getByRole("button", { name: "Spawn Session" });

    const [glyphBox, filtersBox, searchBox, shepherdBox] = await Promise.all([
      glyph.boundingBox(),
      filtersTrigger.boundingBox(),
      searchInput.boundingBox(),
      shepherd.boundingBox(),
    ]);
    expectOneRowBand([glyphBox, filtersBox, searchBox, shepherdBox]);

    await expect(fab).toBeVisible();

    // The header spawn button is replaced by the FAB below md — only one
    // "Spawn Session" node should exist at this width.
    await expect(page.getByRole("button", { name: "Spawn Session" })).toHaveCount(1);

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    const innerWidth = await page.evaluate(() => window.innerWidth);
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);

    // The FAB stays reachable after scrolling to the bottom of the list.
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect(fab).toBeVisible();

    // No horizontal scroll with the Filters modal open either.
    await filtersTrigger.click();
    await expect(page.getByRole("dialog", { name: "Filters" })).toBeVisible();
    const scrollWidthOpen = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scrollWidthOpen).toBeLessThanOrEqual(innerWidth);
  });

  test("footer edge padding uses safe-area insets", async ({ page }) => {
    await mockSessions(page, [makeWorkingSession({ id: "mob-safe-1" })]);
    await page.goto("/");

    const footer = page.getByRole("contentinfo");
    await expect(footer).toBeVisible();
    const className = await footer.getAttribute("class");
    expect(className).not.toContain("pb-[");

    // env() resolves to 0 in a normal browser, so the max() falls back to the
    // base padding. A non-zero value proves the arbitrary-value calc() is valid
    // CSS and the declaration was not silently dropped.
    const padding = await footer.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return {
        left: parseFloat(style.paddingLeft),
        right: parseFloat(style.paddingRight),
        bottom: parseFloat(style.paddingBottom),
      };
    });
    expect(padding.left).toBeGreaterThanOrEqual(8);
    expect(padding.right).toBeGreaterThanOrEqual(8);
    expect(padding.bottom).toBe(4);
  });

  test("footer stays one row at 320/375/393 with safe-bottom 0 and 34px", async ({ page }) => {
    await mockSessions(page, [makeWorkingSession({ id: "mob-footer-row" })]);
    await page.goto("/");
    const footer = page.getByRole("contentinfo");
    const rowControls = [
      footer.getByRole("button", { name: "Show aggregated system status" }),
      footer.getByRole("button", { name: "Cron jobs" }),
      footer.getByRole("button", { name: "Usage" }),
      footer.getByRole("button", { name: "More footer controls", exact: true }),
    ];
    const fab = page.getByRole("button", { name: "Spawn Session" });

    for (const width of [320, 375, 393]) {
      for (const inset of ["0px", "34px"]) {
        await page.setViewportSize({ width, height: 844 });
        await setSafeBottom(page, inset);

        for (const control of rowControls) await expect(control).toBeVisible();
        for (const name of ["Theme", "Manage agent accounts", /^Show Spur version information/]) {
          await expect(footer.getByRole("button", { name })).toBeHidden();
        }

        const footerBox = await footer.boundingBox();
        if (!footerBox) throw new Error("Expected footer bounds");
        expect(footerBox.height, `${width}px / ${inset}`).toBeLessThanOrEqual(28);
        const centers = await Promise.all(
          rowControls.map(async (control) => {
            const box = await control.boundingBox();
            if (!box) throw new Error("Expected footer control bounds");
            return box.y + box.height / 2;
          }),
        );
        expect(
          Math.max(...centers) - Math.min(...centers),
          `${width}px / ${inset}`,
        ).toBeLessThanOrEqual(2);
        const scroll = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        expect(scroll.scrollWidth).toBeLessThanOrEqual(scroll.innerWidth);
        const fabBox = await fab.boundingBox();
        if (!fabBox) throw new Error("Expected FAB bounds");
        expect(fabBox.y + fabBox.height).toBeLessThanOrEqual(footerBox.y);
      }
    }
  });

  test("footer strip opens above the footer aligned to the inset edge", async ({ page }) => {
    await mockSessions(page, []);
    await page.goto("/");
    const footer = page.getByRole("contentinfo");
    const more = footer.getByRole("button", { name: "More footer controls", exact: true });
    const strip = page.getByTestId("status-bar-more-strip");

    for (const inset of ["0px", "34px"]) {
      await setSafeBottom(page, inset);
      await more.click();
      await expect(more).toHaveAttribute("aria-expanded", "true");
      await expect(strip).toBeVisible();
      for (const name of ["Theme", "Manage agent accounts", /^Show Spur version information/]) {
        await expect(strip.getByRole("button", { name })).toBeVisible();
      }

      const geometry = await footer.evaluate((node) => ({
        top: node.getBoundingClientRect().top,
        paddingRight: parseFloat(getComputedStyle(node).paddingRight),
        innerWidth: window.innerWidth,
      }));
      const stripBox = await strip.boundingBox();
      if (!stripBox) throw new Error("Expected strip bounds");
      expect(
        Math.abs(stripBox.x + stripBox.width - (geometry.innerWidth - geometry.paddingRight)),
        inset,
      ).toBeLessThanOrEqual(1);
      expect(stripBox.y + stripBox.height).toBeLessThanOrEqual(geometry.top);
      expect(stripBox.x).toBeGreaterThanOrEqual(0);
      expect(stripBox.y).toBeGreaterThanOrEqual(0);

      // Empty space in the left status cluster sits outside the strip subtree.
      const footerBox = await footer.boundingBox();
      if (!footerBox) throw new Error("Expected footer bounds");
      await page.mouse.click(
        footerBox.x + footerBox.width * 0.45,
        footerBox.y + footerBox.height / 2,
      );
      await expect(strip).toBeHidden();
      await expect(more).toHaveAttribute("aria-expanded", "false");
    }
  });

  test("strip child popovers open above the strip inside a 320px viewport with 34px inset", async ({
    page,
  }) => {
    await mockSessions(page, []);
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto("/");
    await setSafeBottom(page, "34px");
    const more = page.getByRole("button", { name: "More footer controls", exact: true });
    const strip = page.getByTestId("status-bar-more-strip");

    // Theme and version line up with the strip's inset right edge; accounts
    // spans the strip layer minus 8px on each side.
    const popovers = [
      {
        trigger: "Theme",
        popover: page.getByRole("group", { name: "Theme" }),
        alignsWithStrip: true,
      },
      {
        trigger: "Manage agent accounts",
        popover: page.getByTestId("auth-accounts-popover"),
        alignsWithStrip: false,
      },
      {
        trigger: /^Show Spur version information/,
        popover: page.getByRole("checkbox", { name: "Auto update" }).locator("../../.."),
        alignsWithStrip: true,
      },
    ];
    for (const { trigger, popover, alignsWithStrip } of popovers) {
      await more.click();
      await expect(strip).toBeVisible();
      await strip.getByRole("button", { name: trigger }).click();
      await expect(popover).toBeVisible();
      const stripBox = await strip.boundingBox();
      const popoverBox = await popover.boundingBox();
      if (!stripBox || !popoverBox) throw new Error("Expected strip and popover bounds");
      expect(popoverBox.y + popoverBox.height).toBeLessThanOrEqual(stripBox.y + 1);
      expect(popoverBox.x).toBeGreaterThanOrEqual(alignsWithStrip ? 8 : 0);
      expect(popoverBox.x + popoverBox.width).toBeLessThanOrEqual(320);
      if (alignsWithStrip) {
        expect(
          Math.abs(popoverBox.x + popoverBox.width - (stripBox.x + stripBox.width)),
        ).toBeLessThanOrEqual(1);
      }
      await expect(strip).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(popover).toBeHidden();
      await expect(strip).toBeHidden();
      await expect(more).toBeFocused();
    }
  });

  test("no horizontal scroll on mobile", async ({ page }) => {
    await mockSessions(page, [makeWorkingSession({ id: "mob-scroll-1" })]);
    await page.goto("/");

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    const innerWidth = await page.evaluate(() => window.innerWidth);
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
  });

  test("viewport pins maximum-scale=1 to prevent auto-zoom", async ({ page }) => {
    await mockSessions(page, []);
    await page.goto("/");

    const content = await page
      .locator('meta[name="viewport"]')
      .getAttribute("content", { timeout: 5000 });

    expect(content).toContain("maximum-scale=1");
  });

  test("fields keep their design font size instead of a 16px override", async ({ page }) => {
    await mockSessions(page, []);
    await page.goto("/");

    const sizes = await page.evaluate(() =>
      Array.from(document.querySelectorAll("input, select, textarea")).map((el) => ({
        fontSize: parseFloat(window.getComputedStyle(el).fontSize),
        zoom: window.getComputedStyle(el).zoom,
      })),
    );

    expect(sizes.length).toBeGreaterThan(0);
    for (const { fontSize, zoom } of sizes) {
      expect(fontSize).toBeLessThan(16);
      expect(zoom).toBe("1");
    }
  });

  test("focusing a field does not scale the visual viewport", async ({ page }) => {
    await mockSessions(page, []);
    await page.goto("/");

    const field = page.getByLabel("Filter sessions");
    await field.click();

    const scale = await page.evaluate(() => window.visualViewport?.scale ?? 1);
    expect(scale).toBe(1);
  });

  test("attention zone collapses and expands on tap at mobile", async ({ page }) => {
    await gotoMocked(page, "/", [makeWorkingSession({ id: "acc-1", prompt: "Accordion session" })]);

    await expect(page.getByText("Accordion session")).toBeVisible();

    const zoneToggle = page
      .locator("section button")
      .filter({ hasText: /working/i })
      .first();
    await expect(zoneToggle).toBeVisible({ timeout: 5000 });
    await zoneToggle.click();
    await expect(page.getByText("Accordion session")).not.toBeVisible();

    await zoneToggle.click();
    await expect(page.getByText("Accordion session")).toBeVisible();
  });

  test("Stopped can start collapsed on mobile and expands on tap", async ({ page }) => {
    await gotoMocked(page, "/", [
      makeStoppedSession({
        id: "mob-stop-1",
        prompt: "Stopped mobile session",
      }),
    ]);
    await page.evaluate(() => {
      window.localStorage.setItem("spur:mobile-collapsed-categories", JSON.stringify(["stopped"]));
    });
    await page.reload();
    await page.waitForFunction(
      () => !document.querySelector(".loader-bar, .loader-centered-mark"),
      {
        timeout: 8000,
      },
    );

    const zoneToggle = page
      .locator("section button")
      .filter({ hasText: /stopped/i })
      .first();
    await expect(zoneToggle).toBeVisible({ timeout: 5000 });
    await expect(zoneToggle).toContainText("Stopped");
    await expect(zoneToggle).toContainText("1");
    await expect(page.getByText("Stopped mobile session")).not.toBeVisible();
    await zoneToggle.click();
    await expect(page.getByText("Stopped mobile session")).toBeVisible();

    await zoneToggle.click();
    await expect(page.getByText("Stopped mobile session")).not.toBeVisible();
  });

  test("spawn slash suggestions stay within the viewport on mobile", async ({ page }) => {
    await mockSessions(page, [], [{ id: "my-project", name: "my-project" }]);
    const longLabel = "/very-long-command-name-that-keeps-going-for-mobile-bounds";
    const longDetail =
      "Use a detailed slash command description that should expand the popup until the viewport limit";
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
              detail: "Compact the chat",
              source: "built-in",
              kind: "command",
            },
            {
              id: "agents",
              label: longLabel,
              insertText: longLabel,
              detail: longDetail,
              source: "built-in",
              kind: "command",
            },
          ],
          skills: [],
          agents: [],
        }),
      });
    });
    await page.goto("/");

    await page.getByRole("button", { name: /spawn session/i }).click();
    await page.getByRole("combobox", { name: "Spawn project" }).selectOption("my-project");
    await page.getByRole("button", { name: "Slash", exact: true }).click();

    const menu = page.getByRole("menu", { name: "Slash suggestions" });
    await expect(menu).toBeVisible();
    const bounds = await menu.boundingBox();
    expect(bounds).not.toBeNull();
    if (!bounds) {
      throw new Error("Expected mobile slash suggestions menu bounds");
    }

    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
    await expect
      .poll(async () => menu.evaluate((element) => element.scrollWidth <= element.clientWidth))
      .toBe(true);
    await expect(menu.getByText(longLabel)).toHaveAttribute("title", longLabel);
    await expect(menu.getByText(longDetail)).toHaveAttribute("title", longDetail);
    await expect(menu.locator('span[title="built-in"]').first()).toBeVisible();
  });

  test("low-height mobile landscape spawn modal stays in viewport and scrolls to Spawn", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 667, height: 375 });
    await mockSessions(page, [], [{ id: "my-project", name: "my-project" }]);
    await page.goto("/");

    await page.getByRole("button", { name: /spawn session/i }).click();
    await page.getByRole("combobox", { name: "Spawn project" }).selectOption("my-project");

    const modal = page
      .getByRole("heading", { name: "Spawn Session" })
      .locator("xpath=ancestor::div[contains(@class, 'max-h')][1]");
    await expect(modal).toBeVisible();

    const before = await modal.boundingBox();
    expect(before).not.toBeNull();
    if (!before) {
      throw new Error("Expected spawn modal bounds before scrolling");
    }
    expect(before.y).toBeGreaterThanOrEqual(0);
    expect(before.y + before.height).toBeLessThanOrEqual(375);

    const submitButton = page.getByRole("button", { name: "Spawn", exact: true });
    await submitButton.scrollIntoViewIfNeeded();
    await expect(submitButton).toBeVisible();

    const after = await modal.boundingBox();
    expect(after).not.toBeNull();
    if (!after) {
      throw new Error("Expected spawn modal bounds after scrolling");
    }
    expect(after.y).toBeGreaterThanOrEqual(0);
    expect(after.y + after.height).toBeLessThanOrEqual(375);
  });

  test("spawn modal is full-screen on small mobile", async ({ page }) => {
    await mockSessions(page, [], [{ id: "my-project", name: "my-project" }]);
    await page.goto("/");

    await page.getByRole("button", { name: /spawn session/i }).click();

    const modal = page
      .getByRole("heading", { name: "Spawn Session" })
      .locator("xpath=ancestor::div[contains(@class, 'max-h')][1]");
    await expect(modal).toBeVisible();

    const box = await modal.boundingBox();
    expect(box).not.toBeNull();
    if (!box) {
      throw new Error("Expected spawn modal bounds");
    }
    expect(box.x).toBeLessThanOrEqual(1);
    expect(box.y).toBeLessThanOrEqual(1);
    expect(box.width).toBeGreaterThanOrEqual(389);
    expect(box.width).toBeLessThanOrEqual(391);
  });
});

// R1b: mobile landscape / touch, project menu popover scroll
test.describe("R1b: mobile landscape project menu scroll", () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true });

  test("project menu popover caps its height and scrolls with the header pinned", async ({
    page,
  }) => {
    const manyProjects = Array.from({ length: 20 }, (_, index) => ({
      id: `project-${index}`,
      name: `Project ${index}`,
    }));
    await mockSessions(page, [makeWorkingSession({ id: "landscape-1" })], manyProjects);
    await page.goto("/");

    await page.getByRole("button", { name: /Project filter:/ }).click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();

    const menuBox = await menu.boundingBox();
    expect(menuBox).not.toBeNull();
    if (!menuBox) throw new Error("Expected project menu bounds");
    expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(390);

    const list = menu.getByRole("group");
    const [scrollHeight, clientHeight] = await list.evaluate((el) => [
      el.scrollHeight,
      el.clientHeight,
    ]);
    expect(scrollHeight).toBeGreaterThan(clientHeight);

    await expect(menu.getByText("All Projects")).toBeVisible();
    await expect(menu.getByText("+ New project")).toBeVisible();

    // Scroll the list itself, never the page: the menu must stay attached
    // and within the viewport.
    await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(menu).toBeVisible();
    const menuBoxAfter = await menu.boundingBox();
    expect(menuBoxAfter).not.toBeNull();
    if (!menuBoxAfter) throw new Error("Expected project menu bounds after scroll");
    expect(menuBoxAfter.y).toBeGreaterThanOrEqual(0);
    expect(menuBoxAfter.y + menuBoxAfter.height).toBeLessThanOrEqual(390);
  });
});

// R2: Tablet
test.describe("R2: Tablet viewport (768px)", () => {
  test.use({ viewport: { width: 768, height: 1024 } });

  test("agent column visible at md breakpoint", async ({ page }) => {
    await mockSessions(page, [makeWorkingSession({ id: "tablet-1", agent: "claude" })]);
    await page.goto("/");

    // agent column has class md:inline, so at 768px it should be visible
    // The text "claude" appears in the session row agent column
    const row = page.locator(".data-row").first();
    await expect(row).toBeVisible();
    await expect(page.getByText("claude").first()).toBeVisible();
  });

  test("footer keeps all right controls inline at 768px", async ({ page }) => {
    await mockSessions(page, []);
    await page.goto("/");
    const footer = page.getByRole("contentinfo");
    await expect(
      footer.getByRole("button", { name: "More footer controls", exact: true }),
    ).toBeHidden();
    const controls = [
      footer.getByRole("button", { name: "Show aggregated system status" }),
      footer.getByRole("button", { name: "Cron jobs" }),
      footer.getByRole("button", { name: "Usage" }),
      footer.getByRole("button", { name: "Theme" }),
      footer.getByRole("button", { name: "Manage agent accounts" }),
      footer.getByRole("button", { name: /^Show Spur version information/ }),
    ];
    for (const control of controls) await expect(control).toBeVisible();
    const boxes = await Promise.all(controls.map((control) => control.boundingBox()));
    const centers = boxes.map((box) => {
      if (!box) throw new Error("Expected footer control bounds");
      return box.y + box.height / 2;
    });
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(2);
    // Right cluster order: Cron, Usage, Theme, accounts, version.
    const xs = boxes.slice(1).map((box) => box?.x ?? 0);
    expect([...xs].sort((a, b) => a - b)).toEqual(xs);
    await expect(page.getByTestId("status-bar-more-layer")).toHaveCSS("display", "contents");
    await expect(page.getByTestId("status-bar-more-strip")).toHaveCSS("display", "contents");
  });

  // Keep the mobile project menu reachable while preserving one header row.
  test("header stays one row at 700px and 390px, below the md breakpoint", async ({ page }) => {
    await mockSessions(page, []);

    await page.setViewportSize({ width: 700, height: 844 });
    await page.goto("/");

    // Scoped to the header: with zero sessions the EmptyState renders a second
    // "Spur" glyph inside main once it loads, and the bare locator goes ambiguous.
    const glyph = page.getByRole("banner").getByRole("img", { name: "Spur" });
    const filtersTrigger = page.getByRole("button", { name: "Filters" });
    const searchInput = page.getByPlaceholder("Filter...");
    const shepherd = page.getByRole("button", { name: "Spawn Shepherd" });

    const [glyphBox700, filtersBox700, searchBox700, shepherdBox700] = await Promise.all([
      glyph.boundingBox(),
      filtersTrigger.boundingBox(),
      searchInput.boundingBox(),
      shepherd.boundingBox(),
    ]);
    expectOneRowBand([glyphBox700, filtersBox700, searchBox700, shepherdBox700]);
    // The same selector exposes Pages; the FAB owns mobile session creation.
    await expect(page.getByRole("button", { name: /Project filter:/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "Spawn Session" })).toHaveCount(1);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();

    const [glyphBox390, filtersBox390, searchBox390, shepherdBox390] = await Promise.all([
      glyph.boundingBox(),
      filtersTrigger.boundingBox(),
      searchInput.boundingBox(),
      shepherd.boundingBox(),
    ]);
    expectOneRowBand([glyphBox390, filtersBox390, searchBox390, shepherdBox390]);

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    const innerWidth = await page.evaluate(() => window.innerWidth);
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
  });

  // Previously named "stat filters wrap individually before labels
  // collapse" and asserted the inline stat cluster wrapped across rows at
  // 645px. The stat cluster now lives in the Filters modal, not the header,
  // so the equivalent honest assertion at this width is the same one-row
  // header invariant.
  test("header controls share one y-band just under the md breakpoint (645px)", async ({
    page,
  }) => {
    await mockSessions(page, []);

    await page.setViewportSize({ width: 645, height: 844 });
    await page.goto("/");

    const controls = [
      // Header-scoped for the same reason as the 700px/390px test above.
      page.getByRole("banner").getByRole("img", { name: "Spur" }),
      page.getByRole("button", { name: "Filters" }),
      page.getByPlaceholder("Filter..."),
      page.getByRole("button", { name: "Spawn Shepherd" }),
    ];

    const boxes = await Promise.all(controls.map((control) => control.boundingBox()));
    expectOneRowBand(boxes);

    await expect(page.getByRole("button", { name: "Spawn Session" })).toHaveCount(1);
  });
});

// R3: Desktop
test.describe("R3: Desktop viewport (1280px)", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("full layout renders at desktop", async ({ page }) => {
    await gotoMocked(page, "/", [makeWorkingSession({ id: "desktop-1" })]);

    await expect(page.getByRole("img", { name: "Spur" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Project filter:/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "Filters" })).toBeVisible();
    await expect(page.getByRole("button", { name: /spawn session/i })).toBeVisible();
  });

  test("dashboard header bar and main keep 24px side padding", async ({ page }) => {
    await gotoMocked(page, "/", [makeWorkingSession({ id: "desktop-pad" })]);
    await expect(page.locator("main")).toHaveCSS("padding-left", "24px");
    await expect(page.locator("header > div").first()).toHaveCSS("padding-left", "24px");
  });

  test("session row renders with project column at sm", async ({ page }) => {
    await gotoMocked(
      page,
      "/",
      [makeWorkingSession({ id: "desktop-row-1", project: "desktop-project" })],
      [{ id: "desktop-project", name: "desktop-project" }],
    );

    await expect(
      page.locator(".data-row span").filter({ hasText: "desktop-project" }),
    ).toBeVisible();
  });
});
