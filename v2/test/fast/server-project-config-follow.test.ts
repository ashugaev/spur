import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as EventSources from "../../src/event-sources/index.js";
import { readPendingSendBatches, readSession, writeSession } from "../../src/metadata.js";
import { startServer } from "../../src/server.js";
import type * as Triggers from "../../src/triggers.js";
import type {
  CronJobEditDraft,
  CronJobsResponse,
  SessionRecord,
  SessionView,
} from "../../src/types.js";
import { cleanupTrackedTempDirs, createTempDir, findFreePort } from "../helpers/common.js";

// While armed, the next sources stop() runs the real stop and then hangs until release(): the
// cron-edit reload that owns the reload gate stays in its teardown.
const teardownBlock = vi.hoisted(() => {
  const state = {
    armed: false,
    entered: Promise.resolve(),
    hold: Promise.resolve(),
    markEntered: () => {},
    release: () => {},
  };
  return {
    arm(): void {
      state.armed = true;
      state.entered = new Promise<void>((resolve) => {
        state.markEntered = resolve;
      });
      state.hold = new Promise<void>((resolve) => {
        state.release = resolve;
      });
    },
    get entered(): Promise<void> {
      return state.entered;
    },
    release(): void {
      state.armed = false;
      state.release();
    },
    stop(realStop: () => void | Promise<void>): Promise<void> {
      if (!state.armed) return Promise.resolve(realStop());
      state.armed = false;
      state.markEntered();
      return Promise.resolve(realStop()).then(() => state.hold);
    },
  };
});

const activation = vi.hoisted(() => ({
  beforeSources: undefined as
    | ((deps: Parameters<typeof EventSources.startConfiguredSources>[0]) => Promise<void>)
    | undefined,
  guards: [] as NonNullable<
    Parameters<typeof Triggers.startConfiguredTriggers>[0]["isTriggerSendAllowed"]
  >[],
}));

vi.mock("../../src/event-sources/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof EventSources>();
  return {
    ...actual,
    startConfiguredSources: async (
      ...args: Parameters<typeof actual.startConfiguredSources>
    ): ReturnType<typeof actual.startConfiguredSources> => {
      await activation.beforeSources?.(args[0]);
      const controller = await actual.startConfiguredSources(...args);
      return { ...controller, stop: () => teardownBlock.stop(controller.stop) };
    },
  };
});

vi.mock("../../src/triggers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Triggers>();
  return {
    ...actual,
    startConfiguredTriggers: (deps: Parameters<typeof actual.startConfiguredTriggers>[0]) => {
      if (deps.isTriggerSendAllowed) activation.guards.push(deps.isTriggerSendAllowed);
      return actual.startConfiguredTriggers(deps);
    },
  };
});

afterEach(async () => {
  teardownBlock.release();
  activation.beforeSources = undefined;
  activation.guards.length = 0;
  await cleanupTrackedTempDirs();
});

function yaml(port: number, root: string, extraTrigger: boolean): string {
  return [
    "server:",
    "  host: 127.0.0.1",
    `  port: ${port}`,
    `dataDir: ${join(root, "data")}`,
    `worktreeDir: ${join(root, "worktrees")}`,
    "projects:",
    "  demo:",
    `    path: ${join(root, "repo")}`,
    "    sources:",
    "      nightly: {type: cron, schedule: '0 3 * * *', runOnStart: false}",
    "    triggers:",
    "      audit:",
    "        source: nightly",
    "        event: cron:tick",
    "        spawn:",
    "          prompt: audit sessions",
    ...(extraTrigger
      ? [
          "      extra:",
          "        source: nightly",
          "        event: cron:tick",
          "        spawn:",
          "          prompt: extra sessions",
        ]
      : []),
  ].join("\n");
}

function projectYaml(root: string, projectId: string): string {
  return [
    "projects:",
    `  ${projectId}:`,
    `    path: ${join(root, "repo")}`,
    "    sources:",
    "      nightly: {type: cron, schedule: '0 3 * * *', runOnStart: false}",
    "    triggers:",
    "      audit:",
    "        source: nightly",
    "        event: cron:tick",
    "        spawn:",
    "          prompt: other prompt",
    "",
  ].join("\n");
}

async function boot(
  prepare?: (fixture: {
    root: string;
    port: number;
    configPath: string;
    dataDir: string;
  }) => Promise<void>,
) {
  const root = await createTempDir("spur-config-follow-");
  await mkdir(join(root, "repo"), { recursive: true });
  await mkdir(join(root, "data"), { recursive: true });
  const port = await findFreePort();
  const configPath = join(root, "spur.yaml");
  await writeFile(configPath, yaml(port, root, false), "utf8");
  await prepare?.({ root, port, configPath, dataDir: join(root, "data") });
  const server = await startServer(configPath, { info: () => undefined, warn: () => undefined });
  return { root, port, configPath, dataDir: join(root, "data"), server };
}

async function triggerIds(port: number): Promise<string[]> {
  const response = await fetch(`http://127.0.0.1:${port}/projects/cron?project=demo`);
  const body = (await response.json()) as CronJobsResponse;
  return body.projects[0]!.sources[0]!.triggers.map((trigger) => trigger.triggerId).sort();
}

async function reloadMessages(dataDir: string): Promise<string[]> {
  const text = await readFile(join(dataDir, "events.jsonl"), "utf8");
  return text
    .split("\n")
    .filter((line) => line.includes('"daemon.registry.reloaded"'))
    .map((line) => (JSON.parse(line) as { message: string }).message)
    .filter((message) => message.includes("fast-forward"));
}

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("registered spur.yaml changed by a fast-forward", () => {
  it("refreshes retained trigger permissions only when automation activates", async () => {
    const sessionId = "demo-1";
    const origin = `${JSON.stringify(["demo", "nightly", "audit", "old:occurrence"])}:0`;
    const birthRequest = { project: "demo", prompt: "audit sessions", allowedTriggers: ["review"] };
    const policyYaml = (port: number, root: string, allowlist: string) =>
      yaml(port, root, false)
        .replace("    triggers:", "      watch: {type: github, runOnStart: false}\n    triggers:")
        .replace(
          "          prompt: audit sessions",
          `          prompt: audit sessions${allowlist}`,
        ) +
      "\n      review: {source: watch, event: 'github:label_added', send: {interrupt: false}}\n";
    const deny = "\n          allowedTriggers: []";
    const permit = "\n          allowedTriggers: [review]";
    const { root, port, configPath, dataDir, server } = await boot(async (fixture) => {
      await writeFile(fixture.configPath, policyYaml(fixture.port, fixture.root, deny));
      const record: SessionRecord = {
        id: sessionId,
        project: "demo",
        agent: "claude",
        prompt: birthRequest.prompt,
        branch: "feature/check",
        worktree: false,
        worktreePath: join(fixture.root, "repo"),
        tmuxSession: `fixture-${sessionId}`,
        launchCommand: "claude",
        status: "stopped",
        stopReason: "manual_pause",
        retainInList: true,
        createdAt: "2026-12-30T12:00:00Z",
        updatedAt: "2026-12-30T12:00:00Z",
        allowedTriggers: ["review"],
        triggerBirthKey: origin,
        triggerBirthRequest: birthRequest,
      };
      writeSession(fixture.dataDir, record);
      writeSession(fixture.dataDir, { ...record, id: "demo-2", triggerBirthKey: "api:manual" });
      writeSession(fixture.dataDir, {
        ...record,
        id: "demo-3",
        triggerBirthKey: origin.replace("nightly", "other"),
      });
    });
    const log = () => readFile(join(dataDir, "events.jsonl"), "utf8");
    const updates = async () =>
      (await log()).split("\n").filter((line) => line.includes('"trigger.permissions.updated"'));
    const readPolicy = async (id: string) => {
      const response = await fetch(`http://127.0.0.1:${port}/sessions/${id}`);
      expect(response.status).toBe(200);
      return ((await response.json()) as SessionView).allowedTriggers;
    };
    let rejectStartup!: () => void;
    const keepStartupPending = new Promise<void>((_resolve, reject) => {
      rejectStartup = () => reject(new Error("candidate source startup failed"));
    });
    let staged = false;
    try {
      const oldGuard = activation.guards[0]!;
      expect(await readPolicy(sessionId)).toEqual([]);
      expect(await readPolicy("demo-2")).toEqual(["review"]);
      expect(await readPolicy("demo-3")).toEqual(["review"]);
      expect(await updates()).toHaveLength(1);
      expect(oldGuard(sessionId, "review")).toBe(false);
      activation.beforeSources = async (deps) => {
        activation.beforeSources = undefined;
        deps.bus.emit({
          name: "github:label_added",
          occurrenceId: "during-candidate-startup",
          projectId: "demo",
          sourceId: "watch",
          data: {
            sessionId,
            prNumber: 42,
            prTitle: "Review retained permissions",
            repo: "acme/app",
            prUrl: "https://github.com/acme/app/pull/42",
            signals: [
              {
                key: "label_added:1",
                kind: "label_added",
                label: "review:requested",
                text: "Review requested",
              },
            ],
          },
        });
        staged = true;
        await keepStartupPending;
      };
      await writeFile(configPath, policyYaml(port, root, permit));
      const failed = emitAndAck(server, "demo", configPath);
      await until(
        async () => staged && readPendingSendBatches(dataDir).has(`demo:review:${sessionId}`),
      );
      expect(oldGuard(sessionId, "review")).toBe(false);
      expect(await updates()).toHaveLength(1);
      expect(await log()).not.toContain('"reason":"trigger_not_allowed"');
      rejectStartup();
      expect(await failed).toBe(false);
      expect(oldGuard(sessionId, "review")).toBe(false);
      expect(readPendingSendBatches(dataDir).has(`demo:review:${sessionId}`)).toBe(true);
      expect(await updates()).toHaveLength(1);

      expect(await emitAndAck(server, "demo", configPath)).toBe(true);
      expect(oldGuard(sessionId, "review")).toBe(true);
      expect(await readPolicy(sessionId)).toEqual(["review"]);
      const listResponse = await fetch(`http://127.0.0.1:${port}/sessions`);
      const list = (await listResponse.json()) as SessionView[];
      expect(list.find(({ id }) => id === sessionId)?.allowedTriggers).toEqual(["review"]);
      expect(await updates()).toHaveLength(2);
      expect((await updates())[1]).toContain('"before":[],"after":["review"]');

      await writeFile(configPath, policyYaml(port, root, ""));
      expect(await emitAndAck(server, "demo", configPath)).toBe(true);
      expect(await readPolicy(sessionId)).toBeUndefined();
      expect(oldGuard(sessionId, "other-send")).toBe(true);
      expect(await updates()).toHaveLength(3);
      expect(await emitAndAck(server, "demo", configPath)).toBe(true);
      expect(await updates()).toHaveLength(3);
      await writeFile(
        configPath,
        policyYaml(port, root, "").replace("      audit:", "      renamed:"),
      );
      expect(await emitAndAck(server, "demo", configPath)).toBe(true);
      expect(await readPolicy(sessionId)).toEqual(["review"]);
      expect(await updates()).toHaveLength(4);
      expect(readSession(dataDir, sessionId)).toMatchObject({
        triggerBirthKey: origin,
        triggerBirthRequest: birthRequest,
        allowedTriggers: ["review"],
      });
    } finally {
      if (staged) rejectStartup();
      await server.stop();
    }
  });

  it("reloads the registry once and ignores an unchanged file", async () => {
    const { root, port, configPath, dataDir, server } = await boot();
    try {
      expect(await triggerIds(port)).toEqual(["audit"]);
      await writeFile(configPath, yaml(port, root, true), "utf8");
      const acknowledged: boolean[] = [];
      server.projectConfigChanges.emit({
        projectId: "demo",
        configPath,
        acknowledge: (reloaded) => acknowledged.push(reloaded),
      });
      await until(async () => (await reloadMessages(dataDir)).length === 1);
      expect(acknowledged).toEqual([true]);
      expect(await triggerIds(port)).toEqual(["audit", "extra"]);
      expect((await reloadMessages(dataDir))[0]).toContain(
        `after defaultBranch fast-forward changed ${configPath}`,
      );

      server.projectConfigChanges.emit({ projectId: "demo", configPath, acknowledge: () => {} });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await reloadMessages(dataDir)).toHaveLength(1);
    } finally {
      await server.stop();
    }
  });

  it("keeps the active projects and acknowledges failure when the registered config turns invalid", async () => {
    const { root, port, dataDir, server } = await boot();
    try {
      const otherPath = join(root, "other", "spur.yaml");
      await mkdir(join(root, "other"), { recursive: true });
      const valid = [
        "projects:",
        "  other:",
        `    path: ${join(root, "repo")}`,
        "    sources:",
        "      nightly: {type: cron, schedule: '0 3 * * *', runOnStart: false}",
        "    triggers:",
        "      audit:",
        "        source: nightly",
        "        event: cron:tick",
        "        spawn:",
        "          prompt: other prompt",
        "",
      ].join("\n");
      await writeFile(otherPath, valid, "utf8");
      const connected = await fetch(`http://127.0.0.1:${port}/projects/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ configPath: otherPath }),
      });
      expect(connected.status).toBe(200);
      const listed = async () =>
        (
          (await (
            await fetch(`http://127.0.0.1:${port}/projects/cron?project=other`)
          ).json()) as CronJobsResponse
        ).projects.map((project) => project.projectId);

      await writeFile(otherPath, "projects: [unclosed\n", "utf8");
      const acknowledged: boolean[] = [];
      server.projectConfigChanges.emit({
        projectId: "other",
        configPath: otherPath,
        acknowledge: (reloaded) => acknowledged.push(reloaded),
      });
      await until(async () => acknowledged.length === 1);
      expect(acknowledged).toEqual([false]);
      expect(await listed()).toEqual(["other"]);
      expect(await reloadMessages(dataDir)).toEqual([]);
      const log = await readFile(join(dataDir, "events.jsonl"), "utf8");
      expect(log).toContain("Fast-forward reload failed; previous config restored");
    } finally {
      await server.stop();
    }
  });

  async function connectProject(
    root: string,
    port: number,
    dir: string,
    projectId: string,
  ): Promise<string> {
    const configPath = join(root, dir, "spur.yaml");
    await mkdir(join(root, dir), { recursive: true });
    await writeFile(configPath, projectYaml(root, projectId), "utf8");
    const connected = await fetch(`http://127.0.0.1:${port}/projects/connect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ configPath }),
    });
    expect(connected.status).toBe(200);
    return configPath;
  }

  async function hasProject(port: number, projectId: string): Promise<boolean> {
    const response = await fetch(`http://127.0.0.1:${port}/projects/cron?project=${projectId}`);
    if (response.status !== 200) return false;
    return ((await response.json()) as CronJobsResponse).projects.some(
      (project) => project.projectId === projectId,
    );
  }

  async function emitAndAck(
    server: Awaited<ReturnType<typeof boot>>["server"],
    projectId: string,
    configPath: string,
  ): Promise<boolean> {
    const acknowledged: boolean[] = [];
    server.projectConfigChanges.emit({
      projectId,
      configPath,
      acknowledge: (reloaded) => acknowledged.push(reloaded),
    });
    await until(async () => acknowledged.length === 1);
    return acknowledged[0]!;
  }

  it("refuses a reload that would drop an active registration whose directory is gone", async () => {
    const { root, port, dataDir, server } = await boot();
    try {
      const otherPath = await connectProject(root, port, "other", "other");
      await rm(join(root, "other"), { recursive: true });
      expect(await emitAndAck(server, "other", otherPath)).toBe(false);
      expect(await hasProject(port, "other")).toBe(true);
      const log = await readFile(join(dataDir, "events.jsonl"), "utf8");
      expect(log).toContain("Fast-forward reload failed; previous config restored");
      expect(log).toContain("spur disconnect");
    } finally {
      await server.stop();
    }
  });

  it("suggests restore or disconnect, not connect, when the config file became a directory", async () => {
    const { root, port, dataDir, server } = await boot();
    try {
      const otherPath = await connectProject(root, port, "other", "other");
      await rm(otherPath);
      await mkdir(otherPath);
      expect(await emitAndAck(server, "other", otherPath)).toBe(false);
      expect(await hasProject(port, "other")).toBe(true);
      const log = await readFile(join(dataDir, "events.jsonl"), "utf8");
      expect(log).toContain("is not a config file; restore it");
      expect(log).toContain(`spur disconnect ${otherPath}`);
      expect(log).not.toContain(`spur connect ${otherPath}`);
    } finally {
      await server.stop();
    }
  });

  it("refuses dropping a project whose id is an inherited object key", async () => {
    const { root, port, dataDir, server } = await boot();
    try {
      const otherPath = await connectProject(root, port, "other", "constructor");
      expect(Object.hasOwn(server.config.projects, "constructor")).toBe(true);
      await writeFile(otherPath, projectYaml(root, "renamed"), "utf8");
      expect(await emitAndAck(server, "constructor", otherPath)).toBe(false);
      expect(Object.hasOwn(server.config.projects, "constructor")).toBe(true);
      const log = await readFile(join(dataDir, "events.jsonl"), "utf8");
      expect(log).toContain("would drop constructor");
    } finally {
      await server.stop();
    }
  });

  it("refuses a reload when a conflict marks another registration invalid", async () => {
    const { root, port, server } = await boot();
    try {
      const first = await connectProject(root, port, "first", "first");
      await connectProject(root, port, "second", "second");
      await writeFile(first, projectYaml(root, "second"), "utf8");
      expect(await emitAndAck(server, "first", first)).toBe(false);
      expect(await hasProject(port, "first")).toBe(true);
      expect(await hasProject(port, "second")).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("reloads a healthy config while an unrelated registration is already broken", async () => {
    const { root, port, server } = await boot();
    try {
      // The broken registration contributes no project, so refusing would protect nothing.
      const brokenPath = join(root, "broken", "spur.yaml");
      await mkdir(join(root, "broken"), { recursive: true });
      await writeFile(brokenPath, "projects: [unclosed\n", "utf8");
      const connected = await fetch(`http://127.0.0.1:${port}/projects/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ configPath: brokenPath }),
      });
      expect(connected.status).toBe(200);
      const healthyPath = await connectProject(root, port, "healthy", "healthy");
      await writeFile(
        healthyPath,
        projectYaml(root, "healthy").replace("other prompt", "edited prompt"),
        "utf8",
      );
      expect(await emitAndAck(server, "healthy", healthyPath)).toBe(true);
      expect(await hasProject(port, "healthy")).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("names the dropped project, not an unrelated broken registration, when a removal is refused", async () => {
    const { root, port, dataDir, server } = await boot();
    try {
      const brokenPath = join(root, "broken", "spur.yaml");
      await mkdir(join(root, "broken"), { recursive: true });
      await writeFile(brokenPath, "projects: [unclosed\n", "utf8");
      await fetch(`http://127.0.0.1:${port}/projects/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ configPath: brokenPath }),
      });
      const healthyPath = await connectProject(root, port, "healthy", "healthy");
      await writeFile(healthyPath, projectYaml(root, "renamed"), "utf8");
      expect(await emitAndAck(server, "healthy", healthyPath)).toBe(false);
      const log = await readFile(join(dataDir, "events.jsonl"), "utf8");
      expect(log).toContain("would drop healthy");
      expect(log).not.toContain(
        `Fast-forward reload failed; previous config restored: ${brokenPath}`,
      );
      expect(log).not.toMatch(/Fast-forward reload failed[^"]*broken\/spur\.yaml/);
    } finally {
      await server.stop();
    }
  });

  it("refuses a reload that would hand an active project to a duplicate registration", async () => {
    const { root, port, dataDir, server } = await boot();
    try {
      const ownerPath = await connectProject(root, port, "owner", "shared");
      const duplicatePath = join(root, "duplicate", "spur.yaml");
      await mkdir(join(root, "duplicate"), { recursive: true });
      await writeFile(
        duplicatePath,
        projectYaml(root, "shared").replace("audit:", "takeover:"),
        "utf8",
      );
      const connected = await fetch(`http://127.0.0.1:${port}/projects/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ configPath: duplicatePath }),
      });
      expect(connected.status).toBe(200);
      expect(server.getProjectOwners()["shared"]).toBe(ownerPath);
      await writeFile(ownerPath, "projects: [unclosed\n", "utf8");
      expect(await emitAndAck(server, "shared", ownerPath)).toBe(false);
      expect(server.getProjectOwners()["shared"]).toBe(ownerPath);
      expect(server.config.projects["shared"]).toBeDefined();
      const log = await readFile(join(dataDir, "events.jsonl"), "utf8");
      expect(log).toContain("Fast-forward reload failed; previous config restored");
      expect(log).toContain("spur connect");
    } finally {
      await server.stop();
    }
  });

  it("applies an owner-only change on connect so the replacement can then fast-forward", async () => {
    const { root, port, server } = await boot();
    try {
      const ownerPath = await connectProject(root, port, "owner", "shared");
      const replacementPath = await connectProject(root, port, "replacement", "shared");
      expect(server.getProjectOwners()["shared"]).toBe(ownerPath);
      await writeFile(ownerPath, "projects: [unclosed\n", "utf8");
      const connected = await fetch(`http://127.0.0.1:${port}/projects/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ configPath: replacementPath }),
      });
      expect(connected.status).toBe(200);
      expect(server.getProjectOwners()["shared"]).toBe(replacementPath);
      await writeFile(
        replacementPath,
        projectYaml(root, "shared").replace("other prompt", "edited prompt"),
        "utf8",
      );
      expect(await emitAndAck(server, "shared", replacementPath)).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("still reloads a registered config change that keeps every project", async () => {
    const { root, port, server } = await boot();
    try {
      const otherPath = await connectProject(root, port, "other", "other");
      await writeFile(
        otherPath,
        projectYaml(root, "other").replace("other prompt", "edited prompt"),
        "utf8",
      );
      expect(await emitAndAck(server, "other", otherPath)).toBe(true);
      expect(await hasProject(port, "other")).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("runs no reload after stop()", async () => {
    const { root, port, configPath, dataDir, server } = await boot();
    await server.stop();
    await writeFile(configPath, yaml(port, root, true), "utf8");
    server.projectConfigChanges.emit({ projectId: "demo", configPath, acknowledge: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await reloadMessages(dataDir)).toEqual([]);
  });

  it("drops a queued reload when shutdown begins before the gate frees", async () => {
    const { root, port, configPath, dataDir, server } = await boot();
    let patch: Promise<Response> | undefined;
    let stopping: Promise<void> | undefined;
    try {
      const url = `http://127.0.0.1:${port}/projects/cron/edit?project=demo&source=nightly&trigger=audit`;
      const draft = (await (await fetch(url)).json()) as CronJobEditDraft;
      teardownBlock.arm();
      patch = fetch(url, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          revision: draft.revision,
          schedule: draft.schedule,
          blocks: [{ ...draft.blocks[0], prompt: "edited prompt" }],
        }),
      });
      await teardownBlock.entered;
      await writeFile(configPath, yaml(port, root, true), "utf8");
      server.projectConfigChanges.emit({ projectId: "demo", configPath, acknowledge: () => {} });
      stopping = server.stop();
      teardownBlock.release();
      await stopping;
      await patch.catch(() => undefined);
      expect(await reloadMessages(dataDir)).toEqual([]);
    } finally {
      teardownBlock.release();
      await stopping?.catch(() => undefined);
      await server.stop();
    }
  });
});
