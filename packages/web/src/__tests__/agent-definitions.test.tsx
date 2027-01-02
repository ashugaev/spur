import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentDefinitions } from "@/components/AgentDefinitions";

const voice = vi.hoisted(() => ({
  targets: new Map<string, (text: string) => void>(),
  discard: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/hooks/useVoiceInput", () => ({
  useVoiceInput: ({
    contextKey,
    onTranscribed,
  }: {
    contextKey: string;
    onTranscribed: (text: string) => void;
  }) => {
    voice.targets.set(contextKey, onTranscribed);
    return {
      canUseVoice: true,
      toggleRecording: () => onTranscribed("dictated"),
      discardRetainedTake: voice.discard,
    };
  },
}));

const reviewer = {
  project: "demo",
  id: "reviewer",
  revision: 1,
  name: "Code reviewer",
  runtime: "codex",
  model: "configured-model",
  prompt: "Review {{taskTitle}}",
  maxCopies: 2,
  readOnly: true,
  onDone: [{ from: "active", to: "review" }],
};
const statuses = [
  { id: "active", name: "In progress" },
  { id: "review", name: "Review" },
  { id: "done", name: "Done" },
];
const projects = [
  { id: "demo", name: "Demo" },
  { id: "custom", name: "Custom" },
];
const definitionsUrl = "/api/tasks/demo/agents";
const itemUrl = `${definitionsUrl}/reviewer`;

const fetchMock = vi.fn<typeof fetch>();

function fixture(input: RequestInfo | URL): Response {
  const url = String(input);
  if (url === "/api/projects") return Response.json(projects);
  if (url.endsWith("/statuses")) {
    const project = url.split("/")[3];
    return Response.json({
      project,
      statuses:
        project === "custom"
          ? [
              { id: "custom-status", name: "Needs field testing" },
              { id: "code-review", name: "Review" },
              { id: "design-review", name: "Review" },
            ]
          : statuses,
    });
  }
  if (url.endsWith("/agents")) {
    const project = url.split("/")[3];
    return Response.json({ project, agents: project === "demo" ? [reviewer] : [] });
  }
  throw new Error(`Unexpected fetch: ${url}`);
}

function mount(
  projectId?: string,
  client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } }),
) {
  const view = render(
    <QueryClientProvider client={client}>
      <AgentDefinitions projectId={projectId} />
    </QueryClientProvider>,
  );
  return { ...view, client };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function click(name: string | RegExp) {
  fireEvent.click(screen.getByRole("button", { name }));
}

function field(name: string) {
  return screen.getByLabelText(name);
}

function change(name: string, value: string) {
  fireEvent.change(field(name), { target: { value } });
}

async function openReviewer() {
  fireEvent.click(await screen.findByRole("button", { name: /Code reviewer/ }));
  await within(screen.getByRole("combobox", { name: "To" })).findByRole("option", {
    name: "Review",
  });
}

function writes() {
  return fetchMock.mock.calls.filter(([, init]) => ["PUT", "DELETE"].includes(init?.method ?? ""));
}

beforeEach(() => {
  voice.targets.clear();
  voice.discard.mockClear();
  fetchMock.mockReset().mockImplementation(async (input) => fixture(input));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe("agent definitions", () => {
  it("reveals the list count only after a successful read", async () => {
    const firstRead = deferred<Response>();
    const retry = deferred<Response>();
    let reads = 0;
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === definitionsUrl) {
        reads += 1;
        return reads === 1 ? firstRead.promise : retry.promise;
      }
      return fixture(input);
    });

    mount("demo");
    const list = within(screen.getByRole("region", { name: "Agent definitions list" }));
    expect(list.getByRole("status", { name: "Loading agent definitions" })).toBeVisible();
    expect(list.queryByText("Definitions")).not.toBeInTheDocument();
    expect(list.queryByText("0")).not.toBeInTheDocument();
    expect(list.getByRole("button", { name: "New definition" })).toBeDisabled();

    await act(async () =>
      firstRead.resolve(Response.json({ error: "Unavailable" }, { status: 503 })),
    );
    expect(await list.findByRole("alert")).toHaveTextContent("Could not load agent definitions.");
    expect(list.queryByText("Definitions")).not.toBeInTheDocument();
    expect(list.queryByText("0")).not.toBeInTheDocument();
    expect(list.getByRole("button", { name: "New definition" })).toBeDisabled();

    fireEvent.click(list.getByRole("button", { name: "Retry" }));
    expect(await list.findByRole("status", { name: "Loading agent definitions" })).toBeVisible();
    expect(list.queryByText("0")).not.toBeInTheDocument();
    await act(async () => retry.resolve(Response.json({ project: "demo", agents: [] })));
    expect(await list.findByText("No agent definitions yet.")).toBeVisible();
    expect(list.getByText("Definitions")).toBeVisible();
    expect(list.getByText("0")).toBeVisible();
    expect(list.getByRole("button", { name: "New definition" })).toBeEnabled();
    expect(reads).toBe(2);
  });

  it("chooses one project, reads its status choices, and preserves dashboard entry context", async () => {
    const view = mount();
    await screen.findByRole("option", { name: "Demo" });
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual(["/api/projects"]);
    expect(screen.getByRole("link", { name: "Dashboard" })).toHaveAttribute("href", "/");
    change("Project", "custom");
    await screen.findByText("No agent definitions yet.");
    click("New definition");
    click("Add rule");
    expect(await screen.findAllByRole("option", { name: "Needs field testing" })).toHaveLength(2);
    expect(screen.getAllByRole("option", { name: "Review (code-review)" })).toHaveLength(2);
    expect(screen.getAllByRole("option", { name: "Review (design-review)" })).toHaveLength(2);
    view.unmount();

    mount("registered-page", view.client);
    await screen.findByText("No agent definitions yet.");
    expect(field("Project")).toHaveValue("registered-page");
    expect(screen.getByRole("link", { name: "Dashboard" })).toHaveAttribute(
      "href",
      "/?project=registered-page",
    );
  });

  it("creates a definition, edits completion rules and deletes with the reviewed revision", async () => {
    let saved: unknown;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === `${definitionsUrl}/docs` && init?.method === "PUT") {
        saved = JSON.parse(String(init.body));
        return Response.json(
          {
            agent: { ...reviewer, id: "docs", model: undefined, ...JSON.parse(String(init.body)) },
          },
          { status: 201 },
        );
      }
      if (
        String(input) === `${definitionsUrl}/docs?expectedRevision=1` &&
        init?.method === "DELETE"
      ) {
        return Response.json({ project: "demo", id: "docs", deleted: true });
      }
      return fixture(input);
    });
    mount("demo");
    await screen.findByRole("button", { name: /Code reviewer/ });
    click("New definition");
    expect(screen.getByRole("option", { name: "Codex", selected: true })).toBeVisible();
    expect(screen.getByRole("option", { name: "OpenCode" })).toHaveValue("opencode");
    change("Definition ID", "docs");
    change("Name", "Docs editor");
    change("Prompt", "Edit docs for {{taskTitle}}");
    click("Add rule");
    change("From", "active");
    change("To", "active");
    click("Save definition");
    expect(screen.getByText("Choose a different destination status.")).toBeVisible();
    expect(field("From")).not.toHaveAttribute("aria-invalid");
    expect(field("To")).toHaveAttribute("aria-invalid", "true");
    expect(writes()).toHaveLength(0);
    change("To", "review");
    click("Save definition");
    await waitFor(() => expect(field("Definition ID")).toHaveAttribute("readonly"));
    expect(saved).toEqual({
      expectedRevision: 0,
      name: "Docs editor",
      runtime: "codex",
      prompt: "Edit docs for {{taskTitle}}",
      maxCopies: 1,
      readOnly: false,
      onDone: [{ from: "active", to: "review" }],
    });
    click("Delete");
    const dialog = screen.getByRole("dialog", { name: "Delete definition" });
    expect(within(dialog).getByText("Delete Docs editor from Demo?")).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete definition" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Docs editor/ })).not.toBeInTheDocument(),
    );
    expect(writes().map(([request]) => request)).toEqual([
      `${definitionsUrl}/docs`,
      `${definitionsUrl}/docs?expectedRevision=1`,
    ]);
  });

  it("marks only the incomplete selectors or the duplicate starting status", async () => {
    mount("demo");
    await openReviewer();
    click("Add rule");
    const [originalFrom, from] = screen.getAllByRole("combobox", { name: "From" });
    const [originalTo, to] = screen.getAllByRole("combobox", { name: "To" });
    if (!originalFrom || !from || !originalTo || !to) throw new Error("Missing completion rules");

    click("Save definition");
    expect(originalFrom).not.toHaveAttribute("aria-invalid");
    expect(originalTo).not.toHaveAttribute("aria-invalid");
    expect(from).toHaveAttribute("aria-invalid", "true");
    expect(to).toHaveAttribute("aria-invalid", "true");

    fireEvent.change(from, { target: { value: "active" } });
    click("Save definition");
    expect(from).not.toHaveAttribute("aria-invalid");
    expect(to).toHaveAttribute("aria-invalid", "true");

    fireEvent.change(to, { target: { value: "review" } });
    click("Save definition");
    expect(screen.getByText("Use each starting status once.")).toBeVisible();
    expect(from).toHaveAttribute("aria-invalid", "true");
    expect(to).not.toHaveAttribute("aria-invalid");
    expect(writes()).toHaveLength(0);
  });

  it("names the status loader and blocks rules until the status retry succeeds", async () => {
    const statusesUrl = "/api/tasks/demo/statuses";
    const initial = deferred<Response>();
    let reads = 0;
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === statusesUrl && ++reads === 1) return initial.promise;
      return fixture(input);
    });

    mount("demo");
    fireEvent.click(await screen.findByRole("button", { name: /Code reviewer/ }));
    const loading = screen.getByRole("status", { name: "Loading project statuses" });
    expect(loading).toHaveAttribute("aria-busy", "true");
    expect(loading).toHaveTextContent(/^$/);
    expect(screen.getByRole("button", { name: "Add rule" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save definition" })).toBeDisabled();

    await act(async () =>
      initial.resolve(Response.json({ error: "Unavailable" }, { status: 503 })),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load project statuses.");
    expect(screen.getByRole("button", { name: "Save definition" })).toBeDisabled();
    click("Retry statuses");
    await waitFor(() => expect(screen.getByRole("button", { name: "Add rule" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Save definition" })).toBeEnabled();
    expect(reads).toBe(2);
    expect(writes()).toHaveLength(0);
  });

  it("keeps a late definition or status response out of the next project", async () => {
    const list = deferred<Response>();
    const choices = deferred<Response>();
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === definitionsUrl) return list.promise;
      if (String(input) === "/api/tasks/demo/statuses") return choices.promise;
      return fixture(input);
    });
    mount("demo");
    await screen.findByRole("option", { name: "Custom" });
    expect(fetchMock).toHaveBeenCalledWith(
      definitionsUrl,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    change("Project", "custom");
    await screen.findByText("No agent definitions yet.");
    click("New definition");
    await waitFor(() => expect(screen.getByRole("button", { name: "Add rule" })).toBeEnabled());
    click("Add rule");
    await act(async () => {
      list.resolve(fixture(definitionsUrl));
      choices.resolve(fixture("/api/tasks/demo/statuses"));
    });
    expect(screen.queryByRole("button", { name: /Code reviewer/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Review" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("option", { name: "Needs field testing" })).toHaveLength(2);
  });

  it("keeps a dirty draft and rolls back optimistic data on a definite refusal", async () => {
    const response = deferred<Response>();
    fetchMock.mockImplementation(async (input, init) =>
      init?.method === "PUT" ? response.promise : fixture(input),
    );
    mount("demo");
    await openReviewer();
    change("Name", "Edited reviewer");
    change("Model (optional)", "");
    const form = screen.getByRole("button", { name: "Save definition" }).closest("form");
    if (!form) throw new Error("Missing definition form");
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(await screen.findByRole("button", { name: /Edited reviewer.*reviewer/ })).toBeDisabled();
    expect(writes()).toHaveLength(1);
    expect(JSON.parse(String(writes()[0]?.[1]?.body))).not.toHaveProperty("model");
    await act(async () =>
      response.resolve(Response.json({ error: "Name rejected" }, { status: 400 })),
    );
    expect(await screen.findByText("Could not save the definition. Name rejected")).toBeVisible();
    expect(screen.getByRole("button", { name: /Code reviewer/ })).toBeEnabled();
    expect(field("Name")).toHaveValue("Edited reviewer");
    click("Cancel");
    expect(screen.getByRole("dialog", { name: "Discard changes" })).toBeVisible();
  });

  it("requires review before replacing a conflicting revision", async () => {
    let conflict = false;
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === "PUT") {
        conflict = true;
        return Response.json({ error: "Agent is at revision 2" }, { status: 409 });
      }
      if (conflict && String(input) === definitionsUrl) {
        return Response.json({
          project: "demo",
          agents: [{ ...reviewer, revision: 2, name: "Saved revision" }],
        });
      }
      return fixture(input);
    });
    mount("demo");
    await openReviewer();
    change("Name", "Attempted name");
    click("Save definition");
    await screen.findByText("This definition changed. Review the latest version before saving.");
    expect(field("Name")).toHaveValue("Attempted name");
    expect(screen.getByRole("button", { name: "Save definition" })).toBeDisabled();
    click("Review latest");
    expect(await screen.findByText("Latest definition")).toBeVisible();
    expect(field("Name")).toHaveValue("Saved revision");
    expect(field("Name")).toBeDisabled();
    expect(writes()).toHaveLength(1);
    click("Use latest");
    expect(field("Name")).toBeEnabled();
  });

  it("restores a pending deletion on definite failure", async () => {
    const response = deferred<Response>();
    fetchMock.mockImplementation(async (input, init) =>
      init?.method === "DELETE" ? response.promise : fixture(input),
    );
    mount("demo");
    await openReviewer();
    click("Delete");
    const dialog = screen.getByRole("dialog", { name: "Delete definition" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete definition" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Code reviewer/ })).not.toBeInTheDocument(),
    );
    await act(async () =>
      response.resolve(Response.json({ error: "Project unavailable" }, { status: 403 })),
    );
    expect(
      await screen.findByText("Could not delete the definition. Project unavailable"),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: /Code reviewer/ })).toBeEnabled();
    expect(field("Name")).toHaveValue("Code reviewer");
  });

  it("keeps ownership across route remount and refreshes expired recovery data without replay", async () => {
    const response = deferred<Response>();
    const recovery = deferred<Response>();
    let definitionsReads = 0;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === itemUrl && init?.method === "PUT") return response.promise;
      if (String(input) === definitionsUrl && ++definitionsReads === 2) return recovery.promise;
      return fixture(input);
    });
    const first = mount("demo");
    await openReviewer();
    change("Name", "Pending reviewer");
    click("Save definition");
    await screen.findByRole("button", { name: /Pending reviewer.*reviewer/ });
    first.unmount();

    const second = mount("demo", first.client);
    expect(screen.getByRole("button", { name: "New definition" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Pending reviewer.*reviewer/ })).toBeDisabled();
    expect(writes()).toHaveLength(1);
    await act(async () =>
      response.resolve(Response.json({ error: "Daemon unavailable" }, { status: 502 })),
    );
    expect(await screen.findByText("Save outcome unconfirmed.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Checking definition status" })).toBeDisabled();
    await act(async () => recovery.resolve(fixture(definitionsUrl)));
    await screen.findByRole("button", { name: "Review latest" });
    second.unmount();
    first.client.removeQueries({ queryKey: ["agent-definitions", "demo"] });

    mount("demo", first.client);
    expect(screen.getByRole("button", { name: "New definition" })).toBeDisabled();
    click("Refresh status");
    expect(await screen.findByText("Latest definition")).toBeVisible();
    expect(field("Name")).toHaveValue("Code reviewer");
    expect(writes()).toHaveLength(1);
    expect(definitionsReads).toBe(3);
  });

  it("reads the full authoritative list if the cache expires during an unmounted write", async () => {
    const response = deferred<Response>();
    const sibling = { ...reviewer, id: "second", name: "Second agent" };
    const updated = { ...reviewer, revision: 2, name: "Saved edit" };
    let saved = false;
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === "PUT") return response.promise;
      if (String(input) === definitionsUrl) {
        return Response.json({ project: "demo", agents: [saved ? updated : reviewer, sibling] });
      }
      return fixture(input);
    });
    const first = mount("demo");
    await openReviewer();
    change("Name", updated.name);
    click("Save definition");
    await screen.findByRole("button", { name: /Saved edit.*reviewer/ });
    first.unmount();
    first.client.removeQueries({ queryKey: ["agent-definitions", "demo"] });
    saved = true;
    await act(async () => response.resolve(Response.json({ agent: updated })));
    mount("demo", first.client);
    expect(await screen.findByRole("button", { name: /Second agent/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Saved edit/ })).toBeEnabled();
    expect(writes()).toHaveLength(1);
  });

  it("routes voice into its own field and drops late inserts after discarding a draft", async () => {
    mount("demo");
    await openReviewer();
    const name = within(screen.getByRole("group", { name: "Name input" }));
    const prompt = within(screen.getByRole("group", { name: "Prompt input" }));
    fireEvent.click(name.getByRole("button", { name: "Start voice recording" }));
    fireEvent.click(prompt.getByRole("button", { name: "Start voice recording" }));
    expect(field("Name")).toHaveValue("Code reviewer dictated");
    expect(field("Prompt")).toHaveValue("Review {{taskTitle}}\ndictated");
    const previous = [...voice.targets.entries()];
    click("New definition");
    const dialog = screen.getByRole("dialog", { name: "Discard changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes" }));
    await act(async () => previous.forEach(([, insert]) => insert("late")));
    expect(field("Name")).toHaveValue("");
    expect(field("Prompt")).toHaveValue("");
    expect(voice.targets.size).toBe(4);
  });
});
