import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureSessionSlotTool,
  SLOT_TOOL_NAME,
  AGENT_STATE_TOOL_NAME,
  applySlotsUpdate,
  applySlotsUpdateWithResult,
  applyNormalizedSlotsUpdate,
  MANUAL_TITLE_LOCK_MESSAGE,
  normalizeSlotsUpdate,
  listSessionSlotToolDirs,
  removeSessionSlotTool,
  sessionSlotToolPrunable,
  withSessionSlotInstructions,
  SNAPSHOT_TOOL_NAME,
  TODO_TOOL_NAME,
  TASK_STATUS_TOOL_NAME,
} from "../../src/session-slots.js";
import { SELF_DESTRUCT_TOOL_NAME } from "../../src/self-destruct.js";
import { shellEscape } from "../../src/agents/shell-escape.js";
import {
  DEFAULT_DAILY_WAKE_MESSAGE,
  DEFAULT_INTERVAL_WAKE_MESSAGE,
  DEFAULT_WAKE_MESSAGE,
  formatDailyWakeMessage,
  formatIntervalWakeMessage,
} from "../../src/wake-schedule.js";
import {
  SNAPSHOT_HOOK_TOOL_NAME,
  SNAPSHOT_HOOK_TURN_FILE,
  snapshotRequestMessage,
} from "../../src/snapshots.js";
import { createTempDir, findFreePort } from "../helpers/common.js";

const tempDirs: string[] = [];
const PARAM_EXPANSION_OPEN = "$" + "{";

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// Dir with only bash and dirname symlinked (what the wrapper needs), plus an optional fake real git.
const makeToolStub = async (withGit: boolean): Promise<string> => {
  const dir = await createTempDir("spur-slots-stub-");
  tempDirs.push(dir);
  const resolved = execFileSync("bash", ["-c", "command -v bash dirname"], {
    encoding: "utf8",
  })
    .trim()
    .split("\n");
  for (const target of resolved) {
    symlinkSync(target, join(dir, basename(target)));
  }
  if (withGit) {
    writeFileSync(join(dir, "git"), `#!/usr/bin/env bash\necho "git version fake-real"\n`, {
      encoding: "utf8",
      mode: 0o755,
    });
  }
  return dir;
};

describe("session slots", () => {
  it("normalizes and merges title and named links", () => {
    const updated = applySlotsUpdate(
      {
        title: "Current task",
        links: [{ label: "tracker", url: "https://tracker.example.com/TASK-1" }],
      },
      {
        links: [
          { label: "PR", url: "https://github.com/org/repo/pull/42" },
          { label: "tracker", url: "https://tracker.example.com/TASK-2" },
        ],
      },
    );

    expect(updated).toEqual({
      title: "Current task",
      links: [
        { label: "tracker", url: "https://tracker.example.com/TASK-2" },
        { label: "pr", url: "https://github.com/org/repo/pull/42" },
      ],
    });
  });

  it("normalizes legacy PR aliases to pr", () => {
    expect(
      normalizeSlotsUpdate({
        links: [{ label: "github_pr", url: "https://github.com/org/repo/pull/9" }],
      }),
    ).toEqual({
      clearTitle: false,
      source: "agent",
      links: [{ label: "pr", url: "https://github.com/org/repo/pull/9" }],
      unlinkLabels: [],
      tags: [],
      untags: [],
    });
  });

  it("removes title and links when explicitly cleared, recording the clearing source", () => {
    const updated = applySlotsUpdate(
      {
        title: "Current task",
        links: [{ label: "tracker", url: "https://tracker.example.com/TASK-1" }],
      },
      {
        clearTitle: true,
        unlinkLabels: ["tracker"],
      },
    );

    expect(updated).toEqual({ titleSource: "agent", links: [] });
  });

  it("rejects invalid link labels and empty updates", () => {
    expect(() =>
      normalizeSlotsUpdate({
        links: [{ label: "bad label", url: "https://example.com" }],
      }),
    ).toThrow("slot link labels must match");

    expect(() => normalizeSlotsUpdate({})).toThrow("slot update requires at least one change");
  });

  it("sets title once when no current title exists", () => {
    const updated = applySlotsUpdate(undefined, { title: "T", setTitleIfAbsent: true });
    expect(updated?.title).toBe("T");
  });

  it("preserves existing title when setTitleIfAbsent is true", () => {
    const updated = applySlotsUpdate(
      { title: "Old", links: [] },
      { title: "New", setTitleIfAbsent: true },
    );
    expect(updated?.title).toBe("Old");
  });

  it("overwrites title without setTitleIfAbsent", () => {
    const updated = applySlotsUpdate({ title: "Old", links: [] }, { title: "New" });
    expect(updated).toMatchObject({ title: "New", titleSource: "agent" });
  });

  it("manual title updates lock title and can overwrite a locked manual title", () => {
    const first = applySlotsUpdate(undefined, { title: "Manual title", source: "manual" });
    expect(first).toEqual({
      title: "Manual title",
      titleSource: "manual",
      links: [],
    });

    const second = applySlotsUpdate(first, { title: "Manual title revised", source: "manual" });
    expect(second).toEqual({
      title: "Manual title revised",
      titleSource: "manual",
      links: [],
    });
  });

  it("manual title clear keeps an empty locked slot", () => {
    const updated = applySlotsUpdate(
      {
        title: "Manual title",
        titleSource: "manual",
        links: [],
      },
      { clearTitle: true, source: "manual" },
    );

    expect(updated).toEqual({
      titleSource: "manual",
      links: [],
    });
  });

  it("agent clear keeps titleSource agent", () => {
    const updated = applySlotsUpdate(
      {
        title: "Agent title",
        titleSource: "agent",
        links: [],
      },
      { clearTitle: true },
    );

    expect(updated).toEqual({
      titleSource: "agent",
      links: [],
    });
  });

  it("blocks default agent title edits on manually locked titles while applying links", () => {
    const applied = applySlotsUpdateWithResult(
      {
        title: "Manual title",
        titleSource: "manual",
        links: [{ label: "tracker", url: "https://tracker.example.com/TASK-1" }],
      },
      {
        title: "Agent title",
        links: [{ label: "pr", url: "https://github.com/org/repo/pull/10" }],
      },
    );

    expect(applied.result).toEqual({
      titleResult: "blocked",
      message: MANUAL_TITLE_LOCK_MESSAGE,
    });
    expect(applied.slots).toEqual({
      title: "Manual title",
      titleSource: "manual",
      links: [
        { label: "tracker", url: "https://tracker.example.com/TASK-1" },
        { label: "pr", url: "https://github.com/org/repo/pull/10" },
      ],
    });
  });

  it("blocks title-if-absent and clear-title on manually locked titles", () => {
    const current = {
      title: "Manual title",
      titleSource: "manual" as const,
      links: [],
    };

    expect(
      applySlotsUpdateWithResult(current, {
        title: "Agent title",
        setTitleIfAbsent: true,
      }).result,
    ).toEqual({ titleResult: "blocked", message: MANUAL_TITLE_LOCK_MESSAGE });
    expect(applySlotsUpdateWithResult(current, { clearTitle: true }).result).toEqual({
      titleResult: "blocked",
      message: MANUAL_TITLE_LOCK_MESSAGE,
    });
  });

  it("treats empty current title as absent for setTitleIfAbsent", () => {
    const updated = applySlotsUpdate(
      { title: "", links: [] },
      { title: "First", setTitleIfAbsent: true },
    );
    expect(updated?.title).toBe("First");
  });

  it("rejects setTitleIfAbsent without a title", () => {
    expect(() => normalizeSlotsUpdate({ setTitleIfAbsent: true })).toThrow(
      "setTitleIfAbsent requires a title",
    );
  });

  it("setTitleIfAbsent is a once-only initializer, even after a clear leaves no title", () => {
    const cleared = { titleSource: "agent" as const, links: [] };
    const updated = applySlotsUpdate(cleared, { title: "Second", setTitleIfAbsent: true });
    expect(updated).toEqual({ titleSource: "agent", links: [] });
  });

  it("applyNormalizedSlotsUpdate does not re-validate", () => {
    const applied = applyNormalizedSlotsUpdate(undefined, {
      title: "Not a valid raw label but pre-normalized already",
      clearTitle: false,
      source: "manual",
      links: [{ label: "not valid raw", url: "https://example.com" }],
      unlinkLabels: [],
      tags: [],
      untags: [],
    });
    expect(applied.slots).toEqual({
      title: "Not a valid raw label but pre-normalized already",
      titleSource: "manual",
      links: [{ label: "not valid raw", url: "https://example.com" }],
    });
  });

  it("injects helper instructions only once", () => {
    const prompt = withSessionSlotInstructions("Fix the build");
    expect(prompt).toContain(SLOT_TOOL_NAME);
    expect(prompt).toContain("Suggest a session title once at task start");
    expect(prompt).toContain("--title-if-absent");
    expect(prompt).toContain("describe the whole task end-to-end");
    expect(prompt).toContain("do not attempt title edits again");
    expect(prompt).toContain("--link pr=https://...");
    expect(prompt).toContain("Use `spur service logs` to inspect service and sidecar logs");
    expect(prompt).toContain("spur agent-issue log");
    expect(prompt).toContain("SPUR_STATUS_COMMAND");
    expect(prompt).toContain('"$SPUR_STATUS_COMMAND" completed --revision <retained-revision>');
    expect(prompt).toContain("Waiting for automation or CI stays waiting.");
    expect(prompt).toContain(
      "explain what blocks progress and ask for the specific answer or decision needed",
    );
    expect(prompt).toContain(
      '"$SPUR_STATUS_COMMAND" needs_input --revision <retained-revision> --question "Deployment needs your approval. Deploy to production now?" --option "Yes=deploy"',
    );
    expect(prompt).toContain("--request-interface-approval <manifest.json>");
    expect(prompt).toContain(
      "Put every open question in one request (repeat --question). Never use native question tools such as Claude AskUserQuestion or Codex request_user_input; use $SPUR_STATUS_COMMAND needs_input.",
    );
    expect(prompt).toContain(
      "Each --option, --option-desc, --multi and --image binds to the preceding --question. The answers arrive together as one user message after the last.",
    );
    expect(withSessionSlotInstructions(prompt)).toBe(prompt);
  });

  it("injects task status guidance when the prompt already mentions its command", () => {
    const prompt = withSessionSlotInstructions('Ask questions with "$SPUR_STATUS_COMMAND".');
    expect(prompt).toContain("explain what blocks progress and ask for the specific answer");
    expect(withSessionSlotInstructions(prompt)).toBe(prompt);
  });

  it("generates a session-bound task-status helper without changing hook tools", async () => {
    const dataDir = await createTempDir("spur-task-status-tool-");
    tempDirs.push(dataDir);
    ensureSessionSlotTool({
      dataDir,
      sessionId: "api-1",
      configPath: "/tmp/config.yaml",
      agent: "codex",
    });
    const helper = readFileSync(
      join(dataDir, "session-tools", "api-1", TASK_STATUS_TOOL_NAME),
      "utf8",
    );
    expect(helper).toContain("task-status --session 'api-1' \"$@\"");
    expect(helper).not.toContain("session-agent-state");
    expect(withSessionSlotInstructions("Already has SPUR_SLOT_COMMAND")).toContain(
      "SPUR_STATUS_COMMAND",
    );
  });

  it("still injects helper instructions when the prompt asks for a tag by name without naming the CLI", () => {
    const prompt = withSessionSlotInstructions(
      "Run /code-review {{url}}.\nApply the `review` tag to this session.",
      [{ name: "review", description: "Reviewing a PR", color: "hsl(210 62% 64%)" }],
    );
    expect(prompt).toContain(SLOT_TOOL_NAME);
    expect(prompt).toContain("Task tags:");
    expect(prompt).toContain("`review` — Reviewing a PR");
  });

  it("lists available tags in helper instructions when a catalog is provided", () => {
    const prompt = withSessionSlotInstructions("Fix the build", [
      { name: "bug", description: "Fixing a defect", color: "hsl(0 62% 64%)" },
      { name: "docs", description: "Documentation only", color: "hsl(120 62% 64%)" },
    ]);
    expect(prompt).toContain("Task tags:");
    expect(prompt).toContain("Apply a tag only on a clear description match");
    expect(prompt).toContain("apply none");
    expect(prompt).toContain('"$SPUR_SLOT_COMMAND" --tag <name>');
    expect(prompt).toContain('"$SPUR_SLOT_COMMAND" --list-tags');
    expect(prompt).toContain("`bug` — Fixing a defect");
    expect(prompt).toContain("`docs` — Documentation only");
  });

  it("omits the tag block when no catalog is configured", () => {
    expect(withSessionSlotInstructions("Fix the build")).not.toContain("Task tags:");
  });

  it("normalizes tag names and rejects invalid ones", () => {
    expect(normalizeSlotsUpdate({ tags: ["Bug", " docs "], untags: ["OLD"] })).toMatchObject({
      tags: ["bug", "docs"],
      untags: ["old"],
    });
    expect(() => normalizeSlotsUpdate({ tags: ["not a tag"] })).toThrow("tag names must match");
  });

  it("adds, removes, and de-duplicates tags while preserving existing ones", () => {
    const added = applySlotsUpdate({ links: [], tags: ["bug"] }, { tags: ["bug", "docs"] });
    expect(added?.tags).toEqual(["bug", "docs"]);

    const removed = applySlotsUpdate({ links: [], tags: ["bug", "docs"] }, { untags: ["bug"] });
    expect(removed?.tags).toEqual(["docs"]);

    const preserved = applySlotsUpdate({ links: [], tags: ["bug"] }, { title: "Renamed task" });
    expect(preserved?.tags).toEqual(["bug"]);
  });

  it("drops slots when the last tag is removed and nothing else remains", () => {
    expect(applySlotsUpdate({ links: [], tags: ["bug"] }, { untags: ["bug"] })).toBeUndefined();
  });

  it("writes the spur wrapper alongside slot helpers", async () => {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);

    const toolDir = ensureSessionSlotTool({
      dataDir,
      sessionId: "api-1",
      configPath: "/tmp/spur.yaml",
    });

    const wrapper = readFileSync(join(toolDir, "spur"), "utf8");
    expect(wrapper).toContain("--config '/tmp/spur.yaml'");
    expect(wrapper).toContain('"$@"');
    expect(readFileSync(join(toolDir, SLOT_TOOL_NAME), "utf8")).toContain(
      'exec "$SCRIPT_DIR/spur" slots --session \'api-1\' "$@"',
    );
    expect(readFileSync(join(toolDir, SELF_DESTRUCT_TOOL_NAME), "utf8")).toContain(
      "exec \"$SCRIPT_DIR/spur\" self-destruct 'api-1' --json",
    );
    const todoWrapper = readFileSync(join(toolDir, TODO_TOOL_NAME), "utf8");
    expect(todoWrapper).toContain('exec "$SCRIPT_DIR/spur" todo "$@" --session \'api-1\'');
    expect(todoWrapper).not.toContain("delete");
  });

  it("routes the snapshot helper to spur snapshot <action> <id> and rejects other actions", async () => {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);
    const toolDir = ensureSessionSlotTool({
      dataDir,
      sessionId: "api-1",
      configPath: "/tmp/spur.yaml",
    });
    const wrapper = join(toolDir, SNAPSHOT_TOOL_NAME);
    expect(readFileSync(wrapper, "utf8")).toContain(
      'exec "$SCRIPT_DIR/spur" snapshot "$action" \'api-1\' "$@"',
    );
    // Fake spur in place of the generated wrapper captures argv.
    writeFileSync(join(toolDir, "spur"), '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n', {
      mode: 0o755,
    });
    expect(
      execFileSync(wrapper, ["write", "--file", "-"], { encoding: "utf8" }).trim().split("\n"),
    ).toEqual(["snapshot", "write", "api-1", "--file", "-"]);
    const bad = spawnSync(wrapper, ["delete"], { encoding: "utf8" });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("Usage: spur-snapshot");
  });

  it("self-destruct helper takes no arguments and never forwards --help", async () => {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);
    const toolDir = ensureSessionSlotTool({
      dataDir,
      sessionId: "api-1",
      configPath: "/tmp/spur.yaml",
    });
    const wrapper = join(toolDir, SELF_DESTRUCT_TOOL_NAME);
    writeFileSync(join(toolDir, "spur"), '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n', {
      mode: 0o755,
    });
    for (const flag of ["--help", "-h"]) {
      const help = spawnSync(wrapper, [flag], { encoding: "utf8" });
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("Usage: spur-self-destruct");
      expect(help.stdout).not.toContain("self-destruct\napi-1");
    }
    for (const bad of [["--force"], ["extra"], ["--help", "extra"]]) {
      const res = spawnSync(wrapper, bad, { encoding: "utf8" });
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("Usage: spur-self-destruct");
      expect(res.stdout).toBe("");
    }
    expect(execFileSync(wrapper, [], { encoding: "utf8" }).trim().split("\n")).toEqual([
      "self-destruct",
      "api-1",
      "--json",
    ]);
  });

  it("rewrites tool wrappers atomically via rename", async () => {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);
    const args = {
      dataDir,
      sessionId: "api-atomic",
      configPath: "/tmp/spur-old.yaml",
      projectId: "api",
      branchNamingRegex: "^feature/[a-z]+$",
    };
    const toolDir = ensureSessionSlotTool(args);
    const names = readdirSync(toolDir).sort();
    const before = names.map((name) => {
      const path = join(toolDir, name);
      return {
        name,
        ino: statSync(path).ino,
        content: readFileSync(path, "utf8"),
        fd: openSync(path, "r"),
      };
    });

    try {
      const previousUmask = process.umask(0o077);
      try {
        ensureSessionSlotTool({ ...args, configPath: "/tmp/spur-new.yaml" });
      } finally {
        process.umask(previousUmask);
      }

      for (const { name, ino, content, fd } of before) {
        const path = join(toolDir, name);
        expect(statSync(path).ino).not.toBe(ino);
        expect(statSync(path).mode & 0o777).toBe(0o755);
        expect(readFileSync(fd, "utf8")).toBe(content);
      }
      expect(readFileSync(join(toolDir, "spur"), "utf8")).toContain("/tmp/spur-new.yaml");
      expect(readdirSync(toolDir).sort()).toEqual(names);
    } finally {
      for (const { fd } of before) {
        closeSync(fd);
      }
    }
  });

  it("removes the temp file and rethrows when the rename fails", async () => {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);
    const args = { dataDir, sessionId: "api-rename-fail", configPath: "/tmp/spur.yaml" };
    const toolDir = ensureSessionSlotTool(args);
    rmSync(join(toolDir, TODO_TOOL_NAME));
    mkdirSync(join(toolDir, TODO_TOOL_NAME));

    expect(() => ensureSessionSlotTool(args)).toThrow();
    expect(readdirSync(toolDir).filter((name) => name.includes(".tmp."))).toEqual([]);
  });

  it("writes branch helpers when branch naming is configured", async () => {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);

    const toolDir = ensureSessionSlotTool({
      dataDir,
      sessionId: "api-branch",
      configPath: "/tmp/spur.yaml",
      projectId: "api",
      branchNamingRegex: "^feature/[a-z]+$",
    });

    expect(readFileSync(join(toolDir, "spur-branch"), "utf8")).toContain(
      'exec "$SCRIPT_DIR/spur" branch "$action" --project \'api\' "$@"',
    );
    const gitWrapper = readFileSync(join(toolDir, "git"), "utf8");
    expect(gitWrapper).toContain('if [[ "$git_command" == "push" ]]');
    expect(gitWrapper).toContain('"$SCRIPT_DIR/spur-branch" check "$branch"');
  });

  it("branch binding: helper pins rename session and refuses flag overrides", async () => {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);
    const toolDir = ensureSessionSlotTool({
      dataDir,
      sessionId: "own's-session",
      configPath: "/tmp/spur.yaml",
      projectId: "own's-project",
      branchNamingRegex: ".*",
    });
    writeFileSync(join(toolDir, "spur"), '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n', {
      mode: 0o755,
    });
    const helper = join(toolDir, "spur-branch");
    expect(
      execFileSync(helper, ["rename", "feature/after"], { encoding: "utf8" }).trim().split("\n"),
    ).toEqual([
      "branch",
      "rename",
      "--project",
      "own's-project",
      "--session",
      "own's-session",
      "--",
      "feature/after",
    ]);
    for (const args of [
      ["rename", "feature/after", "--session", "other"],
      ["rename", "feature/after", "--project", "other"],
      ["rename"],
    ])
      expect(spawnSync(helper, args).status).toBe(2);
    expect(
      execFileSync(helper, ["check", "feature/after"], { encoding: "utf8" }).trim().split("\n"),
    ).toEqual(["branch", "check", "--project", "own's-project", "feature/after"]);
  });

  it("writes spur-sidecar wrapper directly to the parent CLI", async () => {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);

    const toolDir = ensureSessionSlotTool({
      dataDir,
      sessionId: "api-2",
      configPath: "/tmp/spur.yaml",
    });

    const sidecar = readFileSync(join(toolDir, "spur-sidecar"), "utf8");
    expect(sidecar).toContain(
      "--config '/tmp/spur.yaml' sidecar \"$action\" --session 'api-2' \"$@\"",
    );
    expect(sidecar).not.toContain("SCRIPT_DIR");
    expect(sidecar).not.toContain('"$SCRIPT_DIR/spur"');
    expect(sidecar).toContain('action="start"');
    expect(sidecar).toContain(
      `if [[ "${PARAM_EXPANSION_OPEN}1-}" == "start" || "${PARAM_EXPANSION_OPEN}1-}" == "stop" || "${PARAM_EXPANSION_OPEN}1-}" == "ports" ]]`,
    );
  });

  it("forwards the ports action through to the CLI's sidecar group", async () => {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);

    const toolDir = ensureSessionSlotTool({
      dataDir,
      sessionId: "api-2",
      configPath: "/tmp/spur.yaml",
      installLockPath: join(dataDir, "install-and-restart.lock"),
    });

    const out = execFileSync(join(toolDir, "spur-sidecar"), ["ports", "--help"], {
      encoding: "utf8",
    });

    expect(out).toContain("Print this session's reserved sidecar ports.");
    expect(out).not.toContain("--clear-port");
  });

  describe("install lock wait", () => {
    const waitFor = async (check: () => boolean, what: string): Promise<void> => {
      const deadline = Date.now() + 10_000;
      while (!check()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const childComms = (pid: number): string[] => {
      let children: string;
      try {
        children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8");
      } catch {
        return [];
      }
      return children
        .split(/\s+/)
        .filter(Boolean)
        .map((child) => {
          try {
            return readFileSync(`/proc/${child}/comm`, "utf8").trim();
          } catch {
            return "";
          }
        });
    };
    // Exclusive holder that keeps the lock until the go file exists.
    const holdExclusive = async (lock: string, go: string): Promise<ChildProcess> => {
      const holder = spawn(
        "flock",
        ["-x", lock, "bash", "-c", `until [ -e ${JSON.stringify(go)} ]; do sleep 0.05; done`],
        { stdio: "ignore" },
      );
      await waitFor(
        () => spawnSync("flock", ["-n", lock, "true"]).status !== 0,
        "holder to own the lock",
      );
      return holder;
    };
    // flock exits only after its bash child sees the go file, so exit means no loop is left behind.
    const releaseHolder = async (holder: ChildProcess, go: string): Promise<void> => {
      writeFileSync(go, "");
      await waitFor(() => holder.exitCode !== null || holder.signalCode !== null, "holder exit");
    };
    const setup = async (): Promise<{ toolDir: string; lock: string; go: string }> => {
      const dataDir = await createTempDir("spur-slots-lock-");
      tempDirs.push(dataDir);
      const lock = join(dataDir, "install-and-restart.lock");
      writeFileSync(lock, "");
      const toolDir = ensureSessionSlotTool({
        dataDir,
        sessionId: "api-lock",
        configPath: join(dataDir, "spur.yaml"),
        installLockPath: lock,
      });
      return { toolDir, lock, go: join(dataDir, "go") };
    };

    it("blocks the spur wrapper while an exclusive holder owns the lock", async () => {
      const { toolDir, lock, go } = await setup();
      const holder = await holdExclusive(lock, go);
      const wrapper = spawn(join(toolDir, "spur"), ["--version"], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      try {
        let stdout = "";
        wrapper.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        const exited = new Promise<number | null>((resolve) => wrapper.on("exit", resolve));
        let early: number | null | undefined;
        void exited.then((code) => {
          early = code;
        });
        await waitFor(
          () => early !== undefined || childComms(wrapper.pid ?? 0).includes("flock"),
          "wrapper to wait on flock",
        );
        expect(early).toBeUndefined();

        writeFileSync(go, "");
        expect(await exited).toBe(0);
        expect(stdout.trim()).not.toBe("");
      } finally {
        wrapper.kill();
        await releaseHolder(holder, go);
      }
    });

    it("does not create the lock file when absent", async () => {
      const dataDir = await createTempDir("spur-slots-lock-");
      tempDirs.push(dataDir);
      const lock = join(dataDir, "install-and-restart.lock");
      const toolDir = ensureSessionSlotTool({
        dataDir,
        sessionId: "api-lock",
        configPath: join(dataDir, "spur.yaml"),
        installLockPath: lock,
      });

      const result = spawnSync(join(toolDir, "spur"), ["--version"], { timeout: 10_000 });

      expect(result.status).toBe(0);
      expect(existsSync(lock)).toBe(false);
    });

    it("runs at once without flock on PATH while the lock is held", async () => {
      const { toolDir, lock, go } = await setup();
      const holder = await holdExclusive(lock, go);
      try {
        const stub = await makeToolStub(false);

        const result = spawnSync(join(toolDir, "spur"), ["--version"], {
          timeout: 10_000,
          env: { ...process.env, PATH: stub },
        });

        expect(result.status).toBe(0);
      } finally {
        await releaseHolder(holder, go);
      }
    });

    it("bakes the wait into spur and spur-sidecar with the default lock path", async () => {
      const dataDir = await createTempDir("spur-slots-lock-");
      tempDirs.push(dataDir);
      const injected = ensureSessionSlotTool({
        dataDir,
        sessionId: "api-lock",
        configPath: "/tmp/spur.yaml",
        installLockPath: "/tmp/x/install-and-restart.lock",
      });
      const baked = (path: string): string =>
        `if [[ -e '${path}' ]] && command -v flock >/dev/null 2>&1; then flock -s -w 90 '${path}' true 2>/dev/null || true; fi`;

      for (const name of ["spur", "spur-sidecar"]) {
        expect(readFileSync(join(injected, name), "utf8")).toContain(
          baked("/tmp/x/install-and-restart.lock"),
        );
      }

      const defaulted = ensureSessionSlotTool({
        dataDir,
        sessionId: "api-lock-default",
        configPath: "/tmp/spur.yaml",
      });
      const defaultPath = join(homedir(), ".spur", "install-and-restart.lock");
      for (const name of ["spur", "spur-sidecar"]) {
        expect(readFileSync(join(defaulted, name), "utf8")).toContain(baked(defaultPath));
      }
    });
  });

  it("blocks git push with global options when the current branch is invalid", async () => {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);
    const fakeBinDir = join(dataDir, "fake-bin");
    mkdirSync(fakeBinDir);

    const toolDir = ensureSessionSlotTool({
      dataDir,
      sessionId: "api-branch",
      configPath: "/tmp/spur.yaml",
      projectId: "api",
      branchNamingRegex: "^feature/[a-z]+$",
    });
    const capturedArgsPath = join(dataDir, "git-args.txt");
    writeFileSync(
      join(fakeBinDir, "git"),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == "-C /repo branch --show-current" ]]; then
  echo "bad-name"
  exit 0
fi
printf '%s\\n' "$@" > ${JSON.stringify(capturedArgsPath)}
`,
      { encoding: "utf8", mode: 0o755 },
    );
    writeFileSync(
      join(toolDir, "spur-branch"),
      `#!/usr/bin/env bash
set -euo pipefail
exit 42
`,
      { encoding: "utf8", mode: 0o755 },
    );

    expect(() =>
      execFileSync(join(toolDir, "git"), ["-C", "/repo", "push"], {
        env: { ...process.env, PATH: `${toolDir}:${fakeBinDir}:${process.env["PATH"] ?? ""}` },
      }),
    ).toThrow();
    expect(() => readFileSync(capturedArgsPath, "utf8")).toThrow();
  });

  describe("git wrapper nested resolution", () => {
    const makeWrapper = async (sessionId: string): Promise<string> => {
      const dataDir = await createTempDir("spur-slots-fast-");
      tempDirs.push(dataDir);
      return ensureSessionSlotTool({
        dataDir,
        sessionId,
        configPath: "/tmp/spur.yaml",
        projectId: "api",
        branchNamingRegex: "^feature/[a-z]+$",
      });
    };
    const runGit = (inner: string, pathValue: string) =>
      spawnSync(join(inner, "git"), ["--version"], {
        encoding: "utf8",
        timeout: 5000,
        env: { ...process.env, PATH: pathValue },
      });

    it("resolves real git past a nested wrapper in both PATH orders", async () => {
      const inner = await makeWrapper("inner");
      const outer = await makeWrapper("outer");
      const fakeBin = await makeToolStub(true);

      for (const pathValue of [`${inner}:${outer}:${fakeBin}`, `${outer}:${inner}:${fakeBin}`]) {
        const result = runGit(inner, pathValue);
        expect(result.status).toBe(0);
        expect(result.stdout).toBe("git version fake-real\n");
        expect(result.stderr).toBe("");
      }
    });

    it("resolves real git past a legacy-generation outer wrapper", async () => {
      const inner = await makeWrapper("inner");
      const legacy = await createTempDir("spur-slots-legacy-");
      tempDirs.push(legacy);
      const fakeBin = await makeToolStub(true);
      writeFileSync(
        join(legacy, "git"),
        `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)
path_without_wrapper=""
IFS=: read -r -a path_parts <<< "\${PATH:-}"
for path_part in "\${path_parts[@]}"; do
  if [[ "$path_part" == "$SCRIPT_DIR" ]]; then
    continue
  fi
  path_without_wrapper="\${path_without_wrapper:+$path_without_wrapper:}$path_part"
done
REAL_GIT=$(PATH="$path_without_wrapper" command -v git || true)
if [[ -z "$REAL_GIT" ]]; then
  echo "Spur git wrapper could not find git outside $SCRIPT_DIR" >&2
  exit 127
fi
exec "$REAL_GIT" "$@"
`,
        { encoding: "utf8", mode: 0o755 },
      );

      const outer = await makeWrapper("outer");

      for (const pathValue of [
        `${inner}:${legacy}:${fakeBin}`,
        `${legacy}:${inner}:${fakeBin}`,
        `${inner}:${outer}:${legacy}:${fakeBin}`,
        `${inner}:${legacy}:${outer}:${fakeBin}`,
      ]) {
        const result = runGit(inner, pathValue);
        expect(result.status).toBe(0);
        expect(result.stdout).toBe("git version fake-real\n");
        expect(result.stderr).toBe("");
      }
    });

    it("fails with exit 127 when only wrappers are on PATH", async () => {
      const inner = await makeWrapper("inner");
      const outer = await makeWrapper("outer");
      const stub = await makeToolStub(false);

      const result = runGit(inner, `${inner}:${outer}:${stub}`);
      expect(result.status).toBe(127);
      expect(result.stderr).toContain("Spur git wrapper could not find git");
      expect(result.stderr).not.toContain("command not found");
    });

    it("resolves cwd git at an interior empty PATH component", async () => {
      const inner = await makeWrapper("inner");
      const tools = await makeToolStub(false);
      const cwd = await makeToolStub(true);
      const later = await makeToolStub(true);
      writeFileSync(join(cwd, "git"), `#!/usr/bin/env bash\necho "git version cwd"\n`, {
        encoding: "utf8",
        mode: 0o755,
      });

      for (const pathValue of [`${inner}:${tools}::${later}`, `${inner}:${tools}::missing`]) {
        const result = spawnSync(join(inner, "git"), ["--version"], {
          cwd,
          encoding: "utf8",
          timeout: 5000,
          env: { ...process.env, PATH: pathValue },
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe("git version cwd\n");
        expect(result.stderr).toBe("");
      }
    });

    it("preserves cwd lookup, PATH and argv when PATH is empty", async () => {
      const inner = await makeWrapper("inner");
      const cwd = await makeToolStub(true);
      writeFileSync(
        join(cwd, "git"),
        `#!/usr/bin/env bash
printf 'cwd-git\\nPATH=<%s>\\n' "$PATH"
printf 'arg=<%s>\\n' "$@"
`,
        { encoding: "utf8", mode: 0o755 },
      );
      const result = spawnSync(join(inner, "git"), ["--version", "", "two words"], {
        cwd,
        encoding: "utf8",
        timeout: 5000,
        env: { ...process.env, PATH: "" },
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("cwd-git\nPATH=<>\narg=<--version>\narg=<>\narg=<two words>\n");
      expect(result.stderr).toBe("");
    });

    it("retains Bash default lookup when PATH is unset", async () => {
      const inner = await makeWrapper("inner");
      const cwd = await makeToolStub(true);
      const env = { ...process.env };
      delete env.PATH;
      const result = spawnSync(join(inner, "git"), ["--version"], {
        cwd,
        encoding: "utf8",
        timeout: 5000,
        env,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/^git version \d/);
      expect(result.stderr).toBe("");
    });

    it("skips cwd wrappers when PATH is empty", async () => {
      const inner = await makeWrapper("inner");
      const cwd = await makeToolStub(false);
      writeFileSync(join(cwd, "git"), readFileSync(join(inner, "git")), { mode: 0o755 });
      const result = spawnSync(join(inner, "git"), ["--version"], {
        cwd,
        encoding: "utf8",
        timeout: 5000,
        env: { ...process.env, PATH: "" },
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(127);
      expect(result.stderr).toBe("Spur git wrapper could not find git outside Spur git wrappers\n");
    });

    it("blocks a bad-branch push through nested wrappers", async () => {
      const inner = await makeWrapper("inner");
      const outer = await makeWrapper("outer");
      const fakeBin = await makeToolStub(false);
      const capturedArgsPath = join(fakeBin, "git-args.txt");
      writeFileSync(
        join(fakeBin, "git"),
        `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == "-C /repo branch --show-current" ]]; then
  echo "bad-name"
  exit 0
fi
printf '%s\\n' "$@" > ${JSON.stringify(capturedArgsPath)}
`,
        { encoding: "utf8", mode: 0o755 },
      );
      writeFileSync(join(inner, "spur-branch"), `#!/usr/bin/env bash\nexit 42\n`, {
        encoding: "utf8",
        mode: 0o755,
      });

      const result = spawnSync(join(inner, "git"), ["-C", "/repo", "push"], {
        encoding: "utf8",
        timeout: 5000,
        env: { ...process.env, PATH: `${inner}:${outer}:${fakeBin}` },
      });
      expect(result.status).toBe(42);
      expect(() => readFileSync(capturedArgsPath, "utf8")).toThrow();
    });
  });

  it("keeps spur-sidecar isolated from an overwritten local spur wrapper", async () => {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);

    // A real "spur.yaml" is used, not the shared "/tmp/spur.yaml": the
    // wrapper below execs the real CLI, and "/tmp/spur.yaml" is the default
    // instance config that a live daemon on this host (dev box or self-hosted
    // CI runner) may already be listening on at its default port 4310. Point
    // at a fresh port nothing is bound to so this stays a fast, isolated test
    // instead of round-tripping whatever daemon happens to own the shared path.
    const configPath = join(dataDir, "spur.yaml");
    const port = await findFreePort();
    writeFileSync(configPath, `server:\n  host: 127.0.0.1\n  port: ${port}\n`, "utf8");

    const toolDir = ensureSessionSlotTool({
      dataDir,
      sessionId: "api-3",
      configPath,
      installLockPath: join(dataDir, "install-and-restart.lock"),
    });

    const captureFile = join(dataDir, "captured-args.txt");
    writeFileSync(
      join(toolDir, "spur"),
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$@" > ${JSON.stringify(captureFile)}
`,
      { encoding: "utf8", mode: 0o755 },
    );

    expect(() =>
      // SPUR_DISABLE_AUTOSTART=1 so the CLI throws immediately instead of
      // auto-spawning a daemon on the free port above and waiting up to
      // ~40s for it to come up, which would flake this test past the
      // vitest timeout under load.
      execFileSync(join(toolDir, "spur-sidecar"), ["stop", "--name", "isolated-ui"], {
        env: { ...process.env, SPUR_DISABLE_AUTOSTART: "1" },
      }),
    ).toThrow();

    expect(() => readFileSync(captureFile, "utf8")).toThrow();
  });

  it("skips hook-state helper scripts for cursor sessions", async () => {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);

    const toolDir = ensureSessionSlotTool({
      dataDir,
      sessionId: "api-3",
      configPath: "/tmp/spur.yaml",
      agent: "cursor",
    });

    expect(() => readFileSync(join(toolDir, AGENT_STATE_TOOL_NAME), "utf8")).toThrow();
  });

  it("maps structured question metadata to needs_input in the agent state helper", async () => {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);

    const toolDir = ensureSessionSlotTool({
      dataDir,
      sessionId: "api-4",
      configPath: "/tmp/spur.yaml",
    });

    execFileSync(join(toolDir, "spur-agent-state"), {
      env: { ...process.env },
      input: JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        turn_id: "api-4-7",
        questions: [{ header: "Plan", question: "Which tier should I run next?" }],
      }),
    });

    const state = JSON.parse(
      readFileSync(join(dataDir, "session-agent-state", "api-4.json"), "utf8"),
    ) as {
      state: string;
      hookEvent?: string;
      turnId?: string;
    };

    expect(state).toMatchObject({
      state: "needs_input",
      hookEvent: "UserPromptSubmit",
      turnId: "api-4-7",
    });
  });
});

describe("removeSessionSlotTool", () => {
  function seedToolDir(dataDir: string, withCodexHome: boolean): string {
    const toolDir = join(dataDir, "session-tools", "api-1");
    mkdirSync(toolDir, { recursive: true });
    writeFileSync(join(toolDir, "spur"), "#!/bin/sh\n", "utf8");
    if (withCodexHome) {
      mkdirSync(join(toolDir, "codex-home", "sessions"), { recursive: true });
      writeFileSync(join(toolDir, "codex-home", "sessions", "rollout.jsonl"), "{}\n", "utf8");
    }
    return toolDir;
  }

  it("keeps a listed entry and removes everything else", async () => {
    const dataDir = await createTempDir("spur-remove-tool-");
    tempDirs.push(dataDir);
    const toolDir = seedToolDir(dataDir, true);

    removeSessionSlotTool(dataDir, "api-1", ["codex-home"]);

    expect(existsSync(join(toolDir, "codex-home", "sessions", "rollout.jsonl"))).toBe(true);
    expect(existsSync(join(toolDir, "spur"))).toBe(false);
  });

  it("removes the whole dir when no listed entry exists", async () => {
    const dataDir = await createTempDir("spur-remove-tool-");
    tempDirs.push(dataDir);
    const toolDir = seedToolDir(dataDir, false);

    removeSessionSlotTool(dataDir, "api-1", ["codex-home"]);

    expect(existsSync(toolDir)).toBe(false);
  });

  it("removes the whole dir when nothing is kept", async () => {
    const dataDir = await createTempDir("spur-remove-tool-");
    tempDirs.push(dataDir);
    const toolDir = seedToolDir(dataDir, true);

    removeSessionSlotTool(dataDir, "api-1", []);

    expect(existsSync(toolDir)).toBe(false);
  });

  it("does not throw for a missing dir", async () => {
    const dataDir = await createTempDir("spur-remove-tool-");
    tempDirs.push(dataDir);

    expect(() => removeSessionSlotTool(dataDir, "api-1", ["codex-home"])).not.toThrow();
  });

  function seedFullCodexHome(dataDir: string): string {
    const toolDir = seedToolDir(dataDir, true);
    const home = join(toolDir, "codex-home");
    mkdirSync(join(home, "plugins"), { recursive: true });
    writeFileSync(join(home, "plugins", "x"), "x", "utf8");
    writeFileSync(join(home, "config.toml"), "", "utf8");
    writeFileSync(join(home, "state_5.sqlite"), "", "utf8");
    mkdirSync(join(home, "sessions", "2026", "01"), { recursive: true });
    writeFileSync(join(home, "sessions", "2026", "01", "rollout-1.jsonl"), "{}\n", "utf8");
    return toolDir;
  }

  it("keeps only codex-home/sessions under a nested keep path", async () => {
    const dataDir = await createTempDir("spur-remove-tool-");
    tempDirs.push(dataDir);
    const toolDir = seedFullCodexHome(dataDir);

    removeSessionSlotTool(dataDir, "api-1", ["codex-home/sessions"]);

    expect(readdirSync(toolDir)).toEqual(["codex-home"]);
    expect(readdirSync(join(toolDir, "codex-home"))).toEqual(["sessions"]);
    expect(
      existsSync(join(toolDir, "codex-home", "sessions", "2026", "01", "rollout-1.jsonl")),
    ).toBe(true);
  });

  it("removes the whole dir when the nested keep path is absent", async () => {
    const dataDir = await createTempDir("spur-remove-tool-");
    tempDirs.push(dataDir);
    const toolDir = seedToolDir(dataDir, false);
    mkdirSync(join(toolDir, "codex-home", "plugins"), { recursive: true });

    removeSessionSlotTool(dataDir, "api-1", ["codex-home/sessions"]);

    expect(existsSync(toolDir)).toBe(false);
  });

  it("sessionSlotToolPrunable is false for a trimmed dir and true for an untrimmed one", async () => {
    const dataDir = await createTempDir("spur-remove-tool-");
    tempDirs.push(dataDir);
    const keep = ["codex-home/sessions"];
    expect(sessionSlotToolPrunable(dataDir, "api-1", keep)).toBe(false);
    seedFullCodexHome(dataDir);
    expect(sessionSlotToolPrunable(dataDir, "api-1", keep)).toBe(true);
    removeSessionSlotTool(dataDir, "api-1", keep);
    expect(sessionSlotToolPrunable(dataDir, "api-1", keep)).toBe(false);
  });

  it("listSessionSlotToolDirs lists tool dir ids", async () => {
    const dataDir = await createTempDir("spur-remove-tool-");
    tempDirs.push(dataDir);
    expect(listSessionSlotToolDirs(dataDir)).toEqual([]);
    seedToolDir(dataDir, false);
    expect(listSessionSlotToolDirs(dataDir)).toEqual(["api-1"]);
  });
});

describe("snapshot hook tool", () => {
  const FRESHNESS_MS = 10 * 60_000;

  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 0, 1, 0, 2, 30));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setup(
    options: {
      snapshotAgoMs?: number;
      createdAgoMs?: number;
      turn?: { reminder: boolean; worked: boolean; workedAt?: number } | null;
    } = {},
  ) {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);
    const toolDir = ensureSessionSlotTool({
      dataDir,
      sessionId: "api-1",
      configPath: "/tmp/spur.yaml",
      agent: "claude",
      snapshotHook: {
        enabled: true,
        freshnessMinutes: 10,
        sessionCreatedAt: new Date(Date.now() - (options.createdAgoMs ?? 0)).toISOString(),
      },
    });
    const turnPath = join(toolDir, SNAPSHOT_HOOK_TURN_FILE);
    const message = snapshotRequestMessage(shellEscape(join(toolDir, "spur-snapshot")));
    if (options.turn !== null) {
      writeFileSync(turnPath, JSON.stringify(options.turn ?? { reminder: false, worked: false }));
    }
    if (options.snapshotAgoMs !== undefined) {
      const dir = join(dataDir, "sessions", "api-1", "snapshots");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "1.json"),
        JSON.stringify({
          version: 1,
          at: new Date(Date.now() - options.snapshotAgoMs).toISOString(),
        }),
      );
    }
    const claimPath = (windowOffset = 0) =>
      join(
        toolDir,
        `snapshot-hook-claim.${Math.floor(Date.now() / (FRESHNESS_MS / 2)) + windowOffset}`,
      );
    return { dataDir, toolDir, claimPath, message, turnPath };
  }

  function runHook(toolDir: string, payload: Record<string, unknown>): string {
    return execFileSync(join(toolDir, SNAPSHOT_HOOK_TOOL_NAME), {
      env: {
        ...process.env,
        // The fixture and hook must share a clock across claim-window boundaries.
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=data:text/javascript,Date.now=()=>${Date.now()}`,
      },
      input: JSON.stringify(payload),
      encoding: "utf8",
    });
  }

  const stale = FRESHNESS_MS + 60_000;

  it("writes no hook files without snapshotHook", async () => {
    const dataDir = await createTempDir("spur-slots-fast-");
    tempDirs.push(dataDir);
    const toolDir = ensureSessionSlotTool({
      dataDir,
      sessionId: "api-1",
      configPath: "/tmp/spur.yaml",
    });
    expect(existsSync(join(toolDir, SNAPSHOT_HOOK_TOOL_NAME))).toBe(false);
    expect(existsSync(join(toolDir, "spur-snapshot-hook.mjs"))).toBe(false);
  });

  it("emits a version-file regex with an escaped dot", async () => {
    const { toolDir } = await setup();
    expect(readFileSync(join(toolDir, "spur-snapshot-hook.mjs"), "utf8")).toContain(
      String.raw`/^([1-9][0-9]*)\.json$/`,
    );
  });

  it("asks mid-turn through PostToolUse additionalContext when the snapshot is stale", async () => {
    const { toolDir, message } = await setup({ snapshotAgoMs: stale });
    const output = runHook(toolDir, { hook_event_name: "PostToolUse", tool_name: "Bash" });
    expect(JSON.parse(output)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: message,
      },
    });
    expect(message).toContain(shellEscape(join(toolDir, "spur-snapshot")));
    expect(existsSync(join(toolDir, "spur-snapshot"))).toBe(true);
  });

  it("stays silent when the snapshot is fresh", async () => {
    const { toolDir } = await setup({ snapshotAgoMs: 60_000 });
    expect(runHook(toolDir, { hook_event_name: "PostToolUse" })).toBe("");
    expect(runHook(toolDir, { hook_event_name: "Stop", stop_hook_active: false })).toBe("");
  });

  it("asks at most once per N/2 window and clears older claims in the next window", async () => {
    const { toolDir, claimPath } = await setup({ snapshotAgoMs: stale });
    writeFileSync(claimPath(-1), "");
    expect(runHook(toolDir, { hook_event_name: "PostToolUse" })).not.toBe("");
    expect(existsSync(claimPath())).toBe(true);
    expect(existsSync(claimPath(-1))).toBe(false);
    expect(runHook(toolDir, { hook_event_name: "PostToolUse" })).toBe("");
  });

  it("stays silent when a concurrent hook already claimed the window", async () => {
    const { toolDir, claimPath } = await setup({ snapshotAgoMs: stale });
    writeFileSync(claimPath(), "");
    expect(runHook(toolDir, { hook_event_name: "PostToolUse" })).toBe("");
  });

  it.skipIf(process.getuid?.() === 0)(
    "stays silent on PostToolUse but still blocks Stop when the claim file cannot be created",
    async () => {
      const { toolDir } = await setup({ snapshotAgoMs: stale });
      chmodSync(toolDir, 0o500);
      try {
        expect(runHook(toolDir, { hook_event_name: "PostToolUse" })).toBe("");
        expect(runHook(toolDir, { hook_event_name: "PostToolUse" })).toBe("");
        expect(
          JSON.parse(runHook(toolDir, { hook_event_name: "Stop", stop_hook_active: false })),
        ).toMatchObject({ decision: "block" });
      } finally {
        chmodSync(toolDir, 0o755);
      }
    },
  );

  it("skips subagent and plan-mode payloads", async () => {
    const { toolDir } = await setup({ snapshotAgoMs: stale });
    expect(runHook(toolDir, { hook_event_name: "PostToolUse", agent_id: "sub-1" })).toBe("");
    expect(runHook(toolDir, { hook_event_name: "Stop", agent_id: "sub-1" })).toBe("");
    expect(runHook(toolDir, { hook_event_name: "Stop", permission_mode: "plan" })).toBe("");
  });

  it("blocks Stop once when stale and never while stop_hook_active", async () => {
    const { toolDir, message } = await setup({ snapshotAgoMs: stale });
    expect(
      JSON.parse(runHook(toolDir, { hook_event_name: "Stop", stop_hook_active: false })),
    ).toEqual({ decision: "block", reason: message });
    expect(runHook(toolDir, { hook_event_name: "Stop", stop_hook_active: true })).toBe("");
  });

  it("measures from session start when no snapshot exists", async () => {
    const fresh = await setup({ createdAgoMs: 60_000 });
    expect(runHook(fresh.toolDir, { hook_event_name: "PostToolUse" })).toBe("");
    expect(runHook(fresh.toolDir, { hook_event_name: "Stop" })).toBe("");

    const old = await setup({ createdAgoMs: stale });
    expect(JSON.parse(runHook(old.toolDir, { hook_event_name: "PostToolUse" }))).toMatchObject({
      hookSpecificOutput: { additionalContext: old.message },
    });
    const oldStop = await setup({ createdAgoMs: stale });
    expect(runHook(oldStop.toolDir, { hook_event_name: "Stop" })).not.toBe("");
  });

  it("stays silent without a turn file", async () => {
    const { toolDir } = await setup({ snapshotAgoMs: stale, turn: null });
    expect(runHook(toolDir, { hook_event_name: "PostToolUse", tool_name: "Edit" })).toBe("");
    expect(runHook(toolDir, { hook_event_name: "Stop" })).toBe("");
  });

  it("writes the turn file on UserPromptSubmit, also in plan mode, without output", async () => {
    const { toolDir, turnPath } = await setup({ snapshotAgoMs: stale });
    const turn = () => JSON.parse(readFileSync(turnPath, "utf8"));
    expect(
      runHook(toolDir, {
        hook_event_name: "UserPromptSubmit",
        prompt: "Spur ToDo is empty. Record the step",
      }),
    ).toBe("");
    expect(turn()).toEqual({ reminder: true, worked: false });
    runHook(toolDir, {
      hook_event_name: "UserPromptSubmit",
      permission_mode: "plan",
      prompt: "fix the bug",
    });
    expect(turn()).toEqual({ reminder: false, worked: false });
  });

  it.each([
    ["one-off", DEFAULT_WAKE_MESSAGE, true],
    [
      "interval",
      formatIntervalWakeMessage("api-1", DEFAULT_INTERVAL_WAKE_MESSAGE, "CI green"),
      true,
    ],
    ["daily", formatDailyWakeMessage("api-1", DEFAULT_DAILY_WAKE_MESSAGE, "CI green"), true],
    ["custom interval", formatIntervalWakeMessage("api-1", "Check the deploy", "CI green"), false],
    ["custom daily", formatDailyWakeMessage("api-1", "Check the deploy", "CI green"), false],
  ])("classifies the delivered %s wake prompt", async (_name, prompt, reminder) => {
    const { toolDir, turnPath } = await setup({ snapshotAgoMs: stale });
    runHook(toolDir, { hook_event_name: "UserPromptSubmit", prompt });
    expect(JSON.parse(readFileSync(turnPath, "utf8"))).toEqual({ reminder, worked: false });
    expect(runHook(toolDir, { hook_event_name: "Stop" }) === "").toBe(reminder);
  });

  it.each([
    '"$SPUR_TODO_COMMAND" hold 1 --reason x',
    '"$SPUR_STATUS_COMMAND" --json',
    "spur-status needs_input --revision 0",
  ])("stays silent through a reminder turn that only runs Spur tools: %s", async (command) => {
    const { toolDir, turnPath } = await setup({
      snapshotAgoMs: stale,
      turn: { reminder: true, worked: false },
    });
    expect(
      runHook(toolDir, {
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command },
      }),
    ).toBe("");
    expect(JSON.parse(readFileSync(turnPath, "utf8"))).toEqual({ reminder: true, worked: false });
    expect(runHook(toolDir, { hook_event_name: "Stop" })).toBe("");
    expect(
      runHook(toolDir, {
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "npm test && spur-todo list" },
      }),
    ).toBe("");
  });

  it("asks after a non-Spur tool in a reminder turn", async () => {
    const edit = await setup({ snapshotAgoMs: stale, turn: { reminder: true, worked: false } });
    expect(
      JSON.parse(runHook(edit.toolDir, { hook_event_name: "PostToolUse", tool_name: "Edit" })),
    ).toMatchObject({ hookSpecificOutput: { additionalContext: edit.message } });
    expect(JSON.parse(readFileSync(edit.turnPath, "utf8"))).toEqual({
      reminder: true,
      worked: true,
      workedAt: expect.any(Number),
    });
    const bash = await setup({ snapshotAgoMs: stale, turn: { reminder: true, worked: false } });
    expect(
      runHook(bash.toolDir, {
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "npm test" },
      }),
    ).not.toBe("");
    expect(runHook(bash.toolDir, { hook_event_name: "Stop" })).not.toBe("");
  });

  it("stays silent when the reminder turn's last work predates the freshness cutoff", async () => {
    // Snapshot 11 min ago, N = 10 min: floor is 1 min ago; work 2 min ago does not qualify.
    const old = { reminder: true, worked: true, workedAt: Date.now() - 2 * 60_000 };
    const { toolDir } = await setup({ snapshotAgoMs: stale, turn: old });
    expect(runHook(toolDir, { hook_event_name: "Stop" })).toBe("");
    expect(
      runHook(toolDir, {
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "spur-todo list" },
      }),
    ).toBe("");
    const fresh = await setup({
      snapshotAgoMs: stale,
      turn: { reminder: true, worked: true, workedAt: Date.now() - 30_000 },
    });
    expect(runHook(fresh.toolDir, { hook_event_name: "Stop" })).not.toBe("");
  });

  it("stays silent after a fresh snapshot follows the reminder turn's work, until new work", async () => {
    // N = 10 min. Work 14 min ago, snapshot v2 written 13 min ago (after the work): the
    // clock is past v2 + N, but no qualifying work is.
    const { toolDir } = await setup({
      snapshotAgoMs: 13 * 60_000,
      turn: { reminder: true, worked: true, workedAt: Date.now() - 14 * 60_000 },
    });
    expect(
      runHook(toolDir, {
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "spur-todo list" },
      }),
    ).toBe("");
    expect(runHook(toolDir, { hook_event_name: "Stop" })).toBe("");
    expect(
      runHook(toolDir, {
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "npm test" },
      }),
    ).not.toBe("");
  });

  it("writes a no-op hook tool when snapshots are disabled", async () => {
    const { dataDir, toolDir, claimPath } = await setup({ snapshotAgoMs: stale });
    expect(runHook(toolDir, { hook_event_name: "Stop" })).not.toBe("");
    writeFileSync(claimPath(-1), "");
    ensureSessionSlotTool({
      dataDir,
      sessionId: "api-1",
      configPath: "/tmp/spur.yaml",
      agent: "claude",
      snapshotHook: { enabled: false },
    });
    const readState = () =>
      readdirSync(dataDir, { recursive: true, encoding: "utf8" })
        .sort()
        .map((entry) => {
          const path = join(dataDir, entry);
          return [entry, statSync(path).isDirectory() ? null : readFileSync(path)];
        });
    const state = readState();
    expect(runHook(toolDir, { hook_event_name: "Stop" })).toBe("");
    expect(runHook(toolDir, { hook_event_name: "PostToolUse", tool_name: "Edit" })).toBe("");
    const result = spawnSync(join(toolDir, SNAPSHOT_HOOK_TOOL_NAME), {
      input: JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        prompt: "x".repeat(1024 * 1024),
      }),
      encoding: "utf8",
      timeout: 5_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(readState()).toEqual(state);
  });

  it("exits 0 silently on malformed input or unreadable snapshots", async () => {
    const { dataDir, toolDir } = await setup({ snapshotAgoMs: stale });
    const result = spawnSync(join(toolDir, SNAPSHOT_HOOK_TOOL_NAME), {
      input: "not json",
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    writeFileSync(join(dataDir, "sessions", "api-1", "snapshots", "1.json"), "{");
    expect(runHook(toolDir, { hook_event_name: "Stop" })).toBe("");
  });
});
