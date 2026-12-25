import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type * as Reaper from "../../src/sidecars/reap.js";
import type * as RuntimeTmux from "../../src/runtime-tmux.js";
import type * as PlaywrightSidecar from "../../src/sidecars/playwright.js";
import type * as AgentProcesses from "../../src/agent-processes.js";
import type * as SessionServiceModule from "../../src/session-service.js";
import { afterEach, expect, it, vi } from "vitest";
import { startServer } from "../../src/server.js";
import {
  SessionService,
  SessionBranchRenameError,
  SessionResourceNotFoundError,
} from "../../src/session-service.js";
import type { SessionView } from "../../src/types.js";
import { createTempDir, findFreePort } from "../helpers/common.js";

const externalEffects = vi.hoisted(() => ({
  calls: [] as string[],
  block(name: string): never {
    this.calls.push(name);
    throw new Error(`Branch route fixture attempted external effect: ${name}`);
  },
}));

vi.mock("../../src/sidecars/reap.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Reaper>();
  return {
    ...actual,
    snapshotProcesses: async (): Promise<Reaper.ProcSnapshot> => ({
      ok: true,
      byPid: new Map(),
      byPgid: new Map(),
    }),
  };
});
vi.mock("../../src/runtime-tmux.js", async (importOriginal) => {
  const actual = await importOriginal<typeof RuntimeTmux>();
  return {
    ...actual,
    listTmuxSessionNames: async () => new Set<string>(),
    readTmuxServerPid: async () => ({ status: "absent" as const }),
    tmuxSessionExists: async () => false,
    getTmuxSessionPresence: async () => ({ present: false, unresponsive: false }),
    getTmuxSessionActivity: async () => null,
    refreshTmuxFleetSnapshot: async () => {},
    getFleetSessionRssBytes: async () => new Map<string, number>(),
    killTmuxSession: async () => externalEffects.block("killTmuxSession"),
    createTmuxSession: async () => externalEffects.block("createTmuxSession"),
    createTmuxCommandSession: async () => externalEffects.block("createTmuxCommandSession"),
    createTmuxSidecarSession: async () => externalEffects.block("createTmuxSidecarSession"),
    sendMessageToTmux: async () => externalEffects.block("sendMessageToTmux"),
  };
});
vi.mock("../../src/sidecars/playwright.js", async (importOriginal) => {
  const actual = await importOriginal<typeof PlaywrightSidecar>();
  return { ...actual, sweepLeakedPlaywright: async () => 0 };
});
vi.mock("../../src/agent-processes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof AgentProcesses>();
  return {
    ...actual,
    listDetachedSessionOwners: async () => ({ status: "ok" as const, sessionIds: [] }),
    terminateAgentProcesses: async () => externalEffects.block("terminateAgentProcesses"),
    terminateDetachedSessionProcesses: async () =>
      externalEffects.block("terminateDetachedSessionProcesses"),
  };
});
vi.mock("../../src/session-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof SessionServiceModule>();
  class BranchRouteSessionService extends actual.SessionService {
    override async recoverManagedAuthorization(): Promise<void> {}
  }
  return { ...actual, SessionService: BranchRouteSessionService };
});

afterEach(() => {
  expect(externalEffects.calls).toEqual([]);
});

it("branch binding: route validates callers and preserves exact branch and checkout strings", async () => {
  const dir = await createTempDir("spur-branch-route-");
  const port = await findFreePort();
  const configPath = join(dir, "spur.yaml");
  await writeFile(
    configPath,
    JSON.stringify({
      server: { host: "127.0.0.1", port },
      dataDir: join(dir, "data"),
      worktreeDir: join(dir, "worktrees"),
      projects: {},
    }),
  );
  const rename = vi
    .spyOn(SessionService.prototype, "renameBranch")
    .mockResolvedValue({ id: "fixture", branch: "feature/after" } as SessionView);
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  const body = { name: "feature/after", project: "fixture", cwdRoot: dir };
  const post = (value: unknown, origin = "cli", caller?: string) =>
    fetch(`http://127.0.0.1:${port}/sessions/fixture/branch/rename`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-spur-origin": origin,
        ...(caller === undefined ? {} : { "x-spur-caller-session": caller }),
      },
      body: JSON.stringify(value),
    });
  try {
    server = await startServer(configPath, { info: () => {}, warn: () => {} });
    for (const origin of ["mcp", "ui", "unknown"])
      expect((await post(body, origin)).status).toBe(403);
    expect((await post(body, "cli", "other")).status).toBe(403);
    expect((await post(body, "cli", "")).status).toBe(403);
    expect((await post(body, "cli", "  ")).status).toBe(403);
    for (const invalid of [
      null,
      {},
      { ...body, name: " " },
      { ...body, project: 1 },
      { ...body, cwdRoot: [] },
      { ...body, cwdRoot: " " },
      { ...body, extra: true },
    ])
      expect((await post(invalid)).status).toBe(400);
    expect(rename).not.toHaveBeenCalled();
    expect((await post(body, "cli", "fixture")).status).toBe(200);
    expect(rename).toHaveBeenLastCalledWith("fixture", body);
    expect((await post(body)).status).toBe(200);
    const exact = { ...body, name: "feature/after\u00a0", cwdRoot: `${dir}\u00a0` };
    expect((await post(exact, "cli", "fixture")).status).toBe(200);
    expect(rename).toHaveBeenLastCalledWith("fixture", exact);
    rename.mockRejectedValueOnce(new SessionResourceNotFoundError("Missing session"));
    expect((await post(body)).status).toBe(404);
    rename.mockRejectedValueOnce(new SessionBranchRenameError("Conflicting checkout", 409));
    expect((await post(body)).status).toBe(409);
  } finally {
    try {
      await server?.stop();
    } finally {
      rename.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  }
});
