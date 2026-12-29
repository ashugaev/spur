import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "@/components/Dashboard";
import { SessionDetail } from "@/components/SessionDetail";
import type { SpurSessionView } from "@/lib/types";
import { chooseSpawnAccount, spawnOptions, workspaceRadio } from "./fixtures/spawn-controls";

vi.mock("@/components/DirectTerminal", () => ({ DirectTerminal: () => null }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));

const COOLDOWN = {
  code: "account_cooldown",
  error: "no account is ready outside the shared cooldown",
  provider: "claude",
  cooldownUntil: null,
};

const session: SpurSessionView = {
  lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
  id: "api-a1",
  project: "demo",
  agent: "claude",
  prompt: "Work",
  branch: "api-a1",
  worktree: false,
  tmuxSession: "api-a1",
  status: "running",
  state: "waiting",
  createdAt: "2026-10-02T00:00:00.000Z",
  updatedAt: "2026-10-02T00:00:00.000Z",
  lastActivityAt: "2026-10-02T00:00:00.000Z",
  runtimeAlive: true,
  workspaceExists: true,
  worktreePath: "/repo/demo",
  slots: { links: [] },
};

describe("spawn usage-limit override", () => {
  let spawnBodies: Array<Record<string, unknown>>;
  let plainFailure: boolean;
  let gate: Promise<void> | undefined;

  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
    spawnBodies = [];
    plainFailure = false;
    gate = undefined;
    vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/sessions") {
        return Response.json({
          lifecycleInstanceId: "test-instance",
          projects: [
            { id: "demo", name: "Demo", configured: true, prefix: "demo", path: "/repo/demo" },
          ],
          sessions: [],
        });
      }
      if (url === "/api/sessions/api-a1") return Response.json(session);
      if (url.startsWith("/api/models"))
        return Response.json({ models: [{ id: "sonnet", label: "Sonnet" }] });
      if (url.includes("spawn-defaults")) return Response.json({ model: null, worktree: false });
      if (url === "/api/projects/demo/preflight-batches")
        return Response.json({ preflightBatchId: "batch-1" });
      if (url === "/api/preflight") return Response.json({ branch: null });
      if (url.includes("/branches/exists?name=occupied"))
        return Response.json({ exists: true, remote: false, checkedOutAt: "/other/worktree" });
      if (url.includes("/branches/exists?name=current"))
        return Response.json({ exists: true, remote: false, checkedOutAt: "/repo/demo" });
      if (url === "/api/spawn") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        spawnBodies.push(body);
        if (body.forceQuota === true) {
          await gate;
          return Response.json({ ...session, id: "demo-2", status: "spawning" }, { status: 201 });
        }
        return plainFailure
          ? Response.json({ error: "Spawn failed" }, { status: 502 })
          : Response.json(COOLDOWN, { status: 409 });
      }
      return Response.json({ available: false, sessions: [], commands: [] });
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("dashboard spawn offers Spawn anyway on account_cooldown and resubmits with forceQuota", async () => {
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <Dashboard />
      </QueryClientProvider>,
    );
    fireEvent.click((await screen.findAllByRole("button", { name: "Spawn Session" }))[0]);
    const dialog = screen.getByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Spawn", exact: true });
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText("Prompt..."), { target: { value: "Ship it" } });
    fireEvent.click(submit);
    await waitFor(() =>
      expect(within(dialog).getByRole("alert")).toHaveTextContent(COOLDOWN.error),
    );
    let release!: () => void;
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Spawn anyway" }));
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Spawn anyway" })).toHaveAttribute(
        "aria-busy",
        "true",
      ),
    );
    expect(within(dialog).getByRole("button", { name: "Dismiss spawn error" })).toBeDisabled();
    release();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(spawnBodies).toHaveLength(2);
    expect(spawnBodies[0]).not.toHaveProperty("forceQuota");
    expect(spawnBodies[1]).toMatchObject({ prompt: "Ship it", forceQuota: true });
  });

  it("dashboard spawn shows no action on a plain failure", async () => {
    plainFailure = true;
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <Dashboard />
      </QueryClientProvider>,
    );
    fireEvent.click((await screen.findAllByRole("button", { name: "Spawn Session" }))[0]);
    const dialog = screen.getByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Spawn", exact: true });
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.click(submit);
    await waitFor(() =>
      expect(within(dialog).getByRole("alert")).toHaveTextContent("Spawn failed"),
    );
    expect(within(dialog).queryByRole("button", { name: "Spawn anyway" })).toBeNull();
  });

  it("blocks click, shortcut and quota retry for an occupied branch, and allows the current shared checkout", async () => {
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <Dashboard />
      </QueryClientProvider>,
    );
    fireEvent.click((await screen.findAllByRole("button", { name: "Spawn Session" }))[0]);
    const dialog = screen.getByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Spawn", exact: true });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    expect(await within(dialog).findByRole("button", { name: "Spawn anyway" })).toBeEnabled();

    spawnOptions();
    fireEvent.change(within(dialog).getByLabelText("branch name"), { target: { value: "occupied" } });
    await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent(/checked out/i));
    expect(submit).toBeDisabled();
    expect(within(dialog).queryByRole("button", { name: "Spawn anyway" })).toBeNull();
    fireEvent.click(submit);
    fireEvent.keyDown(within(dialog).getByLabelText("Prompt..."), { key: "Enter", metaKey: true });
    expect(spawnBodies).toHaveLength(1);

    fireEvent.change(within(dialog).getByLabelText("branch name"), { target: { value: "current" } });
    fireEvent.click(workspaceRadio("Worktree"));
    await waitFor(() => expect(submit).toBeDisabled());
    fireEvent.click(workspaceRadio("Shared"));
    expect(submit).toBeEnabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Spawn anyway" }));
    await waitFor(() => expect(spawnBodies).toHaveLength(2));
    expect(spawnBodies[1]).toMatchObject({ forceQuota: true, branch: "current", overrides: { worktree: false } });
  });

  it("clears the cooldown override when the selected agent changes", async () => {
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <Dashboard />
      </QueryClientProvider>,
    );
    fireEvent.click((await screen.findAllByRole("button", { name: "Spawn Session" }))[0]);
    const dialog = screen.getByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Spawn", exact: true });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    expect(await within(dialog).findByRole("button", { name: "Spawn anyway" })).toBeEnabled();
    chooseSpawnAccount(/Cursor/i);
    expect(within(dialog).queryByRole("button", { name: "Spawn anyway" })).toBeNull();
    expect(spawnBodies).toHaveLength(1);
  });

  it("desk spawn keeps account_cooldown in the modal with Spawn anyway", async () => {
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <SessionDetail sessionId="api-a1" />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Desk actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Spawn agent" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Desk agent prompt" }), {
      target: { value: "Help" },
    });
    const submit = screen.getAllByRole("button", { name: /^spawn$/i }).at(-1)!;
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() =>
      expect(
        screen.getAllByRole("alert").some((alert) => alert.textContent?.includes(COOLDOWN.error)),
      ).toBe(true),
    );
    fireEvent.click(screen.getByRole("button", { name: "Spawn anyway" }));
    await waitFor(() => expect(spawnBodies).toHaveLength(2));
    expect(spawnBodies[1]).toMatchObject({ prompt: "Help", forceQuota: true });
  });

  it("desk spawn drops Spawn anyway after a later non-cooldown failure", async () => {
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <SessionDetail sessionId="api-a1" />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Desk actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Spawn agent" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Desk agent prompt" }), {
      target: { value: "Help" },
    });
    const submit = screen.getAllByRole("button", { name: /^spawn$/i }).at(-1)!;
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    expect(await screen.findByRole("button", { name: "Spawn anyway" })).toBeInTheDocument();
    plainFailure = true;
    fireEvent.click(submit);
    await waitFor(() => expect(spawnBodies).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Spawn anyway" })).toBeNull());
  });
});
