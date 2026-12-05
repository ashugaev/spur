import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  test,
  expect,
  type Page,
  makeCompletedSession,
  makeWorkingSession,
  mockSessions,
  type ProjectInfo,
} from "./fixtures.js";

const ARTIFACTS_DIR = process.env.SPUR_SESSION_ARTIFACTS_DIR ?? "screenshots";
const DEFAULT_PROJECTS: ProjectInfo[] = [{ id: "my-project", name: "my-project" }];
const SHEPHERD_PROJECTS: ProjectInfo[] = [
  {
    id: "spur-shepherd",
    name: "Shepherd",
    kind: "shepherd",
    prefix: "shp",
    path: "/tmp/spur-data/shepherd",
  },
];

mkdirSync(ARTIFACTS_DIR, { recursive: true });

async function mockModels(page: Page): Promise<void> {
  await page.route(/\/api\/models\?agent=.*/, (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        models: [{ id: "claude-opus", label: "Claude Opus", isDefault: true }],
      }),
    });
  });
}

async function mockSlashCommands(page: Page): Promise<void> {
  await page.route("**/slash-commands?*", (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ commands: [], skills: [], agents: [] }),
    });
  });
}

function modalShot(page: Page, heading: RegExp | string, name: string) {
  return page
    .getByRole("heading", { name: heading })
    .locator("xpath=ancestor::div[contains(@class,'shadow')][1]")
    .screenshot({ path: join(ARTIFACTS_DIR, name) });
}

function modalForHeading(page: Page, heading: RegExp | string) {
  return page
    .getByRole("heading", { name: heading })
    .locator("xpath=ancestor::div[contains(@class,'shadow')][1]");
}

async function expectModalGeometry(page: Page, heading: RegExp | string): Promise<number> {
  const modal = modalForHeading(page, heading);
  const box = await modal.boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual((page.viewportSize()?.height ?? 0) + 1);
  }

  const body = modal.locator("[data-spawn-modal-body]");
  await expect(body).toBeVisible();
  const bodyGeometry = await body.evaluate((element) => ({
    overflow: getComputedStyle(element).overflowY,
  }));
  expect(bodyGeometry.overflow).toBe("auto");

  const textarea = modal.getByRole("textbox").first();
  const promptGeometry = await textarea.evaluate((element) => {
    const style = getComputedStyle(element);
    const padding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
    return {
      clientHeight: element.clientHeight,
      lineHeight: Number.parseFloat(style.lineHeight),
      writingHeight: element.clientHeight - padding,
    };
  });
  expect(promptGeometry.writingHeight).toBeGreaterThanOrEqual(promptGeometry.lineHeight * 4 - 1);
  return promptGeometry.clientHeight;
}

async function expectAuxiliaryTargetVisible(
  modal: ReturnType<typeof modalForHeading>,
  scrollerSelector: string,
  target: ReturnType<Page["locator"]>,
): Promise<void> {
  const scroller = modal.locator(scrollerSelector);
  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(target).toBeVisible();
  const intersects = await target.evaluate((element, selector) => {
    const targetRect = element.getBoundingClientRect();
    const scrollerRect = element.closest(selector)?.getBoundingClientRect();
    return Boolean(
      scrollerRect && targetRect.bottom > scrollerRect.top && targetRect.top < scrollerRect.bottom,
    );
  }, scrollerSelector);
  expect(intersects).toBe(true);
}

async function expectFooterInViewport(
  page: Page,
  modal: ReturnType<typeof modalForHeading>,
  submitName: RegExp,
): Promise<void> {
  const box = await modal.getByRole("button", { name: submitName }).boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()?.height ?? 0);
  }
}

async function installDeniedVoiceMock(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => {
          throw new Error("Microphone denied in test");
        },
      },
    });
  });
  await page.route("**/api/runtime/voice", (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ available: true, modelPath: "/test/model.bin" }),
    });
  });
}

function mockSessionDetail(page: Page, session: ReturnType<typeof makeWorkingSession>) {
  return page.route(`**/api/sessions/${session.id}`, (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(session),
    });
  });
}

test.describe("spawn modal capture", () => {
  for (const theme of ["dark", "light"] as const) {
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 744, height: 1133 },
      { width: 1133, height: 744 },
      { width: 1440, height: 900 },
    ]) {
      test(`${theme} ${viewport.width}: all launch variants retain task and settings`, async ({
        page,
      }) => {
        await page.addInitScript(
          (value) => window.localStorage.setItem("spur:theme", value),
          theme,
        );
        await page.setViewportSize(viewport);
        await mockSessions(page, [], DEFAULT_PROJECTS);
        await mockModels(page);
        await mockSlashCommands(page);
        await page.goto("/");
        await page.getByRole("button", { name: /spawn session/i }).click();
        let modal = modalForHeading(page, /spawn session/i);
        const disclosure = modal.getByRole("button", { name: /Settings/ });
        await expect(disclosure).toHaveAttribute("aria-expanded", "false");
        await expectModalGeometry(page, /spawn session/i);
        await disclosure.click();
        await modal.getByLabel("branch name").fill("feature/retained");
        await disclosure.click();
        await expect(modal.getByLabel("branch name")).toBeHidden();
        await disclosure.click();
        await expect(modal.getByLabel("branch name")).toHaveValue("feature/retained");
        await expectFooterInViewport(page, modal, /^spawn$/i);
        await modalShot(page, /spawn session/i, `spawn-${theme}-${viewport.width}.png`);
        await modal.getByRole("button", { name: "Close", exact: true }).click();

        const session = makeCompletedSession({
          id: `matrix-${theme}-${viewport.width}`,
          project: "my-project",
          prompt: "Retain task",
        });
        await mockSessionDetail(page, session);
        await page.goto(`/sessions/${session.id}`);
        await page.getByRole("button", { name: /edit & respawn/i }).click();
        modal = modalForHeading(page, "Edit & Respawn");
        await expect(modal.getByRole("button", { name: /Settings/ })).toHaveCount(0);
        await expect(modal.getByRole("button", { name: "Cancel" })).toBeVisible();
        await expectModalGeometry(page, "Edit & Respawn");
        await modalShot(page, "Edit & Respawn", `respawn-${theme}-${viewport.width}.png`);
        await modal.getByRole("button", { name: "Cancel" }).click();

        const desk = makeWorkingSession({
          id: `matrix-desk-${theme}-${viewport.width}`,
          project: "my-project",
          worktree: true,
        });
        await mockSessionDetail(page, desk);
        await page.goto(`/sessions/${desk.id}`);
        await page.getByRole("button", { name: "More session actions" }).click();
        await page.getByRole("menuitem", { name: /^desk agent$/i }).click();
        modal = modalForHeading(page, "Desk agent");
        await expect(modal.getByRole("combobox", { name: "Spawn project" })).toHaveCount(0);
        await modal.getByRole("button", { name: /Settings/ }).click();
        await expect(modal.getByLabel("branch name")).toBeVisible();
        await expect(modal.getByRole("button", { name: "Add step" })).toBeVisible();
        await expectModalGeometry(page, "Desk agent");
        await expectFooterInViewport(page, modal, /^spawn$/i);
        await modalShot(page, "Desk agent", `desk-${theme}-${viewport.width}.png`);
      });
    }
  }

  test("desktop spawn, shepherd, respawn, and desk modals", async ({ page }) => {
    await mockSessions(
      page,
      [makeWorkingSession({ id: "capture-spawn-1", project: "my-project" })],
      DEFAULT_PROJECTS,
    );
    // Registered after mockSessions so this catalog wins (Playwright routes
    // match most-recently-registered first).
    await mockModels(page);
    await mockSlashCommands(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await page.getByRole("button", { name: /spawn session/i }).click();
    await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();
    await modalShot(page, /spawn session/i, "spawn-modal-01-desktop-spawn.png");

    await page.getByRole("button", { name: "Close", exact: true }).click();
    await mockSessions(page, [], SHEPHERD_PROJECTS);
    await page.reload();
    await page.getByRole("button", { name: "Spawn Shepherd" }).click();
    await expect(page.getByRole("combobox", { name: "Spawn project" })).toHaveValue(
      "spur-shepherd",
    );
    await modalShot(page, /spawn session/i, "spawn-modal-02-shepherd-spawn.png");

    const respawnSession = makeCompletedSession({
      id: "capture-respawn-1",
      project: "my-project",
      prompt: "Retry with screenshot",
    });
    await mockSessionDetail(page, respawnSession);
    await page.goto(`/sessions/${respawnSession.id}`);
    await page.getByRole("button", { name: /edit & respawn/i }).click();
    await expect(page.getByRole("combobox", { name: "Respawn agent" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Respawn model" })).toBeVisible();
    await modalShot(page, "Edit & Respawn", "spawn-modal-03-respawn-layout.png");
    await expect(page.getByRole("button", { name: "Slash" })).toBeVisible();
    await expect(page.getByRole("button", { name: /^respawn$/i })).toContainText("⌘ + ⏎");
    await modalShot(page, "Edit & Respawn", "spawn-modal-04-respawn-footer.png");

    const deskSession = makeWorkingSession({
      id: "capture-desk-1",
      project: "my-project",
      worktree: true,
    });
    await mockSessionDetail(page, deskSession);
    await page.goto(`/sessions/${deskSession.id}`);
    await page.getByRole("button", { name: "More session actions" }).click();
    await page.getByRole("menuitem", { name: /^desk agent$/i }).click();
    const deskModal = page
      .getByRole("heading", { name: "Desk agent" })
      .locator("xpath=ancestor::div[contains(@class,'shadow')][1]");
    await expect(deskModal.getByRole("button", { name: "Slash" })).toBeVisible();
    await expect(deskModal.getByRole("button", { name: /^spawn$/i })).toContainText("⌘ + ⏎");
    await deskModal.screenshot({
      path: join(ARTIFACTS_DIR, "spawn-modal-05-desk-agent-footer.png"),
    });
  });

  test("session mode picker preselects the project default", async ({ page }) => {
    await mockModels(page);
    await mockSlashCommands(page);
    const modedProjects: ProjectInfo[] = [
      {
        id: "council-project",
        name: "council-project",
        modes: {
          manager: { skill: "manager", default: true },
          council: { skill: "council" },
        },
      },
    ];
    await mockSessions(
      page,
      [makeWorkingSession({ id: "capture-spawn-mode-1", project: "council-project" })],
      modedProjects,
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await page.getByRole("button", { name: /spawn session/i }).click();
    await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();
    await page.getByRole("combobox", { name: "Spawn project" }).selectOption("council-project");
    await page.getByRole("button", { name: /Settings/ }).click();

    const modeSelect = page.getByRole("combobox", { name: "Spawn session mode" });
    await expect(modeSelect).toHaveValue("manager");
    await expect(modeSelect.locator("option")).toHaveCount(2);
    await modalShot(page, /spawn session/i, "spawn-modal-07-session-mode.png");
  });

  test("session mode select stays within the viewport with a long mode name across breakpoints", async ({
    page,
  }) => {
    await mockModels(page);
    await mockSlashCommands(page);
    const longModeProjects: ProjectInfo[] = [
      {
        id: "council-project",
        name: "council-project",
        modes: {
          manager: { skill: "manager", default: true },
          council: { skill: "council" },
          "principal-engineering-review-committee": { skill: "review" },
        },
      },
    ];
    await mockSessions(
      page,
      [makeWorkingSession({ id: "capture-spawn-mode-viewport", project: "council-project" })],
      longModeProjects,
    );

    const viewports = [
      { width: 390, height: 844, label: "mobile" },
      { width: 744, height: 1133, label: "tablet-portrait" },
      { width: 1133, height: 744, label: "tablet-landscape" },
      { width: 1440, height: 900, label: "desktop" },
    ];

    for (const viewport of viewports) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto("/");
      await page.getByRole("button", { name: /spawn session/i }).click();
      await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();
      await page.getByRole("combobox", { name: "Spawn project" }).selectOption("council-project");
      await page.getByRole("button", { name: /Settings/ }).click();

      const modeSelect = page.getByRole("combobox", { name: "Spawn session mode" });
      await expect(modeSelect).toHaveValue("manager");
      const box = await modeSelect.boundingBox();
      expect(box).not.toBeNull();
      if (box) {
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
      }

      const overflow = await page.evaluate(
        () => document.body.scrollWidth - document.body.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(1);

      const modal = page
        .getByRole("heading", { name: /spawn session/i })
        .locator("xpath=ancestor::div[contains(@class,'shadow')][1]");
      await modal.screenshot({
        path: join(ARTIFACTS_DIR, `spawn-modal-08-session-mode-${viewport.label}.png`),
      });

      await page.getByRole("button", { name: "Close", exact: true }).click();
    }
  });

  test("mobile spawn modal stays in viewport", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockModels(page);
    await mockSlashCommands(page);
    const mobileModedProjects: ProjectInfo[] = [
      {
        id: "my-project",
        name: "my-project",
        modes: { manager: { skill: "manager", default: true } },
      },
    ];
    await mockSessions(
      page,
      [makeWorkingSession({ id: "capture-spawn-mobile", project: "my-project" })],
      mobileModedProjects,
    );
    await page.goto("/");
    await page.getByRole("button", { name: /spawn session/i }).click();
    await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();
    await page.getByRole("button", { name: /Settings/ }).click();
    await expect(page.getByRole("combobox", { name: "Spawn session mode" })).toHaveValue("manager");
    const modal = page
      .getByRole("heading", { name: /spawn session/i })
      .locator("xpath=ancestor::div[contains(@class,'shadow')][1]");
    const box = await modal.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()?.height ?? 0);
    }
    await modal.screenshot({ path: join(ARTIFACTS_DIR, "spawn-modal-06-mobile-spawn.png") });
  });

  test("desktop prompt preserves four lines and owns long-text scrolling", async ({ page }) => {
    await mockModels(page);
    await mockSlashCommands(page);
    await mockSessions(
      page,
      [makeWorkingSession({ id: "capture-spawn-responsive", project: "my-project" })],
      DEFAULT_PROJECTS,
    );

    for (const height of [900, 600]) {
      await page.setViewportSize({ width: 1440, height });
      await page.goto("/");
      await page.getByRole("button", { name: /spawn session/i }).click();
      await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();
      await expectModalGeometry(page, /spawn session/i);
      await expect(page.getByRole("button", { name: /^spawn$/i })).toBeVisible();
      await page.getByRole("button", { name: "Close", exact: true }).click();
    }

    await page.setViewportSize({ width: 1440, height: 600 });
    await page.goto("/");
    await page.getByRole("button", { name: /spawn session/i }).click();
    const modal = modalForHeading(page, /spawn session/i);
    const textarea = modal.getByRole("textbox").first();
    await textarea.fill(Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n"));
    const textScroll = await textarea.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      return {
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        scrollTop: element.scrollTop,
      };
    });
    expect(textScroll.scrollHeight).toBeGreaterThan(textScroll.clientHeight);
    expect(textScroll.scrollTop).toBeGreaterThan(0);
    await expectModalGeometry(page, /spawn session/i);
  });

  test("dense spawn controls remain reachable at the short viewport", async ({ page }) => {
    await mockModels(page);
    await mockSlashCommands(page);
    await mockSessions(
      page,
      [makeWorkingSession({ id: "capture-spawn-dense", project: "my-project" })],
      [
        {
          id: "my-project",
          name: "A project name long enough to wrap modal fields",
          modes: {
            "principal-engineering-review-committee": { skill: "review", default: true },
          },
        },
      ],
    );
    await page.setViewportSize({ width: 375, height: 340 });
    await page.goto("/");
    await page.getByRole("button", { name: /spawn session/i }).click();
    const modal = modalForHeading(page, /spawn session/i);
    await modal.getByRole("button", { name: /Settings/ }).click();
    await modal.getByLabel("Auto-close session").check();
    const addStep = modal.getByRole("button", { name: "Add step" });
    for (let index = 0; index < 8; index += 1) {
      await addStep.evaluate((button: HTMLButtonElement) => button.click());
    }

    await expectModalGeometry(page, /spawn session/i);
    await expectAuxiliaryTargetVisible(modal, "[data-spawn-modal-body]", addStep);
    await expect(modal.getByLabel("Auto-close conditions")).toBeAttached();
    await expect(modal.getByPlaceholder("Base branch")).toBeAttached();
    await expectFooterInViewport(page, modal, /^spawn$/i);
  });

  test("dense respawn extras remain reachable at the short viewport", async ({ page }) => {
    await mockModels(page);
    await mockSlashCommands(page);
    await installDeniedVoiceMock(page);
    const startupArtifacts = Array.from({ length: 12 }, (_, index) => ({
      id: `startup-${index}.png`,
      name: `startup-${index}.png`,
      size: 128,
      mimeType: "image/png",
      kind: "image" as const,
      origin: "intentional" as const,
      createdAt: "2026-04-02T10:00:00.000Z",
      updatedAt: "2026-04-02T10:00:00.000Z",
    }));
    const session = makeCompletedSession({
      id: "capture-respawn-dense",
      project: "my-project",
      prompt: "Retry with all context",
      startupAttachmentIds: startupArtifacts.map((artifact) => artifact.id),
      artifacts: startupArtifacts,
      slots: {
        links: [{ label: "pr", url: "https://github.com/example/repo/pull/1" }],
      },
    });
    await mockSessionDetail(page, session);
    await page.setViewportSize({ width: 375, height: 340 });
    await page.goto(`/sessions/${session.id}`);
    await page.getByRole("button", { name: /edit & respawn/i }).click();
    const modal = modalForHeading(page, "Edit & Respawn");
    const textarea = modal.getByPlaceholder("Initial message...");
    await textarea.evaluate((element) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["PNG"], "new-context.png", { type: "image/png" }));
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: transfer,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect(modal.locator('img[alt="new-context.png"]')).toBeAttached();
    await modal.getByRole("button", { name: /start voice recording/i }).click();
    await expect(modal.getByText(/Microphone denied in test/i)).toBeAttached();

    await expectModalGeometry(page, "Edit & Respawn");
    await expect(modal.getByRole("note")).toBeAttached();
    const lastImage = modal.locator('img[alt="startup-11.png"]');
    await expectAuxiliaryTargetVisible(modal, "[data-spawn-modal-body]", lastImage);
    await expectFooterInViewport(page, modal, /^respawn$/i);
  });

  test("dense desk steps remain reachable at the short viewport", async ({ page }) => {
    await mockModels(page);
    await mockSlashCommands(page);
    const session = makeWorkingSession({
      id: "capture-desk-dense",
      project: "my-project",
      worktree: true,
    });
    await mockSessionDetail(page, session);
    await page.setViewportSize({ width: 375, height: 340 });
    await page.goto(`/sessions/${session.id}`);
    await page.getByRole("button", { name: "More session actions" }).click();
    await page.getByRole("menuitem", { name: /^desk agent$/i }).click();
    const modal = modalForHeading(page, "Desk agent");
    await modal.getByRole("button", { name: /Settings/ }).click();
    const addStep = modal.getByRole("button", { name: "Add step" });
    for (let index = 0; index < 8; index += 1) {
      await addStep.evaluate((button: HTMLButtonElement) => button.click());
    }

    await expectModalGeometry(page, "Desk agent");
    await expectAuxiliaryTargetVisible(modal, "[data-spawn-modal-body]", addStep);
    await expectFooterInViewport(page, modal, /^spawn$/i);
  });
});
