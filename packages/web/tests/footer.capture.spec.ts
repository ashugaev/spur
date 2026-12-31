import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  test,
  expect,
  type Locator,
  type Page,
  makeWorkingSession,
  mockSessions,
} from "./fixtures.js";
import type {
  AuthAccountsResponse,
  QuotaErrorKind,
  QuotaProvider,
  QuotaSourceResult,
  TokenUsageWindowSummary,
  UsageReport,
  SpurSessionView,
} from "../src/lib/types.js";

// Manual presentation captures. Normal discovery skips without explicit test-only intent.
const artifactsRoot = process.env.SPUR_SESSION_ARTIFACTS_DIR;
test.skip(process.env.FOOTER_CAPTURE !== "1", "Manual footer captures require FOOTER_CAPTURE=1");
const INSTANT = "2026-12-02T12:00:00.000Z";
const NOW = Date.parse(INSTANT);
const SESSION = makeWorkingSession({
  id: "fixture-session",
  project: "fixture-project",
  prompt: "Fixture task",
  tmuxSession: "fixture-runtime",
  worktreePath: "/tmp/fixture-worktree",
  createdAt: INSTANT,
  updatedAt: INSTANT,
  lastActivityAt: INSTANT,
  lifecycle: { instanceId: "fixture-instance", revision: 0, operation: null },
  auth: {
    sessionId: "fixture-session",
    provider: "claude",
    mode: "pinned",
    accountId: "claude-work",
    effectiveAccountId: "claude-work",
    generation: 1,
  },
});
interface CaptureRun {
  dir: string;
  producerHead: string;
  producerSourceHash: string;
  base: string;
  renderer: { head: string; sourceRoot: string; origin: string };
}
let run: CaptureRun | undefined;
function captureRun(): CaptureRun {
  if (!run) throw new Error("Footer capture run is not initialized");
  return run;
}
test.beforeAll(() => {
  if (!artifactsRoot) throw new Error("SPUR_SESSION_ARTIFACTS_DIR is required for captures");
  let renderer: unknown;
  try {
    renderer = JSON.parse(readFileSync(join(artifactsRoot, "renderer.json"), "utf8"));
  } catch {
    throw new Error("Footer captures require a valid renderer.json producer receipt");
  }
  if (
    typeof renderer !== "object" ||
    renderer === null ||
    !("head" in renderer) ||
    typeof renderer.head !== "string" ||
    !("sourceRoot" in renderer) ||
    typeof renderer.sourceRoot !== "string" ||
    !("origin" in renderer) ||
    typeof renderer.origin !== "string"
  )
    throw new Error("Footer renderer receipt requires head, sourceRoot and origin");
  run = {
    dir: join(artifactsRoot, "footer", randomUUID()),
    producerHead: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    producerSourceHash: createHash("sha256")
      .update(readFileSync(new URL(import.meta.url)))
      .digest("hex"),
    base: execFileSync("git", ["merge-base", "origin/main", "HEAD"], { encoding: "utf8" }).trim(),
    renderer: { head: renderer.head, sourceRoot: renderer.sourceRoot, origin: renderer.origin },
  };
  mkdirSync(run.dir, { recursive: true });
});

const THEMES = ["dark", "light"] as const;
type Theme = (typeof THEMES)[number];
const SLOT_IDS = ["status-slot", "quota-slot", "version-slot", "more-slot"] as const;
type SlotId = (typeof SLOT_IDS)[number];
const compactLayout = new WeakMap<Page, boolean>();
const unexpectedNetwork = new WeakMap<Page, string[]>();
test.use({ locale: "en-US", timezoneId: "UTC", serviceWorkers: "block", trace: "on", video: "on" });
test.beforeEach(async ({ page, context, baseURL }, testInfo) => {
  if (!baseURL) throw new Error("Footer captures require an explicit loopback baseURL");
  const origin = new URL(baseURL).origin;
  if (origin !== captureRun().renderer.origin)
    throw new Error("Capture target differs from renderer receipt");
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) {
    throw new Error("Footer captures require an owned loopback target");
  }
  const seen: string[] = [];
  unexpectedNetwork.set(page, seen);
  const reject = (kind: string, url: string) => {
    seen.push(`${kind}: ${url}`);
    appendFileSync(join(captureRun().dir, "network.jsonl"), `${JSON.stringify({ kind, url })}\n`);
  };
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (new URL(url).origin === origin) return route.fallback();
    reject("external HTTP", url);
    await route.abort("blockedbyclient");
  });
  await context.routeWebSocket("**/*", async (socket) => {
    const url = new URL(socket.url());
    if (url.origin === origin.replace(/^http:/, "ws:") && url.pathname === "/_next/webpack-hmr") {
      socket.connectToServer();
      return;
    }
    reject("unexpected WebSocket", socket.url());
    await socket.close({ code: 1008, reason: "Fixture captures allow only owned HMR" });
  });
  const controlledHover = testInfo.title.startsWith("S2 hover");
  await page.clock.install({ time: new Date(controlledHover ? NOW - 1_000 : NOW) });
  if (controlledHover) await page.clock.pauseAt(new Date(NOW));
  await page.clock.setFixedTime(new Date(NOW));
});
test.afterEach(async ({ page, unmockedApiRequests }) => {
  expect(unexpectedNetwork.get(page)).toEqual([]);
  if (unmockedApiRequests.length) {
    appendFileSync(
      join(captureRun().dir, "network.jsonl"),
      `${JSON.stringify({ unmockedApiRequests })}\n`,
    );
  }
  expect(unmockedApiRequests).toEqual([]);
});

const okSource = (
  source: string,
  label: string,
  provider: QuotaProvider,
  ...used: number[]
): Extract<QuotaSourceResult, { status: "ok" }> => ({
  provider,
  source,
  label,
  fetchedAt: new Date(NOW - 12_000).toISOString(),
  status: "ok",
  plan: provider === "claude" ? "max" : null,
  windows: used.map((usedPercent, index) => ({
    label: index === 0 ? "5h" : "weekly",
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetsAt: index === 0 ? new Date(NOW + 72 * 60_000).toISOString() : null,
  })),
});

const errorSource = (
  source: string,
  label: string,
  error: QuotaErrorKind,
  provider: QuotaProvider = "codex",
): Extract<QuotaSourceResult, { status: "error" }> => ({
  provider,
  source,
  label,
  fetchedAt: new Date(NOW - 60_000).toISOString(),
  status: "error",
  error,
  message: `${error} from the usage endpoint`,
  httpStatus: 429,
});

const TOKENS: TokenUsageWindowSummary[] = [
  {
    window: "today",
    since: new Date(NOW - 3_600_000).toISOString(),
    byProvider: [
      {
        provider: "claude",
        sessionCount: 9,
        totals: {
          inputTokens: 412_000,
          outputTokens: 186_000,
          totalTokens: 20_200_000,
          cacheReadInputTokens: 18_400_000,
        },
        byModel: [
          {
            model: "opus",
            sessionCount: 6,
            totals: { inputTokens: 301_000, outputTokens: 142_000, totalTokens: 15_500_000 },
          },
        ],
      },
    ],
  },
];
const ALL_WINDOWS: TokenUsageWindowSummary[] = (["today", "7d", "30d"] as const).map((window) => ({
  ...TOKENS[0]!,
  window,
}));

const USAGE_STATES = {
  "01-all-ok": {
    quotas: [
      okSource("claude-work", "work@example.test", "claude", 71, 48),
      okSource("claude-ops", "ops@example.test", "claude", 25, 12),
    ],
  },
  "02-running-hot": { quotas: [okSource("claude-work", "work@example.test", "claude", 82, 60)] },
  "03-at-limit": { quotas: [okSource("claude-work", "work@example.test", "claude", 96, 31)] },
  "04-some-failed": {
    quotas: [
      okSource("claude-work", "work@example.test", "claude", 71),
      errorSource("codex", "codex", "rate_limited"),
    ],
  },
  "05-pending": { quotas: [errorSource("codex", "codex", "pending")] },
  "06-all-failed": {
    quotas: [
      errorSource("claude-work", "work@example.test", "http_error", "claude"),
      errorSource("codex", "codex", "rate_limited"),
    ],
  },
  "07-no-sources": { quotas: [] },
} satisfies Record<string, Pick<UsageReport, "quotas">>;

const ACCOUNTS: AuthAccountsResponse = {
  accounts: [
    {
      id: "claude-work",
      provider: "claude",
      displayName: "work@example.test",
      identity: { email: "work@example.test", organizationName: "Example Workspace" },
      createdAt: "2026-01-01T00:00:00.000Z",
      authenticated: true,
      status: "ready",
      limited: false,
      credential: "oauth",
    },
    {
      id: "claude-ops",
      provider: "claude",
      displayName: "ops@example.test",
      identity: { email: "ops@example.test", organizationName: "Example Workspace" },
      createdAt: "2026-01-01T00:00:00.000Z",
      authenticated: true,
      status: "ready",
      limited: false,
      credential: "oauth",
    },
    {
      id: "codex-new",
      provider: "codex",
      displayName: "New Codex account",
      createdAt: "2026-01-01T00:00:00.000Z",
      authenticated: false,
      status: "sign_in_required",
      limited: false,
      credential: "oauth",
    },
  ],
  pools: {
    claude: { defaultAccountId: "claude-work", defaultGeneration: 0, autoRotate: true },
    codex: { defaultAccountId: null, defaultGeneration: 0, autoRotate: false },
  },
};

const VERSION_STATES = {
  none: {},
  update: {},
  major: { available: [{ tag: "1.0.0", publishedAt: "2026-12-02T10:00:00.000Z" }] },
  dev: { current: "dev" },
  loading: {},
  error: {},
  stale: { stale: true, registryError: "Fixture registry unavailable" },
  empty: { available: [] },
  rolled_back: {
    updateFailure: { version: "0.43.0", failureKind: "rolled_back", initiator: "auto" },
  },
  install_unhealthy: {
    updateFailure: { version: "0.43.0", failureKind: "install_unhealthy", initiator: "auto" },
  },
  interrupted_unknown: {
    updateFailure: { version: "0.43.0", failureKind: "interrupted_unknown", initiator: "auto" },
  },
  restart_skipped: {
    updateFailure: { version: "0.43.0", failureKind: "restart_skipped", initiator: "auto" },
  },
} as const;

interface CaptureOptions {
  usage?: Pick<UsageReport, "quotas"> | "loading" | "error";
  tokens?: TokenUsageWindowSummary[];
  accounts?: AuthAccountsResponse | "loading" | "error";
  version?: keyof typeof VERSION_STATES;
  daemon?: "unknown" | "offline";
  platform?: "checking" | "error" | "unconfigured";
  resources?: "warning" | "critical" | "unavailable";
  autoUpdate?: boolean;
  initiator?: "auto" | "manual";
  sessions?: SpurSessionView[];
  preserveThemeOnReload?: boolean;
  rootFontSize?: 12 | 16 | 20;
}

const READY_ACCOUNTS: AuthAccountsResponse = {
  ...ACCOUNTS,
  accounts: ACCOUNTS.accounts.map((account) => ({
    ...account,
    authenticated: true,
    status: "ready",
  })),
};

const BAR_STATES = {
  "01-ready": {},
  "02-daemon-unknown": { daemon: "unknown" },
  "03-platform-checking": { platform: "checking" },
  "04-warning": { resources: "warning" },
  "05-critical": { resources: "critical" },
  "06-normal-quota": {},
  "07-quota-75": { usage: USAGE_STATES["02-running-hot"] },
  "08-quota-90": { usage: USAGE_STATES["03-at-limit"] },
  "09-partial-failure": { usage: USAGE_STATES["04-some-failed"] },
  "10-all-failed": { usage: USAGE_STATES["06-all-failed"] },
  "11-no-sources": { usage: USAGE_STATES["07-no-sources"] },
  "12-loading": { usage: "loading" },
  "13-signin-attention": { accounts: ACCOUNTS },
  "14-update": { version: "update" },
  "15-major": { version: "major" },
  "16-rolled-back": { version: "rolled_back" },
  "17-unhealthy": { version: "install_unhealthy" },
  "18-interrupted": { version: "interrupted_unknown" },
  "19-restart-required": { version: "restart_skipped" },
} satisfies Record<string, CaptureOptions>;

const captureData = new WeakMap<Page, { theme: Theme; options: CaptureOptions }>();

function json(body: unknown) {
  return { status: 200, contentType: "application/json", body: JSON.stringify(body) };
}

async function setup(page: Page, theme: Theme, options: CaptureOptions = {}) {
  captureData.set(page, { theme, options });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript(
    ({ value, preserve }) => {
      if (preserve && sessionStorage.getItem("footer-capture-theme-seeded")) return;
      localStorage.setItem("spur:theme", value);
      if (preserve) sessionStorage.setItem("footer-capture-theme-seeded", "1");
    },
    { value: theme, preserve: options.preserveThemeOnReload === true },
  );
  await mockSessions(page, options.sessions ?? []);
  await page.route(/\/api\/sessions(\?.*)?$/, async (route) => {
    if (options.daemon === "unknown") return;
    await route.fulfill(
      json({
        lifecycleInstanceId: "fixture-instance",
        sessions: options.sessions ?? [],
        projects: [],
        backlog: [],
        daemonAlive: options.daemon !== "offline",
      }),
    );
  });
  await page.route("/api/auth-accounts", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    if (options.accounts === "loading") return;
    if (options.accounts === "error") {
      return route.fulfill({ ...json({ error: "Fixture accounts unavailable" }), status: 503 });
    }
    await route.fulfill(json(options.accounts ?? READY_ACCOUNTS));
  });
  await page.route("**/api/usage", async (route) => {
    if (options.usage === "loading") return;
    if (options.usage === "error")
      return route.fulfill({ ...json({ error: "Fixture usage unavailable" }), status: 503 });
    await route.fulfill(
      json({
        generatedAt: INSTANT,
        tokens: options.tokens ?? TOKENS,
        ...(options.usage ?? USAGE_STATES["01-all-ok"]),
      }),
    );
  });
  await page.route("**/api/runtime/resources", (route) =>
    route.fulfill(
      json(
        options.resources === "unavailable"
          ? { available: false }
          : {
              available: true,
              cpuPercent: 24,
              memoryPercent: options.resources === "warning" ? 92 : 48,
              diskPercent: options.resources === "critical" ? 95 : 61,
            },
      ),
    ),
  );
  for (const provider of ["github", "gitlab"]) {
    await page.route(`/api/${provider}-status`, async (route) => {
      if (options.platform === "checking") return;
      await route.fulfill(
        json({
          ok: options.platform !== "error",
          configured: options.platform !== "unconfigured",
          requestedAt: INSTANT,
          ...(options.platform === "error"
            ? { error: "Fixture platform unavailable (HTTP 503)" }
            : {}),
        }),
      );
    });
  }
  await page.route("**/api/runtime/info", (route) =>
    route.fulfill(json({ version: options.version === "dev" ? "dev" : "0.42.1" })),
  );
  const version = options.version ?? "none";
  await page.route("**/api/runtime/versions", (route) => {
    if (version === "loading") return;
    if (version === "error")
      return route.fulfill({ ...json({ error: "Fixture registry unavailable" }), status: 503 });
    const state = VERSION_STATES[version];
    return route.fulfill(
      json({
        current: "0.42.1",
        autoUpdate: version === "none",
        available:
          version === "none"
            ? [{ tag: "0.42.1", publishedAt: "2026-01-01T00:00:00.000Z" }]
            : [
                { tag: "0.43.0", publishedAt: new Date(NOW - 7_200_000).toISOString() },
                { tag: "0.42.1", publishedAt: "2026-01-01T00:00:00.000Z" },
                { tag: "0.42.0", publishedAt: "2025-12-20T00:00:00.000Z" },
              ],
        ...state,
        ...(options.autoUpdate === undefined ? {} : { autoUpdate: options.autoUpdate }),
        ...("updateFailure" in state
          ? {
              updateFailure: {
                ...state.updateFailure,
                initiator: options.initiator ?? state.updateFailure.initiator,
              },
            }
          : {}),
      }),
    );
  });
  const readinessPaths =
    options.daemon === "unknown"
      ? ["/api/runtime/info", "/api/runtime/resources"]
      : ["/api/sessions"];
  const dashboardReady = Promise.all(
    readinessPaths.map((path) =>
      page.waitForResponse(
        (response) =>
          response.url() === `${captureRun().renderer.origin}${path}` && response.status() === 200,
      ),
    ),
  );
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("contentinfo").waitFor();
  await dashboardReady;
  await page.clock.runFor(150);
  if (options.daemon !== "unknown")
    await expect(page.getByRole("status", { name: "Loading dashboard", exact: true })).toBeHidden();
  compactLayout.set(page, (await page.getByTestId("more-slot").count()) === 1);
}

function slot(page: Page, id: SlotId): Locator {
  if (compactLayout.get(page)) return page.getByTestId(id);
  const names: Record<SlotId, string | RegExp> = {
    "status-slot": "Show aggregated system status",
    "quota-slot": "Usage",
    "version-slot": /^Show Spur version information/,
    "more-slot": "Theme",
  };
  return page.getByRole("button", {
    name: names[id],
    exact: typeof names[id] === "string",
    includeHidden: true,
  });
}

async function openSlot(page: Page, id: SlotId) {
  const trigger = slot(page, id);
  await expect(trigger).toBeVisible();
  if (await page.evaluate(() => matchMedia("(pointer: coarse)").matches)) await trigger.tap();
  else await trigger.click();
  await page.clock.runFor(150);
}

async function openAccounts(page: Page) {
  await page.keyboard.press("Escape");
  if (compactLayout.get(page)) {
    await openSlot(page, "more-slot");
    await page.getByRole("menuitem", { name: /Accounts/ }).click();
  } else {
    await page.getByRole("button", { name: "Manage agent accounts" }).click();
  }
  await page.clock.runFor(150);
  if (captureData.get(page)?.options.accounts !== "loading") {
    await expect(page.getByTestId("auth-accounts-loading")).toBeHidden();
  }
}

async function showStats(page: Page) {
  if (compactLayout.get(page)) await page.getByRole("tab", { name: "Stats" }).click();
  // Base UsageModal shows quota and token stats together.
}

async function shot(page: Page, name: string) {
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await page.clock.runFor(150);
  const imagePath = join(captureRun().dir, `${name}.png`);
  const pixels = await page.screenshot({
    path: imagePath,
    animations: "disabled",
    caret: "hide",
  });
  const data = captureData.get(page);
  const fixtureHash = createHash("sha256")
    .update(JSON.stringify({ data, USAGE_STATES, ACCOUNTS, VERSION_STATES, TOKENS }))
    .digest("hex");
  const renderedStyles = await page.evaluate(() => {
    const tupleKeys: string[] = [];
    const tuples: object[] = [];
    const samples: {
      tag: string;
      role: string | null;
      name: string;
      box: { x: number; y: number; width: number; height: number };
      tuple: number;
    }[] = [];
    const roots = document.querySelectorAll(
      'footer, [role="contentinfo"], [role="dialog"], [data-testid="sheet-scrim"]',
    );
    const elements = new Set<Element>();
    for (const root of roots) {
      elements.add(root);
      for (const child of root.querySelectorAll("*")) elements.add(child);
    }
    for (const element of elements) {
      const rect = element.getBoundingClientRect();
      const css = getComputedStyle(element);
      if (!rect.width || !rect.height || css.visibility !== "visible" || css.display === "none")
        continue;
      if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth)
        continue;
      const layers: {
        tag: string;
        background: string;
        opacity: string;
        filter: string;
        backdropFilter: string;
      }[] = [];
      let effectiveOpacity = 1;
      for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
        const layer = getComputedStyle(ancestor);
        effectiveOpacity *= Number(layer.opacity);
        layers.push({
          tag: ancestor.tagName.toLowerCase(),
          background: layer.backgroundColor,
          opacity: layer.opacity,
          filter: layer.filter,
          backdropFilter: layer.backdropFilter,
        });
      }
      const borders = ["Top", "Right", "Bottom", "Left"] as const;
      const before = getComputedStyle(element, "::before");
      const tuple = {
        color: css.color,
        background: css.backgroundColor,
        backgroundImage: css.backgroundImage,
        boxShadow: css.boxShadow,
        opacity: css.opacity,
        effectiveOpacity,
        before:
          before.content === "none" || before.content === "normal"
            ? null
            : {
                content: before.content,
                background: before.backgroundColor,
                backgroundImage: before.backgroundImage,
                opacity: before.opacity,
                position: before.position,
                zIndex: before.zIndex,
                pointerEvents: before.pointerEvents,
                width: before.width,
                height: before.height,
                top: before.top,
                right: before.right,
                bottom: before.bottom,
                left: before.left,
                boxSizing: before.boxSizing,
                backgroundClip: before.backgroundClip,
              },
        fill: css.fill,
        stroke: css.stroke,
        strokeWidth: css.strokeWidth,
        fontSize: css.fontSize,
        fontWeight: css.fontWeight,
        borders: borders.map((edge) => ({
          color: css[`border${edge}Color`],
          width: css[`border${edge}Width`],
          style: css[`border${edge}Style`],
        })),
        outline: {
          color: css.outlineColor,
          width: css.outlineWidth,
          style: css.outlineStyle,
          offset: css.outlineOffset,
        },
        disabled: element.matches(":disabled"),
        ariaDisabled: element.getAttribute("aria-disabled"),
        checked: element.matches(":checked"),
        ariaChecked: element.getAttribute("aria-checked"),
        selected: element.getAttribute("aria-selected"),
        hover: element.matches(":hover"),
        focusVisible: element.matches(":focus-visible"),
        layers,
      };
      const key = JSON.stringify(tuple);
      let index = tupleKeys.indexOf(key);
      if (index < 0) {
        index = tuples.length;
        tupleKeys.push(key);
        tuples.push(tuple);
      }
      samples.push({
        tag: element.tagName.toLowerCase(),
        role: element.getAttribute("role"),
        name:
          element.getAttribute("aria-label") ??
          element.getAttribute("title") ??
          [...element.childNodes]
            .filter((node) => node.nodeType === Node.TEXT_NODE)
            .map((node) => node.textContent)
            .join("")
            .trim(),
        box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        tuple: index,
      });
    }
    return { tuples, samples };
  });
  appendFileSync(
    join(captureRun().dir, "captures.jsonl"),
    `${JSON.stringify({
      state: name,
      base: captureRun().base,
      rendererHead: captureRun().renderer.head,
      rendererSource: captureRun().renderer.sourceRoot,
      producerHead: captureRun().producerHead,
      producerSourceHash: captureRun().producerSourceHash,
      imagePath,
      imageHash: createHash("sha256").update(pixels).digest("hex"),
      fixtureHash,
      viewport: page.viewportSize(),
      theme: data?.theme,
      input: await page.evaluate(() =>
        matchMedia("(pointer: coarse)").matches ? "touch" : "mouse",
      ),
      footer:
        (await page.getByRole("contentinfo").count()) === 1
          ? await page.getByRole("contentinfo").evaluate((element) => {
              const css = getComputedStyle(element);
              const rect = element.getBoundingClientRect();
              return {
                height: rect.height,
                paddingLeft: css.paddingLeft,
                paddingRight: css.paddingRight,
              };
            })
          : null,
      instant: INSTANT,
      browserTime: await page.evaluate(() => new Date().toISOString()),
      timezone: "UTC",
      locale: "en-US",
      evidence: "mocked presentation only",
      layout: compactLayout.get(page) ? "compact footer" : "base predecessor controls",
      renderedStyles,
    })}\n`,
  );
}

async function shortPanel(
  page: Page,
  theme: Theme,
  view: "stats" | "accounts",
  rootFontSize: 12 | 16 | 20 = 16,
  expectedTouch = false,
) {
  const accounts = structuredClone(ACCOUNTS);
  const accountCount = rootFontSize === 12 ? 36 : 18;
  const modelCount = rootFontSize === 12 ? 48 : 24;
  for (let index = 0; index < accountCount; index += 1)
    accounts.accounts.push({
      ...ACCOUNTS.accounts[0]!,
      id: `claude-extra-${index}`,
      displayName: `fixture-${index}@example.test`,
      identity: { email: `fixture-${index}@example.test`, organizationName: "Example Workspace" },
    });
  const tokens = structuredClone(TOKENS);
  const provider = tokens[0]!.byProvider[0]!;
  provider.byModel = Array.from({ length: modelCount }, (_, index) => ({
    ...provider.byModel[0]!,
    model: `fixture-model-${index}`,
  }));
  await setup(page, theme, { accounts, tokens, rootFontSize });
  await page.addStyleTag({ content: `html { font-size: ${rootFontSize}px; }` });
  if (view === "accounts") await openAccounts(page);
  else {
    await openSlot(page, "quota-slot");
    await showStats(page);
  }
  const panel =
    view === "stats"
      ? page.getByRole("dialog", { name: "Usage" })
      : compactLayout.get(page)
        ? page.getByRole("dialog", { name: "Accounts" })
        : page.getByTestId("auth-accounts-popover");
  const viewport = page.viewportSize()!;
  const touch = await page.evaluate(
    () => matchMedia("(hover: none) and (pointer: coarse)").matches,
  );
  expect(touch).toBe(expectedTouch);
  const suffix =
    (rootFontSize === 16 && !touch && viewport.height === 640) || viewport.width === 390
      ? `${viewport.width}-${theme}`
      : `${viewport.width}x${viewport.height}-root${rootFontSize}-${touch ? "touch" : "mouse"}-${theme}`;
  const finalRow = page.getByText(
    view === "stats"
      ? `fixture-model-${modelCount - 1}`
      : `fixture-${accountCount - 1}@example.test`,
    { exact: true },
  );
  await expect(finalRow).toBeVisible();
  await shot(page, `G1-short-${view}-${suffix}`);
  const header = await panel
    .getByRole("heading", { name: view === "stats" ? "Usage" : "Accounts", exact: true })
    .boundingBox();
  if (!header) throw new Error("Panel header geometry unavailable");
  const geometry = await panel.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const scroller = [element, ...element.querySelectorAll("*")].find((node) => {
      const css = getComputedStyle(node);
      return /auto|scroll/.test(css.overflowY) && node.scrollHeight > node.clientHeight;
    });
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
    return {
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
      width: rect.width,
      height: rect.height,
      rootFontSize: getComputedStyle(document.documentElement).fontSize,
      footerHeight: document.querySelector("footer")?.getBoundingClientRect().height,
      marginBottom: getComputedStyle(element).marginBottom,
      maxHeight: getComputedStyle(element).maxHeight,
      pointerCoarse: matchMedia("(hover: none) and (pointer: coarse)").matches,
      scrollable: Boolean(scroller),
      scrollTop: scroller?.scrollTop ?? 0,
    };
  });
  await test.info().attach("short-panel geometry", {
    body: JSON.stringify({ ...geometry, header }),
    contentType: "application/json",
  });
  expect(header.y).toBeGreaterThanOrEqual(0);
  expect(header.y + header.height).toBeLessThanOrEqual(viewport.height);
  expect(geometry.top).toBeGreaterThanOrEqual(0);
  expect(geometry.bottom).toBeLessThanOrEqual(viewport.height);
  expect(geometry.left).toBeGreaterThanOrEqual(0);
  expect(geometry.right).toBeLessThanOrEqual(viewport.width);
  expect(geometry.rootFontSize).toBe(`${rootFontSize}px`);
  expect(geometry.footerHeight).toBe(rootFontSize * 1.5);
  expect(geometry.pointerCoarse).toBe(touch);
  if (compactLayout.get(page) && viewport.width >= 640) {
    expect(geometry.width).toBe(view === "stats" ? 640 : 400);
    expect(geometry.marginBottom).toBe(touch ? "23px" : "7px");
    expect(geometry.height).toBeLessThanOrEqual(
      Math.min(640, viewport.height - rootFontSize * 1.5 - (touch ? 23 : 7)),
    );
    if (viewport.height === 900) expect(geometry.height).toBe(640);
  }
  expect(geometry.scrollable).toBe(true);
  expect(geometry.scrollTop).toBeGreaterThan(0);
  await expect(finalRow).toBeInViewport({ ratio: 1 });
  await shot(page, `G1-short-${view}-scrolled-${suffix}`);
}

async function asymmetricInsets(page: Page, theme: Theme) {
  await setup(page, theme);
  const footer = page.getByRole("contentinfo");
  for (const [left, right] of [
    [44, 12],
    [12, 44],
  ] as const) {
    await footer.evaluate(
      (element, insets) => {
        const style = (element as HTMLElement).style;
        style.setProperty("--safe-left", `${insets.left}px`);
        style.setProperty("--safe-right", `${insets.right}px`);
        style.setProperty("--safe-bottom", "0px");
      },
      { left, right },
    );
    if (compactLayout.get(page)) {
      await expect(footer).toHaveCSS("padding-left", `${Math.max(20, left)}px`);
      await expect(footer).toHaveCSS("padding-right", `${Math.max(20, right)}px`);
      const bounds = await footer.locator("button").evaluateAll((buttons) =>
        buttons.map((button) => {
          const rect = button.getBoundingClientRect();
          return { left: rect.left, right: rect.right };
        }),
      );
      for (const rect of bounds) {
        expect(rect.left).toBeGreaterThanOrEqual(left);
        expect(rect.right).toBeLessThanOrEqual(390 - right);
      }
    }
    await shot(page, `G2-insets-${left}-${right}-${theme}`);
  }
}

async function dismissal(page: Page, theme: Theme, method: "x" | "scrim" | "outside") {
  await setup(page, theme);
  await openSlot(page, "quota-slot");
  await expect(page.getByRole("dialog", { name: "Usage" })).toBeVisible();
  if (method === "x") await page.getByRole("button", { name: "Close usage", exact: true }).click();
  else if (method === "scrim") {
    if (compactLayout.get(page))
      await page.getByTestId("sheet-scrim").click({ position: { x: 12, y: 60 } });
    else await page.getByRole("dialog", { name: "Usage" }).click({ position: { x: 2, y: 2 } });
  } else {
    if (compactLayout.get(page)) {
      const target = page.getByRole("textbox", { name: "Filter sessions" });
      await target.click();
      await expect(target).toBeFocused();
    } else await page.getByRole("dialog", { name: "Usage" }).click({ position: { x: 2, y: 2 } });
  }
  await expect(page.getByRole("dialog", { name: "Usage" })).toBeHidden();
  if (method !== "outside" || !compactLayout.get(page))
    await expect(slot(page, "quota-slot")).toBeFocused();
  await shot(page, `G3-dismiss-${method}-${page.viewportSize()?.width}-${theme}`);
}

interface ThemeMediaRecord {
  sequence: number;
  documentId: string;
  kind: "init" | "listener-add" | "listener-remove" | "native-event" | "root" | "step";
  objectId: string;
  matches: boolean;
  eventMatches: boolean | null;
  listenerId: number | null;
  step: string | null;
  theme: string;
  stored: string | null;
  clockDomain: "page controlled";
  date: string;
  performanceNow: number;
}

type ThemeProbeWindow = Window & {
  footerThemeProbeRecord: (record: ThemeMediaRecord) => Promise<void>;
  footerThemeProbe: {
    records: ThemeMediaRecord[];
    mark: (step: string) => void;
    identity: () => { matchMediaUnchanged: boolean; providerPrototypesUnchanged: boolean };
    restore: () => void;
  };
};

async function installThemeProbe(page: Page) {
  const path = join(captureRun().dir, "theme-native-media.jsonl");
  let sequence = 0;
  appendFileSync(
    path,
    `${JSON.stringify({ kind: "runner-budget", timeoutMs: test.info().timeout, deadlineOwner: "test runner", providerCallbackInvocation: "UNOBSERVED" })}\n`,
  );
  await page.exposeBinding("footerThemeProbeRecord", (_source, record: unknown) => {
    appendFileSync(path, `${JSON.stringify({ receiveSequence: ++sequence, record })}\n`);
  });
  await page.addInitScript(() => {
    const target = window as ThemeProbeWindow;
    const query = "(prefers-color-scheme: dark)";
    const nativeMatchMedia = window.matchMedia;
    const addDescriptor = Object.getOwnPropertyDescriptor(
      EventTarget.prototype,
      "addEventListener",
    )!;
    const removeDescriptor = Object.getOwnPropertyDescriptor(
      EventTarget.prototype,
      "removeEventListener",
    )!;
    const nativeAdd = EventTarget.prototype.addEventListener;
    const nativeRemove = EventTarget.prototype.removeEventListener;
    const early = nativeMatchMedia.call(window, query);
    const nativePrototype = Object.getPrototypeOf(early);
    const ids = new WeakMap<MediaQueryList, string>();
    ids.set(early, "OBSERVER-1");
    const listeners = new WeakMap<object, number>();
    const providerObservers: { media: MediaQueryList; observer: EventListener }[] = [];
    const records: ThemeMediaRecord[] = [];
    const documentId = crypto.randomUUID();
    let sequence = 0;
    let providerCount = 0;
    let listenerCount = 0;
    const record = (
      kind: ThemeMediaRecord["kind"],
      media: MediaQueryList,
      eventMatches: boolean | null = null,
      listenerId: number | null = null,
      step: string | null = null,
    ) => {
      const entry: ThemeMediaRecord = {
        sequence: ++sequence,
        documentId,
        kind,
        objectId: ids.get(media)!,
        matches: media.matches,
        eventMatches,
        listenerId,
        step,
        theme: document.documentElement?.dataset.theme ?? "dark",
        stored: localStorage.getItem("spur:theme"),
        clockDomain: "page controlled",
        date: new Date().toISOString(),
        performanceNow: performance.now(),
      };
      records.push(entry);
      void target.footerThemeProbeRecord(entry);
    };
    const earlyObserver = (event: MediaQueryListEvent) =>
      record("native-event", early, event.matches);
    nativeAdd.call(early, "change", earlyObserver as EventListener);
    const observeProvider = (media: MediaQueryList) => {
      if (ids.has(media)) return;
      ids.set(media, `PROVIDER-MQL-${++providerCount}`);
      const observer: EventListener = (event) =>
        record("native-event", media, (event as MediaQueryListEvent).matches);
      providerObservers.push({ media, observer });
      nativeAdd.call(media, "change", observer);
    };
    const listenerId = (listener: EventListenerOrEventListenerObject | null) => {
      if (listener === null) return null;
      let id = listeners.get(listener);
      if (id === undefined) {
        id = ++listenerCount;
        listeners.set(listener, id);
      }
      return id;
    };
    Object.defineProperty(EventTarget.prototype, "addEventListener", {
      ...addDescriptor,
      value: function (
        this: EventTarget,
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ) {
        if (this instanceof MediaQueryList && this.media === query && type === "change") {
          observeProvider(this);
          record("listener-add", this, null, listenerId(listener));
        }
        return nativeAdd.call(this, type, listener, options);
      },
    });
    Object.defineProperty(EventTarget.prototype, "removeEventListener", {
      ...removeDescriptor,
      value: function (
        this: EventTarget,
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | EventListenerOptions,
      ) {
        if (this instanceof MediaQueryList && this.media === query && type === "change") {
          observeProvider(this);
          record("listener-remove", this, null, listenerId(listener));
        }
        return nativeRemove.call(this, type, listener, options);
      },
    });
    const rootObserver = new MutationObserver((mutations) => {
      if (mutations.some((mutation) => mutation.target === document.documentElement))
        record("root", early);
    });
    rootObserver.observe(document, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-theme", "style"],
    });
    target.footerThemeProbe = {
      records,
      mark: (step) => {
        record("step", early, null, null, step);
        for (const { media } of providerObservers) record("step", media, null, null, step);
      },
      identity: () => ({
        matchMediaUnchanged: window.matchMedia === nativeMatchMedia,
        providerPrototypesUnchanged: providerObservers.every(
          ({ media }) => Object.getPrototypeOf(media) === nativePrototype,
        ),
      }),
      restore: () => {
        Object.defineProperty(EventTarget.prototype, "addEventListener", addDescriptor);
        Object.defineProperty(EventTarget.prototype, "removeEventListener", removeDescriptor);
        nativeRemove.call(early, "change", earlyObserver as EventListener);
        for (const { media, observer } of providerObservers)
          nativeRemove.call(media, "change", observer);
        rootObserver.disconnect();
      },
    };
    record("init", early);
  });
}

async function themePersistence(page: Page, theme: Theme, diagnostic = false) {
  if (diagnostic) await installThemeProbe(page);
  await setup(page, theme, { preserveThemeOnReload: true });
  const selected = theme === "dark" ? "Light" : "Dark";
  await openSlot(page, "more-slot");
  const choice = page.getByRole("radio", { name: selected, exact: true });
  await choice.focus();
  await page.keyboard.press("Space");
  await expect(choice).toHaveAttribute("aria-checked", "true");
  expect(await page.evaluate(() => localStorage.getItem("spur:theme"))).toBe(
    selected.toLowerCase(),
  );
  await expect(choice).toBeFocused();
  await shot(page, `G4-theme-${selected}-keyboard-${theme}-${page.viewportSize()?.width}`);
  const sessionsReady = page.waitForResponse(
    (response) =>
      response.url() === `${captureRun().renderer.origin}/api/sessions` &&
      response.status() === 200,
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("contentinfo").waitFor();
  await sessionsReady;
  await page.clock.runFor(150);
  await expect(page.getByRole("status", { name: "Loading dashboard", exact: true })).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.dataset.theme ?? "dark")).toBe(
    selected.toLowerCase(),
  );
  await openSlot(page, "more-slot");
  await expect(page.getByRole("radio", { name: selected, exact: true })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await shot(page, `G4-theme-${selected}-persists-under-${theme}-${page.viewportSize()?.width}`);
  const auto = compactLayout.get(page)
    ? page.getByRole("radio", { name: "Auto", exact: true })
    : page.getByRole("checkbox", { name: "Auto theme" });
  if (diagnostic)
    await page.evaluate(() =>
      (window as ThemeProbeWindow).footerThemeProbe.mark("before-auto-click"),
    );
  await auto.click();
  if (diagnostic) {
    await expect(auto).toHaveAttribute("aria-checked", "true");
    expect(await page.evaluate(() => localStorage.getItem("spur:theme"))).toBe("auto");
    const darkStart = await page.evaluate(() => {
      const probe = (window as ThemeProbeWindow).footerThemeProbe;
      probe.mark("after-auto-click-before-dark-media");
      return probe.records.length;
    });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.evaluate(() =>
      (window as ThemeProbeWindow).footerThemeProbe.mark("dark-media-acknowledged"),
    );
    await page.clock.runFor(150);
    const immediateRootMatched = await page.evaluate(
      () => (document.documentElement.dataset.theme ?? "dark") === "dark",
    );
    appendFileSync(
      join(captureRun().dir, "theme-native-media.jsonl"),
      `${JSON.stringify({ kind: "diagnostic-immediate-read", immediateRootMatched, providerCallbackInvocation: "UNOBSERVED", oldFailureCause: "UNRESOLVED" })}\n`,
    );
    await expect
      .poll(
        () =>
          page.evaluate(
            (start) =>
              (window as ThemeProbeWindow).footerThemeProbe.records
                .slice(start)
                .some(
                  (record) =>
                    record.kind === "native-event" &&
                    record.objectId === "OBSERVER-1" &&
                    record.eventMatches === true,
                ),
            darkStart,
          ),
        { timeout: 5_000 },
      )
      .toBe(true);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme ?? "dark"), {
        timeout: 5_000,
      })
      .toBe("dark");
    await shot(page, "G12-Auto-native-dark-event-and-root-1440-light");
    const lightStart = await page.evaluate(() => {
      const probe = (window as ThemeProbeWindow).footerThemeProbe;
      probe.mark("before-light-media");
      return probe.records.length;
    });
    await page.emulateMedia({ colorScheme: "light" });
    await page.evaluate(() =>
      (window as ThemeProbeWindow).footerThemeProbe.mark("light-media-acknowledged"),
    );
    await page.clock.runFor(150);
    await expect
      .poll(
        () =>
          page.evaluate(
            (start) =>
              (window as ThemeProbeWindow).footerThemeProbe.records
                .slice(start)
                .some(
                  (record) =>
                    record.kind === "native-event" &&
                    record.objectId === "OBSERVER-1" &&
                    record.eventMatches === false,
                ),
            lightStart,
          ),
        { timeout: 5_000 },
      )
      .toBe(true);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme), { timeout: 5_000 })
      .toBe("light");
    await expect(auto).toHaveAttribute("aria-checked", "true");
    expect(await page.evaluate(() => localStorage.getItem("spur:theme"))).toBe("auto");
    expect(
      await page.evaluate(() => (window as ThemeProbeWindow).footerThemeProbe.identity()),
    ).toEqual({
      matchMediaUnchanged: true,
      providerPrototypesUnchanged: true,
    });
    await shot(page, "G12-Auto-native-light-event-and-root-1440-light");
    await page.evaluate(() => (window as ThemeProbeWindow).footerThemeProbe.restore());
    return;
  }
  await page.emulateMedia({ colorScheme: "dark" });
  await page.clock.runFor(150);
  expect(await page.evaluate(() => document.documentElement.dataset.theme ?? "dark")).toBe("dark");
  await page.emulateMedia({ colorScheme: "light" });
  await page.clock.runFor(150);
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("light");
  await shot(page, `G4-theme-Auto-media-change-${theme}-${page.viewportSize()?.width}`);
}

async function cachedUsageFailure(page: Page, theme: Theme) {
  await setup(page, theme);
  test.skip(
    !compactLayout.get(page),
    "Baseline UsageModal has no background poll; its healthy report is the semantic predecessor",
  );
  await openSlot(page, "quota-slot");
  const meter = page.getByRole("meter", { name: "5h", exact: true }).first();
  await expect(meter).toHaveAttribute("aria-valuenow", "71");
  await page.route("**/api/usage", (route) =>
    route.fulfill({ ...json({ error: "Fixture background usage unavailable" }), status: 503 }),
  );
  const failed = page.waitForResponse(
    (response) => response.url().endsWith("/api/usage") && response.status() === 503,
  );
  await page.clock.fastForward(60_001);
  await failed;
  await page.clock.runFor(2_000);
  await expect(meter).toHaveAttribute("aria-valuenow", "71");
  await expect(page.getByRole("status", { name: "Loading usage", exact: true })).toBeHidden();
  await expect(page.getByText("Could not load usage", { exact: true })).toBeHidden();
  await shot(page, `G5-cached-usage-background-error-${page.viewportSize()?.width}-${theme}`);
}

const SECTION_ERROR = "Cannot remove account claude-ops: session runtime is live or unconfirmed";
async function sectionAlert(page: Page, theme: Theme, provider: "claude" | "codex" = "claude") {
  await setup(page, theme, { accounts: ACCOUNTS });
  const message = provider === "claude" ? SECTION_ERROR : "Failed to update Codex rotation";
  const path =
    provider === "claude" ? "**/api/auth-accounts/claude-ops" : "**/api/auth-pools/codex";
  await page.route(path, (route) => route.fulfill({ ...json({ error: message }), status: 409 }));
  await openAccounts(page);
  if (provider === "claude") {
    await page.getByRole("button", { name: "Remove ops@example.test", exact: true }).click();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
  } else
    await page.getByRole("checkbox", { name: "Auto-rotate Codex accounts", exact: true }).click();
  const alert = page.getByRole("alert").filter({ hasText: message });
  await expect(alert).toHaveText(message);
  if (compactLayout.get(page)) await expect(alert).toHaveCSS("border-top-width", "1px");
  const rect = await alert.boundingBox();
  expect(rect?.width).toBeGreaterThan(0);
  const textFits = await alert.evaluate((element) => element.scrollWidth <= element.clientWidth);
  expect(textFits).toBe(true);
  await shot(page, `G6-section-${provider}-error-${page.viewportSize()?.width}-${theme}`);
  if (provider === "claude")
    await expect(
      page.getByRole("button", { name: "Remove ops@example.test", exact: true }),
    ).toBeFocused();
}

async function signInLifecycle(page: Page, theme: Theme, outcome: "complete" | "cancel") {
  const accounts = structuredClone(ACCOUNTS);
  await setup(page, theme, { accounts });
  let cancelled = false;
  const login = {
    accountId: "codex-new",
    status: outcome === "complete" ? "ready" : "pending",
    method: "device",
    stage: "authorize",
    userCode: "FIXTURE",
    url: "https://example.test/device",
  };
  await page.route("**/api/auth-accounts/codex-new/login", (route) => {
    if (outcome === "complete") {
      const account = accounts.accounts.find((entry) => entry.id === "codex-new")!;
      account.status = "ready";
      account.authenticated = true;
      account.identity = { email: "verified@example.test" };
    }
    return route.fulfill(json(login));
  });
  await page.route("**/api/auth-accounts/codex-new/login-status", (route) =>
    route.fulfill(json(login)),
  );
  await page.route("**/api/auth-accounts/codex-new/login-input", async (route) => {
    const input: unknown = route.request().postDataJSON();
    cancelled =
      typeof input === "object" && input !== null && "cancel" in input && input.cancel === true;
    await route.fulfill(json({ accountId: "codex-new", status: "sign-in-required" }));
  });
  await openAccounts(page);
  await page.getByRole("button", { name: "Sign in New Codex account", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /Sign in Codex/ });
  await dialog.getByRole("button", { name: "Continue", exact: true }).click();
  if (outcome === "complete") {
    await expect(dialog.getByText(/Signed in/).first()).toBeVisible();
    await shot(page, `G7-signin-verified-${page.viewportSize()?.width}-${theme}`);
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
  } else {
    await expect(dialog.getByText("FIXTURE", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  }
  await expect(dialog).toBeHidden();
  if (outcome === "cancel") expect(cancelled).toBe(true);
  const signIn = page.getByRole("button", { name: "Sign in New Codex account", exact: true });
  if (outcome === "cancel") await expect(signIn).toBeVisible();
  else await expect(signIn).toHaveCount(0);
  await shot(page, `G7-signin-${outcome}-returned-${page.viewportSize()?.width}-${theme}`);
}

async function dialogLayer(page: Page, theme: Theme) {
  await setup(page, theme, { version: "update" });
  await openSlot(page, "version-slot");
  await page.getByRole("button", { name: "Switch Spur to 0.43.0", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Switch Spur version" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Switch Spur to 0.43.0", exact: true }),
  ).toBeVisible();
  await shot(page, `G8-dialog-Escape-preserves-parent-${page.viewportSize()?.width}-${theme}`);
  await page.keyboard.press("Escape");
  await expect(slot(page, "version-slot")).toBeFocused();
}

async function cronLaunch(page: Page, theme: Theme) {
  await setup(page, theme);
  await page.route(/\/api\/cron(?:\?.*)?$/, (route) =>
    route.fulfill(json({ projects: [], eventsSince: null })),
  );
  if (compactLayout.get(page)) {
    await openSlot(page, "more-slot");
    await page.getByRole("menuitem", { name: "Cron jobs", exact: true }).click();
  } else await page.getByRole("button", { name: "Cron jobs", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Cron", exact: true })).toBeVisible();
  await shot(page, `G9-cron-modal-open-${page.viewportSize()?.width}-${theme}`);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Cron", exact: true })).toBeHidden();
}

async function switchRecovery(page: Page, theme: Theme) {
  await setup(page, theme, { version: "update" });
  let switched = false;
  await page.route("**/api/runtime/versions/switch", async (route) => {
    switched = true;
    await route.fulfill({ ...json({ accepted: true, version: "0.43.0" }), status: 202 });
  });
  await page.route("**/api/runtime/info", (route) =>
    route.fulfill(json({ version: switched ? "0.43.0" : "0.42.1" })),
  );
  await page.route("**/api/runtime/versions", (route) =>
    route.fulfill(
      json({
        current: switched ? "0.43.0" : "0.42.1",
        autoUpdate: false,
        available: [
          { tag: "0.43.0", publishedAt: new Date(NOW - 7_200_000).toISOString() },
          { tag: "0.42.1", publishedAt: "2026-01-01T00:00:00.000Z" },
        ],
      }),
    ),
  );
  await openSlot(page, "version-slot");
  await page.getByRole("button", { name: "Switch Spur to 0.43.0", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Switch Spur version" })
    .getByRole("button", { name: "Switch", exact: true })
    .click();
  await expect(page.getByTestId("version-switch-overlay")).toBeVisible();
  const reloaded = page.waitForEvent("domcontentloaded");
  // Observe the new document before accepting its initial query; old polling is not readiness.
  const sessionsReady = page
    .waitForEvent("framenavigated", (frame) => frame === page.mainFrame())
    .then(() =>
      page.waitForResponse(
        (response) =>
          response.url() === `${captureRun().renderer.origin}/api/sessions` &&
          response.status() === 200,
      ),
    );
  await page.clock.runFor(3_100);
  await reloaded;
  await page.getByRole("contentinfo").waitFor();
  await sessionsReady;
  await page.clock.runFor(150);
  await expect(page.getByRole("status", { name: "Loading dashboard", exact: true })).toBeHidden();
  await expect(page.getByTestId("version-switch-overlay")).toBeHidden();
  expect(
    await page.evaluate(() => sessionStorage.getItem("spur.version-switch.target")),
  ).toBeNull();
  await expect(slot(page, "version-slot")).toContainText("0.43.0");
  await shot(page, `G10-switch-recovery-${page.viewportSize()?.width}-${theme}`);
}

async function barStates(
  page: Page,
  theme: Theme,
  group: "health" | "quota" | "version",
  part: 0 | 1,
) {
  const entries = Object.entries(BAR_STATES);
  const groups = {
    health: entries.slice(0, 6),
    quota: entries.slice(6, 13),
    version: entries.slice(13),
  };
  for (const [state, options] of groups[group].slice(part * 4, (part + 1) * 4)) {
    await setup(page, theme, options);
    await shot(page, `S6-${state}-${page.viewportSize()?.width}-${theme}`);
  }
}

async function usageStates(page: Page, theme: Theme, group: "board" | "source", part: 0 | 1 | 2) {
  const width = page.viewportSize()?.width;
  const states: Record<string, CaptureOptions["usage"]> = {
    ...USAGE_STATES,
    "08-loading": "loading",
    "09-fetch-error": "error",
    "source-zero-window": { quotas: [okSource("claude-work", "work@example.test", "claude")] },
  };
  const errors: QuotaErrorKind[] = [
    "no_credentials",
    "expired",
    "unauthorized",
    "rate_limited",
    "http_error",
    "network_error",
    "unparsable",
    "pending",
  ];
  for (const error of errors) {
    states[`source-${error}`] = {
      quotas: [
        errorSource("claude-work", "managed@example.test", error, "claude"),
        errorSource("codex", "host", error),
        errorSource("unknown", "unmapped", error),
      ],
    };
  }
  const entries = Object.entries(states).filter(
    ([state]) => state.startsWith("source-") === (group === "source"),
  );
  for (const [state, usage] of entries.slice(part * 4, (part + 1) * 4)) {
    await setup(page, theme, { usage });
    await openSlot(page, "quota-slot");
    if (usage === "error") await page.clock.runFor(2_000);
    if (usage === "loading")
      await expect(page.getByRole("status", { name: "Loading usage", exact: true })).toBeVisible();
    else if (usage === "error")
      await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    else if (usage && usage.quotas.length > 0)
      await expect(page.getByText(usage.quotas[0]!.label, { exact: true }).first()).toBeVisible();
    else await expect(page.getByText("No quota sources", { exact: true })).toBeVisible();
    await shot(page, `S9-usage-${state}-${width}-${theme}`);
  }
}

async function accountStates(page: Page, theme: Theme, part: 0 | 1) {
  const width = page.viewportSize()?.width;
  const states: Record<string, CaptureOptions["accounts"]> = {
    "01-normal": ACCOUNTS,
    "02-remove-confirm": ACCOUNTS,
    "03-empty": { accounts: [], pools: {} },
    "04-loading": "loading",
    "05-load-failure": "error",
    "source-pending-error-limited": {
      ...ACCOUNTS,
      accounts: ACCOUNTS.accounts.map((account, index) => ({
        ...account,
        status: index === 0 ? "pending" : index === 1 ? "error" : "ready",
        limited: index === 2,
      })),
    },
  };
  for (const [state, accounts] of Object.entries(states).slice(part * 4, (part + 1) * 4)) {
    await setup(page, theme, { accounts });
    await openAccounts(page);
    if (accounts === "error") await page.clock.runFor(2_000);
    if (state === "02-remove-confirm") {
      await page.getByRole("button", { name: "Remove ops@example.test", exact: true }).click();
    }
    await shot(page, `S8-accounts-${state}-${width}-${theme}`);
  }
  if (part === 0) return;
  await setup(page, theme, {
    usage: { quotas: [errorSource("claude-work", "work@example.test", "expired", "claude")] },
  });
  await openSlot(page, "quota-slot");
  await shot(page, `S8-accounts-06-usage-signin-${width}-${theme}`);
}

async function statsStates(page: Page, theme: Theme, state: "populated" | "missing" | "empty") {
  const tokens = { populated: ALL_WINDOWS, missing: TOKENS, empty: [] }[state];
  await setup(page, theme, { tokens });
  await openSlot(page, "quota-slot");
  await showStats(page);
  for (const window of ["Today", "7D", "30D"]) {
    await page
      .getByRole(compactLayout.get(page) ? "radio" : "button", { name: window, exact: true })
      .click();
    await page.mouse.move(720, 100);
    await shot(page, `S3-stats-${state}-${window}-${page.viewportSize()?.width}-${theme}`);
  }
}

async function versionStates(page: Page, theme: Theme, group: "release" | "registry" | "notice") {
  const versions = Object.keys(VERSION_STATES) as (keyof typeof VERSION_STATES)[];
  const ranges = { release: [0, 4], registry: [4, 8], notice: [8, 12] } as const;
  for (const version of versions.slice(...ranges[group])) {
    await setup(page, theme, { version });
    await openSlot(page, "version-slot");
    if (version === "error") await page.clock.runFor(2_000);
    await shot(page, `S7-version-${version}-${page.viewportSize()?.width}-${theme}`);
  }
}

async function accountMutations(page: Page, theme: Theme, group: "pool" | "manage", part: 0 | 1) {
  const actions = group === "pool" ? (["rotate", "switch"] as const) : (["remove", "add"] as const);
  const action = actions[part];
  for (const phase of ["pending", "error", "success"] as const) {
    const accounts = structuredClone(ACCOUNTS);
    await setup(page, theme, { accounts });
    const path =
      action === "add"
        ? "/api/auth-accounts"
        : action === "remove"
          ? "/api/auth-accounts/claude-ops"
          : "/api/auth-pools/claude";
    await page.route(path, async (route) => {
      if (route.request().method() === "GET") return route.fallback();
      if (phase === "pending") return;
      if (phase === "error")
        return route.fulfill({ ...json({ error: `Fixture ${action} failed` }), status: 503 });
      if (action === "rotate") accounts.pools.claude!.autoRotate = false;
      if (action === "switch") accounts.pools.claude!.defaultAccountId = "claude-ops";
      if (action === "remove")
        accounts.accounts = accounts.accounts.filter((account) => account.id !== "claude-ops");
      await route.fulfill(
        json(action === "add" ? { account: { id: "fixture-added", createdAt: INSTANT } } : {}),
      );
    });
    await openAccounts(page);
    if (action === "rotate")
      await page.getByRole("checkbox", { name: "Auto-rotate Claude accounts" }).click();
    if (action === "switch")
      await page.getByRole("button", { name: "Switch Claude to ops@example.test" }).click();
    if (action === "remove") {
      await page.getByRole("button", { name: "Remove ops@example.test", exact: true }).click();
      await page.getByRole("button", { name: "Remove", exact: true }).click();
    }
    if (action === "add")
      await page.getByRole("button", { name: "+ Add Claude account", exact: true }).click();
    await page.clock.runFor(200);
    if (phase === "pending") {
      await expect(
        page.getByRole("checkbox", { name: "Auto-rotate Claude accounts" }),
      ).toBeDisabled();
    } else if (phase === "error") {
      await expect(page.getByText(`Fixture ${action} failed`, { exact: true })).toBeVisible();
    } else if (action === "rotate") {
      await expect(
        page.getByRole("checkbox", { name: "Auto-rotate Claude accounts" }),
      ).not.toBeChecked();
    } else if (action === "switch") {
      await expect(
        page
          .getByRole("listitem")
          .filter({ hasText: "ops@example.test" })
          .getByRole("img", { name: "In use" }),
      ).toBeVisible();
    } else if (action === "remove") {
      await expect(
        page.getByRole("button", { name: "Remove ops@example.test", exact: true }),
      ).toHaveCount(0);
    } else {
      await expect(page.getByRole("dialog", { name: "Add Claude account" })).toBeVisible();
    }
    await shot(page, `S8-${action}-${phase}-${page.viewportSize()?.width}-${theme}`);
  }
  if (group !== "manage" || part !== 0) return;
  await setup(page, theme, { accounts: ACCOUNTS });
  await openAccounts(page);
  await page.getByRole("button", { name: "Remove ops@example.test", exact: true }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await shot(page, `S8-remove-cancel-${page.viewportSize()?.width}-${theme}`);
}

async function versionMutations(
  page: Page,
  theme: Theme,
  group: "auto" | "switch" | "failure" | "recovery",
  part: 0 | 1,
  autoPhase?: "pending" | "error" | "success",
) {
  if (group === "auto")
    for (const phase of autoPhase ? [autoPhase] : (["pending", "error", "success"] as const)) {
      await setup(page, theme, { version: "update" });
      await page.route("**/api/runtime/auto-update", async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        if (phase === "pending") return;
        await route.fulfill(
          phase === "error"
            ? { ...json({ error: "Fixture auto-update failed" }), status: 503 }
            : json({ autoUpdate: true }),
        );
      });
      await openSlot(page, "version-slot");
      if (compactLayout.get(page) || (await slot(page, "version-slot").isVisible())) {
        await page.getByRole("checkbox", { name: "Auto update", exact: true }).click();
        await page.clock.runFor(200);
        const autoUpdate = page.getByRole("checkbox", { name: "Auto update", exact: true });
        if (phase === "pending") await expect(autoUpdate).toBeDisabled();
        if (phase === "success") await expect(autoUpdate).toBeChecked();
        if (phase === "error") {
          const alert = page.getByTestId("version-auto-update-error");
          await expect(alert).toHaveText("Fixture auto-update failed");
          if (compactLayout.get(page)) {
            await expect(alert).toHaveAttribute("role", "alert");
            await expect(alert).toHaveCSS("border-top-width", "1px");
            await expect(alert).toHaveCSS("padding-left", "8px");
            await expect(alert).toHaveCSS("padding-top", "6px");
          }
        }
      }
      await shot(page, `S7-auto-${phase}-${page.viewportSize()?.width}-${theme}`);
    }
  if (group === "switch")
    for (const phase of ["idle", "pending", "error"] as const) {
      await setup(page, theme, { version: "update" });
      await page.route("**/api/runtime/versions/switch", async (route) => {
        if (phase === "pending") return;
        await route.fulfill({ ...json({ error: "Fixture version switch failed" }), status: 503 });
      });
      await openSlot(page, "version-slot");
      if (compactLayout.get(page) || (await slot(page, "version-slot").isVisible())) {
        await page.getByRole("button", { name: "Switch Spur to 0.43.0", exact: true }).click();
        if (phase !== "idle")
          await page
            .getByRole("dialog", { name: "Switch Spur version" })
            .getByRole("button", { name: "Switch", exact: true })
            .click();
        await page.clock.runFor(200);
        const dialog = page.getByRole("dialog", { name: "Switch Spur version" });
        if (phase === "pending")
          await expect(
            dialog.getByRole("button", { name: "Switching version", exact: true }),
          ).toBeDisabled();
        else if (phase === "error")
          await expect(
            dialog.getByText("Switch failed. Check the daemon log and try again.", { exact: true }),
          ).toBeVisible();
        else
          await expect(dialog.getByRole("button", { name: "Switch", exact: true })).toBeEnabled();
      }
      await shot(page, `S7-switch-${phase}-${page.viewportSize()?.width}-${theme}`);
    }
  if (group !== "failure" && group !== "recovery") return;
  const versions =
    group === "failure"
      ? (["rolled_back", "install_unhealthy"] as const)
      : (["interrupted_unknown", "restart_skipped"] as const);
  const version = versions[part];
  for (const mode of ["auto-paused", "auto-on", "manual"] as const) {
    await setup(page, theme, {
      version,
      autoUpdate: mode === "auto-on",
      initiator: mode === "manual" ? "manual" : "auto",
    });
    await openSlot(page, "version-slot");
    await shot(page, `S7-${version}-${mode}-${page.viewportSize()?.width}-${theme}`);
  }
}

async function usageRetries(
  page: Page,
  theme: Theme,
  group: "retry" | "signin",
  retryOutcome?: "pending" | "error" | "success",
) {
  if (group === "retry")
    for (const outcome of retryOutcome
      ? [retryOutcome]
      : (["pending", "error", "success"] as const)) {
      await setup(page, theme);
      let retried = false;
      await page.route("**/api/usage", async (route) => {
        if (retried && outcome === "pending") return;
        await route.fulfill(
          retried && outcome === "success"
            ? json({ generatedAt: INSTANT, tokens: TOKENS, ...USAGE_STATES["01-all-ok"] })
            : { ...json({ error: "Fixture usage unavailable" }), status: 503 },
        );
      });
      // Initial fetches fail until the test activates Retry, including dev remounts.
      await page.reload();
      await openSlot(page, "quota-slot");
      await page.clock.runFor(2_000);
      const retry = page.getByRole("button", { name: "Retry", exact: true });
      await retry.waitFor({ state: "visible" });
      retried = true;
      await retry.click();
      await page.clock.runFor(outcome === "error" ? 2_000 : 200);
      if (outcome === "success")
        await expect(page.getByRole("meter", { name: "5h", exact: true }).first()).toBeVisible();
      if (outcome === "error")
        await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
      if (outcome === "pending" && compactLayout.get(page))
        await expect(
          page.getByRole("status", { name: "Loading usage", exact: true }),
        ).toBeVisible();
      await shot(page, `S9-retry-${outcome}-${page.viewportSize()?.width}-${theme}`);
    }
  if (group === "signin")
    for (const target of ["managed", "host"] as const) {
      const source = target === "managed" ? "claude-work" : "codex";
      await setup(page, theme, {
        accounts: ACCOUNTS,
        usage: {
          quotas: [
            errorSource(
              source,
              `${target}@example.test`,
              "expired",
              target === "managed" ? "claude" : "codex",
            ),
          ],
        },
      });
      await page.route("**/api/auth-terminal-logins", (route) =>
        route.fulfill({ ...json({ error: "Fixture host terminal unavailable" }), status: 503 }),
      );
      await openSlot(page, "quota-slot");
      if (compactLayout.get(page))
        await page
          .getByRole("button", { name: `Sign in ${target}@example.test`, exact: true })
          .click();
      await page.clock.runFor(200);
      await shot(page, `S9-signin-${target}-${page.viewportSize()?.width}-${theme}`);
    }
}

async function statusStates(page: Page, theme: Theme, group: "system" | "platform", part: 0 | 1) {
  const states: Record<string, CaptureOptions> = {
    healthy: {},
    "platform-error": { platform: "error" },
    "ram-warning": { resources: "warning" },
    "disk-critical": { resources: "critical" },
    "daemon-unknown": { daemon: "unknown" },
    "daemon-offline": { daemon: "offline" },
    "resources-unavailable": { resources: "unavailable" },
    "platform-checking": { platform: "checking" },
    "platform-unconfigured": { platform: "unconfigured" },
    "platform-unconfigured-in-use": {
      platform: "unconfigured",
      sessions: [
        {
          ...SESSION,
          slots: {
            links: [{ label: "github-pr", url: "https://github.com/example/fixture/pull/1" }],
          },
        },
      ],
    },
  };
  const entries = Object.entries(states).filter(
    ([state]) => state.startsWith("platform-") === (group === "platform"),
  );
  for (const [state, options] of entries.slice(part * 4, (part + 1) * 4)) {
    await setup(page, theme, options);
    if (!compactLayout.get(page) && group === "platform") {
      if (state === "platform-unconfigured") {
        await expect(page.getByRole("button", { name: /^GitHub connection / })).toHaveCount(0);
        await expect(page.getByRole("button", { name: /^GitLab connection / })).toHaveCount(0);
        await openSlot(page, "status-slot");
        await shot(page, `S2-status-${state}-${page.viewportSize()?.width}-${theme}`);
        continue;
      }
      for (const provider of ["GitHub", "GitLab"] as const) {
        const trigger = page.getByRole("button", { name: new RegExp(`^${provider} connection `) });
        if (state === "platform-unconfigured-in-use" && provider === "GitLab") {
          await expect(trigger).toHaveCount(0);
          continue;
        }
        const touch = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
        const activate = () => (touch ? trigger.tap() : trigger.click());
        await activate();
        await expect(trigger).toHaveAttribute("aria-expanded", "true");
        if (options.platform === "checking") {
          await expect(
            page.getByText("Checking authentication and API availability.", { exact: true }),
          ).toBeVisible();
        } else if (options.platform === "error") {
          await expect(
            page.getByText("Fixture platform unavailable (HTTP 503)", { exact: true }),
          ).toBeVisible();
        } else await expect(page.getByText(/^Last request:/)).toBeVisible();
        await shot(
          page,
          `S2-status-${state}-${provider.toLowerCase()}-${page.viewportSize()?.width}-${theme}`,
        );
        const point = { x: page.viewportSize()!.width / 2, y: 300 };
        const outside = await trigger.locator("..").evaluate((container, point) => {
          const target = document.elementFromPoint(point.x, point.y);
          return {
            coarse: matchMedia("(hover: none) and (pointer: coarse)").matches,
            outside: target !== null && !container.contains(target),
            actionable:
              target !== null &&
              target.closest(
                'button, a, input, select, textarea, [role="button"], [contenteditable="true"]',
              ) !== null,
            tag: target?.tagName ?? null,
            role: target?.getAttribute("role") ?? null,
          };
        }, point);
        expect(outside.outside).toBe(true);
        expect(outside.actionable).toBe(false);
        await test.info().attach("platform outside qualification", {
          body: JSON.stringify({ provider, state, point, ...outside }),
          contentType: "application/json",
        });
        if (touch) {
          expect(outside.coarse).toBe(true);
          await page.touchscreen.tap(point.x, point.y);
        } else await page.mouse.click(point.x, point.y);
        await expect(trigger).toHaveAttribute("aria-expanded", "false");
        const popupBody = page.getByText(
          options.platform === "checking"
            ? "Checking authentication and API availability."
            : options.platform === "error"
              ? "Fixture platform unavailable (HTTP 503)"
              : /^Last request:/,
          { exact: options.platform !== "unconfigured" },
        );
        await expect(popupBody).toBeHidden();
      }
      continue;
    }
    await openSlot(page, "status-slot");
    await shot(page, `S2-status-${state}-${page.viewportSize()?.width}-${theme}`);
  }
}

async function unknownSystem(page: Page, theme: Theme) {
  await setup(page, theme, { daemon: "unknown" });
  await openSlot(page, "status-slot");
  const surface = compactLayout.get(page)
    ? page.getByRole("dialog", { name: "System status", exact: true })
    : page.getByText("System", { exact: true }).locator("../..");
  await expect(surface).toBeVisible();
  await expect(surface.getByText("System", { exact: true })).toBeVisible();
  await expect(surface.getByText("Unavailable", { exact: true })).toBeVisible();
  await expect(surface.getByLabel("Daemon unavailable unavailable", { exact: true })).toHaveText(
    "unavailable",
  );
  await expect(surface.getByLabel("CPU 24% healthy", { exact: true })).toHaveText("24%");
  await shot(page, `G11-unknown-system-open-${page.viewportSize()?.width}-${theme}`);
}

async function sharedCheckboxStates(page: Page, theme: Theme, entryOnly = false) {
  await setup(page, theme, { accounts: ACCOUNTS, sessions: [SESSION] });
  await page.route(`**/api/sessions/${SESSION.id}`, (route) => route.fulfill(json(SESSION)));
  await page.route(`**/api/sessions/${SESSION.id}/opened`, (route) =>
    route.fulfill(json({ ...SESSION, lastOpenedAt: INSTANT })),
  );
  await page.route(`**/api/sessions/${SESSION.id}/switch-auth`, () => undefined);
  await page.goto(`/sessions/${SESSION.id}`);
  if (entryOnly) {
    expect(compactLayout.get(page)).toBe(false);
    await expect(page.getByRole("button", { name: "Switch account", exact: true })).toBeVisible();
    await test.info().attach("NON_STATE_RESOURCE_PREP", {
      body: JSON.stringify({
        entry: `/sessions/${SESSION.id}`,
        purpose: "owned guarded page-entry qualification only",
        semanticStateCapture: false,
      }),
      contentType: "application/json",
    });
    return;
  }
  await page.getByRole("button", { name: "Switch account", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Switch Claude account" });
  const checkbox = dialog.getByRole("checkbox", {
    name: "Interrupt the request in flight",
    exact: true,
  });
  await shot(page, `S11-checkbox-off-${page.viewportSize()?.width}-${theme}`);
  await checkbox.check();
  await shot(page, `S11-checkbox-on-${page.viewportSize()?.width}-${theme}`);
  await checkbox.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await shot(page, `S11-checkbox-focus-${page.viewportSize()?.width}-${theme}`);
  await dialog.getByRole("radio", { name: /Auto/ }).check();
  await dialog.getByRole("button", { name: "Switch", exact: true }).click();
  await page.clock.runFor(200);
  await expect(checkbox).toBeDisabled();
  await shot(page, `S11-checkbox-disabled-${page.viewportSize()?.width}-${theme}`);
}

async function themeStates(page: Page, theme: Theme, mode: "Auto" | "Light" | "Dark") {
  await setup(page, theme);
  await openSlot(page, "more-slot");
  const choice =
    !compactLayout.get(page) && mode === "Auto"
      ? page.getByRole("checkbox", { name: "Auto theme" })
      : page.getByRole("radio", { name: mode, exact: true });
  await choice.click();
  await shot(page, `S10-theme-${mode}-${page.viewportSize()?.width}-${theme}`);
  await choice.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowLeft");
  await shot(page, `S10-theme-${mode}-focus-${page.viewportSize()?.width}-${theme}`);
}

test.describe("footer baseline acquisition", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("B12 resource entry preparation", async ({ page }) =>
    sharedCheckboxStates(page, "dark", true));
  for (const phase of ["error", "success"] as const)
    test(`B12 Auto ${phase} light`, async ({ page }) =>
      versionMutations(page, "light", "auto", 0, phase));
  test("B12 Retry success light", async ({ page }) =>
    usageRetries(page, "light", "retry", "success"));
});

for (const theme of THEMES) {
  test.describe(`footer gap desktop ${theme}`, () => {
    test.use({ viewport: { width: 1440, height: 900 } });
    test(`G3 outside ${theme}`, async ({ page }) => dismissal(page, theme, "outside"));
    test(`G4 persistence ${theme}`, async ({ page }) => themePersistence(page, theme));
    test(`G5 cached background ${theme}`, async ({ page }) => cachedUsageFailure(page, theme));
    test(`G6 section alert ${theme}`, async ({ page }) => sectionAlert(page, theme));
    test(`G6 Codex section alert ${theme}`, async ({ page }) => sectionAlert(page, theme, "codex"));
    for (const outcome of ["complete", "cancel"] as const)
      test(`G7 signin ${outcome} ${theme}`, async ({ page }) =>
        signInLifecycle(page, theme, outcome));
    test(`G8 dialog layer ${theme}`, async ({ page }) => dialogLayer(page, theme));
    test(`G9 Cron launch ${theme}`, async ({ page }) => cronLaunch(page, theme));
    test(`G10 switch recovery ${theme}`, async ({ page }) => switchRecovery(page, theme));
    test(`G11 unknown system ${theme}`, async ({ page }) => unknownSystem(page, theme));
    if (theme === "light")
      test("G12 Auto native media diagnostic light", async ({ page }) =>
        themePersistence(page, theme, true));
  });
  test.describe(`footer gap phone ${theme}`, () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    test(`G2 asymmetric insets ${theme}`, async ({ page }) => asymmetricInsets(page, theme));
    for (const method of ["x", "scrim"] as const)
      test(`G3 ${method} ${theme}`, async ({ page }) => dismissal(page, theme, method));
    test(`G4 persistence ${theme}`, async ({ page }) => themePersistence(page, theme));
    test(`G5 cached background ${theme}`, async ({ page }) => cachedUsageFailure(page, theme));
    test(`G6 section alert ${theme}`, async ({ page }) => sectionAlert(page, theme));
    for (const outcome of ["complete", "cancel"] as const)
      test(`G7 signin ${outcome} ${theme}`, async ({ page }) =>
        signInLifecycle(page, theme, outcome));
    test(`G8 dialog layer ${theme}`, async ({ page }) => dialogLayer(page, theme));
    test(`G9 Cron launch ${theme}`, async ({ page }) => cronLaunch(page, theme));
    test(`G10 switch recovery ${theme}`, async ({ page }) => switchRecovery(page, theme));
    test(`G11 unknown system ${theme}`, async ({ page }) => unknownSystem(page, theme));
  });
  test.describe(`footer gap short ${theme}`, () => {
    test.use({ viewport: { width: 744, height: 640 } });
    for (const view of ["stats", "accounts"] as const)
      test(`G1 short ${view} ${theme}`, async ({ page }) => shortPanel(page, theme, view));
  });
  test.describe(`footer gap short phone ${theme}`, () => {
    test.use({ viewport: { width: 390, height: 480 }, hasTouch: true, isMobile: true });
    for (const view of ["stats", "accounts"] as const)
      test(`G1 short ${view} ${theme}`, async ({ page }) =>
        shortPanel(page, theme, view, 16, true));
  });
  test.describe(`footer fit normal ${theme}`, () => {
    test.use({ viewport: { width: 1440, height: 900 } });
    for (const view of ["stats", "accounts"] as const)
      test(`G1 normal ${view} ${theme}`, async ({ page }) => shortPanel(page, theme, view));
  });
  test.describe(`footer fit coarse ${theme}`, () => {
    test.use({ viewport: { width: 744, height: 640 }, hasTouch: true, isMobile: true });
    for (const view of ["stats", "accounts"] as const)
      test(`G1 root16 coarse ${view} ${theme}`, async ({ page }) =>
        shortPanel(page, theme, view, 16, true));
  });
  test.describe(`footer captures ${theme}`, () => {
    for (const id of ["more-slot", "quota-slot"] as const) {
      test(`S2 hover crosses ${id} gap ${theme}`, async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await setup(page, theme);
        test.skip(!compactLayout.get(page), "Base has no consolidated More/Usage hover panels");
        const trigger = page.getByTestId(id);
        await trigger.hover();
        await page.clock.runFor(100);
        const panel =
          id === "more-slot"
            ? page.getByRole("menu", { name: "More" })
            : page.getByRole("dialog", { name: "Usage" });
        await expect(panel).toBeVisible();
        const triggerBox = await trigger.boundingBox();
        const panelBox = await (id === "more-slot" ? panel.locator("..") : panel).boundingBox();
        if (!triggerBox || !panelBox) throw new Error("Hover geometry unavailable");
        const x = triggerBox.x + triggerBox.width / 2;
        const panelBottom = panelBox.y + panelBox.height;
        await test.info().attach("hover geometry", {
          body: JSON.stringify({
            trigger: triggerBox,
            panel: panelBox,
            gap: triggerBox.y - panelBottom,
          }),
          contentType: "application/json",
        });
        await shot(page, `S2-hover-${id}-open-${theme}`);
        await page.mouse.move(x, (triggerBox.y + panelBottom) / 2);
        await page.clock.runFor(16);
        await page.mouse.move(x, panelBottom - 2);
        await page.clock.runFor(200);
        await shot(page, `S2-hover-${id}-crossed-${theme}`);
        await expect(panel).toBeVisible();
        await page.mouse.move(720, 100);
        await page.clock.runFor(200);
        await expect(panel).toBeHidden();
        await trigger.click();
        await page.mouse.move(720, 100);
        await page.clock.runFor(200);
        await expect(panel).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(panel).toBeHidden();
        await expect(trigger).toBeFocused();
      });
    }

    test(`S1 closed bar at 1440, 1133, 744, 390 ${theme}`, async ({ page }) => {
      for (const [width, height] of [
        [1440, 900],
        [1133, 744],
        [744, 1133],
        [390, 844],
      ] as const) {
        await page.setViewportSize({ width, height });
        await setup(page, theme);
        if (compactLayout.get(page)) {
          await expect(page.getByRole("contentinfo")).toHaveCSS("height", "24px");
          await expect(page.getByRole("contentinfo")).toHaveCSS(
            "padding-left",
            width < 640 ? "20px" : "16px",
          );
        }
        await shot(page, `S1-closed-${width}-${theme}`);
      }
    });

    test(`S1 breakpoint and safe-area boundaries ${theme}`, async ({ page }) => {
      for (const width of [639, 640]) {
        for (const inset of [0, 34]) {
          await page.setViewportSize({ width, height: 640 });
          await setup(page, theme);
          const footer = page.getByRole("contentinfo");
          await footer.evaluate((element, value) => {
            (element as HTMLElement).style.setProperty("--safe-bottom", `${value}px`);
            (element as HTMLElement).style.setProperty("--safe-left", `${value}px`);
            (element as HTMLElement).style.setProperty("--safe-right", `${value}px`);
          }, inset);
          if (compactLayout.get(page)) {
            const padding = `${Math.max(width < 640 ? 20 : 16, inset)}px`;
            await expect(footer).toHaveCSS("height", "24px");
            await expect(footer).toHaveCSS("padding-left", padding);
            await expect(footer).toHaveCSS("padding-right", padding);
          }
          await shot(page, `S1-boundary-${width}-inset-${inset}-${theme}`);
        }
      }
    });

    test(`S2 S3 popovers at 1440 ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await setup(page, theme, { version: "update" });
      for (const id of ["status-slot", "version-slot", "more-slot", "quota-slot"] as const) {
        await openSlot(page, id);
        await shot(page, `S2-${id}-${theme}`);
        await page.keyboard.press("Escape");
      }
      await openSlot(page, "quota-slot");
      await showStats(page);
      await page.mouse.move(720, 100);
      await shot(page, `S3-stats-${theme}`);
      await page.keyboard.press("Escape");
      await openAccounts(page);
      await shot(page, `S8-accounts-${theme}`);
    });

    for (const group of ["release", "registry", "notice"] as const)
      test(`S7 version ${group} states ${theme}`, async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await versionStates(page, theme, group);
      });

    for (const part of [0, 1, 2] as const)
      test(`S9 usage board states ${theme} part${part}`, async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await usageStates(page, theme, "board", part);
      });

    for (const part of [0, 1, 2] as const)
      test(`S9 usage source states ${theme} part${part}`, async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await usageStates(page, theme, "source", part);
      });

    for (const group of ["health", "quota", "version"] as const)
      for (const part of [0, 1] as const)
        test(`S6 ${group} bar states ${theme} part${part}`, async ({ page }) => {
          await page.setViewportSize({ width: 1440, height: 900 });
          await barStates(page, theme, group, part);
        });

    for (const part of [0, 1] as const)
      test(`S8 all account board cells and source statuses ${theme} part${part}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await accountStates(page, theme, part);
      });

    for (const group of ["pool", "manage"] as const)
      for (const part of [0, 1] as const)
        test(`S8 account ${group} mutations ${theme} part${part}`, async ({ page }) => {
          await page.setViewportSize({ width: 1440, height: 900 });
          await accountMutations(page, theme, group, part);
        });

    for (const group of ["auto", "switch", "failure", "recovery"] as const)
      for (const part of group === "failure" || group === "recovery"
        ? ([0, 1] as const)
        : ([0] as const))
        test(`S7 version ${group} mutations ${theme} part${part}`, async ({ page }) => {
          await page.setViewportSize({ width: 1440, height: 900 });
          await versionMutations(page, theme, group, part);
        });

    for (const group of ["retry", "signin"] as const)
      test(`S9 retry and sign-in routing ${theme} ${group}`, async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await usageRetries(page, theme, group);
      });

    for (const state of ["populated", "missing", "empty"] as const)
      test(`S3 Stats windows and missing values ${theme} ${state}`, async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await statsStates(page, theme, state);
      });

    for (const group of ["system", "platform"] as const)
      for (const part of group === "system" ? ([0, 1] as const) : ([0] as const))
        test(`S2 status ${group} states ${theme} part${part}`, async ({ page }) => {
          await page.setViewportSize({ width: 1440, height: 900 });
          await statusStates(page, theme, group, part);
        });

    test(`S11 shared auth checkbox ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await sharedCheckboxStates(page, theme);
    });

    for (const mode of ["Auto", "Light", "Dark"] as const)
      test(`S10 theme selections and focus ${theme} ${mode}`, async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await themeStates(page, theme, mode);
      });
  });

  test.describe(`footer phone captures ${theme}`, () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test(`S4 sheets at 390 ${theme}`, async ({ page }) => {
      await setup(page, theme, { version: "update" });
      for (const id of SLOT_IDS) {
        await openSlot(page, id);
        await shot(page, `S4-${id}-${theme}`);
        if (compactLayout.get(page)) await page.touchscreen.tap(195, 60);
        else await page.keyboard.press("Escape");
      }
      await openAccounts(page);
      await shot(page, `S4-accounts-${theme}`);
    });

    for (const group of ["health", "quota", "version"] as const)
      for (const part of [0, 1] as const)
        test(`S6 phone ${group} bar states ${theme} part${part}`, async ({ page }) => {
          await barStates(page, theme, group, part);
        });

    for (const part of [0, 1, 2] as const)
      test(`S9 phone quota board states ${theme} part${part}`, async ({ page }) => {
        await usageStates(page, theme, "board", part);
      });

    for (const part of [0, 1, 2] as const)
      test(`S9 phone quota source states ${theme} part${part}`, async ({ page }) => {
        await usageStates(page, theme, "source", part);
      });

    for (const part of [0, 1] as const)
      test(`S8 phone account states ${theme} part${part}`, async ({ page }) => {
        await accountStates(page, theme, part);
      });

    for (const group of ["pool", "manage"] as const)
      for (const part of [0, 1] as const)
        test(`S8 phone account ${group} mutations ${theme} part${part}`, async ({ page }) => {
          await accountMutations(page, theme, group, part);
        });

    for (const group of ["auto", "switch", "failure", "recovery"] as const)
      for (const part of group === "failure" || group === "recovery"
        ? ([0, 1] as const)
        : ([0] as const))
        test(`S7 phone version ${group} mutations ${theme} part${part}`, async ({ page }) => {
          await versionMutations(page, theme, group, part);
        });

    for (const group of ["retry", "signin"] as const)
      test(`S9 phone retry and sign-in routing ${theme} ${group}`, async ({ page }) => {
        await usageRetries(page, theme, group);
      });

    for (const state of ["populated", "missing", "empty"] as const)
      test(`S3 phone Stats states ${theme} ${state}`, async ({ page }) => {
        await statsStates(page, theme, state);
      });

    for (const group of ["release", "registry", "notice"] as const)
      test(`S7 phone version ${group} states ${theme}`, async ({ page }) => {
        await versionStates(page, theme, group);
      });

    for (const group of ["system", "platform"] as const)
      for (const part of group === "system" ? ([0, 1] as const) : ([0] as const))
        test(`S2 phone status ${group} states ${theme} part${part}`, async ({ page }) => {
          await statusStates(page, theme, group, part);
        });

    test(`S11 phone shared auth checkbox ${theme}`, async ({ page }) => {
      await sharedCheckboxStates(page, theme);
    });

    for (const mode of ["Auto", "Light", "Dark"] as const)
      test(`S10 phone theme states ${theme} ${mode}`, async ({ page }) => {
        await themeStates(page, theme, mode);
      });
  });

  for (const [width, height] of [
    [744, 1133],
    [1133, 744],
  ] as const) {
    test.describe(`footer touch tablet ${width} ${theme}`, () => {
      test.use({ viewport: { width, height }, hasTouch: true, isMobile: true });

      if (width === 744 && theme === "dark")
        test("S5 tablet stacking hit test", async ({ page }) => {
          await setup(page, theme, { version: "update" });
          for (const id of ["version-slot", "more-slot"] as const) {
            await openSlot(page, id);
            await page.mouse.move(12, 12);
            await page.clock.runFor(500);
            const hit = await page.evaluate(() => {
              const fab = [...document.querySelectorAll('button[aria-label="Spawn Session"]')].find(
                (element) => getComputedStyle(element).position === "fixed",
              );
              const panel = [...document.querySelectorAll('[role="dialog"]')].find(
                (element) => element.getBoundingClientRect().height > 0,
              );
              const footer =
                document.querySelector('[role="contentinfo"]') ?? document.querySelector("footer");
              if (!fab || !panel || !footer) throw new Error("Stacking subjects missing");
              const f = fab.getBoundingClientRect();
              const p = panel.getBoundingClientRect();
              const left = Math.max(f.left, p.left),
                right = Math.min(f.right, p.right);
              const top = Math.max(f.top, p.top),
                bottom = Math.min(f.bottom, p.bottom);
              const point = { x: (left + right) / 2, y: (top + bottom) / 2 };
              const target = document.elementFromPoint(point.x, point.y);
              return {
                point,
                overlap: left < right && top < bottom,
                panelOwnsPoint: target !== null && panel.contains(target),
                target: target?.outerHTML.slice(0, 300),
                fabZ: getComputedStyle(fab).zIndex,
                fabOpacity: getComputedStyle(fab).opacity,
                footerZ: getComputedStyle(footer).zIndex,
                panelZ: getComputedStyle(panel).zIndex,
              };
            });
            await test.info().attach(`stacking-${id}`, {
              body: JSON.stringify(hit),
              contentType: "application/json",
            });
            expect(hit.overlap).toBe(true);
            expect(hit.panelOwnsPoint).toBe(true);
            await shot(page, `S5-stacking-${id}-${theme}`);
            await page.keyboard.press("Escape");
          }
        });

      test(`S5 every tablet panel ${width} ${theme}`, async ({ page }) => {
        await setup(page, theme, { version: "update" });
        await shot(page, `S5-closed-${width}-${theme}`);
        for (const id of SLOT_IDS) {
          await openSlot(page, id);
          await shot(page, `S5-${id}-${width}-${theme}`);
          await page.keyboard.press("Escape");
        }
        await openSlot(page, "quota-slot");
        await showStats(page);
        await shot(page, `S5-stats-${width}-${theme}`);
        await page.keyboard.press("Escape");
        await openAccounts(page);
        await shot(page, `S5-accounts-${width}-${theme}`);
      });
    });
  }
}

for (const rootFontSize of [12, 20] as const) {
  for (const touch of [false, true]) {
    test.describe(`footer fit root${rootFontSize} ${touch ? "coarse" : "mouse"}`, () => {
      test.use({ viewport: { width: 744, height: 640 }, hasTouch: touch, isMobile: touch });
      for (const view of ["stats", "accounts"] as const) {
        const theme = view === "stats" ? "dark" : "light";
        test(`G1 mixed ${view} ${theme}`, async ({ page }) =>
          shortPanel(page, theme, view, rootFontSize, touch));
      }
    });
  }
}
