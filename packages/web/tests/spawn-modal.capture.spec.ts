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
import {
  chooseSpawnProject,
  closeSpawnPanel,
  openSpawnOptions,
} from "./fixtures/spawn-controls.js";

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

async function mockSpawnPreflight(page: Page, branch: string | null): Promise<void> {
  await page.route("**/api/preflight", (route) => route.fulfill({ json: { branch } }));
}

function modalShot(page: Page, heading: RegExp | string, name: string) {
  return modalForHeading(page, heading).screenshot({ path: join(ARTIFACTS_DIR, name) });
}

function modalForHeading(page: Page, heading: RegExp | string) {
  return page.getByRole("dialog", { name: heading, exact: true }).locator("[data-spawn-surface]");
}

async function expectModalInViewport(page: Page, modal: ReturnType<typeof modalForHeading>) {
  const box = await modal.boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual((page.viewportSize()?.height ?? 0) + 1);
  }

  const surfaceGeometry = await modal.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
    scrollTop: element.scrollTop,
  }));
  expect(surfaceGeometry.scrollHeight).toBeLessThanOrEqual(surfaceGeometry.clientHeight + 1);
  expect(surfaceGeometry.scrollTop).toBe(0);
}

async function expectModalGeometry(
  page: Page,
  modal: ReturnType<typeof modalForHeading>,
  promptName: string,
): Promise<number> {
  await expectModalInViewport(page, modal);
  const textarea = modal.getByRole("textbox", { name: promptName, exact: true });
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
    await expect(page.getByRole("button", { name: "Spawn project" })).toHaveText(
      "Shepherd (Built In)",
    );
    await modalShot(page, /spawn session/i, "spawn-modal-02-shepherd-spawn.png");

    const respawnSession = makeCompletedSession({
      id: "capture-respawn-1",
      project: "my-project",
      prompt: "Retry with screenshot",
    });
    await mockSessionDetail(page, respawnSession);
    await page.goto(`/sessions/${respawnSession.id}`);
    await page.getByRole("button", { name: "Edit and respawn", exact: true }).click();
    const respawnModal = modalForHeading(page, "Respawn");
    await expect(respawnModal.getByRole("button", { name: "Respawn agent" })).toBeVisible();
    await modalShot(page, "Respawn", "spawn-modal-03-respawn-layout.png");
    await respawnModal.getByRole("textbox", { name: "Respawn prompt" }).fill("/");
    await expect(respawnModal.getByRole("listbox", { name: "Slash suggestions" })).toBeVisible();
    await expect(page.getByRole("button", { name: /^respawn$/i })).toContainText("⌘ + ⏎");
    await modalShot(page, "Respawn", "spawn-modal-04-respawn-footer.png");

    const deskSession = makeWorkingSession({
      id: "capture-desk-1",
      project: "my-project",
      worktree: true,
    });
    await mockSessionDetail(page, deskSession);
    await page.goto(`/sessions/${deskSession.id}`);
    await page.getByRole("button", { name: "Desk actions" }).click();
    await page.getByRole("menuitem", { name: "Spawn agent", exact: true }).click();
    const deskModal = modalForHeading(page, "Desk agent");
    await deskModal.getByRole("textbox", { name: "Desk agent prompt" }).fill("/");
    await expect(deskModal.getByRole("listbox", { name: "Slash suggestions" })).toBeVisible();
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
    await chooseSpawnProject(page, "council-project");

    const options = await openSpawnOptions(page);
    await options.getByRole("button", { name: /Mode manager/i }).click();
    const modes = options.getByRole("group", { name: "Spawn session mode" });
    await expect(modes.getByRole("radio", { name: "manager", exact: true })).toBeChecked();
    await expect(modes.getByRole("radio")).toHaveCount(2);
    await page.screenshot({ path: join(ARTIFACTS_DIR, "spawn-modal-07-session-mode.png") });
  });

  test("session mode picker stays within the viewport with a long mode name across breakpoints", async ({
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
      { width: 768, height: 900, label: "tablet" },
      { width: 1440, height: 900, label: "desktop" },
    ];

    for (const viewport of viewports) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto("/");
      await page.getByRole("button", { name: /spawn session/i }).click();
      await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();
      await chooseSpawnProject(page, "council-project");

      const options = await openSpawnOptions(page);
      await options.getByRole("button", { name: /^Mode /i }).click();
      const modes = options.getByRole("group", { name: "Spawn session mode" });
      await modes.getByRole("radio", { name: "principal-engineering-review-committee" }).check();
      const modeTrigger = options.getByRole("button", {
        name: /Mode principal-engineering-review-committee/i,
      });
      await modeTrigger.scrollIntoViewIfNeeded();
      const box = await modeTrigger.boundingBox();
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

      await page.screenshot({
        path: join(ARTIFACTS_DIR, `spawn-modal-08-session-mode-${viewport.label}.png`),
      });

      await modeTrigger.click();
      await closeSpawnPanel(page, options);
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
    const options = await openSpawnOptions(page);
    await expect(options.getByRole("button", { name: /Mode manager/i })).toBeVisible();
    await closeSpawnPanel(page, options);
    const modal = modalForHeading(page, /spawn session/i);
    const box = await modal.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()?.height ?? 0);
    }
    await modal.screenshot({ path: join(ARTIFACTS_DIR, "spawn-modal-06-mobile-spawn.png") });
  });

  test("desktop prompt shrinks to four lines and owns long-text scrolling", async ({ page }) => {
    await mockModels(page);
    await mockSlashCommands(page);
    await mockSpawnPreflight(page, null);
    await mockSessions(
      page,
      [makeWorkingSession({ id: "capture-spawn-responsive", project: "my-project" })],
      DEFAULT_PROJECTS,
    );

    const promptHeights: number[] = [];
    for (const height of [900, 600]) {
      await page.setViewportSize({ width: 1440, height });
      await page.goto("/");
      await page.getByRole("button", { name: /spawn session/i }).click();
      await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();
      const modal = modalForHeading(page, /spawn session/i);
      promptHeights.push(await expectModalGeometry(page, modal, "Prompt..."));
      await expect(page.getByRole("button", { name: /^spawn$/i })).toBeVisible();
      await page.getByRole("button", { name: "Close", exact: true }).click();
    }

    expect(promptHeights[1]).toBeLessThan(promptHeights[0]);

    await page.setViewportSize({ width: 1440, height: 600 });
    await page.goto("/");
    await page.getByRole("button", { name: /spawn session/i }).click();
    const modal = modalForHeading(page, /spawn session/i);
    const textarea = modal.getByRole("textbox", { name: "Prompt...", exact: true });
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
    await expectModalGeometry(page, modal, "Prompt...");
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
    await mockSpawnPreflight(page, "feature/dense-spawn");
    await modal.getByRole("textbox", { name: "Prompt...", exact: true }).fill("Dense spawn task");
    const options = await openSpawnOptions(page);
    await options.getByRole("checkbox", { name: "Auto-close session" }).check();
    const addStep = options.getByRole("button", { name: "Add follow-up", exact: true });
    for (let index = 0; index < 8; index += 1) {
      await addStep.click();
    }

    await expect(options.getByRole("textbox", { name: "Step 8" })).toBeVisible();
    await expect(addStep).toBeInViewport();
    await expect(options.getByLabel("Auto-close conditions")).toBeAttached();
    await expect(options.getByPlaceholder("Base branch")).toBeAttached();
    await closeSpawnPanel(page, options);
    await expectModalGeometry(page, modal, "Prompt...");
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
    await page.getByRole("button", { name: "Edit and respawn", exact: true }).click();
    const modal = modalForHeading(page, "Respawn");
    const textarea = modal.getByRole("textbox", { name: "Respawn prompt" });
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
    const removeUpload = modal.getByRole("button", { name: "Remove new-context.png" });
    await expect(removeUpload).toBeInViewport({ ratio: 1 });
    await modal.getByRole("button", { name: /start voice recording/i }).click();
    await expect(modal.getByText(/Microphone denied in test/i)).toBeInViewport({ ratio: 1 });

    await expectModalGeometry(page, modal, "Respawn prompt");
    await expect(modal.getByRole("note")).toBeInViewport({ ratio: 1 });
    await expect(modal.getByRole("button", { name: "startup-0.png", exact: true })).toBeInViewport({
      ratio: 1,
    });
    const lastImage = modal.getByRole("button", { name: "startup-11.png", exact: true });
    await lastImage.scrollIntoViewIfNeeded();
    await expect(lastImage).toBeInViewport({ ratio: 1 });
    await expectFooterInViewport(page, modal, /^respawn$/i);
    await lastImage.click();
    await expect(lastImage).toHaveAttribute("aria-pressed", "false");
    await removeUpload.click();
    await expect(removeUpload).toHaveCount(0);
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
    await page.getByRole("button", { name: "Task actions" }).click();
    await page.getByRole("menuitem", { name: "Add agent", exact: true }).click();
    const modal = modalForHeading(page, "Spawn agent");
    await modal.getByRole("textbox", { name: "Agent prompt", exact: true }).fill("Dense desk task");
    const options = await openSpawnOptions(page);
    const addStep = options.getByRole("button", { name: "Add follow-up", exact: true });
    for (let index = 0; index < 8; index += 1) {
      await addStep.click();
    }

    await expect(options.getByRole("textbox", { name: "Step 8" })).toBeVisible();
    await expect(addStep).toBeInViewport();
    await closeSpawnPanel(page, options);
    await expectModalGeometry(page, modal, "Agent prompt");
    await expectFooterInViewport(page, modal, /^spawn$/i);
  });
});
