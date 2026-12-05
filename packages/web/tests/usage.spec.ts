import { test, expect, type Page, mockSessions, type ProjectInfo } from "./fixtures.js";
import type { QuotaSourceResult, UsageReport } from "../src/lib/types";

const PROJECTS: ProjectInfo[] = [{ id: "my-project", name: "my-project" }];

const NOW = Date.now();
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

const TOTALS = { inputTokens: 412_000, outputTokens: 186_000, totalTokens: 20_200_000 };

const OK_SOURCE: QuotaSourceResult = {
  provider: "claude",
  source: "acc-default",
  label: "default",
  fetchedAt: iso(-12_000),
  status: "ok",
  plan: "max",
  windows: [
    { label: "5h", usedPercent: 96, remainingPercent: 4, resetsAt: iso(38 * 60_000) },
    { label: "weekly", usedPercent: 31, remainingPercent: 69, resetsAt: null },
  ],
};

const ERROR_SOURCES: QuotaSourceResult[] = [
  {
    provider: "claude",
    source: "acc-work",
    label: "work",
    fetchedAt: iso(-12_000),
    status: "error",
    error: "unauthorized",
    message: "saved login rejected",
    httpStatus: 401,
  },
  {
    provider: "codex",
    source: "codex",
    label: "default",
    fetchedAt: iso(-12_000),
    status: "error",
    error: "rate_limited",
    message: "usage endpoint rate limited",
    httpStatus: 429,
  },
];

const REPORT: UsageReport = {
  generatedAt: iso(-12_000),
  quotas: [OK_SOURCE, ...ERROR_SOURCES],
  tokens: [
    {
      window: "today",
      since: iso(-3_600_000),
      byProvider: [
        {
          provider: "claude",
          sessionCount: 9,
          totals: { ...TOTALS, cacheReadInputTokens: 18_400_000 },
          byModel: [{ model: null, sessionCount: 9, totals: TOTALS }],
        },
      ],
    },
    { window: "7d", since: iso(-7 * 86_400_000), byProvider: [] },
    { window: "30d", since: iso(-30 * 86_400_000), byProvider: [] },
  ],
};

interface MockResponse {
  status: number;
  body: unknown;
}

// Returns the URLs of /api/usage requests that completed. Requests aborted by
// the dev-mode StrictMode double effect fire requestfailed, not requestfinished.
async function mockUsage(page: Page, respond: () => MockResponse): Promise<string[]> {
  const finished: string[] = [];
  page.on("requestfinished", (request) => {
    if (new URL(request.url()).pathname === "/api/usage") finished.push(request.url());
  });
  await page.route("**/api/auth-accounts", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ accounts: [], pools: {} }),
    });
  });
  await page.route("**/api/usage", async (route) => {
    const next = respond();
    await route.fulfill({
      status: next.status,
      contentType: "application/json",
      body: JSON.stringify(next.body),
    });
  });
  return finished;
}

const ok = (body: unknown = REPORT): MockResponse => ({ status: 200, body });

// Error sources are skipped in the mean: only OK_SOURCE (max window 96) counts.
const SLOT_NAME = "Usage: quota 96%";

test.describe("Usage popover", () => {
  test("quota slot opens Usage, Escape closes", async ({ page }) => {
    await mockSessions(page, [], PROJECTS);
    await mockUsage(page, () => ok());
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    const slot = page.getByRole("button", { name: SLOT_NAME });
    await expect(slot).toBeVisible();
    await expect(slot).toHaveText("96%");

    await slot.click();
    const dialog = page.getByRole("dialog", { name: "Usage" });
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toHaveAttribute("aria-modal", "true");
    await expect(dialog.getByText("96%", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("tab", { name: "Quota" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect((await dialog.boundingBox())!.width).toBe(400);

    await dialog.getByRole("tab", { name: "Stats" }).click();
    await expect(dialog.getByRole("table")).toBeVisible();
    expect((await dialog.boundingBox())!.width).toBe(640);

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(slot).toBeFocused();
    await expect(page.locator("[aria-modal='true']")).toHaveCount(0);
  });

  test("usage loads with the page and polls while visible", async ({ page }) => {
    await page.clock.install();
    await mockSessions(page, [], PROJECTS);
    const finished = await mockUsage(page, () => ok());
    await page.goto("/");
    await expect(page.getByRole("button", { name: SLOT_NAME })).toBeVisible();
    await expect.poll(() => finished.length).toBeGreaterThanOrEqual(1);
    const onLoad = finished.length;

    await page.clock.fastForward(60_000);
    await expect.poll(() => finished.length).toBe(onLoad + 1);

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.clock.fastForward(180_000);
    await page.waitForTimeout(300);
    expect(finished).toHaveLength(onLoad + 1);
  });

  test("source error rows: Sign in only for sign-in kinds, kind word and Retry otherwise", async ({
    page,
  }) => {
    await mockSessions(page, [], PROJECTS);
    await mockUsage(page, () => ok({ ...REPORT, quotas: ERROR_SOURCES }));
    await page.goto("/");
    await page.getByRole("button", { name: /^Usage: quota/ }).click();
    const dialog = page.getByRole("dialog", { name: "Usage" });
    await expect(dialog.getByRole("button", { name: "Sign in work" })).toBeVisible();
    await expect(dialog.getByText("unauthorized")).toHaveCount(0);
    await expect(dialog.getByText("rate limited", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(dialog.getByText("HTTP 429")).toHaveCount(0);
    await expect(dialog.getByRole("meter")).toHaveCount(0);
  });

  test("shows empty windows and the empty token window", async ({ page }) => {
    await mockSessions(page, [], PROJECTS);
    await mockUsage(page, () => ok({ ...REPORT, quotas: [{ ...OK_SOURCE, windows: [] }] }));
    await page.goto("/");
    await page.getByRole("button", { name: /^Usage: quota/ }).click();
    const dialog = page.getByRole("dialog", { name: "Usage" });
    await expect(dialog.getByText("no windows reported")).toBeVisible();
    await dialog.getByRole("tab", { name: "Stats" }).click();
    await dialog.getByRole("radio", { name: "7D" }).click();
    await expect(dialog.getByText("No sessions in this window")).toBeVisible();
  });

  test("shows the failure state and recovers on Retry", async ({ page }) => {
    await mockSessions(page, [], PROJECTS);
    let recovered = false;
    await mockUsage(page, () => (recovered ? ok() : { status: 502, body: { error: "down" } }));
    await page.goto("/");
    const slot = page.getByRole("button", { name: "Usage: quota failed to load" });
    await expect(slot).toHaveText("—");
    await slot.click();
    const alert = page.getByRole("dialog", { name: "Usage" }).getByRole("alert");
    await expect(alert).toContainText("Could not load usage");
    recovered = true;
    await alert.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByRole("button", { name: SLOT_NAME })).toBeVisible();
  });

  test("hides optional token columns in the phone sheet", async ({ page }) => {
    await mockSessions(page, [], PROJECTS);
    await mockUsage(page, () => ok());
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto("/");
    await page.getByRole("button", { name: SLOT_NAME }).click();
    const sheet = page.getByRole("dialog", { name: "Usage" });
    await expect(sheet).toHaveAttribute("aria-modal", "true");
    await sheet.getByRole("tab", { name: "Stats" }).click();
    await expect(sheet.getByRole("columnheader", { name: "Total" })).toBeVisible();
    await expect(sheet.getByRole("columnheader", { name: "Cache read" })).toBeHidden();
    const box = await sheet.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBe(0);
    expect(box!.width).toBe(390);
    expect(box!.y + box!.height).toBe(800);
  });
});
