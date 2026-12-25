import { test, expect, type Page, mockSessions, type ProjectInfo } from "./fixtures.js";

const DEFAULT_PROJECTS: ProjectInfo[] = [{ id: "my-project", name: "my-project" }];

interface VersionsFixture {
  current: string;
  autoUpdate: boolean;
  available: Array<{ tag: string; publishedAt: string }>;
  updateFailure?: {
    version: string;
    failureKind: "rolled_back" | "install_unhealthy" | "interrupted_unknown" | "restart_skipped";
    initiator: "auto" | "manual";
  };
}

async function mockVersionMenu(
  page: Page,
  versions: VersionsFixture,
  options?: {
    onAutoUpdate?: (request: { method: string; body: unknown }) => void;
    autoUpdateGate?: Promise<void>;
    autoUpdateResponse?: { status: number; body: unknown };
  },
): Promise<void> {
  await page.route("**/api/runtime/info", (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ version: versions.current }),
    });
  });
  await page.route("**/api/runtime/versions", (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(versions),
    });
  });
  await page.route("**/api/runtime/versions/switch", (route) => {
    void route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({ accepted: true, version: versions.available[0]?.tag ?? "" }),
    });
  });
  await page.route("**/api/runtime/auto-update", async (route) => {
    const request = route.request();
    const body: unknown = request.postDataJSON();
    options?.onAutoUpdate?.({ method: request.method(), body });
    if (options?.autoUpdateGate) await options.autoUpdateGate;
    const response = options?.autoUpdateResponse ?? { status: 200, body: { autoUpdate: true } };
    await route.fulfill({
      status: response.status,
      contentType: "application/json",
      body: JSON.stringify(response.body),
    });
  });
}

/** A token's computed colour in the page's current theme, read from a probe element. */
function tokenColor(
  page: Page,
  token: string,
  property: "color" | "background-color",
): Promise<string> {
  return page.evaluate(
    ([name, cssProperty]) => {
      const probe = document.createElement("div");
      probe.style.setProperty(cssProperty, `var(${name})`);
      document.body.append(probe);
      const value = getComputedStyle(probe).getPropertyValue(cssProperty);
      probe.remove();
      return value;
    },
    [token, property] as const,
  );
}

test.describe("Version menu Auto checkbox", () => {
  test("live version chip takes content width up to 24ch", async ({ page }) => {
    const versions: VersionsFixture = {
      current: "1.4.0",
      autoUpdate: false,
      available: [],
    };
    let infoFetches = 0;
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await mockVersionMenu(page, versions);
    await page.route("**/api/runtime/info", async (route) => {
      infoFetches += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ version: versions.current }),
      });
    });
    await page.setViewportSize({ width: 640, height: 500 });
    await page.clock.install();

    await page.goto("/");
    const trigger = page.getByRole("button", { name: /Show Spur version information/ });
    await expect(trigger).toContainText("1.4.0");
    const label = trigger.locator("span").first();
    await trigger.evaluate((element) => {
      element.dataset.versionAnimationStarts = "0";
      element.addEventListener("animationstart", (event) => {
        if (event.target instanceof HTMLSpanElement) {
          const count = Number(element.dataset.versionAnimationStarts ?? "0");
          element.dataset.versionAnimationStarts = String(count + 1);
        }
      });
    });

    const initialLabelBox = await label.boundingBox();
    if (!initialLabelBox) throw new Error("version label has no box");

    const unchangedFetches = infoFetches;
    await page.clock.fastForward(5_100);
    await expect.poll(() => infoFetches).toBeGreaterThan(unchangedFetches);
    await expect(trigger).toHaveAttribute("data-version-animation-starts", "0");

    versions.current = "1.8.0-9-gbb3363fed";
    const changedFetches = infoFetches;
    await page.clock.fastForward(5_100);
    await expect.poll(() => infoFetches).toBeGreaterThan(changedFetches);
    await expect(trigger).toContainText("1.8.0-9-gbb3363fed");
    await expect(trigger).toHaveAttribute("data-version-animation-starts", "1");
    await expect(label).toHaveCSS("animation-duration", "0.8s");
    await expect(label).toHaveCSS("animation-iteration-count", "1");

    const changedLabelBox = await label.boundingBox();
    if (!changedLabelBox) throw new Error("version label has no box");
    expect(initialLabelBox.width).toBeLessThan(changedLabelBox.width);
    expect(await label.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
      changedLabelBox.width + 1,
    );

    versions.current = "10.10.10-beta.1-build-20260917";
    const overflowFetches = infoFetches;
    await page.clock.fastForward(5_100);
    await expect.poll(() => infoFetches).toBeGreaterThan(overflowFetches);
    await expect(trigger).toContainText("10.10.10-beta.1-build-20260917");
    await expect(label).toHaveAttribute("title", "10.10.10-beta.1-build-20260917");
    await expect(trigger).toHaveAttribute("data-version-animation-starts", "2");
    const overflowLabelBox = await label.boundingBox();
    if (!overflowLabelBox) throw new Error("version label has no box");
    const probeWidth = await label.evaluate((element) => {
      const probe = document.createElement("span");
      // A 24ch box in the label's font; a run of glyphs would add letter-spacing.
      probe.style.display = "inline-block";
      probe.style.width = "24ch";
      element.parentElement?.appendChild(probe);
      const width = probe.getBoundingClientRect().width;
      probe.remove();
      return width;
    });
    expect(overflowLabelBox.width).toBeLessThanOrEqual(probeWidth + 1);
    expect(overflowLabelBox.width).toBeGreaterThanOrEqual(probeWidth - 1);
    expect(await label.evaluate((element) => element.scrollWidth)).toBeGreaterThan(
      overflowLabelBox.width,
    );

    await page.emulateMedia({ reducedMotion: "reduce" });
    versions.current = "9.9.9-beta";
    const reducedMotionFetches = infoFetches;
    await page.clock.fastForward(5_100);
    await expect.poll(() => infoFetches).toBeGreaterThan(reducedMotionFetches);
    await expect(trigger).toContainText("9.9.9-beta");
    await expect(trigger).toHaveAttribute("data-version-animation-starts", "2");
    await expect(label).toHaveCSS("animation-name", "none");
  });

  test("header keeps name+version and Auto on one row at 640px, no wrap", async ({ page }) => {
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await mockVersionMenu(page, {
      current: "1.4.2",
      autoUpdate: false,
      available: [{ tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" }],
    });
    await page.setViewportSize({ width: 640, height: 800 });

    await page.goto("/");
    await page.getByRole("button", { name: /Show Spur version information/ }).click();

    const autoLabel = page.getByRole("checkbox", { name: "Auto update" }).locator("..");
    const headerRow = autoLabel.locator("..");
    const nameGroup = headerRow.locator("> span").first();
    // Shown as drawn: "v" prefix, uppercased by the footer type ("SPUR V1.4.2").
    await expect(nameGroup).toHaveText("Spur v1.4.2");
    await expect(nameGroup.locator("b")).toHaveCSS("text-transform", "uppercase");
    await expect(autoLabel).toContainText("Auto-update");
    const [nameBox, autoBox] = await Promise.all([
      nameGroup.boundingBox(),
      autoLabel.boundingBox(),
    ]);

    expect(nameBox).not.toBeNull();
    expect(autoBox).not.toBeNull();
    if (!nameBox || !autoBox) throw new Error("unreachable");
    expect(Math.abs(nameBox.y - autoBox.y)).toBeLessThanOrEqual(1);
  });

  test("off state: tertiary OFF word, unchecked box", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await mockVersionMenu(page, {
      current: "1.4.2",
      autoUpdate: false,
      available: [{ tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" }],
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Show Spur version information/ }).click();

    const checkbox = page.getByRole("checkbox", { name: "Auto update" });
    await expect(checkbox).not.toBeChecked();
    await expect(checkbox).toBeEnabled();
    const word = page.getByTestId("version-auto-word");
    await expect(word).toHaveText("off");
    await expect(word).toHaveClass(/text-\[var\(--color-text-tertiary\)\]/);
    await expect(word).toHaveCSS("color", "rgb(139, 139, 144)");
  });

  test("on state: bold ready ON word, checked box", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await mockVersionMenu(page, {
      current: "1.4.2",
      autoUpdate: true,
      available: [{ tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" }],
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Show Spur version information/ }).click();

    const checkbox = page.getByRole("checkbox", { name: "Auto update" });
    await expect(checkbox).toBeChecked();
    const word = page.getByTestId("version-auto-word");
    await expect(word).toHaveText("on");
    await expect(word).toHaveCSS("color", "rgb(63, 185, 80)");
    await expect(word).toHaveCSS("font-weight", "700");
  });

  test("Auto label carries a non-empty tooltip", async ({ page }) => {
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await mockVersionMenu(page, {
      current: "1.4.2",
      autoUpdate: false,
      available: [{ tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" }],
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Show Spur version information/ }).click();

    const label = page.getByRole("checkbox", { name: "Auto update" }).locator("..");
    const title = await label.getAttribute("title");
    expect(title).toBeTruthy();
  });

  test("toggling posts enabled to the daemon and the box ends checked", async ({ page }) => {
    const autoUpdateCalls: unknown[] = [];
    let releaseAutoUpdate = () => {};
    const autoUpdateGate = new Promise<void>((resolve) => {
      releaseAutoUpdate = resolve;
    });
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await mockVersionMenu(
      page,
      {
        current: "1.4.2",
        autoUpdate: false,
        available: [{ tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" }],
      },
      {
        onAutoUpdate: (request) => autoUpdateCalls.push(request),
        autoUpdateGate,
        autoUpdateResponse: { status: 200, body: { autoUpdate: true } },
      },
    );

    await page.goto("/");
    await page.getByRole("button", { name: /Show Spur version information/ }).click();

    const checkbox = page.getByRole("checkbox", { name: "Auto update" });
    const expectedRequests = [{ method: "POST", body: { enabled: true } }];
    try {
      await checkbox.click();
      await expect.poll(() => autoUpdateCalls).toEqual(expectedRequests);
      await expect(checkbox).toBeVisible();
      await expect(checkbox).toHaveAttribute("aria-disabled", "true");
    } finally {
      releaseAutoUpdate();
    }

    await expect(checkbox).toBeEnabled();
    await expect(checkbox).toBeChecked();
    expect(autoUpdateCalls).toEqual(expectedRequests);
  });

  test("version list markup is unchanged: Switch button still renders per non-current row", async ({
    page,
  }) => {
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await mockVersionMenu(page, {
      current: "1.4.2",
      autoUpdate: false,
      available: [
        { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
        { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
      ],
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Show Spur version information/ }).click();

    await expect(page.getByRole("button", { name: "Switch Spur to 1.5.0" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Switch Spur to 1.4.2" })).toHaveCount(0);
  });

  test("confirm dialog states the auto-update disarm only when Auto is on", async ({ page }) => {
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await mockVersionMenu(page, {
      current: "1.4.2",
      autoUpdate: true,
      available: [
        { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
        { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
      ],
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Show Spur version information/ }).click();
    await page.getByRole("button", { name: "Switch Spur to 1.5.0" }).click();

    const dialog = page.getByRole("dialog", { name: "Switch Spur version" });
    await expect(dialog).toContainText("Auto update will be turned off.");
  });

  test("confirm dialog omits the auto-update sentence when Auto is off", async ({ page }) => {
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await mockVersionMenu(page, {
      current: "1.4.2",
      autoUpdate: false,
      available: [
        { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
        { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
      ],
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Show Spur version information/ }).click();
    await page.getByRole("button", { name: "Switch Spur to 1.5.0" }).click();

    const dialog = page.getByRole("dialog", { name: "Switch Spur version" });
    await expect(dialog).not.toContainText("Auto update will be turned off.");
  });

  test("a rolled-back update shows the red rollback glyph, not the severity triangle", async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await mockVersionMenu(page, {
      current: "1.4.2",
      autoUpdate: false,
      available: [
        { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
        { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
      ],
      updateFailure: { version: "1.5.0", failureKind: "rolled_back", initiator: "auto" },
    });

    await page.goto("/");

    const glyph = page.getByTestId("version-rollback-icon");
    await expect(glyph).toBeVisible();
    await expect(page.getByTestId("version-alert-icon")).toHaveCount(0);
    await expect(glyph).toHaveClass(/text-\[var\(--color-status-error\)\]/);
    await expect(glyph).toHaveCSS("color", "rgb(255, 102, 102)");

    await page.getByRole("button", { name: /Show Spur version information/ }).click();
    const notice = page.getByTestId("version-update-failure");
    await expect(notice).toHaveRole("alert");
    await expect(notice.locator("> b")).toHaveText("Update to v1.5.0 failed");
    await expect(notice.locator("> span")).toHaveText(
      "An automatic rollback happened. Auto-update paused.",
    );
    await expect(notice).toHaveCSS(
      "background-color",
      await tokenColor(page, "--color-status-error-bg", "background-color"),
    );
    await expect(notice.locator("> span")).toHaveCSS(
      "color",
      await tokenColor(page, "--color-text-secondary", "color"),
    );
    const checkbox = page.getByRole("checkbox", { name: "Auto update" });
    const headerRow = checkbox.locator("..").locator("..");
    const [noticeBox, headerBox] = await Promise.all([
      notice.boundingBox(),
      headerRow.boundingBox(),
    ]);
    expect(noticeBox).not.toBeNull();
    expect(headerBox).not.toBeNull();
    if (!noticeBox || !headerBox) throw new Error("unreachable");
    // Board 06: the notice sits under the Spur / Auto-update header.
    expect(noticeBox.y).toBeGreaterThan(headerBox.y);
    await expect(checkbox).not.toBeChecked();
    await expect(page.getByTestId("version-auto-word")).toHaveText("paused");
    const failedRow = page.locator("li", { has: page.getByText("v1.5.0", { exact: true }) });
    await expect(failedRow.getByText("failed", { exact: true })).toHaveCSS(
      "color",
      await tokenColor(page, "--color-status-error", "color"),
    );
  });

  test("an installed-but-not-restarted update asks for a restart", async ({ page }) => {
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await mockVersionMenu(page, {
      current: "1.4.2",
      autoUpdate: true,
      available: [
        { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
        { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
      ],
      updateFailure: { version: "1.5.0", failureKind: "restart_skipped", initiator: "auto" },
    });

    await page.goto("/");

    // Installed and only waiting on a restart: attention triangle, not the rollback glyph.
    await expect(page.getByTestId("version-alert-icon")).toBeVisible();
    await expect(page.getByTestId("version-rollback-icon")).toHaveCount(0);

    await page
      .getByRole("button", {
        name: "Show Spur version information, update installed, restart required",
      })
      .click();
    const notice = page.getByTestId("version-update-failure");
    await expect(notice.locator("> b")).toHaveText("v1.5.0 installed, restart required");
    await expect(notice.locator("> span")).toHaveText(
      "Services were not restarted. Restart Spur to finish.",
    );
    await expect(notice).toHaveClass(/bg-\[var\(--color-status-attention-bg\)\]/);
    await expect(page.getByRole("checkbox", { name: "Auto update" })).toBeChecked();
    const installedRow = page.locator("li", { has: page.getByText("v1.5.0", { exact: true }) });
    await expect(installedRow.getByText("installed", { exact: true })).toBeVisible();
    await expect(installedRow.getByRole("button")).toHaveCount(0);
  });

  test("re-enabling Auto clears the notice", async ({ page }) => {
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await mockVersionMenu(
      page,
      {
        current: "1.4.2",
        autoUpdate: false,
        available: [{ tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" }],
        updateFailure: { version: "1.5.0", failureKind: "install_unhealthy", initiator: "auto" },
      },
      { autoUpdateResponse: { status: 200, body: { autoUpdate: true } } },
    );

    await page.goto("/");
    await page.getByRole("button", { name: /Show Spur version information/ }).click();
    await expect(page.getByTestId("version-update-failure")).toBeVisible();

    await page.getByRole("checkbox", { name: "Auto update" }).click();

    await expect(page.getByTestId("version-update-failure")).toHaveCount(0);
    await expect(page.getByTestId("version-rollback-icon")).toHaveCount(0);
  });

  test("a manual rollback on a host with Auto off claims no suspension", async ({ page }) => {
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await mockVersionMenu(page, {
      current: "1.4.2",
      autoUpdate: false,
      available: [{ tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" }],
      updateFailure: { version: "1.5.0", failureKind: "rolled_back", initiator: "manual" },
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Show Spur version information/ }).click();

    const notice = page.getByTestId("version-update-failure");
    await expect(notice.locator("> b")).toHaveText("Update to v1.5.0 failed");
    await expect(notice.locator("> span")).toHaveText("An automatic rollback happened.");
    await expect(page.getByTestId("version-auto-word")).toHaveText("off");
  });

  test("a refused Auto write says why instead of silently snapping back", async ({ page }) => {
    const autoUpdateCalls: unknown[] = [];
    let releaseAutoUpdate = () => {};
    const autoUpdateGate = new Promise<void>((resolve) => {
      releaseAutoUpdate = resolve;
    });
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await mockVersionMenu(
      page,
      {
        current: "1.4.2",
        autoUpdate: false,
        available: [{ tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" }],
        updateFailure: { version: "1.5.0", failureKind: "rolled_back", initiator: "auto" },
      },
      {
        onAutoUpdate: (request) => autoUpdateCalls.push(request),
        autoUpdateGate,
        autoUpdateResponse: { status: 409, body: { error: "config changed on disk" } },
      },
    );

    await page.goto("/");
    const trigger = page.getByRole("button", {
      name: "Show Spur version information, update failed, auto-update is suspended",
      exact: true,
    });
    await trigger.click();
    const rollbackNotice = page.getByTestId("version-update-failure");
    await expect(rollbackNotice).toBeVisible();
    const checkbox = page.getByRole("checkbox", { name: "Auto update", exact: true });
    await expect(checkbox).not.toBeChecked();
    const expectedRequests = [{ method: "POST", body: { enabled: true } }];
    const response = page.waitForResponse(
      (result) =>
        new URL(result.url()).pathname === "/api/runtime/auto-update" &&
        result.request().method() === "POST",
    );
    try {
      await checkbox.focus();
      await expect(checkbox).toBeFocused();
      await checkbox.press("Space");
      await expect.poll(() => autoUpdateCalls).toEqual(expectedRequests);
      await expect(checkbox).toBeVisible();
      await expect(checkbox).toHaveAttribute("aria-disabled", "true");
      await expect(checkbox).toBeFocused();
      const bounds = await checkbox.boundingBox();
      if (!bounds) throw new Error("Pending Auto update checkbox has no bounds");
      await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await expect(checkbox).toBeFocused();
    } finally {
      releaseAutoUpdate();
    }

    const refusal = await response;
    expect(refusal.status()).toBe(409);
    expect(refusal.request().postDataJSON()).toEqual({ enabled: true });
    const error = page.getByTestId("version-auto-update-error");
    await expect(error).toBeVisible();
    await expect(error).toHaveText("config changed on disk");
    await expect(rollbackNotice).toBeVisible();
    await expect(checkbox).toBeEnabled();
    await expect(checkbox).not.toBeChecked();
    expect(autoUpdateCalls).toEqual(expectedRequests);
  });

  test("after a confirmed switch disarms auto-update, the reloaded page reopens with the box unchecked", async ({
    page,
  }) => {
    let liveVersion = "1.4.2";
    let autoUpdateFlag = true;
    await mockSessions(page, [], DEFAULT_PROJECTS);
    await page.route("**/api/runtime/info", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ version: liveVersion }),
      });
    });
    await page.route("**/api/runtime/versions", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          current: liveVersion,
          autoUpdate: autoUpdateFlag,
          available: [
            { tag: "1.5.0", publishedAt: "2026-06-01T00:00:00.000Z" },
            { tag: "1.4.2", publishedAt: "2026-05-30T00:00:00.000Z" },
          ],
        }),
      });
    });
    await page.route("**/api/runtime/versions/switch", (route) => {
      liveVersion = "1.5.0";
      autoUpdateFlag = false;
      void route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({ accepted: true, version: "1.5.0", autoUpdate: false }),
      });
    });

    await page.clock.install();
    await page.goto("/");
    await page.getByRole("button", { name: /Show Spur version information/ }).click();
    await page.getByRole("button", { name: "Switch Spur to 1.5.0" }).click();
    const dialog = page.getByRole("dialog", { name: "Switch Spur version" });
    await expect(dialog).toContainText("Auto update will be turned off.");
    await dialog.getByRole("button", { name: "Switch", exact: true }).click();

    // Confirmation poll runs every 3s; the daemon reports the new version on
    // the very next poll, which reloads the page.
    await page.clock.fastForward(3_100);
    await expect(page.getByRole("button", { name: /Show Spur version information/ })).toContainText(
      "1.5.0",
    );

    await page.getByRole("button", { name: /Show Spur version information/ }).click();
    const checkbox = page.getByRole("checkbox", { name: "Auto update" });
    await expect(checkbox).not.toBeChecked();
  });
});
