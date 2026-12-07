import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionRow } from "@/components/SessionRow.js";
import { PHONE_QUERY } from "@/hooks/useMediaQuery.js";
import type { DashboardSession, SpurSessionLink } from "@/lib/types.js";

const useSessionLinkPrInfoMock = vi.fn();

vi.mock("next/link", () => ({
  default: ({ children, href, ...props }: { children: ReactNode; href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/SessionLinkBadge.js", () => ({
  useSessionLinkPrInfo: (...args: Parameters<typeof useSessionLinkPrInfoMock>) =>
    useSessionLinkPrInfoMock(...args),
  SessionLinkBadge: ({ link }: { link: SpurSessionLink }) => {
    const pr = link.url.match(/\/pull\/(\d+)/);
    const tracker = link.url.match(/\/browse\/([A-Z]+-\d+)/);
    const text = pr ? `#${pr[1]}` : (tracker?.[1] ?? link.label);
    return <a href={link.url}>{text}</a>;
  },
}));

function makeSession(overrides?: Partial<DashboardSession>): DashboardSession {
  return {
    id: "api-a1",
    projectId: "api",
    projectName: "api",
    agent: "codex",
    title: "Remove row link strip",
    prompt: "Remove row link strip",
    startupAttachmentIds: [],
    branch: "feature/remove-row-link-strip",
    worktree: true,
    tmuxSession: "api-a1",
    status: "running",
    state: "needs_input",
    createdAt: "2026-05-10T09:00:00.000Z",
    updatedAt: "2026-05-10T09:00:00.000Z",
    lastActivityAt: "2026-05-10T09:00:00.000Z",
    runtimeAlive: true,
    workspaceExists: true,
    worktreePath: "/tmp/api-a1",
    services: [],
    artifacts: [],
    queuedMessages: {
      messages: [],
      awaitingPrompt: false,
    },
    sidecars: [],
    runningSidecars: [],
    links: [
      { label: "tracker", url: "https://jira.example.com/browse/WEBDEV-4617" },
      { label: "github-pr", url: "https://github.com/test/repo/pull/42" },
    ],
    hasServiceIssues: false,
    ...overrides,
  };
}

const onRestoreSession = vi.fn().mockResolvedValue(undefined);
const onCompleteSession = vi.fn().mockResolvedValue(undefined);
const onSessionAction = vi.fn().mockResolvedValue(undefined);

describe("SessionRow actions menu", () => {
  it("keeps completed tasks open and dispatches the existing close action", async () => {
    useSessionLinkPrInfoMock.mockReturnValue({ state: "none" });
    const session = makeSession({ state: "completed" });
    openMenu(session);
    expect(screen.getByRole("button", { name: "Open web terminal for api-a1" })).toBeEnabled();
    const close = screen.getByRole("menuitem", { name: "Close Session" });
    expect(close).toHaveAttribute(
      "title",
      "Stop the agent and services, delete artifacts, remove the worktree",
    );
    fireEvent.click(close);
    await waitFor(() => expect(onSessionAction).toHaveBeenCalledWith(session, "complete"));
  });
  beforeEach(() => {
    useSessionLinkPrInfoMock.mockReturnValue({ state: "none" });
    onSessionAction.mockReset();
    onSessionAction.mockResolvedValue(undefined);
  });

  function openMenu(session: DashboardSession) {
    render(
      <SessionRow
        session={session}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: `Actions for ${session.id}` }));
    return screen.getAllByRole("menuitem").map((item) => item.textContent);
  }

  it.each([
    [
      { status: "running", runtimeAlive: true },
      ["Desk agent", "Handoff", "Pause", "Restart session", "Close Session", "Kill"],
    ],
    [
      {
        status: "running",
        runtimeAlive: true,
        agent: "claude",
        auth: {
          sessionId: "s",
          provider: "claude",
          mode: "auto",
          accountId: null,
          effectiveAccountId: "work",
          generation: 0,
        },
      },
      ["Desk agent", "Handoff", "Pause", "Restart session", "Close Session", "Kill"],
    ],
    [
      { status: "running", runtimeAlive: true, workspaceExists: false },
      ["Pause", "Restart session", "Recover", "Close Session", "Kill"],
    ],
    [
      { status: "stopped", state: "stopped", runtimeAlive: false },
      ["Desk agent", "Handoff", "Restore", "Close Session", "Kill"],
    ],
    [
      {
        status: "budget_limited",
        state: "budget_limited",
        runtimeAlive: false,
        tokenUsageView: {
          status: "available",
          inputTokens: 10,
          outputTokens: 0,
          totalTokens: 10,
          provider: "codex",
          budget: 10,
          exhausted: true,
        },
      },
      ["Desk agent", "Continue anyway", "Close Session", "Kill"],
    ],
    [
      { status: "completed", state: "stopped", runtimeAlive: false },
      ["Desk agent", "Reopen", "Edit & Respawn"],
    ],
  ] as const)("shows detail-page predicates for %o", (overrides, labels) => {
    expect(openMenu(makeSession(overrides))).toEqual(labels);
  });

  it("dispatches restart and disables the trigger while it runs", async () => {
    let finish!: () => void;
    onSessionAction.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    openMenu(makeSession({ status: "running", runtimeAlive: true }));
    const trigger = screen.getByRole("button", { name: "Actions for api-a1" });
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("menuitem", { name: "Restart session" }));
    expect(onSessionAction).toHaveBeenCalledWith(
      expect.objectContaining({ id: "api-a1" }),
      "restart",
    );
    expect(trigger).toBeDisabled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    finish();
    await waitFor(() => expect(trigger).not.toBeDisabled());
  });

  it("reserves the slot without a trigger when no action applies", () => {
    const { container } = render(
      <SessionRow
        session={makeSession({
          status: "killed",
          state: "killed",
          runtimeAlive: true,
          workspaceExists: false,
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );
    expect(screen.queryByRole("button", { name: "Actions for api-a1" })).not.toBeInTheDocument();
    expect(container.querySelector('span[aria-hidden="true"].h-6.w-6')).not.toBeNull();
  });

  it("disables the trigger while a lifecycle transition is pending", () => {
    render(
      <SessionRow
        session={makeSession({ status: "stopped", state: "stopped", lifecyclePending: "pause" })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Actions for api-a1" });
    expect(trigger).toBeDisabled();
    fireEvent.click(trigger);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});

describe("SessionRow", () => {
  it.each(["errored", "running"] as const)(
    "offers Restore only for an exited agent, with status %s and a live pane",
    async (status) => {
      useSessionLinkPrInfoMock.mockReturnValue({ state: "none" });
      render(
        <SessionRow
          session={makeSession({ status, state: "error", runtimeAlive: true })}
          onCompleteSession={onCompleteSession}
          onRestoreSession={onRestoreSession}
          onSessionAction={onSessionAction}
        />,
      );

      const restore = screen.queryByRole("button", { name: "Restore session api-a1" });
      if (status === "errored") {
        expect(restore).toBeInTheDocument();
        fireEvent.click(restore!);
        await waitFor(() => expect(onRestoreSession).toHaveBeenCalledOnce());
      } else {
        expect(restore).not.toBeInTheDocument();
        expect(onRestoreSession).not.toHaveBeenCalled();
      }
    },
  );

  it("links budget-limited sessions to their approval action", () => {
    useSessionLinkPrInfoMock.mockReturnValue({ state: "none" });
    render(
      <SessionRow
        session={makeSession({
          status: "budget_limited",
          state: "budget_limited",
          runtimeAlive: false,
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );
    expect(screen.getByRole("link", { name: "Budget limited" })).toHaveAttribute(
      "href",
      expect.stringContaining("/sessions/"),
    );
    expect(screen.queryByRole("button", { name: "Restore" })).not.toBeInTheDocument();
  });
  beforeEach(() => {
    onCompleteSession.mockReset();
    onCompleteSession.mockResolvedValue(undefined);
    onRestoreSession.mockReset();
    onRestoreSession.mockResolvedValue(undefined);
  });

  it("renders tracker and PR badges alongside the merge action", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: "approved",
      ciStatus: "success",
      canMerge: true,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    render(
      <SessionRow
        session={makeSession()}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    expect(screen.getAllByRole("link")).toHaveLength(3);
    expect(screen.getByRole("link", { name: "Remove row link strip" })).toHaveAttribute(
      "href",
      "/sessions/api-a1",
    );
    expect(screen.getByRole("link", { name: /WEBDEV-4617/i })).toHaveAttribute(
      "href",
      "https://jira.example.com/browse/WEBDEV-4617",
    );
    expect(screen.getByRole("link", { name: /#42/ })).toHaveAttribute(
      "href",
      "https://github.com/test/repo/pull/42",
    );
    expect(screen.getByRole("button", { name: "Merge PR for api-a1" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Open web terminal for api-a1" }),
    ).not.toBeInTheDocument();
  });

  it("renders badges and the done action when PR state is merged", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "merged",
      reviewDecision: null,
      ciStatus: "success",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    render(
      <SessionRow
        session={makeSession()}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    expect(screen.getAllByRole("link")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Close session api-a1" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /WEBDEV-4617/i })).toHaveAttribute(
      "href",
      "https://jira.example.com/browse/WEBDEV-4617",
    );
    expect(screen.getByRole("link", { name: /#42/ })).toHaveAttribute(
      "href",
      "https://github.com/test/repo/pull/42",
    );
  });

  it("renders the done action when PR state is closed", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "closed",
      reviewDecision: null,
      ciStatus: null,
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    render(
      <SessionRow
        session={makeSession()}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    expect(screen.getByRole("button", { name: "Close session api-a1" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Merge PR for api-a1" })).not.toBeInTheDocument();
  });

  it("shows done rather than restore for a restorable session with a closed PR", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "closed",
      reviewDecision: null,
      ciStatus: null,
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    render(
      <SessionRow
        session={makeSession({
          runtimeAlive: false,
          tmuxSession: null,
          status: "errored",
          state: "error",
          error: "Agent runtime exited unexpectedly.",
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    expect(screen.getByRole("button", { name: "Close session api-a1" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Restore session api-a1" }),
    ).not.toBeInTheDocument();
  });

  it("shows interval wake timer details from the row marker", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: null,
      ciStatus: "pending",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    render(
      <SessionRow
        session={makeSession({
          intervalWake: {
            nextDueAt: new Date(Date.now() + 300_000).toISOString(),
            intervalMs: 300_000,
            message: "Check CI",
            stopCondition: "CI is green",
          },
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    fireEvent.click(screen.getByLabelText("Interval wake scheduled"));

    expect(screen.getByText("Interval wake")).toBeInTheDocument();
    expect(screen.getByText(/in \d+m/)).toBeInTheDocument();
    expect(screen.getByText("every 5m")).toBeInTheDocument();
    expect(screen.getByText("until CI is green")).toBeInTheDocument();
    expect(screen.getByText("Check CI")).toBeInTheDocument();
  });

  it("shows one-shot wake timer details from the row marker", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: null,
      ciStatus: "pending",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    render(
      <SessionRow
        session={makeSession({
          scheduledWake: {
            dueAt: new Date(Date.now() + 120_000).toISOString(),
            message: "Ask user for status",
          },
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    fireEvent.click(screen.getByLabelText("Wake scheduled"));

    expect(screen.getByText("Wake")).toBeInTheDocument();
    expect(screen.getByText(/in \d+m/)).toBeInTheDocument();
    expect(screen.getByText("Ask user for status")).toBeInTheDocument();
  });

  it("shows exact running sidecar names and links from the row marker", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: null,
      ciStatus: "pending",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    render(
      <SessionRow
        session={makeSession({
          runningSidecars: [
            { name: "isolated-ui", url: "http://127.0.0.1:5625/" },
            { name: "extremely-long-running-sidecar-name-for-overflow-verification" },
          ],
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    fireEvent.click(screen.getByLabelText("Running sidecars for api-a1"));

    expect(screen.getByText("Running Sidecars")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "isolated-ui" })).toHaveAttribute(
      "href",
      "http://127.0.0.1:5625/",
    );
    expect(
      screen.getByText("extremely-long-running-sidecar-name-for-overflow-verification"),
    ).toHaveClass("break-all");
    expect(
      screen.queryByRole("link", {
        name: "extremely-long-running-sidecar-name-for-overflow-verification",
      }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Start sidecar/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Stop sidecar/i })).not.toBeInTheDocument();
  });

  it("removes a ready sidecar link on refresh while retaining a running URL-less sidecar", () => {
    useSessionLinkPrInfoMock.mockReturnValue({ state: "none" });
    const props = { onCompleteSession, onRestoreSession, onSessionAction };
    const { rerender } = render(
      <SessionRow
        {...props}
        session={makeSession({
          sidecars: [
            {
              name: "detached",
              alive: false,
              tmuxSession: "detached",
              url: "https://ready.example.com/",
            },
          ],
          runningSidecars: [
            { name: "detached", url: "https://ready.example.com/" },
            { name: "worker" },
          ],
        })}
      />,
    );
    fireEvent.click(screen.getByLabelText("Running sidecars for api-a1"));
    expect(screen.getByRole("link", { name: "detached" })).toHaveAttribute(
      "href",
      "https://ready.example.com/",
    );
    rerender(
      <SessionRow {...props} session={makeSession({ runningSidecars: [{ name: "worker" }] })} />,
    );
    expect(screen.queryByRole("link", { name: "detached" })).not.toBeInTheDocument();
    expect(screen.getByText("worker")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "worker" })).not.toBeInTheDocument();
  });

  it("colors a dashboard sidecar age by ageWarn, not a fresh sidecar's age", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: null,
      ciStatus: "pending",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    render(
      <SessionRow
        session={makeSession({
          runningSidecars: [
            { name: "stale-sidecar", ageSeconds: 50_000, ageWarn: true },
            { name: "fresh-sidecar", ageSeconds: 5, ageWarn: false },
          ],
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    fireEvent.click(screen.getByLabelText("Running sidecars for api-a1"));

    const staleAge = screen.getByTestId("dashboard-sidecar-age-stale-sidecar");
    const freshAge = screen.getByTestId("dashboard-sidecar-age-fresh-sidecar");
    expect(staleAge).toHaveClass("text-[var(--color-status-attention)]");
    expect(freshAge).toHaveClass("text-[var(--color-text-tertiary)]");
    expect(freshAge).not.toHaveClass("text-[var(--color-status-attention)]");
  });

  it("shows daily wake timer details from the row marker", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: null,
      ciStatus: "pending",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    render(
      <SessionRow
        session={makeSession({
          dailyWake: {
            dailyAt: ["09:00", "17:00"],
            nextDueAt: new Date(Date.now() + 300_000).toISOString(),
            message: "Check daily state",
            stopCondition: "Daily checks done",
          },
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    fireEvent.click(screen.getByLabelText("Daily wake scheduled"));

    expect(screen.getByText("Daily wake")).toBeInTheDocument();
    expect(screen.getByText(/in \d+m/)).toBeInTheDocument();
    expect(screen.getByText("daily 09:00, 17:00")).toBeInTheDocument();
    expect(screen.getByText("until Daily checks done")).toBeInTheDocument();
    expect(screen.getByText("Check daily state")).toBeInTheDocument();
  });

  it("keeps wake and running sidecar popovers mutually exclusive", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: null,
      ciStatus: "pending",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    render(
      <SessionRow
        session={makeSession({
          dailyWake: {
            dailyAt: ["09:00"],
            nextDueAt: new Date(Date.now() + 300_000).toISOString(),
            message: "Check daily state",
          },
          runningSidecars: [{ name: "isolated-ui" }],
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    const wakeButton = screen.getByLabelText("Daily wake scheduled");
    const sidecarButton = screen.getByLabelText("Running sidecars for api-a1");

    fireEvent.click(wakeButton);

    expect(wakeButton).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Daily wake")).toBeInTheDocument();
    expect(screen.queryByText("Running Sidecars")).not.toBeInTheDocument();

    fireEvent.click(sidecarButton);

    expect(wakeButton).toHaveAttribute("aria-expanded", "false");
    expect(sidecarButton).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByText("Daily wake")).not.toBeInTheDocument();
    expect(screen.getByText("Running Sidecars")).toBeInTheDocument();
    expect(screen.getByText("isolated-ui")).toBeInTheDocument();
  });

  it("shows restore for restorable errored sessions", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: null,
      ciStatus: "pending",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    render(
      <SessionRow
        session={makeSession({
          runtimeAlive: false,
          tmuxSession: null,
          status: "errored",
          state: "error",
          error: "Agent runtime exited unexpectedly.",
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    expect(screen.getByRole("button", { name: "Restore session api-a1" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Open web terminal for api-a1" }),
    ).not.toBeInTheDocument();
  });

  it("shows restore for a stale-parked session", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: null,
      ciStatus: "pending",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    render(
      <SessionRow
        session={makeSession({
          runtimeAlive: false,
          status: "stopped",
          state: "stale",
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    expect(screen.getByRole("button", { name: "Restore session api-a1" })).toBeInTheDocument();
  });

  it("hides restore for an exhausted token budget", () => {
    useSessionLinkPrInfoMock.mockReturnValue({ state: "unknown" });
    render(
      <SessionRow
        session={makeSession({
          status: "stopped",
          state: "stopped",
          runtimeAlive: false,
          tokenUsageView: {
            status: "available",
            provider: "codex",
            inputTokens: 80,
            outputTokens: 20,
            totalTokens: 100,
            budget: 100,
            exhausted: false,
          },
          tokenBudgetView: {
            budget: 100,
            knownTotalTokens: 100,
            exhausted: true,
            enforced: true,
          },
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Restore session api-a1" }),
    ).not.toBeInTheDocument();
  });

  it("shows the compact token total without budget", () => {
    useSessionLinkPrInfoMock.mockReturnValue({ state: "unknown" });
    render(
      <SessionRow
        session={makeSession({
          tokenBudgetView: {
            budget: 500000,
            knownTotalTokens: 184200,
            exhausted: false,
            enforced: true,
          },
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    expect(screen.getByText("184K")).toBeInTheDocument();
    expect(screen.queryByText(/500K/)).not.toBeInTheDocument();
  });

  it("renders no token slot when token data is absent", () => {
    useSessionLinkPrInfoMock.mockReturnValue({ state: "unknown" });
    const { container } = render(
      <SessionRow
        session={makeSession()}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    expect(screen.queryByLabelText(/^Tokens:/)).not.toBeInTheDocument();
    expect(container.querySelector(".data-row > :empty")).toBeNull();
  });

  it("allows restore when pre-flight usage is unknown under a budget", () => {
    useSessionLinkPrInfoMock.mockReturnValue({ state: "unknown" });
    render(
      <SessionRow
        session={makeSession({
          status: "stopped",
          state: "stopped",
          runtimeAlive: false,
          tokenBudgetView: {
            budget: 100,
            knownTotalTokens: 20,
            exhausted: false,
            enforced: false,
            reason: "preflight_unknown",
          },
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    expect(screen.getByRole("button", { name: "Restore session api-a1" })).toBeInTheDocument();
  });

  it("hides restore when the workspace no longer exists", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: null,
      ciStatus: "pending",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    render(
      <SessionRow
        session={makeSession({
          runtimeAlive: false,
          workspaceExists: false,
          tmuxSession: null,
          status: "errored",
          state: "error",
          error: "Agent runtime exited unexpectedly.",
        })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Restore session api-a1" }),
    ).not.toBeInTheDocument();
  });

  it("dims attention text after the session has been opened", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: "approved",
      ciStatus: "success",
      canMerge: true,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    const { rerender } = render(
      <SessionRow
        session={makeSession({ hasUnseenAttention: true })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    const titleLink = screen.getByRole("link", { name: "Remove row link strip" });
    expect(titleLink).toHaveClass("text-[var(--color-text-primary)]!");
    expect(titleLink).toHaveClass("hover:text-[var(--color-text-primary)]!");
    expect(titleLink).not.toHaveClass("opacity-70");

    rerender(
      <SessionRow
        session={makeSession({ hasUnseenAttention: false })}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    expect(titleLink).toHaveClass("text-[var(--color-text-secondary)]!");
    expect(titleLink).not.toHaveClass("text-[var(--color-text-primary)]!");
  });

  it("does not dim row text for non-needs_input states even when unseen", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: null,
      ciStatus: "pending",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    for (const state of ["working", "waiting", "completed", "stale", "stopped", "error"] as const) {
      const { unmount } = render(
        <SessionRow
          session={makeSession({ state, hasUnseenAttention: false })}
          onCompleteSession={onCompleteSession}
          onRestoreSession={onRestoreSession}
          onSessionAction={onSessionAction}
        />,
      );

      const titleLink = screen.getByRole("link", { name: "Remove row link strip" });
      expect(titleLink).not.toHaveClass("opacity-70");
      expect(titleLink).toHaveClass("text-[var(--color-text-secondary)]!");
      unmount();
    }
  });

  it("keeps a needs_input row bright when the viewed marker is absent", () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "open",
      reviewDecision: "approved",
      ciStatus: "success",
      canMerge: true,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });

    render(
      <SessionRow
        session={makeSession()}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    const titleLink = screen.getByRole("link", { name: "Remove row link strip" });
    expect(titleLink).toHaveClass("text-[var(--color-text-primary)]!");
    expect(titleLink).not.toHaveClass("opacity-70");
  });

  it("delegates the done action and re-enables on failure", async () => {
    useSessionLinkPrInfoMock.mockReturnValue({
      state: "merged",
      reviewDecision: null,
      ciStatus: "success",
      canMerge: false,
      totalThreads: 0,
      unresolvedThreads: 0,
      stale: false,
      fetchedAt: Date.now(),
    });
    onCompleteSession.mockRejectedValue(new Error("Complete failed"));

    render(
      <SessionRow
        session={makeSession()}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );

    const doneButton = screen.getByRole("button", { name: "Close session api-a1" });
    fireEvent.click(doneButton);

    expect(doneButton).toBeDisabled();
    await waitFor(() => {
      expect(onCompleteSession).toHaveBeenCalledWith(expect.objectContaining({ id: "api-a1" }));
      expect(doneButton).not.toBeDisabled();
    });
  });
});

describe("SessionRow needs input button", () => {
  const question = {
    kind: "question" as const,
    id: "q-1",
    question: "Which timezone should invoice export use?",
    options: [{ text: "UTC", value: "utc" }],
    images: [],
  };

  function renderRow(overrides?: Partial<DashboardSession>) {
    useSessionLinkPrInfoMock.mockReturnValue({ state: "none" });
    return render(
      <SessionRow
        session={makeSession(overrides)}
        onCompleteSession={onCompleteSession}
        onRestoreSession={onRestoreSession}
        onSessionAction={onSessionAction}
      />,
    );
  }

  it.each([
    [{ request: question }, "Answer agent question"],
    [
      {
        request: {
          kind: "consent" as const,
          id: "c-1",
          summary: "Adds --project",
          surfaces: ["cli: spur spawn --project"],
          manifestArtifact: "interface-manifest.md",
          images: [],
        },
      },
      "Review interface consent",
    ],
    [{}, "Needs input in terminal"],
  ])("labels the button per request and keeps question text out of the row", (overrides, label) => {
    renderRow(overrides);
    expect(screen.getByRole("button", { name: label })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(question.question)).not.toBeInTheDocument();
  });

  it("shows no button outside needs_input", () => {
    renderRow({ state: "working", request: question });
    expect(screen.queryByRole("button", { name: "Answer agent question" })).not.toBeInTheDocument();
  });

  it("opens the question popover and Escape closes it with focus back on the button", () => {
    renderRow({ request: question });
    const button = screen.getByRole("button", { name: "Answer agent question" });
    fireEvent.click(button);

    const popover = screen.getByRole("group", { name: "Answer agent question" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(button).toHaveAttribute("aria-controls", popover.id);
    expect(popover).toHaveTextContent(question.question);
    expect(screen.getByRole("button", { name: "UTC" })).toHaveFocus();
    expect(screen.getByRole("textbox", { name: "Reply" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open session" })).toHaveAttribute(
      "href",
      "/sessions/api-a1",
    );

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Answer agent question" })).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });

  it("posts the option and closes the popover once answered", async () => {
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockImplementation(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    renderRow({ request: question });
    fireEvent.click(screen.getByRole("button", { name: "Answer agent question" }));
    fireEvent.click(screen.getByRole("button", { name: "UTC" }));

    await waitFor(() =>
      expect(
        screen.queryByRole("group", { name: "Answer agent question" }),
      ).not.toBeInTheDocument(),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/sessions/api-a1/answer",
      expect.objectContaining({ body: JSON.stringify({ requestId: "q-1", value: "utc" }) }),
    );
    fetchMock.mockRestore();
  });

  it("opens a Sheet below sm", () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: (query: string) => ({
        matches: query === PHONE_QUERY,
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }),
    });
    try {
      renderRow({ request: question });
      fireEvent.click(screen.getByRole("button", { name: "Answer agent question" }));
      const sheet = screen.getByRole("dialog", { name: "Answer agent question" });
      expect(sheet).toHaveAttribute("aria-modal", "true");
      expect(within(sheet).getByRole("heading", { name: "Needs input" })).toBeInTheDocument();
      expect(within(sheet).getByRole("button", { name: "UTC" })).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, "matchMedia", { writable: true, value: originalMatchMedia });
    }
  });
});
