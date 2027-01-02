import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  test,
  expect,
  type Page,
  makeWorkingSession,
  makeSpawningSession,
  makeStoppedSession,
  makeErroredSession,
  makeRateLimitedSession,
  makeCompletedSession,
  makeNeedsInputSession,
  makeWaitingSession,
  makeSessionWithPR,
  makeSessionWithTracker,
  mockGitHubStatus,
  mockGitLabStatus,
  mockPrState,
  mockPrStatusFor,
  mockPrStatusBatch,
  mockSessions,
  type ProjectInfo,
  type SpurSessionView,
} from "./fixtures.js";
import {
  chooseSpawnAgent,
  chooseSpawnProject,
  closeSpawnPanel,
  openSpawnModelMenu,
  openSpawnOptions,
} from "./fixtures/spawn-controls.js";
import { TELEGRAM_REPLY_SUFFIX } from "../src/lib/session-prompt";
import { MAX_ATTACHMENT_COUNT } from "../src/lib/file-attachments";
import type { LifecycleAction, SessionLifecycleSnapshot } from "../src/lib/types";

const DEFAULT_PROJECTS: ProjectInfo[] = [{ id: "my-project", name: "my-project" }];
const DASHBOARD_POLL_WAIT_MS = 5_200;

function lifecycleReceipt(
  operationId: string,
  targetIds: string[],
  action: LifecycleAction,
  phase: "pending" | "succeeded" | "failed",
  revision = phase === "pending" ? 1 : 2,
): SessionLifecycleSnapshot {
  expect(operationId).toMatch(/^[\da-f-]{36}$/i);
  return {
    instanceId: "test-instance",
    revision,
    operation: {
      operationId,
      targetIds,
      action,
      phase,
      outcomes: phase === "pending" ? [] : targetIds.map((sessionId) => ({ sessionId, phase })),
    },
  };
}

test.describe("Lifecycle reconciliation", () => {
  test("complete stays hidden across three polls and stale settlement data", async ({
    page,
  }, testInfo) => {
    const session = makeSessionWithPR({
      id: "lifecycle-complete",
      prompt: "Lifecycle complete",
      slots: {
        title: "Lifecycle complete",
        links: [{ label: "github-pr", url: "https://github.com/test/repo/pull/42" }],
      },
    });
    let rows = [session];
    let polls = 0;
    await mockSessions(page, () => {
      polls += 1;
      return rows;
    });
    await mockPrState(page, "merged");
    await page.route(`**/api/sessions/${session.id}`, (route) =>
      route.fulfill({
        json: { ...session, status: "completed", state: "stopped", runtimeAlive: false },
      }),
    );
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**/api/sessions/${session.id}/complete`, async (route) => {
      const { operationId } = route.request().postDataJSON() as { operationId: string };
      rows = [
        {
          ...session,
          lifecycle: lifecycleReceipt(operationId, [session.id], "complete", "pending"),
        },
      ];
      await held;
      const lifecycle = lifecycleReceipt(operationId, [session.id], "complete", "succeeded");
      rows = [
        { ...session, status: "completed", state: "stopped", runtimeAlive: false, lifecycle },
      ];
      await route.fulfill({ json: { completedIds: [session.id], lifecycle } });
    });
    await page.clock.install();
    await page.goto("/");
    const done = page.getByRole("button", { name: `Close session ${session.id}` });
    await done.click();
    const before = polls;
    for (let index = 0; index < 3; index += 1) {
      await page.clock.runFor(DASHBOARD_POLL_WAIT_MS);
      await expect(done).toHaveCount(0);
    }
    expect(polls).toBeGreaterThanOrEqual(before + 3);
    await page.reload();
    await expect(done).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("complete-pending.png") });
    release();
    await page.clock.runFor(DASHBOARD_POLL_WAIT_MS);
    await expect(done).toHaveCount(0);
    await page.clock.runFor(DASHBOARD_POLL_WAIT_MS);
    await expect(done).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("complete-success.png") });
  });

  test("restore stays Working through omitted polls then follows returned Waiting and a later stop", async ({
    page,
  }, testInfo) => {
    const stopped = makeStoppedSession({ id: "lifecycle-restore", prompt: "Lifecycle restore" });
    let waiting = makeWaitingSession({
      ...stopped,
      status: "running",
      state: "waiting",
      runtimeAlive: true,
    });
    let rows = [stopped];
    let current = waiting;
    await mockSessions(page, () => rows);
    await page.route(`**/api/sessions/${stopped.id}`, (route) => route.fulfill({ json: current }));
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**/api/sessions/${stopped.id}/restore`, async (route) => {
      const { operationId } = route.request().postDataJSON() as { operationId: string };
      await held;
      waiting = {
        ...waiting,
        lifecycle: lifecycleReceipt(operationId, [stopped.id], "restore", "succeeded"),
      };
      rows = [waiting];
      await route.fulfill({ json: waiting });
    });
    await page.clock.install();
    await page.goto("/");
    const restore = page.getByRole("button", { name: `Restore session ${stopped.id}` });
    await restore.click();
    for (let index = 0; index < 3; index += 1) {
      rows = index === 1 ? [] : [stopped];
      await page.clock.runFor(DASHBOARD_POLL_WAIT_MS);
      await expect(restore).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: `Open web terminal for ${stopped.id}` }),
      ).toBeVisible();
    }
    await page.screenshot({ path: testInfo.outputPath("restore-pending.png") });
    release();
    await expect(page.getByText("Waiting", { exact: true })).toBeVisible();
    rows = [waiting];
    await page.clock.runFor(DASHBOARD_POLL_WAIT_MS);
    await page.screenshot({ path: testInfo.outputPath("restore-waiting.png") });
    rows = [{ ...stopped, lifecycle: waiting.lifecycle }];
    current = stopped;
    await page.clock.runFor(DASHBOARD_POLL_WAIT_MS);
    await expect(restore).toBeVisible();
  });

  test("failure preserves a row added by polling and permits retry", async ({ page }, testInfo) => {
    const stopped = makeStoppedSession({ id: "lifecycle-failure", prompt: "Lifecycle failure" });
    const added = makeWorkingSession({
      id: "lifecycle-added",
      prompt: "Added during restore",
      worktreePath: "/tmp/added",
    });
    let rows = [stopped];
    await mockSessions(page, () => rows);
    await page.route(`**/api/sessions/${stopped.id}`, (route) => route.fulfill({ json: stopped }));
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    await page.route(`**/api/sessions/${stopped.id}/restore`, async (route) => {
      calls += 1;
      const { operationId } = route.request().postDataJSON() as { operationId: string };
      if (calls === 1) await held;
      const lifecycle = lifecycleReceipt(operationId, [stopped.id], "restore", "failed", calls * 2);
      rows = rows.map((row) => (row.id === stopped.id ? { ...stopped, lifecycle } : row));
      await route.fulfill({ status: 500, json: { error: "Restore failed", lifecycle } });
    });
    await page.clock.install();
    await page.goto("/");
    const restore = page.getByRole("button", { name: `Restore session ${stopped.id}` });
    await restore.click();
    rows = [stopped, added];
    await page.clock.runFor(DASHBOARD_POLL_WAIT_MS);
    await expect(page.getByText("Added during restore")).toBeVisible();
    release();
    await expect(restore).toBeVisible();
    await expect(page.getByText("Restore failed", { exact: true })).toBeVisible();
    await expect(page.getByText("Added during restore")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("restore-failure.png") });
    await restore.click();
    await expect.poll(() => calls).toBe(2);
  });

  test("dead-runtime running restore reconciles current Waiting without reverting to Restore", async ({
    page,
  }) => {
    const old = makeWorkingSession({
      id: "lifecycle-dead-runtime",
      prompt: "Dead runtime restore",
      runtimeAlive: false,
    });
    let waiting = makeWaitingSession({ ...old, state: "waiting", runtimeAlive: true });
    let rows = [old];
    await mockSessions(page, () => rows);
    let restoreCalls = 0;
    await page.route(`**/api/sessions/${old.id}/restore`, async (route) => {
      restoreCalls += 1;
      const { operationId } = route.request().postDataJSON() as { operationId: string };
      waiting = {
        ...waiting,
        lifecycle: lifecycleReceipt(operationId, [old.id], "restore", "succeeded"),
      };
      await route.fulfill({ json: waiting });
    });
    await page.clock.install();
    await page.goto("/");
    const restore = page.getByRole("button", { name: `Restore session ${old.id}` });
    await restore.click();
    await expect.poll(() => restoreCalls).toBe(1);
    await expect(page.getByText("Waiting", { exact: true })).toBeVisible();
    await page.clock.runFor(DASHBOARD_POLL_WAIT_MS);
    await expect(restore).toHaveCount(0);
    rows = [waiting];
    await page.clock.runFor(DASHBOARD_POLL_WAIT_MS);
    await expect(restore).toHaveCount(0);
  });

  test("completed overlay follows a real reopen before terminal list confirmation", async ({
    page,
  }) => {
    const old = makeSessionWithPR({
      id: "lifecycle-reopened",
      prompt: "Reopened completion",
      slots: {
        title: "Reopened completion",
        links: [{ label: "github-pr", url: "https://github.com/test/repo/pull/42" }],
      },
    });
    let current = {
      ...old,
      status: "completed" as SpurSessionView["status"],
      state: "stopped" as SpurSessionView["state"],
      runtimeAlive: false,
    };
    let rows = [old];
    let polls = 0;
    await mockSessions(page, () => {
      polls += 1;
      return rows;
    });
    await mockPrState(page, "merged");
    await page.route(`**/api/sessions/${old.id}`, (route) => {
      return route.fulfill({ json: current });
    });
    await page.route(`**/api/sessions/${old.id}/complete`, async (route) => {
      const { operationId } = route.request().postDataJSON() as { operationId: string };
      const lifecycle = lifecycleReceipt(operationId, [old.id], "complete", "succeeded");
      current = { ...current, lifecycle };
      rows = [current];
      await route.fulfill({ json: { completedIds: [old.id], lifecycle } });
    });
    await page.clock.install();
    await page.goto("/");
    const done = page.getByRole("button", { name: `Close session ${old.id}` });
    await done.click();
    await expect.poll(() => polls).toBeGreaterThanOrEqual(2);
    await expect(done).toHaveCount(0);
    await page.clock.runFor(DASHBOARD_POLL_WAIT_MS);
    await expect(done).toHaveCount(0);
    current = {
      ...old,
      status: "running",
      state: "waiting",
      runtimeAlive: true,
      lifecycle: current.lifecycle,
    };
    rows = [current];
    await page.clock.runFor(DASHBOARD_POLL_WAIT_MS);
    await expect(done).toBeVisible();
    await expect(page.getByText("Waiting", { exact: true })).toBeVisible();
  });
});

test("token counts preserve exhaustion, rounding, and meaningful keyboard stops", async ({
  page,
}, testInfo) => {
  const measured = makeWorkingSession({
    id: "token-boundary",
    tokenUsageView: {
      status: "available",
      provider: "codex",
      inputTokens: 999500,
      outputTokens: 0,
      totalTokens: 999500,
      exhausted: false,
    },
    tokenBudgetView: {
      budget: 999500,
      knownTotalTokens: 999500,
      exhausted: true,
      enforced: true,
      warnOnly: true,
    },
  });
  await mockSessions(page, [
    measured,
    makeWorkingSession({ id: "token-empty" }),
    makeWorkingSession({
      id: "token-unknown",
      preflightTokenUsageView: {
        status: "unknown",
        attemptCount: 1,
        unknownAttemptCount: 1,
        providerIterationCount: 0,
      },
    }),
  ]);
  await page.goto("/");
  const count = page.getByLabel("Tokens: 999,500", { exact: true });
  await expect(count).toHaveText("1M");
  await expect(count).toHaveAttribute("style", "color: var(--color-status-error);");
  await count.focus();
  await expect(page.getByRole("tooltip")).toContainText("Token budget reached");
  await expect(page.getByRole("tooltip")).not.toContainText("Stopped by token budget");
  await page.screenshot({ path: testInfo.outputPath("conflicting-exhaustion.png") });
  await expect(page.getByLabel("Tokens: unavailable", { exact: true })).toHaveCount(0);
  for (const status of ["stopped", "budget_limited"] as const) {
    await mockSessions(page, [
      {
        ...measured,
        status,
        state: status,
        tokenBudgetView: {
          ...measured.tokenBudgetView,
          warnOnly: false,
        },
      },
    ]);
    await page.reload();
    await count.focus();
    await expect(page.getByRole("tooltip")).toContainText(
      status === "budget_limited" ? "Stopped by token budget" : "Token budget reached",
    );
  }
  await mockSessions(page, [
    {
      ...measured,
      tokenBudgetView: {
        budget: 999500,
        knownTotalTokens: 999500,
        exhausted: false,
        overridden: true,
        enforced: false,
        warnOnly: false,
      },
    },
  ]);
  await page.reload();
  await expect(count).toHaveAttribute("style", "color: var(--color-status-attention);");
  await count.focus();
  await expect(page.getByRole("tooltip")).toContainText("limit ignored");
  await page.screenshot({ path: testInfo.outputPath("override.png") });
});

test("token count shows budget tone and isolated hover card, hides on mobile", async ({ page }) => {
  await mockSessions(page, [
    makeWorkingSession({
      id: "token-count-dashboard",
      tokenUsageView: {
        status: "available",
        provider: "codex",
        inputTokens: 600,
        outputTokens: 100,
        totalTokens: 700,
        exhausted: false,
      },
      preflightTokenUsageView: {
        status: "measured",
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        attemptCount: 1,
        unknownAttemptCount: 0,
        providerIterationCount: 1,
        byProvider: {},
      },
      tokenBudgetView: { budget: 1000, knownTotalTokens: 800, exhausted: false, enforced: true },
    }),
  ]);
  await page.goto("/");
  const count = page.getByLabel("Tokens: 800", { exact: true });
  await expect(count).toHaveText("800");
  await expect(count).toHaveAttribute("style", "color: var(--color-status-attention);");
  await count.hover();
  await expect(page.getByRole("tooltip").getByRole("row", { name: "Total 100 700" })).toBeVisible();
  await expect(page.locator(".data-row").first().getByRole("tooltip")).toHaveCount(1);
  await page.mouse.move(0, 0);
  await page
    .locator(".data-row")
    .first()
    .hover({ position: { x: 5, y: 5 } });
  await expect(page.getByRole("tooltip")).toBeHidden();
  for (const width of [640, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await count.hover();
    await expect
      .poll(async () => {
        const bounds = await page.getByRole("tooltip").boundingBox();
        const viewportWidth = page.viewportSize()?.width ?? 0;
        return bounds ? bounds.x >= 0 && bounds.x + bounds.width <= viewportWidth : false;
      })
      .toBe(true);
  }
  const artifacts = process.env.SPUR_SESSION_ARTIFACTS_DIR;
  if (artifacts) {
    mkdirSync(join(artifacts, "token-count"), { recursive: true });
    await page.screenshot({ path: join(artifacts, "token-count", "dashboard-hover.png") });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(count).toBeHidden();
});

test("budget-limited dashboard row links to approval", async ({ page }) => {
  await mockSessions(page, [
    makeStoppedSession({
      id: "budget-dashboard",
      status: "budget_limited",
      state: "budget_limited",
    }),
  ]);
  await page.goto("/");
  await expect(page.getByRole("link", { name: "Budget limited" })).toHaveAttribute(
    "href",
    /sessions\/budget-dashboard/,
  );
  const artifacts = process.env.SPUR_SESSION_ARTIFACTS_DIR;
  if (artifacts) {
    mkdirSync(join(artifacts, "budget-approval-ui"), { recursive: true });
    await page.screenshot({
      path: join(artifacts, "budget-approval-ui", "dashboard.png"),
      fullPage: true,
    });
  }
});

test("loads local JetBrains Mono faces in both dashboard themes", async ({ page }, testInfo) => {
  const fontResponses: Array<{ url: string; status: number }> = [];
  const failedFonts: string[] = [];
  const googleRequests: string[] = [];
  page.on("request", (request) => {
    if (/^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(request.url()))
      googleRequests.push(request.url());
  });
  page.on("response", (response) => {
    if (response.request().resourceType() === "font")
      fontResponses.push({ url: response.url(), status: response.status() });
  });
  page.on("requestfailed", (request) => {
    if (request.resourceType() === "font") failedFonts.push(request.url());
  });
  await mockSessions(page, []);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  for (const theme of ["dark", "light"] as const) {
    if (theme === "light") {
      await page.getByRole("button", { name: /^More/ }).click();
      await page.getByRole("radio", { name: "Light" }).click();
    }
    const typography = await page.evaluate(async () => {
      const variable = getComputedStyle(document.documentElement)
        .getPropertyValue("--font-jetbrains-mono")
        .trim();
      const family = variable
        .split(",")[0]
        .trim()
        .replace(/^['"]|['"]$/g, "");
      await Promise.all(
        ["300", "400", "500", "700"].map((weight) =>
          document.fonts.load(`${weight} 12px "${family}"`),
        ),
      );
      await document.fonts.ready;
      return {
        family,
        bodyFamily: getComputedStyle(document.body).fontFamily,
        faces: Array.from(document.fonts)
          .filter((face) => face.family.replace(/^['"]|['"]$/g, "") === family)
          .map((face) => ({ weight: face.weight, style: face.style, status: face.status })),
      };
    });
    expect(typography.family).not.toBe("");
    expect(typography.bodyFamily).toContain(typography.family);
    expect(typography.faces.sort((a, b) => Number(a.weight) - Number(b.weight))).toEqual(
      ["300", "400", "500", "700"].map((weight) => ({ weight, style: "normal", status: "loaded" })),
    );
    await page.screenshot({
      path: process.env.SPUR_SESSION_ARTIFACTS_DIR
        ? join(process.env.SPUR_SESSION_ARTIFACTS_DIR, `jetbrains-mono-${theme}.png`)
        : testInfo.outputPath(`jetbrains-mono-${theme}.png`),
    });
  }
  const emittedFonts = fontResponses.filter((response) =>
    new URL(response.url).pathname.startsWith("/_next/static/media/"),
  );
  expect(emittedFonts).toHaveLength(4);
  for (const response of fontResponses) {
    expect(response.status).toBe(200);
    expect(new URL(response.url).origin).toBe(new URL(page.url()).origin);
  }
  for (const response of emittedFonts) expect(new URL(response.url).pathname).toMatch(/\.woff2$/);
  expect(failedFonts).toEqual([]);
  expect(googleRequests).toEqual([]);
});

test("failed update diagnosis reports Shepherd reuse and links the session", async ({ page }) => {
  await page.clock.install();
  await mockSessions(page, []);
  await page.route("**/api/runtime/info", (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ version: "1.4.0" }),
    });
  });
  await page.route("**/api/diagnose-update", (route) => {
    void route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        disposition: "reused",
        session: { id: "shp-e707", project: "spur-shepherd" },
      }),
    });
  });
  await page.addInitScript(() => {
    window.sessionStorage.setItem("spur.version-switch.target", "1.5.0");
  });

  await page.goto("/");
  await expect(page.getByText("Switching to 1.5.0.", { exact: false })).toBeVisible();
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await page.clock.fastForward(3_000);
  }
  await expect(page.getByText("Updating Spur failed")).toBeVisible();
  await page.getByRole("button", { name: "Diagnose update" }).click();

  await expect(page.getByText("Sent to")).toBeVisible();
  await expect(page.getByRole("link", { name: "shp-e707" })).toHaveAttribute(
    "href",
    "/sessions/shp-e707?project=spur-shepherd",
  );
});

test("version switch reports the active target from an overlapping request", async ({ page }) => {
  await mockSessions(page, []);
  await page.route("**/api/runtime/info", (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ version: "1.4.0" }),
    });
  });
  await page.route("**/api/runtime/versions", (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        current: "1.4.0",
        available: [{ tag: "1.5.0", publishedAt: "2026-08-11T00:00:00.000Z" }],
      }),
    });
  });
  await page.route("**/api/runtime/versions/switch", (route) => {
    void route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: "deploy switch already in progress for 1.4.9",
        inProgress: true,
        version: "1.4.9",
      }),
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: /Show Spur version information/ }).click();
  await page.getByRole("button", { name: "Switch Spur to 1.5.0" }).click();
  const dialog = page.getByRole("dialog", { name: "Switch Spur version" });
  await dialog.getByRole("button", { name: "Switch", exact: true }).click();

  await expect(dialog.getByTestId("switch-version-error")).toHaveText(
    "Update to 1.4.9 is already in progress.",
  );
});

// The Status lane cluster moved out of the header and into the Filters
// modal — these helpers open it, act on a lane chip (which renders as
// "{label}:{count}"), and close it again so the underlying list re-renders
// unobstructed by the modal overlay.
async function openFilters(page: Page) {
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Filters" })).toBeVisible();
}

async function closeFilters(page: Page) {
  await page.getByRole("button", { name: "done", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Filters" })).toHaveCount(0);
}

function statusChip(page: Page, label: string) {
  return page.getByRole("button", { name: new RegExp(`^${label}(?::|$)`) });
}

async function selectStatus(page: Page, label: string) {
  await openFilters(page);
  await statusChip(page, label).click();
  await closeFilters(page);
}

async function expectStatusCount(page: Page, label: string, count: number | string) {
  await openFilters(page);
  await expect(statusChip(page, label)).toContainText(String(count));
  await closeFilters(page);
}

async function openSpawnModal(
  page: Page,
  sessions: SpurSessionView[] | (() => SpurSessionView[]) = [],
  projects: ProjectInfo[] | (() => ProjectInfo[]) = DEFAULT_PROJECTS,
) {
  await mockSessions(page, sessions, projects);
  await page.goto("/");
  await page.getByRole("button", { name: /spawn session/i }).click();
  await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();
}

async function fillSpawnForm(
  page: Page,
  {
    project = "my-project",
    prompt,
    branch,
    workspaceMode,
    baseBranch,
    planMode,
    selfDestruct,
    selfDestructConditions,
    steps,
  }: {
    project?: string;
    prompt?: string;
    branch?: string;
    workspaceMode?: "worktree" | "shared";
    baseBranch?: string;
    planMode?: boolean;
    selfDestruct?: boolean;
    selfDestructConditions?: string;
    steps?: string[];
  },
) {
  await chooseSpawnProject(page, project);

  if (
    workspaceMode ||
    baseBranch !== undefined ||
    planMode !== undefined ||
    selfDestruct !== undefined ||
    selfDestructConditions !== undefined ||
    branch !== undefined
  ) {
    const options = await openSpawnOptions(page);
    if (workspaceMode) {
      await options
        .getByText(workspaceMode === "worktree" ? "Worktree" : "Shared", { exact: true })
        .click();
    }
    if (baseBranch !== undefined) {
      await options.getByLabel("Base branch").fill(baseBranch);
    }
    if (planMode !== undefined) {
      await options.getByRole("checkbox", { name: "Plan" }).setChecked(planMode);
    }
    if (selfDestruct !== undefined) {
      await options.getByRole("checkbox", { name: "Auto-close session" }).setChecked(selfDestruct);
    }
    if (selfDestructConditions !== undefined) {
      await options.getByLabel("Auto-close conditions").fill(selfDestructConditions);
    }
    if (branch !== undefined) {
      await options.getByLabel("branch name").fill(branch);
    }
    await closeSpawnPanel(page, options);
  }

  if (prompt !== undefined) {
    await spawnPrompt(page).fill(prompt);
  }
  if (steps) {
    const options = await openSpawnOptions(page);
    for (let index = 0; index < steps.length; index += 1) {
      await options.getByRole("button", { name: "Add follow-up", exact: true }).click();
      await options.getByLabel(`Step ${index + 1}`, { exact: true }).fill(steps[index] ?? "");
    }
    await closeSpawnPanel(page, options);
  }
}

function spawnPrompt(page: Page) {
  return page
    .getByRole("dialog", { name: "Spawn Session", exact: true })
    .getByRole("textbox", { name: "Prompt...", exact: true });
}

function attentionZone(page: Page, label: string) {
  return page.locator("main > section > section").filter({
    has: page.getByText(label, { exact: true }),
  });
}

// D1: Header renders correctly
test.describe("D1: Header renders correctly", () => {
  test("brand glyph visible", async ({ page }) => {
    await mockSessions(page, [makeWorkingSession({ id: "d1-icon" })]);
    await page.goto("/");
    await expect(page.getByRole("img", { name: "Spur" })).toBeVisible();
  });

  test("project title menu visible with chevron indicator", async ({ page }) => {
    await mockSessions(page, []);
    await page.goto("/");
    const projectFilter = page.getByRole("button", { name: "Project filter: All Projects" });
    await expect(projectFilter).toBeVisible();
    await expect(projectFilter).toContainText("All Projects");
    await expect(page.getByTestId("project-filter-chevron")).toBeVisible();
  });

  test("split spawn control visible", async ({ page }) => {
    await mockSessions(page, []);
    await page.goto("/");
    await expect(page.getByRole("button", { name: "Spawn Shepherd" })).toBeVisible();
    await expect(page.getByRole("button", { name: /spawn session/i })).toBeVisible();
  });

  test("Shepherd side opens spawn modal with the built-in project selected", async ({ page }) => {
    await mockSessions(
      page,
      [],
      [
        {
          id: "spur-shepherd",
          name: "Shepherd",
          kind: "shepherd",
          prefix: "shp",
          path: "/tmp/spur-data/shepherd",
        },
      ],
    );

    await page.goto("/");
    await page.getByRole("button", { name: "Spawn Shepherd" }).click();

    await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();
    await expect(page.getByRole("button", { name: "Spawn project" })).toHaveAttribute(
      "title",
      "Shepherd (Built In)",
    );
    const panel = await openSpawnModelMenu(page);
    await panel.getByRole("button", { name: "Agent and account", exact: true }).click();
    await expect(
      panel.getByRole("group", { name: "Claude", exact: true }).getByRole("menuitemradio", {
        name: "Claude Auto",
      }),
    ).toHaveAttribute("aria-checked", "true");
  });

  test("tab title is Spur", async ({ page }) => {
    await mockSessions(page, []);
    await page.goto("/");
    await expect(page).toHaveTitle("Spur");
  });

  test("browser find shortcut focuses and selects dashboard search", async ({ page }) => {
    await mockSessions(page, [
      makeWorkingSession({ id: "d1-search-shortcut", prompt: "Fix auth" }),
    ]);
    await page.goto("/");

    const searchInput = page.getByLabel("Filter sessions");
    await searchInput.fill("auth");
    await page.keyboard.press("Control+F");

    await expect(searchInput).toBeFocused();
    await expect
      .poll(async () =>
        searchInput.evaluate((element) => {
          if (!(element instanceof HTMLInputElement)) {
            throw new Error("Expected dashboard search input");
          }
          return [element.selectionStart, element.selectionEnd];
        }),
      )
      .toEqual([0, "auth".length]);

    await page.getByRole("button", { name: "Spawn Session" }).click();
    await expect(page.getByRole("heading", { name: "Spawn Session" })).toBeVisible();
    await page.keyboard.press("Control+F");
    await expect(searchInput).not.toBeFocused();
  });

  test("project title menu has All Projects option", async ({ page }) => {
    await mockSessions(page, []);
    await page.goto("/");
    await page.getByRole("button", { name: "Project filter: All Projects" }).click();
    await expect(page.getByRole("menuitemradio", { name: "All Projects" })).toBeVisible();
  });

  test("project title menu aligns selected rows and includes Shepherd badge in the option", async ({
    page,
  }) => {
    await mockSessions(
      page,
      [],
      [
        {
          id: "spur-shepherd",
          name: "Shepherd",
          kind: "shepherd",
          prefix: "shp",
          path: "/tmp/spur-data/shepherd",
        },
        {
          id: "api",
          name: "API",
          prefix: "api",
          path: "/repo/api",
        },
      ],
    );
    await page.goto("/");
    await page.getByRole("button", { name: "Project filter: All Projects" }).click();

    const allProjectsOption = page.getByRole("menuitemradio", { name: "All Projects" });
    const shepherdOption = page.getByRole("menuitemradio", { name: /Shepherd\s+built-in/i });
    await expect(shepherdOption).toBeVisible();

    const allProjectsBox = await allProjectsOption.boundingBox();
    const shepherdBox = await shepherdOption.boundingBox();
    expect(allProjectsBox).not.toBeNull();
    expect(shepherdBox).not.toBeNull();
    if (allProjectsBox === null || shepherdBox === null) {
      throw new Error("Project menu option bounds missing");
    }
    expect(Math.abs(allProjectsBox.x - shepherdBox.x)).toBeLessThanOrEqual(1);

    await shepherdOption.getByText("built-in").click();
    await expect(page.getByRole("button", { name: "Project filter: Shepherd" })).toBeVisible();
  });

  test("project menu row hover applies only overlay fill without stacked backgrounds", async ({
    page,
  }) => {
    const projects: ProjectInfo[] = [
      { id: "hov-a", name: "Alpha", prefix: "alp", path: "/repo/alpha" },
      { id: "hov-b", name: "Beta", configured: false, prefix: "bet", path: "/repo/beta" },
    ];

    await mockSessions(page, [], projects);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/");

    for (const theme of ["dark", "light"] as const) {
      if (theme === "light") {
        await page.getByRole("button", { name: /^More/ }).click();
        await page.getByRole("radio", { name: "Light" }).click();
        await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      }

      const overlayColor = await page.evaluate(() => {
        const element = document.createElement("div");
        element.style.backgroundColor = "var(--color-hover-overlay)";
        document.body.append(element);
        const color = getComputedStyle(element).backgroundColor;
        element.remove();
        return color;
      });
      const accentBorderColor = await page.evaluate(() => {
        const element = document.createElement("div");
        element.style.borderColor = "var(--color-accent)";
        document.body.append(element);
        const color = getComputedStyle(element).borderColor;
        element.remove();
        return color;
      });
      const transparent = "rgba(0, 0, 0, 0)";
      const getBg = (loc: ReturnType<typeof page.locator>) =>
        loc.evaluate((el: Element) => getComputedStyle(el).backgroundColor);

      await page.getByRole("button", { name: "Project filter: All Projects" }).click();

      const allProjectsBtn = page.getByRole("menuitemradio", { name: "All Projects" });
      const allProjectsRow = allProjectsBtn.locator("xpath=..");
      const selectedAllBg = await getBg(allProjectsBtn);
      await allProjectsRow.hover();
      await expect(allProjectsRow).toHaveCSS("background-color", overlayColor);
      expect(await getBg(allProjectsBtn)).toBe(selectedAllBg);

      const configuredLi = page.locator("xpath=//li[.//button[@aria-label='Edit Alpha']]");
      await configuredLi.hover();
      await expect(configuredLi).toHaveCSS("background-color", overlayColor);
      const alphaOption = page.getByRole("menuitemradio", { name: "Alpha" });
      await alphaOption.hover();
      await expect(alphaOption).toHaveCSS("border-color", accentBorderColor);
      expect(await getBg(alphaOption)).toBe(transparent);
      const editAlpha = page.getByRole("menuitem", { name: "Edit Alpha" });
      expect(await getBg(editAlpha)).toBe(transparent);

      await editAlpha.hover();
      expect(await getBg(editAlpha)).toBe(transparent);

      const unconfiguredLi = page.locator("xpath=//li[.//button[@aria-label='Edit Beta']]");
      await unconfiguredLi.hover();
      await expect(unconfiguredLi).toHaveCSS("background-color", overlayColor);

      await page.getByRole("menuitemradio", { name: "Alpha" }).click();
      await page.getByRole("button", { name: "Project filter: Alpha" }).click();

      await allProjectsRow.hover();
      await expect(allProjectsRow).toHaveCSS("background-color", overlayColor);
      expect(await getBg(allProjectsBtn)).toBe(transparent);

      const selectedBtn = page.getByRole("menuitemradio", { name: "Alpha", checked: true });
      const selectedBg = await getBg(selectedBtn);
      const selectedLi = page.locator("xpath=//li[.//button[@aria-checked='true']]");
      await selectedLi.hover();
      await expect(selectedLi).toHaveCSS("background-color", overlayColor);
      expect(await getBg(selectedBtn)).toBe(selectedBg);
      await page.getByRole("menuitemradio", { name: "All Projects" }).click();
    }
  });

  test("project edit modal uses in-app delete confirmation", async ({ page }) => {
    let deleted = false;
    let nativeDialogOpened = false;
    await mockSessions(page, [], () =>
      deleted
        ? []
        : [
            {
              id: "stub",
              name: "Stub",
              configured: false,
              prefix: "stub",
              path: "/tmp/stub",
            },
          ],
    );
    page.on("dialog", async (dialog) => {
      nativeDialogOpened = true;
      await dialog.dismiss();
    });
    await page.route("**/api/projects/stub", async (route) => {
      deleted = true;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ removedKind: "unconfigured", projects: [] }),
      });
    });

    await page.goto("/");
    await page.getByRole("button", { name: "Project filter: All Projects" }).click();
    await page.getByRole("menuitem", { name: "Edit Stub" }).click();

    await expect(page.getByRole("dialog", { name: "Project settings" })).toBeVisible();
    await page.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("Delete Stub?")).toBeVisible();
    expect(nativeDialogOpened).toBe(false);

    await page.getByRole("button", { name: "Cancel Delete" }).click();
    await expect(page.getByText("Delete Stub?")).toHaveCount(0);
    await page.getByRole("button", { name: "Delete" }).click();
    await page.getByRole("button", { name: "Confirm Delete" }).click();

    await expect(page.getByRole("dialog", { name: "Project settings" })).toHaveCount(0);
    expect(nativeDialogOpened).toBe(false);
  });

  test("dashboard search clear button resets and refocuses search", async ({ page }) => {
    await mockSessions(page, [makeWorkingSession({ id: "search-clear-1" })]);
    await page.route("**/api/runtime/voice", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ available: false, language: "" }),
      });
    });

    await page.goto("/");

    const searchInput = page.getByRole("textbox", { name: "Filter sessions" });
    await expect(page.getByRole("button", { name: "Clear dashboard search" })).toBeHidden();

    await searchInput.fill("feature");
    await expect(page.getByRole("button", { name: "Clear dashboard search" })).toBeVisible();

    await page.getByRole("button", { name: "Clear dashboard search" }).click();

    await expect(searchInput).toHaveValue("");
    await expect(searchInput).toBeFocused();
    await expect(page.getByRole("button", { name: "Clear dashboard search" })).toBeHidden();
  });

  test("dashboard search matches canonical tasks and work items while preserving desks", async ({
    page,
  }) => {
    const root = makeWorkingSession({
      id: "search-desk-root",
      prompt: `Repair settlement export${TELEGRAM_REPLY_SUFFIX}`,
      originalTaskPrompt: `Repair settlement export${TELEGRAM_REPLY_SUFFIX}`,
      slots: {
        title: "Settlement repair",
        links: [{ label: "github-pr", url: "https://github.com/acme/payments/pull/742" }],
      },
    });
    const child = makeWorkingSession({
      id: "search-desk-child",
      deskId: root.id,
      prompt: "Validate downstream ledger",
      slots: { title: "Ledger validation", links: [] },
    });
    const unrelated = makeWorkingSession({
      id: "search-unrelated",
      prompt: "Update dependency pins",
    });
    await mockSessions(page, [root, child, unrelated]);
    await page.goto("/");

    const searchInput = page.getByRole("textbox", { name: "Filter sessions" });
    await searchInput.fill("settlement export");

    await expect(page.getByRole("link", { name: "Ledger validation" })).toBeVisible();
    await expect(page.locator('[title="2 agents on this checkout"]')).toBeVisible();
    await expect(page.getByText(unrelated.id, { exact: true })).toHaveCount(0);

    await searchInput.fill("#742");

    await expect(page.getByRole("link", { name: "Ledger validation" })).toBeVisible();
    await expect(page.locator('[title="2 agents on this checkout"]')).toBeVisible();
    await expect(page.getByText(unrelated.id, { exact: true })).toHaveCount(0);

    await searchInput.fill("terminal output");
    await expect(page.getByRole("link", { name: "Ledger validation" })).toHaveCount(0);
    await expect(page.getByText("No sessions match this filter")).toBeVisible();
  });

  test("dashboard search shows voice controls when voice is available", async ({ page }) => {
    await mockSessions(page, [makeWorkingSession({ id: "search-voice-1" })]);
    await page.route("**/api/runtime/voice", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ available: true, modelPath: "/models/ggml-base.en.bin" }),
      });
    });

    await page.goto("/");

    await expect(page.getByPlaceholder("Filter... Voice ⌘ + .")).toBeVisible();
    await expect(page.getByRole("button", { name: "Start voice recording" })).toBeVisible();
  });

  test("dashboard search shows voice recording errors inline", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, "isSecureContext", {
        configurable: true,
        value: true,
      });
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          getUserMedia: () =>
            Promise.reject(
              Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }),
            ),
        },
      });
    });
    await mockSessions(page, [makeWorkingSession({ id: "search-voice-error-1" })]);
    await page.route("**/api/runtime/voice", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ available: true, modelPath: "/models/ggml-base.en.bin" }),
      });
    });

    await page.goto("/");
    await page.getByRole("button", { name: "Start voice recording" }).click();

    await expect(
      page.getByText(
        "Microphone access is blocked. Allow microphone permission in your browser and try again.",
      ),
    ).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Filter sessions" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Spawn Session" })).toBeVisible();
  });
});

// D2: Filters modal status counts are correct
test.describe("D2: Filters modal status counts are correct", () => {
  test("Filters trigger visible", async ({ page }) => {
    await mockSessions(page, []);
    await page.goto("/");
    await expect(page.getByRole("button", { name: "Filters" })).toBeVisible();
  });

  test("Needs Input shows 1 with one needs_input session", async ({ page }) => {
    const session = makeNeedsInputSession();
    await mockSessions(page, [session]);
    await page.goto("/");
    await expectStatusCount(page, "Needs Input", 1);
  });

  test("Errors stat appears only for error sessions and Needs Input excludes them", async ({
    page,
  }) => {
    const errored = makeErroredSession({
      id: "err-stat-1",
      prompt: "Errored runtime session",
    });
    const needsInput = makeNeedsInputSession({
      id: "ni-stat-1",
      prompt: "Needs response session",
    });
    await mockSessions(page, [errored, needsInput]);
    await page.goto("/");

    await expectStatusCount(page, "Errors", 1);
    await expectStatusCount(page, "Needs Input", 1);

    await selectStatus(page, "Errors");
    await expect(page.getByText("Errored runtime session")).toBeVisible();
    await expect(page.getByText("Needs response session")).not.toBeVisible();

    await selectStatus(page, "Errors");
    await selectStatus(page, "Needs Input");
    await expect(page.getByText("Needs response session")).toBeVisible();
    await expect(page.getByText("Errored runtime session")).not.toBeVisible();
  });

  test("Errors stat shows 0, dimmed but still selectable, when there are no error sessions", async ({
    page,
  }) => {
    const session = makeNeedsInputSession();
    await mockSessions(page, [session]);
    await page.goto("/");

    await openFilters(page);
    await expect(statusChip(page, "Errors")).toContainText("0");
    await expect(statusChip(page, "Needs Input")).toContainText("1");
    await closeFilters(page);
  });

  test("Working shows 1 with one working session", async ({ page }) => {
    const session = makeWorkingSession();
    await mockSessions(page, [session]);
    await page.goto("/");
    await expectStatusCount(page, "Working", 1);
  });

  test("spawning session stays in Working instead of Needs Input", async ({ page }) => {
    const session = makeSpawningSession({
      id: "spawning-working-1",
      prompt: "Spawning startup session",
    });
    await mockSessions(page, [session]);
    await page.goto("/");

    await expectStatusCount(page, "Needs Input", 0);
    await expectStatusCount(page, "Working", 1);

    await selectStatus(page, "Needs Input");
    await expect(page.getByText("Spawning startup session")).not.toBeVisible();

    await selectStatus(page, "Working");
    await expect(page.getByText("Spawning startup session")).toBeVisible();
  });

  test("Waiting shows 1 with one waiting session", async ({ page }) => {
    const session = makeWaitingSession();
    await mockSessions(page, [session]);
    await page.goto("/");
    await expectStatusCount(page, "Waiting", 1);
  });

  test("Stopped shows 1 with one stopped session", async ({ page }) => {
    const session = makeStoppedSession({ prompt: "Stopped session" });
    await mockSessions(page, [session]);
    await page.goto("/");
    await expectStatusCount(page, "Stopped", 1);
  });

  test("Closed shows a count after history loads", async ({ page }) => {
    const session = makeCompletedSession({ prompt: "Completed session" });
    await mockSessions(page, [session]);
    await page.goto("/");
    await openFilters(page);
    await expect(statusChip(page, "Closed")).toHaveAccessibleName("Closed");
    await closeFilters(page);
    await selectStatus(page, "Closed");
    await expectStatusCount(page, "Closed", 1);
  });

  test("Closed refreshes when an active poll reports a new history revision", async ({ page }) => {
    const working = makeWorkingSession({
      id: "history-active",
      prompt: "Remains active",
    });
    const closed = makeCompletedSession({
      id: "history-closed",
      prompt: "Newly closed session",
    });
    let completionRecorded = false;
    let historyReads = 0;
    await mockSessions(page, [working]);
    await page.route(
      (url) => url.pathname === "/api/sessions",
      (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        const { searchParams } = new URL(route.request().url());
        const all = searchParams.get("scope") === "all";
        if (all) historyReads += 1;
        return route.fulfill({
          json: {
            lifecycleInstanceId: "test-instance",
            sessions: all && completionRecorded ? [working, closed] : [working],
            nextCursor: null,
            ...(searchParams.get("checkHistory") === "1"
              ? { historyRevision: completionRecorded ? "after" : "before" }
              : {}),
          },
        });
      },
    );
    await page.goto("/");

    await expect(page.getByRole("link", { name: working.prompt })).toBeVisible();
    await selectStatus(page, "Closed");
    await expectStatusCount(page, "Closed", 0);
    expect(historyReads).toBe(1);

    completionRecorded = true;

    await expect.poll(() => historyReads, { timeout: 10_000 }).toBe(2);
    await expect(page.getByRole("link", { name: closed.prompt })).toBeVisible();
    await expectStatusCount(page, "Closed", 1);
  });

  test("clicking Needs Input stat filters to only that session", async ({ page }) => {
    const needsInput = makeNeedsInputSession({ id: "ni-1", prompt: "Needs input session" });
    const working = makeWorkingSession({ id: "wk-1", prompt: "Working session" });
    await mockSessions(page, [needsInput, working]);
    await page.goto("/");

    // Wait for sessions to load
    await expect(page.getByText("Working session")).toBeVisible();

    await selectStatus(page, "Needs Input");

    // After filtering, working session should be hidden
    await expect(page.getByText("Working section")).not.toBeVisible();
    // Needs input session still visible in RESPOND zone (labeled "Needs Input")
    await expect(page.getByText("Needs input session")).toBeVisible();
  });

  test("clicking Needs Input stat again unfilters", async ({ page }) => {
    const needsInput = makeNeedsInputSession({ id: "ni-2", prompt: "Needs input session two" });
    const working = makeWorkingSession({ id: "wk-2", prompt: "Working session two" });
    await mockSessions(page, [needsInput, working]);
    await page.goto("/");

    await expect(page.getByText("Working session two")).toBeVisible();

    await selectStatus(page, "Needs Input");
    // Now filtered - working hidden
    await expect(page.getByText("Working session two")).not.toBeVisible();

    // Select again to unfilter
    await selectStatus(page, "Needs Input");
    await expect(page.getByText("Working session two")).toBeVisible();
  });

  test("clicking Closed filters to only closed sessions", async ({ page }) => {
    const working = makeWorkingSession({ id: "wk-done-1", prompt: "Working still active" });
    const completed = makeCompletedSession({
      id: "done-only-1",
      prompt: "Completed and archived",
    });
    await mockSessions(page, [working, completed]);
    await page.goto("/");

    await expect(page.getByText("Working still active")).toBeVisible();
    await expect(page.getByText("Completed and archived")).not.toBeVisible();

    await selectStatus(page, "Closed");

    await expect(page.getByText("Completed and archived")).toBeVisible();
    await expect(page.getByText("Working still active")).not.toBeVisible();
    await expect(page.locator("section").getByText("Closed").first()).toBeVisible();
  });

  test("clicking Closed again returns to current sessions", async ({ page }) => {
    const working = makeWorkingSession({ id: "wk-done-2", prompt: "Working returns" });
    const completed = makeCompletedSession({
      id: "done-only-2",
      prompt: "Completed hides again",
    });
    await mockSessions(page, [working, completed]);
    await page.goto("/");

    await selectStatus(page, "Closed");
    await expect(page.getByText("Completed hides again")).toBeVisible();

    await selectStatus(page, "Closed");

    await expect(page.getByText("Working returns")).toBeVisible();
    await expect(page.getByText("Completed hides again")).not.toBeVisible();
  });

  test("shows placeholder with reset filters when a stat filter hides all sessions", async ({
    page,
  }) => {
    const working = makeWorkingSession({ id: "wk-empty-1", prompt: "Only working session" });
    await mockSessions(page, [working]);
    await page.goto("/");

    await expect(page.getByText("Only working session")).toBeVisible();

    await selectStatus(page, "Needs Input");

    await expect(
      page.getByText("No sessions match this filter. Reset the filters, or spawn a new session."),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Reset Filters" })).toBeVisible();

    await page.getByRole("button", { name: "Reset Filters" }).click();

    await expect(page.getByText("Only working session")).toBeVisible();
  });
});

test.describe("D2b: PR-ready filter", () => {
  function prSession(prompt: string, id: string, prNumber: number): SpurSessionView {
    return makeSessionWithPR({
      id,
      slots: {
        title: prompt,
        links: [{ label: "github-pr", url: `https://github.com/test/repo/pull/${prNumber}` }],
      },
    });
  }

  test("narrows to the ready session, restores on off, and Reset clears it", async ({ page }) => {
    const ready = prSession("Ready session", "pr-ready-1", 501);
    const changesRequested = prSession("Changes requested session", "pr-ready-2", 502);
    const unresolvedThreads = prSession("Unresolved threads session", "pr-ready-3", 503);

    await mockSessions(page, [ready, changesRequested, unresolvedThreads]);
    await mockPrStatusBatch(page, {
      "https://github.com/test/repo/pull/501": {
        state: "open",
        reviewDecision: null,
        ciStatus: null,
        canMerge: true,
        mergeConflict: false,
        totalThreads: 0,
        unresolvedThreads: 0,
      },
      "https://github.com/test/repo/pull/502": {
        state: "open",
        reviewDecision: "changes_requested",
        ciStatus: null,
        canMerge: true,
        mergeConflict: false,
        totalThreads: 1,
        unresolvedThreads: 0,
      },
      "https://github.com/test/repo/pull/503": {
        state: "open",
        reviewDecision: null,
        ciStatus: null,
        canMerge: true,
        mergeConflict: false,
        totalThreads: 2,
        unresolvedThreads: 2,
      },
    });

    await page.goto("/");
    await expect(page.getByText("Ready session")).toBeVisible();
    await expect(page.getByText("Changes requested session")).toBeVisible();
    await expect(page.getByText("Unresolved threads session")).toBeVisible();

    await openFilters(page);
    await statusChip(page, "Ready to merge").click();
    await closeFilters(page);

    await expect(page.getByText("Ready session")).toBeVisible();
    await expect(page.getByText("Changes requested session")).not.toBeVisible();
    await expect(page.getByText("Unresolved threads session")).not.toBeVisible();

    await openFilters(page);
    await statusChip(page, "Ready to merge").click();
    await closeFilters(page);

    await expect(page.getByText("Ready session")).toBeVisible();
    await expect(page.getByText("Changes requested session")).toBeVisible();
    await expect(page.getByText("Unresolved threads session")).toBeVisible();

    await openFilters(page);
    await statusChip(page, "Ready to merge").click();
    await closeFilters(page);
    await expect(page.getByText("Changes requested session")).not.toBeVisible();

    await page.getByRole("button", { name: "Reset all filters" }).click();

    await expect(page.getByText("Ready session")).toBeVisible();
    await expect(page.getByText("Changes requested session")).toBeVisible();
    await expect(page.getByText("Unresolved threads session")).toBeVisible();
  });

  test("batch carries only mounted row URLs while the filter is off", async ({ page }) => {
    const mountedUrl = "https://github.com/test/repo/pull/601";
    const doneUrl = "https://github.com/test/repo/pull/602";
    const idle = prSession("Idle PR session", "pr-ready-idle-1", 601);
    const done = makeCompletedSession({
      id: "pr-ready-done-1",
      slots: { title: "Done PR session", links: [{ label: "github-pr", url: doneUrl }] },
    });
    await mockSessions(page, [idle, done]);

    const batchBodies: string[][] = [];
    let singleGets = 0;
    await page.route(/\/api\/pr-status(\?|\/batch$)/, (route) => {
      const request = route.request();
      if (request.method() !== "POST") {
        singleGets += 1;
        void route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
        return;
      }
      const payload = request.postDataJSON() as { urls: string[] };
      batchBodies.push(payload.urls);
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          results: Object.fromEntries(
            payload.urls.map((url) => [
              url,
              {
                state: "open",
                reviewDecision: null,
                ciStatus: null,
                canMerge: true,
                mergeConflict: false,
                totalThreads: 0,
                unresolvedThreads: 0,
              },
            ]),
          ),
        }),
      });
    });

    await page.goto("/");
    await expect(page.getByText("Idle PR session")).toBeVisible();
    await expect.poll(() => batchBodies.length).toBeGreaterThan(0);
    await page.waitForTimeout(500);

    for (const urls of batchBodies) {
      expect(urls).toContain(mountedUrl);
      expect(urls).not.toContain(doneUrl);
    }
    expect(singleGets).toBe(0);
  });
});

// D3: Session rows render with correct columns
test.describe("D3: Session rows render with correct columns", () => {
  test("session title link renders and has correct href", async ({ page }) => {
    const session = makeWorkingSession({ id: "row-test-1", prompt: "Row test session" });
    await mockSessions(page, [session]);
    await page.goto("/");
    const link = page.getByRole("link", { name: "Row test session" });
    await expect(link).toBeVisible();
    await expect(link).toHaveCSS("opacity", "1");
    const href = await link.getAttribute("href");
    expect(href).toContain("row-test-1");
  });

  test("relative time is shown in session row", async ({ page }) => {
    const session = makeWorkingSession({ id: "time-test-1" });
    await mockSessions(page, [session]);
    await page.goto("/");
    // Time is shown as relative (e.g. "just now")
    await expect(page.locator(".data-row").first()).toBeVisible();
  });

  test("wake markers open timer details from the session row", async ({ page }) => {
    const dueAt = new Date(Date.now() + 300_000).toISOString();
    const session = makeWorkingSession({
      id: "wake-test-1",
      prompt: "Wake marker session",
      intervalWake: {
        nextDueAt: dueAt,
        intervalMs: 300_000,
        message: "Check CI",
        stopCondition: "CI is green",
      },
    });
    await mockSessions(page, [session]);
    await page.goto("/");

    await page.getByLabel("Interval wake scheduled").click();
    const wakePanel = page.locator("#wake-wake-test-1");
    await expect(wakePanel.getByText("Interval wake")).toBeVisible();
    await expect(wakePanel.getByText(/in \d+m/)).toBeVisible();
    await expect(wakePanel.getByText("every 5m")).toBeVisible();
    await expect(wakePanel.getByText("until CI is green")).toBeVisible();
  });

  test("one-shot wake marker identifies one-time timer", async ({ page }) => {
    const session = makeWorkingSession({
      id: "wake-test-2",
      prompt: "One-shot wake session",
      scheduledWake: {
        dueAt: new Date(Date.now() + 120_000).toISOString(),
        message: "Ask user for status",
      },
    });
    await mockSessions(page, [session]);
    await page.goto("/");

    await page.getByLabel("Wake scheduled").click();
    const wakePanel = page.locator("#wake-wake-test-2");
    await expect(wakePanel.getByText("Wake")).toBeVisible();
    await expect(wakePanel.getByText(/in \d+m/)).toBeVisible();
    await expect(wakePanel.getByText("Ask user for status")).toBeVisible();
  });

  test("ready sidecar URL without tmux opens from dashboard and stale slots stay unlinked", async ({
    page,
  }) => {
    let ready = true;
    const session = makeWorkingSession({
      id: "sidecar-marker-1",
      prompt: "Sidecar marker session",
      runningSidecarNames: ["preview"],
      sidecars: [{ name: "isolated-ui", alive: false, url: "http://127.0.0.1:5625/" }],
      slots: {
        links: [{ label: "preview", url: "https://stale.example.com/" }],
      },
    });
    await mockSessions(page, () => [{ ...session, sidecars: ready ? session.sidecars : [] }]);
    await page.goto("/");

    await page.getByLabel("Running sidecars for sidecar-marker-1").click();
    const sidecarPanel = page.locator("#sidecars-sidecar-marker-1");
    await expect(sidecarPanel.getByText("Running Sidecars")).toBeVisible();
    await expect(sidecarPanel.getByRole("link", { name: "isolated-ui" })).toHaveAttribute(
      "href",
      "http://127.0.0.1:5625/",
    );
    await expect(sidecarPanel.getByText("preview")).toBeVisible();
    await expect(sidecarPanel.getByRole("button")).toHaveCount(0);
    await expect(sidecarPanel.getByRole("link")).toHaveCount(1);
    ready = false;
    await expect(sidecarPanel.getByRole("link", { name: "isolated-ui" })).toHaveCount(0, {
      timeout: 15000,
    });
    await expect(sidecarPanel.getByText("preview")).toBeVisible();
  });

  test("daily wake marker identifies fixed-time timer", async ({ page }) => {
    const session = makeWorkingSession({
      id: "wake-test-3",
      prompt: "Daily wake session",
      dailyWake: {
        dailyAt: ["09:00", "17:00"],
        nextDueAt: new Date(Date.now() + 300_000).toISOString(),
        message: "Check daily state",
        stopCondition: "Daily checks done",
      },
    });
    await mockSessions(page, [session]);
    await page.goto("/");

    await page.getByLabel("Daily wake scheduled").click();
    const wakePanel = page.locator("#wake-wake-test-3");
    await expect(wakePanel.getByText("Daily wake")).toBeVisible();
    await expect(wakePanel.getByText(/in \d+m/)).toBeVisible();
    await expect(wakePanel.getByText("daily 09:00, 17:00")).toBeVisible();
    await expect(wakePanel.getByText("until Daily checks done")).toBeVisible();
  });

  test("wake and running sidecar row panels do not overlap", async ({ page }) => {
    const session = makeWorkingSession({
      id: "row-panels-1",
      prompt: "Wake and sidecar marker session",
      dailyWake: {
        dailyAt: ["09:00"],
        nextDueAt: new Date(Date.now() + 300_000).toISOString(),
        message: "Check daily state",
      },
      runningSidecarNames: ["isolated-ui"],
    });
    await mockSessions(page, [session]);
    await page.goto("/");

    const wakeButton = page.getByLabel("Daily wake scheduled");
    const sidecarButton = page.getByLabel("Running sidecars for row-panels-1");
    const wakePanel = page.locator("#wake-row-panels-1");
    const sidecarPanel = page.locator("#sidecars-row-panels-1");

    await wakeButton.click();
    await expect(wakePanel.getByText("Daily wake")).toBeVisible();
    await expect(sidecarPanel).toHaveCount(0);

    await sidecarButton.click();
    await expect(wakePanel).toHaveCount(0);
    await expect(sidecarPanel.getByText("Running Sidecars")).toBeVisible();
    await expect(sidecarPanel.getByText("isolated-ui")).toBeVisible();
  });

  test("attention row text dims when terminal opens", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    const session = makeNeedsInputSession({
      id: "unopened-needs-input-1",
      prompt: "Needs input for review",
      hasUnseenAttention: true,
    });
    await mockSessions(page, [session]);
    await page.route(`/api/sessions/${session.id}/opened`, async (route) => {
      session.hasUnseenAttention = false;
      await route.fallback();
    });
    await page.goto("/");

    const titleLink = page.getByRole("link", { name: "Needs input for review" });
    await expect(titleLink).toHaveClass(/text-\[var\(--color-text-primary\)\]/);
    await expect(titleLink).toHaveCSS("color", "rgb(225, 225, 225)");
    await expect(titleLink).toHaveCSS("opacity", "1");
    const opened = page.waitForResponse(`**/api/sessions/${session.id}/opened`);
    await page
      .getByRole("button", { name: new RegExp(`Open web terminal for ${session.id}`, "i") })
      .click();
    await opened;

    await expect(titleLink).toHaveClass(/text-\[var\(--color-text-secondary\)\]/);
    await expect(titleLink).toHaveCSS("color", "rgb(161, 161, 161)");
    await expect(titleLink).toHaveCSS("opacity", "1");
    const refreshed = await page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/sessions" &&
        response.request().method() === "GET",
    );
    const body: unknown = await refreshed.json();
    expect(body).toEqual(
      expect.objectContaining({
        sessions: expect.arrayContaining([
          expect.objectContaining({ id: session.id, hasUnseenAttention: false }),
        ]),
      }),
    );
    await expect(titleLink).toHaveClass(/text-\[var\(--color-text-secondary\)\]/);
    await expect(titleLink).toHaveCSS("color", "rgb(161, 161, 161)");
    await expect(titleLink).toHaveCSS("opacity", "1");
  });
});

// D4: Terminal button state
test.describe("D4: Terminal button state", () => {
  test("enabled terminal button for running session with tmuxSession", async ({ page }) => {
    const session = makeWorkingSession({ id: "term-enabled-1" });
    await mockSessions(page, [session]);
    await page.goto("/");

    const termBtn = page.getByRole("button", {
      name: new RegExp(`Open web terminal for ${session.id}`, "i"),
    });
    await expect(termBtn).toBeVisible();
    // Should not have opacity-25 class (disabled appearance)
    const classList = await termBtn.getAttribute("class");
    expect(classList).not.toContain("opacity-25");
    // Should not be disabled attribute
    await expect(termBtn).not.toBeDisabled();
  });

  test("disabled terminal button for running session without tmuxSession", async ({ page }) => {
    const session = makeWorkingSession({ id: "term-disabled-1", tmuxSession: null });
    await mockSessions(page, [session]);
    await page.goto("/");

    const termBtn = page.getByRole("button", {
      name: new RegExp(`Open web terminal for ${session.id}`, "i"),
    });
    await expect(termBtn).toBeVisible();
    const classList = await termBtn.getAttribute("class");
    expect(classList).toContain("opacity-50");
    await expect(termBtn).toHaveCSS("opacity", "0.5");
    await expect(termBtn).toBeDisabled();
  });

  test("clicking enabled terminal button appends terminal query param", async ({ page }) => {
    const session = makeWorkingSession({ id: "term-click-1" });
    // Mock the terminal modal endpoint too
    await mockSessions(page, [session]);
    await page.goto("/");

    const termBtn = page.getByRole("button", {
      name: new RegExp(`Open web terminal for ${session.id}`, "i"),
    });
    await expect(termBtn).toBeVisible();
    await termBtn.click();

    await expect(page).toHaveURL(new RegExp(`terminal=${session.id}`));
  });

  test("clicking disabled terminal button does not add terminal query param", async ({ page }) => {
    const session = makeWorkingSession({ id: "term-no-click-1", tmuxSession: null });
    await mockSessions(page, [session]);
    await page.goto("/");

    const termBtn = page.getByRole("button", {
      name: new RegExp(`Open web terminal for ${session.id}`, "i"),
    });
    await expect(termBtn).toBeVisible();
    // Disabled button - clicking should not navigate
    await termBtn.click({ force: true });
    // URL should not contain terminal param
    const url = page.url();
    expect(url).not.toContain("terminal=");
  });

  test("stopped restorable session shows restore instead of disabled terminal", async ({
    page,
  }) => {
    const session = makeStoppedSession({ id: "restore-visible-1", prompt: "Restore visible" });
    await mockSessions(page, [session]);
    await page.goto("/");

    const restoreBtn = page.getByRole("button", {
      name: new RegExp(`Restore session ${session.id}`, "i"),
    });
    await expect(restoreBtn).toBeVisible();
    await expect(restoreBtn).not.toBeDisabled();
    await expect(
      page.getByRole("button", {
        name: new RegExp(`Open web terminal for ${session.id}`, "i"),
      }),
    ).toHaveCount(0);
  });

  test("token-budget exhausted session hides restore", async ({ page }) => {
    const session = makeStoppedSession({
      id: "restore-token-exhausted",
      prompt: "Token exhausted",
      stopReason: "token_budget",
      tokenUsageView: {
        status: "available",
        provider: "codex",
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        budget: 100,
        exhausted: true,
      },
    });
    await mockSessions(page, [session]);
    await page.goto("/");

    await expect(page.getByText("Token exhausted")).toBeVisible();
    await expect(
      page.getByRole("button", { name: new RegExp(`Restore session ${session.id}`, "i") }),
    ).toHaveCount(0);
  });

  test("errored restorable session shows restore instead of disabled terminal", async ({
    page,
  }) => {
    const session = makeErroredSession({ id: "restore-error-1", prompt: "Restore errored" });
    await mockSessions(page, [session]);
    await page.goto("/");

    const restoreBtn = page.getByRole("button", {
      name: new RegExp(`Restore session ${session.id}`, "i"),
    });
    await expect(restoreBtn).toBeVisible();
    await expect(restoreBtn).not.toBeDisabled();
    await expect(
      page.getByRole("button", {
        name: new RegExp(`Open web terminal for ${session.id}`, "i"),
      }),
    ).toHaveCount(0);
  });

  test("clicking restore posts and refetches sessions", async ({ page }) => {
    const stopped = makeStoppedSession({ id: "restore-click-1", prompt: "Restore click" });
    let restored = makeWorkingSession({
      ...stopped,
      status: "running",
      state: "working",
      runtimeAlive: true,
      tmuxSession: "spur-restore-click-1",
    });
    let restoredState = false;
    let restoreCalls = 0;

    await mockSessions(page, () => (restoredState ? [restored] : [stopped]));
    await page.route(`**/api/sessions/${stopped.id}/restore`, async (route) => {
      restoreCalls += 1;
      const body = route.request().postDataJSON() as { operationId: string };
      expect(body).toEqual({ operationId: expect.any(String) });
      restored = {
        ...restored,
        lifecycle: lifecycleReceipt(body.operationId, [stopped.id], "restore", "succeeded"),
      };
      restoredState = true;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(restored),
      });
    });
    await page.goto("/");

    await page
      .getByRole("button", { name: new RegExp(`Restore session ${stopped.id}`, "i") })
      .click();

    await expect.poll(() => restoreCalls).toBe(1);
    await expect(
      page.getByRole("button", { name: new RegExp(`Open web terminal for ${stopped.id}`, "i") }),
    ).toBeVisible();
  });

  test("restore failure leaves row visible and shows error", async ({ page }) => {
    const session = makeStoppedSession({ id: "restore-fail-1", prompt: "Restore fails" });
    await mockSessions(page, [session]);
    await page.route(`/api/sessions/${session.id}`, async (route) => {
      await route.fulfill({ json: session });
    });
    await page.route(`**/api/sessions/${session.id}/restore`, async (route) => {
      await route.fulfill({
        status: 502,
        contentType: "text/plain",
        body: "Restore failed",
      });
    });
    await page.goto("/");

    await page
      .getByRole("button", { name: new RegExp(`Restore session ${session.id}`, "i") })
      .click();

    await expect(page.getByRole("alert").filter({ hasText: "Restore failed" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Dismiss toast" })).toHaveCount(1);
    await page.waitForTimeout(3000);
    await expect(page.getByRole("alert").filter({ hasText: "Restore failed" })).toBeVisible();
    await page.getByRole("button", { name: "Dismiss toast" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Restore failed" })).toHaveCount(0);
    await expect(page.getByText("Restore fails")).toBeVisible();
    await expect(
      page.getByRole("button", { name: new RegExp(`Restore session ${session.id}`, "i") }),
    ).toBeVisible();
  });
});

// D4b: Merged/closed-PR done button
test.describe("D4b: Merged/closed-PR done button", () => {
  test("completed tasks stay live while closed sessions have a separate filter", async ({
    page,
  }) => {
    const completed = makeWorkingSession({
      id: "task-completed",
      state: "completed",
      prompt: "Completed task stays live",
    });
    const closed = makeCompletedSession({ id: "session-closed", prompt: "Closed session history" });
    await mockSessions(page, [completed, closed]);
    await page.goto("/");
    await expect(page.getByText("Completed task stays live")).toBeVisible();
    await expect(page.getByText("Closed session history")).not.toBeVisible();
    await expect(page.locator("section").getByText("Completed", { exact: true })).toBeVisible();
    await expectStatusCount(page, "Completed", 1);
    await page.getByRole("button", { name: "Actions for task-completed" }).click();
    await expect(page.getByRole("menuitem", { name: "Close Session" })).toHaveAttribute(
      "title",
      "Stop the agent and services, delete artifacts, remove the worktree",
    );
    await page.keyboard.press("Escape");
    await selectStatus(page, "Closed");
    await expectStatusCount(page, "Closed", 1);
    await expect(page.getByText("Closed session history")).toBeVisible();
    await expect(page.getByText("Completed task stays live")).not.toBeVisible();
  });

  test("done button visible when PR is merged and session is completable", async ({ page }) => {
    const session = makeSessionWithPR({
      id: "done-btn-1",
      status: "running",
      state: "needs_input",
    });
    await mockSessions(page, [session]);
    // Mock pr-status to return merged state (single GET or batch POST)
    await mockPrState(page, "merged");

    await page.goto("/");

    // Closing the session remains separate from task completion.
    const doneBtn = page.getByRole("button", {
      name: new RegExp(`Close session ${session.id}`, "i"),
    });
    await expect(doneBtn).toBeVisible({ timeout: 8000 });
  });

  test("done button visible when PR is closed and session is completable", async ({ page }) => {
    const session = makeSessionWithPR({
      id: "done-btn-closed-1",
      status: "running",
      state: "needs_input",
    });
    await mockSessions(page, [session]);
    // Mock pr-status to return closed state (single GET or batch POST)
    await mockPrState(page, "closed");

    await page.goto("/");

    // Closing the session remains separate from task completion.
    const doneBtn = page.getByRole("button", {
      name: new RegExp(`Close session ${session.id}`, "i"),
    });
    await expect(doneBtn).toBeVisible({ timeout: 8000 });
  });

  test("done click hides the row optimistically before complete API resolves", async ({ page }) => {
    const session = makeSessionWithPR({
      id: "done-optimistic-1",
      prompt: "Optimistic done row",
      status: "running",
      state: "needs_input",
      slots: {
        title: "Optimistic done row",
        links: [{ label: "github-pr", url: "https://github.com/test/repo/pull/42" }],
      },
    });
    let rows = [session];
    await mockSessions(page, () => rows);
    await mockPrStatusFor(page, () => ({
      state: "merged",
      reviewDecision: null,
      ciStatus: "success",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
    }));

    let releaseComplete: () => void = () => undefined;
    let completeRequestSeen = false;
    const completeHold = new Promise<void>((resolve) => {
      releaseComplete = resolve;
    });
    await page.route(`/api/sessions/${session.id}/complete`, async (route) => {
      completeRequestSeen = true;
      const { operationId } = route.request().postDataJSON() as { operationId: string };
      await completeHold;
      const lifecycle = lifecycleReceipt(operationId, [session.id], "complete", "succeeded");
      rows = [
        { ...session, status: "completed", state: "stopped", runtimeAlive: false, lifecycle },
      ];
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ completedIds: [session.id], lifecycle }),
      });
    });

    await page.goto("/");

    await page
      .getByRole("button", { name: new RegExp(`Close session ${session.id}`, "i") })
      .click();

    await expect.poll(() => completeRequestSeen).toBe(true);
    await expect(page.getByText("Optimistic done row")).not.toBeVisible();

    await selectStatus(page, "Closed");
    await expectStatusCount(page, "Closed", 1);
    await expect(page.getByText("Optimistic done row")).toBeVisible();

    releaseComplete();
  });

  test("done click rolls back and retries when open PR action is required", async ({ page }) => {
    const session = makeSessionWithPR({
      id: "done-open-pr-1",
      prompt: "Open PR action row",
      status: "running",
      state: "needs_input",
      slots: {
        title: "Open PR action row",
        links: [{ label: "github-pr", url: "https://github.com/test/repo/pull/42" }],
      },
    });
    let current = session;
    await mockSessions(page, () => [current]);
    await page.route(`/api/sessions/${session.id}`, async (route) => {
      await route.fulfill({ json: current });
    });
    await mockPrStatusFor(page, () => ({
      state: "merged",
      reviewDecision: null,
      ciStatus: "success",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
    }));

    let completeAttempts = 0;
    const completeBodies: unknown[] = [];
    let releaseRetry!: () => void;
    const pendingRetry = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    await page.route(`/api/sessions/${session.id}/complete`, async (route) => {
      completeAttempts += 1;
      completeBodies.push(route.request().postDataJSON());
      const { operationId } = route.request().postDataJSON() as { operationId: string };
      if (completeAttempts === 1) {
        current = {
          ...current,
          lifecycle: lifecycleReceipt(operationId, [session.id], "complete", "failed"),
        };
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            code: "open_pr_action_required",
            lifecycle: current.lifecycle,
            sessionId: session.id,
            pr: {
              number: 42,
              title: "Open PR action row",
              url: "https://github.com/test/repo/pull/42",
            },
          }),
        });
        return;
      }
      await pendingRetry;
      current = {
        ...session,
        status: "completed",
        state: "stopped",
        runtimeAlive: false,
        tmuxSession: null,
        lifecycle: lifecycleReceipt(operationId, [session.id], "complete", "succeeded", 4),
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ completedIds: [session.id], lifecycle: current.lifecycle }),
      });
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: new RegExp(`Close session ${session.id}`, "i") })
      .click();

    await expect(page.getByRole("dialog", { name: "Open Pull Request" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Leave Pull Request Open" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Close Pull Request" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open PR action row" }).first()).toBeVisible();

    await page.getByRole("button", { name: "Leave Pull Request Open" }).click();

    await expect.poll(() => completeAttempts).toBe(2);
    await expect(page.getByRole("dialog", { name: "Open Pull Request" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: `Mark ${session.id} as done` })).toHaveCount(0);
    releaseRetry();
    expect(completeBodies).toEqual([
      { scope: "desk", operationId: expect.any(String) },
      { scope: "desk", prAction: "leave_open", operationId: expect.any(String) },
    ]);
    expect(completeBodies[0]).not.toEqual(completeBodies[1]);
    await expect(page.getByRole("dialog", { name: "Open Pull Request" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Open PR action row" }).first()).toHaveCount(0);
  });

  test("done click closes desk with subagents without confirmation", async ({ page }) => {
    const session = makeSessionWithPR({
      id: "done-desk-1",
      prompt: "Desk done row",
      status: "running",
      state: "needs_input",
      slots: {
        title: "Desk done row",
        links: [{ label: "github-pr", url: "https://github.com/test/repo/pull/42" }],
      },
    });
    const subagent = makeWorkingSession({
      id: "done-desk-2",
      deskId: session.id,
      prompt: "Desk helper",
      slots: { title: "Desk helper", links: [] },
    });
    let rows = [session, subagent];
    await mockSessions(page, () => rows);
    await mockPrStatusFor(page, () => ({
      state: "merged",
      reviewDecision: null,
      ciStatus: "success",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
    }));

    let completeBody: unknown = null;
    await page.route(`/api/sessions/${session.id}/complete`, async (route) => {
      completeBody = route.request().postDataJSON();
      const { operationId } = completeBody as { operationId: string };
      const lifecycle = lifecycleReceipt(
        operationId,
        [session.id, subagent.id],
        "complete",
        "succeeded",
      );
      rows = rows.map((row) => ({
        ...row,
        status: "completed",
        state: "stopped",
        runtimeAlive: false,
        lifecycle,
      }));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ completedIds: [session.id, subagent.id], lifecycle }),
      });
    });
    let dialogs = 0;
    page.on("dialog", async (dialog) => {
      dialogs += 1;
      await dialog.dismiss();
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: new RegExp(`Close session ${session.id}`, "i") })
      .click();

    await expect
      .poll(() => completeBody)
      .toEqual({ scope: "desk", operationId: expect.any(String) });
    expect(dialogs).toBe(0);
  });

  test("merge button replaces terminal button when PR can merge", async ({ page }) => {
    const session = makeSessionWithPR({
      id: "merge-btn-1",
      status: "running",
      state: "needs_input",
    });
    await mockSessions(page, [session]);
    await mockPrStatusFor(page, () => ({
      state: "open",
      reviewDecision: null,
      ciStatus: "success",
      canMerge: true,
      totalThreads: 0,
      unresolvedThreads: 0,
    }));
    await page.route("/api/pr-status/merge", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, merged: true, sha: "abc123" }),
      });
    });

    await page.goto("/");

    const mergeBtn = page.getByRole("button", {
      name: new RegExp(`Merge PR for ${session.id}`, "i"),
    });
    await expect(mergeBtn).toBeVisible({ timeout: 8000 });
    await expect(
      page.getByRole("button", {
        name: new RegExp(`Open web terminal for ${session.id}`, "i"),
      }),
    ).toHaveCount(0);

    await mergeBtn.click();
    await expect(
      page.getByRole("button", {
        name: new RegExp(`Close session ${session.id}`, "i"),
      }),
    ).toBeVisible();
  });
});

// D5: Tracker and PR links
test.describe("D5: Tracker and PR links", () => {
  test("session with tracker link shows tracker icon+id", async ({ page }) => {
    const session = makeSessionWithTracker({ id: "tracker-row-1" });
    await mockSessions(page, [session]);
    await page.goto("/");

    // The tracker link contains WEBDEV-4617 as extracted ID
    // It's in a sm:inline-flex so visible at desktop
    const trackerLink = page.locator("a[href*='jira.example.com']");
    await expect(trackerLink).toBeVisible();
  });

  test("session with PR link shows github link", async ({ page }) => {
    const prUrl = "https://github.com/test/repo/pull/42001";
    const session = makeSessionWithPR({
      id: "pr-row-1",
      slots: {
        title: "Session with PR",
        links: [{ label: "pr", url: prUrl }],
      },
    });
    await mockSessions(page, [session]);
    await mockPrStatusFor(page, () => ({
      state: "open",
      reviewDecision: "approved",
      ciStatus: "success",
      canMerge: true,
      totalThreads: 0,
      unresolvedThreads: 0,
    }));
    await page.goto("/");

    const prLink = page.locator(`a[href='${prUrl}']`).first();
    await expect(prLink).toBeVisible();
    await expect(prLink.locator("[data-pr-review-decision='approved']")).toBeVisible();
  });

  test("session with GitLab MR link shows compact merge request id", async ({ page }) => {
    const session = makeWorkingSession({
      id: "gitlab-pr-row-1",
      slots: {
        title: "Session with GitLab MR",
        links: [{ label: "pr", url: "https://gitlab.com/test/repo/-/merge_requests/42" }],
      },
    });
    await mockSessions(page, [session]);
    await mockPrStatusFor(page, () => ({
      state: "open",
      ciStatus: null,
      totalThreads: 0,
      unresolvedThreads: 0,
    }));
    await page.goto("/");

    const prLink = page.locator("a[href*='gitlab.com']").first();
    await expect(prLink).toBeVisible();
    await expect(prLink).toContainText("!42");
    await expect(prLink.locator("svg")).toHaveCount(1);
  });

  test("stale PR payload does not affect the footer GitHub health indicator", async ({ page }) => {
    const session = makeSessionWithPR({
      id: "pr-row-missing-1",
      slots: {
        title: "Missing PR",
        links: [{ label: "pr", url: "https://github.com/test/repo/pull/999" }],
      },
    });
    await mockSessions(page, [session]);
    await mockPrStatusFor(page, () => ({
      state: null,
      ciStatus: null,
      totalThreads: 0,
      unresolvedThreads: 0,
    }));
    await page.goto("/");

    await expect(
      page.locator("a[href='https://github.com/test/repo/pull/999']").first(),
    ).toBeVisible();
    await page.getByRole("button", { name: /^Show aggregated system status/ }).click();
    await expect(page.getByLabel("GitHub connection healthy")).toBeVisible();
  });

  test("soft PR status errors do not replace the footer GitHub connection status", async ({
    page,
  }) => {
    const session = makeSessionWithPR({ id: "pr-row-soft-error-1" });
    await mockSessions(page, [session]);
    await mockPrStatusFor(page, () => ({
      state: null,
      ciStatus: null,
      totalThreads: 0,
      unresolvedThreads: 0,
      error: "GitHub API 503",
    }));
    await page.goto("/");

    await page.getByRole("button", { name: /^Show aggregated system status/ }).click();
    await expect(page.getByLabel("GitHub connection healthy")).toBeVisible();
  });

  test("PR row keeps real status data when the payload also carries a soft error", async ({
    page,
  }) => {
    const prUrl = "https://github.com/test/repo/pull/42002";
    const session = makeSessionWithPR({
      id: "pr-row-partial-error-1",
      slots: {
        title: "PR with partial error",
        links: [{ label: "pr", url: prUrl }],
      },
    });
    await mockSessions(page, [session]);
    await mockPrStatusFor(page, () => ({
      state: "open",
      reviewDecision: null,
      ciStatus: "success",
      canMerge: false,
      mergeConflict: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      error: "Minor field error",
    }));
    await page.goto("/");

    const prLink = page.locator(`a[href='${prUrl}']`).first();
    await expect(prLink).toBeVisible();
    await expect(prLink.getByRole("img", { name: "CI passing" })).toBeVisible();
  });

  test("session without links has no tracker or PR icons", async ({ page }) => {
    const session = makeWorkingSession({ id: "no-links-1" });
    await mockSessions(page, [session]);
    await page.goto("/");

    const trackerLinks = page.locator("a[href*='jira']");
    await expect(trackerLinks).toHaveCount(0);
  });
});

// D6: Attention zone sections
test.describe("D6: Attention zone sections", () => {
  test("section headers present for sessions in each zone", async ({ page }) => {
    const sessions = [
      makeErroredSession({ id: "zone-err-1" }),
      makeNeedsInputSession({ id: "zone-ni-1" }),
      makeWorkingSession({ id: "zone-wk-1" }),
      makeWaitingSession({ id: "zone-wt-1" }),
    ];
    await mockSessions(page, sessions);
    await page.goto("/");

    // AttentionZone labels include task Completed and terminal Closed separately.
    await expect(page.getByText("Errors").first()).toBeVisible();
    await expect(page.getByText("Needs Input").first()).toBeVisible();
    await expect(page.getByText("Working").first()).toBeVisible();
    await expect(page.getByText("Waiting").first()).toBeVisible();
  });

  test("errored session appears in Errors zone", async ({ page }) => {
    const session = makeErroredSession({
      id: "zone-error-1",
      prompt: "Errors zone session",
    });
    await mockSessions(page, [session]);
    await page.goto("/");

    await expect(attentionZone(page, "Errors")).toBeVisible();
    await expect(page.getByText("Errors zone session")).toBeVisible();
    await expect(attentionZone(page, "Needs Input")).toHaveCount(0);
  });

  test("rate_limited session appears in Rate Limited zone under Errors", async ({ page }) => {
    const sessions = [
      makeErroredSession({ id: "zone-err-before-rl", prompt: "Error above rate limit" }),
      makeRateLimitedSession({
        id: "zone-rate-limited-1",
        prompt: "Rate limited zone session",
      }),
      makeNeedsInputSession({ id: "zone-ni-after-rl", prompt: "Needs input below rate limit" }),
    ];
    await mockSessions(page, sessions);
    await page.goto("/");

    const errorsZone = attentionZone(page, "Errors");
    const rateLimitedZone = attentionZone(page, "Rate Limited");
    const needsInputZone = attentionZone(page, "Needs Input");
    await expect(errorsZone).toBeVisible();
    await expect(rateLimitedZone).toBeVisible();
    await expect(needsInputZone).toBeVisible();

    const errorsBox = await errorsZone.boundingBox();
    const rateLimitedBox = await rateLimitedZone.boundingBox();
    const needsInputBox = await needsInputZone.boundingBox();
    expect(errorsBox).not.toBeNull();
    expect(rateLimitedBox).not.toBeNull();
    expect(needsInputBox).not.toBeNull();
    if (!errorsBox || !rateLimitedBox || !needsInputBox) {
      throw new Error("Attention zone layout missing bounds");
    }
    expect(rateLimitedBox.y).toBeGreaterThan(errorsBox.y);
    expect(needsInputBox.y).toBeGreaterThan(rateLimitedBox.y);

    await expect(page.getByText("Rate limited zone session")).toBeVisible();
    await expectStatusCount(page, "Rate Limited", 1);
  });

  test("Rate Limited stat filter isolates rate_limited sessions", async ({ page }) => {
    const sessions = [
      makeRateLimitedSession({ id: "filter-rl-1", prompt: "Filtered rate limited" }),
      makeWorkingSession({ id: "filter-wk-1", prompt: "Hidden while filtered" }),
    ];
    await mockSessions(page, sessions);
    await page.goto("/");

    await selectStatus(page, "Rate Limited");
    await expect(page.getByText("Filtered rate limited")).toBeVisible();
    await expect(page.getByText("Hidden while filtered")).toHaveCount(0);
    await expect(attentionZone(page, "Working")).toHaveCount(0);
  });

  test("needs_input session appears in Needs Input zone", async ({ page }) => {
    const session = makeNeedsInputSession({
      id: "zone-respond-1",
      prompt: "Respond zone session",
    });
    await mockSessions(page, [session]);
    await page.goto("/");

    await expect(page.getByText("Needs Input").first()).toBeVisible();
    await expect(page.getByText("Respond zone session")).toBeVisible();
  });

  test("working session appears in Working zone", async ({ page }) => {
    const session = makeWorkingSession({
      id: "zone-working-1",
      prompt: "Working zone session",
    });
    await mockSessions(page, [session]);
    await page.goto("/");

    await expect(page.getByText("Working").first()).toBeVisible();
    await expect(page.getByText("Working zone session")).toBeVisible();
  });

  test("stopped session appears in Stopped zone", async ({ page }) => {
    const session = makeStoppedSession({
      id: "zone-stopped-1",
      prompt: "Stopped zone session",
    });
    await mockSessions(page, [session]);
    await page.goto("/");

    await expect(page.getByText("Stopped").first()).toBeVisible();
    await expect(page.getByText("Stopped zone session")).toBeVisible();
  });

  test("completed session not visible by default", async ({ page }) => {
    const working = makeWorkingSession({ id: "zone-visible-1", prompt: "Visible session" });
    const completed = makeCompletedSession({
      id: "zone-done-1",
      prompt: "Done zone session",
    });
    await mockSessions(page, [working, completed]);
    await page.goto("/");

    await expect(page.getByText("Visible session")).toBeVisible();
    await expect(page.getByText("Done zone session")).not.toBeVisible();
    await expect(page.locator("section").getByText("Closed").first()).not.toBeVisible();
  });

  test("zone count is shown", async ({ page }) => {
    const sessions = [
      makeNeedsInputSession({ id: "count-1" }),
      makeNeedsInputSession({ id: "count-2" }),
    ];
    await mockSessions(page, sessions);
    await page.goto("/");

    // The count "2" should appear next to the zone header
    await expect(page.getByText("2").first()).toBeVisible();
  });
});

test.describe("D6a: Backlog zone", () => {
  test("shows backlog above sessions only when available items exist", async ({ page }) => {
    await mockSessions(page, [makeWorkingSession()], DEFAULT_PROJECTS, [
      {
        provider: "jira",
        projectId: "my-project",
        backlogId: "features",
        externalId: "10001",
        key: "WEB-17",
        title: "Fix checkout",
        url: "https://jira.example.com/browse/WEB-17",
        fetchedAt: "2026-06-16T12:00:00.000Z",
      },
    ]);

    await page.goto("/?project=my-project");

    await expect(page.getByText("Backlog")).toBeVisible();
    await page.getByRole("button", { name: /Backlog/ }).click();
    const backlogLink = page.getByRole("link", { name: /WEB-17/ });
    await expect(backlogLink).toBeVisible();
    await expect(backlogLink).toHaveAttribute("href", "https://jira.example.com/browse/WEB-17");
    await expect(backlogLink).toHaveAttribute("target", "_blank");
  });

  test("hides backlog category when no available items exist", async ({ page }) => {
    await mockSessions(page, [makeWorkingSession()], DEFAULT_PROJECTS);

    await page.goto("/");

    await expect(page.getByText("Backlog")).toHaveCount(0);
  });

  test("Take task opens a prefilled spawn modal without sending a Take or Spawn request", async ({
    page,
  }) => {
    await page.route("**/api/preflight", (route) => route.fulfill({ json: { branch: null } }));
    let backlogTakeHit = false;
    let spawnHit = false;
    await page.route("/api/backlog/take", (route) => {
      backlogTakeHit = true;
      void route.fulfill({ status: 404, body: "not found" });
    });
    await page.route("/api/spawn", (route) => {
      spawnHit = true;
      void route.fulfill({ status: 201, contentType: "application/json", body: "{}" });
    });

    await mockSessions(page, [makeWorkingSession()], DEFAULT_PROJECTS, [
      {
        provider: "jira",
        projectId: "my-project",
        backlogId: "features",
        externalId: "10001",
        key: "WEB-17",
        title: "Fix checkout",
        url: "https://jira.example.com/browse/WEB-17",
        fetchedAt: "2026-06-16T12:00:00.000Z",
      },
    ]);

    await page.goto("/?project=my-project");

    await page.getByRole("button", { name: /Backlog/ }).click();
    await page.getByRole("button", { name: "Take task" }).click();

    await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();
    await expect(spawnPrompt(page)).toHaveValue(
      "Work on WEB-17: Fix checkout\n\nhttps://jira.example.com/browse/WEB-17",
    );
    await expect(page.getByRole("button", { name: "Spawn project" })).toHaveAttribute(
      "title",
      "my-project",
    );
    expect(backlogTakeHit).toBe(false);
    expect(spawnHit).toBe(false);
  });

  test("hides a backlog row while an active session references its tracker link", async ({
    page,
  }) => {
    const activeSession = makeSessionWithTracker({ state: "working", project: "my-project" });
    await mockSessions(page, [activeSession], DEFAULT_PROJECTS, [
      {
        provider: "jira",
        projectId: "my-project",
        backlogId: "features",
        externalId: "10001",
        key: "WEBDEV-4617",
        title: "Fix checkout",
        url: "https://jira.example.com/browse/WEBDEV-4617",
        fetchedAt: "2026-06-16T12:00:00.000Z",
      },
    ]);

    await page.goto("/");

    await expect(page.getByRole("link", { name: "Session with tracker" })).toBeVisible();
    await expect(page.getByText("Backlog")).toHaveCount(0);
    await expect(page.getByText("Fix checkout")).toHaveCount(0);
  });
});

// D6b: Footer
test.describe("D6b: Footer clock hydrates cleanly", () => {
  test("no hydration error overlay visible after load", async ({ page }) => {
    await mockSessions(page, []);
    await page.goto("/");
    // In dev, Next may mount an empty error portal. In production, it may be absent entirely.
    const errorOverlay = page.locator("nextjs-portal");
    if ((await errorOverlay.count()) > 0) {
      await expect(errorOverlay).toContainText(/^$/);
    }
  });

  test("footer contains version text", async ({ page }) => {
    await mockSessions(page, []);
    await page.goto("/");
    // StatusBar footer renders the VersionMenu trigger; label is the daemon version or "dev" when /api/runtime/info is unreachable.
    await expect(page.locator("footer")).toBeVisible();
    await expect(
      page.locator("footer").getByRole("button", { name: "Show Spur version information" }),
    ).toBeVisible();
  });

  test("status popover lists healthy GitHub and GitLab rows, no last request line", async ({
    page,
  }) => {
    await mockSessions(page, []);
    await page.unroute("/api/github-status");
    await mockGitHubStatus(page, {
      ok: true,
      requestedAt: "2026-04-28T10:00:00.000Z",
      configured: true,
    });
    await page.unroute("/api/gitlab-status");
    await mockGitLabStatus(page, {
      ok: true,
      requestedAt: "2026-04-28T10:00:00.000Z",
      configured: true,
    });
    await page.goto("/");

    const status = page.getByRole("button", { name: /^Show aggregated system status/ });
    await status.click();
    await page.mouse.move(1200, 40);
    const popover = page.getByRole("dialog", { name: "System status" });
    await expect(popover.getByLabel("GitHub connection healthy")).toHaveText("Healthy");
    await expect(popover.getByLabel("GitLab connection healthy")).toHaveText("Healthy");
    await expect(popover).not.toContainText(/Last request/);

    await status.click();
    await expect(popover).toBeHidden();
  });

  test("footer bar has no GitHub, GitLab, cron, usage, theme or accounts buttons", async ({
    page,
  }) => {
    await mockSessions(page, []);
    await page.goto("/");

    const footer = page.locator("footer");
    await expect(footer.getByRole("button")).toHaveCount(4);
    for (const name of [/GitHub connection/, /GitLab connection/, /^Cron jobs$/, /^Theme$/]) {
      await expect(footer.getByRole("button", { name })).toHaveCount(0);
    }
    await expect(footer.getByRole("button", { name: "Manage agent accounts" })).toHaveCount(0);
  });

  test("footer shows the GitHub error text in a tooltip when the health check fails", async ({
    page,
  }) => {
    await mockSessions(page, []);
    await page.unroute("/api/github-status");
    await mockGitHubStatus(page, {
      ok: false,
      error: "GitHub API 503",
      requestedAt: "2026-04-28T10:00:00.000Z",
      configured: true,
    });
    await page.goto("/");

    const status = page.getByRole("button", { name: /^Show aggregated system status/ });
    await expect(status).toHaveAttribute("data-status", "error");
    await status.click();
    await expect(page.getByLabel("GitHub connection error")).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "GitHub API 503" })).toBeVisible();
  });

  test("footer shows auth and unavailable GitHub errors in a tooltip from mocked responses", async ({
    page,
  }) => {
    await mockSessions(page, [
      makeWorkingSession({
        id: "github-pr-session",
        slots: {
          links: [{ label: "github-pr", url: "https://github.com/acme/repo/pull/1" }],
        },
      }),
    ]);
    await page.unroute("/api/github-status");
    await mockGitHubStatus(page, {
      ok: false,
      error: "GitHub auth unavailable",
      requestedAt: null,
      configured: false,
    });
    await page.goto("/");

    const status = page.getByRole("button", { name: /^Show aggregated system status/ });
    await status.click();
    await expect(page.getByLabel("GitHub connection error")).toBeVisible();
    await expect(page.getByText("GitHub auth unavailable")).toBeVisible();

    await page.unroute("/api/github-status");
    await mockGitHubStatus(page, { error: "ignored" }, { status: 503 });
    await page.reload();

    await status.click();
    await expect(page.getByText("GitHub status unavailable (503)")).toBeVisible();
  });

  test("footer shows aggregated healthy tooltip with daemon and resource details", async ({
    page,
  }) => {
    await mockSessions(page, []);
    await page.route("/api/runtime/resources", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          available: true,
          daemonAlive: true,
          cpuPercent: 21,
          memoryPercent: 43,
          diskPercent: 65,
        }),
      });
    });
    await page.goto("/");

    const onlineButton = page.getByRole("button", { name: "Show aggregated system status" });
    await expect(onlineButton).toBeVisible();
    await expect(onlineButton).toHaveAttribute("data-status", "ready");
    await expect(onlineButton.locator("svg")).toBeVisible();
    await onlineButton.click();

    await expect(page.getByText("System")).toBeVisible();
    await expect(page.getByLabel("Daemon online healthy")).toBeVisible();
    await expect(page.getByLabel("CPU 21% healthy")).toBeVisible();
    await expect(page.getByLabel("RAM 43% healthy")).toBeVisible();
    await expect(page.getByLabel("HDD 65% healthy")).toBeVisible();
  });

  test("footer keeps system metrics inside the tooltip when runtime resources are unavailable", async ({
    page,
  }) => {
    await mockSessions(page, []);
    await page.goto("/");

    const footer = page.locator("footer");
    await expect(footer).not.toContainText(/CPU \d+%/);
    await expect(footer).not.toContainText(/RAM \d+%/);
    await expect(footer).not.toContainText(/DISK \d+%/);

    await page.getByRole("button", { name: "Show aggregated system status" }).click();
    await expect(page.getByLabel("Daemon online healthy")).toBeVisible();
    await expect(page.getByLabel("CPU unavailable unavailable")).toBeVisible();
    await expect(page.getByLabel("RAM unavailable unavailable")).toBeVisible();
    await expect(page.getByLabel("HDD unavailable unavailable")).toBeVisible();
  });

  test("footer syncs warning status text and closes the tooltip after clicking its content", async ({
    page,
  }) => {
    await mockSessions(page, []);
    await page.route("/api/runtime/resources", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          available: true,
          daemonAlive: true,
          cpuPercent: 86,
          memoryPercent: 43,
          diskPercent: 22,
        }),
      });
    });
    await page.goto("/");

    const onlineButton = page.getByRole("button", { name: "Show aggregated system status" });
    await expect(onlineButton).toHaveAttribute("data-status", "attention");
    await onlineButton.click();

    const tooltip = page.getByText("System").locator("..");
    await expect(tooltip).toContainText("Warning");
    await tooltip.click();
    await expect(page.getByText("System")).not.toBeVisible();
  });

  test("footer health tooltip still opens on hover and closes on mouse leave", async ({ page }) => {
    await mockSessions(page, []);
    await page.route("/api/runtime/resources", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          available: true,
          daemonAlive: true,
          cpuPercent: 21,
          memoryPercent: 43,
          diskPercent: 65,
        }),
      });
    });
    await page.goto("/");

    const onlineButton = page.getByRole("button", { name: "Show aggregated system status" });
    await onlineButton.hover();
    await expect(page.getByText("System")).toBeVisible();

    await page.mouse.move(0, 0);
    await expect(page.getByText("System")).not.toBeVisible();
  });

  test("footer ⋮ › Accounts opens the Claude and Codex sections", async ({ page }) => {
    await mockSessions(page, []);
    await page.route("/api/auth-accounts", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          accounts: [
            {
              id: "acc-ready-01",
              provider: "claude",
              identity: { email: "alek@x.com", organizationName: "Intelas" },
              displayName: "alek@x.com",
              createdAt: "2026-01-01T00:00:00.000Z",
              authenticated: true,
              status: "ready",
              limited: false,
              credential: "oauth",
            },
            {
              id: "abcdef1234567890",
              provider: "codex",
              displayName: "New Codex account",
              createdAt: "2026-01-01T00:00:00.000Z",
              authenticated: false,
              status: "sign_in_required",
              limited: false,
            },
          ],
          pools: {
            claude: { defaultAccountId: "acc-ready-01", defaultGeneration: 0, autoRotate: true },
          },
        }),
      });
    });
    await page.goto("/");

    const footer = page.locator("footer");
    const trigger = footer.getByRole("button", { name: /^More/ });
    await expect(
      footer.getByRole("button", { name: /Show Spur version information/ }),
    ).toBeVisible();
    await expect(trigger.locator("svg")).toBeVisible();
    await expect(page.getByTestId("more-attention-dot")).toBeVisible();

    await trigger.click();
    await page.getByRole("menuitem", { name: /Accounts/ }).click();
    const claude = page.getByTestId("auth-section-claude");
    const codex = page.getByTestId("auth-section-codex");
    await expect(claude).toContainText("Claude");
    await expect(codex).toContainText("Codex");
    await expect(claude.getByTestId("auth-account-acc-ready-01")).toContainText("alek@x.com");
    await expect(
      claude.getByTestId("auth-account-acc-ready-01").getByRole("img", { name: "In use" }),
    ).toBeVisible();
    await expect(claude.getByLabel("Auto-rotate Claude accounts")).toBeChecked();
    await expect(page.getByTestId("auth-accounts-popover")).not.toContainText(/\bready\b/i);
    await expect(codex.getByRole("button", { name: "Sign in New Codex account" })).toBeVisible();
    await expect(codex.getByLabel("Auto-rotate Codex accounts")).not.toBeChecked();
    await expect(claude.getByRole("button", { name: "+ Add Claude account" })).toBeVisible();
    await expect(page.getByTestId("auth-accounts-popover").getByRole("textbox")).toHaveCount(0);
  });

  test("adding a Codex account starts sign-in, shows the URL and code, and closes once login-status is ready", async ({
    page,
  }) => {
    await mockSessions(page, []);

    let loginStatusCalls = 0;
    const account = {
      id: "new-1",
      provider: "codex",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const signedIn = {
      ...account,
      identity: { email: "new@x.com", plan: "Plus" },
      displayName: "new@x.com",
      authenticated: true,
      status: "ready",
      limited: false,
      credential: "oauth",
    };
    let addBody: unknown = null;
    const pending = {
      accountId: "new-1",
      status: "pending",
      url: "https://auth.example.test/device",
      userCode: "ABCD-1234",
    };

    await page.route("/api/auth-accounts", (route) => {
      if (route.request().method() === "POST") {
        addBody = route.request().postDataJSON();
        void route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({ account }),
        });
        return;
      }
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ accounts: loginStatusCalls > 1 ? [signedIn] : [], pools: {} }),
      });
    });
    await page.route("/api/auth-accounts/new-1/login", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(pending),
      });
    });
    await page.route("/api/auth-accounts/new-1/login-status", (route) => {
      loginStatusCalls += 1;
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          loginStatusCalls > 1 ? { accountId: "new-1", status: "ready" } : pending,
        ),
      });
    });

    await page.goto("/");

    await page.getByRole("button", { name: /^More/ }).click();
    await page.getByRole("menuitem", { name: /Accounts/ }).click();
    await page.getByTestId("add-account-codex").click();

    const loginDialog = page.getByRole("dialog", { name: "Add Codex account" });
    await expect(loginDialog).toBeVisible();
    expect(addBody).toEqual({ provider: "codex" });
    // The picker opens first; nothing starts until a method is chosen.
    await expect(loginDialog.getByRole("radio", { name: /Device code/ })).toBeChecked();
    await loginDialog.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(loginDialog.getByTestId("auth-login-url")).toHaveAttribute(
      "href",
      "https://auth.example.test/device",
    );
    await expect(loginDialog.getByTestId("auth-login-user-code")).toHaveText("ABCD-1234");

    // Polling login-status (every 3s) flips to ready: verified shows, then the dialog closes.
    await expect(loginDialog.getByText("Signed in as new@x.com · Plus")).toBeVisible({
      timeout: 10_000,
    });
    await expect(loginDialog).toBeHidden({ timeout: 10_000 });
  });
});

test.describe("D6c: Footer touch tooltip dismissal", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test.beforeEach(async ({ page }) => {
    await mockSessions(page, []);
    await page.route("/api/runtime/resources", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          available: true,
          daemonAlive: true,
          cpuPercent: 86,
          memoryPercent: 43,
          diskPercent: 22,
        }),
      });
    });
    await page.goto("/");
  });

  test("touch tap on tooltip content closes it", async ({ page }) => {
    await page.getByRole("button", { name: "Show aggregated system status" }).tap();
    const tooltip = page.getByText("System").locator("..");
    await expect(tooltip).toContainText("Warning");
    await tooltip.tap();
    await expect(page.getByText("System")).not.toBeVisible();
  });

  test("the status surface is a bottom sheet; a scrim tap outside closes it", async ({ page }) => {
    await page.getByRole("button", { name: "Show aggregated system status" }).tap();
    const sheet = page.getByRole("dialog", { name: "System status" });
    await expect(sheet).toHaveAttribute("aria-modal", "true");
    await expect(page.getByText("System")).toBeVisible();
    // The scrim covers the page: tapping where the filter sits lands on it.
    await page.touchscreen.tap(195, 120);
    await expect(sheet).toBeHidden();
  });

  test("the sheet X closes the status sheet", async ({ page }) => {
    await page.getByRole("button", { name: "Show aggregated system status" }).tap();
    const sheet = page.getByRole("dialog", { name: "System status" });
    await sheet.getByRole("button", { name: "Close status" }).tap();
    await expect(sheet).toBeHidden();
  });

  test("GitHub and GitLab rows show in the status sheet", async ({ page }) => {
    await page.unroute("/api/github-status");
    await mockGitHubStatus(page, {
      ok: true,
      requestedAt: "2026-04-28T10:00:00.000Z",
      configured: true,
    });
    await page.unroute("/api/gitlab-status");
    await mockGitLabStatus(page, {
      ok: true,
      requestedAt: "2026-04-28T10:00:00.000Z",
      configured: true,
    });
    await page.reload();

    await page.getByRole("button", { name: "Show aggregated system status" }).tap();
    const sheet = page.getByRole("dialog", { name: "System status" });
    await expect(sheet.getByLabel("GitHub connection healthy")).toBeVisible();
    await expect(sheet.getByLabel("GitLab connection healthy")).toBeVisible();
    await expect(sheet).not.toContainText(/Last request/);
  });
});

// D7: Spawn modal
test.describe("D7: Spawn modal", () => {
  test("clicking Spawn Session button opens modal", async ({ page }) => {
    await mockSessions(
      page,
      [makeWorkingSession({ id: "spawn-test-1", project: "my-project" })],
      [{ id: "my-project", name: "my-project" }],
    );
    await page.goto("/");

    await page.getByRole("button", { name: /spawn session/i }).click();
    await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();
  });

  test("modal exposes project, agent, branch, plan and auto-close controls", async ({ page }) => {
    await mockSessions(
      page,
      [makeWorkingSession({ id: "spawn-fields-1", project: "my-project" })],
      [{ id: "my-project", name: "my-project" }],
    );
    await page.goto("/");

    await page.getByRole("button", { name: /spawn session/i }).click();

    await page.getByRole("button", { name: "Spawn project", exact: true }).click();
    const projects = page.getByRole("dialog", { name: "Projects", exact: true });
    await expect(projects.getByRole("button", { name: /select project/i })).toHaveCount(0);
    await expect(projects.getByRole("button", { name: "my-project", exact: true })).toBeVisible();
    await closeSpawnPanel(page, projects);

    const models = await openSpawnModelMenu(page);
    await models.getByRole("button", { name: "Agent and account", exact: true }).click();
    const accounts = models.getByRole("menu", { name: "Agent and account choices", exact: true });
    for (const agent of ["Claude", "Codex"]) {
      await expect(
        accounts.getByRole("group", { name: agent, exact: true }).getByRole("menuitemradio", {
          name: `${agent} Auto`,
        }),
      ).toBeVisible();
    }
    for (const agent of ["Cursor", "OpenCode"]) {
      await expect(
        accounts.getByRole("menuitemradio", { name: `${agent} No accounts`, exact: true }),
      ).toBeVisible();
    }
    await closeSpawnPanel(page, models);

    const options = await openSpawnOptions(page);
    await expect(options.getByLabel("branch name")).toBeVisible();
    await expect(options.getByRole("checkbox", { name: "Plan" })).toBeVisible();
    await expect(options.getByRole("checkbox", { name: "Auto-close session" })).toBeVisible();
  });

  test("OpenCode selection exposes its discovered models", async ({ page }) => {
    await openSpawnModal(page);

    const models = await chooseSpawnAgent(page, "opencode");
    await expect(page.getByRole("button", { name: "Spawn agent", exact: true })).toContainText(
      "OpenAI GPT-5",
    );
    await expect(
      models.getByRole("menuitemradio", { name: /^OpenAI GPT-5\b/ }).getByTitle("openai/gpt-5"),
    ).toBeVisible();
  });

  test("plan toggle stays hint-free for codex", async ({ page }) => {
    await openSpawnModal(page);

    const options = await openSpawnOptions(page);
    await expect(options.getByRole("checkbox", { name: "Plan" })).toBeVisible();
    await expect(options.getByText(/codex does not enter a native plan mode/i)).toHaveCount(0);
    await closeSpawnPanel(page, options);
    const models = await chooseSpawnAgent(page, "codex");
    await closeSpawnPanel(page, models);
    await openSpawnOptions(page);
    await expect(options.getByRole("checkbox", { name: "Plan" })).toBeVisible();
    await expect(options.getByText(/codex does not enter a native plan mode/i)).toHaveCount(0);
  });

  test("modal has Spawn button", async ({ page }) => {
    await mockSessions(
      page,
      [makeWorkingSession({ id: "spawn-btn-1", project: "my-project" })],
      [{ id: "my-project", name: "my-project" }],
    );
    await page.goto("/");

    await page.getByRole("button", { name: /spawn session/i }).click();
    await expect(page.getByRole("button", { name: /^spawn$/i })).toBeVisible();
  });

  test("modal restores a saved prompt from history", async ({ page }) => {
    await page.route("**/api/preflight", (route) => route.fulfill({ json: { branch: null } }));
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "spur:input-history:spawn-prompt",
        JSON.stringify([
          {
            value: "Re-run the flaky deploy",
            savedAt: "2026-04-17T12:34:56.000Z",
          },
        ]),
      );
    });
    await mockSessions(
      page,
      [makeWorkingSession({ id: "spawn-history-1", project: "my-project" })],
      [{ id: "my-project", name: "my-project" }],
    );
    await page.goto("/");

    await page.getByRole("button", { name: /spawn session/i }).click();
    await expect(page.getByText(/^History$/)).toHaveCount(0);
    await page.getByRole("button", { name: /^history$/i }).click();

    await expect(page.getByText("2026-04-17 12:34 UTC")).toBeVisible();
    await page.getByRole("button", { name: /re-run the flaky deploy/i }).click();
    await expect(spawnPrompt(page)).toHaveValue("Re-run the flaky deploy");
  });

  test("typing slash inserts a suggested command into the spawn prompt", async ({ page }) => {
    await page.route("**/api/preflight", (route) => route.fulfill({ json: { branch: null } }));
    await mockSessions(
      page,
      [makeWorkingSession({ id: "spawn-slash-1", project: "my-project" })],
      [{ id: "my-project", name: "my-project" }],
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
              detail: "Compact the chat",
              source: "built-in",
              kind: "command",
            },
            {
              id: "review",
              label: "/review",
              insertText: "/review",
              detail: "Review the current diff",
              source: "project",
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
    await chooseSpawnProject(page, "my-project");
    const prompt = spawnPrompt(page);
    await prompt.fill("/");
    const suggestions = page.getByRole("listbox", { name: "Slash suggestions", exact: true });
    const commands = suggestions.getByRole("group", { name: "Commands", exact: true });
    const favorites = suggestions.getByRole("group", { name: "Favorites", exact: true });
    await expect(suggestions.getByRole("option")).toHaveCount(2);
    await expect(commands.getByRole("option").first()).toHaveAccessibleName("/compact");
    await expect(commands.getByRole("option").last()).toHaveAccessibleName("/review");
    await expect(favorites).toHaveCount(0);
    await commands.getByRole("option", { name: "/review", exact: true }).hover();
    await commands.getByRole("button", { name: "Add favorite /review", exact: true }).click();
    await expect(suggestions.getByRole("option")).toHaveCount(2);
    await expect(suggestions.getByRole("option").first()).toHaveAccessibleName("/review");
    await expect(suggestions.getByRole("option").last()).toHaveAccessibleName("/compact");
    await expect(favorites.getByRole("option", { name: "/review", exact: true })).toBeVisible();
    await commands.getByRole("option", { name: "/compact", exact: true }).click();

    await expect(prompt).toHaveValue("/compact ");
  });

  test("without projects the chooser is disabled and Spawn is unavailable", async ({ page }) => {
    await mockSessions(page, [], []);
    await page.goto("/");

    await page.getByRole("button", { name: /spawn session/i }).click();

    const dialog = page.getByRole("dialog", { name: "Spawn Session", exact: true });
    await expect(dialog.getByRole("button", { name: "Spawn project", exact: true })).toBeDisabled();
    await expect(dialog.getByText("No projects configured yet.", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Spawn", exact: true })).toHaveCount(0);
  });

  test("clicking outside backdrop closes modal", async ({ page }) => {
    await mockSessions(
      page,
      [makeWorkingSession({ id: "spawn-backdrop-1", project: "my-project" })],
      [{ id: "my-project", name: "my-project" }],
    );
    await page.goto("/");

    await page.getByRole("button", { name: /spawn session/i }).click();
    await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();

    // Click the backdrop (fixed overlay behind the modal)
    await page.mouse.click(10, 10);
    await expect(page.getByRole("heading", { name: /spawn session/i })).not.toBeVisible();
  });

  test("Close button closes modal", async ({ page }) => {
    await mockSessions(
      page,
      [makeWorkingSession({ id: "spawn-close-1", project: "my-project" })],
      [{ id: "my-project", name: "my-project" }],
    );
    await page.goto("/");

    await page.getByRole("button", { name: /spawn session/i }).click();
    await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();

    // The Close button
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByRole("heading", { name: /spawn session/i })).not.toBeVisible();
  });

  test("Enter in textarea creates newline not submit", async ({ page }) => {
    await page.route("**/api/preflight", (route) => route.fulfill({ json: { branch: null } }));
    await mockSessions(
      page,
      [makeWorkingSession({ id: "spawn-enter-1", project: "my-project" })],
      [{ id: "my-project", name: "my-project" }],
    );
    await page.goto("/");

    await page.getByRole("button", { name: /spawn session/i }).click();

    const textarea = spawnPrompt(page);
    await textarea.fill("first line");
    await textarea.press("Enter");
    await textarea.type("second line");

    const value = await textarea.inputValue();
    expect(value).toContain("\n");
    // Modal still open
    await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();
  });

  test("spawn prompt clear button resets the textarea", async ({ page }) => {
    await page.route("**/api/preflight", (route) => route.fulfill({ json: { branch: null } }));
    await mockSessions(
      page,
      [makeWorkingSession({ id: "spawn-clear-1", project: "my-project" })],
      [{ id: "my-project", name: "my-project" }],
    );
    await page.goto("/");

    await page.getByRole("button", { name: /spawn session/i }).click();
    await chooseSpawnProject(page, "my-project");
    const textarea = spawnPrompt(page);
    await textarea.fill("Prompt to clear");
    await page.getByRole("button", { name: "Clear spawn prompt" }).click();

    await expect(textarea).toHaveValue("");
    await expect(textarea).toBeFocused();
  });

  test("Cmd+Enter in textarea submits spawn request", async ({ page }) => {
    await mockSessions(
      page,
      [makeWorkingSession({ id: "spawn-ctrlenter-1", project: "my-project" })],
      [{ id: "my-project", name: "my-project" }],
    );

    // Mock spawn endpoint
    await page.route("**/api/spawn", (route) => {
      void route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(
          makeWorkingSession({
            id: "new-session-id",
            project: "my-project",
            prompt: "Test prompt for ctrl enter",
            status: "spawning",
            state: "working",
            runtimeAlive: false,
            workspaceExists: false,
            worktreePath: "/tmp/worktrees/new-session-id",
          }),
        ),
      });
    });
    // Mock preflight
    await page.route("**/api/preflight", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ branch: "feature/test-branch" }),
      });
    });

    await page.goto("/");
    await page.getByRole("button", { name: /spawn session/i }).click();

    await chooseSpawnProject(page, "my-project");

    const textarea = spawnPrompt(page);
    await textarea.fill("Test prompt for cmd enter");
    await expect(page.getByRole("button", { name: "Spawn", exact: true })).toBeEnabled();
    const request = page.waitForRequest("**/api/spawn");
    await textarea.press("Meta+Enter");
    expect((await request).postDataJSON()).toMatchObject({
      projectId: "my-project",
      prompt: "Test prompt for cmd enter",
    });

    // Modal should close after spawn
    await expect(page.getByRole("heading", { name: /spawn session/i })).not.toBeVisible({
      timeout: 5000,
    });
  });

  test("spawn modal shows the voice shortcut hint when voice is available", async ({ page }) => {
    await mockSessions(
      page,
      [makeWorkingSession({ id: "spawn-voice-hint-1", project: "my-project" })],
      [{ id: "my-project", name: "my-project" }],
    );
    await page.route("**/api/runtime/voice", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ available: true, modelPath: "/models/ggml-base.en.bin" }),
      });
    });

    await page.goto("/");
    await page.getByRole("button", { name: /spawn session/i }).click();
    await chooseSpawnProject(page, "my-project");

    await page.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();
    const shortcuts = page.getByRole("dialog", { name: "Keyboard shortcuts", exact: true });
    await expect(shortcuts.getByText("Dictate", { exact: true })).toBeVisible();
    await expect(shortcuts.getByText("⌘ + .", { exact: true })).toBeVisible();
  });

  test("spawn ack failure keeps modal open and preserves prompt", async ({ page }) => {
    await page.route("**/api/preflight", (route) => route.fulfill({ json: { branch: null } }));
    await mockSessions(
      page,
      [makeWorkingSession({ id: "spawn-fail-1", project: "my-project" })],
      [{ id: "my-project", name: "my-project" }],
    );

    await page.route("**/api/spawn", (route) => {
      void route.fulfill({
        status: 502,
        contentType: "application/json",
        body: JSON.stringify({ error: "Daemon down" }),
      });
    });

    await page.goto("/");
    await page.getByRole("button", { name: /spawn session/i }).click();
    await chooseSpawnProject(page, "my-project");

    const textarea = spawnPrompt(page);
    await textarea.fill("Keep me");
    await page.getByRole("button", { name: /^spawn$/i }).click();

    await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();
    await expect(textarea).toHaveValue("Keep me");
    await expect(page.getByRole("dialog").getByRole("alert")).toHaveText(/Daemon down/i);
  });

  test("spawn prompt accepts image attachments and forwards them in the request body", async ({
    page,
  }) => {
    await page.route("**/api/preflight", (route) =>
      route.fulfill({ status: 200, json: { branch: null } }),
    );
    let requestBody: Record<string, unknown> | null = null;
    await mockSessions(
      page,
      [makeWorkingSession({ id: "spawn-image-1", project: "my-project" })],
      [{ id: "my-project", name: "my-project" }],
    );

    await page.route("**/api/spawn", async (route) => {
      requestBody = (route.request().postDataJSON() as Record<string, unknown>) ?? null;
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(
          makeSpawningSession({
            id: "spawn-image-ack-1",
            project: "my-project",
            prompt: "Prompt with image",
          }),
        ),
      });
    });

    await page.goto("/");
    await page.getByRole("button", { name: /spawn session/i }).click();
    await expect(page.getByRole("button", { name: "Attach file" })).toBeVisible();
    await chooseSpawnProject(page, "my-project");
    const textarea = spawnPrompt(page);
    await textarea.fill("Prompt with image");
    const dataTransfer = await page.evaluateHandle(() => {
      const dt = new DataTransfer();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 16;
      const bytes = Uint8Array.from(atob(canvas.toDataURL("image/png").split(",")[1]), (c) =>
        c.charCodeAt(0),
      );
      dt.items.add(new File([bytes], "spawn.png", { type: "image/png" }));
      return dt;
    });
    await textarea.dispatchEvent("drop", { dataTransfer });

    await expect(page.getByRole("button", { name: "Remove spawn.png", exact: true })).toBeVisible({
      timeout: 5000,
    });
    await page.getByRole("button", { name: /^spawn$/i }).click();

    await expect(page.getByRole("heading", { name: /spawn session/i })).not.toBeVisible({
      timeout: 5000,
    });
    expect(requestBody).toMatchObject({
      projectId: "my-project",
      prompt: "Prompt with image",
      attachments: [{ name: "spawn.png", data: expect.any(String) }],
    });
  });

  test.describe("spawn photo preparation", () => {
    type ReadGate = Window & { finishPhotoReads: (fail?: boolean) => void; photoReadCount: number };

    async function prepare(page: Page) {
      await page.route("**/api/preflight", (route) =>
        route.fulfill({ status: 200, json: { branch: "feature/photo-test" } }),
      );
      await mockSessions(
        page,
        [makeWorkingSession({ id: "photo-1", project: "my-project" })],
        DEFAULT_PROJECTS,
      );
      await page.goto("/");
      await page.getByRole("button", { name: /spawn session/i }).click();
      await chooseSpawnProject(page, "my-project");
      await expect(page.getByRole("button", { name: /^spawn$/i })).toBeEnabled();
    }

    async function gateReads(page: Page) {
      await page.evaluate(() => {
        const original = FileReader.prototype.readAsDataURL;
        const callbacks: Array<(fail: boolean) => void> = [];
        const state = window as ReadGate;
        state.photoReadCount = 0;
        FileReader.prototype.readAsDataURL = function (blob: Blob) {
          state.photoReadCount += 1;
          callbacks.push((fail) => {
            if (fail) this.dispatchEvent(new ProgressEvent("error"));
            else original.call(this, blob);
          });
        };
        state.finishPhotoReads = (fail = false) => {
          FileReader.prototype.readAsDataURL = original;
          callbacks.splice(0).forEach((callback) => callback(fail));
        };
      });
    }

    async function addPhoto(page: Page, gesture: "paste" | "drop", name = "photo.png") {
      await spawnPrompt(page).evaluate(
        (textarea, options) => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 16;
          const bytes = Uint8Array.from(atob(canvas.toDataURL("image/png").split(",")[1]), (c) =>
            c.charCodeAt(0),
          );
          const transfer = new DataTransfer();
          transfer.items.add(new File([bytes], options.name, { type: "image/png" }));
          textarea.dispatchEvent(
            options.gesture === "paste"
              ? new ClipboardEvent("paste", { bubbles: true, clipboardData: transfer })
              : new DragEvent("drop", { bubbles: true, dataTransfer: transfer }),
          );
        },
        { gesture, name },
      );
    }

    for (const gesture of ["paste", "drop"] as const) {
      test(`pending ${gesture} photo blocks spawn and shortcut until real reader resolves`, async ({
        page,
      }) => {
        const requests: Record<string, unknown>[] = [];
        await page.route("**/api/spawn", async (route) => {
          requests.push(route.request().postDataJSON() as Record<string, unknown>);
          await route.fulfill({
            status: 201,
            json: makeSpawningSession({ id: "photo-ack", project: "my-project" }),
          });
        });
        await prepare(page);
        await gateReads(page);
        await addPhoto(page, gesture);
        const spawn = page.getByRole("button", { name: /^spawn$/i });
        await expect(spawn).toBeDisabled();
        await spawnPrompt(page).press("ControlOrMeta+Enter");
        expect(requests).toHaveLength(0);
        await expect.poll(() => page.evaluate(() => (window as ReadGate).photoReadCount)).toBe(1);
        await page.evaluate(() => (window as ReadGate).finishPhotoReads());
        await expect(page.getByRole("button", { name: "Remove photo.png" })).toBeVisible();
        await expect(spawn).toBeEnabled();
        await spawn.click();
        await expect.poll(() => requests.length).toBe(1);
        expect(requests[0]).toMatchObject({
          attachments: [{ name: "photo.png", data: expect.any(String) }],
        });
      });
    }

    for (const width of [780, 390]) {
      test(`in-flight spawn ignores close attempts and retains late failure at ${width}px`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 844 });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const requests: Record<string, unknown>[] = [];
        await page.route("**/api/spawn", async (route) => {
          requests.push(route.request().postDataJSON() as Record<string, unknown>);
          if (requests.length === 1) await gate;
          await route.fulfill({ status: 502, json: { error: "Late spawn failure" } });
        });
        await prepare(page);
        await spawnPrompt(page).fill("Keep photo");
        await addPhoto(page, "drop", "ready.png");
        const dialog = page.getByRole("dialog", { name: "Spawn Session", exact: true });
        await expect(dialog.getByRole("button", { name: "Remove ready.png" })).toBeVisible();
        await dialog.getByRole("button", { name: /^spawn$/i }).click();
        await expect.poll(() => requests.length).toBe(1);
        const close = dialog.getByRole("button", { name: "Close", exact: true });
        await expect(close).toBeDisabled();
        await close.dispatchEvent("click");
        await dialog.dispatchEvent("click");
        await page.keyboard.press("Escape");
        await expect(dialog).toBeVisible();
        await expect(spawnPrompt(page)).toHaveValue("Keep photo");
        await expect(dialog.getByRole("button", { name: "Remove ready.png" })).toBeVisible();
        release();
        const alert = dialog.getByRole("alert");
        await expect(alert).toHaveText("Late spawn failure");
        expect(
          await alert.getByText("Late spawn failure", { exact: true }).evaluate((element) => {
            const box = element.getBoundingClientRect();
            return element.contains(
              document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
            );
          }),
        ).toBe(true);
        await expect(close).toBeEnabled();
        await expect(dialog.getByRole("button", { name: /^spawn$/i })).toBeEnabled();
        await expect(spawnPrompt(page)).toHaveValue("Keep photo");
        await expect(dialog.getByRole("button", { name: "Remove ready.png" })).toBeVisible();
        await dialog.getByRole("button", { name: "Dismiss spawn error" }).click();
        await expect(alert).toHaveCount(0);
        await dialog.getByRole("button", { name: /^spawn$/i }).click();
        await expect(alert).toHaveText("Late spawn failure");
        expect(requests[1]).toMatchObject({
          prompt: "Keep photo",
          attachments: [{ name: "ready.png" }],
        });
        await close.click();
        await expect(dialog).toHaveCount(0);
      });
    }

    test("in-flight spawn success still closes and resets the modal", async ({ page }) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/api/spawn", async (route) => {
        await gate;
        await route.fulfill({
          status: 201,
          json: makeSpawningSession({ id: "photo-success", project: "my-project" }),
        });
      });
      await prepare(page);
      await spawnPrompt(page).fill("Clear photo");
      await addPhoto(page, "paste", "ready.png");
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("button", { name: "Remove ready.png" })).toBeVisible();
      await dialog.getByRole("button", { name: /^spawn$/i }).click();
      await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeVisible();
      release();
      await expect(dialog).toHaveCount(0);
      await page.getByRole("button", { name: /spawn session/i }).click();
      await expect(spawnPrompt(page)).toHaveValue("");
      await expect(page.getByRole("button", { name: "Remove ready.png" })).toHaveCount(0);
    });

    test("closed modal ignores stale photo reads", async ({ page }) => {
      await prepare(page);
      await gateReads(page);
      await addPhoto(page, "paste", "obsolete.png");
      await expect.poll(() => page.evaluate(() => (window as ReadGate).photoReadCount)).toBe(1);
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await page.getByRole("button", { name: /spawn session/i }).click();
      await page.evaluate(() => (window as ReadGate).finishPhotoReads());
      await addPhoto(page, "drop", "current.png");
      await expect(page.getByRole("button", { name: "Remove current.png" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Remove obsolete.png" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: /^spawn$/i })).toBeEnabled();
    });

    test("photo read failure and spawn failure retain ready selection for retry", async ({
      page,
    }) => {
      const requests: Record<string, unknown>[] = [];
      await page.route("**/api/spawn", async (route) => {
        requests.push(route.request().postDataJSON() as Record<string, unknown>);
        await route.fulfill(
          requests.length === 1
            ? { status: 502, json: { error: "Injected spawn failure" } }
            : {
                status: 201,
                json: makeSpawningSession({ id: "photo-retry", project: "my-project" }),
              },
        );
      });
      await prepare(page);
      await spawnPrompt(page).fill("Keep photo");
      await addPhoto(page, "drop", "ready.png");
      await expect(page.getByRole("button", { name: "Remove ready.png" })).toBeVisible();
      await gateReads(page);
      await addPhoto(page, "paste", "broken.png");
      await expect.poll(() => page.evaluate(() => (window as ReadGate).photoReadCount)).toBe(1);
      await page.evaluate(() => (window as ReadGate).finishPhotoReads(true));
      await expect(page.getByRole("dialog").getByRole("alert")).toHaveText(/Failed to read/);
      await expect(page.getByRole("button", { name: "Remove ready.png" })).toBeVisible();
      await page.getByRole("button", { name: /^spawn$/i }).click();
      await expect(page.getByRole("dialog").getByRole("alert")).toHaveText(
        "Injected spawn failure",
      );
      await expect(spawnPrompt(page)).toHaveValue("Keep photo");
      await page.getByRole("button", { name: /^spawn$/i }).click();
      await expect.poll(() => requests.length).toBe(2);
      expect(requests[1]).toMatchObject({
        prompt: "Keep photo",
        attachments: [{ name: "ready.png" }],
      });
    });

    test("photo picker permits removal and same-file reselection with repeated additions", async ({
      page,
    }) => {
      const requests: Record<string, unknown>[] = [];
      await page.route("**/api/spawn", async (route) => {
        requests.push(route.request().postDataJSON() as Record<string, unknown>);
        await route.fulfill({
          status: 201,
          json: makeSpawningSession({ id: "photo-picker", project: "my-project" }),
        });
      });
      await prepare(page);
      const data = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 16;
        return canvas.toDataURL("image/png").split(",")[1];
      });
      const file = {
        name: "picker.png",
        mimeType: "image/png",
        buffer: Buffer.from(data, "base64"),
      };
      const input = page.getByRole("dialog").locator('input[type="file"]');
      await input.setInputFiles(file);
      await expect(page.getByRole("button", { name: "Remove picker.png" })).toBeVisible();
      await page.getByRole("button", { name: "Remove picker.png" }).click();
      await input.setInputFiles(file);
      await expect(page.getByRole("button", { name: "Remove picker.png" })).toBeVisible();
      await addPhoto(page, "paste", "second.png");
      await expect(page.getByRole("button", { name: "Remove second.png" })).toBeVisible();
      await page.getByRole("button", { name: /^spawn$/i }).click();
      await expect.poll(() => requests.length).toBe(1);
      expect(requests[0]).toMatchObject({
        attachments: [{ name: "picker.png" }, { name: "second.png" }],
      });
    });

    for (const viewport of [
      { width: 780, height: 493 },
      { width: 390, height: 844 },
    ]) {
      test(`photo read and limit errors receive pointer events inside dialog at ${viewport.width}px`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        await prepare(page);
        await gateReads(page);
        await addPhoto(page, "paste");
        await expect.poll(() => page.evaluate(() => (window as ReadGate).photoReadCount)).toBe(1);
        await page.evaluate(() => (window as ReadGate).finishPhotoReads(true));
        const dialog = page.getByRole("dialog", { name: "Spawn Session", exact: true });
        const alert = dialog.getByRole("alert");
        await expect(alert).toHaveText(/Failed to read attachment/);
        const textReceivesPointer = (message: RegExp) =>
          alert.getByText(message).evaluate((element) => {
            const box = element.getBoundingClientRect();
            return element.contains(
              document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
            );
          });
        expect(await textReceivesPointer(/Failed to read attachment/)).toBe(true);
        await dialog.getByRole("button", { name: "Dismiss spawn error" }).click();
        await expect(alert).toHaveCount(0);
        const data = await page.evaluate(() => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 16;
          return canvas.toDataURL("image/png").split(",")[1];
        });
        const attach = dialog.getByRole("button", { name: "Attach file", exact: true });
        const fileChooser = page.waitForEvent("filechooser");
        await attach.click();
        if (viewport.width === 390) {
          await page
            .getByRole("dialog", { name: "Attach", exact: true })
            .getByRole("button", { name: "Photo library", exact: true })
            .click();
        }
        await (
          await fileChooser
        ).setFiles(
          Array.from({ length: MAX_ATTACHMENT_COUNT + 1 }, (_, index) => ({
            name: `limit-${index}.png`,
            mimeType: "image/png",
            buffer: Buffer.from(data, "base64"),
          })),
        );
        await expect(alert).toHaveText(/Too many attachments/);
        expect(await textReceivesPointer(/Too many attachments/)).toBe(true);
        await dialog.getByRole("button", { name: "Dismiss spawn error" }).click();
        await expect(alert).toHaveCount(0);
        await expect(dialog.getByRole("button", { name: /^spawn$/i })).toBeEnabled();
      });
    }
  });
});

// D7b: Silent branch preflight
test.describe("D7b: Silent branch preflight", () => {
  test("keeps paid usage visible after failed previews", async ({ page }, testInfo) => {
    await mockSessions(page, [], [{ id: "my-project", name: "my-project" }]);
    const batchIds: string[] = [];
    let finishFirstPreview: (() => void) | undefined;
    const firstPreviewPending = new Promise<void>((resolve) => {
      finishFirstPreview = resolve;
    });
    const capture = async (name: string) => {
      const artifacts = process.env.SPUR_SESSION_ARTIFACTS_DIR;
      if (artifacts) mkdirSync(join(artifacts, "token-ui"), { recursive: true });
      await page.screenshot({
        path: artifacts ? join(artifacts, "token-ui", name) : testInfo.outputPath(name),
      });
    };
    await page.route("**/api/preflight", async (route) => {
      const body = route.request().postDataJSON() as { preflightBatchId: string };
      batchIds.push(body.preflightBatchId);
      if (batchIds.length === 1) await firstPreviewPending;
      const unknown = batchIds.length > 1;
      await route.fulfill({
        status: unknown ? 409 : 500,
        contentType: "application/json",
        body: JSON.stringify({
          error: unknown ? "Pre-flight token usage is unknown" : "Provider failed after output",
          preflightBatchId: body.preflightBatchId,
          preflightTokenUsageView: unknown
            ? {
                status: "unknown",
                attemptCount: 2,
                unknownAttemptCount: 1,
                providerIterationCount: 1,
              }
            : {
                status: "measured",
                attemptCount: 1,
                unknownAttemptCount: 0,
                providerIterationCount: 1,
                byProvider: { codex: { totalTokens: 12 } },
                inputTokens: 10,
                outputTokens: 2,
                totalTokens: 12,
              },
        }),
      });
    });
    await page.goto("/");
    await page.getByRole("button", { name: /spawn session/i }).click();
    await chooseSpawnProject(page, "my-project");
    const prompt = spawnPrompt(page);
    await prompt.fill("First paid preview");
    const options = await openSpawnOptions(page);
    await expect.poll(() => batchIds.length).toBe(1);
    await expect(
      options.getByRole("status").filter({ hasText: "Checking branch preview" }),
    ).toBeVisible();
    await capture("preflight-preview-loading.png");
    finishFirstPreview?.();
    await expect(options.getByText("Pre-flight tokens: 12")).toBeVisible();
    await expect(
      options
        .getByRole("status")
        .filter({ hasText: "No branch preview. Token usage may still count." }),
    ).toBeVisible();
    await expect(page.getByText("Provider failed after output")).toHaveCount(0);
    await capture("preflight-preview-error-measured.png");
    await closeSpawnPanel(page, options);
    await prompt.fill("Second paid preview");
    await openSpawnOptions(page);
    await expect(options.getByText("Pre-flight tokens: unavailable")).toBeVisible();
    await expect(
      options
        .getByRole("status")
        .filter({ hasText: "No branch preview. Token usage may still count." }),
    ).toBeVisible();
    expect(batchIds).toHaveLength(2);
    expect(batchIds[1]).toBe(batchIds[0]);
    await capture("preflight-preview-failed.png");
  });

  test("keeps one paid batch through measured and superseded previews", async ({ page }) => {
    await mockSessions(page, [], [{ id: "my-project", name: "my-project" }]);
    let allocations = 0;
    const allocatedId = "20000000-0000-4000-8000-000000000001";
    await page.route("**/api/projects/my-project/preflight-batches", async (route) => {
      allocations += 1;
      expect(route.request().postData()).toBeNull();
      await route.fulfill({ json: { preflightBatchId: allocatedId } });
    });
    const batchIds: string[] = [];
    let firstRequest: (() => void) | undefined;
    const firstPending = new Promise<void>((resolve) => {
      firstRequest = resolve;
    });
    await page.route("**/api/preflight", async (route) => {
      const body = route.request().postDataJSON() as { preflightBatchId: string };
      batchIds.push(body.preflightBatchId);
      if (batchIds.length === 2) await firstPending;
      const replacement = batchIds.length === 4;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          branch: "feature/preview",
          preflightBatchId: replacement
            ? "30000000-0000-4000-8000-000000000001"
            : body.preflightBatchId,
          preflightTokenUsageView: {
            status: replacement ? "partial" : "measured",
            attemptCount: replacement ? 1 : batchIds.length,
            unknownAttemptCount: 0,
            providerIterationCount: batchIds.length,
            byProvider: {},
            inputTokens: batchIds.length,
            outputTokens: 0,
            totalTokens: batchIds.length,
          },
        }),
      });
    });
    await page.goto("/");
    await page.getByRole("button", { name: /spawn session/i }).click();
    await chooseSpawnProject(page, "my-project");
    const prompt = spawnPrompt(page);
    await prompt.fill("First preview");
    const options = await openSpawnOptions(page);
    await expect.poll(() => batchIds.length).toBe(1);
    await expect(options.getByText("Pre-flight tokens: 1", { exact: true })).toBeVisible();
    await closeSpawnPanel(page, options);
    await prompt.fill("Second preview");
    await expect.poll(() => batchIds.length).toBe(2);
    await prompt.fill("Supersede paid preview");
    firstRequest?.();
    await expect.poll(() => batchIds.length).toBe(3);
    expect(batchIds[0]).toBe(allocatedId);
    expect(batchIds[1]).toBe(batchIds[0]);
    expect(batchIds[2]).toBe(batchIds[0]);
    expect(allocations).toBe(1);
    await openSpawnOptions(page);
    await expect(options.getByText("Pre-flight tokens: 3", { exact: true })).toBeVisible();
    await closeSpawnPanel(page, options);
    await prompt.fill("Recover corrupted batch");
    await openSpawnOptions(page);
    await expect(
      options.getByText("Pre-flight tokens: 4 · partial", { exact: true }),
    ).toBeVisible();
    await closeSpawnPanel(page, options);
    let spawnedBatchId: string | undefined;
    await page.route("**/api/spawn", async (route) => {
      const body = route.request().postDataJSON() as { preflightBatchId?: string };
      spawnedBatchId = body.preflightBatchId;
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(makeSpawningSession({ id: "preview-claimed" })),
      });
    });
    await page.getByRole("button", { name: /^spawn$/i }).click();
    await expect.poll(() => spawnedBatchId).toBe("30000000-0000-4000-8000-000000000001");
  });

  test("preflight called and branch input auto-populated", async ({ page }) => {
    await mockSessions(
      page,
      [makeWorkingSession({ id: "preflight-1", project: "my-project" })],
      [{ id: "my-project", name: "my-project" }],
    );

    let preflightCalled = false;
    await page.route("**/api/preflight", (route) => {
      preflightCalled = true;
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ branch: "feature/auto-branch" }),
      });
    });

    await page.goto("/");
    await page.getByRole("button", { name: /spawn session/i }).click();

    await chooseSpawnProject(page, "my-project");
    await spawnPrompt(page).fill("A prompt that triggers preflight");
    const options = await openSpawnOptions(page);
    await expect(options.getByLabel("branch name")).toHaveValue("feature/auto-branch");
    expect(preflightCalled).toBe(true);
  });
});

// D7d: Branch name normalization
test.describe("D7d: Branch name normalization", () => {
  test("typing a name shows the normalized preview", async ({ page }) => {
    await openSpawnModal(page, [
      makeWorkingSession({ id: "branch-preview-1", project: "my-project" }),
    ]);

    await chooseSpawnProject(page, "my-project");
    const options = await openSpawnOptions(page);
    await options.getByLabel("branch name").fill("Test 2");

    await expect(options.getByText("will create Test-2", { exact: true })).toBeVisible();
  });

  test("existing local branch shows the attach hint", async ({ page }) => {
    await page.route("**/api/projects/my-project/branches/exists**", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ exists: true, remote: false, checkedOutAt: null }),
      });
    });
    await openSpawnModal(page, [
      makeWorkingSession({ id: "branch-attach-1", project: "my-project" }),
    ]);

    await chooseSpawnProject(page, "my-project");
    const options = await openSpawnOptions(page);
    await options.getByLabel("branch name").fill("feature/existing");

    await expect(
      options.getByText("branch already exists — will attach instead of creating new"),
    ).toBeVisible({ timeout: 2000 });
  });

  test("checked-out branch blocks Spawn and offers Rename", async ({ page }) => {
    await page.route("**/api/projects/my-project/branches/exists**", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          exists: true,
          remote: false,
          checkedOutAt: "/tmp/worktrees/feature-busy",
        }),
      });
    });
    await openSpawnModal(page, [
      makeWorkingSession({ id: "branch-busy-1", project: "my-project" }),
    ]);

    await chooseSpawnProject(page, "my-project");
    const options = await openSpawnOptions(page);
    await options.getByLabel("branch name").fill("feature/busy");
    await closeSpawnPanel(page, options);
    const alert = page
      .getByRole("alert")
      .filter({ hasText: "Branch already checked out in another worktree." });
    await expect(alert).toBeVisible({ timeout: 2000 });
    await expect(page.getByRole("button", { name: "Spawn", exact: true })).toBeDisabled();
    await alert.getByRole("button", { name: "Rename", exact: true }).click();
    await expect(options.getByLabel("branch name")).toBeFocused();
  });

  test("remote-only branch shows the track hint", async ({ page }) => {
    await page.route("**/api/projects/my-project/branches/exists**", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ exists: false, remote: true, checkedOutAt: null }),
      });
    });
    await openSpawnModal(page, [
      makeWorkingSession({ id: "branch-remote-1", project: "my-project" }),
    ]);

    await chooseSpawnProject(page, "my-project");
    const options = await openSpawnOptions(page);
    await options.getByLabel("branch name").fill("feature/remote");

    await expect(options.getByText("exists on origin — will track it")).toBeVisible({
      timeout: 2000,
    });
  });

  test("garbage branch clears on blur and spawn fires without a branch", async ({ page }) => {
    await page.route("**/api/preflight", (route) =>
      route.fulfill({ status: 200, json: { branch: null } }),
    );
    let requestBody: Record<string, unknown> | null = null;
    const sessions = [makeWorkingSession({ id: "branch-garbage-1", project: "my-project" })];
    await page.route("**/api/spawn", async (route) => {
      requestBody = (route.request().postDataJSON() as Record<string, unknown>) ?? null;
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(
          makeSpawningSession({ id: "branch-garbage-ack-1", project: "my-project" }),
        ),
      });
    });
    await openSpawnModal(page, sessions);

    await fillSpawnForm(page, { project: "my-project", prompt: "Spawn without branch" });
    const options = await openSpawnOptions(page);
    const branch = options.getByLabel("branch name");
    await branch.fill("?*:");
    await branch.press("Tab");
    await expect(branch).toHaveValue("");
    await closeSpawnPanel(page, options);

    const spawnBtn = page.getByRole("button", { name: /^spawn$/i });
    await expect(spawnBtn).toBeEnabled();
    await spawnBtn.click();

    await expect(page.getByRole("heading", { name: /spawn session/i })).not.toBeVisible();
    expect(requestBody).not.toBeNull();
    expect(requestBody).not.toHaveProperty("branch");
  });

  test("blur normalizes the branch input in place", async ({ page }) => {
    await openSpawnModal(page, [
      makeWorkingSession({ id: "branch-blur-1", project: "my-project" }),
    ]);

    await chooseSpawnProject(page, "my-project");
    const options = await openSpawnOptions(page);
    const branch = options.getByLabel("branch name");
    await branch.fill("feature/X Y Z");
    await branch.press("Tab");
    await expect(branch).toHaveValue("feature/X-Y-Z");
  });
});

test.describe("D7c: Background spawn lifecycle", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("**/api/preflight", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ branch: null }),
      });
    });
  });

  test("all-projects view keeps filter and URL unchanged while showing the placeholder immediately", async ({
    page,
  }) => {
    const placeholder = makeSpawningSession({
      id: "spawn-bg-ack-1",
      project: "other-project",
      prompt: "Background placeholder session",
      branch: "feature/background-placeholder",
      tmuxSession: "spawn-bg-ack-1",
      worktreePath: "/tmp/worktrees/spawn-bg-ack-1",
    });
    const sessions: SpurSessionView[] = [];
    const projects = [
      { id: "my-project", name: "my-project" },
      { id: "other-project", name: "other-project" },
    ];

    await page.route("**/api/spawn", async (route) => {
      sessions.splice(0, sessions.length, placeholder);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(placeholder),
      });
    });

    await openSpawnModal(page, () => sessions, projects);
    await fillSpawnForm(page, { project: "other-project", prompt: placeholder.prompt });
    await page.getByRole("button", { name: /^spawn$/i }).click();

    await expect(page.getByRole("heading", { name: /spawn session/i })).not.toBeVisible();
    await expect(page.getByRole("link", { name: placeholder.prompt })).toBeVisible();
    await expect(page.getByRole("button", { name: /Project filter:/ })).toContainText(
      "All Projects",
    );
    await expect(page).toHaveURL(/\/$/);
    await expect(
      page.getByRole("button", {
        name: new RegExp(`Open web terminal for ${placeholder.id}`, "i"),
      }),
    ).toBeDisabled();
  });

  test("matching project filter keeps the URL and still shows the placeholder", async ({
    page,
  }) => {
    const currentSession = makeWorkingSession({
      id: "spawn-filter-match-1",
      project: "my-project",
      prompt: "Current filtered session",
    });
    const placeholder = makeSpawningSession({
      id: "spawn-filter-match-ack-1",
      project: "my-project",
      prompt: "Matching project placeholder",
      branch: "feature/matching-filter",
      tmuxSession: "spawn-filter-match-ack-1",
      worktreePath: "/tmp/worktrees/spawn-filter-match-ack-1",
    });
    const sessions: SpurSessionView[] = [currentSession];

    await page.route("**/api/spawn", async (route) => {
      sessions.splice(0, sessions.length, placeholder, currentSession);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(placeholder),
      });
    });

    await mockSessions(page, () => sessions, [
      { id: "my-project", name: "my-project" },
      { id: "other-project", name: "other-project" },
    ]);
    await page.goto("/?project=my-project");
    await page.getByRole("button", { name: /spawn session/i }).click();
    await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();

    await fillSpawnForm(page, { project: "my-project", prompt: placeholder.prompt });
    await page.getByRole("button", { name: /^spawn$/i }).click();

    await expect(page.getByRole("heading", { name: /spawn session/i })).not.toBeVisible();
    await expect(page.getByRole("link", { name: placeholder.prompt })).toBeVisible();
    await expect(page.getByRole("button", { name: /Project filter:/ })).toContainText("my-project");
    await expect(page).toHaveURL(/\/\?project=my-project$/);
  });

  test("mismatched project filter keeps the current list and hides the spawned placeholder", async ({
    page,
  }) => {
    const currentSession = makeWorkingSession({
      id: "spawn-filter-mismatch-1",
      project: "my-project",
      prompt: "Current filtered session",
    });
    const placeholder = makeSpawningSession({
      id: "spawn-filter-mismatch-ack-1",
      project: "other-project",
      prompt: "Hidden by current filter",
      branch: "feature/mismatched-filter",
      tmuxSession: "spawn-filter-mismatch-ack-1",
      worktreePath: "/tmp/worktrees/spawn-filter-mismatch-ack-1",
    });
    const sessions: SpurSessionView[] = [currentSession];

    await page.route("**/api/spawn", async (route) => {
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(placeholder),
      });
    });

    await mockSessions(page, () => sessions, [
      { id: "my-project", name: "my-project" },
      { id: "other-project", name: "other-project" },
    ]);
    await page.goto("/?project=my-project");
    await page.getByRole("button", { name: /spawn session/i }).click();
    await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();

    await fillSpawnForm(page, { project: "other-project", prompt: placeholder.prompt });
    await page.getByRole("button", { name: /^spawn$/i }).click();

    await expect(page.getByRole("heading", { name: /spawn session/i })).not.toBeVisible();
    await expect(page.getByText(currentSession.prompt)).toBeVisible();
    await expect(page.getByRole("link", { name: placeholder.prompt })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Project filter:/ })).toContainText("my-project");
    await expect(page).toHaveURL(/\/\?project=my-project$/);
  });

  test("successful spawn sends the full form payload, resets non-project fields, and remembers the last selected project", async ({
    page,
  }) => {
    const placeholder = makeSpawningSession({
      id: "spawn-bg-payload-1",
      project: "other-project",
      prompt: "Carry the selected options into the background shell",
      branch: "feature/spawn-payload",
      tmuxSession: "spawn-bg-payload-1",
      worktreePath: "/tmp/worktrees/spawn-bg-payload-1",
    });
    const projects = [
      { id: "my-project", name: "my-project" },
      { id: "other-project", name: "other-project" },
    ];
    const requests: unknown[] = [];
    const sessions: SpurSessionView[] = [];

    await page.route("**/api/spawn", async (route) => {
      requests.push(route.request().postDataJSON());
      sessions.splice(0, sessions.length, placeholder);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(placeholder),
      });
    });

    await openSpawnModal(page, () => sessions, projects);
    await fillSpawnForm(page, {
      project: "other-project",
      prompt: placeholder.prompt,
      branch: "feature/spawn-payload",
      workspaceMode: "worktree",
      baseBranch: "main",
      selfDestruct: true,
      selfDestructConditions: "After the summary is posted",
      steps: ["Audit the repository", "Implement the retry flow"],
    });
    await page.getByRole("button", { name: /^spawn$/i }).click();

    await expect(page.getByRole("heading", { name: /spawn session/i })).not.toBeVisible();
    expect(requests).toEqual([
      {
        projectId: "other-project",
        prompt: placeholder.prompt,
        agent: "claude",
        model: "opus",
        branch: "feature/spawn-payload",
        steps: ["Audit the repository", "Implement the retry flow"],
        overrides: {
          worktree: true,
          defaultBranch: "main",
        },
        selfDestruct: {
          enabled: true,
          conditions: "After the summary is posted",
        },
        preflightBatchId: "10000000-0000-4000-8000-000000000001",
      },
    ]);

    await page.getByRole("button", { name: /spawn session/i }).click();
    await expect(spawnPrompt(page)).toHaveValue("");
    const options = await openSpawnOptions(page);
    await expect(options.getByLabel("branch name")).toHaveValue("");
    await expect(options.getByRole("radio", { name: "Worktree", exact: true })).toBeChecked();
    await expect(options.getByRole("checkbox", { name: "Plan" })).not.toBeChecked();
    await expect(options.getByRole("checkbox", { name: "Auto-close session" })).not.toBeChecked();
    await expect(options.getByLabel("Auto-close conditions")).toHaveCount(0);
    await expect(options.getByLabel(/step 1/i)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Spawn project" })).toHaveAttribute(
      "title",
      "other-project",
    );
  });

  test("self-destruct conditions textarea shows the default as a placeholder and omits it from the payload when left blank", async ({
    page,
  }) => {
    const placeholder = makeSpawningSession({
      id: "spawn-self-destruct-default-1",
      project: "my-project",
      prompt: "Ship it",
      tmuxSession: "spawn-self-destruct-default-1",
      worktreePath: "/tmp/worktrees/spawn-self-destruct-default-1",
    });
    const requests: unknown[] = [];
    const sessions: SpurSessionView[] = [];

    await page.route("**/api/spawn", async (route) => {
      requests.push(route.request().postDataJSON());
      sessions.splice(0, sessions.length, placeholder);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(placeholder),
      });
    });

    await openSpawnModal(page, () => sessions);
    await fillSpawnForm(page, {
      project: "my-project",
      prompt: placeholder.prompt,
      selfDestruct: true,
    });

    const options = await openSpawnOptions(page);
    const conditionsField = options.getByLabel("Auto-close conditions");
    await expect(conditionsField).toHaveValue("");
    await expect(conditionsField).toHaveAttribute(
      "placeholder",
      "Leave empty to close when task objectives are done",
    );
    await closeSpawnPanel(page, options);

    await page.getByRole("button", { name: /^spawn$/i }).click();

    await expect(page.getByRole("heading", { name: /spawn session/i })).not.toBeVisible();
    expect(requests).toEqual([
      {
        projectId: "my-project",
        prompt: placeholder.prompt,
        agent: "claude",
        model: "opus",
        overrides: { worktree: true },
        selfDestruct: { enabled: true },
        preflightBatchId: "10000000-0000-4000-8000-000000000001",
      },
    ]);
  });

  test("double-clicking Spawn while the request is in flight still sends only one spawn request", async ({
    page,
  }) => {
    const placeholder = makeSpawningSession({
      id: "spawn-bg-single-shot-1",
      project: "my-project",
      prompt: "Single request only",
      branch: "feature/single-shot",
      tmuxSession: "spawn-bg-single-shot-1",
      worktreePath: "/tmp/worktrees/spawn-bg-single-shot-1",
    });
    const sessions: SpurSessionView[] = [];
    let spawnCalls = 0;
    let releaseResponse!: () => void;
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });

    await page.route("**/api/spawn", async (route) => {
      spawnCalls += 1;
      await responseGate;
      sessions.splice(0, sessions.length, placeholder);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(placeholder),
      });
    });

    await openSpawnModal(page, () => sessions);
    await fillSpawnForm(page, { prompt: placeholder.prompt });

    const spawnButton = page.getByRole("button", { name: /^spawn$/i });
    await spawnButton.dblclick();

    await expect.poll(() => spawnCalls).toBe(1);

    releaseResponse();

    await expect(page.getByRole("heading", { name: /spawn session/i })).not.toBeVisible();
    await expect(page.getByRole("link", { name: placeholder.prompt })).toBeVisible();
  });

  test("spawn without a prompt skips preflight, closes early, and creates the session shell", async ({
    page,
  }) => {
    const placeholder = makeSpawningSession({
      id: "spawn-bg-no-prompt-1",
      project: "my-project",
      prompt: "",
      branch: "feature/no-prompt-shell",
      tmuxSession: "spawn-bg-no-prompt-1",
      worktreePath: "/tmp/worktrees/spawn-bg-no-prompt-1",
    });
    const sessions: SpurSessionView[] = [];
    let preflightCalls = 0;

    await page.route("**/api/preflight", async (route) => {
      preflightCalls += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ branch: "feature/unexpected-preflight" }),
      });
    });
    await page.route("**/api/spawn", async (route) => {
      sessions.splice(0, sessions.length, placeholder);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(placeholder),
      });
    });

    await openSpawnModal(page, () => sessions);
    await fillSpawnForm(page, {});
    await page.getByRole("button", { name: /^spawn$/i }).click();

    await expect(page.getByRole("heading", { name: /spawn session/i })).not.toBeVisible();
    await expect(page.getByRole("link", { name: "No Prompt Shell" })).toBeVisible();
    expect(preflightCalls).toBe(0);
  });

  test("placeholder survives a reload and becomes attachable after the background poll observes success", async ({
    page,
  }) => {
    const placeholder = makeSpawningSession({
      id: "spawn-bg-poll-1",
      project: "my-project",
      prompt: "Poll me into running",
      branch: "feature/poll-me",
      tmuxSession: "spawn-bg-poll-1",
      worktreePath: "/tmp/worktrees/spawn-bg-poll-1",
    });
    const running = makeWorkingSession({
      ...placeholder,
      runtimeAlive: true,
      workspaceExists: true,
      status: "running",
      state: "working",
    });
    const sessions: SpurSessionView[] = [];

    await page.route("**/api/spawn", async (route) => {
      sessions.splice(0, sessions.length, placeholder);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(placeholder),
      });
    });

    await openSpawnModal(page, () => sessions);
    await fillSpawnForm(page, { prompt: placeholder.prompt });
    await page.getByRole("button", { name: /^spawn$/i }).click();

    await expect(page.getByRole("link", { name: placeholder.prompt })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("link", { name: placeholder.prompt })).toBeVisible();

    sessions.splice(0, sessions.length, running);
    await page.waitForTimeout(DASHBOARD_POLL_WAIT_MS);

    await expect(
      page.getByRole("button", { name: new RegExp(`Open web terminal for ${running.id}`, "i") }),
    ).not.toBeDisabled();
  });

  test("background retries do not create duplicate session cards when the same shell eventually succeeds", async ({
    page,
  }) => {
    const placeholder = makeSpawningSession({
      id: "spawn-bg-retry-1",
      project: "my-project",
      prompt: "Retry this shell without duplicates",
      branch: "feature/retry-shell",
      tmuxSession: "spawn-bg-retry-1",
      worktreePath: "/tmp/worktrees/spawn-bg-retry-1",
    });
    const running = makeWorkingSession({
      ...placeholder,
      runtimeAlive: true,
      workspaceExists: true,
      status: "running",
      state: "working",
    });
    const sessions: SpurSessionView[] = [];

    await page.route("**/api/spawn", async (route) => {
      sessions.splice(0, sessions.length, placeholder);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(placeholder),
      });
    });

    await openSpawnModal(page, () => sessions);
    await fillSpawnForm(page, { prompt: placeholder.prompt });
    await page.getByRole("button", { name: /^spawn$/i }).click();

    await expect(page.getByRole("link", { name: placeholder.prompt })).toHaveCount(1);
    sessions.splice(0, sessions.length, running);
    await page.waitForTimeout(DASHBOARD_POLL_WAIT_MS);

    await expect(page.getByRole("link", { name: placeholder.prompt })).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: new RegExp(`Open web terminal for ${running.id}`, "i") }),
    ).not.toBeDisabled();
  });

  test("a fully failed background spawn leaves one errored session card and no duplicate shell", async ({
    page,
  }) => {
    const placeholder = makeSpawningSession({
      id: "spawn-bg-error-1",
      project: "my-project",
      prompt: "Fail this shell after retries",
      branch: "feature/fail-after-retries",
      tmuxSession: "spawn-bg-error-1",
      worktreePath: "/tmp/worktrees/spawn-bg-error-1",
    });
    const errored = {
      ...placeholder,
      status: "errored" as const,
      state: "error" as const,
      workspaceExists: true,
      error: "tmux boom after retries",
    };
    const sessions: SpurSessionView[] = [];

    await page.route("**/api/spawn", async (route) => {
      sessions.splice(0, sessions.length, placeholder);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(placeholder),
      });
    });

    await openSpawnModal(page, () => sessions);
    await fillSpawnForm(page, { prompt: placeholder.prompt });
    await page.getByRole("button", { name: /^spawn$/i }).click();

    await expect(page.getByRole("link", { name: placeholder.prompt })).toHaveCount(1);
    sessions.splice(0, sessions.length, errored);
    await page.waitForTimeout(DASHBOARD_POLL_WAIT_MS);

    await expect(page.getByRole("link", { name: placeholder.prompt })).toHaveCount(1);
    await expect(
      page.getByRole("button", {
        name: new RegExp(`Restore session ${placeholder.id}`, "i"),
      }),
    ).not.toBeDisabled();
    await expect(
      page.getByRole("button", {
        name: new RegExp(`Open web terminal for ${placeholder.id}`, "i"),
      }),
    ).toHaveCount(0);
  });

  test("an explicit occupied branch fails in place without creating a duplicate session card", async ({
    page,
  }) => {
    const placeholder = makeSpawningSession({
      id: "spawn-bg-branch-conflict-1",
      project: "my-project",
      prompt: "Use the occupied branch",
      branch: "feature/already-checked-out",
      tmuxSession: "spawn-bg-branch-conflict-1",
      worktreePath: "/tmp/worktrees/spawn-bg-branch-conflict-1",
    });
    const errored = {
      ...placeholder,
      status: "errored" as const,
      state: "error" as const,
      error: 'branch "feature/already-checked-out" is already checked out',
    };
    const sessions: SpurSessionView[] = [];

    await page.route("**/api/spawn", async (route) => {
      sessions.splice(0, sessions.length, placeholder);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(placeholder),
      });
    });

    await openSpawnModal(page, () => sessions);
    await fillSpawnForm(page, {
      prompt: placeholder.prompt,
      workspaceMode: "worktree",
      baseBranch: "main",
      branch: placeholder.branch,
    });
    await page.getByRole("button", { name: /^spawn$/i }).click();

    sessions.splice(0, sessions.length, errored);
    await page.waitForTimeout(DASHBOARD_POLL_WAIT_MS);

    await expect(page.getByRole("link", { name: placeholder.prompt })).toHaveCount(1);
    await expect(page.locator(".data-row").filter({ hasText: placeholder.branch })).toHaveCount(1);
  });

  test("the user can retry manually after an ack failure without losing content or creating duplicate cards", async ({
    page,
  }) => {
    const placeholder = makeSpawningSession({
      id: "spawn-bg-manual-retry-1",
      project: "my-project",
      prompt: "Keep this content through a manual retry",
      branch: "feature/manual-retry",
      tmuxSession: "spawn-bg-manual-retry-1",
      worktreePath: "/tmp/worktrees/spawn-bg-manual-retry-1",
    });
    const sessions: SpurSessionView[] = [];
    const requests: unknown[] = [];

    await page.route("**/api/preflight", (route) =>
      route.fulfill({ status: 200, json: { branch: placeholder.branch } }),
    );

    await page.route("**/api/spawn", async (route) => {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) {
        await route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: "Daemon down" }),
        });
        return;
      }
      sessions.splice(0, sessions.length, placeholder);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(placeholder),
      });
    });

    await openSpawnModal(page, () => sessions);
    const preflightResponse = page.waitForResponse("**/api/preflight");
    await fillSpawnForm(page, {
      prompt: placeholder.prompt,
      branch: placeholder.branch,
      workspaceMode: "shared",
      planMode: true,
    });

    const spawnButton = page.getByRole("button", { name: /^spawn$/i });
    const promptField = spawnPrompt(page);

    await spawnButton.click();
    await expect(page.getByRole("heading", { name: /spawn session/i })).toBeVisible();
    await expect(promptField).toHaveValue(placeholder.prompt);
    await expect(page.getByText(/daemon down/i)).toBeVisible();
    const options = await openSpawnOptions(page);
    await expect(options.getByLabel("branch name")).toHaveValue(placeholder.branch);
    await expect(options.getByRole("radio", { name: "Shared", exact: true })).toBeChecked();
    await expect(options.getByRole("checkbox", { name: "Plan" })).toBeChecked();
    await expect(
      options.getByRole("button", { name: "Add follow-up", exact: true }),
    ).toBeDisabled();
    await closeSpawnPanel(page, options);

    await preflightResponse;
    await spawnButton.click();

    await expect(page.getByRole("heading", { name: /spawn session/i })).not.toBeVisible();
    await expect(page.getByRole("link", { name: placeholder.prompt })).toHaveCount(1);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request).toMatchObject({
        projectId: "my-project",
        prompt: placeholder.prompt,
        agent: "claude",
        model: "opus",
        branch: placeholder.branch,
        planMode: true,
        overrides: { worktree: false },
      });
      expect(request).not.toHaveProperty("steps");
    }
  });
});

// D7d: Sessions list cache on revisit
test.describe("D7d: Sessions list cache on revisit", () => {
  test("Dashboard sessions cache survives navigation", async ({ page }) => {
    const session = makeWorkingSession({
      id: "cache-survive-1",
      prompt: "Cached session row",
    });
    await mockSessions(page, [session]);
    await page.route(`**/api/sessions/${session.id}`, (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(session),
      });
    });

    await page.goto("/");
    await expect(page.getByRole("status", { name: "Loading dashboard" })).not.toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole("link", { name: session.prompt })).toBeVisible();

    // Delay any subsequent /api/sessions call so that, if the dashboard were to
    // refetch on revisit, the loader would be visible long enough for the
    // synchronous assertion below to catch it.
    await page.route("**/api/sessions*", async (route) => {
      await new Promise((r) => setTimeout(r, 800));
      await route.fallback();
    });

    // A dev server compiles /sessions/[id] on demand, so the first click can
    // outlast the 5s expect window; wait for the navigation to commit first.
    await Promise.all([
      page.waitForURL((url) => url.pathname === `/sessions/${session.id}`),
      page.getByRole("link", { name: session.prompt }).first().click(),
    ]);
    const dashboardLink = page
      .getByRole("navigation", { name: "Breadcrumb" })
      .getByRole("link", { name: session.project, exact: true });
    await expect(dashboardLink).toBeVisible();

    await Promise.all([page.waitForURL("/"), dashboardLink.click()]);

    await expect(page.getByRole("status", { name: "Loading dashboard" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: session.prompt })).toBeVisible();
  });
});

test.describe("D8: Loading feedback", () => {
  test("maps dashboard and model waits to animated loaders", async ({ page }, testInfo) => {
    await mockSessions(page, [], DEFAULT_PROJECTS);
    let releaseSessions: (() => void) | undefined;
    const sessionsReady = new Promise<void>((resolve) => {
      releaseSessions = resolve;
    });
    await page.route(/\/api\/sessions(\?.*)?$/, async (route) => {
      await sessionsReady;
      await route.fallback();
    });

    await page.goto("/");
    const dashboardLoader = page.getByRole("status", { name: "Loading dashboard" });
    await expect(dashboardLoader).toBeVisible();
    await expect(dashboardLoader.locator(".loader-centered-mark > span").first()).toHaveCSS(
      "animation-name",
      "loader-centered-pulse",
    );
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      const center = await page.evaluate(() => {
        const mark = document.querySelector(".loader-centered-mark")?.getBoundingClientRect();
        const header = document.querySelector("body > div header")?.getBoundingClientRect();
        const footer = document.querySelector("body footer")?.getBoundingClientRect();
        if (!mark || !header || !footer) return null;
        return {
          actualX: mark.left + mark.width / 2,
          actualY: mark.top + mark.height / 2,
          expectedX: window.innerWidth / 2,
          expectedY: (header.bottom + footer.top) / 2,
        };
      });
      expect(center).not.toBeNull();
      expect(Math.abs((center?.actualX ?? 0) - (center?.expectedX ?? 0))).toBeLessThanOrEqual(1);
      expect(Math.abs((center?.actualY ?? 0) - (center?.expectedY ?? 0))).toBeLessThanOrEqual(8);
    }
    const dashboardLoaderBox = await dashboardLoader.locator(".loader-centered-mark").boundingBox();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(dashboardLoader.locator(".loader-centered-mark > span").first()).toHaveCSS(
      "animation-name",
      "none",
    );
    expect(await dashboardLoader.locator(".loader-centered-mark").boundingBox()).toEqual(
      dashboardLoaderBox,
    );
    await page.screenshot({ path: testInfo.outputPath("dashboard-loading.png") });

    releaseSessions?.();
    await expect(dashboardLoader).toHaveCount(0);

    let releaseModels: (() => void) | undefined;
    const modelsReady = new Promise<void>((resolve) => {
      releaseModels = resolve;
    });
    await page.route("**/api/models?agent=claude", async (route) => {
      await modelsReady;
      await route.fallback();
    });
    await page.getByRole("button", { name: /spawn session/i }).click();
    const trigger = page.getByRole("button", { name: "Spawn agent", exact: true });
    const modelSkeleton = trigger.getByRole("status", { name: "Resolving model", exact: true });
    await expect(modelSkeleton).toHaveClass(/loader-skeleton/);
    await expect(page.getByRole("button", { name: "Spawn", exact: true })).toBeDisabled();
    const modelSkeletonBox = await modelSkeleton.boundingBox();
    await expect(modelSkeleton).toHaveCSS("animation-name", "none");
    await expect(modelSkeleton).toHaveCSS("background-image", "none");
    expect(await modelSkeleton.boundingBox()).toEqual(modelSkeletonBox);
    releaseModels?.();
    await expect(modelSkeleton).toBeHidden();
  });

  test("stops button and panel loader motion when reduced motion is requested", async ({
    page,
  }) => {
    await mockSessions(page, []);
    await page.route("**/api/runtime/info", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ version: "1.4.0" }),
      });
    });
    await page.route("**/api/runtime/versions", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          current: "1.4.0",
          available: [
            { tag: "1.5.0", publishedAt: "2026-08-11T00:00:00.000Z" },
            { tag: "1.4.0", publishedAt: "2026-08-01T00:00:00.000Z" },
          ],
        }),
      });
    });
    let releaseSwitch: (() => void) | undefined;
    const switchReady = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    await page.route("**/api/runtime/versions/switch", async (route) => {
      await switchReady;
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({ accepted: true, version: "1.5.0" }),
      });
    });

    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    await expect(page.getByRole("button", { name: /Show Spur version information/ })).toContainText(
      "1.4.0",
    );
    await page.getByRole("button", { name: /Show Spur version information/ }).click();
    await page.getByRole("button", { name: "Switch Spur to 1.5.0" }).click();
    const dialog = page.getByRole("dialog", { name: "Switch Spur version" });
    await dialog.getByRole("button", { name: "Switch", exact: true }).click();
    const switchingButton = dialog.getByRole("button", { name: "Switching version" });
    await expect(switchingButton.locator(".voice-spinner")).toHaveCSS("animation-name", "none");

    releaseSwitch?.();
    const loadingBar = page.getByRole("status", { name: "Updating Spur" });
    await expect(loadingBar).toBeVisible();
    const loadingBarBox = await loadingBar.boundingBox();
    await expect(loadingBar.locator(".loader-bar-segment")).toHaveCSS("animation-name", "none");
    expect(await loadingBar.boundingBox()).toEqual(loadingBarBox);
  });

  test("keeps the desktop spawn button width while busy", async ({ page }, testInfo) => {
    await openSpawnModal(page);
    await page.route("**/api/preflight", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ branch: "feature/loader-width" }),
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
        body: JSON.stringify(makeSpawningSession({ id: "loader-width" })),
      });
    });
    await chooseSpawnProject(page, "my-project");
    const idleButton = page.getByRole("button", { name: /^spawn$/i });
    await expect(idleButton).toBeEnabled();
    const idleBox = await idleButton.boundingBox();
    await idleButton.click();
    const busyButton = page.getByRole("button", { name: "Spawning session" });
    await expect(busyButton).toHaveAttribute("aria-busy", "true");
    const busyBox = await busyButton.boundingBox();
    expect(idleBox?.width).toBe(busyBox?.width);
    await page.screenshot({ path: testInfo.outputPath("spawn-busy-desktop.png") });
    releaseSpawn?.();
  });
});
