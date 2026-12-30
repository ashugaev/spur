import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { argvWithoutStrayHelpFlags, createProgram, run } from "../../src/cli.js";

function buildProgram() {
  return createProgram("/tmp/dist/cli.js");
}

describe("spur help", () => {
  it.each(["spawn", "respawn", "handoff"])("documents %s reasoning selection", (name) => {
    const command = buildProgram().commands.find((entry) => entry.name() === name);
    expect(command?.helpInformation()).toContain("--reasoning-effort <level>");
  });
  it("renders branded root help without implicit or internal commands", () => {
    const help = buildProgram().helpInformation();

    expect(help).toContain("𖤓 Spur");
    expect(help).toContain("Usage");
    expect(help).toContain("Commands");
    expect(help).toContain("doctor [options]");
    expect(help).toContain("gc [options]");
    expect(help).toContain("cache [options]");
    expect(help).toContain("init [options]");
    expect(help).toMatch(/^ {2}mcp \[options\] {2,}/m);
    expect(help).toContain("spawn [options] <project> [prompt...]");
    expect(help).toContain("shepherd [options] [prompt...]");
    expect(help).toContain("list|ls [options]");
    expect(help).toContain("send [options] <sessionId> <message...>");
    expect(help).toContain("pause [options] <sessionId>");
    expect(help).toContain("complete [options] <sessionId>");
    expect(help).toContain("todo");
    expect(help).toContain("kill [options] <sessionId>");
    expect(help).toContain("respawn [options] <sessionId>");
    expect(help).toContain("restore [options] <sessionId>");
    expect(help).toContain("reopen [options] <sessionId>");
    expect(help).toContain("session-memory <sessionId>");
    expect(help).toContain("memory <set|get|list|rm>");
    expect(help).toContain("usage [options]");
    expect(help).toContain("rate-limit");
    expect(help).toContain("service");
    expect(help).toContain("source");
    expect(help).toContain("subscribe [options] [targetSessionId]");
    expect(help).toContain("Use `spur <command> --help` for per-command details.");
    expect(help).not.toContain("help [command]");
    expect(help).not.toMatch(/^ {2}daemon(?:[ \t]|$)/m);
    expect(help).not.toContain("slots");
    expect(help).not.toContain("internal");
    expect(help).not.toContain("playwright");
  });

  it("exposes only the five ToDo mutations plus list", () => {
    const todo = buildProgram().commands.find((command) => command.name() === "todo");
    expect(todo?.commands.map((command) => command.name())).toEqual([
      "list",
      "add",
      "complete",
      "cancel",
      "hold",
      "resume",
    ]);
  });

  it("documents rate-limit clear and its quota override", () => {
    const parent = buildProgram().commands.find((command) => command.name() === "rate-limit");
    const clear = parent?.commands.find((command) => command.name() === "clear");
    expect(clear?.helpInformation()).toContain("clear [options] <sessionId>");
    expect(clear?.helpInformation()).toContain("--force");
    expect(clear?.helpInformation()).toContain("--json");
  });

  it("documents the doctor scaffold flow and follow-up command path", () => {
    const program = buildProgram();
    const doctor = program.commands.find((command) => command.name() === "doctor");

    expect(doctor).toBeDefined();
    if (!doctor) {
      throw new Error("Expected doctor command to be registered");
    }

    const help = doctor.helpInformation();

    expect(help).toContain("Check host install and project config health (read-only).");
    expect(help).toContain("--json");
    expect(help).toContain("--scaffold");
    expect(help).toContain("Read-only by default: checks npm/systemd host install");
    expect(help).toContain("Run `spur init` if host checks");
    expect(help).toContain("Run `spur list` or `spur spawn` next");
  });

  it("documents the cache command's dry-run default and flags", () => {
    const program = buildProgram();
    const cache = program.commands.find((command) => command.name() === "cache");

    expect(cache).toBeDefined();
    if (!cache) {
      throw new Error("Expected cache command to be registered");
    }

    const help = cache.helpInformation();

    expect(help).toContain("--json");
    expect(help).toContain("--prune");
    expect(help).toContain("--yes");
    expect(help).toContain("Dry-run by default");
    expect(help).toContain("never deletes");
    expect(help).toContain("~/.spur");
  });

  it("renders subcommand help with compact sections and inherited globals", () => {
    const program = buildProgram();
    const list = program.commands.find((command) => command.name() === "list");

    expect(list).toBeDefined();
    if (!list) {
      throw new Error("Expected list command to be registered");
    }

    const help = list.helpInformation();

    expect(list.aliases()).toContain("ls");
    expect(help).toContain("𖤓 list");
    expect(help).toContain("Usage");
    expect(help).toContain("list|ls [options]");
    expect(help).toContain("Options");
    expect(help).toContain("--json");
    expect(help).toContain("Global Options");
    expect(help).toContain("--config <path>");
    expect(help).toContain(
      "On a TTY, this opens the live selector instead of printing a one-shot list.",
    );
    expect(help).toContain(
      "TTY keys: ↑↓ move, Enter attach, l logs, d sidecar, p pause, c close, r restore, s respawn (again after dirty warning), k kill, Ctrl+G detach, Esc quit.",
    );
    expect(help).toContain(
      "Risky kill requires a second `k` when the worktree is dirty or has unpushed commits.",
    );
    expect(help).not.toContain("help [command]");
  });

  it("documents gc as dry-run-by-default with its safety guarantees", () => {
    const program = buildProgram();
    const gc = program.commands.find((command) => command.name() === "gc");

    expect(gc).toBeDefined();
    if (!gc) {
      throw new Error("Expected gc command to be registered");
    }

    const help = gc.helpInformation();

    expect(help).toContain("dry run unless --execute");
    expect(help).toContain("--execute");
    expect(help).toContain("--older-than <days>");
    expect(help).toContain("--statuses <list>");
    expect(help).toContain("--project <id>");
    expect(help).toContain("--limit <number>");
    expect(help).toContain("--no-sizes");
    expect(help).toContain("--json");
    expect(help).toContain("Nothing is touched without `--execute`.");
    expect(help).toContain(
      "Never collects a group with uncommitted changes, unpushed commits, an open PR",
    );
    expect(help).toContain("`git worktree remove`");
    expect(help).toContain("can no longer be restored");
  });

  it("documents spawn branch and current workspace flags", () => {
    const program = buildProgram();
    const spawn = program.commands.find((command) => command.name() === "spawn");

    expect(spawn).toBeDefined();
    if (!spawn) {
      throw new Error("Expected spawn command to be registered");
    }

    const help = spawn.helpInformation();

    expect(help).toContain("--branch <name>");
    expect(help).toContain("--agent <name>");
    expect(help).toContain("--plan");
    expect(help).toContain("--step <label>");
    expect(help).toContain("--worktree [defaultBranch]");
    expect(help).toContain("--shared");
    expect(help).toContain("--subscribe-to <sessionId>");
    expect(help).toContain("--subscribe-state <state>");
    expect(help).toContain("--subscribe-message <message>");
    expect(help).toContain("Agent to start: claude, codex, cursor, or opencode");
    expect(help).toContain("Add a pipeline step; repeatable");
    expect(help).toContain("Start in plan mode");
    expect(help).toContain("adds a planning-only prompt");
    expect(help).toContain("Use the project path directly for this session (no worktree)");
    expect(help).toContain(
      "If the project enables spawn preflight, worktree spawns can derive a branch before worktree creation.",
    );
    expect(help).toContain("`--branch` bypasses any configured preflight branch suggestion.");
    expect(help).toContain("`--shared` cannot be combined with `--worktree` or `--branch`.");
  });

  it("documents the Shepherd manager session command", () => {
    const program = buildProgram();
    const shepherd = program.commands.find((command) => command.name() === "shepherd");

    expect(shepherd).toBeDefined();
    if (!shepherd) {
      throw new Error("Expected shepherd command to be registered");
    }

    const help = shepherd.helpInformation();

    expect(help).toContain("Start or reopen the built-in Spur Shepherd.");
    expect(help).toContain("shepherd [options] [prompt...]");
    expect(help).toContain("Optional Shepherd instruction");
  });

  it("documents fixed-time daily wake scheduling", () => {
    const program = buildProgram();
    const wake = program.commands.find((command) => command.name() === "wake");

    expect(wake).toBeDefined();
    if (!wake) {
      throw new Error("Expected wake command to be registered");
    }

    const help = wake.helpInformation();

    expect(help).toContain("--daily-at <times>");
    expect(help).toContain("--until <condition>");
    expect(help).toContain("Repeat wake-up at local HH:MM time(s), comma-separated");
    expect(help).toContain("Condition that ends a recurring wake");
    expect(help).toContain("Cancel recurring wakes for this session");
  });

  it("documents the session-bound service helper flow", () => {
    const program = buildProgram();
    const service = program.commands.find((command) => command.name() === "service");

    expect(service).toBeDefined();
    if (!service) {
      throw new Error("Expected service command to be registered");
    }

    const help = service.helpInformation();

    expect(help).toContain("Run and inspect session-bound sidecar services.");
    expect(help).toContain("run");
    expect(help).toContain("logs");
    expect(help).toContain("status");
    expect(help).not.toContain("attach");
  });

  it("documents the optional service port flag", () => {
    const program = buildProgram();
    const service = program.commands.find((command) => command.name() === "service");
    const run = service?.commands.find((command) => command.name() === "run");

    expect(run).toBeDefined();
    if (!run) {
      throw new Error("Expected service run command to be registered");
    }

    const help = run.helpInformation();

    expect(help).toContain("--port <number>");
  });

  it("documents source replies", () => {
    const program = buildProgram();
    const source = program.commands.find((command) => command.name() === "source");
    const reply = source?.commands.find((command) => command.name() === "reply");

    expect(source).toBeDefined();
    expect(reply).toBeDefined();
    if (!source || !reply) {
      throw new Error("Expected source reply command to be registered");
    }

    expect(source.helpInformation()).toContain("send through configured Telegram");
    const help = reply.helpInformation();
    expect(help).toContain("session-owned Telegram topic");
    expect(help).toContain("using its binding or instance default");
    expect(help).toContain("reply [options] <message...>");
    expect(help).toContain("--session <id>");
    expect(help).toContain("defaults to SPUR_SESSION");
  });

  it("documents source poll-enable", () => {
    const program = buildProgram();
    const source = program.commands.find((command) => command.name() === "source");
    const pollEnable = source?.commands.find((command) => command.name() === "poll-enable");

    expect(source).toBeDefined();
    expect(pollEnable).toBeDefined();
    if (!pollEnable) {
      throw new Error("Expected source poll-enable command to be registered");
    }

    const help = pollEnable.helpInformation();
    expect(help).toContain("--session <id>");
    expect(help).toContain("defaults to SPUR_SESSION");
  });

  it("documents source settle", () => {
    const program = buildProgram();
    const source = program.commands.find((command) => command.name() === "source");
    const settle = source?.commands.find((command) => command.name() === "settle");

    if (!settle) {
      throw new Error("Expected source settle command to be registered");
    }

    const help = settle.helpInformation();
    expect(help).toContain("--session <id>");
    expect(help).not.toContain("SPUR_SESSION");
    expect(help).toContain("Human only");
  });

  it("documents exact session-memory commands without aliases", () => {
    const program = buildProgram();
    const sessionMemory = program.commands.find((command) => command.name() === "session-memory");

    expect(sessionMemory).toBeDefined();
    if (!sessionMemory) {
      throw new Error("Expected session-memory command to be registered");
    }

    expect(sessionMemory.aliases()).toEqual([]);
    expect(sessionMemory.commands).toEqual([]);

    const help = sessionMemory.helpInformation();
    expect(help).toContain("session-memory <sessionId> <list|get|set|resolve> [key] [body]");
    expect(help).toContain(
      "Exact forms: `spur session-memory <sessionId> list`, `get <key>`, `set <key> <body>`, `resolve <key>`.",
    );
    expect(help).toContain(
      "Session memory is daemon-managed and scoped to one existing session id.",
    );
  });

  it("documents the memory command with the required --scope option", () => {
    const program = buildProgram();
    const memory = program.commands.find((command) => command.name() === "memory");

    expect(memory).toBeDefined();
    if (!memory) {
      throw new Error("Expected memory command to be registered");
    }

    expect(memory.aliases()).toEqual([]);

    const help = memory.helpInformation();
    expect(help).toContain("memory <set|get|list|rm> [key] [body] --scope <task|project|global>");
    expect(help).toContain("--scope <scope>");
    expect(help).toContain("--file <path>");
    expect(help).toContain("--session <id>");
  });

  it("documents the db command store, ops and flags", () => {
    const db = buildProgram().commands.find((command) => command.name() === "db");
    if (!db) throw new Error("Expected db command to be registered");
    expect(db.aliases()).toEqual([]);
    const help = db.helpInformation();
    expect(help).toContain("db <store> <get|list|query|add|set|update|rm> <collection>");
    expect(help).toContain("<store> <done|fail> <action-id>");
    expect(help).toContain("--result <json>");
    expect(help).toContain("--error <text>");
    expect(help).toContain("page:<id> or session:<sid>");
    expect(help).toContain("--rev <number>");
    expect(help).toContain("--limit <number>");
    expect(help).toContain("--start-after <docId>");
  });

  it("documents the page command actions and create flags", () => {
    const page = buildProgram().commands.find((command) => command.name() === "page");
    if (!page) throw new Error("Expected page command to be registered");
    const help = page.helpInformation();
    expect(help).toContain("page <create|list|source|path|rm> [id] [source-path]");
    for (const flag of [
      "--title <title>",
      "--runtime <agent>",
      "--model <model>",
      "--template <name>",
      "--source <path>",
      "--detach",
    ])
      expect(help).toContain(flag);
    expect(help).toMatch(/parent folder[\s\S]*including siblings/);
  });
});

describe("argvWithoutStrayHelpFlags", () => {
  it("strips -h/--help from an unknown top-level command word", () => {
    const program = createProgram("/tmp/dist/cli.js");

    expect(argvWithoutStrayHelpFlags(program, ["node", "spur", "bogus", "--help"])).toEqual([
      "node",
      "spur",
      "bogus",
    ]);
    expect(
      argvWithoutStrayHelpFlags(program, ["node", "spur", "--config=/p", "bogus", "-h"]),
    ).toEqual(["node", "spur", "--config=/p", "bogus"]);
    // Space form: --config's required-arg value ("/p") must be consumed as
    // its own token, not mistaken for the command word.
    expect(
      argvWithoutStrayHelpFlags(program, ["node", "spur", "--config", "/p", "bogus", "-h"]),
    ).toEqual(["node", "spur", "--config", "/p", "bogus"]);
    expect(argvWithoutStrayHelpFlags(program, ["node", "spur", "bogus", "-h", "--force"])).toEqual([
      "node",
      "spur",
      "bogus",
      "--force",
    ]);
    // "start" is a subcommand of daemon/sidecar, not top-level, so this
    // deliberately flips from root-help/exit-0 to unknown-command/exit-1.
    expect(argvWithoutStrayHelpFlags(program, ["node", "spur", "start", "--help"])).toEqual([
      "node",
      "spur",
      "start",
    ]);
  });

  it("leaves argv unchanged for known commands and non-help invocations", () => {
    const program = createProgram("/tmp/dist/cli.js");
    const unchanged: string[][] = [
      ["node", "spur", "reopn", "x"],
      ["node", "spur", "--help"],
      ["node", "spur", "-h"],
      ["node", "spur"],
      ["node", "spur", "--config", "/p", "--help"],
      ["node", "spur", "reopen", "--help"],
      ["node", "spur", "ls"],
      ["node", "spur", "restore", "x"],
      ["node", "spur", "daemon", "start", "--help"],
      ["node", "spur", "slots", "--help"],
      // A help flag placed BEFORE the command word is a root-help request
      // (commander's own precedence), not a stray flag to strip.
      ["node", "spur", "--help", "bogus"],
      ["node", "spur", "-h", "bogus"],
    ];

    for (const argv of unchanged) {
      expect(argvWithoutStrayHelpFlags(program, argv)).toEqual(argv);
    }
  });

  it("derives the value-taking skip set from program.options instead of hardcoding --config", () => {
    // Discriminating fixture: --foo's value "bar" collides with a registered
    // command name. The old hardcoded-"--config" scan would treat "--foo" as
    // an unrecognized bare token, stop at "bar", see a known command, and
    // return argv UNCHANGED. The derived scan consumes "bar" as --foo's
    // value, lands on "bogus" as the command word, and strips the trailing
    // --help.
    const fixture = new Command();
    fixture.option("--foo <v>", "value-taking option");
    fixture.command("bar");

    expect(
      argvWithoutStrayHelpFlags(fixture, ["node", "spur", "--foo", "bar", "bogus", "--help"]),
    ).toEqual(["node", "spur", "--foo", "bar", "bogus"]);
  });
});

describe("run", () => {
  it("exits 1 with commander's unknown-command error for `spur bogus --help`", async () => {
    // process.exit is mocked so it can't actually terminate the test
    // process, which means a stray earlier `_outputHelpIfRequested` exit(0)
    // would NOT stop execution here the way it does for a real CLI
    // invocation — commander would fall through to unknownCommand() and
    // call exit(1) right after anyway, making a bare `toHaveBeenCalledWith`
    // pass whether or not the strip actually ran. Assert the exact call
    // list instead: exactly one exit(1), no exit(0) help-then-fallthrough.
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const stdoutChunks: string[] = [];
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        stdoutChunks.push(String(chunk));
        return true;
      });
    const stderrChunks: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        stderrChunks.push(String(chunk));
        return true;
      });

    try {
      await run(["node", "/tmp/dist/cli.js", "bogus", "--help"]);
      // Assert before mockRestore(): restoring a spy also clears its call
      // history, so an assertion after the finally block would always see
      // zero calls regardless of what actually happened.
      expect(exitSpy.mock.calls).toEqual([[1]]);
      expect(stderrChunks.join("")).toContain("error: unknown command 'bogus'");
      expect(stdoutChunks.join("")).not.toContain("𖤓 Spur");
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it("prints root help and exits 0 for `spur --help bogus` (help flag before the command word)", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const stdoutChunks: string[] = [];
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        stdoutChunks.push(String(chunk));
        return true;
      });
    // process.exit is mocked, so execution continues past the first exit(0)
    // into commander's own unknown-option handling for the now-unstripped
    // "--help" positioned after "bogus" from commander's point of view — this
    // also writes to stderr. No test may assert a clean or exact stderr here;
    // only that root help reached stdout and the FIRST exit call is 0.
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    try {
      await run(["node", "/tmp/dist/cli.js", "--help", "bogus"]);
      expect(exitSpy.mock.calls[0]).toEqual([0]);
      expect(stdoutChunks.join("")).toContain("𖤓 Spur");
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });
});
