import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StatusBar } from "@/components/StatusBar";
import { UsagePanel, type UsageTab } from "@/components/UsagePanel";
import type { SignInTarget } from "@/components/AuthSignInFlow";
import {
  ALERT_RETRY_CLASS,
  PANEL_BUTTON_WEIGHT_CLASS,
  TOUCH_BUTTON_CLASS,
} from "@/components/FooterPanel";
import { PRIMARY_BUTTON_CLASS } from "@/design/classes";
import type {
  AuthAccountsResponse,
  QuotaErrorKind,
  QuotaSourceResult,
  UsageReport,
} from "@/lib/types";

const NOW = Date.parse("2026-11-06T14:00:00.000Z");
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;

const okSource: QuotaSourceResult = {
  provider: "claude",
  source: "acc-default",
  label: "default",
  fetchedAt: at(-12_000),
  status: "ok",
  plan: "max",
  windows: [
    { label: "5h", usedPercent: 11, remainingPercent: 89, resetsAt: at(2 * HOUR + 4 * MIN) },
    { label: "weekly", usedPercent: 75, remainingPercent: 25, resetsAt: null },
    { label: "burst", usedPercent: 90, remainingPercent: 10, resetsAt: at(30 * MIN) },
  ],
};

const errorSource: QuotaSourceResult = {
  provider: "codex",
  source: "codex",
  label: "work",
  fetchedAt: at(-2 * MIN),
  status: "error",
  error: "rate_limited",
  message: "usage endpoint <b>rate</b> limited",
  httpStatus: 429,
};

const REPORT: UsageReport = {
  generatedAt: at(-12_000),
  quotas: [okSource, errorSource],
  tokens: [
    {
      window: "today",
      since: "2026-11-06T00:00:00.000Z",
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
              model: null,
              sessionCount: 1,
              totals: { inputTokens: 23_000, outputTokens: 13_000, totalTokens: 786_000 },
            },
            {
              model: "opus",
              sessionCount: 6,
              totals: { inputTokens: 301_000, outputTokens: 142_000, totalTokens: 15_500_000 },
            },
          ],
        },
      ],
    },
    {
      window: "7d",
      since: "2026-10-30T14:00:00.000Z",
      byProvider: [
        {
          provider: "codex",
          sessionCount: 3,
          totals: { inputTokens: 1_000, outputTokens: 2_000, totalTokens: 3_000 },
          byModel: [
            {
              model: "gpt-seven",
              sessionCount: 3,
              totals: { inputTokens: 1_000, outputTokens: 2_000, totalTokens: 3_000 },
            },
          ],
        },
      ],
    },
    { window: "30d", since: "2026-10-07T14:00:00.000Z", byProvider: [] },
  ],
};

const ACCOUNTS: AuthAccountsResponse = {
  accounts: [
    {
      id: "acc-managed",
      provider: "claude",
      displayName: "ops@x.com",
      createdAt: at(-HOUR),
      authenticated: false,
      status: "sign_in_required",
      limited: false,
      credential: "oauth",
    },
  ],
  pools: {
    claude: { defaultAccountId: null, defaultGeneration: 0, autoRotate: false },
    codex: { defaultAccountId: null, defaultGeneration: 0, autoRotate: false },
  },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Usage answers come from the queue in order; every other route has a fixed answer. */
function stubFetch(...usage: (Response | Promise<Response>)[]) {
  const queue = [...usage];
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/usage") {
      const next = queue.shift();
      if (!next) throw new Error("unexpected usage fetch");
      return Promise.resolve(next);
    }
    if (url === "/api/auth-accounts") return Promise.resolve(jsonResponse(ACCOUNTS));
    return Promise.resolve(jsonResponse({}, 404));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function wrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderReady(
  report: UsageReport = REPORT,
  tab: UsageTab = "quota",
  onSignIn = vi.fn<(target: SignInTarget) => void>(),
) {
  stubFetch(jsonResponse(report));
  render(<UsagePanel tab={tab} tabsId="usage" onSignIn={onSignIn} />, { wrapper: wrapper() });
  await waitFor(() =>
    expect(screen.queryByRole("status", { name: "Loading usage" })).not.toBeInTheDocument(),
  );
  return onSignIn;
}

describe("UsagePanel load states", () => {
  it("shows the centered loader while pending", () => {
    stubFetch(new Promise<Response>(() => undefined));
    render(<UsagePanel tab="quota" tabsId="usage" onSignIn={vi.fn()} />, { wrapper: wrapper() });
    expect(screen.getByRole("status", { name: "Loading usage" })).toBeInTheDocument();
  });

  it("shows the failure alert and Retry refetches", async () => {
    const fetchMock = stubFetch(jsonResponse({ error: "x" }, 502), jsonResponse(REPORT));
    render(<UsagePanel tab="quota" tabsId="usage" onSignIn={vi.fn()} />, { wrapper: wrapper() });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load usage");
    const retry = within(alert).getByRole("button", { name: "Retry" });
    expect(retry.className).toContain(ALERT_RETRY_CLASS);
    expect(retry.className).toContain(TOUCH_BUTTON_CLASS);
    // Board 04 draws the load-failure Retry bold, unlike the 400-weight source-row buttons.
    expect(retry.className).not.toContain(PANEL_BUTTON_WEIGHT_CLASS);
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(await screen.findByTestId("usage-group-claude")).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([input]) => String(input) === "/api/usage")).toHaveLength(
      2,
    );
  });
});

describe("UsagePanel quota", () => {
  it("groups sources by provider with one logo, name and ok/total each", async () => {
    await renderReady({
      ...REPORT,
      quotas: [okSource, { ...okSource, source: "acc-b", label: "bob@x.com" }, errorSource],
    });
    const claude = screen.getByTestId("usage-group-claude");
    const codex = screen.getByTestId("usage-group-codex");
    expect(claude.querySelectorAll("svg[data-provider]")).toHaveLength(1);
    expect(claude.querySelector("svg[data-provider]")).toHaveAttribute("data-provider", "claude");
    expect(codex.querySelectorAll("svg[data-provider]")).toHaveLength(1);
    expect(within(claude).getByText("2/2")).toBeInTheDocument();
    expect(within(codex).getByText("0/1")).toBeInTheDocument();
    expect(within(claude).getByText("Claude")).toBeInTheDocument();
    expect(within(claude).getByText("bob@x.com")).toBeInTheDocument();
    expect(codex.className).toContain("mt-2.5");
  });

  it("renders one-line window rows: label, meter, used %, short reset or dash", async () => {
    await renderReady({ ...REPORT, quotas: [okSource] });
    const meter = screen.getByRole("meter", { name: "5h" });
    const row = meter.parentElement!;
    expect(row.className).toContain("grid-cols-[52px_minmax(0,1fr)_40px_48px]");
    expect([...row.children].map((cell) => cell.textContent)).toEqual(["5h", "", "11%", "2h 4m"]);
    expect(row.lastElementChild).toHaveAttribute("title");
    const weekly = screen.getByRole("meter", { name: "weekly" }).parentElement!;
    expect(weekly.lastElementChild).toHaveTextContent("—");
    expect(weekly.lastElementChild).not.toHaveAttribute("title");
    expect(screen.getByText("max")).toHaveClass("uppercase");
    // Recent fetches read in seconds, as drawn ("12s ago").
    expect(screen.getByText("12s ago")).toHaveClass("text-[var(--color-text-tertiary)]");
    expect(screen.queryByText(/% left/)).not.toBeInTheDocument();
  });

  it("tones used % and meters at 75 and 90", async () => {
    await renderReady({ ...REPORT, quotas: [okSource] });
    expect(screen.getByRole("meter", { name: "5h" })).toHaveAttribute("data-tone", "normal");
    expect(screen.getByRole("meter", { name: "weekly" })).toHaveAttribute("data-tone", "attention");
    expect(screen.getByRole("meter", { name: "burst" })).toHaveAttribute("data-tone", "error");
    expect(screen.getByText("75%")).toHaveClass("text-[var(--color-status-attention)]");
    expect(screen.getByText("90%")).toHaveClass("text-[var(--color-status-error)]");
    expect(screen.getByText("11%")).toHaveClass("text-[var(--color-text-primary)]");
  });

  it("says no windows reported and No quota sources for the empty states", async () => {
    await renderReady({ ...REPORT, quotas: [{ ...okSource, windows: [] }] });
    expect(screen.getByText("no windows reported")).toBeInTheDocument();
    expect(screen.queryByRole("meter")).not.toBeInTheDocument();
  });

  it("shows No quota sources with no groups", async () => {
    await renderReady({ ...REPORT, quotas: [] });
    expect(screen.getByText("No quota sources")).toBeInTheDocument();
    expect(screen.queryByTestId(/usage-group-/)).not.toBeInTheDocument();
  });
});

describe("UsagePanel source error rows", () => {
  const withError = (error: QuotaErrorKind): QuotaSourceResult => ({
    ...errorSource,
    status: "error",
    error,
    message: "usage endpoint <b>rate</b> limited",
    httpStatus: 429,
  });

  it.each(["no_credentials", "expired", "unauthorized"] as const)(
    "%s shows only a primary Sign in",
    async (error) => {
      await renderReady({ ...REPORT, quotas: [withError(error)] });
      const row = screen.getByTestId("usage-source-codex-codex");
      const signIn = within(row).getByRole("button", { name: "Sign in work" });
      expect(signIn.className).toContain(PRIMARY_BUTTON_CLASS);
      // Board 04 draws source-row buttons at 400 (supersedes D15 "bold").
      expect(signIn.className.split(" ")).toContain(PANEL_BUTTON_WEIGHT_CLASS);
      expect(within(row).getAllByRole("button")).toHaveLength(1);
      expect(row).not.toHaveTextContent(/expired|unauthorized|credentials/);
    },
  );

  it.each([
    ["rate_limited", "rate limited", "text-[var(--color-status-attention)]"],
    ["network_error", "network error", "text-[var(--color-status-attention)]"],
    ["http_error", "http error", "text-[var(--color-status-error)]"],
    ["unparsable", "unparsable", "text-[var(--color-status-error)]"],
  ] as const)("%s shows the kind word and Retry", async (error, word, tone) => {
    const fetchMock = stubFetch(
      jsonResponse({ ...REPORT, quotas: [withError(error)] }),
      jsonResponse(REPORT),
    );
    render(<UsagePanel tab="quota" tabsId="usage" onSignIn={vi.fn()} />, { wrapper: wrapper() });
    const kind = await screen.findByText(word);
    expect(kind.className).toContain(tone);
    expect(kind.className).toContain("font-bold");
    expect(kind.querySelector("svg")).not.toBeNull();
    expect(kind).toHaveAttribute("title", "usage endpoint <b>rate</b> limited (HTTP 429)");
    expect(screen.queryByText("usage endpoint <b>rate</b> limited")).not.toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(retry.className.split(" ")).toContain(PANEL_BUTTON_WEIGHT_CLASS);
    await act(async () => {
      fireEvent.click(retry);
    });
    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([input]) => String(input) === "/api/usage")).toHaveLength(
        2,
      ),
    );
  });

  it("pending reads fetching", async () => {
    await renderReady({ ...REPORT, quotas: [withError("pending")] });
    const row = screen.getByTestId("usage-source-codex-codex");
    expect(within(row).getByText("fetching")).toHaveClass("text-[var(--color-text-secondary)]");
    expect(within(row).queryByRole("button")).toBeNull();
  });
});

describe("UsagePanel sign in target by source", () => {
  const expiredFrom = (provider: "claude" | "codex", source: string): QuotaSourceResult => ({
    ...errorSource,
    provider,
    source,
    label: source,
    error: "expired",
  });

  it("managed source opens its account sign-in", async () => {
    const onSignIn = await renderReady({
      ...REPORT,
      quotas: [expiredFrom("claude", "acc-managed")],
    });
    const signIn = await screen.findByRole("button", { name: "Sign in acc-managed" });
    await waitFor(() => expect(signIn).not.toBeDisabled());
    fireEvent.click(signIn);
    expect(onSignIn).toHaveBeenCalledWith({
      kind: "account",
      account: expect.objectContaining({ id: "acc-managed" }),
    });
  });

  it.each([
    ["claude", "default"],
    ["codex", "codex"],
  ] as const)("host %s source %s opens the host terminal", async (provider, source) => {
    const onSignIn = await renderReady({ ...REPORT, quotas: [expiredFrom(provider, source)] });
    fireEvent.click(screen.getByRole("button", { name: `Sign in ${source}` }));
    expect(onSignIn).toHaveBeenCalledWith({ kind: "host", provider });
  });

  it("unknown source disables Sign in", async () => {
    await renderReady({ ...REPORT, quotas: [expiredFrom("claude", "mystery")] });
    expect(screen.getByRole("button", { name: "Sign in mystery" })).toBeDisabled();
  });
});

describe("UsagePanel stats", () => {
  it("renders all 8 columns with optional ones hidden below sm and tertiary dashes", async () => {
    await renderReady(REPORT, "stats");
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("columnheader")).toHaveLength(8);
    for (const name of ["Cache read", "Cache write", "Reasoning"]) {
      expect(screen.getByRole("columnheader", { name })).toHaveClass("hidden", "sm:table-cell");
    }
    const dash = within(table).getAllByText("—")[0]!;
    expect(dash).toHaveClass("font-normal", "text-[var(--color-text-tertiary)]");
    expect(within(table).getByText("412K")).toBeInTheDocument();
    expect(within(table).getByText("18.4M")).toBeInTheDocument();
    expect(screen.getByText("default", { selector: "td span" })).toBeInTheDocument();
  });

  it("switches the token window and shows the since line", async () => {
    await renderReady(REPORT, "stats");
    expect(screen.getByText(/^since Nov 6 /)).toBeInTheDocument();
    // Board 04 #10: the Tokens head has no rule line.
    const head = screen.getByText("Tokens").parentElement!;
    expect(head.querySelector(".border-t")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "7D" }));
    expect(screen.getByText("gpt-seven")).toBeInTheDocument();
    expect(screen.queryByText("opus")).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "7D" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("radio", { name: "30D" }));
    expect(screen.getByText("No sessions in this window")).toBeInTheDocument();
  });
});

describe("Usage popover from the quota slot", () => {
  it("tabs and width: 400 on Quota, 640 on Stats; esc closes; Escape focuses the slot", async () => {
    stubFetch(jsonResponse(REPORT), jsonResponse(REPORT));
    render(<StatusBar onOpenCron={() => undefined} />, { wrapper: wrapper() });
    const slot = screen.getByTestId("quota-slot");
    fireEvent.click(slot);
    const dialog = screen.getByRole("dialog", { name: "Usage" });
    expect(dialog).not.toHaveAttribute("aria-modal");
    expect(dialog.className).toContain("w-[400px]");
    expect(dialog.className).toContain(
      "max-h-[min(640px,calc(100dvh_-_1.5rem_-_var(--footer-popover-margin)))]",
    );
    expect(screen.getByRole("tab", { name: "Quota" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("tab", { name: "Stats" }));
    expect(screen.getByRole("dialog", { name: "Usage" }).className).toContain("w-[640px]");
    fireEvent.click(screen.getByRole("button", { name: "Close usage" }));
    expect(screen.queryByRole("dialog", { name: "Usage" })).toBeNull();

    fireEvent.click(slot);
    document.body.focus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Usage" })).toBeNull();
    expect(document.activeElement).toBe(slot);
  });
});
