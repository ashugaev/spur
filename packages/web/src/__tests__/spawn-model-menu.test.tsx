import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpawnModalMode } from "@/components/SpawnModal";
import { SpawnModelMenu } from "@/components/SpawnModelMenu";
import type { AgentName } from "@/lib/agents";
import { AUTH_ACCOUNTS_QUERY_KEY } from "@/lib/auth-accounts";
import type { ReasoningIntent } from "@/lib/reasoning-effort";
import { HOST_AUTH_CHOICE, type SpawnAuthChoice } from "@/lib/spawn-payload";
import type { AgentModelsResponse, AuthAccountSummary, AuthAccountsResponse } from "@/lib/types";

const MODELS: AgentModelsResponse = {
  models: [
    { id: "steady", label: "Steady", reasoningEfforts: ["high", "low"] },
    { id: "fast", label: "Fast", reasoningEfforts: ["low"] },
    { id: "plain", label: "Plain", reasoningEfforts: [] },
    { id: "project", label: "Project model", reasoningEfforts: [] },
  ],
};

function account(id: string, fields: Partial<AuthAccountSummary> = {}): AuthAccountSummary {
  return {
    id,
    provider: "claude",
    displayName: `${id}@example.test`,
    identity: { email: `${id}@example.test` },
    authenticated: true,
    status: "ready",
    limited: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...fields,
  };
}

const ACCOUNTS: AuthAccountsResponse = {
  pools: {
    claude: { defaultAccountId: "home", defaultGeneration: 1, autoRotate: true },
    codex: { defaultAccountId: null, defaultGeneration: 1, autoRotate: false },
  },
  accounts: [
    account("home", {
      quota: {
        leftPercent: 62,
        resetsAt: null,
        windows: [],
        fetchedAt: "2026-01-01T00:00:00.000Z",
      },
    }),
    account("work", {
      quota: { leftPercent: 0, resetsAt: null, windows: [], fetchedAt: "2026-01-01T00:00:00.000Z" },
    }),
    account("signed-out", { authenticated: false, status: "sign_in_required" }),
    account("anonymous", { identity: undefined, authenticated: false, status: "sign_in_required" }),
    account("codex", { provider: "codex", credential: "api_key", displayName: "API key ····a91f" }),
  ],
};

function mockCatalog({
  accounts,
  catalog = ACCOUNTS,
  modelResponse,
  models = MODELS,
}: {
  accounts?: Promise<Response>;
  catalog?: AuthAccountsResponse;
  modelResponse?: Promise<Response>;
  models?: AgentModelsResponse;
} = {}) {
  const fetch = vi.fn(async (url: string) => {
    if (url.startsWith("/api/models?")) return modelResponse ?? Response.json(models);
    if (url.startsWith("/api/auth-accounts")) return accounts ?? Response.json(catalog);
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function renderMenu({
  initialAgent = "claude",
  initialAccount,
  initialReasoning = { kind: "default-new" },
  projectId = "project",
  variant = "spawn",
  lastUsedModel,
  onPickModel,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
}: {
  initialAgent?: AgentName;
  initialAccount?: SpawnAuthChoice;
  initialReasoning?: ReasoningIntent;
  projectId?: string;
  variant?: "spawn" | "respawn" | "desk";
  lastUsedModel?: string;
  onPickModel?: (id: string) => void;
  client?: QueryClient;
} = {}) {
  function Composer() {
    const [open, setOpen] = useState(false);
    const [agent, setAgent] = useState(initialAgent);
    const [auth, setAuth] = useState<SpawnAuthChoice>(
      variant === "respawn" ? initialAccount : (initialAccount ?? null),
    );
    const [model, setModel] = useState<string | null>(null);
    const [reasoning, setReasoning] = useState<ReasoningIntent>(initialReasoning);
    const [attention, setAttention] = useState<string | null>(null);
    const [valid, setValid] = useState(false);
    const modelField = {
      carry: variant === "respawn" ? { agent: initialAgent, model: "steady" } : null,
      lastUsedModel,
      onChange: setModel,
      onPick: onPickModel
        ? (id: string) => {
            onPickModel(id);
            setModel(id);
          }
        : undefined,
      onResolvedChange: setValid,
      onReasoningChange: setReasoning,
      reasoningIntent: reasoning,
      spawnDefaults: { model: "project", worktree: false, loading: false, error: null },
      value: model,
    };
    const common = {
      model: modelField,
      auth: { projectId, value: auth, onChange: setAuth },
      branch: { value: "main", onChange: vi.fn() },
      planMode: { value: false, onChange: vi.fn() },
      steps: { items: [], onUpdate: vi.fn(), onAdd: vi.fn(), onRemove: vi.fn() },
    };
    const mode: SpawnModalMode =
      variant === "spawn"
        ? {
            ...common,
            kind: variant,
            project: { value: projectId, onChange: vi.fn(), options: [] },
            workspaceMode: { value: "shared", onChange: vi.fn() },
            selfDestruct: { value: false, onChange: vi.fn() },
          }
        : { ...common, kind: variant };
    return (
      <>
        <SpawnModelMenu
          agent={agent}
          agentAriaLabel="Spawn agent"
          mode={mode}
          onAgentChange={(next) => {
            setAgent(next);
            setModel(null);
            setReasoning({ kind: "default-new" });
            setAuth(null);
          }}
          onOpenChange={setOpen}
          onReasoningAttentionChange={setAttention}
          open={open}
          submitting={false}
        />
        {attention ? <p role="status">{attention}</p> : null}
        <button disabled={!valid} type="button">
          Spawn
        </button>
        <output aria-label="Selected account">
          {auth === HOST_AUTH_CHOICE ? "Host" : auth === undefined ? "Inherit" : (auth ?? "Auto")}
        </output>
        <output aria-label="Reasoning intent">{reasoning.kind}</output>
      </>
    );
  }
  render(
    <QueryClientProvider client={client}>
      <Composer />
    </QueryClientProvider>,
  );
  return client;
}

function openModelMenu() {
  fireEvent.click(screen.getByRole("button", { name: "Spawn agent" }));
  return within(screen.getByRole("dialog", { name: "Agent, account and model" }));
}

function expandAccounts(menu: ReturnType<typeof within>) {
  fireEvent.click(menu.getByRole("button", { name: "Agent and account" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("SpawnModelMenu", () => {
  it("resolves the project’s last-used model while closed and filters a favorites-first list", async () => {
    mockCatalog();
    window.localStorage.setItem("spur:model-favorites", JSON.stringify(["claude:fast"]));
    const onPickModel = vi.fn();
    renderMenu({ lastUsedModel: "steady", onPickModel });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const trigger = screen.getByRole("button", { name: "Spawn agent" });
    const loading = within(trigger).getByRole("status", { name: "Resolving model" });
    expect(loading).toBeEmptyDOMElement();
    await waitFor(() => expect(screen.getByRole("button", { name: "Spawn" })).toBeEnabled());
    expect(loading).not.toBeInTheDocument();
    expect(trigger).toHaveTextContent("Steady");
    expect(onPickModel).not.toHaveBeenCalled();

    const menu = openModelMenu();
    expect(menu.getAllByRole("menuitemradio")[0]).toHaveTextContent("Fast");
    expect(menu.getByRole("menuitemradio", { name: "Steady Last used" })).toBeChecked();
    expect(menu.getByRole("menuitemradio", { name: "Project model Default" })).toBeInTheDocument();
    fireEvent.change(menu.getByRole("searchbox"), { target: { value: "plain" } });
    expect(menu.getAllByRole("menuitemradio")).toHaveLength(1);
    expect(menu.getByRole("radio", { name: "high" })).toBeInTheDocument();
    fireEvent.click(menu.getByRole("menuitemcheckbox", { name: "Add favorite Plain" }));
    expect(menu.getByRole("menuitemcheckbox", { name: "Remove favorite Plain" })).toBeChecked();
    expect(menu.getByRole("menuitemradio", { name: "Plain" })).not.toBeChecked();
    fireEvent.click(menu.getByRole("menuitemradio", { name: "Plain" }));
    expect(onPickModel).toHaveBeenCalledExactlyOnceWith("plain");
  });

  it("keeps the reasoning correction visible after the menu closes and permits spawning", async () => {
    mockCatalog();
    renderMenu({ lastUsedModel: "steady" });
    const menu = openModelMenu();
    fireEvent.click(await menu.findByRole("radio", { name: "high" }));
    expect(screen.getByLabelText("Reasoning intent")).toHaveTextContent("explicit");
    fireEvent.click(menu.getByRole("menuitemradio", { name: "Fast" }));
    await waitFor(() => expect(menu.getByRole("radio", { name: "Default" })).toBeChecked());
    expect(menu.queryByRole("radio", { name: "high" })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Spawn" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Spawn agent" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("High not offered by Fast, using Default")).toBeVisible();
    const reopened = openModelMenu();
    fireEvent.click(reopened.getByRole("menuitemradio", { name: "Plain" }));
    expect(await reopened.findByText("No reasoning levels")).toBeInTheDocument();
    expect(screen.queryByText("High not offered by Fast, using Default")).not.toBeInTheDocument();
  });

  it("shows quota left, disables signed-out accounts and distinguishes pinning from Auto", async () => {
    mockCatalog();
    renderMenu();
    const menu = openModelMenu();
    expect(await menu.findByText("home@example.test")).toBeInTheDocument();
    expect(menu.getByLabelText("62% left")).toBeInTheDocument();
    expandAccounts(menu);
    const automatic = menu.getByRole("menuitemradio", { name: "Claude Auto" });
    const work = menu.getByRole("menuitemradio", { name: /work@example.test/ });
    expect(automatic).toBeChecked();
    expect(within(work).getByLabelText("0% left")).toBeInTheDocument();
    expect(
      menu.getByRole("menuitemradio", { name: /signed-out@example.test Signed out/ }),
    ).toBeDisabled();
    expect(menu.queryByText("anonymous@example.test")).not.toBeInTheDocument();
    automatic.focus();
    fireEvent.keyDown(automatic, { key: "ArrowDown" });
    expect(menu.getByRole("menuitemradio", { name: /home@example.test/ })).toHaveFocus();
    fireEvent.click(work);
    expect(screen.getByLabelText("Selected account")).toHaveTextContent("work");
    expect(menu.getByRole("button", { name: "Agent and account" })).toHaveFocus();
    expandAccounts(menu);
    fireEvent.click(menu.getByRole("menuitemradio", { name: /home@example.test/ }));
    expect(screen.getByLabelText("Selected account")).toHaveTextContent("home");
    expandAccounts(menu);
    fireEvent.click(menu.getByRole("menuitemradio", { name: "Claude Auto" }));
    expect(screen.getByLabelText("Selected account")).toHaveTextContent("Auto");
    expandAccounts(menu);
    fireEvent.click(menu.getByRole("menuitemradio", { name: /API key/ }));
    expect(screen.getByLabelText("Selected account")).toHaveTextContent("codex");
    expect(
      await menu.findByRole("menuitemradio", { name: "Project model Default", checked: true }),
    ).toBeInTheDocument();
    expandAccounts(menu);
    fireEvent.click(menu.getByRole("menuitemradio", { name: "Cursor No accounts" }));
    expect(screen.getByLabelText("Selected account")).toHaveTextContent("Auto");
  });

  it("preserves a pin when discovery has no cached account list and leaves model validity independent", async () => {
    let fail: ((result: Response) => void) | undefined;
    let resolveModels: ((result: Response) => void) | undefined;
    const accounts = new Promise<Response>((resolve) => {
      fail = resolve;
    });
    const models = new Promise<Response>((resolve) => {
      resolveModels = resolve;
    });
    mockCatalog({ accounts, modelResponse: models });
    renderMenu({ initialAccount: "work" });
    const menu = openModelMenu();
    expect(menu.getByRole("status", { name: "Loading accounts" })).toBeInTheDocument();
    fail?.(Response.json({ error: "down" }, { status: 502 }));
    expect(await menu.findByText("Accounts unavailable")).toBeInTheDocument();
    expect(menu.getByText("Pinned account")).toBeInTheDocument();
    const spawn = screen.getByRole("button", { name: "Spawn" });
    expect(spawn).toBeDisabled();
    resolveModels?.(Response.json(MODELS));
    await waitFor(() => expect(spawn).toBeEnabled());
    expect(screen.getByLabelText("Selected account")).toHaveTextContent("work");
  });

  it("keeps an explicitly chosen account through a failed refresh until the user selects Auto", async () => {
    const fetch = mockCatalog();
    const client = renderMenu();
    const menu = openModelMenu();
    expect(await menu.findByText("home@example.test")).toBeInTheDocument();
    expandAccounts(menu);
    fireEvent.click(menu.getByRole("menuitemradio", { name: /work@example.test/ }));
    expect(screen.getByLabelText("Selected account")).toHaveTextContent("work");

    fetch.mockImplementationOnce(async () => Response.json({ error: "down" }, { status: 502 }));
    await act(async () => {
      await client.invalidateQueries({ queryKey: AUTH_ACCOUNTS_QUERY_KEY });
    });
    expect(await menu.findByText("Accounts unavailable")).toBeVisible();
    expect(menu.getByText("work@example.test")).toBeVisible();
    expect(screen.getByLabelText("Selected account")).toHaveTextContent("work");
    expect(screen.getByRole("button", { name: "Spawn" })).toBeEnabled();

    expandAccounts(menu);
    const automatic = menu.getByRole("menuitemradio", { name: "Claude Auto" });
    expect(automatic).not.toBeChecked();
    expect(
      menu.queryByRole("menuitemradio", { name: /home@example.test/ }),
    ).not.toBeInTheDocument();
    fireEvent.click(automatic);
    expect(screen.getByLabelText("Selected account")).toHaveTextContent("Auto");
  });

  it("keeps a valid carried Respawn model and distinguishes inheriting from Auto", async () => {
    mockCatalog();
    window.localStorage.setItem("spur:model-favorites", JSON.stringify(["claude:fast"]));
    renderMenu({ variant: "respawn", initialReasoning: { kind: "carried", level: "high" } });
    const menu = openModelMenu();
    expect(
      await menu.findByRole("menuitemradio", { name: "Steady Last used", checked: true }),
    ).toBeInTheDocument();
    expect(await menu.findByRole("radio", { name: "high", checked: true })).toBeInTheDocument();
    expandAccounts(menu);
    expect(menu.getByRole("menuitemradio", { name: "Use previous account" })).toBeChecked();
    const automatic = menu.getByRole("menuitemradio", { name: "Claude Auto" });
    expect(automatic).not.toBeChecked();
    fireEvent.click(automatic);
    expect(screen.getByLabelText("Selected account")).toHaveTextContent("Auto");
    expandAccounts(menu);
    fireEvent.click(menu.getByRole("menuitemradio", { name: "Use previous account" }));
    expect(screen.getByLabelText("Selected account")).toHaveTextContent("Inherit");
  });

  it.each(["spawn", "respawn", "desk"] as const)(
    "offers the Spur profile once for a matched native login in %s",
    async (variant) => {
      mockCatalog();
      renderMenu({ variant });
      const menu = openModelMenu();
      expandAccounts(menu);
      const claude = within(menu.getByRole("group", { name: "Claude" }));
      const managed = await claude.findByRole("menuitemradio", { name: /home@example.test/ });
      expect(claude.queryByRole("menuitemradio", { name: /System default/ })).toBeNull();
      fireEvent.click(managed);
      expect(screen.getByLabelText("Selected account")).toHaveTextContent("home");
    },
  );

  it.each(["spawn", "respawn", "desk"] as const)(
    "offers distinct native and Spur accounts in %s even with a fresh managed-only cache",
    async (variant) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      client.setQueryData(AUTH_ACCOUNTS_QUERY_KEY, ACCOUNTS);
      client.setQueryData([...AUTH_ACCOUNTS_QUERY_KEY, "picker", "another-project"], ACCOUNTS);
      const fetch = mockCatalog({
        catalog: { ...ACCOUNTS, hostIdentities: { claude: { email: "native@example.test" } } },
      });
      renderMenu({ variant, client });
      const menu = openModelMenu();
      expandAccounts(menu);
      const claude = within(menu.getByRole("group", { name: "Claude" }));
      const host = await claude.findByRole("menuitemradio", {
        name: "native@example.test System default",
      });
      expect(claude.getByRole("menuitemradio", { name: /home@example.test/ })).toBeEnabled();
      expect(fetch).toHaveBeenCalledWith(
        "/api/auth-accounts?includeHost=true&project=project",
        expect.anything(),
      );
      fireEvent.click(host);
      expect(screen.getByLabelText("Selected account")).toHaveTextContent("Host");
      expect(menu.getByRole("button", { name: "Agent and account" })).toHaveTextContent(
        "native@example.test",
      );
    },
  );

  it("omits native rows while the target project is unresolved", async () => {
    const fetch = mockCatalog({
      catalog: { ...ACCOUNTS, hostIdentities: { claude: { email: "native@example.test" } } },
    });
    renderMenu({ projectId: "" });
    const menu = openModelMenu();
    expandAccounts(menu);
    const claude = within(menu.getByRole("group", { name: "Claude" }));
    expect(await claude.findByRole("menuitemradio", { name: /home@example.test/ })).toBeEnabled();
    expect(claude.queryByRole("menuitemradio", { name: /System default/ })).toBeNull();
    expect(fetch).toHaveBeenCalledWith("/api/auth-accounts", expect.anything());
    expect(fetch.mock.calls.some(([url]) => url.includes("includeHost"))).toBe(false);
  });

  it("offers native login alongside its signed-out Spur profile", async () => {
    mockCatalog({
      catalog: {
        ...ACCOUNTS,
        hostIdentities: { claude: { email: "signed-out@example.test" } },
      },
    });
    renderMenu();
    const menu = openModelMenu();
    expandAccounts(menu);
    const claude = within(menu.getByRole("group", { name: "Claude" }));
    const host = await claude.findByRole("menuitemradio", {
      name: "signed-out@example.test System default",
    });
    expect(host).toBeEnabled();
    expect(
      claude.getByRole("menuitemradio", { name: "signed-out@example.test Signed out" }),
    ).toBeDisabled();
    fireEvent.click(host);
    expect(screen.getByLabelText("Selected account")).toHaveTextContent("Host");
  });

  it("reports unavailable native login after eligibility changes without silently selecting Auto", async () => {
    const fetch = mockCatalog({
      catalog: { ...ACCOUNTS, hostIdentities: { claude: { email: "native@example.test" } } },
    });
    const client = renderMenu({ initialAccount: HOST_AUTH_CHOICE });
    const menu = openModelMenu();
    expect(await menu.findByText("native@example.test")).toBeVisible();
    fetch.mockImplementationOnce(async () => Response.json(ACCOUNTS));
    await act(async () => {
      await client.invalidateQueries({ queryKey: AUTH_ACCOUNTS_QUERY_KEY });
    });
    expect(menu.getByRole("button", { name: "Agent and account" })).toHaveTextContent(
      "System default unavailable",
    );
    expect(screen.getByLabelText("Selected account")).toHaveTextContent("Host");
    expandAccounts(menu);
    expect(menu.getByRole("status")).toHaveTextContent("Choose another account");
    expect(menu.getByRole("menuitemradio", { name: "Claude Auto" })).not.toBeChecked();
    expect(menu.queryByRole("menuitemradio", { name: /System default/ })).toBeNull();
  });

  it("does not load accounts for an accountless provider while the menu is closed", async () => {
    const fetch = mockCatalog({ models: { models: [] } });
    renderMenu({ initialAgent: "opencode" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Spawn" })).toBeEnabled());
    expect(fetch.mock.calls.every(([url]) => !url.startsWith("/api/auth-accounts"))).toBe(true);
    const menu = openModelMenu();
    expect(menu.getByText("No models")).toBeInTheDocument();
    expect(menu.getByText("Pick a model first")).toBeInTheDocument();
  });

  it("uses a phone sheet and returns focus to the model trigger on dismissal", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    mockCatalog();
    renderMenu();
    const menu = openModelMenu();
    const close = menu.getByRole("button", { name: "Close agent, account and model" });
    expect(close).toHaveFocus();
    expect(
      await menu.findByRole("menuitemradio", { name: "Project model Default", checked: true }),
    ).toBeInTheDocument();
    fireEvent.click(close);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Spawn agent" })).toHaveFocus();
  });
});
