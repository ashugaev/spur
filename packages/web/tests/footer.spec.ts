import { test, expect, type Locator, type Page, mockSessions } from "./fixtures.js";

const TOUCH_QUERY = "(hover: none) and (pointer: coarse)";

const ACCOUNTS = {
  accounts: [
    {
      id: "claude-work",
      provider: "claude",
      displayName: "alek@x.com",
      identity: { email: "alek@x.com" },
      createdAt: "2026-01-01T00:00:00.000Z",
      authenticated: false,
      status: "sign_in_required",
      limited: false,
      credential: "oauth",
    },
  ],
  pools: {},
};

const USAGE = {
  generatedAt: "2026-01-01T00:00:00.000Z",
  quotas: [
    {
      provider: "claude",
      source: "claude-work",
      label: "alek@x.com",
      fetchedAt: "2026-01-01T00:00:00.000Z",
      status: "error",
      error: "expired",
      message: "login expired",
      httpStatus: 401,
    },
    {
      provider: "codex",
      source: "codex",
      label: "codex",
      fetchedAt: "2026-01-01T00:00:00.000Z",
      status: "ok",
      plan: null,
      windows: [{ label: "5h", usedPercent: 48, remainingPercent: 52, resetsAt: null }],
    },
  ],
  tokens: [
    {
      window: "today",
      since: "2026-01-01T00:00:00.000Z",
      byProvider: [
        {
          provider: "claude",
          sessionCount: 2,
          totals: { inputTokens: 1_000, outputTokens: 2_000, totalTokens: 3_000 },
          byModel: [],
        },
      ],
    },
  ],
};

function json(body: unknown) {
  return { status: 200, contentType: "application/json", body: JSON.stringify(body) };
}

async function mockFooter(page: Page) {
  await mockSessions(page, []);
  await page.route("/api/auth-accounts", (route) =>
    route.request().method() === "GET" ? route.fulfill(json(ACCOUNTS)) : route.fallback(),
  );
  await page.route("**/api/usage", (route) => route.fulfill(json(USAGE)));
  await page.route("**/api/runtime/versions", (route) =>
    route.fulfill(
      json({
        current: "0.0.0-test",
        autoUpdate: false,
        available: [
          { tag: "0.0.1", publishedAt: "2026-01-01T00:00:00.000Z" },
          { tag: "0.0.0-test", publishedAt: "2025-12-01T00:00:00.000Z" },
        ],
      }),
    ),
  );
}

const footer = (page: Page) => page.getByRole("contentinfo");
const slot = (page: Page, id: string) => footer(page).getByTestId(id);

async function box(locator: Locator) {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error("element has no box");
  return rect;
}

/** The ::after hit area of a slot, as width × height in px. */
function hitArea(locator: Locator) {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element, "::after");
    return { content: style.content, width: style.width, height: style.height };
  });
}

/** The element painted at the centre of a locator belongs to it. */
function paintsOnTop(locator: Locator) {
  return locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return hit !== null && element.contains(hit);
  });
}

test.describe("footer at 1440 mouse", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("bar has four slots at 1440 and 390", async ({ page }) => {
    await mockFooter(page);
    await page.goto("/");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(footer(page).getByRole("button")).toHaveCount(4);
      for (const id of ["status-slot", "quota-slot", "version-slot", "more-slot"]) {
        await expect(slot(page, id)).toBeVisible();
      }
    }
  });

  test("bar spacing by width", async ({ page }) => {
    await mockFooter(page);
    await page.goto("/");
    await expect(footer(page)).toHaveCSS("height", "24px");
    await expect(footer(page)).toHaveCSS("padding-left", "16px");
    await expect(footer(page)).toHaveCSS("padding-right", "16px");
    await expect(footer(page).locator("> div")).toHaveCSS("column-gap", "4px");
    await expect(slot(page, "status-slot")).toHaveCSS("padding-left", "6px");
    await expect(slot(page, "status-slot")).toHaveCSS("column-gap", "6px");
    expect((await box(slot(page, "more-slot"))).width).toBe(24);
    // Board 00: slots start 1px under the bar's top edge (its border).
    const bar = await box(footer(page));
    for (const id of ["status-slot", "quota-slot", "version-slot", "more-slot"]) {
      expect((await box(slot(page, id))).y).toBe(bar.y + 1);
    }
    await expect(slot(page, "version-slot")).toHaveCSS("text-transform", "uppercase");
    await expect(slot(page, "version-slot")).toContainText("v0.0.0-test");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(footer(page).locator("> div")).toHaveCSS("column-gap", "2px");
    await expect(footer(page)).toHaveCSS("padding-left", "20px");
    await expect(footer(page)).toHaveCSS("padding-right", "20px");
    await expect(footer(page)).toHaveCSS("height", "24px");
  });

  test("slot hit areas by width and input: none on a desktop mouse", async ({ page }) => {
    await mockFooter(page);
    await page.goto("/");
    expect(await page.evaluate((query) => matchMedia(query).matches, TOUCH_QUERY)).toBe(false);
    for (const id of ["status-slot", "quota-slot", "version-slot", "more-slot"]) {
      const area = await hitArea(slot(page, id));
      expect(area.height).not.toBe("40px");
      expect(area.height).not.toBe("44px");
    }
  });

  test("popover sits 6px above the bar", async ({ page }) => {
    await mockFooter(page);
    await page.goto("/");
    await slot(page, "status-slot").click();
    const popover = page.getByRole("dialog", { name: "System status" });
    const rect = await box(popover);
    expect(900 - (rect.y + rect.height)).toBe(30);
    expect(rect.width).toBe(256);
    expect(rect.x).toBe(16);
  });

  test("version popover rows: 8px apart, 29/24/29 tall, popover 148, Switch 58.8x25", async ({
    page,
  }) => {
    await mockFooter(page);
    await page.route("**/api/runtime/info", (route) =>
      route.fulfill(json({ version: "0.0.0", lifecycleInstanceId: "test-instance" })),
    );
    await page.route("**/api/runtime/versions", (route) =>
      route.fulfill(
        json({
          current: "0.0.0",
          autoUpdate: true,
          available: [
            { tag: "0.0.1", publishedAt: "2026-01-01T00:00:00.000Z" },
            { tag: "0.0.0", publishedAt: "2025-12-01T00:00:00.000Z" },
            { tag: "0.0.0-old", publishedAt: "2025-11-01T00:00:00.000Z" },
          ],
        }),
      ),
    );
    await page.goto("/");
    await slot(page, "version-slot").click();
    const popover = page.getByRole("dialog", { name: "Spur version" });
    expect((await box(popover)).height).toBe(148);
    const rows = await popover.locator("li").all();
    const rects = await Promise.all(rows.map(box));
    expect(rects.map((rect) => rect.height)).toEqual([29, 24, 29]);
    expect(rects[1]!.y - (rects[0]!.y + rects[0]!.height)).toBe(8);
    expect(rects[2]!.y - (rects[1]!.y + rects[1]!.height)).toBe(8);
    await expect(popover.locator("li b").first()).toHaveText("v0.0.1");
    const switchButton = popover.getByRole("button", { name: "Switch Spur to 0.0.1" });
    const switchRect = await box(switchButton);
    expect(switchRect.width).toBeCloseTo(58.8, 0);
    expect(switchRect.height).toBe(25);
    await expect(switchButton).toHaveCSS("letter-spacing", "0.8px");
    expect(rects[0]!.x + rects[0]!.width - (switchRect.x + switchRect.width)).toBeCloseTo(6, 0);
    await expect(slot(page, "version-slot").locator("[data-severity]")).toHaveAttribute(
      "data-severity",
      "update",
    );
    await expect(page.getByTestId("version-alert-icon")).toHaveAttribute("fill", "none");
  });

  test("popover widths: version 320, more 240, usage 400 and accounts 400", async ({ page }) => {
    await mockFooter(page);
    await page.goto("/");
    await slot(page, "version-slot").click();
    expect((await box(page.getByRole("dialog", { name: "Spur version" }))).width).toBe(320);
    await page.keyboard.press("Escape");
    await slot(page, "more-slot").click();
    const menu = page.getByRole("menu", { name: "More" });
    expect((await box(menu.locator(".."))).width).toBe(240);
    const items = menu.getByRole("menuitem");
    for (const item of await items.all()) {
      const rect = await box(item);
      expect(rect.width).toBe(238);
      expect(rect.height).toBe(27);
    }
    await page.getByRole("menuitem", { name: /Accounts/ }).click();
    const accounts = page.getByRole("dialog", { name: "Accounts" });
    const accountsRect = await box(accounts);
    expect(accountsRect.width).toBe(400);
    expect(accountsRect.x + accountsRect.width).toBe(1440 - 16);
    await page.mouse.move(10, 10);
    await expect(accounts).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(accounts).toBeHidden();
    await expect(slot(page, "more-slot")).toBeFocused();
    await slot(page, "more-slot").click();
    await expect(page.getByRole("menu", { name: "More" })).toBeVisible();
  });

  test("Stats popover fits a 640 viewport", async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 900 });
    await mockFooter(page);
    await page.goto("/");
    await slot(page, "quota-slot").click();
    const dialog = page.getByRole("dialog", { name: "Usage" });
    await dialog.getByRole("tab", { name: "Stats" }).click();
    const rect = await box(dialog);
    expect(rect.x).toBeGreaterThanOrEqual(8);
    expect(rect.x + rect.width).toBeLessThanOrEqual(632);
  });

  test("Stats and Accounts keep their headers inside a short viewport", async ({ page }) => {
    await page.setViewportSize({ width: 744, height: 640 });
    await mockFooter(page);
    await page.route("**/api/usage", (route) =>
      route.fulfill(
        json({
          ...USAGE,
          tokens: [
            {
              ...USAGE.tokens[0]!,
              byProvider: [
                {
                  ...USAGE.tokens[0]!.byProvider[0]!,
                  byModel: Array.from({ length: 24 }, (_, index) => ({
                    model: `fixture-model-${index}`,
                    sessionCount: 1,
                    totals: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                  })),
                },
              ],
            },
          ],
        }),
      ),
    );
    await page.route("/api/auth-accounts", (route) =>
      route.fulfill(
        json({
          accounts: Array.from({ length: 24 }, (_, index) => ({
            ...ACCOUNTS.accounts[0]!,
            id: `fixture-account-${index}`,
            displayName: `fixture-${index}@example.test`,
            identity: { email: `fixture-${index}@example.test` },
          })),
          pools: {},
        }),
      ),
    );
    await page.goto("/");
    await slot(page, "quota-slot").click();
    await page.getByRole("tab", { name: "Stats" }).click();
    for (const title of ["Usage", "Accounts"]) {
      if (title === "Accounts") {
        await page.keyboard.press("Escape");
        await slot(page, "more-slot").click();
        await page.getByRole("menuitem", { name: /Accounts/ }).click();
      }
      const panel = page.getByRole("dialog", { name: title, exact: true });
      const finalRow = panel.getByText(
        title === "Usage" ? "fixture-model-23" : "fixture-23@example.test",
        { exact: true },
      );
      await expect(finalRow).toBeVisible();
      const rect = await box(panel);
      expect(rect.y).toBeGreaterThanOrEqual(0);
      expect(rect.y + rect.height).toBeLessThanOrEqual(640);
      expect(rect.width).toBe(title === "Usage" ? 640 : 400);
      await expect(panel.getByRole("heading", { name: title })).toBeInViewport();
      await panel.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await expect(finalRow).toBeInViewport();
    }
  });

  test("checkbox drawn per DS", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await mockFooter(page);
    await page.goto("/");
    await slot(page, "version-slot").click();
    const checkbox = page.getByRole("checkbox", { name: "Auto update" });
    await expect(checkbox).toHaveCSS("appearance", "none");
    await expect(checkbox).toHaveCSS("width", "12px");
    await expect(checkbox).toHaveCSS("height", "12px");
    await expect(checkbox).toHaveCSS("border-top-color", "rgb(139, 139, 144)");
    await expect(checkbox).toHaveCSS("background-clip", "content-box");
    await expect(checkbox).not.toBeChecked();
  });

  test("bar backdrop blur rides a fill layer, never the footer", async ({ page }) => {
    await mockFooter(page);
    await page.goto("/");
    await expect(footer(page)).toHaveCSS("backdrop-filter", "none");
    await expect(footer(page)).toHaveCSS("filter", "none");
    await expect(footer(page)).toHaveCSS("transform", "none");
    await expect(page.getByTestId("status-bar-fill")).toHaveCSS("backdrop-filter", "blur(8px)");
  });
});

test.describe("footer on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("version visible on phone and slots carry 44px hit areas", async ({ page }) => {
    await mockFooter(page);
    await page.goto("/");
    await expect(slot(page, "version-slot")).toBeVisible();
    for (const id of ["status-slot", "quota-slot", "version-slot", "more-slot"]) {
      const area = await hitArea(slot(page, id));
      expect(area.height).toBe("44px");
      expect(parseFloat(area.width)).toBeGreaterThanOrEqual(44);
    }
  });

  test("phone sheets: every surface opens as a sheet with a 53px header and 32px X", async ({
    page,
  }) => {
    await mockFooter(page);
    await page.goto("/");
    for (const [id, label, title] of [
      ["status-slot", "System status", "status"],
      ["quota-slot", "Usage", "usage"],
      ["version-slot", "Spur version", "version"],
      ["more-slot", "More", "more"],
    ] as const) {
      await slot(page, id).tap();
      const sheet = page.getByRole("dialog", { name: label });
      await expect(sheet).toHaveAttribute("aria-modal", "true");
      const rect = await box(sheet);
      expect(rect.x).toBe(0);
      expect(rect.width).toBe(390);
      expect(rect.y + rect.height).toBe(844);
      const close = sheet.getByRole("button", { name: `Close ${title}` });
      const closeRect = await box(close);
      expect(closeRect.width).toBe(32);
      expect((await box(close.locator("../.."))).height).toBe(53);
      await close.tap();
      await expect(sheet).toBeHidden();
    }
    await slot(page, "more-slot").tap();
    const items = page.getByRole("menuitem");
    for (const item of await items.all()) {
      const rect = await box(item);
      expect(rect.width).toBe(390);
      expect(rect.height).toBe(48);
    }
    const group = page.getByRole("radiogroup", { name: "Theme" });
    const groupRect = await box(group);
    expect(groupRect.width).toBe(358);
    expect(groupRect.height).toBe(38.5);
    // Scrim tap closes.
    await page.touchscreen.tap(195, 100);
    await expect(page.getByRole("dialog", { name: "More" })).toBeHidden();
  });

  test("phone status and version sheets match board 03 geometry", async ({ page }) => {
    await mockFooter(page);
    await page.route("**/api/runtime/versions", (route) =>
      route.fulfill(
        json({
          current: "0.0.0-test",
          autoUpdate: true,
          available: [
            { tag: "0.0.1", publishedAt: "2026-01-01T00:00:00.000Z" },
            { tag: "0.0.0-test", publishedAt: "2025-12-01T00:00:00.000Z" },
            { tag: "0.0.0-old", publishedAt: "2025-11-01T00:00:00.000Z" },
          ],
        }),
      ),
    );
    await page.goto("/");

    await slot(page, "status-slot").tap();
    const status = page.getByRole("dialog", { name: "System status" });
    expect((await box(status)).height).toBe(368.5);
    const daemon = await box(status.getByText("Daemon", { exact: true }).locator("../.."));
    const cpu = await box(status.getByText("CPU", { exact: true }).locator("../.."));
    expect(daemon.height).toBe(28);
    expect(cpu.y - daemon.y).toBe(40);
    await status.getByRole("button", { name: "Close status" }).tap();

    await slot(page, "version-slot").tap();
    const version = page.getByRole("dialog", { name: "Spur version" });
    expect((await box(version)).height).toBe(271.5);
    const checkbox = await box(version.getByRole("checkbox", { name: "Auto update" }));
    expect([checkbox.width, checkbox.height]).toEqual([16, 16]);
    const rows = await Promise.all((await version.locator("li").all()).map(box));
    expect(rows.map((row) => row.height)).toEqual([40, 40, 40]);
    expect(rows[1]!.y - (rows[0]!.y + rows[0]!.height)).toBe(12);
    expect((await box(version.getByRole("button", { name: "Switch Spur to 0.0.1" }))).height).toBe(
      25,
    );
  });

  test("phone accounts sheet: Switch and Add stand 28px", async ({ page }) => {
    await mockFooter(page);
    await page.route("/api/auth-accounts", (route) =>
      route.request().method() === "GET"
        ? route.fulfill(
            json({
              accounts: [
                ...ACCOUNTS.accounts,
                {
                  id: "claude-ops",
                  provider: "claude",
                  displayName: "ops@x.com",
                  identity: { email: "ops@x.com" },
                  createdAt: "2026-01-01T00:00:00.000Z",
                  authenticated: true,
                  status: "ready",
                  limited: false,
                  credential: "oauth",
                },
              ],
              pools: {},
            }),
          )
        : route.fallback(),
    );
    await page.goto("/");
    await slot(page, "more-slot").tap();
    await page.getByRole("menuitem", { name: /Accounts/ }).tap();
    const sheet = page.getByRole("dialog", { name: "Accounts" });
    const switchButton = sheet.getByRole("button", { name: "Switch Claude to ops@x.com" });
    expect((await box(switchButton)).height).toBe(28);
    await expect(switchButton).toHaveCSS("font-weight", "400");
    const add = sheet.getByTestId("add-account-claude");
    expect((await box(add)).height).toBe(28);
    await expect(add).toHaveCSS("font-size", "12px");
    await expect(add).toHaveCSS("letter-spacing", /^(normal|0px)$/);
  });

  test("sheets and their scrim cover the whole viewport, not the bar", async ({ page }) => {
    await mockFooter(page);
    await page.goto("/");
    await slot(page, "status-slot").tap();
    const scrim = page.getByTestId("sheet-scrim");
    const rect = await box(scrim);
    expect(rect).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  });

  test("dialogs open above phone sheets", async ({ page }) => {
    await mockFooter(page);
    await page.route("/api/auth-accounts/claude-work/login-input", (route) =>
      route.fulfill(json({ accountId: "claude-work", status: "sign-in-required" })),
    );
    await page.goto("/");

    await slot(page, "quota-slot").tap();
    await page
      .getByRole("dialog", { name: "Usage" })
      .getByRole("button", { name: "Sign in alek@x.com" })
      .tap();
    const usageSignIn = page.getByRole("dialog", { name: "Sign in Claude · alek@x.com" });
    await expect(usageSignIn).toBeVisible();
    expect(
      await paintsOnTop(usageSignIn.getByRole("button", { name: "Continue", exact: true })),
    ).toBe(true);
    await page.keyboard.press("Escape");
    await expect(usageSignIn).toBeHidden();
    await page
      .getByRole("dialog", { name: "Usage" })
      .getByRole("button", { name: "Close usage" })
      .tap();

    await slot(page, "more-slot").tap();
    await page.getByRole("menuitem", { name: /Accounts/ }).tap();
    await page
      .getByRole("dialog", { name: "Accounts" })
      .getByRole("button", { name: "Sign in alek@x.com" })
      .tap();
    const accountsSignIn = page.getByRole("dialog", { name: "Sign in Claude · alek@x.com" });
    await expect(accountsSignIn).toBeVisible();
    expect(
      await paintsOnTop(accountsSignIn.getByRole("button", { name: "Continue", exact: true })),
    ).toBe(true);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Accounts" })).toBeVisible();
    await page
      .getByRole("dialog", { name: "Accounts" })
      .getByRole("button", { name: "Close accounts" })
      .tap();

    await slot(page, "version-slot").tap();
    await page.getByRole("button", { name: "Switch Spur to 0.0.1" }).tap();
    const switchDialog = page.getByRole("dialog", { name: "Switch Spur version" });
    await expect(switchDialog).toBeVisible();
    expect(await paintsOnTop(switchDialog.getByRole("button", { name: "Cancel" }))).toBe(true);
  });
});

test.describe("footer on a touch tablet", () => {
  test.use({ viewport: { width: 744, height: 1133 }, hasTouch: true, isMobile: true });

  async function expectTouchMedia(page: Page) {
    expect(await page.evaluate((query) => matchMedia(query).matches, TOUCH_QUERY)).toBe(true);
  }

  test("touch tablet popovers: 40px hit areas, 46px offset, X 40 in Usage", async ({ page }) => {
    await mockFooter(page);
    await page.goto("/");
    await expectTouchMedia(page);
    for (const id of ["status-slot", "quota-slot", "version-slot", "more-slot"]) {
      const area = await hitArea(slot(page, id));
      expect(area.height).toBe("40px");
      expect(parseFloat(area.width)).toBeGreaterThanOrEqual(40);
    }
    await expect(footer(page)).toHaveCSS("height", "24px");

    await slot(page, "quota-slot").tap();
    const usage = page.getByRole("dialog", { name: "Usage" });
    await expect(usage).not.toHaveAttribute("aria-modal", "true");
    const rect = await box(usage);
    expect(1133 - (rect.y + rect.height)).toBe(46);
    expect(rect.width).toBe(400);
    const close = usage.getByRole("button", { name: "Close usage" });
    await expect(close).not.toHaveText("esc");
    const closeRect = await box(close);
    expect(closeRect.width).toBe(40);
    expect(closeRect.height).toBe(40);
    await close.tap();
    await expect(usage).toBeHidden();

    await slot(page, "status-slot").tap();
    await expect(page.getByRole("dialog", { name: "System status" })).toBeVisible();
    await page.touchscreen.tap(372, 300);
    await expect(page.getByRole("dialog", { name: "System status" })).toBeHidden();
  });

  test("touch targets at 744", async ({ page }) => {
    await mockFooter(page);
    await page.goto("/");
    await expectTouchMedia(page);

    await slot(page, "more-slot").tap();
    for (const item of await page.getByRole("menuitem").all()) {
      expect((await box(item)).height).toBeGreaterThanOrEqual(40);
    }
    await slot(page, "more-slot").tap();

    await slot(page, "status-slot").tap();
    const status = page.getByRole("dialog", { name: "System status" });
    for (const label of ["Daemon", "CPU", "RAM", "HDD"]) {
      const row = status.getByText(label, { exact: true }).locator("../..");
      expect((await box(row)).height).toBeGreaterThanOrEqual(40);
    }
    await slot(page, "status-slot").tap();

    await slot(page, "version-slot").tap();
    const version = page.getByRole("dialog", { name: "Spur version" });
    for (const row of await version.locator("li").all()) {
      expect((await box(row)).height).toBeGreaterThanOrEqual(40);
    }
    expect(
      (await box(version.getByRole("button", { name: "Switch Spur to 0.0.1" }))).height,
    ).toBeGreaterThanOrEqual(32);
    await slot(page, "version-slot").tap();

    await slot(page, "quota-slot").tap();
    const signIn = page
      .getByRole("dialog", { name: "Usage" })
      .getByRole("button", { name: "Sign in alek@x.com" });
    expect((await box(signIn)).height).toBeGreaterThanOrEqual(32);
  });
});
