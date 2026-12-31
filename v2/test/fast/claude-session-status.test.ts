import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyClaudeSessionStatus,
  readClaudeLaunchRegistration,
  readClaudeSessionStatus,
} from "../../src/claude-session-status.js";

const tempDirs: string[] = [];

async function makeSessionsDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "claude-sessions-"));
  tempDirs.push(dir);
  return dir;
}

async function writeStatus(
  sessionsDir: string,
  name: string,
  record: Record<string, unknown>,
): Promise<void> {
  await writeFile(join(sessionsDir, name), JSON.stringify(record), "utf8");
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("classifyClaudeSessionStatus", () => {
  it("maps observed Claude statuses to Spur session states", () => {
    expect(classifyClaudeSessionStatus("busy")).toBe("working");
    expect(classifyClaudeSessionStatus("idle")).toBe("waiting");
    expect(classifyClaudeSessionStatus("waiting", "permission prompt")).toBe("needs_input");
    expect(classifyClaudeSessionStatus("waiting")).toBe("waiting");
  });

  // Regression (status-verifier shp-a4bc, spur-6cdc): a session sitting idle
  // at a live AskUserQuestion-style decision menu ("Enter to select ·
  // ↑/↓ to navigate · Esc to cancel") reports `waitingFor: "input needed"`
  // in its ~/.claude/sessions/<pid>.json status file even when the matching
  // tool_use was never flushed to the JSONL transcript. This must classify
  // as needs_input, same as a permission prompt.
  it("maps a live decision-menu wait to needs_input", () => {
    expect(classifyClaudeSessionStatus("waiting", "input needed")).toBe("needs_input");
  });

  it("returns null for unknown status details so JSONL can classify", () => {
    expect(classifyClaudeSessionStatus("paused")).toBeNull();
    expect(classifyClaudeSessionStatus("waiting", "tool result")).toBeNull();
  });
});

describe("readClaudeSessionStatus", () => {
  it("keeps the state timestamp separate from a later metadata update", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStatus(sessionsDir, "native.json", {
      cwd: "/tmp/shared",
      status: "busy",
      statusUpdatedAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:05:00.000Z",
    });
    const result = await readClaudeSessionStatus("/tmp/shared", undefined, sessionsDir);
    expect(result?.statusUpdatedMs).toBe(Date.parse("2026-03-18T10:00:00.000Z"));
    expect(result?.updatedMs).toBe(Date.parse("2026-03-18T10:05:00.000Z"));
  });

  it("reads the latest matching status by cwd", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStatus(sessionsDir, "old.json", {
      cwd: "/tmp/spur-worktrees/api/api-1",
      status: "idle",
      updatedAt: "2026-03-18T10:00:00.000Z",
    });
    await writeStatus(sessionsDir, "new.json", {
      cwd: "/tmp/spur-worktrees/api/api-1",
      status: "busy",
      statusUpdated: "2026-03-18T10:05:00.000Z",
    });

    const result = await readClaudeSessionStatus(
      "/tmp/spur-worktrees/api/api-1",
      undefined,
      sessionsDir,
    );

    expect(result).toMatchObject({
      state: "working",
      status: "busy",
      filePath: join(sessionsDir, "new.json"),
      statusUpdatedMs: Date.parse("2026-03-18T10:05:00.000Z"),
    });
  });

  // Regression (status-verifier shp-a4bc, spur-6cdc): reproduces the real
  // session-status record captured from a genuinely idle session parked at
  // a live decision menu, whose transcript JSONL had stopped 35h earlier
  // with no pending tool_use recorded at all. The status file alone must be
  // enough to classify needs_input, independent of the transcript.
  it("classifies a live decision-menu wait as needs_input from the status file alone", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStatus(sessionsDir, "1173289.json", {
      pid: 1173289,
      sessionId: "7927f8b7-0cdb-4127-91f1-e1e72e209262",
      cwd: "/home/alek/.spur/worktrees/sp/spur-5ef1",
      status: "waiting",
      waitingFor: "input needed",
      updatedAt: 1785173876965,
      statusUpdatedAt: 1785173876965,
    });

    const result = await readClaudeSessionStatus(
      "/home/alek/.spur/worktrees/sp/spur-5ef1",
      "7927f8b7-0cdb-4127-91f1-e1e72e209262",
      sessionsDir,
    );

    expect(result).toMatchObject({
      state: "needs_input",
      status: "waiting",
      waitingFor: "input needed",
    });
  });

  it("matches by native session id when cwd differs", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStatus(sessionsDir, "native.json", {
      cwd: "/tmp/other",
      sessionId: "native-session-1",
      status: "waiting",
      waitingFor: "permission prompt",
      statusUpdatedAt: "2026-03-18T10:05:00.000Z",
    });

    const result = await readClaudeSessionStatus(
      "/tmp/spur-worktrees/api/api-1",
      "native-session-1",
      sessionsDir,
    );

    expect(result).toMatchObject({
      state: "needs_input",
      status: "waiting",
      waitingFor: "permission prompt",
      sessionId: "native-session-1",
    });
  });

  it("exposes the status file kind only when present", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStatus(sessionsDir, "a.json", {
      cwd: "/tmp/kind-a",
      pid: 300,
      kind: "interactive",
      status: "idle",
      updatedAt: "2026-03-18T10:00:00.000Z",
    });
    await writeStatus(sessionsDir, "b.json", {
      cwd: "/tmp/kind-b",
      pid: 301,
      status: "idle",
      updatedAt: "2026-03-18T10:00:00.000Z",
    });

    const withKind = await readClaudeSessionStatus("/tmp/kind-a", undefined, sessionsDir);
    const withoutKind = await readClaudeSessionStatus("/tmp/kind-b", undefined, sessionsDir);

    expect(withKind?.kind).toBe("interactive");
    expect(withoutKind).not.toBeNull();
    expect(withoutKind).not.toHaveProperty("kind");
  });

  it("exposes procStart only when it is a string", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStatus(sessionsDir, "a.json", {
      cwd: "/tmp/proc-a",
      pid: 300,
      procStart: "301955434",
      status: "idle",
      updatedAt: "2026-03-18T10:00:00.000Z",
    });
    await writeStatus(sessionsDir, "b.json", {
      cwd: "/tmp/proc-b",
      pid: 301,
      status: "idle",
      updatedAt: "2026-03-18T10:00:00.000Z",
    });

    const withStart = await readClaudeSessionStatus("/tmp/proc-a", undefined, sessionsDir);
    const withoutStart = await readClaudeSessionStatus("/tmp/proc-b", undefined, sessionsDir);

    expect(withStart?.procStart).toBe("301955434");
    expect(withoutStart).not.toBeNull();
    expect(withoutStart).not.toHaveProperty("procStart");
  });

  it("ignores a stranger's status file that shares the workspace when a pane pid is known", async () => {
    const sessionsDir = await makeSessionsDir();
    // Idle process actually in this session's pane.
    await writeStatus(sessionsDir, "mine.json", {
      cwd: "/tmp/shared",
      pid: 200,
      status: "idle",
      updatedAt: "2026-03-18T10:00:00.000Z",
    });
    // Newer file from an unrelated Claude in the same shared workspace, stuck
    // on a permission prompt — the pre-pane behaviour would have picked this.
    await writeStatus(sessionsDir, "stranger.json", {
      cwd: "/tmp/shared",
      pid: 900,
      status: "waiting",
      waitingFor: "permission prompt",
      updatedAt: "2026-03-18T10:05:00.000Z",
    });

    // tmux 50 -> pane 100 -> 200 (mine); 900 is unrelated.
    const readPpid = async (pid: number) =>
      pid === 200 ? 100 : pid === 100 ? 50 : pid === 900 ? 1 : null;

    const result = await readClaudeSessionStatus("/tmp/shared", undefined, sessionsDir, {
      panePid: 100,
      readPpid,
    });

    expect(result).toMatchObject({ state: "waiting", status: "idle", pid: 200, paneOwned: true });
  });

  it("returns null rather than a stranger's file when the pane owns nothing", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStatus(sessionsDir, "stranger.json", {
      cwd: "/tmp/shared",
      pid: 900,
      status: "waiting",
      waitingFor: "permission prompt",
      updatedAt: "2026-03-18T10:05:00.000Z",
    });
    // pane 100 is introspectable (parent 50) but owns no status-file pid.
    const readPpid = async (pid: number) => (pid === 100 ? 50 : pid === 900 ? 1 : null);

    await expect(
      readClaudeSessionStatus("/tmp/shared", undefined, sessionsDir, { panePid: 100, readPpid }),
    ).resolves.toBeNull();
  });

  it("requires exactly one owned interactive registration for an unbound managed Claude", async () => {
    const sessionsDir = await makeSessionsDir();
    const record = { cwd: "/tmp/shared", status: "busy", kind: "interactive" };
    await writeStatus(sessionsDir, "interactive.json", {
      ...record,
      pid: 200,
      status: "idle",
      updatedAt: 1,
    });
    await writeStatus(sessionsDir, "headless.json", {
      ...record,
      pid: 201,
      kind: "headless",
      updatedAt: 2,
    });
    await writeStatus(sessionsDir, "foreign.json", { ...record, pid: 900, updatedAt: 3 });
    const readPpid = async (pid: number) =>
      pid === 100 ? 50 : pid === 900 ? 1 : pid >= 200 && pid <= 202 ? 100 : null;
    const options = { panePid: 100, readPpid, requireUniquePaneInteractive: true } as const;

    await expect(
      readClaudeSessionStatus("/tmp/shared", undefined, sessionsDir, options),
    ).resolves.toMatchObject({ pid: 200, paneOwned: true, state: "waiting" });
    await expect(
      readClaudeSessionStatus("/tmp/shared", undefined, sessionsDir, {
        ...options,
        readPpid: async () => null,
      }),
    ).resolves.toBeNull();

    await writeStatus(sessionsDir, "duplicate.json", { ...record, pid: 202, updatedAt: 4 });
    await expect(
      readClaudeSessionStatus("/tmp/shared", undefined, sessionsDir, options),
    ).resolves.toBeNull();
  });

  it("binds managed status to the interactive id or a proven same-process rotation", async () => {
    const sessionsDir = await makeSessionsDir();
    const fixture = { cwd: "/tmp/shared", pid: 200, procStart: "42", kind: "interactive" };
    await writeStatus(sessionsDir, "native.json", {
      ...fixture,
      sessionId: "bound",
      status: "idle",
      updatedAt: 1,
    });
    await writeStatus(sessionsDir, "headless.json", {
      ...fixture,
      pid: 201,
      sessionId: "bound",
      kind: "headless",
      status: "busy",
      updatedAt: 2,
    });
    await writeStatus(sessionsDir, "child.json", {
      ...fixture,
      pid: 202,
      sessionId: "child",
      status: "busy",
      updatedAt: 3,
    });
    await writeStatus(sessionsDir, "foreign.json", {
      ...fixture,
      pid: 900,
      sessionId: "bound",
      status: "busy",
      updatedAt: 4,
    });
    const readPpid = async (pid: number) =>
      pid === 100 ? 50 : pid === 900 ? 1 : pid >= 200 && pid <= 202 ? 100 : null;
    const options = {
      panePid: 100,
      readPpid,
      boundInteractive: {
        canRotate: (owner: { pid: number; procStart?: string }) =>
          owner.pid === fixture.pid && owner.procStart === fixture.procStart,
      },
    };
    const read = () => readClaudeSessionStatus("/tmp/shared", "bound", sessionsDir, options);
    await expect(read()).resolves.toMatchObject({ state: "waiting", pid: 200, sessionId: "bound" });

    await rm(join(sessionsDir, "foreign.json"));
    await expect(
      readClaudeSessionStatus("/tmp/shared", "bound", sessionsDir, {
        ...options,
        readPpid: async () => null,
      }),
    ).resolves.toMatchObject({ state: "waiting", sessionId: "bound" });
    const rotated = { ...fixture, sessionId: "rotated", status: "idle", updatedAt: 5 };
    await writeStatus(sessionsDir, "native.json", { ...rotated, procStart: "43" });
    await expect(read()).resolves.toBeNull();
    await writeStatus(sessionsDir, "native.json", { ...rotated, pid: 201 });
    await expect(read()).resolves.toBeNull();
    await writeStatus(sessionsDir, "native.json", rotated);
    await expect(read()).resolves.toMatchObject({ sessionId: "rotated", paneOwned: true });
    await expect(
      readClaudeSessionStatus("/tmp/shared", "bound", sessionsDir, {
        ...options,
        readPpid: async () => null,
      }),
    ).resolves.toBeNull();
  });

  it("keeps a pid-less own status file as fallback while still dropping a confirmed stranger", async () => {
    const sessionsDir = await makeSessionsDir();
    // Own status file written without a pid (older/alternate writer).
    await writeStatus(sessionsDir, "mine.json", {
      cwd: "/tmp/shared",
      status: "idle",
      updatedAt: "2026-03-18T10:00:00.000Z",
    });
    // Newer stranger stuck on a permission prompt in the same shared workspace.
    await writeStatus(sessionsDir, "stranger.json", {
      cwd: "/tmp/shared",
      pid: 900,
      status: "waiting",
      waitingFor: "permission prompt",
      updatedAt: "2026-03-18T10:05:00.000Z",
    });
    // pane 100 introspectable (parent 50); 900 resolves to root -> foreign.
    const readPpid = async (pid: number) => (pid === 100 ? 50 : pid === 900 ? 1 : null);

    const result = await readClaudeSessionStatus("/tmp/shared", undefined, sessionsDir, {
      panePid: 100,
      readPpid,
    });

    expect(result).toMatchObject({ state: "waiting", status: "idle" });
    expect(result?.paneOwned).toBeUndefined();
    expect(result?.statusUpdatedMs).toBeUndefined();
  });

  it("keeps an own status file whose process just exited (unresolvable) over a confirmed stranger", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStatus(sessionsDir, "mine.json", {
      cwd: "/tmp/shared",
      pid: 200,
      status: "idle",
      updatedAt: "2026-03-18T10:05:00.000Z",
    });
    await writeStatus(sessionsDir, "stranger.json", {
      cwd: "/tmp/shared",
      pid: 900,
      status: "waiting",
      waitingFor: "permission prompt",
      updatedAt: "2026-03-18T10:00:00.000Z",
    });
    // pane 100 introspectable; own pid 200 unresolvable (process exited) ->
    // unknown; stranger 900 -> foreign.
    const readPpid = async (pid: number) => (pid === 100 ? 50 : pid === 900 ? 1 : null);

    const result = await readClaudeSessionStatus("/tmp/shared", undefined, sessionsDir, {
      panePid: 100,
      readPpid,
    });

    expect(result).toMatchObject({ state: "waiting", status: "idle", pid: 200 });
    expect(result?.paneOwned).toBeUndefined();
  });

  it("falls back to weaker keys when process ancestry is unreadable", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStatus(sessionsDir, "only.json", {
      cwd: "/tmp/shared",
      pid: 900,
      status: "busy",
      updatedAt: "2026-03-18T10:05:00.000Z",
    });
    // procfs unreadable for every pid (e.g. non-Linux host).
    const readPpid = async () => null;

    const result = await readClaudeSessionStatus("/tmp/shared", undefined, sessionsDir, {
      panePid: 100,
      readPpid,
    });

    expect(result).toMatchObject({ state: "working", status: "busy" });
    expect(result?.paneOwned).toBeUndefined();
  });

  it("returns null for malformed JSON, non-matching sessions, and unknown status values", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeFile(join(sessionsDir, "bad.json"), "{", "utf8");
    await writeStatus(sessionsDir, "other.json", {
      cwd: "/tmp/other",
      status: "busy",
      updatedAt: "2026-03-18T10:00:00.000Z",
    });
    await writeStatus(sessionsDir, "unknown.json", {
      cwd: "/tmp/spur-worktrees/api/api-1",
      status: "waiting",
      waitingFor: "network",
      updatedAt: "2026-03-18T10:01:00.000Z",
    });

    await expect(
      readClaudeSessionStatus("/tmp/spur-worktrees/api/api-1", undefined, sessionsDir),
    ).resolves.toBeNull();
  });
});

describe("readClaudeLaunchRegistration", () => {
  const registration = (sessionsDir: string) => ({ sessionsDir, sessionId: "sid-1" });
  const record = (overrides: Record<string, unknown> = {}) => ({
    pid: process.pid,
    sessionId: "sid-1",
    kind: "interactive",
    status: "idle",
    cwd: "/wt",
    ...overrides,
  });

  it("is true for an owned interactive registration of the launch session id", async () => {
    const dir = await makeSessionsDir();
    await writeStatus(dir, `${process.pid}.json`, record());
    await expect(readClaudeLaunchRegistration(registration(dir), process.pid)).resolves.toBe(true);
  });

  it("is false for a missing dir, another session id, a non-interactive kind, keys and junk", async () => {
    const dir = await makeSessionsDir();
    await expect(
      readClaudeLaunchRegistration(registration(join(dir, "nope")), process.pid),
    ).resolves.toBe(false);
    await writeStatus(dir, "1.json", record({ sessionId: "other" }));
    await writeStatus(dir, "2.json", record({ kind: "sdk" }));
    await writeStatus(dir, "3.json", { pid: process.pid, sessionId: "sid-1", status: "idle" });
    await writeStatus(dir, `${process.pid}.abc.key`, record());
    await writeFile(join(dir, "4.json"), "{not json", "utf8");
    await expect(readClaudeLaunchRegistration(registration(dir), process.pid)).resolves.toBe(false);
  });

  it("rejects a dead-pid leftover of the same session id when ancestry is readable", async () => {
    const dir = await makeSessionsDir();
    await writeStatus(dir, "999999.json", record({ pid: 999999 }));
    // pane 500 readable (parent 1); leftover pid 999999 unreadable -> unknown.
    const readPpid = async (pid: number): Promise<number | null> => (pid === 500 ? 1 : null);
    await expect(readClaudeLaunchRegistration(registration(dir), 500, readPpid)).resolves.toBe(
      false,
    );
  });

  it("accepts the leftover id match when ancestry is unreadable or the pane pid is null", async () => {
    const dir = await makeSessionsDir();
    await writeStatus(dir, "999999.json", record({ pid: 999999 }));
    const blind = async (): Promise<number | null> => null;
    await expect(readClaudeLaunchRegistration(registration(dir), 500, blind)).resolves.toBe(true);
    await expect(readClaudeLaunchRegistration(registration(dir), null)).resolves.toBe(true);
  });

  it("accepts a registration whose pid descends from the pane pid", async () => {
    const dir = await makeSessionsDir();
    await writeStatus(dir, "700.json", record({ pid: 700 }));
    const tree: Record<number, number> = { 500: 1, 700: 600, 600: 500 };
    const readPpid = async (pid: number): Promise<number | null> => tree[pid] ?? null;
    await expect(readClaudeLaunchRegistration(registration(dir), 500, readPpid)).resolves.toBe(
      true,
    );
  });
});
