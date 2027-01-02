import {
  act,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
  type RenderOptions,
} from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "@/components/Dashboard";
import { StatusBar } from "@/components/StatusBar";
import { SAFE_GAP_X_CLASS } from "@/design/classes";
import { ThemeProvider } from "@/lib/theme-context";
import manifest from "@/app/manifest";
import { metadata } from "@/app/layout";
import { generateMetadata as generateSessionMetadata } from "@/app/sessions/[id]/page";
import { readSpawnDraft, SPAWN_DRAFT_STORAGE_KEY, writeSpawnDraft } from "@/lib/spawn-draft";
import { spurRequestJson } from "@/lib/spur-daemon";
import type * as versionSwitchContextModule from "@/lib/version-switch-context";
import type { VersionSwitchPhase } from "@/lib/version-switch-context";
import { dashboardReadResponse } from "./fixtures/dashboard-responses";
import {
  chooseSpawnAccount,
  selectSpawnProject,
  spawnAgentTrigger,
  spawnOptions,
  spawnProject,
  workspaceRadio,
} from "./fixtures/spawn-controls";

vi.mock("@/lib/spur-daemon", () => ({
  spurRequestJson: vi.fn(),
}));

const mockedSpurRequestJson = vi.mocked(spurRequestJson);

const versionSwitchTestState: { phase: VersionSwitchPhase; target: string | null } = {
  phase: "idle",
  target: null,
};

vi.mock("@/lib/version-switch-context", async (importOriginal) => {
  const actual = await importOriginal<typeof versionSwitchContextModule>();
  return {
    ...actual,
    useVersionSwitch: () => ({
      ...versionSwitchTestState,
      startSwitch: () => {},
      dismiss: () => {},
    }),
  };
});

function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, staleTime: 0 },
    },
  });
}

function render(ui: ReactElement, options?: RenderOptions) {
  const client = createTestQueryClient();
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return rtlRender(ui, { wrapper: Wrapper, ...options });
}

function projectFilterButton() {
  return screen.getByRole("button", { name: /Project filter:/ });
}

function openProjectMenu() {
  fireEvent.click(projectFilterButton());
}

function selectProjectFilter(name: string) {
  openProjectMenu();
  fireEvent.click(screen.getByRole("menuitemradio", { name }));
}

vi.mock("next/font/local", () => ({
  default: () => ({ variable: "--font-jetbrains-mono" }),
}));

vi.mock("@/components/DirectTerminal", () => ({
  DirectTerminal: ({
    onClose,
    sessionId,
    title,
  }: {
    onClose?: () => void;
    sessionId: string;
    title?: string;
  }) => (
    <div>
      <div>{`Direct terminal ${sessionId}`}</div>
      {title ? <div>{`Direct terminal title ${title}`}</div> : null}
      <button onClick={onClose} type="button">
        Close terminal
      </button>
    </div>
  ),
}));

class MockMediaRecorder {
  mimeType = "audio/webm";
  state = "inactive";
  private listeners = new Map<string, Array<(event?: unknown) => void>>();

  addEventListener(type: string, listener: (event?: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  start() {
    this.state = "recording";
  }

  stop() {
    this.state = "inactive";
    this.emit(
      "dataavailable",
      new Blob(["voice-audio"], {
        type: this.mimeType,
      }),
    );
    this.emit("stop");
  }

  private emit(type: string, data?: Blob) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(data ? { data } : undefined);
    }
  }
}

function sessionsPayload() {
  return {
    lifecycleInstanceId: "test-instance",
    projects: [{ id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" }],
    sessions: [
      {
        id: "api-a1",
        lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
        project: "api",
        agent: "claude",
        prompt: "Fix auth",
        branch: "feat/auth",
        worktree: true,
        tmuxSession: "api-a1",
        status: "running",
        state: "working",
        createdAt: "2026-04-02T10:00:00.000Z",
        updatedAt: "2026-04-02T10:00:00.000Z",
        lastActivityAt: "2026-04-02T10:00:00.000Z",
        runtimeAlive: true,
        workspaceExists: true,
        worktreePath: "/tmp/api-a1",
        services: [],
      },
    ],
  };
}

const SPAWN_PROMPT_PLACEHOLDER = "Give the agent something to chew on. / for commands";
const MOBILE_COLLAPSED_CATEGORIES_STORAGE_KEY = "spur:mobile-collapsed-categories";

function setMobileViewport(matches: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string): MediaQueryList => ({
      matches,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

function getAttentionZoneToggle(label: string): HTMLElement {
  const banner = screen.getByRole("banner");
  const toggle = screen
    .getAllByRole("button", { name: new RegExp(label, "i") })
    .find((candidate) => !banner.contains(candidate));
  if (!toggle) {
    throw new Error(`Missing attention zone toggle for ${label}`);
  }
  return toggle;
}

async function expandBacklog(): Promise<void> {
  fireEvent.click(await screen.findByRole("button", { name: /Backlog/ }));
}

describe("Dashboard", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    mockedSpurRequestJson.mockReset();
    versionSwitchTestState.phase = "idle";
    versionSwitchTestState.target = null;
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
    setMobileViewport(false);
    vi.stubGlobal("MediaRecorder", MockMediaRecorder as unknown as typeof MediaRecorder);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: vi.fn() }],
        }),
      },
    });
  });

  it("renders Spur dashboard sessions from API", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, language: "" }));
      return new Response(JSON.stringify(sessionsPayload()));
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByLabelText("Project filter: All Projects")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Fix auth" })).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Open web terminal for api-a1" }),
      ).toBeInTheDocument();
    });
  });

  it("renders backlog above sessions and opens a prefilled spawn modal on take", async () => {
    const backlogItem = {
      provider: "jira",
      projectId: "api",
      backlogId: "features",
      externalId: "10001",
      key: "WEB-17",
      title: "Fix checkout",
      url: "https://jira.example.com/browse/WEB-17",
      fetchedAt: "2026-06-16T12:00:00.000Z",
      position: 0,
    };
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, language: "" }));
      return new Response(JSON.stringify({ ...sessionsPayload(), backlog: [backlogItem] }));
    });

    window.history.replaceState(null, "", "/?project=api");
    render(<Dashboard />);

    await expandBacklog();
    const backlogLink = screen.getByRole("link", { name: /WEB-17/ });
    expect(backlogLink).toHaveAttribute("href", "https://jira.example.com/browse/WEB-17");
    expect(backlogLink).toHaveAttribute("target", "_blank");
    expect(screen.getByLabelText("Jira")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Take task" }));

    await waitFor(() => {
      expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue(
        "Work on WEB-17: Fix checkout\n\nhttps://jira.example.com/browse/WEB-17",
      );
    });
    expect(spawnProject()).toHaveTextContent("API");
    expect(fetchMock).not.toHaveBeenCalledWith("/api/backlog/take", expect.anything());
    expect(fetchMock).not.toHaveBeenCalledWith("/api/spawn", expect.anything());
    // Taking the task only opened the prefilled spawn modal; the backlog row
    // stays visible (and thus untouched) until a session is actually spawned.
    expect(backlogLink).toBeInTheDocument();
  });

  it.each([
    ["keeps the guard and tracker link when editing a direct Take prompt", "available"],
    ["keeps a refused Take draft until the ordinary Spawn Clear action detaches it", "removed"],
    ["keeps the Take project locked until Clear enables ordinary project selection", "project"],
    ["preserves a lost-response Take batch through prompt corrections until Clear", "retry"],
    ["reopens an unsubmitted Take in its original project without a saved batch", "unsubmitted"],
  ] as const)(
    "%s",
    async (_name, result) => {
      const backlogItem = {
        provider: "jira",
        projectId: "api",
        backlogId: "features",
        externalId: "10001",
        key: "WEB-17",
        title: "Fix checkout",
        url: "https://jira.example.com/browse/WEB-17",
        fetchedAt: "2026-06-16T12:00:00.000Z",
        position: 0,
      };
      let available = true;
      let submissions = 0;
      let batchSequence = 0;
      let holdPreview = false;
      let resolveStalePreview: ((response: Response) => void) | undefined;
      const originalPrompt = `Work on WEB-17: Fix checkout\n\n${backlogItem.url}`;
      const replacementPrompt = "Start an unrelated task";
      const takePrompt = "Fix chekout";
      const correctedTakePrompt = "Fix checkout";
      const committed = {
        error: "Session api-backlog-1 was already created",
        code: "spawn_committed",
        sessionId: "api-backlog-1",
      };
      const committedTakeMessage = /Session api-backlog-1 was already created from this Take/;
      vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input.url;
        if (url === "/api/runtime/resources")
          return new Response(JSON.stringify({ available: false }));
        if (url === "/api/runtime/voice")
          return new Response(JSON.stringify({ available: false, language: "" }));
        if (url === "/api/projects")
          return Response.json([
            ...sessionsPayload().projects,
            { id: "web", name: "Web", configured: true, prefix: "web", path: "/repo/web" },
          ]);
        if (url === "/api/backlog?project=api")
          return Response.json(available ? [backlogItem] : []);
        if (url === "/api/backlog?project=web") return Response.json([]);
        if (url.startsWith("/api/models"))
          return new Response(JSON.stringify({ models: [{ id: "opus", label: "Opus" }] }));
        if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
          return Response.json({ model: null, worktree: result !== "unsubmitted" });
        if (url.endsWith("/preflight-batches"))
          return Response.json({ preflightBatchId: `test-batch-${++batchSequence}` });
        if (url === "/api/preflight") {
          if (result === "retry" && submissions > 0 && batchSequence === 1)
            return Response.json(committed, { status: 409 });
          if (holdPreview) {
            return new Promise<Response>((resolve) => {
              resolveStalePreview = resolve;
            });
          }
          return Response.json({ branch: null });
        }
        if (url === "/api/spawn") {
          submissions++;
          expect(init?.method).toBe("POST");
          const detached =
            (submissions === 2 && (result === "removed" || result === "project")) ||
            (submissions === 2 && result === "retry");
          const submissionProject =
            detached && (result === "project" || result === "retry") ? "web" : "api";
          let expectedPrompt = originalPrompt;
          if (result === "available" || (detached && result !== "project")) {
            expectedPrompt = replacementPrompt;
          } else if (result === "retry") {
            expectedPrompt = submissions === 1 ? takePrompt : correctedTakePrompt;
          }
          expect(JSON.parse(String(init?.body))).toEqual({
            projectId: submissionProject,
            prompt: expectedPrompt,
            agent: "claude",
            model: "opus",
            overrides: { worktree: result !== "unsubmitted" },
            preflightBatchId: detached ? "test-batch-2" : "test-batch-1",
            ...(!detached && {
              slots: { links: [{ label: "tracker", url: backlogItem.url }] },
              backlogUrl: backlogItem.url,
            }),
          });
          if ((result === "removed" || result === "project") && !detached) {
            return Response.json(
              {
                error:
                  "Backlog item is no longer available. Close this form and choose another item.",
              },
              { status: 409 },
            );
          }
          if (result === "retry" && !detached) {
            if (submissions === 1) throw new Error("Response lost");
            return Response.json(committed, { status: 409 });
          }
          return new Response(
            JSON.stringify({
              ...sessionsPayload().sessions[0],
              id: "api-backlog-1",
              project: submissionProject,
            }),
            { status: 201 },
          );
        }
        return new Response(JSON.stringify({ ...sessionsPayload(), backlog: [backlogItem] }));
      });

      window.history.replaceState(null, "", "/?project=api");
      const client = createTestQueryClient();
      rtlRender(
        <QueryClientProvider client={client}>
          <Dashboard />
        </QueryClientProvider>,
      );

      await expandBacklog();

      fireEvent.click(screen.getByRole("button", { name: "Take task" }));

      await waitFor(() => {
        expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue(originalPrompt);
      });
      expect(spawnProject()).toBeDisabled();

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Spawn" })).toBeEnabled();
      });
      if (result === "retry") {
        fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
          target: { value: takePrompt },
        });
        fireEvent.click(screen.getByRole("button", { name: "Spawn" }));
        expect(await screen.findByText("Response lost")).toBeVisible();
      }
      if (result !== "available" && result !== "unsubmitted") {
        available = false;
        await act(async () => {
          await client.invalidateQueries({ queryKey: ["dashboard-backlog", "api"] });
        });
        await waitFor(() =>
          expect(screen.queryByRole("button", { name: "Take task" })).not.toBeInTheDocument(),
        );
      }
      if (result === "retry" || result === "unsubmitted") {
        fireEvent.click(screen.getByRole("button", { name: "Close" }));
        if (result === "unsubmitted") {
          expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toContain(
            '"preflightBatchId":null',
          );
        }
        selectProjectFilter("Web");
        fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
        expect(spawnProject()).toHaveTextContent("API");
        if (result === "retry") {
          expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue(takePrompt);
          fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
            target: { value: correctedTakePrompt },
          });
          expect(await screen.findByText(committedTakeMessage)).toBeVisible();
        }
      }
      if (result === "available") {
        fireEvent.click(screen.getByRole("button", { name: "Clear spawn prompt" }));
        fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
          target: { value: replacementPrompt },
        });
      }
      if (result !== "retry")
        await waitFor(() => expect(screen.getByRole("button", { name: "Spawn" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Spawn" }));

      if (result !== "available" && result !== "unsubmitted") {
        const message =
          result === "retry"
            ? committedTakeMessage
            : "Backlog item is no longer available. Close this form and choose another item.";
        expect(await screen.findByText(message)).toBeVisible();
        await waitFor(() => expect(submissions).toBe(1));
        expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue(
          result === "retry" ? correctedTakePrompt : originalPrompt,
        );
        if (result === "retry") {
          expect(screen.getByRole("button", { name: "Spawn" })).toBeDisabled();
          expect(screen.getByRole("link", { name: "Open session" })).toHaveAttribute(
            "href",
            "/sessions/api-backlog-1?project=api",
          );
          fireEvent.keyDown(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
            key: "Enter",
            ctrlKey: true,
          });
          expect(submissions).toBe(1);
          expect(batchSequence).toBe(1);
          fireEvent.click(screen.getByRole("button", { name: "Close" }));
          fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
          expect(screen.getByRole("link", { name: "Open session" })).toBeVisible();
          expect(screen.getByRole("button", { name: "Spawn" })).toBeDisabled();
        } else {
          fireEvent.click(screen.getByRole("button", { name: "Close" }));
          holdPreview = result === "removed";
          fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
        }

        if (result === "project") {
          const projectSelect = spawnProject();
          expect(projectSelect).toBeDisabled();
          fireEvent.click(projectSelect);
          expect(projectSelect).toHaveTextContent("API");
          fireEvent.click(screen.getByRole("button", { name: "Leave Take" }));
          expect(projectSelect).toBeEnabled();
          selectSpawnProject("Web");
          fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
            target: { value: originalPrompt },
          });
        } else {
          if (holdPreview)
            await waitFor(() => expect(resolveStalePreview).toBeDefined(), { timeout: 3_000 });
          // Typing can empty the prompt while retaining the Take. Clear still offers detachment.
          fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
            target: { value: "" },
          });
          fireEvent.click(screen.getByRole("button", { name: "Leave Take" }));
          expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveFocus();
          fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
            target: { value: replacementPrompt },
          });
          holdPreview = false;
          await act(async () => {
            resolveStalePreview?.(
              Response.json({ branch: null, preflightBatchId: "obsolete-batch" }),
            );
          });
          // Persist the detached draft even when closed before the next submit.
          fireEvent.click(screen.getByRole("button", { name: "Close" }));
          fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
        }
        await waitFor(() => expect(screen.getByRole("button", { name: "Spawn" })).toBeEnabled());
        fireEvent.click(screen.getByRole("button", { name: "Spawn" }));
      }

      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Spawn Session" })).not.toBeInTheDocument(),
      );
      expect(submissions).toBe(result === "available" || result === "unsubmitted" ? 1 : 2);
    },
    10_000,
  );

  it("keeps the committed Take receipt visible when its branch is checked out", async () => {
    writeSpawnDraft({
      prompt: "Work on WEB-17",
      agent: "claude",
      model: null,
      branch: "feature/take",
      branchIsExplicit: true,
      workspaceMode: "worktree",
      workspaceModeConfirmedFor: "api",
      defaultBranch: "",
      planMode: false,
      selfDestruct: false,
      selfDestructConditions: "",
      steps: [],
      trackerUrl: "https://jira.example.com/browse/WEB-17",
      trackerProjectId: "api",
      takeSessionId: "api-backlog-1",
      sessionMode: null,
    });
    let finishBranchCheck!: (reply: Response) => void;
    const branchCheck = new Promise<Response>((resolve) => {
      finishBranchCheck = resolve;
    });
    const branchRequested = vi.fn();
    const request = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.includes("/branches/exists?name=feature%2Ftake")) {
        branchRequested();
        return branchCheck;
      }
      if (url.startsWith("/api/models")) return Response.json({ models: [] });
      if (url.includes("/spawn-defaults")) return Response.json({ model: null, worktree: true });
      return dashboardReadResponse(url, sessionsPayload()) ?? Response.json({ available: false });
    });

    render(<Dashboard />);
    await screen.findByRole("link", { name: "Fix auth" });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    const receiptLink = screen.getByRole("link", { name: "Open session" });
    expect(receiptLink).toHaveAttribute("href", "/sessions/api-backlog-1?project=api");
    await waitFor(() => expect(branchRequested).toHaveBeenCalled());
    await act(async () => {
      finishBranchCheck(
        Response.json({
          exists: true,
          remote: false,
          checkedOutAt: "/worktrees/api-backlog-1",
        }),
      );
    });

    expect(receiptLink).toBeVisible();
    expect(screen.queryByRole("button", { name: "Rename" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss spawn error" }));
    expect(screen.queryByRole("button", { name: "Rename" })).toBeNull();
    expect(screen.getByRole("button", { name: "Spawn" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Leave Take" })).toBeEnabled();
    expect(request).not.toHaveBeenCalledWith("/api/spawn", expect.anything());
  });

  it.each([
    ["requires a project before submitting an unscoped v3 Take draft", "legacy"],
    ["leaves an unscoped v4 Take draft only after explicit Clear", "clear"],
    ["retains the saved Take batch until its project returns", "return"],
    ["keeps the original Take when another project is attempted during a catalog gap", "alternate"],
    ["waits for the project catalog before restoring a scoped Take batch", "cold"],
  ] as const)("%s", async (_name, scenario) => {
    const url = "https://jira.example.com/browse/WEB-17";
    const prompt = "Edited task with no tracker URL in its text";
    const scoped = scenario === "return" || scenario === "alternate" || scenario === "cold";
    const api = sessionsPayload().projects[0];
    const web = { id: "web", name: "Web", configured: true, prefix: "web", path: "/repo/web" };
    let projects = scoped ? [web] : [api, web];
    const submissions: unknown[] = [];
    let resolveCatalog: ((response: Response) => void) | undefined;
    const coldCatalog = new Promise<Response>((resolve) => {
      resolveCatalog = resolve;
    });
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const path = typeof input === "string" ? input : input.url;
      if (path === "/api/projects")
        return scenario === "cold" ? coldCatalog : Response.json(projects);
      if (path === "/api/runtime/resources" || path === "/api/runtime/voice")
        return Response.json({ available: false });
      if (path.startsWith("/api/models"))
        return Response.json({ models: [{ id: "opus", label: "Opus" }] });
      if (path.includes("/spawn-defaults")) return Response.json({ model: null, worktree: false });
      if (path.endsWith("/preflight-batches"))
        return Response.json({ preflightBatchId: "new-batch" });
      if (path === "/api/spawn") {
        submissions.push(JSON.parse(String(init?.body)) as unknown);
        if (scenario === "clear")
          return Response.json(sessionsPayload().sessions[0], { status: 201 });
        return Response.json({ error: "Tracker item unavailable" }, { status: 409 });
      }
      if (scenario === "cold") {
        const { lifecycleInstanceId, sessions } = sessionsPayload();
        return Response.json({ lifecycleInstanceId, sessions, backlog: [] });
      }
      return Response.json({ ...sessionsPayload(), projects, backlog: [] });
    });
    window.localStorage.setItem(
      SPAWN_DRAFT_STORAGE_KEY,
      JSON.stringify({
        version: scoped ? 5 : scenario === "legacy" ? 3 : 4,
        savedAt: Date.now(),
        prompt,
        agent: "claude",
        model: null,
        reasoningIntent: { kind: "default-new" },
        branch: "",
        branchIsExplicit: false,
        workspaceMode: "shared",
        workspaceModeConfirmedFor: scenario === "cold" ? "api" : null,
        defaultBranch: "",
        planMode: false,
        selfDestruct: false,
        selfDestructConditions: "",
        steps: [],
        trackerUrl: url,
        sessionMode: null,
        ...(scoped
          ? {
              trackerProjectId: "api",
              preflightBatchId: "saved-batch",
              preflightBatchProjectId: "api",
            }
          : scenario === "clear"
            ? { preflightBatchId: null, preflightBatchProjectId: null }
            : {}),
      }),
    );
    window.history.replaceState(null, "", "/?project=web");
    const client = createTestQueryClient();
    rtlRender(
      <QueryClientProvider client={client}>
        <Dashboard />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Spawn Session" }));
    const select = spawnProject();
    await waitFor(() =>
      expect(select).toHaveTextContent(
        scoped ? `api (${scenario === "cold" ? "checking" : "unavailable"})` : "Select a project",
      ),
    );
    if (scoped) expect(select).toBeDisabled();
    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue(prompt);
    expect(screen.getByRole("button", { name: "Spawn" })).toBeDisabled();
    fireEvent.keyDown(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      key: "Enter",
      metaKey: true,
    });
    expect(submissions).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalledWith("/api/preflight", expect.anything());
    expect(
      fetchMock.mock.calls.map(([input]) => (typeof input === "string" ? input : input.url)),
    ).not.toEqual(expect.arrayContaining([expect.stringContaining("/spawn-defaults")]));

    if (scenario === "alternate") {
      fireEvent.click(select);
      expect(select).toHaveTextContent("api (unavailable)");
      expect(screen.getByRole("button", { name: "Spawn" })).toBeDisabled();
    }
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(readSpawnDraft()).toMatchObject({
      trackerUrl: url,
      trackerProjectId: scoped ? "api" : null,
      preflightBatchId: scoped ? "saved-batch" : null,
    });
    if (scenario === "legacy") {
      selectProjectFilter("API");
      // A closed draft must not acquire the filtered project through debounced preflight.
      await act(async () => new Promise((resolve) => setTimeout(resolve, 550)));
      expect(readSpawnDraft()).toMatchObject({ trackerProjectId: null, preflightBatchId: null });
    }
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    expect(spawnProject()).toHaveTextContent(scoped ? /api/ : "Select a project");

    if (scenario === "clear") {
      fireEvent.click(screen.getByRole("button", { name: "Leave Take" }));
      fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
        target: { value: "Independent work" },
      });
    } else if (scenario === "return" || scenario === "alternate") {
      projects = [api, web];
      await act(async () => {
        await client.invalidateQueries({ queryKey: ["dashboard-projects"] });
      });
    } else if (scenario === "cold") {
      await act(async () => {
        resolveCatalog?.(Response.json([api, web]));
      });
    } else {
      selectSpawnProject("API");
    }
    if (scenario !== "clear") {
      const confirmed = spawnProject();
      await waitFor(() => expect(confirmed).toHaveTextContent("API"));
      expect(confirmed).toBeDisabled();
      if (scenario === "alternate" || scenario === "legacy") {
        fireEvent.click(confirmed);
        expect(confirmed).toHaveTextContent("API");
      }
    }
    await waitFor(() => {
      expect(spawnAgentTrigger()).toHaveTextContent("Opus");
      expect(screen.getByRole("button", { name: "Spawn" })).toBeEnabled();
    });
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));
    await waitFor(() => expect(submissions).toHaveLength(1));
    expect(submissions[0]).toMatchObject({
      projectId: scenario === "clear" ? "web" : "api",
      prompt: scenario === "clear" ? "Independent work" : prompt,
      preflightBatchId: scoped ? "saved-batch" : "new-batch",
    });
    if (scenario === "clear") {
      expect(submissions[0]).not.toHaveProperty("backlogUrl");
      expect(submissions[0]).not.toHaveProperty("slots");
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Spawn" })).not.toBeInTheDocument(),
      );
    } else {
      expect(submissions[0]).toMatchObject({
        backlogUrl: url,
        slots: { links: [{ label: "tracker", url }] },
      });
      expect(await screen.findByText("Tracker item unavailable")).toBeVisible();
    }
  });

  it("restores edits for the same backlog item and seeds a different item", async () => {
    const backlog = [
      {
        provider: "jira" as const,
        projectId: "api",
        backlogId: "features",
        externalId: "10001",
        key: "WEB-17",
        title: "Fix checkout",
        url: "https://jira.example.com/browse/WEB-17",
        fetchedAt: "2026-06-16T12:00:00.000Z",
        position: 0,
      },
      {
        provider: "jira" as const,
        projectId: "api",
        backlogId: "features",
        externalId: "10002",
        key: "WEB-18",
        title: "Fix billing",
        url: "https://jira.example.com/browse/WEB-18",
        fetchedAt: "2026-06-16T12:01:00.000Z",
        position: 1,
      },
    ];
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, language: "" }));
      if (url === "/api/models?agent=claude")
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      if (url === "/api/preflight")
        return new Response(JSON.stringify({ branch: null }), { status: 200 });
      return new Response(JSON.stringify({ ...sessionsPayload(), backlog }));
    });

    window.history.replaceState(null, "", "/?project=api");
    render(<Dashboard />);
    await expandBacklog();

    fireEvent.click(screen.getAllByRole("button", { name: "Take task" })[0]);
    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "Edited checkout instructions" },
    });
    spawnOptions();
    fireEvent.change(screen.getByLabelText("branch name"), {
      target: { value: "feature/checkout" },
    });
    fireEvent.click(workspaceRadio("Worktree"));
    fireEvent.click(screen.getByRole("button", { name: "Add follow-up" }));
    await waitFor(() => {
      expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toContain(
        "Edited checkout instructions",
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getAllByRole("button", { name: "Take task" })[0]);
    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue(
      "Edited checkout instructions",
    );
    spawnOptions();
    expect(screen.getByLabelText("branch name")).toHaveValue("feature/checkout");
    expect(workspaceRadio("Worktree")).toBeChecked();
    expect(screen.getByLabelText("Step 1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getAllByRole("button", { name: "Take task" })[1]);
    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue(
      "Work on WEB-18: Fix billing\n\nhttps://jira.example.com/browse/WEB-18",
    );
    spawnOptions();
    expect(screen.getByLabelText("branch name")).toHaveValue("");
    expect(workspaceRadio("Worktree")).toBeChecked();
    expect(screen.queryByLabelText("Step 1")).not.toBeInTheDocument();
  });

  it("hides a backlog row while an active session references its tracker link", async () => {
    const backlogItem = {
      provider: "jira",
      projectId: "api",
      backlogId: "features",
      externalId: "10001",
      key: "WEB-17",
      title: "Fix checkout",
      url: "https://jira.example.com/browse/WEB-17",
      fetchedAt: "2026-06-16T12:00:00.000Z",
      position: 0,
    };
    const activeSession = {
      ...sessionsPayload().sessions[0],
      id: "api-backlog-1",
      prompt: "Work on WEB-17: Fix checkout\n\nhttps://jira.example.com/browse/WEB-17",
      state: "working",
      slots: {
        links: [{ label: "tracker", url: "https://jira.example.com/browse/WEB-17" }],
      },
    };
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, language: "" }));
      const payload = sessionsPayload();
      return new Response(
        JSON.stringify({
          ...payload,
          sessions: [activeSession, ...payload.sessions],
          backlog: [backlogItem],
        }),
      );
    });

    window.history.replaceState(null, "", "/?project=api");
    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Fix auth" })).toBeInTheDocument();
    });
    expect(screen.queryByText("Backlog")).not.toBeInTheDocument();
    expect(screen.queryByText("Fix checkout")).not.toBeInTheDocument();
  });

  describe("jira backlog block", () => {
    const backlogFor = (projectId: string, key: string) => ({
      provider: "jira" as const,
      projectId,
      backlogId: "features",
      externalId: key,
      key,
      title: `Task ${key}`,
      url: `https://jira.example.com/browse/${key}`,
      fetchedAt: "2026-06-16T12:00:00.000Z",
      position: 0,
    });

    function mockBacklog() {
      const backlog = [backlogFor("api", "API-1"), backlogFor("web", "WEB-1")];
      vi.spyOn(global, "fetch").mockImplementation(async (input) => {
        const url = typeof input === "string" ? input : input.url;
        if (url === "/api/runtime/resources")
          return new Response(JSON.stringify({ available: false }));
        if (url === "/api/runtime/voice")
          return new Response(JSON.stringify({ available: false, language: "" }));
        return new Response(JSON.stringify({ ...sessionsPayload(), backlog }));
      });
    }

    it("does not render the block when the project filter is All", async () => {
      mockBacklog();
      render(<Dashboard />);
      await screen.findByRole("link", { name: "Fix auth" });
      expect(screen.queryByText("Backlog")).not.toBeInTheDocument();
      expect(screen.queryByText("Task API-1")).not.toBeInTheDocument();
    });

    it("starts collapsed for users with a stored collapsed-categories entry lacking backlog", async () => {
      mockBacklog();
      window.localStorage.setItem(MOBILE_COLLAPSED_CATEGORIES_STORAGE_KEY, JSON.stringify([]));
      window.history.replaceState(null, "", "/?project=api");
      render(<Dashboard />);

      await screen.findByRole("button", { name: /Backlog/ });
      expect(screen.queryByRole("link", { name: /API-1/ })).not.toBeInTheDocument();
    });

    it("restores the persisted expanded flag and writes it back on toggle", async () => {
      mockBacklog();
      window.localStorage.setItem("spur:backlog-expanded", "1");
      window.history.replaceState(null, "", "/?project=api");
      render(<Dashboard />);

      expect(await screen.findByRole("link", { name: /API-1/ })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /Backlog/ }));
      expect(window.localStorage.getItem("spur:backlog-expanded")).toBe("0");
      expect(screen.queryByRole("link", { name: /API-1/ })).not.toBeInTheDocument();
    });

    it("shows only the selected project's backlog, collapsed by default and expandable", async () => {
      mockBacklog();
      window.history.replaceState(null, "", "/?project=api");
      render(<Dashboard />);

      const toggle = await screen.findByRole("button", { name: /Backlog/ });
      expect(screen.queryByRole("link", { name: /API-1/ })).not.toBeInTheDocument();

      fireEvent.click(toggle);
      expect(screen.getByRole("link", { name: /API-1/ })).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: /WEB-1/ })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: /Backlog/ }));
      expect(screen.queryByRole("link", { name: /API-1/ })).not.toBeInTheDocument();
    });
  });

  it("dismisses the sessions load error toast after refetch recovers", async () => {
    let sessionsRequests = 0;
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, language: "" }));
      if (url === "/api/sessions") {
        sessionsRequests += 1;
        if (sessionsRequests === 1) {
          return new Response("unavailable", { status: 503 });
        }
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    const client = createTestQueryClient();
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    rtlRender(<Dashboard />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getAllByText("sessions 503").length).toBeGreaterThan(0);
    });

    await act(async () => {
      await client.refetchQueries({ queryKey: ["sessions"] });
    });

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Fix auth" })).toBeInTheDocument();
    });
    expect(screen.queryByText("sessions 503")).not.toBeInTheDocument();
  });

  it("dismisses an already-visible sessions load error toast once a version switch starts", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, language: "" }));
      if (url === "/api/sessions") {
        return new Response("unavailable", { status: 503 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const client = createTestQueryClient();
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    rtlRender(<Dashboard />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getAllByText("sessions 503").length).toBeGreaterThan(0);
    });

    versionSwitchTestState.phase = "switching";
    versionSwitchTestState.target = "1.5.0";
    await act(async () => {
      await client.refetchQueries({ queryKey: ["sessions"] });
    });

    await waitFor(() => {
      expect(screen.queryByText("sessions 503")).not.toBeInTheDocument();
    });
  });

  it("suppresses a new sessions load error toast while a version switch is in flight", async () => {
    versionSwitchTestState.phase = "switching";
    versionSwitchTestState.target = "1.5.0";
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, language: "" }));
      if (url === "/api/sessions") {
        return new Response("unavailable", { status: 503 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.queryByRole("status", { name: "Loading dashboard" })).not.toBeInTheDocument();
    });
    expect(screen.queryByText("sessions 503")).not.toBeInTheDocument();
  });

  it("renders compact cards with a direct terminal action and keeps it in query params", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;

      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, language: "" }));
      if (url === "/api/sessions") {
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Open web terminal for api-a1" }),
      ).toBeInTheDocument();
    });

    expect(screen.queryByText("Send message")).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Message...")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pause" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close Session" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Kill" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Details" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Fix auth" })).toHaveAttribute(
      "href",
      "/sessions/api-a1",
    );

    fireEvent.click(screen.getByRole("button", { name: "Open web terminal for api-a1" }));

    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "Terminal api-a1" })).toBeInTheDocument();
      expect(screen.getByText("Direct terminal api-a1")).toBeInTheDocument();
      expect(screen.getByText("Direct terminal title Fix auth")).toBeInTheDocument();
    });

    expect(window.location.search).toContain("terminal=api-a1");

    fireEvent.click(screen.getByRole("button", { name: "Close terminal" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Terminal api-a1" })).not.toBeInTheDocument();
    });
    expect(window.location.search).not.toContain("terminal=");

    act(() => {
      window.history.back();
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "Terminal api-a1" })).toBeInTheDocument();
    });

    act(() => {
      window.history.forward();
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Terminal api-a1" })).not.toBeInTheDocument();
    });
  });

  it("uses session title in the terminal header when available", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [
              {
                ...sessionsPayload().sessions[0],
                slots: { title: "Fix auth header", links: [] },
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Open web terminal for api-a1" }),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Open web terminal for api-a1" }));

    await waitFor(() => {
      expect(screen.getByText("Direct terminal title Fix auth header")).toBeInTheDocument();
    });
  });

  it("loads the initial project filter from query params before the first fetch", async () => {
    window.history.replaceState(null, "", "/?project=api");
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      const dashboardResponse = dashboardReadResponse(url, sessionsPayload());
      if (dashboardResponse) return dashboardResponse;
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(projectFilterButton()).toHaveTextContent("API");
    });

    expect(screen.getByTestId("project-filter-chevron")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/sessions?limit=100&project=api",
      expect.objectContaining({ headers: { "x-spur-session-summary": "1" } }),
    );
    expect(fetchMock).not.toHaveBeenCalledWith("/api/sessions", expect.any(Object));
  });

  it("preserves the explicit project filter in session links", async () => {
    window.history.replaceState(null, "", "/?project=api");
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      const dashboardResponse = dashboardReadResponse(url, sessionsPayload());
      if (dashboardResponse) return dashboardResponse;
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    const sessionLink = await screen.findByRole("link", { name: "Fix auth" });
    expect(sessionLink).toHaveAttribute("href", "/sessions/api-a1?project=api");
  });

  it("requests the selected project's sessions when switching filters", async () => {
    const firstSession = sessionsPayload().sessions[0];
    const sessionsData = {
      projects: [
        { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
        { id: "web", name: "Web", configured: true, prefix: "web", path: "/repo/web" },
      ],
      lifecycleInstanceId: "test-instance",
      sessions: [
        firstSession,
        {
          ...firstSession,
          id: "web-a1",
          project: "web",
          prompt: "Ship web",
          tmuxSession: "web-a1",
          worktreePath: "/tmp/web-a1",
        },
      ],
    };
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      const dashboardResponse = dashboardReadResponse(url, sessionsData);
      if (dashboardResponse) return dashboardResponse;
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Fix auth" })).toBeInTheDocument();
    });

    selectProjectFilter("Web");

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Ship web" })).toBeInTheDocument();
    });

    expect(screen.queryByRole("link", { name: "Fix auth" })).not.toBeInTheDocument();
    const sessionFetchUrls = fetchMock.mock.calls
      .map(([input]) => (input instanceof Request ? input.url : input.toString()))
      .filter((url) => url === "/api/sessions" || url.startsWith("/api/sessions?"));
    expect(sessionFetchUrls).toEqual(["/api/sessions", "/api/sessions?limit=100&project=web"]);
  });

  it("collapses the Stopped category by default on mobile until expanded", async () => {
    setMobileViewport(true);
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [
              {
                ...sessionsPayload().sessions[0],
                id: "api-mobile-stopped-1",
                prompt: "Collapsed mobile stop",
                status: "stopped",
                state: "stopped",
                runtimeAlive: false,
                tmuxSession: null,
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.queryByRole("link", { name: "Collapsed mobile stop" })).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Stopped:/ })).toHaveTextContent("1");
    });
    fireEvent.click(screen.getByRole("button", { name: "Close filters" }));

    fireEvent.click(getAttentionZoneToggle("Stopped"));

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Collapsed mobile stop" })).toBeInTheDocument();
    });
  });

  it("keeps saved mobile collapse overrides when Stopped was explicitly expanded", async () => {
    setMobileViewport(true);
    window.localStorage.setItem(MOBILE_COLLAPSED_CATEGORIES_STORAGE_KEY, JSON.stringify([]));
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [
              {
                ...sessionsPayload().sessions[0],
                id: "api-mobile-stopped-2",
                prompt: "Saved expanded stop",
                status: "stopped",
                state: "stopped",
                runtimeAlive: false,
                tmuxSession: null,
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Saved expanded stop" })).toBeInTheDocument();
    });
  });

  it("resets search and project filters from the empty state action", async () => {
    window.history.replaceState(null, "", "/?project=api");
    const fixture = {
      ...sessionsPayload(),
      sessions: [
        {
          ...sessionsPayload().sessions[0],
          id: "web-a1",
          project: "web",
          prompt: "Ship web",
          tmuxSession: "web-a1",
          worktreePath: "/tmp/web-a1",
        },
      ],
    };
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      const dashboardResponse = dashboardReadResponse(url, fixture);
      if (dashboardResponse) return dashboardResponse;
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(
        screen.getByText("No sessions match this filter in API.", { exact: false }),
      ).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText("Filter...");
    fireEvent.change(searchInput, { target: { value: "zzz" } });
    expect(searchInput).toHaveValue("zzz");

    fireEvent.click(screen.getByRole("button", { name: "Reset Filters" }));

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Ship web" })).toBeInTheDocument();
    });

    expect(searchInput).toHaveValue("");
    expect(window.location.search).toBe("");
  });

  it("shows a dashboard search clear button that clears and refocuses the input", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    const searchInput = await screen.findByLabelText("Filter sessions");
    expect(screen.queryByRole("button", { name: "Clear dashboard search" })).toBeNull();

    fireEvent.change(searchInput, { target: { value: "auth" } });

    const clearButton = screen.getByRole("button", { name: "Clear dashboard search" });
    fireEvent.click(clearButton);

    expect(searchInput).toHaveValue("");
    expect(searchInput).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Clear dashboard search" })).toBeNull();
  });

  it("replaces the dashboard search query with voice transcript and filters sessions", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(
          JSON.stringify({ available: true, modelPath: "/models/ggml-base.en.bin", language: "" }),
        );
      }
      if (url === "/api/runtime/voice/transcribe" && init?.method === "POST") {
        return new Response(JSON.stringify({ text: "Ship web" }), { status: 200 });
      }
      if (url === "/api/sessions") {
        const base = sessionsPayload().sessions[0];
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
              { id: "web", name: "Web", configured: true, prefix: "web", path: "/repo/web" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [
              base,
              {
                ...base,
                id: "web-a1",
                project: "web",
                prompt: "Ship web",
                branch: "feat/web",
                tmuxSession: "web-a1",
                worktreePath: "/tmp/web-a1",
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    const searchInput = await screen.findByLabelText("Filter sessions");
    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Fix auth" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Ship web" })).toBeInTheDocument();
    });

    fireEvent.change(searchInput, { target: { value: "Fix" } });
    expect(searchInput).toHaveValue("Fix");

    await waitFor(() => {
      expect(screen.getByPlaceholderText("Filter... Voice ⌘ + .")).toBeInTheDocument();
    });

    fireEvent.keyDown(searchInput, { key: ".", metaKey: true });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Stop voice recording" })).toBeInTheDocument();
    });

    fireEvent.keyDown(searchInput, { key: ".", metaKey: true });

    await waitFor(() => {
      expect(searchInput).toHaveValue("Ship web");
      expect(screen.getByRole("link", { name: "Ship web" })).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Fix auth" })).toBeNull();
    });
  });

  it("shows dashboard search voice start errors", async () => {
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi
          .fn()
          .mockRejectedValue(
            Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }),
          ),
      },
    });
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(
          JSON.stringify({ available: true, modelPath: "/models/ggml-base.en.bin", language: "" }),
        );
      }
      if (url === "/api/sessions") {
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await screen.findByLabelText("Filter sessions");
    fireEvent.click(await screen.findByRole("button", { name: "Start voice recording" }));

    expect(
      await screen.findByText(
        "Microphone access is blocked. Allow microphone permission in your browser and try again.",
      ),
    ).toBeInTheDocument();
  });

  it("focuses and selects dashboard search on exact browser find shortcut", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Fix auth" })).toBeInTheDocument();
    });

    const searchInput = await screen.findByLabelText("Filter sessions");
    if (!(searchInput instanceof HTMLInputElement)) {
      throw new Error("Expected dashboard search input");
    }

    fireEvent.change(searchInput, { target: { value: "auth" } });
    searchInput.blur();

    expect(fireEvent.keyDown(window, { key: "f", ctrlKey: true, cancelable: true })).toBe(false);
    expect(searchInput).toHaveFocus();
    expect(searchInput.selectionStart).toBe(0);
    expect(searchInput.selectionEnd).toBe("auth".length);

    searchInput.setSelectionRange(2, 2);
    searchInput.blur();

    expect(fireEvent.keyDown(window, { key: "F", metaKey: true, cancelable: true })).toBe(false);
    expect(searchInput).toHaveFocus();
    expect(searchInput.selectionStart).toBe(0);
    expect(searchInput.selectionEnd).toBe("auth".length);

    expect(
      fireEvent.keyDown(window, {
        key: "f",
        altKey: true,
        ctrlKey: true,
        cancelable: true,
      }),
    ).toBe(true);
    expect(
      fireEvent.keyDown(window, {
        key: "f",
        ctrlKey: true,
        metaKey: true,
        cancelable: true,
      }),
    ).toBe(true);
    expect(fireEvent.keyDown(window, { key: "g", ctrlKey: true, cancelable: true })).toBe(true);
  });

  it("does not steal browser find from other editable targets or open dashboard modals", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Fix auth" })).toBeInTheDocument();
    });

    const searchInput = await screen.findByLabelText("Filter sessions");

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Spawn Session" })).toBeInTheDocument();
    });

    const spawnPrompt = screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER);
    spawnPrompt.focus();
    expect(fireEvent.keyDown(spawnPrompt, { key: "f", ctrlKey: true, cancelable: true })).toBe(
      true,
    );
    expect(spawnPrompt).toHaveFocus();
    expect(searchInput).not.toHaveFocus();

    expect(fireEvent.keyDown(window, { key: "f", ctrlKey: true, cancelable: true })).toBe(true);
    expect(searchInput).not.toHaveFocus();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "Spawn Session" })).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "Open web terminal for api-a1" }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "Terminal api-a1" })).toBeInTheDocument();
    });

    expect(fireEvent.keyDown(window, { key: "f", metaKey: true, cancelable: true })).toBe(true);
    expect(searchInput).not.toHaveFocus();
  });

  it("does not open terminal from query params when session is not attachable", async () => {
    window.history.replaceState(null, "", "/?terminal=api-a1");
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            ...sessionsPayload(),
            sessions: [{ ...sessionsPayload().sessions[0], tmuxSession: null }],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Open web terminal for api-a1" })).toBeDisabled();
    });
    expect(screen.queryByRole("dialog", { name: "Terminal api-a1" })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.search).not.toContain("terminal=");
    });
  });

  it("shows only daemon-configured projects in filter and spawn dropdowns", async () => {
    const sessionsData = {
      lifecycleInstanceId: "test-instance",
      projects: [{ id: "sp", name: "Spur Core", configured: true, prefix: "sp", path: "/repo/sp" }],
      sessions: [
        {
          ...sessionsPayload().sessions[0],
          id: "spur-local-1",
          project: "spur-local",
          tmuxSession: "spur-local-1",
        },
      ],
    };
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, language: "" }));
      return new Response(JSON.stringify(sessionsData));
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Open web terminal for spur-local-1" }),
      ).toBeInTheDocument();
    });

    openProjectMenu();
    expect(screen.queryByRole("button", { name: "spur-local" })).toBeNull();
    expect(screen.getByRole("menuitemradio", { name: "Spur Core" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    fireEvent.click(spawnProject());
    const picker = within(screen.getByRole("dialog", { name: "Projects" }));
    expect(picker.queryByRole("button", { name: "spur-local" })).toBeNull();
    expect(picker.getByText("Spur Core")).toBeInTheDocument();
  });

  it("marks the built-in Shepherd project in project selectors", async () => {
    const sessionsData = {
      projects: [
        { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
        {
          id: "spur-shepherd",
          name: "Shepherd",
          configured: true,
          prefix: "shp",
          path: "/tmp/spur-data/shepherd",
          kind: "shepherd",
        },
      ],
      lifecycleInstanceId: "test-instance",
      sessions: sessionsPayload().sessions,
    };
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, language: "" }));
      const dashboardResponse = dashboardReadResponse(url, sessionsData);
      if (dashboardResponse) return dashboardResponse;
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    openProjectMenu();
    await waitFor(() => {
      expect(
        screen.getByRole("menuitemradio", { name: /Shepherd\s+built-in/i }),
      ).toBeInTheDocument();
    });
    const shepherdButton = screen.getByRole("menuitemradio", { name: /Shepherd\s+built-in/i });
    const apiButton = screen.getByRole("menuitemradio", { name: "API" });
    expect(
      shepherdButton.compareDocumentPosition(apiButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(within(shepherdButton).getByText(/built-in/i));
    expect(screen.getByRole("button", { name: "Project filter: Shepherd" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    expect(spawnProject()).toHaveTextContent("Shepherd (Built In)");
  });

  it("opens the spawn modal with Shepherd selected from the split spawn control", async () => {
    writeSpawnDraft({
      prompt: "Stale Shepherd prompt",
      agent: "codex",
      model: "gpt-5.6-codex",
      branch: "feature/stale-shepherd",
      branchIsExplicit: true,
      workspaceMode: "worktree",
      workspaceModeConfirmedFor: "api",
      defaultBranch: "main",
      planMode: true,
      selfDestruct: false,
      selfDestructConditions: "",
      steps: ["Stale step"],
      trackerUrl: null,
      sessionMode: null,
    });
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, language: "" }));
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
              {
                id: "spur-shepherd",
                name: "Shepherd",
                configured: true,
                prefix: "shp",
                path: "/tmp/spur-data/shepherd",
                kind: "shepherd",
              },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn Shepherd" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Shepherd" }));

    expect(spawnProject()).toHaveTextContent("Shepherd");
    expect(spawnAgentTrigger()).toHaveTextContent(/Claude/i);
    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue("");
    spawnOptions();
    expect(screen.getByLabelText("branch name")).toHaveValue("");
    expect(workspaceRadio("Worktree")).toBeChecked();
    expect(screen.queryByLabelText("Step 1")).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/shepherd/spawn", expect.anything());
  });

  it("lists cursor in spawn agent options and sends it on spawn", async () => {
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }
      if (url.startsWith("/api/models"))
        // A real cursor catalog never surfaces only "auto" as an option
        // (that id is the pre-rewrite placeholder DEFAULT_CURSOR_MODEL
        // launches actually resolve away from, see spawnDefaults); a
        // concrete second entry keeps this test from re-encoding that
        // sentinel as if it were a normal model choice.
        return new Response(
          JSON.stringify({
            models: [
              { id: "composer-1.5", label: "Composer 1.5" },
              { id: "auto", label: "Auto" },
            ],
          }),
        );
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      if (url === "/api/spawn") {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({
          projectId: "api",
          prompt: "",
          agent: "cursor",
          model: "composer-1.5",
          overrides: { worktree: true },
          preflightBatchId: "test-batch",
        });
        return new Response(
          JSON.stringify({ ...sessionsPayload().sessions[0], id: "api-cursor-1", agent: "cursor" }),
          { status: 201 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn Session" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));

    chooseSpawnAccount(/Cursor/i);
    selectSpawnProject("API");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn" })).not.toBeDisabled();
    });
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/spawn",
        expect.objectContaining({
          method: "POST",
          headers: { "content-type": "application/json" },
        }),
      );
    });
    const spawnCall = fetchMock.mock.calls.find(([url]) => url === "/api/spawn");
    expect(JSON.parse(String(spawnCall?.[1]?.body))).toEqual({
      projectId: "api",
      prompt: "",
      agent: "cursor",
      model: "composer-1.5",
      overrides: { worktree: true },
      preflightBatchId: "test-batch",
    });
  });

  it("allows spawning from the dashboard without a prompt", async () => {
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }
      if (url.startsWith("/api/models"))
        return new Response(JSON.stringify({ models: [{ id: "opus", label: "Opus" }] }));
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      if (url === "/api/spawn") {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({
          projectId: "api",
          prompt: "",
          agent: "claude",
          model: "opus",
          overrides: { worktree: true },
          preflightBatchId: "test-batch",
        });
        return new Response(JSON.stringify(sessionsPayload().sessions[0]), { status: 201 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn Session" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("API");

    const spawnButton = screen.getByRole("button", { name: "Spawn" });
    await waitFor(() => {
      expect(spawnButton).toBeEnabled();
    });
    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toBeInTheDocument();
    expect(screen.getByText("⌘ + ⏎")).toBeInTheDocument();
    expect(screen.queryByText("⌘/Ctrl+Enter")).not.toBeInTheDocument();

    fireEvent.click(spawnButton);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/spawn",
        expect.objectContaining({
          method: "POST",
          headers: { "content-type": "application/json" },
        }),
      );
    });
    const spawnCall = fetchMock.mock.calls.find(([url]) => url === "/api/spawn");
    expect(JSON.parse(String(spawnCall?.[1]?.body))).toEqual({
      projectId: "api",
      prompt: "",
      agent: "claude",
      model: "opus",
      overrides: { worktree: true },
      preflightBatchId: "test-batch",
    });
  });

  it("sends self-destruct settings from the spawn modal and resets them after success", async () => {
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }
      if (url.startsWith("/api/models"))
        return new Response(JSON.stringify({ models: [{ id: "opus", label: "Opus" }] }));
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url === "/api/spawn") {
        return new Response(JSON.stringify(sessionsPayload().sessions[0]), { status: 201 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn Session" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("API");
    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "Ship it" },
    });
    spawnOptions();
    fireEvent.click(screen.getByRole("checkbox", { name: "Auto-close session" }));
    fireEvent.change(screen.getByLabelText("Auto-close conditions"), {
      target: { value: "  tests pass  " },
    });
    const spawnButton = screen.getByRole("button", { name: "Spawn" });
    await waitFor(() => {
      expect(spawnButton).toBeEnabled();
    });
    fireEvent.click(spawnButton);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/spawn",
        expect.objectContaining({
          method: "POST",
          headers: { "content-type": "application/json" },
        }),
      );
    });
    const spawnCall = fetchMock.mock.calls.find(([url]) => url === "/api/spawn");
    expect(JSON.parse(String(spawnCall?.[1]?.body))).toEqual({
      projectId: "api",
      prompt: "Ship it",
      agent: "claude",
      model: "opus",
      overrides: { worktree: true },
      preflightBatchId: "test-batch",
      selfDestruct: {
        enabled: true,
        conditions: "tests pass",
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    spawnOptions();
    expect(screen.getByRole("checkbox", { name: "Auto-close session" })).not.toBeChecked();
    expect(screen.queryByLabelText("Auto-close conditions")).not.toBeInTheDocument();
  });

  it("shows the default self-destruct condition as a placeholder and omits conditions when left blank", async () => {
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }
      if (url.startsWith("/api/models"))
        return new Response(JSON.stringify({ models: [{ id: "opus", label: "Opus" }] }));
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url === "/api/spawn") {
        return new Response(JSON.stringify(sessionsPayload().sessions[0]), { status: 201 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn Session" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("API");
    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "Ship it" },
    });
    spawnOptions();
    fireEvent.click(screen.getByRole("checkbox", { name: "Auto-close session" }));

    const conditionsField = screen.getByLabelText("Auto-close conditions");
    expect(conditionsField).toHaveAttribute(
      "placeholder",
      "Leave empty to close when task objectives are done",
    );
    expect(conditionsField).toHaveValue("");

    const spawnButton = screen.getByRole("button", { name: "Spawn" });
    await waitFor(() => {
      expect(spawnButton).toBeEnabled();
    });
    fireEvent.click(spawnButton);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/spawn",
        expect.objectContaining({
          method: "POST",
          headers: { "content-type": "application/json" },
        }),
      );
    });
    const spawnCall = fetchMock.mock.calls.find(([url]) => url === "/api/spawn");
    expect(JSON.parse(String(spawnCall?.[1]?.body))).toEqual({
      projectId: "api",
      prompt: "Ship it",
      agent: "claude",
      model: "opus",
      overrides: { worktree: true },
      preflightBatchId: "test-batch",
      selfDestruct: { enabled: true },
    });
  });

  it("adds image attachments in the spawn prompt and includes them in the spawn payload", async () => {
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }
      if (url.startsWith("/api/models"))
        return new Response(JSON.stringify({ models: [{ id: "opus", label: "Opus" }] }));
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url === "/api/spawn") {
        expect(init?.method).toBe("POST");
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body).toMatchObject({
          projectId: "api",
          prompt: "Ship image flow",
          agent: "claude",
        });
        expect(body.attachments).toEqual([{ name: "spawn.png", data: expect.any(String) }]);
        return new Response(JSON.stringify(sessionsPayload().sessions[0]), { status: 201 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn Session" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("API");
    const prompt = screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER);
    fireEvent.change(prompt, { target: { value: "Ship image flow" } });
    fireEvent.paste(prompt, {
      clipboardData: {
        files: [new File(["png"], "spawn.png", { type: "image/png" })],
      },
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Remove spawn.png" })).toBeInTheDocument();
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn" })).not.toBeDisabled();
    });
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/spawn",
        expect.objectContaining({
          method: "POST",
          headers: { "content-type": "application/json" },
        }),
      );
    });
  });

  it("shows an attach-file picker inside the spawn prompt and accepts files from it", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const { container } = render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn Session" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    expect(screen.getByRole("button", { name: "Attach file" })).toBeInTheDocument();

    const fileInput = container.querySelector('input[type="file"]');
    expect(fileInput).not.toBeNull();
    fireEvent.change(fileInput as HTMLInputElement, {
      target: { files: [new File(["png"], "picker.png", { type: "image/png" })] },
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Remove picker.png" })).toBeInTheDocument();
    });
  });

  it("restores a saved spawn prompt from history with its timestamp", async () => {
    window.localStorage.setItem(
      "spur:input-history:spawn-prompt",
      JSON.stringify([
        {
          value: "Re-run the flaky deploy",
          savedAt: "2026-04-17T12:34:56.000Z",
        },
      ]),
    );

    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn Session" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    expect(screen.queryByText(/^History$/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "History" }));

    expect(screen.getByText("2026-04-17 12:34 UTC")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Re-run the flaky deploy/i }));

    expect(screen.getByDisplayValue("Re-run the flaky deploy")).toBeInTheDocument();
  });

  it("inserts a slash suggestion into the spawn prompt", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      if (url === "/api/projects/api/slash-commands?agent=claude") {
        return new Response(
          JSON.stringify({
            agent: "claude",
            commands: [
              {
                id: "cmd-compact",
                label: "/compact",
                insertText: "/compact",
                detail: "Compact the chat",
                source: "built-in",
                kind: "command",
              },
              {
                id: "cmd-review",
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
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn Session" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("API");
    const prompt = screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER);
    fireEvent.change(prompt, { target: { value: "/" } });
    await waitFor(() => {
      expect(screen.getByRole("option", { name: /\/compact/i })).toBeInTheDocument();
    });
    expect(screen.getAllByRole("option").map((item) => item.getAttribute("aria-label"))).toEqual([
      "/compact",
      "/review",
    ]);
    expect(screen.queryByText("Favorites")).not.toBeInTheDocument();

    fireEvent.keyDown(prompt, { key: "ArrowDown" });
    const reviewFavoriteButton = screen.getByRole("button", { name: "Add favorite /review" });
    fireEvent.click(reviewFavoriteButton);
    expect(screen.getByRole("button", { name: "Remove favorite /review" })).toBeInTheDocument();
    expect(screen.getAllByRole("option").map((item) => item.getAttribute("aria-label"))).toEqual([
      "/review",
      "/compact",
    ]);
    expect(screen.getAllByText(/^(Favorites|Commands)$/).map((item) => item.textContent)).toEqual([
      "Favorites",
      "Commands",
    ]);
    expect(window.localStorage.getItem("spur:slash-suggestion-favorites")).toBe(
      JSON.stringify(["command:project:cmd-review"]),
    );

    fireEvent.click(screen.getByRole("option", { name: /\/compact/i }));

    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue("/compact ");
  });

  it("clears the spawn prompt from the corner button", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn Session" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("API");
    const prompt = screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER);
    fireEvent.change(prompt, { target: { value: "Clear this prompt" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear spawn prompt" }));

    expect(prompt).toHaveValue("");
    expect(prompt).toHaveFocus();
  });

  it.each([
    {
      label: "Cmd+Enter",
      prompt: "Ship hotkey",
      keydown: { key: "Enter", metaKey: true },
    },
  ])(
    "submits spawn when pressing $label in prompt textarea",
    async ({ keydown, prompt: value }) => {
      const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input.url;
        if (url === "/api/runtime/resources")
          return new Response(JSON.stringify({ available: false }));
        if (url === "/api/runtime/voice")
          return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
        if (url === "/api/sessions")
          return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
        if (url.startsWith("/api/models"))
          return new Response(JSON.stringify({ models: [{ id: "opus", label: "Opus" }] }));
        if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
          return new Response(JSON.stringify({ model: null, worktree: true }));
        if (url.endsWith("/preflight-batches"))
          return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
        if (url === "/api/spawn")
          return new Response(JSON.stringify(sessionsPayload().sessions[0]), { status: 201 });
        throw new Error(`Unexpected fetch: ${url} ${JSON.stringify(init)}`);
      });

      render(<Dashboard />);

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Spawn Session" })).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
      selectSpawnProject("API");
      const prompt = screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER);
      fireEvent.change(prompt, { target: { value } });
      await waitFor(() => {
        expect(spawnAgentTrigger()).toHaveTextContent("Opus");
      });
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Spawn", exact: true })).toBeEnabled();
      });
      fireEvent.keyDown(prompt, keydown);

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/spawn",
          expect.objectContaining({
            method: "POST",
            headers: { "content-type": "application/json" },
          }),
        );
        expect(screen.queryByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).not.toBeInTheDocument();
      });
      const spawnCall = fetchMock.mock.calls.find(([url]) => url === "/api/spawn");
      expect(JSON.parse(String(spawnCall?.[1]?.body))).toEqual({
        projectId: "api",
        prompt: value,
        agent: "claude",
        model: "opus",
        overrides: { worktree: true },
        preflightBatchId: "test-batch",
      });
    },
  );

  it("keeps Spawn disabled while the model resolves, enables once settled with a concrete model", async () => {
    let resolveModels: ((response: Response) => void) | undefined;
    const pendingModels = new Promise<Response>((resolve) => {
      resolveModels = resolve;
    });
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      if (url.startsWith("/api/models")) return pendingModels;
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);
    await screen.findByRole("button", { name: "Spawn Session" });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("API");

    expect(screen.getByRole("button", { name: "Spawn" })).toBeDisabled();

    resolveModels?.(
      new Response(JSON.stringify({ models: [{ id: "opus", label: "Opus" }] }), { status: 200 }),
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn" })).not.toBeDisabled();
    });
  });

  it("keeps Spawn enabled and omits model from the payload when the catalog settles empty", async () => {
    let spawnBody: Record<string, unknown> | null = null;
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      if (url.startsWith("/api/models")) return new Response(JSON.stringify({ models: [] }));
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      if (url === "/api/spawn") {
        spawnBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify(sessionsPayload().sessions[0]), { status: 201 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);
    await screen.findByRole("button", { name: "Spawn Session" });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("API");

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn" })).not.toBeDisabled();
    });
    expect(spawnAgentTrigger()).toHaveTextContent("No models");
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));

    await waitFor(() => {
      expect(spawnBody).not.toBeNull();
    });
    expect(spawnBody).not.toHaveProperty("model");
  });

  it("keeps Spawn disabled and shows an error banner when the models fetch errors, distinct from a genuinely empty catalog", async () => {
    // F3: a model-fetch error is not the same as a settled-empty catalog —
    // it must keep blocking submit and surface what failed, the same way an
    // unresolved workspace-mode default does, instead of silently spawning
    // with model omitted as if nothing were wrong.
    let spawnCalled = false;
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      if (url.startsWith("/api/models"))
        return new Response(JSON.stringify({ error: "network down" }), { status: 502 });
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url === "/api/spawn") {
        spawnCalled = true;
        return new Response(JSON.stringify(sessionsPayload().sessions[0]), { status: 201 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);
    await screen.findByRole("button", { name: "Spawn Session" });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("API");

    await waitFor(() => {
      expect(
        screen.getByText(/couldn't load the model catalog: network down/i),
      ).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Spawn" })).toBeDisabled();

    // Stays disabled — an errored catalog fetch has no manual escape hatch
    // the way workspace mode does (there is no model to hand-pick when the
    // list itself never loaded).
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByRole("button", { name: "Spawn" })).toBeDisabled();
    expect(spawnCalled).toBe(false);
  });

  it("toggles voice recording from the spawn prompt with Cmd+.", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice") {
        return new Response(
          JSON.stringify({ available: true, modelPath: "/models/ggml-base.en.bin", language: "" }),
        );
      }
      if (url === "/api/runtime/voice/transcribe" && init?.method === "POST") {
        return new Response(JSON.stringify({ text: "Spawn voice transcript" }), { status: 200 });
      }
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      throw new Error(`Unexpected fetch: ${url} ${JSON.stringify(init)}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn Session" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("API");

    const prompt = screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER);

    const dialog = within(screen.getByRole("dialog", { name: "Spawn Session" }));
    await dialog.findByRole("button", { name: "Start voice recording" });
    fireEvent.keyDown(prompt, { key: ".", metaKey: true });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Stop recording, keep the text" }),
      ).toBeInTheDocument();
    });

    fireEvent.keyDown(prompt, { key: ".", metaKey: true });
    await waitFor(() => {
      expect(screen.getByDisplayValue("Spawn voice transcript")).toBeInTheDocument();
    });
  });

  it.each(["button", "shortcut"] as const)(
    "waits for voice finalization before Spawn via %s",
    async (entryPoint) => {
      let finishDictation!: (response: Response) => void;
      const transcription = new Promise<Response>((resolve) => {
        finishDictation = resolve;
      });
      const launchBodies: Array<{ prompt: string }> = [];
      const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input.url;
        if (url === "/api/runtime/voice") return Response.json({ available: true, language: "" });
        if (url === "/api/runtime/voice/transcribe") return transcription;
        if (url.startsWith("/api/models")) return Response.json({ models: [] });
        if (url.includes("spawn-defaults")) return Response.json({ model: null, worktree: true });
        if (url.endsWith("/preflight-batches"))
          return Response.json({ preflightBatchId: "voice-batch" });
        if (url === "/api/preflight") return Response.json({ branch: null });
        if (url === "/api/spawn") {
          launchBodies.push(JSON.parse(String(init?.body)));
          return Response.json(
            { ...sessionsPayload().sessions[0], id: "api-voice" },
            { status: 201 },
          );
        }
        return dashboardReadResponse(url, sessionsPayload()) ?? Response.json({ available: false });
      });

      render(<Dashboard />);
      fireEvent.click(await screen.findByRole("button", { name: "Spawn Session" }));
      const dialog = within(screen.getByRole("dialog", { name: "Spawn Session" }));
      const mic = await dialog.findByRole("button", { name: "Start voice recording" });
      const prompt = screen.getByLabelText("Prompt...");
      fireEvent.change(prompt, { target: { value: "Typed first" } });
      fireEvent.click(mic);
      await screen.findByRole("button", { name: "Stop recording, keep the text" });
      const submit = screen.getByRole("button", { name: "Spawn", exact: true });
      await waitFor(() => expect(submit).toBeEnabled());
      if (entryPoint === "button") fireEvent.click(submit);
      else fireEvent.keyDown(prompt, { key: "Enter", metaKey: true });

      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith("/api/runtime/voice/transcribe", expect.anything()),
      );
      expect(launchBodies).toHaveLength(0);
      await act(async () => finishDictation(Response.json({ text: "Dictated last" })));
      await waitFor(() => expect(launchBodies).toHaveLength(1));
      expect(launchBodies[0]?.prompt).toBe("Typed first\nDictated last");
    },
  );

  it("does not submit spawn on plain Enter in prompt textarea", async () => {
    let spawnCalls = 0;
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      if (url === "/api/spawn") {
        spawnCalls += 1;
        return new Response(JSON.stringify(sessionsPayload().sessions[0]), { status: 201 });
      }
      throw new Error(`Unexpected fetch: ${url} ${JSON.stringify(init)}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn Session" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("API");
    const prompt = screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER);
    fireEvent.change(prompt, { target: { value: "Do not submit" } });
    fireEvent.keyDown(prompt, { key: "Enter" });

    expect(spawnCalls).toBe(0);
  });

  it("defaults spawn project to the selected dashboard filter project", async () => {
    const sessionsData = {
      projects: [
        { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
        { id: "sp", name: "Spur Core", configured: true, prefix: "sp", path: "/repo/sp" },
      ],
      lifecycleInstanceId: "test-instance",
      sessions: [sessionsPayload().sessions[0]],
    };
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      const dashboardResponse = dashboardReadResponse(url, sessionsData);
      if (dashboardResponse) return dashboardResponse;
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Open web terminal for api-a1" }),
      ).toBeInTheDocument();
    });

    selectProjectFilter("Spur Core");
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));

    expect(spawnProject()).toHaveTextContent("Spur Core");
  });

  it("keeps a manual spawn project override while the modal is open", async () => {
    const sessionsData = {
      projects: [
        { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
        { id: "sp", name: "Spur Core", configured: true, prefix: "sp", path: "/repo/sp" },
      ],
      lifecycleInstanceId: "test-instance",
      sessions: [sessionsPayload().sessions[0]],
    };
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      const dashboardResponse = dashboardReadResponse(url, sessionsData);
      if (dashboardResponse) return dashboardResponse;
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Open web terminal for api-a1" }),
      ).toBeInTheDocument();
    });

    selectProjectFilter("Spur Core");
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));

    selectSpawnProject("API");
    expect(spawnProject()).toHaveTextContent("API");
  });

  it("uses stored spawn project for all-projects filter and ignores stale values", async () => {
    const sessionsData = {
      projects: [
        { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
        { id: "sp", name: "Spur Core", configured: true, prefix: "sp", path: "/repo/sp" },
      ],
      lifecycleInstanceId: "test-instance",
      sessions: [sessionsPayload().sessions[0]],
    };
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      return new Response(JSON.stringify(sessionsData));
    });

    window.localStorage.setItem("spur:last-spawn-project", "sp");
    const { unmount } = render(<Dashboard />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Open web terminal for api-a1" }),
      ).toBeInTheDocument();
    });
    expect(projectFilterButton()).toHaveTextContent("All Projects");

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    expect(spawnProject()).toHaveTextContent("Spur Core");

    unmount();
    window.localStorage.setItem("spur:last-spawn-project", "missing-project");
    render(<Dashboard />);
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Open web terminal for api-a1" }),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    expect(spawnProject()).toHaveTextContent("API");
  });

  it("restores the complete non-sensitive spawn draft after close and remount", async () => {
    let holdSessionsResponse = false;
    let resolveHeldSessions: ((response: Response) => void) | undefined;
    const heldSessionsResponse = new Promise<Response>((resolve) => {
      resolveHeldSessions = resolve;
    });
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions" && holdSessionsResponse) return heldSessionsResponse;
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      if (url === "/api/models?agent=claude" || url === "/api/models?agent=codex") {
        return new Response(
          JSON.stringify({
            models: [{ id: "gpt-5.6-codex", label: "GPT-5.6 Codex", isDefault: false }],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url === "/api/preflight")
        return new Response(JSON.stringify({ branch: null }), { status: 200 });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const firstRender = render(<Dashboard />);
    await screen.findByRole("button", { name: "Spawn Session" });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    chooseSpawnAccount("Codex Auto", "Codex");
    if (spawnAgentTrigger().getAttribute("aria-expanded") !== "true")
      fireEvent.click(spawnAgentTrigger());
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /GPT-5.6 Codex/ }));
    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "Keep this draft" },
    });
    spawnOptions();
    fireEvent.change(screen.getByLabelText("branch name"), {
      target: { value: "feature/keep-draft" },
    });
    fireEvent.click(workspaceRadio("Worktree"));
    fireEvent.change(screen.getByPlaceholderText("Base branch"), {
      target: { value: "release" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Auto-close session" }));
    fireEvent.change(screen.getByLabelText("Auto-close conditions"), {
      target: { value: "After review" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add follow-up" }));
    fireEvent.change(screen.getByLabelText("Step 1"), { target: { value: "Run tests" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Plan" }));

    await waitFor(() => {
      const stored = window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY);
      expect(stored).toContain("Keep this draft");
      expect(stored).not.toContain("attachments");
    });

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue("Keep this draft");
    expect(spawnAgentTrigger()).toHaveTextContent(/Codex/i);
    await waitFor(() => {
      expect(spawnAgentTrigger()).toHaveTextContent("GPT-5.6 Codex");
    });

    firstRender.unmount();
    holdSessionsResponse = true;
    render(<Dashboard />);
    await screen.findByRole("button", { name: "Spawn Session" });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue("Keep this draft");
    resolveHeldSessions?.(new Response(JSON.stringify(sessionsPayload()), { status: 200 }));

    await waitFor(() => {
      expect(spawnProject()).toHaveTextContent("API");
    });
    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue("Keep this draft");
    spawnOptions();
    expect(screen.getByLabelText("branch name")).toHaveValue("feature/keep-draft");
    expect(workspaceRadio("Worktree")).toBeChecked();
    expect(screen.getByPlaceholderText("Base branch")).toHaveValue("release");
    expect(screen.getByRole("checkbox", { name: "Plan" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Auto-close session" })).toBeChecked();
    expect(screen.getByLabelText("Auto-close conditions")).toHaveValue("After review");
    expect(screen.getByLabelText("Step 1")).toHaveValue("Run tests");
  });

  it("clears restored launch settings and storage while prompt clear preserves the settings", async () => {
    writeSpawnDraft({
      prompt: "Keep this draft",
      agent: "claude",
      model: null,
      branch: "feature/keep-draft",
      branchIsExplicit: true,
      workspaceMode: "shared",
      workspaceModeConfirmedFor: "api",
      defaultBranch: "release",
      planMode: true,
      selfDestruct: true,
      selfDestructConditions: "After review",
      steps: ["Run tests"],
      trackerUrl: null,
      sessionMode: null,
      preflightBatchId: "saved-batch",
      preflightBatchProjectId: "api",
    });
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("/api/models")) return Response.json({ models: [] });
      if (url.includes("/spawn-defaults")) return Response.json({ model: null, worktree: true });
      return dashboardReadResponse(url, sessionsPayload()) ?? Response.json({ available: false });
    });

    render(<Dashboard />);
    await screen.findByRole("link", { name: "Fix auth" });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Spawn" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Clear spawn prompt" }));
    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue("");
    spawnOptions();
    expect(screen.getByLabelText("branch name")).toHaveValue("feature/keep-draft");
    expect(workspaceRadio("Shared")).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Clear draft" }));
    expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toBeNull();
    expect(screen.queryByText("Draft restored")).toBeNull();
    expect(spawnProject()).toHaveTextContent("API");
    await waitFor(() => expect(screen.getByRole("button", { name: "Spawn" })).toBeEnabled());
    spawnOptions();
    expect(screen.getByLabelText("branch name")).toHaveValue("");
    expect(workspaceRadio("Worktree")).toBeChecked();
    expect(screen.getByPlaceholderText("Base branch")).toHaveValue("");
    expect(screen.getByRole("checkbox", { name: "Plan" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Auto-close session" })).not.toBeChecked();
    expect(screen.queryByLabelText("Step 1")).toBeNull();
    expect(spawnAgentTrigger()).toHaveTextContent(/Claude/i);

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(readSpawnDraft()).toMatchObject({
      prompt: "",
      agent: "claude",
      branch: "",
      workspaceModeConfirmedFor: null,
      defaultBranch: "",
      planMode: false,
      selfDestruct: false,
      selfDestructConditions: "",
      steps: [],
      preflightBatchId: null,
    });
  });

  it("debounces spawn draft writes and flushes pending edits on every close path", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      if (url === "/api/models?agent=claude")
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      if (url === "/api/preflight")
        return new Response(JSON.stringify({ branch: null }), { status: 200 });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);
    await screen.findByRole("button", { name: "Spawn Session" });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    vi.useFakeTimers();

    const prompt = screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER);
    fireEvent.change(prompt, { target: { value: "First edit" } });
    fireEvent.change(prompt, { target: { value: "Latest edit" } });
    expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(499);
    });
    expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toContain("Latest edit");

    fireEvent.change(prompt, { target: { value: "Close now" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toContain("Close now");

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    const reopenedPrompt = screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER);
    fireEvent.change(reopenedPrompt, { target: { value: "Escape now" } });
    fireEvent.keyDown(reopenedPrompt, { key: "Escape" });
    expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toContain("Escape now");
    expect(screen.queryByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue("Escape now");
  });

  it.each(["replacement", "lost-response", "lost-allocation"] as const)(
    "shares allocated batches through cancelled previews and %s",
    async (outcome) => {
      let allocate: (response: Response) => void = () => undefined;
      const allocation = new Promise<Response>((resolve) => {
        allocate = resolve;
      });
      let finishPreview: (response: Response) => void = () => undefined;
      let failPreview: (error: Error) => void = () => undefined;
      const preview = new Promise<Response>((resolve, reject) => {
        finishPreview = resolve;
        failPreview = reject;
      });
      const previewBodies: string[] = [];
      let allocations = 0;
      vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input.url;
        if (url.endsWith("/preflight-batches")) {
          allocations += 1;
          if (outcome === "lost-allocation" && allocations === 1)
            throw new Error("Allocation response lost");
          return allocation;
        }
        if (url === "/api/preflight") {
          previewBodies.push(String(init?.body));
          if (previewBodies.length === 1) return preview;
          return new Response(
            JSON.stringify({
              branch: "feature/result",
              ...(previewBodies.length === 3 ? { preflightBatchId: "recovered-batch" } : {}),
              preflightTokenUsageView: {
                status: previewBodies.length === 3 ? "partial" : "measured",
                inputTokens: 80,
                outputTokens: 20,
                totalTokens: 100,
                attemptCount: previewBodies.length === 3 ? 1 : 3,
                unknownAttemptCount: 0,
                providerIterationCount: 2,
                byProvider: { claude: { totalTokens: 100 } },
              },
            }),
          );
        }
        if (url === "/api/runtime/resources")
          return new Response(JSON.stringify({ available: false }));
        if (url === "/api/runtime/voice") return new Response(JSON.stringify({ available: false }));
        if (url === "/api/sessions") return new Response(JSON.stringify(sessionsPayload()));
        if (url.startsWith("/api/models")) return new Response(JSON.stringify({ models: [] }));
        if (url.includes("/spawn-defaults"))
          return new Response(JSON.stringify({ model: null, worktree: true }));
        if (url.includes("/branches/exists"))
          return new Response(JSON.stringify({ exists: false, remote: false, checkedOutAt: null }));
        throw new Error(`Unexpected fetch: ${url}`);
      });
      render(<Dashboard />);
      fireEvent.click(await screen.findByRole("button", { name: "Spawn Session" }));
      const prompt = screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER);
      fireEvent.change(prompt, { target: { value: "First prompt" } });
      await waitFor(() => expect(allocations).toBe(1));
      fireEvent.change(prompt, { target: { value: "Supersede during allocation" } });
      allocate(new Response(JSON.stringify({ preflightBatchId: "server-batch" })));
      await waitFor(() => expect(previewBodies).toHaveLength(1));
      expect(previewBodies[0]).toContain('"preflightBatchId":"server-batch"');
      expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toContain("server-batch");
      fireEvent.change(prompt, { target: { value: "Supersede paid preview" } });
      if (outcome === "replacement")
        finishPreview(
          new Response(
            JSON.stringify({ preflightBatchId: "replacement-batch", branch: "feature/stale" }),
          ),
        );
      else failPreview(new Error("Response lost after paid work"));
      await waitFor(() => expect(previewBodies).toHaveLength(2));
      expect(previewBodies[1]).toContain(
        `"preflightBatchId":"${outcome === "replacement" ? "replacement-batch" : "server-batch"}"`,
      );
      expect(allocations).toBe(outcome === "lost-allocation" ? 2 : 1);
      spawnOptions();
      expect(await screen.findByText("100", { exact: false })).toBeInTheDocument();
      expect(screen.getByLabelText("branch name")).toHaveValue("feature/result");
      fireEvent.change(prompt, { target: { value: "Recover corrupted batch" } });
      expect(await screen.findByText("Pre-flight tokens: 100 · partial")).toBeInTheDocument();
      expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toContain("recovered-batch");
    },
  );

  it("keeps a restored explicit branch when preflight suggests another branch", async () => {
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "allocated-batch" }));
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      if (url === "/api/models?agent=claude")
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url === "/api/preflight") {
        return new Response(JSON.stringify({ branch: "feature/auto-branch" }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    writeSpawnDraft({
      prompt: "Keep the chosen branch",
      agent: "claude",
      model: null,
      branch: "feature/explicit-branch",
      branchIsExplicit: true,
      workspaceMode: "worktree",
      workspaceModeConfirmedFor: "api",
      defaultBranch: "",
      planMode: false,
      selfDestruct: false,
      selfDestructConditions: "",
      steps: [],
      trackerUrl: null,
      sessionMode: null,
    });

    render(<Dashboard />);
    await screen.findByRole("button", { name: "Spawn Session" });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));

    await waitFor(
      () => {
        expect(fetchMock).toHaveBeenCalledWith("/api/preflight", expect.anything());
      },
      { timeout: 1_500 },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    spawnOptions();
    expect(screen.getByLabelText("branch name")).toHaveValue("feature/explicit-branch");

    fireEvent.change(screen.getByLabelText("branch name"), { target: { value: "" } });
    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "Generate a new branch" },
    });
    await waitFor(
      () => {
        expect(screen.getByLabelText("branch name")).toHaveValue("feature/auto-branch");
      },
      { timeout: 1_500 },
    );
  });

  it("allows preflight to fill a branch after normalization clears explicit input", async () => {
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "allocated-batch" }));
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      if (url === "/api/models?agent=claude")
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url === "/api/preflight") {
        return new Response(JSON.stringify({ branch: "feature/auto-branch" }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);
    await screen.findByRole("button", { name: "Spawn Session" });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "Generate a branch" },
    });
    spawnOptions();
    const branchInput = screen.getByLabelText("branch name");
    fireEvent.change(branchInput, { target: { value: "?*:" } });
    fireEvent.blur(branchInput);

    expect(branchInput).toHaveValue("");
    await waitFor(
      () => {
        expect(fetchMock).toHaveBeenCalledWith("/api/preflight", expect.anything());
        expect(branchInput).toHaveValue("feature/auto-branch");
      },
      { timeout: 1_500 },
    );
  });

  it("posts a preflight branch with its case kept after blur", async () => {
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "allocated-batch" }));
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      if (url === "/api/models?agent=claude")
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url === "/api/preflight") {
        return new Response(JSON.stringify({ branch: "claude-PROJ-5542" }), { status: 200 });
      }
      if (url === "/api/spawn")
        return new Response(JSON.stringify({ ...sessionsPayload().sessions[0], id: "api-9" }), {
          status: 201,
        });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);
    await screen.findByRole("button", { name: "Spawn Session" });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "Generate a branch" },
    });
    spawnOptions();
    const branchInput = screen.getByLabelText("branch name");
    await waitFor(
      () => {
        expect(branchInput).toHaveValue("claude-PROJ-5542");
      },
      { timeout: 1_500 },
    );
    fireEvent.blur(branchInput);
    expect(branchInput).toHaveValue("claude-PROJ-5542");
    expect(screen.queryByText(/will create/)).not.toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn" })).not.toBeDisabled();
    });
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/spawn", expect.anything());
    });
    const spawnCall = fetchMock.mock.calls.find(([url]) => url === "/api/spawn");
    expect(JSON.parse(String(spawnCall?.[1]?.body)).branch).toBe("claude-PROJ-5542");
  });

  it("cleans a typed branch on blur without changing its case", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "allocated-batch" }));
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      if (url === "/api/models?agent=claude")
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url === "/api/preflight")
        return new Response(JSON.stringify({ branch: null }), { status: 200 });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);
    await screen.findByRole("button", { name: "Spawn Session" });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    spawnOptions();
    const branchInput = screen.getByLabelText("branch name");
    fireEvent.change(branchInput, { target: { value: "Test 2" } });
    fireEvent.blur(branchInput);

    expect(branchInput).toHaveValue("Test-2");
  });

  it("keeps prompt edits made before projects finish loading", async () => {
    let resolveSessions: ((response: Response) => void) | undefined;
    const sessionsResponse = new Promise<Response>((resolve) => {
      resolveSessions = resolve;
    });
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions") return sessionsResponse;
      if (url === "/api/models?agent=claude")
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      if (url === "/api/preflight")
        return new Response(JSON.stringify({ branch: null }), { status: 200 });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    writeSpawnDraft({
      prompt: "Stored prompt",
      agent: "claude",
      model: null,
      branch: "",
      branchIsExplicit: false,
      workspaceMode: "worktree",
      workspaceModeConfirmedFor: "api",
      defaultBranch: "",
      planMode: false,
      selfDestruct: false,
      selfDestructConditions: "",
      steps: [],
      trackerUrl: null,
      sessionMode: null,
    });

    render(<Dashboard />);
    fireEvent.click(await screen.findByRole("button", { name: "Spawn Session" }));
    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "Typed while loading" },
    });
    resolveSessions?.(new Response(JSON.stringify(sessionsPayload()), { status: 200 }));

    await waitFor(() => {
      expect(spawnProject()).toHaveTextContent("API");
    });
    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue(
      "Typed while loading",
    );
    await waitFor(() => {
      expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toContain("Typed while loading");
    });
  });

  it("draft persists when project is removed and fallback is selected", async () => {
    let projects = [
      { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
      { id: "sp", name: "Spur", configured: true, prefix: "sp", path: "/repo/sp" },
    ];
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions") {
        return new Response(JSON.stringify({ ...sessionsPayload(), projects }), { status: 200 });
      }
      if (url === "/api/models?agent=claude")
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      if (url === "/api/preflight")
        return new Response(JSON.stringify({ branch: null }), { status: 200 });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const client = createTestQueryClient();
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    rtlRender(<Dashboard />, { wrapper: Wrapper });
    await screen.findByRole("link", { name: "Fix auth" });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    expect(spawnProject()).toHaveTextContent("API");
    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "API-only edits" },
    });
    await waitFor(() => {
      expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toContain("API-only edits");
    });

    projects = [{ id: "sp", name: "Spur", configured: true, prefix: "sp", path: "/repo/sp" }];
    await act(async () => {
      await client.refetchQueries({ queryKey: ["sessions"] });
    });

    await waitFor(() => {
      expect(spawnProject()).toHaveTextContent("Spur");
    });
    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue("API-only edits");
    expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toContain("API-only edits");
  });

  it("project switch preserves current form fields", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(
          JSON.stringify({
            ...sessionsPayload(),
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
              { id: "sp", name: "Spur", configured: true, prefix: "sp", path: "/repo/sp" },
            ],
          }),
          { status: 200 },
        );
      if (url === "/api/models?agent=claude")
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      if (url === "/api/preflight")
        return new Response(JSON.stringify({ branch: null }), { status: 200 });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);
    await screen.findByRole("button", { name: "Spawn Session" });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));

    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "My draft text" },
    });
    spawnOptions();
    fireEvent.change(screen.getByLabelText("branch name"), {
      target: { value: "feature/my-branch" },
    });

    selectSpawnProject("Spur");

    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue("My draft text");
    spawnOptions();
    expect(screen.getByLabelText("branch name")).toHaveValue("feature/my-branch");
    expect(spawnProject()).toHaveTextContent("Spur");
  });

  it("keeps All Projects selected after spawn, shows the placeholder, and remembers the last spawn project", async () => {
    const sessionsData = {
      projects: [
        { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
        { id: "sp", name: "Spur Core", configured: true, prefix: "sp", path: "/repo/sp" },
      ],
      lifecycleInstanceId: "test-instance",
      sessions: [sessionsPayload().sessions[0]],
    };
    const spawnedSession = {
      ...sessionsData.sessions[0],
      id: "sp-spawn-1",
      project: "sp",
      prompt: "Ship it",
      status: "spawning",
      state: "working",
      runtimeAlive: false,
      workspaceExists: false,
      tmuxSession: "sp-spawn-1",
      worktreePath: "/tmp/worktrees/sp-spawn-1",
    };

    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      if (url === "/api/preflight")
        return new Response(JSON.stringify({ branch: null }), { status: 200 });
      if (url.startsWith("/api/models"))
        return new Response(JSON.stringify({ models: [{ id: "opus", label: "Opus" }] }));
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url === "/api/spawn")
        return new Response(JSON.stringify(spawnedSession), { status: 201 });
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsData), { status: 200 });
      throw new Error(`Unexpected fetch: ${url} ${JSON.stringify(init)}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Open web terminal for api-a1" }),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("Spur Core");
    expect(window.localStorage.getItem("spur:last-spawn-project")).toBe("sp");
    spawnOptions();
    fireEvent.change(screen.getByLabelText("branch name"), {
      target: { value: "feature/ship-it" },
    });
    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "Ship it" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add follow-up" }));
    fireEvent.change(screen.getByLabelText("Step 1"), {
      target: { value: "Ship the fix" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Plan" }));
    expect(screen.getByLabelText("Step 1")).toBeDisabled();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn" })).not.toBeDisabled();
    });
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));

    await waitFor(() => {
      expect(window.localStorage.getItem("spur:last-spawn-project")).toBe("sp");
      expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toBeNull();
      expect(screen.queryByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).not.toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Ship it" })).toBeInTheDocument();
    });

    expect(projectFilterButton()).toHaveTextContent("All Projects");
    expect(window.location.search).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));

    expect(spawnProject()).toHaveTextContent("Spur Core");
    expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue("");
    spawnOptions();
    expect(screen.getByLabelText("branch name")).toHaveValue("");
    expect(screen.getByRole("checkbox", { name: "Plan" })).not.toBeChecked();
    expect(screen.queryByLabelText("Step 1")).not.toBeInTheDocument();
  });

  it.each([false, true])("keeps project on spawn (list held: %s)", async (holdSessionRead) => {
    window.history.replaceState(null, "", "/?project=api");
    const sessionsData = {
      projects: [
        { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
        { id: "sp", name: "Spur Core", configured: true, prefix: "sp", path: "/repo/sp" },
      ],
      lifecycleInstanceId: "test-instance",
      sessions: [sessionsPayload().sessions[0]],
    };
    const spawned = {
      ...sessionsData.sessions[0],
      id: "api-spawn-1",
      prompt: "Spawn in matching filter",
      status: "spawning",
      state: "working",
      runtimeAlive: false,
      workspaceExists: false,
      tmuxSession: "api-spawn-1",
      worktreePath: "/tmp/worktrees/api-spawn-1",
    };
    const heldReads: AbortSignal[] = [];
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      if (url === "/api/preflight")
        return new Response(JSON.stringify({ branch: null }), { status: 200 });
      if (url.startsWith("/api/models"))
        return new Response(JSON.stringify({ models: [{ id: "opus", label: "Opus" }] }));
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url === "/api/spawn") {
        expect(init?.method).toBe("POST");
        return new Response(JSON.stringify(spawned), { status: 201 });
      }
      if (url === "/api/sessions?limit=100&project=api&scope=all") {
        return Response.json({ error: "History unavailable" }, { status: 503 });
      }
      if (holdSessionRead && url === "/api/sessions?limit=100&project=api") {
        if (init?.signal) heldReads.push(init.signal);
        return new Promise<Response>(() => {});
      }
      const dashboardResponse = dashboardReadResponse(url, sessionsData);
      if (dashboardResponse) return dashboardResponse;
      throw new Error(`Unexpected fetch: ${url} ${JSON.stringify(init)}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Project filter: API" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "Spawn in matching filter" },
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn" })).not.toBeDisabled();
    });
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));

    await waitFor(() => {
      expect(screen.queryByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).not.toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Spawn in matching filter" })).toBeInTheDocument();
    });

    expect(projectFilterButton()).toHaveTextContent("API");
    expect(window.location.search).toBe("?project=api");
    if (holdSessionRead) {
      expect(heldReads[0]?.aborted).toBe(true);
      expect(heldReads).toHaveLength(2);
    }
  });

  it("keeps a mismatched project filter and URL unchanged without showing the new placeholder", async () => {
    window.history.replaceState(null, "", "/?project=api");
    const sessionsData = {
      projects: [
        { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
        { id: "sp", name: "Spur Core", configured: true, prefix: "sp", path: "/repo/sp" },
      ],
      lifecycleInstanceId: "test-instance",
      sessions: [sessionsPayload().sessions[0]],
    };
    const spawned = {
      ...sessionsData.sessions[0],
      id: "sp-spawn-hidden-1",
      project: "sp",
      prompt: "Spawn in another project",
      status: "spawning",
      state: "working",
      runtimeAlive: false,
      workspaceExists: false,
      tmuxSession: "sp-spawn-hidden-1",
      worktreePath: "/tmp/worktrees/sp-spawn-hidden-1",
    };

    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      if (url === "/api/preflight")
        return new Response(JSON.stringify({ branch: null }), { status: 200 });
      if (url.startsWith("/api/models"))
        return new Response(JSON.stringify({ models: [{ id: "opus", label: "Opus" }] }));
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url === "/api/spawn") {
        expect(init?.method).toBe("POST");
        return new Response(JSON.stringify(spawned), { status: 201 });
      }
      const dashboardResponse = dashboardReadResponse(url, sessionsData);
      if (dashboardResponse) return dashboardResponse;
      throw new Error(`Unexpected fetch: ${url} ${JSON.stringify(init)}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Open web terminal for api-a1" }),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("Spur Core");
    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "Spawn in another project" },
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn" })).not.toBeDisabled();
    });
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));

    await waitFor(() => {
      expect(screen.queryByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).not.toBeInTheDocument();
    });

    expect(
      screen.queryByRole("link", { name: "Spawn in another project" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Fix auth" })).toBeInTheDocument();
    expect(projectFilterButton()).toHaveTextContent("API");
    expect(window.location.search).toBe("?project=api");
    expect(window.localStorage.getItem("spur:last-spawn-project")).toBe("sp");
  });

  it("keeps spawn modal open and preserves fields when spawn ack fails", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      if (url.startsWith("/api/models"))
        return new Response(JSON.stringify({ models: [{ id: "opus", label: "Opus" }] }));
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      if (url === "/api/spawn")
        return new Response(JSON.stringify({ error: "Daemon down" }), { status: 502 });
      throw new Error(`Unexpected fetch: ${url} ${JSON.stringify(init)}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn Session" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("API");
    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "Keep this prompt" },
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn" })).not.toBeDisabled();
    });
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));

    await waitFor(() => {
      expect(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).toHaveValue("Keep this prompt");
      expect(screen.getByRole("heading", { name: "Spawn Session" })).toBeInTheDocument();
      expect(screen.getByText(/Daemon down/i)).toBeInTheDocument();
      expect(window.localStorage.getItem(SPAWN_DRAFT_STORAGE_KEY)).toContain("Keep this prompt");
    });
  });

  it("ignores a second spawn click while the first request is still in flight", async () => {
    const spawned = {
      ...sessionsPayload().sessions[0],
      id: "api-spawn-guard-1",
      prompt: "Only one submit",
      status: "spawning",
      state: "working",
      runtimeAlive: false,
      workspaceExists: false,
      tmuxSession: "api-spawn-guard-1",
      worktreePath: "/tmp/worktrees/api-spawn-guard-1",
    };
    let spawnCalls = 0;
    let resolveSpawn: ((response: Response) => void) | undefined;
    const pendingSpawn = new Promise<Response>((resolve) => {
      resolveSpawn = resolve;
    });

    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions")
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      if (url.startsWith("/api/models"))
        return new Response(JSON.stringify({ models: [{ id: "opus", label: "Opus" }] }));
      if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
        return new Response(JSON.stringify({ model: null, worktree: true }));
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      if (url === "/api/spawn") {
        spawnCalls += 1;
        return pendingSpawn;
      }
      throw new Error(`Unexpected fetch: ${url} ${JSON.stringify(init)}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Spawn Session" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    selectSpawnProject("API");
    fireEvent.change(screen.getByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER), {
      target: { value: "Only one submit" },
    });

    const spawnButton = screen.getByRole("button", { name: "Spawn" });
    await waitFor(() => {
      expect(spawnButton).not.toBeDisabled();
    });
    fireEvent.click(spawnButton);
    fireEvent.click(spawnButton);

    await waitFor(() => expect(spawnCalls).toBe(1));
    expect(spawnButton).toBeDisabled();

    resolveSpawn?.(new Response(JSON.stringify(spawned), { status: 201 }));

    await waitFor(() => {
      expect(screen.queryByPlaceholderText(SPAWN_PROMPT_PLACEHOLDER)).not.toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Only one submit" })).toBeInTheDocument();
    });
  });

  it("exposes install metadata for PWA installability", async () => {
    const appManifest = manifest();

    expect(metadata.title).toBe("Spur");
    expect(metadata.manifest).toBe("/manifest.webmanifest");
    expect(metadata.applicationName).toBe("Spur");
    expect(metadata.appleWebApp).toMatchObject({
      capable: true,
      title: "Spur",
      statusBarStyle: "black-translucent",
    });
    expect(metadata.icons).toMatchObject({
      icon: [{ url: "/icon-192" }, { url: "/icon-512" }],
      apple: [{ url: "/apple-icon" }],
    });

    expect(appManifest).toMatchObject({
      name: "Spur",
      short_name: "Spur",
      start_url: "/",
      display: "standalone",
      background_color: "#0d0d0e",
      theme_color: "#0d0d0e",
    });
    expect(appManifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ src: "/icon-192", sizes: "192x192" }),
        expect.objectContaining({ src: "/icon-512", sizes: "512x512" }),
        expect.objectContaining({
          src: "/icon-512",
          sizes: "512x512",
          purpose: "maskable",
        }),
      ]),
    );
  });

  it("returns the decoded session id as the page title without a daemon fetch", async () => {
    const metadata = await generateSessionMetadata({
      params: Promise.resolve({ id: "feature%2Ftest-123" }),
    });

    expect(mockedSpurRequestJson).not.toHaveBeenCalled();
    expect(metadata.title).toBe("feature/test-123");
  });

  it("re-mount within staleTime serves cached sessions without a second fetch", async () => {
    let sessionFetches = 0;
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        sessionFetches += 1;
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, refetchOnWindowFocus: false, staleTime: 5_000 },
      },
    });
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    const first = rtlRender(<Dashboard />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Fix auth" })).toBeInTheDocument();
    });
    expect(sessionFetches).toBe(1);

    first.unmount();

    rtlRender(<Dashboard />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Fix auth" })).toBeInTheDocument();
    });

    expect(sessionFetches).toBe(1);
  });

  it("opens the new-project modal from the project menu and posts /api/projects", async () => {
    let createPosted = false;
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions") {
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }
      if (url === "/api/projects" && init?.method === "POST") {
        createPosted = true;
        expect(init?.body).toBe(
          JSON.stringify({ displayName: "Demo", prefix: "demo", path: "/repo/demo" }),
        );
        return new Response(
          JSON.stringify({
            id: "demo",
            entry: {
              id: "demo",
              name: "Demo",
              configured: false,
              prefix: "demo",
              path: "/repo/demo",
            },
            projects: [],
          }),
          { status: 201 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(projectFilterButton()).toBeInTheDocument();
    });

    openProjectMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "+ New project" }));

    fireEvent.change(screen.getByLabelText("Project display name"), {
      target: { value: "Demo" },
    });
    fireEvent.change(screen.getByLabelText("Project session prefix"), {
      target: { value: "demo" },
    });
    fireEvent.change(screen.getByLabelText("Project path"), {
      target: { value: "/repo/demo" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => {
      expect(createPosted).toBe(true);
    });
  });

  it("closes the new-project modal when Escape is pressed", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions") {
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(projectFilterButton()).toBeInTheDocument();
    });

    openProjectMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "+ New project" }));

    expect(screen.getByLabelText("Project display name")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByLabelText("Project display name")).toBeNull();
    });
  });

  it("shows a validation error when the prefix has invalid characters", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      if (url === "/api/sessions") {
        return new Response(JSON.stringify(sessionsPayload()), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(projectFilterButton()).toBeInTheDocument();
    });

    openProjectMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "+ New project" }));

    fireEvent.change(screen.getByLabelText("Project display name"), {
      target: { value: "Demo" },
    });
    fireEvent.change(screen.getByLabelText("Project session prefix"), {
      target: { value: "bad prefix" },
    });
    fireEvent.change(screen.getByLabelText("Project path"), {
      target: { value: "/repo/demo" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/Prefix/);
  });

  it("flags unconfigured projects with an UNCONFIGURED badge and skips them in filter", async () => {
    const fixture = {
      projects: [
        { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
        { id: "stub", name: "Stub", configured: false, prefix: "stub", path: "/tmp/stub" },
      ],
      lifecycleInstanceId: "test-instance",
      sessions: [],
    };
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
      const dashboardResponse = dashboardReadResponse(url, fixture);
      if (dashboardResponse) return dashboardResponse;
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);
    openProjectMenu();
    const menu = within(screen.getByRole("menu"));
    expect(await menu.findByText(/^unconfigured$/i)).toBeVisible();
    expect(menu.getByRole("menuitemradio", { name: "API" })).toBeVisible();
    expect(menu.queryByRole("menuitemradio", { name: /Stub/ })).toBeNull();
    expect(menu.getByRole("menuitem", { name: "Edit Stub" })).toBeVisible();
    expect(menu.queryByRole("menuitem", { name: /configure/i })).toBeNull();
  });

  describe("spawn session mode picker", () => {
    function payloadWithModes() {
      return {
        projects: [
          {
            id: "api",
            name: "API",
            configured: true,
            prefix: "api",
            path: "/repo/api",
          },
          {
            id: "moded",
            name: "Moded",
            configured: true,
            prefix: "mod",
            path: "/repo/moded",
            modes: {
              manager: { skill: "manager", default: true },
              council: { skill: "council" },
            },
          },
        ],
        lifecycleInstanceId: "test-instance",
        sessions: [],
      };
    }

    function mockSpawnPickerFetch(onSpawn: (body: unknown) => Response) {
      return vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input.url;
        if (url === "/api/runtime/resources")
          return new Response(JSON.stringify({ available: false }));
        if (url === "/api/runtime/voice")
          return new Response(JSON.stringify({ available: false, modelPath: "", language: "" }));
        if (url === "/api/sessions") return new Response(JSON.stringify(payloadWithModes()));
        if (url.startsWith("/api/models"))
          return new Response(JSON.stringify({ models: [{ id: "opus", label: "Opus" }] }));
        if (url.startsWith("/api/projects/") && url.includes("/spawn-defaults"))
          return new Response(JSON.stringify({ model: null, worktree: true }));
        if (url.endsWith("/preflight-batches"))
          return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
        if (url === "/api/spawn") {
          return onSpawn(init?.body ? JSON.parse(String(init.body)) : null);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });
    }

    it("shows the default mode selected for a project with modes", async () => {
      mockSpawnPickerFetch(() => new Response(JSON.stringify(sessionsPayload().sessions[0])));

      render(<Dashboard />);
      await screen.findByRole("button", { name: "Spawn Session" });
      fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
      selectSpawnProject("Moded");
      spawnOptions();
      fireEvent.click(screen.getByRole("button", { name: /Mode manager/ }));
      expect(screen.getByRole("radio", { name: "manager" })).toBeChecked();
      expect(screen.getByRole("radio", { name: "council" })).toBeInTheDocument();
    });

    it("posts the picked non-default mode as `mode` on spawn", async () => {
      let spawnBody: unknown = null;
      const fetchMock = mockSpawnPickerFetch((body) => {
        spawnBody = body;
        return new Response(JSON.stringify(sessionsPayload().sessions[0]), { status: 201 });
      });

      render(<Dashboard />);
      await screen.findByRole("button", { name: "Spawn Session" });
      fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
      selectSpawnProject("Moded");
      spawnOptions();
      fireEvent.click(screen.getByRole("button", { name: /Mode manager/ }));
      fireEvent.click(screen.getByRole("radio", { name: "council" }));

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Spawn" })).not.toBeDisabled();
      });
      fireEvent.click(screen.getByRole("button", { name: "Spawn" }));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith("/api/spawn", expect.anything());
      });
      expect(spawnBody).toMatchObject({ mode: "council" });
    });

    it("hides the mode picker and omits the mode key for a project without modes", async () => {
      let spawnBody: unknown = null;
      const fetchMock = mockSpawnPickerFetch((body) => {
        spawnBody = body;
        return new Response(JSON.stringify(sessionsPayload().sessions[0]), { status: 201 });
      });

      render(<Dashboard />);
      await screen.findByRole("button", { name: "Spawn Session" });
      fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
      selectSpawnProject("API");
      spawnOptions();
      expect(screen.queryByRole("button", { name: /^Mode / })).toBeNull();

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Spawn" })).not.toBeDisabled();
      });
      fireEvent.click(screen.getByRole("button", { name: "Spawn" }));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith("/api/spawn", expect.anything());
      });
      expect(spawnBody).not.toHaveProperty("mode");
    });

    it("reconciles a stored draft's stale mode name to the project default on restore and on spawn", async () => {
      let spawnBody: unknown = null;
      const fetchMock = mockSpawnPickerFetch((body) => {
        spawnBody = body;
        return new Response(JSON.stringify(sessionsPayload().sessions[0]), { status: 201 });
      });
      window.localStorage.setItem("spur:last-spawn-project", "moded");
      writeSpawnDraft({
        prompt: "Stale mode draft",
        agent: "claude",
        model: null,
        branch: "",
        branchIsExplicit: false,
        workspaceMode: "worktree",
        workspaceModeConfirmedFor: "moded",
        defaultBranch: "",
        planMode: false,
        selfDestruct: false,
        selfDestructConditions: "",
        steps: [],
        trackerUrl: null,
        sessionMode: "ghost-mode-removed-from-config",
      });

      render(<Dashboard />);
      await screen.findByRole("button", { name: "Spawn Session" });
      fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));

      await waitFor(() => expect(spawnProject()).toHaveTextContent("Moded"));
      spawnOptions();
      expect(screen.getByRole("button", { name: /Mode manager/ })).toBeInTheDocument();

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Spawn" })).not.toBeDisabled();
      });
      fireEvent.click(screen.getByRole("button", { name: "Spawn" }));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith("/api/spawn", expect.anything());
      });
      expect(spawnBody).toMatchObject({ mode: "manager" });
    });

    it("drops the mode from the next spawn when switching from a moded to an unmoded project", async () => {
      let spawnBody: unknown = null;
      const fetchMock = mockSpawnPickerFetch((body) => {
        spawnBody = body;
        return new Response(JSON.stringify(sessionsPayload().sessions[0]), { status: 201 });
      });

      render(<Dashboard />);
      await screen.findByRole("button", { name: "Spawn Session" });
      fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
      selectSpawnProject("Moded");
      spawnOptions();
      expect(screen.getByRole("button", { name: /Mode manager/ })).toBeInTheDocument();

      selectSpawnProject("API");
      spawnOptions();
      expect(screen.queryByRole("button", { name: /^Mode / })).toBeNull();

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Spawn" })).not.toBeDisabled();
      });
      fireEvent.click(screen.getByRole("button", { name: "Spawn" }));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith("/api/spawn", expect.anything());
      });
      expect(spawnBody).not.toHaveProperty("mode");
    });
  });
});

describe("StatusBar", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const STATUS_TRIGGER = /^Show aggregated system status/;

  function mockStatusBarFetch({
    resources,
    github,
    gitlab,
    usage,
    accounts,
  }: {
    resources: Record<string, unknown>;
    github?: Record<string, unknown>;
    gitlab?: Record<string, unknown>;
    usage?: Record<string, unknown> | "fail";
    accounts?: Record<string, unknown>;
  }) {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify(resources));
      }
      if (url === "/api/usage") {
        if (usage === "fail") return new Response("{}", { status: 502 });
        return new Response(
          JSON.stringify(
            usage ?? { generatedAt: "2026-04-28T10:00:00.000Z", quotas: [], tokens: [] },
          ),
        );
      }
      if (url === "/api/auth-accounts") {
        return new Response(
          JSON.stringify(
            accounts ?? {
              accounts: [],
              pools: {
                claude: { defaultAccountId: null, defaultGeneration: 0, autoRotate: false },
                codex: { defaultAccountId: null, defaultGeneration: 0, autoRotate: false },
              },
            },
          ),
        );
      }
      if (url === "/api/runtime/info") {
        return new Response(JSON.stringify({ version: "0.42.1" }));
      }
      if (url === "/api/runtime/versions") {
        return new Response(JSON.stringify({ current: "0.42.1", available: [] }));
      }
      if (url === "/api/github-status") {
        return new Response(
          JSON.stringify(
            github ?? { ok: true, requestedAt: "2026-04-28T10:00:00.000Z", configured: true },
          ),
        );
      }
      if (url === "/api/gitlab-status") {
        return new Response(
          JSON.stringify(
            gitlab ?? { ok: true, requestedAt: "2026-04-28T10:00:00.000Z", configured: true },
          ),
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
  }

  function renderStatusBar(onOpenCron: () => void = () => undefined) {
    const client = createTestQueryClient();
    client.setQueryData(["sessions"], { sessions: [], projects: [], daemonAlive: true });
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <ThemeProvider>{children}</ThemeProvider>
      </QueryClientProvider>
    );
    return rtlRender(<StatusBar onOpenCron={onOpenCron} />, { wrapper: Wrapper });
  }

  /** Opens the status popover; platform rows live inside it. */
  async function openStatus() {
    fireEvent.click(await screen.findByRole("button", { name: STATUS_TRIGGER }));
  }

  const okUsageSource = (source: string, ...used: number[]) => ({
    provider: "claude",
    source,
    label: source,
    fetchedAt: "2026-04-28T10:00:00.000Z",
    status: "ok",
    plan: null,
    windows: used.map((usedPercent, index) => ({
      label: `w${index}`,
      usedPercent,
      remainingPercent: 100 - usedPercent,
      resetsAt: null,
    })),
  });

  it("StatusBar renders four slots: status, quota, version, more", () => {
    mockStatusBarFetch({ resources: { available: false } });
    renderStatusBar();
    const footer = screen.getByRole("contentinfo");
    const row = footer.querySelector(":scope > div")!;
    const buttons = within(row as HTMLElement).getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("data-testid"))).toEqual([
      "status-slot",
      "quota-slot",
      "version-slot",
      "more-slot",
    ]);
    expect(row.className).toContain("relative");
    expect(row.children[2]?.className).toBe("flex-1");
    for (const name of [/^Cron jobs$/, /^Usage$/, /^Theme$/, /Manage agent accounts/]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryByLabelText(/GitHub connection/)).toBeNull();
  });

  it("keeps the bar one 24px row with no wrap and no filter on the footer", () => {
    mockStatusBarFetch({ resources: { available: false } });
    renderStatusBar();
    const footer = screen.getByRole("contentinfo");
    const classes = footer.className.split(" ");
    expect(classes).toEqual(expect.arrayContaining(["h-6", "fixed", "z-40"]));
    expect(footer.className).not.toMatch(
      /flex-wrap|min-h-|py-1|backdrop|blur|filter|transform|contain/,
    );
    const row = footer.querySelector(":scope > div")!;
    expect(row.className.split(" ")).toEqual(
      expect.arrayContaining(["flex", "h-full", "items-start", "gap-0.5", "sm:gap-1"]),
    );
    expect(row.className).not.toContain("flex-wrap");
    // The blur rides a childless fill layer, so it never contains the fixed sheets.
    const fill = screen.getByTestId("status-bar-fill");
    expect(fill.className).toContain("backdrop-blur-[8px]");
    expect(fill.className).toContain("absolute");
    expect(fill.childElementCount).toBe(0);
  });

  it("opens cron jobs from the more menu and closes the menu", async () => {
    mockStatusBarFetch({ resources: { available: false } });
    const onOpenCron = vi.fn();
    renderStatusBar(onOpenCron);
    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    const menu = screen.getByRole("menu", { name: "More" });
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Cron jobs", "Accounts"]);
    expect(within(menu).getByRole("menuitem", { name: "Cron jobs" }).textContent).not.toMatch(/\d/);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Cron jobs" }));
    expect(onOpenCron).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("more menu holds only menuitems; separator and theme radiogroup sit beside it", () => {
    mockStatusBarFetch({ resources: { available: false } });
    renderStatusBar();
    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    const menu = screen.getByRole("menu", { name: "More" });
    expect([...menu.children].map((child) => child.getAttribute("role"))).toEqual([
      "menuitem",
      "menuitem",
    ]);
    const shell = menu.parentElement!;
    expect(within(shell).getByRole("separator")).toBeInTheDocument();
    expect(menu).not.toContainElement(screen.getByRole("radiogroup", { name: "Theme" }));
    expect(shell).toContainElement(screen.getByRole("radiogroup", { name: "Theme" }));
  });

  it("more menu: one tab stop, arrows wrap, Home and End jump", () => {
    mockStatusBarFetch({ resources: { available: false } });
    renderStatusBar();
    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    const menu = screen.getByRole("menu", { name: "More" });
    const [cron, accounts] = within(menu).getAllByRole("menuitem");
    expect([cron!.tabIndex, accounts!.tabIndex]).toEqual([0, -1]);
    cron!.focus();
    fireEvent.keyDown(cron!, { key: "ArrowDown" });
    expect(accounts).toHaveFocus();
    fireEvent.keyDown(accounts!, { key: "ArrowDown" });
    expect(cron).toHaveFocus();
    fireEvent.keyDown(cron!, { key: "ArrowUp" });
    expect(accounts).toHaveFocus();
    fireEvent.keyDown(accounts!, { key: "Home" });
    expect(cron).toHaveFocus();
    fireEvent.keyDown(cron!, { key: "End" });
    expect(accounts).toHaveFocus();
  });

  it("usage tabs control the usage tabpanel", () => {
    mockStatusBarFetch({ resources: { available: false } });
    renderStatusBar();
    fireEvent.click(screen.getByTestId("quota-slot"));
    const quota = screen.getByRole("tab", { name: "Quota" });
    const panel = screen.getByRole("tabpanel");
    expect(quota).toHaveAttribute("aria-controls", panel.id);
    expect(panel).toHaveAttribute("aria-labelledby", quota.id);
    fireEvent.click(screen.getByRole("tab", { name: "Stats" }));
    expect(screen.getByRole("tabpanel")).toHaveAttribute(
      "aria-labelledby",
      screen.getByRole("tab", { name: "Stats" }).id,
    );
  });

  it("at phone width a mouseenter on a slot does not open it", () => {
    setMobileViewport(true);
    vi.useFakeTimers();
    try {
      mockStatusBarFetch({ resources: { available: false } });
      renderStatusBar();
      for (const id of ["status-slot", "quota-slot", "version-slot", "more-slot"]) {
        fireEvent.mouseEnter(screen.getByTestId(id).parentElement!);
        act(() => {
          vi.advanceTimersByTime(500);
        });
        expect(screen.queryByRole("dialog")).toBeNull();
      }
    } finally {
      setMobileViewport(false);
    }
  });

  it.each([
    { id: "quota-slot", name: "Usage" },
    { id: "more-slot", name: "More" },
  ])("keeps $name open while the pointer crosses into its separated panel", ({ id, name }) => {
    vi.useFakeTimers();
    mockStatusBarFetch({ resources: { available: false } });
    renderStatusBar();
    const container = screen.getByTestId(id).parentElement!;
    fireEvent.mouseEnter(container);
    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByRole("dialog", { name })).toBeInTheDocument();
    fireEvent.mouseLeave(container);
    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByRole("dialog", { name })).toBeInTheDocument();
    fireEvent.mouseEnter(container);
    act(() => vi.advanceTimersByTime(200));
    expect(screen.getByRole("dialog", { name })).toBeInTheDocument();
    fireEvent.mouseLeave(container);
    act(() => vi.advanceTimersByTime(150));
    expect(screen.queryByRole("dialog", { name })).toBeNull();
  });

  it("theme radios: one checked, a click sets the mode and keeps the menu open", () => {
    mockStatusBarFetch({ resources: { available: false } });
    window.localStorage.removeItem("spur:theme");
    renderStatusBar();
    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    const group = screen.getByRole("radiogroup", { name: "Theme" });
    const checked = () =>
      within(group)
        .getAllByRole("radio")
        .filter((radio) => radio.getAttribute("aria-checked") === "true")
        .map((radio) => radio.textContent);
    expect(checked()).toEqual(["Auto"]);
    fireEvent.click(within(group).getByRole("radio", { name: "Light" }));
    expect(checked()).toEqual(["Light"]);
    expect(window.localStorage.getItem("spur:theme")).toBe("light");
    fireEvent.click(within(group).getByRole("radio", { name: "Auto" }));
    expect(window.localStorage.getItem("spur:theme")).toBe("auto");
    expect(screen.getByRole("menu", { name: "More" })).toBeInTheDocument();
  });

  it("more dot and Accounts count mark accounts needing sign in", async () => {
    mockStatusBarFetch({
      resources: { available: false },
      accounts: {
        accounts: [
          {
            id: "a1",
            provider: "claude",
            displayName: "a@x.com",
            createdAt: "2026-01-01T00:00:00.000Z",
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
      },
    });
    renderStatusBar();
    expect(await screen.findByTestId("more-attention-dot")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    expect(screen.getByRole("menuitem", { name: /Accounts/ })).toHaveTextContent("1 sign in");
  });

  it("more dot stays hidden when every account is ready", async () => {
    mockStatusBarFetch({ resources: { available: false } });
    const fetchSpy = vi.mocked(global.fetch);
    renderStatusBar();
    await waitFor(() =>
      expect(fetchSpy.mock.calls.some(([input]) => String(input) === "/api/auth-accounts")).toBe(
        true,
      ),
    );
    expect(screen.queryByTestId("more-attention-dot")).toBeNull();
  });

  it("phone sheets render inside the footer, below the z-60 dialogs of its own context", async () => {
    setMobileViewport(true);
    try {
      mockStatusBarFetch({ resources: { available: false } });
      renderStatusBar();
      fireEvent.click(screen.getByRole("button", { name: STATUS_TRIGGER }));
      const sheet = screen.getByRole("dialog", { name: "System status" });
      expect(sheet).toHaveAttribute("aria-modal", "true");
      const footer = screen.getByRole("contentinfo");
      expect(footer).toContainElement(sheet);
      expect(footer).toContainElement(screen.getByTestId("sheet-scrim"));
      expect(sheet.className).toContain("z-50");
      expect(sheet.className).toContain("fixed");
    } finally {
      setMobileViewport(false);
    }
  });

  describe("accounts panel ownership", () => {
    async function openAccounts() {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      mockStatusBarFetch({ resources: { available: false } });
      renderStatusBar();
      const more = screen.getByRole("button", { name: /^More/ });
      const container = more.parentElement!;
      fireEvent.mouseEnter(container);
      act(() => {
        vi.advanceTimersByTime(100);
      });
      fireEvent.click(screen.getByRole("menuitem", { name: "Accounts" }));
      expect(await screen.findByRole("dialog", { name: "Accounts" })).toBeInTheDocument();
      return { more, container };
    }

    it("Accounts from a click-opened menu opens, not closes, the panel", async () => {
      mockStatusBarFetch({ resources: { available: false } });
      renderStatusBar();
      fireEvent.click(screen.getByRole("button", { name: /^More/ }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Accounts" }));
      expect(await screen.findByRole("dialog", { name: "Accounts" })).toBeInTheDocument();
    });

    it("stays open after mouseleave once Accounts is chosen", async () => {
      const { container } = await openAccounts();
      fireEvent.mouseLeave(container);
      expect(screen.getByRole("dialog", { name: "Accounts" })).toBeInTheDocument();
    });

    it("Escape closes Accounts, focuses more, and reopening shows the menu", async () => {
      const { more } = await openAccounts();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Accounts" })).toBeNull();
      expect(document.activeElement).toBe(more);
      fireEvent.click(more);
      expect(screen.getByRole("menu", { name: "More" })).toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: "Accounts" })).toBeNull();
    });

    it("focus leaving the slot closes Accounts and reopening shows the menu", async () => {
      const { more, container } = await openAccounts();
      fireEvent.blur(container, { relatedTarget: document.body });
      expect(screen.queryByRole("dialog", { name: "Accounts" })).toBeNull();
      fireEvent.click(more);
      expect(screen.getByRole("menu", { name: "More" })).toBeInTheDocument();
    });
  });

  describe("quota slot states", () => {
    it.each([
      ["value", { quotas: [okUsageSource("a", 71, 12), okUsageSource("b", 25)] }, "48%", "normal"],
      ["attention", { quotas: [okUsageSource("a", 80)] }, "80%", "attention"],
      ["error", { quotas: [okUsageSource("a", 95)] }, "95%", "error"],
      ["no sources", { quotas: [] }, "—", "none"],
    ] as const)("%s", async (_label, report, text, tone) => {
      mockStatusBarFetch({
        resources: { available: false },
        usage: { generatedAt: "2026-04-28T10:00:00.000Z", tokens: [], ...report },
      });
      renderStatusBar();
      const slot = screen.getByTestId("quota-slot");
      await waitFor(() => expect(slot).toHaveTextContent(text));
      await waitFor(() => expect(slot).toHaveAttribute("data-tone", tone));
      expect(screen.getByTestId("quota-battery")).toHaveAttribute("data-tone", tone);
      if (tone !== "none") {
        expect(slot).toHaveAccessibleName(`Usage: quota ${text}`);
      }
    });

    it("request failure shows a bold error dash", async () => {
      mockStatusBarFetch({ resources: { available: false }, usage: "fail" });
      renderStatusBar();
      const slot = screen.getByTestId("quota-slot");
      await waitFor(() => expect(slot).toHaveAttribute("data-tone", "fail"));
      expect(slot).toHaveTextContent("—");
      expect(slot.querySelector("span.tabular-nums")!.className).toContain("font-bold");
      expect(slot.querySelector("span.tabular-nums")!.className).toContain(
        "text-[var(--color-status-error)]",
      );
    });

    it("loads usage with the page, before the slot opens", async () => {
      mockStatusBarFetch({ resources: { available: false } });
      const fetchSpy = vi.mocked(global.fetch);
      renderStatusBar();
      await waitFor(() =>
        expect(fetchSpy.mock.calls.some(([input]) => String(input) === "/api/usage")).toBe(true),
      );
    });
  });

  function expectAggregatedStatusButtonHasIcon(): void {
    expect(
      screen.getByRole("button", { name: STATUS_TRIGGER }).querySelector("svg"),
    ).not.toBeNull();
  }

  it("renders the version menu trigger without hydration mismatch", () => {
    const client = createTestQueryClient();
    const html = renderToString(
      <QueryClientProvider client={client}>
        <StatusBar onOpenCron={() => undefined} />
      </QueryClientProvider>,
    );
    expect(html).toContain("Show Spur version information");
  });

  it("insets the footer with safe-area padding for rounded/notched screens", () => {
    mockStatusBarFetch({ resources: { available: false } });
    renderStatusBar();
    const footer = screen.getByRole("contentinfo");
    expect(footer.className).not.toContain("pb-[");
    expect(footer.className.split(" ")).toEqual(
      expect.arrayContaining([
        ...SAFE_GAP_X_CLASS.split(" "),
        "max-sm:[--safe-gap-min:20px]",
        "sm:[--safe-gap-min:1rem]",
      ]),
    );
    expect(footer.className).not.toContain("safe-area-inset");
  });

  it("shows the version slot at every width, shrinking before the other slots", () => {
    mockStatusBarFetch({ resources: { available: false } });
    renderStatusBar();
    const version = screen.getByTestId("status-bar-version");
    expect(version.className).toBe("min-w-0");
    expect(version.className).not.toContain("hidden");
    const trigger = within(version).getByRole("button", { name: /Show Spur version information/ });
    expect(trigger.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "max-w-full"]));
    for (const id of ["status-slot", "quota-slot", "more-slot"]) {
      expect(screen.getByTestId(id).parentElement!.className).toContain("shrink-0");
    }
  });

  it("slot buttons carry the 44px phone and 40px touch hit areas", () => {
    mockStatusBarFetch({ resources: { available: false } });
    renderStatusBar();
    for (const id of ["status-slot", "quota-slot", "version-slot", "more-slot"]) {
      const classes = screen.getByTestId(id).className.split(" ");
      expect(classes).toEqual(
        expect.arrayContaining([
          "h-6",
          "max-sm:after:h-11",
          "max-sm:after:w-[max(100%,44px)]",
          "sm:touch:after:h-10",
          "sm:touch:after:w-[max(100%,40px)]",
        ]),
      );
    }
  });

  it("renders resource metrics when runtime resources are available", async () => {
    mockStatusBarFetch({
      resources: {
        available: true,
        cpuPercent: 12,
        memoryPercent: 34,
        diskPercent: 56,
      },
    });

    renderStatusBar();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: STATUS_TRIGGER })).toHaveAttribute(
        "data-status",
        "ready",
      );
    });

    expectAggregatedStatusButtonHasIcon();

    fireEvent.click(screen.getByRole("button", { name: STATUS_TRIGGER }));

    const header = screen.getByText("System").parentElement!;
    expect(within(header).getByText("Healthy")).toBeInTheDocument();
    expect(screen.getByLabelText("Daemon online healthy")).toBeInTheDocument();
    expect(screen.getByLabelText("CPU 12% healthy")).toBeInTheDocument();
    expect(screen.getByLabelText("RAM 34% healthy")).toBeInTheDocument();
    expect(screen.getByLabelText("HDD 56% healthy")).toBeInTheDocument();
  });

  it("hides resource metrics when runtime resources are unavailable", async () => {
    mockStatusBarFetch({
      resources: { available: false },
    });

    renderStatusBar();

    await waitFor(() => {
      expect(screen.queryByText(/CPU \d+%/)).not.toBeInTheDocument();
      expect(screen.queryByText(/RAM \d+%/)).not.toBeInTheDocument();
      expect(screen.queryByText(/DISK \d+%/)).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: STATUS_TRIGGER }));

    expect(screen.getByLabelText("Daemon online healthy")).toBeInTheDocument();
    expect(screen.getByLabelText("CPU unavailable unavailable")).toBeInTheDocument();
    expect(screen.getByLabelText("RAM unavailable unavailable")).toBeInTheDocument();
    expect(screen.getByLabelText("HDD unavailable unavailable")).toBeInTheDocument();
  });

  it("shows warning and error states in the online tooltip", async () => {
    mockStatusBarFetch({
      resources: {
        available: true,
        cpuPercent: 88,
        memoryPercent: 86,
        diskPercent: 91,
      },
    });

    renderStatusBar();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: STATUS_TRIGGER })).toHaveAttribute(
        "data-status",
        "error",
      );
    });

    expectAggregatedStatusButtonHasIcon();

    fireEvent.click(screen.getByRole("button", { name: STATUS_TRIGGER }));

    expect(screen.getByText("Critical")).toBeInTheDocument();
    expect(screen.getByLabelText("CPU 88% warning")).toBeInTheDocument();
    expect(screen.getByLabelText("RAM 86% warning")).toBeInTheDocument();
    expect(screen.getByLabelText("HDD 91% critical")).toBeInTheDocument();
  });

  it("syncs warning status text in the footer and closes the tooltip when its content is clicked", async () => {
    mockStatusBarFetch({
      resources: {
        available: true,
        cpuPercent: 86,
        memoryPercent: 48,
        diskPercent: 41,
      },
    });

    renderStatusBar();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: STATUS_TRIGGER })).toHaveAttribute(
        "data-status",
        "attention",
      );
    });

    expectAggregatedStatusButtonHasIcon();

    fireEvent.click(screen.getByRole("button", { name: STATUS_TRIGGER }));

    const tooltipHeader = screen.getByText("System").closest("div");
    expect(tooltipHeader).not.toBeNull();
    expect(within(tooltipHeader!).getByText("Warning")).toBeInTheDocument();

    fireEvent.click(tooltipHeader!);

    expect(screen.queryByText("System")).not.toBeInTheDocument();
  });

  describe.each([
    ["clicking the tooltip content", "click"],
    ["focus leaving the trigger", "focusout"],
  ] as const)("hover then pin then close by %s", (_label, closer) => {
    it("stays closed, and a later mouseenter waits for the hover delay", async () => {
      mockStatusBarFetch({
        resources: { available: true, cpuPercent: 86, memoryPercent: 48, diskPercent: 41 },
      });
      renderStatusBar();
      const trigger = await screen.findByRole("button", {
        name: STATUS_TRIGGER,
      });
      await waitFor(() => expect(trigger).toHaveAttribute("data-status", "attention"));
      const container = trigger.parentElement!;

      vi.useFakeTimers();
      fireEvent.mouseEnter(container);
      act(() => {
        vi.advanceTimersByTime(100);
      });
      fireEvent.click(trigger);
      expect(screen.getByText("System")).toBeInTheDocument();

      if (closer === "click") {
        fireEvent.click(screen.getByText("System").closest("div")!);
      } else {
        fireEvent.blur(trigger, { relatedTarget: null });
      }
      expect(screen.queryByText("System")).not.toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.queryByText("System")).not.toBeInTheDocument();

      fireEvent.mouseEnter(container);
      expect(screen.queryByText("System")).not.toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(screen.getByText("System")).toBeInTheDocument();
    });
  });

  it.each([
    { id: "status-slot", name: "System status" },
    { id: "version-slot", name: "Spur version" },
    { id: "more-slot", name: "More" },
    { id: "quota-slot", name: "Usage" },
  ])("uses the opaque surface for the $name footer popup", ({ id, name }) => {
    mockStatusBarFetch({ resources: { available: false } });
    renderStatusBar();
    fireEvent.click(screen.getByTestId(id));
    const popup = screen.getByRole("dialog", { name });
    const classes = popup.className.split(" ");
    expect(classes).toContain("bg-[var(--color-bg-base)]");
    expect(classes).not.toContain("bg-[var(--color-bg-elevated)]");
    if (id !== "quota-slot") {
      expect(classes).toEqual(
        expect.arrayContaining([
          "z-50",
          "shadow-raised",
          "before:-z-10",
          "before:pointer-events-none",
          "before:bg-[var(--color-bg-elevated)]",
        ]),
      );
    }
  });

  it("status popover rows: verdict, resources, divider, platform rows, no last request", async () => {
    mockStatusBarFetch({
      resources: { available: true, cpuPercent: 23, memoryPercent: 41, diskPercent: 62 },
    });
    renderStatusBar();
    await openStatus();
    const popover = screen.getByRole("dialog", { name: "System status" });
    expect(popover.className).toContain("w-[256px]");
    expect(await within(popover).findByLabelText("GitHub connection healthy")).toBeInTheDocument();
    expect(within(popover).getByLabelText("GitLab connection healthy")).toBeInTheDocument();
    const rows = popover.querySelectorAll(":scope > div > div");
    expect([...rows].map((row) => row.textContent)).toEqual([
      "SystemHealthy",
      "Daemononline",
      "CPU23%",
      "RAM41%",
      "HDD62%",
      "",
      "GitHubHealthy",
      "GitLabHealthy",
    ]);
    expect(popover).not.toHaveTextContent(/Last request/);
  });

  it.each([
    ["daemon unknown stays grey", undefined, null, "unknown"],
    ["platform error raises to error", true, { ok: false, error: "GitHub auth failed" }, "error"],
    ["platform checking never raises", true, "pending", "ready"],
  ] as const)(
    "StatusBar level folds platform errors and ignores checking: %s",
    async (_label, daemonAlive, github, level) => {
      vi.spyOn(global, "fetch").mockImplementation(async (input) => {
        const url = typeof input === "string" ? input : input.url;
        if (url === "/api/github-status") {
          if (github === "pending") return new Promise<Response>(() => {});
          return new Response(
            JSON.stringify({
              ...(github ?? { ok: true }),
              requestedAt: null,
              configured: true,
            }),
          );
        }
        if (url === "/api/gitlab-status") {
          return new Response(JSON.stringify({ ok: true, requestedAt: null, configured: true }));
        }
        if (url === "/api/runtime/resources") {
          return new Response(JSON.stringify({ available: false }));
        }
        return new Response("{}", { status: 404 });
      });
      const client = createTestQueryClient();
      if (daemonAlive !== undefined) {
        client.setQueryData(["sessions"], { sessions: [], projects: [], daemonAlive });
      }
      rtlRender(
        <QueryClientProvider client={client}>
          <StatusBar onOpenCron={() => undefined} />
        </QueryClientProvider>,
      );
      const trigger = screen.getByRole("button", { name: STATUS_TRIGGER });
      await waitFor(() => expect(trigger).toHaveAttribute("data-status", level));
      if (level === "error") {
        fireEvent.click(trigger);
        expect(screen.getByRole("alert")).toHaveTextContent("GitHub auth failed");
        expect(screen.getByLabelText("GitHub connection error")).toBeInTheDocument();
      }
    },
  );

  it("shows the temporary checking state inside the GitHub tooltip before the request resolves", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/github-status") {
        return new Promise<Response>(() => {});
      }
      if (url === "/api/gitlab-status") {
        return new Response(
          JSON.stringify({
            ok: true,
            requestedAt: "2026-04-28T10:00:00.000Z",
            configured: true,
          }),
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    renderStatusBar();

    await openStatus();
    const githubStatus = screen.getByLabelText("GitHub connection checking");
    expect(githubStatus).toHaveTextContent("Checking");
    expect(githubStatus).toHaveStyle({ color: "var(--color-text-tertiary)" });
  });

  it("shows the GitHub error text in the tooltip when the health check fails", async () => {
    mockStatusBarFetch({
      resources: { available: false },
      github: {
        ok: false,
        error: "GitHub API 503",
        requestedAt: "2026-04-28T10:00:00.000Z",
        configured: true,
      },
    });

    renderStatusBar();

    await openStatus();
    expect(await screen.findByLabelText("GitHub connection error")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("GitHub API 503");
  });

  it("shows a synthesized GitHub error in the tooltip when the endpoint returns a non-200 response", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/github-status") {
        return new Response(JSON.stringify({ error: "upstream unavailable" }), { status: 503 });
      }
      if (url === "/api/gitlab-status") {
        return new Response(
          JSON.stringify({
            ok: true,
            requestedAt: "2026-04-28T10:00:00.000Z",
            configured: true,
          }),
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    renderStatusBar();

    await openStatus();
    expect(await screen.findByLabelText("GitHub connection error")).toBeInTheDocument();
    expect(screen.getByText("GitHub status unavailable (503)")).toBeInTheDocument();
  });

  it("dedupes resource fetches across instances mounted under a shared QueryClient", async () => {
    let resourceFetches = 0;
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        resourceFetches += 1;
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/github-status") {
        return new Response(
          JSON.stringify({
            ok: true,
            requestedAt: "2026-04-28T10:00:00.000Z",
            configured: true,
          }),
        );
      }
      if (url === "/api/gitlab-status") {
        return new Response(
          JSON.stringify({
            ok: true,
            requestedAt: "2026-04-28T10:00:00.000Z",
            configured: true,
          }),
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, refetchOnWindowFocus: false, staleTime: 15_000 },
      },
    });
    client.setQueryData(["sessions"], { sessions: [], projects: [], daemonAlive: true });
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    rtlRender(
      <>
        <StatusBar onOpenCron={() => undefined} />
        <StatusBar onOpenCron={() => undefined} />
      </>,
      { wrapper: Wrapper },
    );

    await waitFor(() => {
      expect(resourceFetches).toBeGreaterThan(0);
    });
    expect(resourceFetches).toBe(1);
  });

  it("sends no resources poll while the tab is hidden and refetches on return", async () => {
    vi.useFakeTimers();
    try {
      let resourceFetches = 0;
      vi.spyOn(global, "fetch").mockImplementation(async (input) => {
        const url = typeof input === "string" ? input : input.url;
        if (url === "/api/runtime/resources") {
          resourceFetches += 1;
          return new Response(JSON.stringify({ available: false }));
        }
        return new Response("{}");
      });
      renderStatusBar();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(resourceFetches).toBe(1);

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "hidden",
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(resourceFetches).toBe(1);

      // Returning to the tab refetches the stale snapshot at once.
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(resourceFetches).toBe(2);
    } finally {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
      vi.useRealTimers();
    }
  });

  it("shows daemon offline when the sessions query errors", async () => {
    mockStatusBarFetch({
      resources: { available: false },
    });

    const client = createTestQueryClient();
    await client
      .fetchQuery({
        queryKey: ["sessions"],
        queryFn: () => Promise.reject(new Error("daemon down")),
        retry: false,
      })
      .catch(() => {});
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    rtlRender(<StatusBar onOpenCron={() => undefined} />, {
      wrapper: Wrapper,
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: STATUS_TRIGGER })).toHaveAttribute(
        "data-status",
        "error",
      );
    });

    fireEvent.click(screen.getByRole("button", { name: STATUS_TRIGGER }));
    expect(screen.getByLabelText("Daemon offline critical")).toBeInTheDocument();
  });

  it("leaves the sessions queryFn to its owner so an invalidate refetches", async () => {
    mockStatusBarFetch({ resources: { available: false } });
    const client = createTestQueryClient();
    const queryFn = vi.fn(async () => ({ sessions: [], projects: [], daemonAlive: true }));
    function Owner() {
      useQuery({ queryKey: ["sessions"], queryFn });
      return null;
    }
    const tree = () => (
      <QueryClientProvider client={client}>
        <Owner />
        <StatusBar onOpenCron={() => undefined} />
      </QueryClientProvider>
    );
    const view = rtlRender(tree());
    await waitFor(() => expect(queryFn).toHaveBeenCalledOnce());
    view.rerender(tree());

    await client.invalidateQueries({ queryKey: ["sessions"] });
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(client.getQueryState(["sessions"])?.status).toBe("success");
  });

  it("does not flash daemon offline before the first sessions response", () => {
    mockStatusBarFetch({
      resources: { available: false },
    });

    const client = createTestQueryClient();
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    rtlRender(<StatusBar onOpenCron={() => undefined} />, {
      wrapper: Wrapper,
    });

    expect(screen.getByRole("button", { name: STATUS_TRIGGER })).toHaveAttribute(
      "data-status",
      "unknown",
    );
    expectAggregatedStatusButtonHasIcon();
  });

  function renderStatusBarWithSessionLinks(
    links: Array<{ label: string; url: string }>,
  ): ReturnType<typeof rtlRender> {
    const client = createTestQueryClient();
    client.setQueryData(["sessions"], {
      projects: [],
      sessions: [{ id: "s1", slots: { links } }],
      daemonAlive: true,
    });
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    return rtlRender(<StatusBar onOpenCron={() => undefined} />, {
      wrapper: Wrapper,
    });
  }

  it("hides both provider badges when neither configured nor referenced by sessions", async () => {
    mockStatusBarFetch({
      resources: { available: false },
      github: {
        ok: false,
        error: "GitHub auth unavailable",
        requestedAt: null,
        configured: false,
      },
      gitlab: {
        ok: false,
        error: "GitLab auth unavailable",
        requestedAt: null,
        configured: false,
      },
    });

    renderStatusBar();

    await openStatus();
    expect(screen.getByLabelText("Daemon online healthy")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByLabelText(/GitHub connection/)).not.toBeInTheDocument();
      expect(screen.queryByLabelText(/GitLab connection/)).not.toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: STATUS_TRIGGER })).toHaveAttribute(
      "data-status",
      "ready",
    );
  });

  it("shows the GitHub badge when unconfigured but a session links to a github.com PR", async () => {
    mockStatusBarFetch({
      resources: { available: false },
      github: {
        ok: false,
        error: "GitHub auth unavailable",
        requestedAt: null,
        configured: false,
      },
      gitlab: {
        ok: false,
        error: "GitLab auth unavailable",
        requestedAt: null,
        configured: false,
      },
    });

    renderStatusBarWithSessionLinks([
      { label: "github-pr", url: "https://github.com/acme/repo/pull/12" },
    ]);

    await openStatus();
    expect(await screen.findByLabelText("GitHub connection error")).toBeInTheDocument();
    expect(screen.queryByLabelText(/GitLab connection/)).not.toBeInTheDocument();
  });

  it("shows the GitHub badge in error state when configured and ok is false regardless of links", async () => {
    mockStatusBarFetch({
      resources: { available: false },
      github: {
        ok: false,
        error: "GitHub API 503",
        requestedAt: "2026-04-28T10:00:00.000Z",
        configured: true,
      },
      gitlab: {
        ok: false,
        error: "GitLab auth unavailable",
        requestedAt: null,
        configured: false,
      },
    });

    renderStatusBar();

    await openStatus();
    expect(await screen.findByLabelText("GitHub connection error")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByLabelText(/GitLab connection/)).not.toBeInTheDocument(),
    );
  });

  it("shows the GitHub badge in healthy state when configured and ok", async () => {
    mockStatusBarFetch({
      resources: { available: false },
      github: { ok: true, requestedAt: "2026-04-28T10:00:00.000Z", configured: true },
      gitlab: {
        ok: false,
        error: "GitLab auth unavailable",
        requestedAt: null,
        configured: false,
      },
    });

    renderStatusBar();

    await openStatus();
    expect(await screen.findByLabelText("GitHub connection healthy")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByLabelText(/GitLab connection/)).not.toBeInTheDocument(),
    );
  });

  it("renders both badges during initial loading even when sessions are unseeded", () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/github-status" || url === "/api/gitlab-status") {
        return new Promise<Response>(() => {});
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const client = createTestQueryClient();
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    rtlRender(<StatusBar onOpenCron={() => undefined} />, {
      wrapper: Wrapper,
    });

    fireEvent.click(screen.getByRole("button", { name: STATUS_TRIGGER }));
    expect(screen.getByLabelText("GitHub connection checking")).toBeInTheDocument();
    expect(screen.getByLabelText("GitLab connection checking")).toBeInTheDocument();
  });

  it("shows the GitLab badge when unconfigured but a session links to a merge request", async () => {
    mockStatusBarFetch({
      resources: { available: false },
      github: {
        ok: false,
        error: "GitHub auth unavailable",
        requestedAt: null,
        configured: false,
      },
      gitlab: {
        ok: false,
        error: "GitLab auth unavailable",
        requestedAt: null,
        configured: false,
      },
    });

    renderStatusBarWithSessionLinks([
      { label: "gitlab-pr", url: "https://gitlab.com/acme/repo/-/merge_requests/5" },
    ]);

    await openStatus();
    expect(await screen.findByLabelText("GitLab connection error")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByLabelText(/GitHub connection/)).not.toBeInTheDocument(),
    );
  });
});
