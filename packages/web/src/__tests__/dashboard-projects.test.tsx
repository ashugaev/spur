import {
  act,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
  type RenderOptions,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "@/components/Dashboard";
import { writeSpawnDraft } from "@/lib/spawn-draft";
import type { AuthAccountsResponse } from "@/lib/types";
import {
  chooseSpawnAccount,
  selectSpawnProject,
  spawnAgentTrigger,
  spawnOptions,
  spawnProject,
  spawnSubmit,
  workspaceRadio,
} from "./fixtures/spawn-controls";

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

vi.mock("next/font/google", () => ({
  JetBrains_Mono: () => ({ variable: "--font-jetbrains-mono" }),
}));

vi.mock("@/components/DirectTerminal", () => ({
  DirectTerminal: ({ sessionId }: { sessionId: string }) => (
    <div>{`Direct terminal ${sessionId}`}</div>
  ),
}));

function ghostSession() {
  return {
    id: "ghost-1",
    lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
    project: "ghost-id",
    agent: "claude",
    prompt: "Continuing work",
    branch: null,
    worktree: false,
    tmuxSession: "ghost-1",
    status: "running",
    state: "working",
    createdAt: "2026-04-02T10:00:00.000Z",
    updatedAt: "2026-04-02T10:00:00.000Z",
    lastActivityAt: "2026-04-02T10:00:00.000Z",
    runtimeAlive: true,
    workspaceExists: true,
    worktreePath: "/tmp/ghost-1",
    services: [],
  };
}

describe("Dashboard project create/delete", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("auto-spawns a bootstrap session after creating a project", async () => {
    let spawnInit: RequestInit | undefined;
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({ lifecycleInstanceId: "test-instance", projects: [], sessions: [] }),
          { status: 200 },
        );
      }
      if (url === "/api/projects" && init?.method === "POST") {
        const entry = {
          id: "demo",
          name: "Demo",
          configured: false,
          prefix: "demo",
          path: "/tmp/demo",
        };
        return new Response(JSON.stringify({ id: "demo", entry, projects: [entry] }), {
          status: 201,
        });
      }
      if (url === "/api/spawn") {
        spawnInit = init;
        return new Response(
          JSON.stringify({
            id: "demo-bootstrap-1",
            lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
            project: "demo",
            agent: "claude",
            prompt: "",
            branch: "demo-bootstrap-1",
            worktree: false,
            tmuxSession: "demo-bootstrap-1",
            status: "spawning",
            state: "working",
            createdAt: "2026-04-02T10:00:00.000Z",
            updatedAt: "2026-04-02T10:00:00.000Z",
            lastActivityAt: "2026-04-02T10:00:00.000Z",
            runtimeAlive: true,
            workspaceExists: true,
            worktreePath: "/tmp/demo",
            services: [],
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
    fireEvent.click(screen.getByRole("button", { name: "Close new project" }));
    expect(screen.queryByLabelText("Display name")).not.toBeInTheDocument();
    openProjectMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "+ New project" }));
    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Demo" } });
    fireEvent.change(screen.getByLabelText("Session prefix"), { target: { value: "demo" } });
    fireEvent.change(screen.getByLabelText("Project path"), { target: { value: "/tmp/demo" } });
    fireEvent.click(screen.getByRole("button", { name: "Create", exact: true }));

    await waitFor(() => {
      expect(spawnInit).toBeDefined();
    });

    expect(spawnInit?.method).toBe("POST");
    expect(JSON.parse(spawnInit?.body as string)).toEqual({
      projectId: "demo",
      prompt: "",
      bootstrap: true,
    });
  });

  it("creates a project without a path, posting only displayName and prefix", async () => {
    const projectCalls: Array<{ body: unknown }> = [];
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({ lifecycleInstanceId: "test-instance", projects: [], sessions: [] }),
          { status: 200 },
        );
      }
      if (url === "/api/projects" && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body)) as unknown;
        projectCalls.push({ body: parsed });
        const entry = {
          id: "demo",
          name: "Demo",
          configured: false,
          prefix: "demo",
          path: "/data/projects/demo",
        };
        return new Response(JSON.stringify({ id: "demo", entry, projects: [entry] }), {
          status: 201,
        });
      }
      if (url === "/api/spawn") {
        return new Response(
          JSON.stringify({
            id: "demo-bootstrap-1",
            lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
            project: "demo",
            agent: "claude",
            prompt: "",
            branch: "demo-bootstrap-1",
            worktree: false,
            tmuxSession: "demo-bootstrap-1",
            status: "spawning",
            state: "working",
            createdAt: "2026-04-02T10:00:00.000Z",
            updatedAt: "2026-04-02T10:00:00.000Z",
            lastActivityAt: "2026-04-02T10:00:00.000Z",
            runtimeAlive: true,
            workspaceExists: true,
            worktreePath: "/data/projects/demo",
            services: [],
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
    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Demo" } });
    fireEvent.change(screen.getByLabelText("Session prefix"), { target: { value: "demo" } });
    fireEvent.click(screen.getByRole("button", { name: "Create", exact: true }));

    await waitFor(() => {
      expect(projectCalls).toHaveLength(1);
    });
    expect(projectCalls[0]?.body).toEqual({ displayName: "Demo", prefix: "demo" });
    expect(screen.queryByText("Path is required")).toBeNull();
  });

  it("shows a create-folder alert when the daemon reports a missing path and re-posts with createMissing", async () => {
    const projectCalls: Array<{ body: unknown }> = [];
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({ lifecycleInstanceId: "test-instance", projects: [], sessions: [] }),
          { status: 200 },
        );
      }
      if (url === "/api/projects" && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body)) as { createMissing?: boolean };
        projectCalls.push({ body: parsed });
        if (parsed.createMissing === true) {
          return new Response(
            JSON.stringify({
              id: "demo-app",
              entry: {
                id: "demo-app",
                name: "Demo App",
                configured: false,
                prefix: "demo",
                path: "/tmp/demo-app",
              },
              projects: [],
            }),
            { status: 201 },
          );
        }
        return new Response(JSON.stringify({ error: "path does not exist: /tmp/demo-app" }), {
          status: 400,
        });
      }
      if (url === "/api/spawn") {
        return new Response(
          JSON.stringify({
            id: "demo-bootstrap-1",
            lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
            project: "demo-app",
            agent: "claude",
            prompt: "",
            branch: "demo-bootstrap-1",
            worktree: false,
            tmuxSession: "demo-bootstrap-1",
            status: "spawning",
            state: "working",
            createdAt: "2026-04-02T10:00:00.000Z",
            updatedAt: "2026-04-02T10:00:00.000Z",
            lastActivityAt: "2026-04-02T10:00:00.000Z",
            runtimeAlive: true,
            workspaceExists: true,
            worktreePath: "/tmp/demo-app",
            services: [],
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
    fireEvent.click(screen.getByRole("menuitem", { name: /New project/ }));

    fireEvent.change(screen.getByLabelText("Project display name"), {
      target: { value: "Demo App" },
    });
    fireEvent.change(screen.getByLabelText("Project session prefix"), {
      target: { value: "demo" },
    });
    fireEvent.change(screen.getByLabelText("Project path"), {
      target: { value: "/tmp/demo-app" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => {
      expect(screen.getByText(/Folder doesn't exist\. Create it\?/)).toBeInTheDocument();
    });
    expect(projectCalls).toHaveLength(1);
    expect(projectCalls[0]?.body).toEqual({
      displayName: "Demo App",
      prefix: "demo",
      path: "/tmp/demo-app",
    });
    expect(screen.queryByText(/path does not exist/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Create folder & continue/ }));

    await waitFor(() => {
      expect(projectCalls).toHaveLength(2);
    });
    expect(projectCalls[1]?.body).toEqual({
      displayName: "Demo App",
      prefix: "demo",
      path: "/tmp/demo-app",
      createMissing: true,
    });
  });

  it("edits an unconfigured project from the project menu", async () => {
    let updateInit: RequestInit | undefined;
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
              {
                id: "stub",
                name: "Stub",
                configured: false,
                prefix: "stub",
                path: "/tmp/stub",
              },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      if (url === "/api/projects/stub" && init?.method === "PATCH") {
        updateInit = init;
        return new Response(
          JSON.stringify({
            id: "stub",
            entry: {
              id: "stub",
              name: "Stub Two",
              configured: false,
              prefix: "stub2",
              path: "/tmp/stub-two",
            },
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
              {
                id: "stub",
                name: "Stub Two",
                configured: false,
                prefix: "stub2",
                path: "/tmp/stub-two",
              },
            ],
          }),
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(projectFilterButton()).toBeInTheDocument();
    });

    openProjectMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit Stub" }));
    fireEvent.click(screen.getByRole("button", { name: "Close project settings" }));
    expect(screen.queryByRole("dialog", { name: "Project settings" })).not.toBeInTheDocument();
    openProjectMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit Stub" }));
    expect(screen.getByRole("dialog", { name: "Project settings" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Edit project display name"), {
      target: { value: "Stub Two" },
    });
    fireEvent.change(screen.getByLabelText("Edit project session prefix"), {
      target: { value: "stub2" },
    });
    fireEvent.change(screen.getByLabelText("Edit project path"), {
      target: { value: "/tmp/stub-two" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(updateInit).toBeDefined();
    });
    expect(updateInit?.method).toBe("PATCH");
    expect(updateInit?.body).toBe(
      JSON.stringify({
        displayName: "Stub Two",
        prefix: "stub2",
        path: "/tmp/stub-two",
      }),
    );
  });

  it("marks the selected project in the project menu", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (
        url.startsWith("/api/sessions?") &&
        new URL(url, window.location.href).searchParams.get("project") === "api"
      ) {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
              { id: "web", name: "Web", configured: true, prefix: "web", path: "/repo/web" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    window.history.replaceState(null, "", "/?project=api");

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Project filter: API" })).toBeInTheDocument();
    });

    openProjectMenu();
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: "API" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("menuitemradio", { name: "Web" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    const pages = screen.getByRole("menuitem", { name: "Pages" });
    expect(pages).toHaveAttribute("href", "/pages?project=api");
    expect(screen.getByRole("menuitem", { name: "Agent definitions" })).toHaveAttribute(
      "href",
      "/agents?project=api",
    );
    expect(screen.getByRole("menuitem", { name: /New project/ })).toBeInTheDocument();
    pages.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(pages);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(projectFilterButton()).toHaveAccessibleName("Project filter: API");
  });

  it("confirms project deletion in app instead of using window confirm", async () => {
    let deleteInit: RequestInit | undefined;
    let deleted = false;
    const confirmSpy = vi.spyOn(window, "confirm").mockImplementation(() => {
      throw new Error("native confirm should not open");
    });
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: deleted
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
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      if (url === "/api/projects/stub" && init?.method === "DELETE") {
        deleteInit = init;
        deleted = true;
        return new Response(JSON.stringify({ removedKind: "unconfigured", projects: [] }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(projectFilterButton()).toBeInTheDocument();
    });

    openProjectMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit Stub" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    expect(deleteInit).toBeUndefined();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByText("Delete Stub?")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel Delete" }));
    expect(screen.queryByText("Delete Stub?")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete" }));

    await waitFor(() => {
      expect(deleteInit).toBeDefined();
    });
    expect(deleteInit?.method).toBe("DELETE");
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("orphan sessions for a deleted project do not resurrect it in dropdowns", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            lifecycleInstanceId: "test-instance",
            projects: [],
            sessions: [ghostSession()],
          }),
          {
            status: 200,
          },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Open web terminal for ghost-1" }),
      ).toBeInTheDocument();
    });

    openProjectMenu();
    expect(screen.queryByRole("button", { name: "ghost-id" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete ghost-id" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Configure ghost-id" })).toBeNull();
    fireEvent.click(projectFilterButton());

    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    expect(spawnProject()).toBeDisabled();
    expect(screen.getByText("No projects configured yet.")).toBeInTheDocument();
  });

  it("spawns with the project-resolved model and workspace mode when the user touches neither control", async () => {
    let spawnInit: RequestInit | undefined;
    let spawnDefaultsRequests = 0;
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("/api/projects/api/spawn-defaults")) spawnDefaultsRequests += 1;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/models")) {
        return new Response(
          JSON.stringify({
            models: [
              { id: "sonnet", label: "Sonnet" },
              { id: "opus", label: "Opus" },
            ],
          }),
        );
      }
      if (url.startsWith("/api/projects/api/spawn-defaults")) {
        return new Response(JSON.stringify({ model: "sonnet", worktree: false }));
      }
      if (url.endsWith("/preflight-batches")) {
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      }
      if (url === "/api/spawn") {
        spawnInit = init;
        return new Response(
          JSON.stringify({
            id: "api-a1",
            lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
            project: "api",
            agent: "claude",
            model: "sonnet",
            prompt: "Do the thing",
            branch: "api-a1",
            worktree: false,
            tmuxSession: "api-a1",
            status: "spawning",
            state: "working",
            createdAt: "2026-04-02T10:00:00.000Z",
            updatedAt: "2026-04-02T10:00:00.000Z",
            lastActivityAt: "2026-04-02T10:00:00.000Z",
            runtimeAlive: true,
            workspaceExists: true,
            worktreePath: "/repo/api",
            services: [],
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

    fireEvent.click(screen.getAllByRole("button", { name: "Spawn Session" })[0]);
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Prompt..."), {
      target: { value: "Do the thing" },
    });

    await waitFor(() => {
      expect(spawnSubmit()).not.toBeDisabled();
    });
    fireEvent.click(spawnSubmit());

    await waitFor(() => {
      expect(spawnInit).toBeDefined();
    });
    const body = JSON.parse(spawnInit?.body as string) as {
      model?: string;
      overrides?: { worktree: boolean };
    };
    expect(body.model).toBe("sonnet");
    expect(body.overrides).toEqual({ worktree: false });
    // Dashboard fetches this once and passes it into ModelSelect; ModelSelect
    // must not also fetch its own copy for the same project+agent.
    expect(spawnDefaultsRequests).toBe(1);
  });

  it("shows recent projects first without changing the default selection", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/sessions") {
        return Response.json({
          lifecycleInstanceId: "test-instance",
          projects: [
            { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
            { id: "web", name: "Web", configured: true, prefix: "web", path: "/repo/web" },
          ],
          sessions: [
            { ...ghostSession(), id: "api-1", project: "api" },
            {
              ...ghostSession(),
              id: "web-1",
              project: "web",
              createdAt: "2026-04-03T10:00:00.000Z",
            },
          ],
        });
      }
      return Response.json({ available: false });
    });

    render(<Dashboard />);
    await screen.findByRole("button", { name: "Open web terminal for api-1" });
    fireEvent.click(screen.getByRole("button", { name: "Spawn Session" }));
    expect(spawnProject()).toHaveTextContent("API");
    fireEvent.click(spawnProject());
    const picker = within(screen.getByRole("dialog", { name: "Projects" }));
    expect(
      picker
        .getByRole("button", { name: "Web" })
        .compareDocumentPosition(picker.getByRole("button", { name: "API", current: true })) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(picker.getAllByText("1 running")).toHaveLength(2);
  });

  it("waits for unfiltered project history and replaces an automatic model from a blank draft", async () => {
    writeSpawnDraft({
      prompt: "",
      agent: "claude",
      model: "older-model",
      automaticModelProjectId: "api",
      branch: "",
      branchIsExplicit: false,
      workspaceMode: "worktree",
      workspaceModeConfirmedFor: null,
      defaultBranch: "",
      planMode: false,
      selfDestruct: false,
      selfDestructConditions: "",
      steps: [],
      trackerUrl: null,
      sessionMode: null,
    });
    let resolveHistory!: (value: Response) => void;
    const history = new Promise<Response>((resolve) => {
      resolveHistory = resolve;
    });
    const older = { ...ghostSession(), project: "api", prompt: "Older task", model: "older-model" };
    const recent = {
      ...older,
      id: "recent",
      model: "recent-model",
      status: "completed",
      state: "stopped",
      createdAt: "2026-04-03T10:00:00.000Z",
    };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(typeof input === "string" ? input : input.url, window.location.href);
      if (url.pathname === "/api/sessions") {
        if (url.searchParams.get("scope") === "all") return history;
        return Response.json({
          lifecycleInstanceId: "test-instance",
          projects: [
            { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
          ],
          sessions: [older],
        });
      }
      if (url.pathname === "/api/models") {
        return Response.json({
          models: [
            { id: "project-default", label: "Project default" },
            { id: "older-model", label: "Older model" },
            { id: "recent-model", label: "Recent model" },
          ],
        });
      }
      if (url.pathname === "/api/projects/api/spawn-defaults") {
        return Response.json({ model: "project-default", worktree: false });
      }
      return Response.json({ available: false });
    });

    render(<Dashboard />);
    await screen.findByRole("button", { name: "Open web terminal for ghost-1" });
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "Older task" } });
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith("/api/sessions?search=older+task", expect.anything()),
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Spawn Session" })[0]);
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        "/api/sessions?limit=100&project=api&scope=all",
        expect.anything(),
      ),
    );
    expect(spawnSubmit()).toBeDisabled();
    expect(
      within(spawnAgentTrigger()).getByRole("status", { name: "Resolving model" }),
    ).toBeVisible();

    resolveHistory(
      Response.json({
        lifecycleInstanceId: "test-instance",
        sessions: [recent, older],
        nextCursor: null,
      }),
    );
    await waitFor(() => {
      expect(spawnAgentTrigger()).toHaveTextContent("Recent model");
      expect(spawnSubmit()).toBeEnabled();
    });
  });

  it("does not fetch spawn-defaults while the Spawn modal stays closed", async () => {
    let spawnDefaultsRequests = 0;
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("/api/projects/api/spawn-defaults")) spawnDefaultsRequests += 1;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/models")) {
        return new Response(
          JSON.stringify({
            models: [
              { id: "sonnet", label: "Sonnet" },
              { id: "opus", label: "Opus" },
            ],
          }),
        );
      }
      if (url.startsWith("/api/projects/api/spawn-defaults")) {
        return new Response(JSON.stringify({ model: "sonnet", worktree: false }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    // Force-resolve the project list (which also drives spawnProjectId via
    // the sync effect, independent of the Spawn modal) before asserting no
    // spawn-defaults request fired: the Spawn modal itself is still closed.
    await waitFor(() => {
      expect(projectFilterButton()).toBeInTheDocument();
    });
    openProjectMenu();
    await waitFor(() => {
      expect(screen.getByRole("menuitemradio", { name: "API" })).toBeInTheDocument();
    });
    fireEvent.click(projectFilterButton());
    expect(spawnDefaultsRequests).toBe(0);

    fireEvent.click(screen.getAllByRole("button", { name: "Spawn Session" })[0]);
    await waitFor(() => {
      expect(spawnDefaultsRequests).toBe(1);
    });
  });

  it("blocks submit and surfaces an error instead of silently guessing worktree when spawn-defaults fails", async () => {
    let spawnInit: RequestInit | undefined;
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/models")) {
        return new Response(JSON.stringify({ models: [{ id: "sonnet", label: "Sonnet" }] }));
      }
      if (url.startsWith("/api/projects/api/spawn-defaults")) {
        return new Response(JSON.stringify({ error: "daemon unreachable" }), { status: 502 });
      }
      if (url.endsWith("/preflight-batches")) {
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      }
      if (url === "/api/spawn") {
        spawnInit = init;
        return new Response(
          JSON.stringify({
            id: "api-a1",
            lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
            project: "api",
            agent: "claude",
            model: "sonnet",
            prompt: "Do the thing",
            branch: "api-a1",
            worktree: false,
            tmuxSession: "api-a1",
            status: "spawning",
            state: "working",
            createdAt: "2026-04-02T10:00:00.000Z",
            updatedAt: "2026-04-02T10:00:00.000Z",
            lastActivityAt: "2026-04-02T10:00:00.000Z",
            runtimeAlive: true,
            workspaceExists: true,
            worktreePath: "/repo/api",
            services: [],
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

    fireEvent.click(screen.getAllByRole("button", { name: "Spawn Session" })[0]);
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Prompt..."), {
      target: { value: "Do the thing" },
    });

    // The model resolves fine; the workspace default request fails. Submit
    // must stay disabled — never fall through to sending the "worktree"
    // fallback state as if it were the project's real configured default.
    await waitFor(() => {
      expect(spawnAgentTrigger()).toHaveTextContent("Sonnet");
    });
    expect(spawnSubmit()).toBeDisabled();
    expect(within(dialog).getByText(/daemon unreachable/)).toBeInTheDocument();

    // Only a manual pick unblocks it, and only the user's own explicit
    // choice is what gets sent — never a guess.
    fireEvent.click(workspaceRadio("Shared"));
    await waitFor(() => {
      expect(spawnSubmit()).not.toBeDisabled();
    });
    fireEvent.click(spawnSubmit());

    await waitFor(() => {
      expect(spawnInit).toBeDefined();
    });
    const body = JSON.parse(spawnInit?.body as string) as { overrides?: { worktree: boolean } };
    expect(body.overrides).toEqual({ worktree: false });
  });

  it("does not fire preflight against the unresolved 'worktree' fallback mode while spawn-defaults is still pending", async () => {
    let resolveSpawnDefaults: ((response: Response) => void) | undefined;
    const pendingSpawnDefaults = new Promise<Response>((resolve) => {
      resolveSpawnDefaults = resolve;
    });
    const preflightRequests: Array<{
      projectId?: string;
      prompt?: string;
      agent?: string;
      overrides?: { worktree: boolean };
    }> = [];
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "server-batch" }));
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/models")) {
        return new Response(JSON.stringify({ models: [{ id: "sonnet", label: "Sonnet" }] }));
      }
      // The project's real default is "shared" (worktree: false), but this
      // never settles until the test resolves it below, holding
      // spawnWorkspaceMode on its hardcoded "worktree" initial value.
      if (url.startsWith("/api/projects/api/spawn-defaults")) return pendingSpawnDefaults;
      if (url === "/api/preflight") {
        const body = JSON.parse(init?.body as string) as {
          projectId?: string;
          prompt?: string;
          agent?: string;
          overrides?: { worktree: boolean };
          preflightBatchId?: string;
        };
        preflightRequests.push(body);
        return new Response(JSON.stringify({ branch: null }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(projectFilterButton()).toBeInTheDocument();
    });

    fireEvent.click(screen.getAllByRole("button", { name: "Spawn Session" })[0]);
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Prompt..."), {
      target: { value: "Do the thing" },
    });

    // Wait past the 500ms preflight debounce while spawn-defaults is still
    // pending: no preflight request should fire against the unresolved,
    // still-"worktree" fallback mode.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(preflightRequests).toEqual([]);

    // Once spawn-defaults settles to the real "shared" default, preflight
    // fires with the now-correct, resolved mode — never with the stale
    // worktree:true fallback.
    resolveSpawnDefaults?.(new Response(JSON.stringify({ model: "sonnet", worktree: false })));
    await waitFor(() => {
      expect(preflightRequests).toEqual([
        expect.objectContaining({
          projectId: "api",
          prompt: "Do the thing",
          agent: "claude",
          overrides: { worktree: false },
          preflightBatchId: expect.any(String),
        }),
      ]);
    });
  });

  it("fences stale account previews while keeping typed branches and billed usage", async () => {
    let finishSpawn: ((response: Response) => void) | undefined;
    const previews: {
      payload: { authAccountId?: string | null; preflightBatchId: string };
      resolve: (response: Response) => void;
    }[] = [];
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/preflight-batches"))
        return Response.json({ preflightBatchId: "account-batch" });
      if (url === "/api/runtime/resources" || url === "/api/runtime/voice")
        return Response.json({ available: false });
      if (url === "/api/sessions")
        return Response.json({
          projects: [
            { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
          ],
          lifecycleInstanceId: "test-instance",
          sessions: [],
        });
      if (url.startsWith("/api/models"))
        return Response.json({ models: [{ id: "sonnet", label: "Sonnet" }] });
      if (url.startsWith("/api/projects/api/spawn-defaults"))
        return Response.json({ model: "sonnet", worktree: true });
      if (url === "/api/auth-accounts?includeHost=true&project=api")
        return Response.json({
          accounts: [
            {
              id: "saved",
              provider: "claude",
              authenticated: true,
              identity: {},
              displayName: "Work",
            },
          ],
          pools: {},
        });
      if (url === "/api/preflight")
        return new Promise((resolve) => {
          previews.push({ payload: JSON.parse(String(init?.body)), resolve });
        });
      if (url === "/api/spawn")
        return new Promise((resolve) => {
          finishSpawn = resolve;
        });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const response = (branch: string, attemptCount: number) =>
      Response.json({
        branch,
        preflightBatchId: "account-batch",
        preflightTokenUsageView: {
          status: "measured",
          totalTokens: attemptCount * 4,
          attemptCount,
          unknownAttemptCount: 0,
        },
      });

    render(<Dashboard />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Spawn Session" }))[0]!);
    const dialog = within(screen.getByRole("dialog", { name: "Spawn Session" }));
    const branch = () => {
      spawnOptions();
      return dialog.getByLabelText("branch name");
    };
    fireEvent.change(dialog.getByLabelText("Prompt..."), { target: { value: "Branch preview" } });
    await waitFor(() => expect(previews).toHaveLength(1));
    expect(previews[0]?.payload).toMatchObject({
      authAccountId: null,
      preflightBatchId: "account-batch",
    });
    previews[0]?.resolve(response("feature/from-auto", 1));
    const branchInput = branch();
    await waitFor(() => expect(branchInput).toHaveValue("feature/from-auto"));

    fireEvent.blur(branch());
    chooseSpawnAccount("Work", "Claude");
    expect(branch()).toHaveValue("");
    expect(dialog.getByText("Pre-flight tokens: 4")).toBeInTheDocument();
    await waitFor(() => expect(previews).toHaveLength(2));
    expect(previews[1]?.payload).toMatchObject({
      authAccountId: "saved",
      preflightBatchId: "account-batch",
    });

    chooseSpawnAccount("Claude Auto", "Claude");
    spawnOptions();
    previews[1]?.resolve(response("feature/stale-pin", 2));
    await dialog.findByText("Pre-flight tokens: 8");
    expect(branch()).toHaveValue("");
    await waitFor(() => expect(previews).toHaveLength(3));
    expect(previews[2]?.payload).toMatchObject({
      authAccountId: null,
      preflightBatchId: "account-batch",
    });
    fireEvent.change(branch(), { target: { value: "feature/typed" } });
    previews[2]?.resolve(response("feature/new-auto", 3));
    await dialog.findByText("Pre-flight tokens: 12");
    expect(branch()).toHaveValue("feature/typed");

    fireEvent.click(dialog.getByRole("button", { name: "Spawn", exact: true }));
    await waitFor(() => expect(finishSpawn).toBeDefined());
    expect(spawnAgentTrigger()).toBeDisabled();
    expect(previews).toHaveLength(3);
    finishSpawn?.(Response.json({ error: "Synthetic refusal" }, { status: 422 }));

    await waitFor(() => expect(spawnAgentTrigger()).toBeEnabled());
    chooseSpawnAccount("Work", "Claude");
    spawnOptions();
    await waitFor(() => expect(previews).toHaveLength(4));
    expect(previews[3]?.payload).toMatchObject({
      authAccountId: "saved",
      preflightBatchId: "account-batch",
    });
    previews[3]?.resolve(response("feature/new-pin", 4));
    await dialog.findByText("Pre-flight tokens: 16");
    expect(branch()).toHaveValue("feature/typed");
  });

  it("scopes native selection to the submitted project and keeps managed pins across project changes", async () => {
    const accounts: AuthAccountsResponse["accounts"] = [
      {
        id: "saved",
        provider: "claude",
        authenticated: true,
        identity: { email: "saved@example.test" },
        displayName: "saved@example.test",
        status: "ready",
        limited: false,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    let spawnBody: unknown;
    let finishWeb: ((response: AuthAccountsResponse) => void) | undefined;
    const webAccounts = new Promise<AuthAccountsResponse>((resolve) => {
      finishWeb = resolve;
    });
    const fetch = vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "/api/sessions") {
        return Response.json({
          projects: [
            { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
            { id: "web", name: "Web", configured: true, prefix: "web", path: "/repo/web" },
          ],
          lifecycleInstanceId: "test-instance",
          sessions: [],
        });
      }
      if (url.startsWith("/api/models")) {
        return Response.json({ models: [{ id: "sonnet", label: "Sonnet" }] });
      }
      if (url.includes("/spawn-defaults"))
        return Response.json({ model: "sonnet", worktree: false });
      if (url === "/api/auth-accounts?includeHost=true&project=api") {
        return Response.json({
          accounts,
          pools: {},
          hostIdentities: { claude: { email: "api-native@example.test" } },
        });
      }
      if (url === "/api/auth-accounts?includeHost=true&project=web") {
        return Response.json(await webAccounts);
      }
      if (url === "/api/auth-accounts") return Response.json({ accounts, pools: {} });
      if (url.endsWith("/preflight-batches"))
        return Response.json({ preflightBatchId: "web-batch" });
      if (url === "/api/spawn") {
        spawnBody = JSON.parse(String(init?.body)) as unknown;
        return Response.json({ error: "Synthetic refusal" }, { status: 422 });
      }
      return Response.json({ available: false });
    });
    function showAccounts() {
      const trigger = spawnAgentTrigger();
      if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
      fireEvent.click(screen.getByRole("button", { name: "Agent and account" }));
      return within(screen.getByRole("group", { name: "Claude" }));
    }

    render(<Dashboard />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Spawn Session" }))[0]!);
    const initial = showAccounts();
    fireEvent.click(await initial.findByRole("menuitemradio", { name: /api-native@example.test/ }));

    selectSpawnProject("Web");
    const web = showAccounts();
    expect(web.getByRole("menuitemradio", { name: "Claude Auto" })).toBeChecked();
    expect(web.queryByRole("menuitemradio", { name: /api-native@example.test/ })).toBeNull();
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        "/api/auth-accounts?includeHost=true&project=web",
        expect.anything(),
      ),
    );
    fireEvent.click(spawnAgentTrigger());
    await waitFor(() => expect(spawnSubmit()).toBeEnabled());
    fireEvent.click(spawnSubmit());
    expect(await screen.findByText("Synthetic refusal")).toBeVisible();
    expect(spawnBody).toMatchObject({ projectId: "web" });
    expect(spawnBody).not.toHaveProperty("useHostAuth");

    selectSpawnProject("API");
    const back = showAccounts();
    await act(async () => {
      finishWeb?.({
        accounts,
        pools: {},
        hostIdentities: { claude: { email: "web-native@example.test" } },
      });
    });
    expect(
      await back.findByRole("menuitemradio", { name: /api-native@example.test/ }),
    ).toBeEnabled();
    expect(back.queryByRole("menuitemradio", { name: /web-native@example.test/ })).toBeNull();
    expect(back.getByRole("menuitemradio", { name: "Claude Auto" })).toBeChecked();
    fireEvent.click(back.getByRole("menuitemradio", { name: /saved@example.test/ }));

    selectSpawnProject("Web");
    const managed = await showAccounts().findByRole("menuitemradio", {
      name: /saved@example.test/,
    });
    expect(managed).toBeChecked();
  }, 15_000);

  it("shows preview loading and failure beside recorded token usage", async () => {
    let resolvePreview: ((response: Response) => void) | undefined;
    let previewRequested = false;
    const pendingPreview = new Promise<Response>((resolve) => {
      resolvePreview = resolve;
    });
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/preflight-batches"))
        return new Response(JSON.stringify({ preflightBatchId: "server-batch" }));
      if (url === "/api/runtime/resources")
        return new Response(JSON.stringify({ available: false }));
      if (url === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: false, language: "" }));
      if (url === "/api/sessions")
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
        );
      if (url.startsWith("/api/models"))
        return new Response(JSON.stringify({ models: [{ id: "sonnet", label: "Sonnet" }] }));
      if (url.startsWith("/api/projects/api/spawn-defaults"))
        return new Response(JSON.stringify({ model: "sonnet", worktree: true }));
      if (url === "/api/preflight") {
        previewRequested = true;
        return pendingPreview;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Spawn Session" }))[0]!);
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Prompt..."), {
      target: { value: "Check the branch" },
    });
    spawnOptions();

    expect(await within(dialog).findByText("Checking branch preview…")).toHaveAttribute(
      "role",
      "status",
    );
    await waitFor(() => expect(previewRequested).toBe(true));
    resolvePreview?.(
      new Response(
        JSON.stringify({
          error: "provider failed after output",
          preflightTokenUsageView: {
            status: "measured",
            inputTokens: 10,
            outputTokens: 2,
            totalTokens: 12,
            attemptCount: 1,
            unknownAttemptCount: 0,
            providerIterationCount: 1,
            byProvider: { codex: { totalTokens: 12 } },
          },
        }),
        { status: 500 },
      ),
    );
    expect(
      await within(dialog).findByText("No branch preview. Token usage may still count."),
    ).toHaveAttribute("role", "status");
    expect(within(dialog).getByText("Pre-flight tokens: 12")).toBeInTheDocument();
    expect(within(dialog).queryByText("Checking branch preview…")).not.toBeInTheDocument();
  });

  it("unblocks submit when the user confirms the already-selected workspace mode after a spawn-defaults failure", async () => {
    let spawnInit: RequestInit | undefined;
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/models")) {
        return new Response(JSON.stringify({ models: [{ id: "sonnet", label: "Sonnet" }] }));
      }
      if (url.startsWith("/api/projects/api/spawn-defaults")) {
        return new Response(JSON.stringify({ error: "daemon unreachable" }), { status: 502 });
      }
      if (url.endsWith("/preflight-batches")) {
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      }
      if (url === "/api/spawn") {
        spawnInit = init;
        return new Response(
          JSON.stringify({
            id: "api-a1",
            lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
            project: "api",
            agent: "claude",
            model: "sonnet",
            prompt: "Do the thing",
            branch: "api-a1",
            worktree: true,
            tmuxSession: "api-a1",
            status: "spawning",
            state: "working",
            createdAt: "2026-04-02T10:00:00.000Z",
            updatedAt: "2026-04-02T10:00:00.000Z",
            lastActivityAt: "2026-04-02T10:00:00.000Z",
            runtimeAlive: true,
            workspaceExists: true,
            worktreePath: "/repo/api",
            services: [],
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

    fireEvent.click(screen.getAllByRole("button", { name: "Spawn Session" })[0]);
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Prompt..."), {
      target: { value: "Do the thing" },
    });

    await waitFor(() => {
      expect(spawnAgentTrigger()).toHaveTextContent("Sonnet");
    });
    expect(spawnSubmit()).toBeDisabled();
    expect(workspaceRadio("Worktree")).toBeChecked();
    fireEvent.click(within(dialog).getByRole("button", { name: "Use worktree" }));

    await waitFor(() => {
      expect(spawnSubmit()).not.toBeDisabled();
    });
    fireEvent.click(spawnSubmit());

    await waitFor(() => {
      expect(spawnInit).toBeDefined();
    });
    const body = JSON.parse(spawnInit?.body as string) as { overrides?: { worktree: boolean } };
    expect(body.overrides).toEqual({ worktree: true });
  });

  it("still applies the project's workspace default after dismissing Options without a choice", async () => {
    // B1 regression: opening the workspace-mode select and dismissing it
    // without picking anything is a look-only interaction. It must not be
    // mistaken for a manual override — the project's real (slow-to-arrive)
    // default must still land once the spawn-defaults request settles.
    let resolveSpawnDefaults: ((response: Response) => void) | undefined;
    const pendingSpawnDefaults = new Promise<Response>((resolve) => {
      resolveSpawnDefaults = resolve;
    });
    let spawnInit: RequestInit | undefined;
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/models")) {
        return new Response(JSON.stringify({ models: [{ id: "sonnet", label: "Sonnet" }] }));
      }
      if (url.startsWith("/api/projects/api/spawn-defaults")) return pendingSpawnDefaults;
      if (url.endsWith("/preflight-batches")) {
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      }
      if (url === "/api/spawn") {
        spawnInit = init;
        return new Response(
          JSON.stringify({
            id: "api-a1",
            lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
            project: "api",
            agent: "claude",
            model: "sonnet",
            prompt: "Do the thing",
            branch: "api-a1",
            worktree: false,
            tmuxSession: "api-a1",
            status: "spawning",
            state: "working",
            createdAt: "2026-04-02T10:00:00.000Z",
            updatedAt: "2026-04-02T10:00:00.000Z",
            lastActivityAt: "2026-04-02T10:00:00.000Z",
            runtimeAlive: true,
            workspaceExists: true,
            worktreePath: "/repo/api",
            services: [],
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

    fireEvent.click(screen.getAllByRole("button", { name: "Spawn Session" })[0]);
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Prompt..."), {
      target: { value: "Do the thing" },
    });

    expect(workspaceRadio("Worktree")).toBeChecked();
    fireEvent.keyDown(workspaceRadio("Worktree"), { key: "Escape" });
    expect(screen.queryByRole("radio", { name: "Worktree" })).toBeNull();
    expect(dialog).toBeInTheDocument();

    resolveSpawnDefaults?.(
      new Response(JSON.stringify({ model: null, worktree: false }), { status: 200 }),
    );

    spawnOptions();
    await waitFor(() => expect(workspaceRadio("Shared")).toBeChecked());
    await waitFor(() => {
      expect(spawnSubmit()).not.toBeDisabled();
    });
    fireEvent.click(spawnSubmit());

    await waitFor(() => {
      expect(spawnInit).toBeDefined();
    });
    const body = JSON.parse(spawnInit?.body as string) as { overrides?: { worktree: boolean } };
    expect(body.overrides).toEqual({ worktree: false });
  });

  it("confirms the workspace mode via the banner's 'Use shared' action", async () => {
    // jsdom does not synthesize a click from a keydown, so this only
    // exercises a real click (as the case above does for "Use worktree");
    // it is not keyboard-modality coverage.
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/models")) {
        return new Response(JSON.stringify({ models: [{ id: "sonnet", label: "Sonnet" }] }));
      }
      if (url.startsWith("/api/projects/api/spawn-defaults")) {
        return new Response(JSON.stringify({ error: "daemon unreachable" }), { status: 502 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(projectFilterButton()).toBeInTheDocument();
    });

    fireEvent.click(screen.getAllByRole("button", { name: "Spawn Session" })[0]);
    const dialog = screen.getByRole("dialog");

    await waitFor(() => {
      expect(within(dialog).getByText(/daemon unreachable/)).toBeInTheDocument();
    });
    expect(spawnSubmit()).toBeDisabled();

    const useSharedButton = within(dialog).getByRole("button", { name: "Use shared" });
    fireEvent.click(useSharedButton);

    await waitFor(() => {
      expect(spawnSubmit()).not.toBeDisabled();
    });
    expect(workspaceRadio("Shared")).toBeChecked();
  });

  it("resolves the new project's workspace and automatic model after a project switch", async () => {
    // This targets the in-modal switch path specifically: even a draft
    // that recorded a genuine explicit confirmation (workspaceModeConfirmedFor:
    // "api") was confirmed against whatever project it was saved for, not
    // against every project. Switching the "Spawn project" picker to a
    // different project must re-enter auto mode and re-resolve to the
    // newly selected project's own configured default.
    writeSpawnDraft({
      prompt: "",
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
    window.localStorage.setItem("spur:last-spawn-project", "api");

    let spawnInit: RequestInit | undefined;
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
              { id: "web", name: "Web", configured: true, prefix: "web", path: "/repo/web" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/models")) {
        return Response.json({
          models: [
            { id: "sonnet", label: "Sonnet" },
            { id: "opus", label: "Opus" },
          ],
        });
      }
      if (url.startsWith("/api/projects/api/spawn-defaults")) {
        return new Response(JSON.stringify({ model: null, worktree: true }));
      }
      if (url.startsWith("/api/projects/web/spawn-defaults")) {
        return Response.json({ model: "opus", worktree: false });
      }
      if (url.endsWith("/preflight-batches")) {
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      }
      if (url === "/api/spawn") {
        spawnInit = init;
        return new Response(
          JSON.stringify({
            id: "web-a1",
            lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
            project: "web",
            agent: "claude",
            model: "opus",
            prompt: "Do the thing",
            branch: "web-a1",
            worktree: false,
            tmuxSession: "web-a1",
            status: "spawning",
            state: "working",
            createdAt: "2026-04-02T10:00:00.000Z",
            updatedAt: "2026-04-02T10:00:00.000Z",
            lastActivityAt: "2026-04-02T10:00:00.000Z",
            runtimeAlive: true,
            workspaceExists: true,
            worktreePath: "/repo/web",
            services: [],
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

    fireEvent.click(screen.getAllByRole("button", { name: "Spawn Session" })[0]);
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Prompt..."), {
      target: { value: "Do the thing" },
    });

    // The restored draft (workspaceMode: "worktree") agrees with the
    // initial project's ("api") own resolved default, so this alone doesn't
    // distinguish the bug.
    await waitFor(() => {
      expect(workspaceRadio("Worktree")).toBeChecked();
      expect(spawnAgentTrigger()).toHaveTextContent("Sonnet");
    });

    selectSpawnProject("Web");

    // "web" is configured shared. The shown mode must follow it, not the
    // stale draft/previous-project value.
    await waitFor(() => {
      expect(workspaceRadio("Shared")).toBeChecked();
      expect(spawnAgentTrigger()).toHaveTextContent("Opus");
    });

    await waitFor(() => {
      expect(spawnSubmit()).not.toBeDisabled();
    });
    fireEvent.click(spawnSubmit());

    await waitFor(() => {
      expect(spawnInit).toBeDefined();
    });
    expect(JSON.parse(spawnInit?.body as string)).toMatchObject({
      model: "opus",
      overrides: { worktree: false },
    });
  });

  it("re-derives the workspace mode from the dashboard-filter-resolved project on open, even with a stored draft", async () => {
    // B1 regression, dashboard-filter entry point: resolvePreferredSpawnProjectId
    // gives the project FILTER precedence over the last-spawn-project storage
    // key, so the project resolved on open is not necessarily the one the
    // draft's workspaceMode was last auto-derived for. Opening the modal
    // (never touching the in-modal project picker) must still show and send
    // the filter-resolved project's own configured default, not the stale
    // draft value.
    writeSpawnDraft({
      prompt: "",
      agent: "claude",
      model: null,
      branch: "",
      branchIsExplicit: false,
      workspaceMode: "worktree",
      workspaceModeConfirmedFor: null,
      defaultBranch: "",
      planMode: false,
      selfDestruct: false,
      selfDestructConditions: "",
      steps: [],
      trackerUrl: null,
      sessionMode: null,
    });
    window.localStorage.setItem("spur:last-spawn-project", "api");
    window.history.replaceState(null, "", "/?project=web");

    let spawnInit: RequestInit | undefined;
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (
        url.startsWith("/api/sessions?") &&
        new URL(url, window.location.href).searchParams.get("project") === "web"
      ) {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
              { id: "web", name: "Web", configured: true, prefix: "web", path: "/repo/web" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/models")) {
        return new Response(JSON.stringify({ models: [{ id: "sonnet", label: "Sonnet" }] }));
      }
      if (url.startsWith("/api/projects/api/spawn-defaults")) {
        return new Response(JSON.stringify({ model: null, worktree: true }));
      }
      if (url.startsWith("/api/projects/web/spawn-defaults")) {
        return new Response(JSON.stringify({ model: null, worktree: false }));
      }
      if (url.endsWith("/preflight-batches")) {
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      }
      if (url === "/api/spawn") {
        spawnInit = init;
        return new Response(
          JSON.stringify({
            id: "web-a1",
            lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
            project: "web",
            agent: "claude",
            model: "sonnet",
            prompt: "Do the thing",
            branch: "web-a1",
            worktree: false,
            tmuxSession: "web-a1",
            status: "spawning",
            state: "working",
            createdAt: "2026-04-02T10:00:00.000Z",
            updatedAt: "2026-04-02T10:00:00.000Z",
            lastActivityAt: "2026-04-02T10:00:00.000Z",
            runtimeAlive: true,
            workspaceExists: true,
            worktreePath: "/repo/web",
            services: [],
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

    fireEvent.click(screen.getAllByRole("button", { name: "Spawn Session" })[0]);
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Prompt..."), {
      target: { value: "Do the thing" },
    });

    expect(spawnProject()).toHaveTextContent("Web");

    await waitFor(() => {
      expect(workspaceRadio("Shared")).toBeChecked();
    });

    await waitFor(() => {
      expect(spawnSubmit()).not.toBeDisabled();
    });
    fireEvent.click(spawnSubmit());

    await waitFor(() => {
      expect(spawnInit).toBeDefined();
    });
    const body = JSON.parse(spawnInit?.body as string) as { overrides?: { worktree: boolean } };
    expect(body.overrides).toEqual({ worktree: false });
  });

  it("keeps the user's explicitly confirmed workspace mode across a close and reopen of the same project", async () => {
    // The whole point of persisting workspaceModeConfirmedFor is to
    // distinguish a real user confirmation from an auto-derived value: an
    // explicit pick must survive a close/reopen of the SAME project even
    // when it disagrees with that project's own resolved default, whereas
    // the tests above prove it does not survive a project change.
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/models")) {
        return new Response(JSON.stringify({ models: [{ id: "sonnet", label: "Sonnet" }] }));
      }
      if (url.startsWith("/api/projects/api/spawn-defaults")) {
        return new Response(JSON.stringify({ model: null, worktree: true }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(projectFilterButton()).toBeInTheDocument();
    });

    fireEvent.click(screen.getAllByRole("button", { name: "Spawn Session" })[0]);
    const dialog = screen.getByRole("dialog");
    await waitFor(() => {
      expect(workspaceRadio("Worktree")).toBeChecked();
    });

    // The user explicitly overrides the project's real ("worktree") default.
    fireEvent.click(workspaceRadio("Shared"));
    expect(workspaceRadio("Shared")).toBeChecked();

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Spawn Session" })[0]);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // The explicit choice survives — it is not overwritten back to the
    // project's auto-derived "worktree" default once spawn-defaults settles.
    expect(workspaceRadio("Shared")).toBeChecked();
    await waitFor(() => {
      expect(spawnAgentTrigger()).toHaveTextContent("Sonnet");
    });
    expect(workspaceRadio("Shared")).toBeChecked();
  });

  it("does not carry a project's explicit confirmation onto a different project resolved by the dashboard filter", async () => {
    // Reviewer repro: a real prior pick (e.g. an error-banner "Use worktree"
    // click) made against "api" must not leak onto "web" just because the
    // draft still says workspaceModeConfirmedFor: "api" — a confirmation
    // belongs to exactly one project, never to whichever project happens
    // to be resolved on the next open.
    writeSpawnDraft({
      prompt: "",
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
    window.localStorage.setItem("spur:last-spawn-project", "api");
    window.history.replaceState(null, "", "/?project=web");

    let spawnInit: RequestInit | undefined;
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (
        url.startsWith("/api/sessions?") &&
        new URL(url, window.location.href).searchParams.get("project") === "web"
      ) {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
              { id: "web", name: "Web", configured: true, prefix: "web", path: "/repo/web" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/models")) {
        return new Response(JSON.stringify({ models: [{ id: "sonnet", label: "Sonnet" }] }));
      }
      if (url.startsWith("/api/projects/api/spawn-defaults")) {
        return new Response(JSON.stringify({ model: null, worktree: true }));
      }
      if (url.startsWith("/api/projects/web/spawn-defaults")) {
        return new Response(JSON.stringify({ model: null, worktree: false }));
      }
      if (url.endsWith("/preflight-batches")) {
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      }
      if (url === "/api/spawn") {
        spawnInit = init;
        return new Response(
          JSON.stringify({
            id: "web-a1",
            lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
            project: "web",
            agent: "claude",
            model: "sonnet",
            prompt: "Do the thing",
            branch: "web-a1",
            worktree: false,
            tmuxSession: "web-a1",
            status: "spawning",
            state: "working",
            createdAt: "2026-04-02T10:00:00.000Z",
            updatedAt: "2026-04-02T10:00:00.000Z",
            lastActivityAt: "2026-04-02T10:00:00.000Z",
            runtimeAlive: true,
            workspaceExists: true,
            worktreePath: "/repo/web",
            services: [],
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

    fireEvent.click(screen.getAllByRole("button", { name: "Spawn Session" })[0]);
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Prompt..."), {
      target: { value: "Do the thing" },
    });

    expect(spawnProject()).toHaveTextContent("Web");

    await waitFor(() => {
      expect(workspaceRadio("Shared")).toBeChecked();
    });

    await waitFor(() => {
      expect(spawnSubmit()).not.toBeDisabled();
    });
    fireEvent.click(spawnSubmit());

    await waitFor(() => {
      expect(spawnInit).toBeDefined();
    });
    const body = JSON.parse(spawnInit?.body as string) as { overrides?: { worktree: boolean } };
    expect(body.overrides).toEqual({ worktree: false });
  });

  it("restores a project's own explicit confirmation after switching away and back to it", async () => {
    // Round-trip: pick "shared" against api's real ("worktree") default,
    // switch to web, then switch back to api. The confirmation was made
    // for api specifically, so it must still apply once api is resolved
    // again — it must not have been silently dropped by the intervening
    // switch to a different project.
    let spawnInit: RequestInit | undefined;
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/runtime/resources") {
        return new Response(JSON.stringify({ available: false }));
      }
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, language: "" }));
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "api", name: "API", configured: true, prefix: "api", path: "/repo/api" },
              { id: "web", name: "Web", configured: true, prefix: "web", path: "/repo/web" },
            ],
            lifecycleInstanceId: "test-instance",
            sessions: [],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/models")) {
        return new Response(JSON.stringify({ models: [{ id: "sonnet", label: "Sonnet" }] }));
      }
      if (url.startsWith("/api/projects/api/spawn-defaults")) {
        return new Response(JSON.stringify({ model: null, worktree: true }));
      }
      if (url.startsWith("/api/projects/web/spawn-defaults")) {
        return new Response(JSON.stringify({ model: null, worktree: false }));
      }
      if (url.endsWith("/preflight-batches")) {
        return new Response(JSON.stringify({ preflightBatchId: "test-batch" }));
      }
      if (url === "/api/spawn") {
        spawnInit = init;
        return new Response(
          JSON.stringify({
            id: "api-a1",
            lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
            project: "api",
            agent: "claude",
            model: "sonnet",
            prompt: "Do the thing",
            branch: "api-a1",
            worktree: false,
            tmuxSession: "api-a1",
            status: "spawning",
            state: "working",
            createdAt: "2026-04-02T10:00:00.000Z",
            updatedAt: "2026-04-02T10:00:00.000Z",
            lastActivityAt: "2026-04-02T10:00:00.000Z",
            runtimeAlive: true,
            workspaceExists: true,
            worktreePath: "/repo/api",
            services: [],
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

    fireEvent.click(screen.getAllByRole("button", { name: "Spawn Session" })[0]);
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Prompt..."), {
      target: { value: "Do the thing" },
    });

    await waitFor(() => {
      expect(workspaceRadio("Worktree")).toBeChecked();
    });

    // Explicitly override api's own ("worktree") default.
    fireEvent.click(workspaceRadio("Shared"));
    expect(workspaceRadio("Shared")).toBeChecked();

    selectSpawnProject("Web");
    await waitFor(() => {
      expect(workspaceRadio("Shared")).toBeChecked();
    });

    selectSpawnProject("API");

    // The confirmation belongs to api, so it must still hold once api is
    // resolved again — not silently dropped by the trip through web.
    expect(workspaceRadio("Shared")).toBeChecked();

    await waitFor(() => {
      expect(spawnSubmit()).not.toBeDisabled();
    });
    fireEvent.click(spawnSubmit());

    await waitFor(() => {
      expect(spawnInit).toBeDefined();
    });
    const body = JSON.parse(spawnInit?.body as string) as { overrides?: { worktree: boolean } };
    expect(body.overrides).toEqual({ worktree: false });
  });
});
