import { mkdir, readFile, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseDocument } from "yaml";
import { SessionService } from "../../src/session-service.js";
import { startServer } from "../../src/server.js";
import type { CronJobEditDraft, CronJobsResponse, SessionView } from "../../src/types.js";
import * as hostMemory from "../../src/host-memory.js";
import {
  cleanupTrackedTempDirs,
  createTempDir,
  findFreePort,
  startOnFreePort,
} from "../helpers/common.js";

beforeEach(() => {
  // Cron editor assertions must not depend on the runner's memory pressure.
  vi.spyOn(hostMemory, "readHostMemory").mockReturnValue({
    totalBytes: 64_000_000_000,
    availableBytes: 32_000_000_000,
    swapTotalBytes: 8_000_000_000,
    swapFreeBytes: 8_000_000_000,
  });
  vi.spyOn(hostMemory, "readCgroupMemorySnapshot").mockReturnValue(null);
  vi.spyOn(hostMemory, "readCgroupPressure").mockReturnValue(null);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTrackedTempDirs();
});

async function startCronServer(configPath: string) {
  return startOnFreePort(
    (_port, path) => startServer(path, { info: () => undefined, warn: () => undefined }),
    async (port) => {
      const document = parseDocument(await readFile(configPath, "utf8"));
      const [parseError] = document.errors;
      if (parseError) throw parseError;
      document.setIn(["server", "port"], port);
      document.setIn(["projects", "demo", "sources", "hook", "port"], await findFreePort());
      await writeFile(configPath, document.toString(), "utf8");
      return configPath;
    },
  );
}

async function bootServer(
  options: {
    runOnStart?: boolean;
    prompt?: string;
    sibling?: boolean;
  } = {},
): Promise<{
  port: number;
  configPath: string;
  dataDir: string;
  stop: () => Promise<void>;
}> {
  const root = await createTempDir("spur-cron-jobs-server-");
  const repoDir = join(root, "repo");
  const dataDir = join(root, "data");
  await mkdir(repoDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const configPath = join(root, "spur.yaml");
  await writeFile(
    configPath,
    [
      "server:",
      "  host: 127.0.0.1",
      "  port: 1",
      `tmux: {socketName: ${basename(root)}}`,
      `dataDir: ${dataDir}`,
      `worktreeDir: ${join(root, "worktrees")}`,
      "projects:",
      "  demo:",
      `    path: ${repoDir}`,
      "    sources:",
      `      nightly: {type: cron, schedule: '0 3 * * *', runOnStart: ${options.runOnStart === true}}`,
      "      hook:",
      "        type: webhook",
      "        host: 127.0.0.1",
      "        port: 1",
      "        path: /hook",
      "        secret: webhook-secret-x",
      "    triggers:",
      "      audit:",
      "        source: nightly",
      "        event: cron:tick",
      "        spawn:",
      `          prompt: ${options.prompt ?? "audit sessions"}`,
      "          overrides: {worktree: true}",
      ...(options.sibling
        ? [
            "      sibling:",
            "        source: nightly",
            "        event: cron:tick",
            "        send: {prompt: sibling report}",
          ]
        : []),
      "  plain:",
      `    path: ${repoDir}`,
      "    sessionPrefix: plain",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(dataDir, "events.jsonl"),
    [
      {
        timestamp: "2026-10-27T03:00:00.000Z",
        event: "source.event.emitted",
        level: "info",
        projectId: "demo",
        sourceId: "nightly",
        details: { eventName: "cron:tick", type: "cron" },
      },
      {
        timestamp: "2026-10-27T03:00:02.000Z",
        event: "trigger.spawn.completed",
        level: "info",
        projectId: "demo",
        sourceId: "nightly",
        triggerId: "audit",
        sessionId: "demo-1",
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n")
      .concat("\n"),
    "utf8",
  );
  const { server, port } = await startCronServer(configPath);
  return { port, configPath, dataDir, stop: () => server.stop() };
}

describe("GET /projects/cron", () => {
  it("uses the active bootstrap and registered owner outside the working directory", async () => {
    const root = await createTempDir("spur-cron-registered-owner-");
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    await mkdir(dataDir);
    await mkdir(repoDir);
    const bootstrapPath = join(root, "instance.yaml");
    const ownerPath = join(repoDir, "spur.yaml");
    await writeFile(
      ownerPath,
      [
        "projects:",
        "  registered:",
        `    path: ${repoDir}`,
        "    sources:",
        "      yearly: {type: cron, schedule: '0 0 1 1 *', runOnStart: false}",
      ].join("\n"),
    );
    await writeFile(
      join(dataDir, "config-registry.json"),
      JSON.stringify({ configPaths: [ownerPath], unconfiguredProjects: [] }),
    );
    const { server, port } = await startOnFreePort(
      (_port, path) => startServer(path, { info: () => undefined, warn: () => undefined }),
      async (port) => {
        await writeFile(
          bootstrapPath,
          [
            "server:",
            "  host: 127.0.0.1",
            `  port: ${port}`,
            `tmux: {socketName: ${basename(root)}}`,
            `dataDir: ${dataDir}`,
            `worktreeDir: ${join(root, "worktrees")}`,
            "projects: {}",
          ].join("\n"),
        );
        return bootstrapPath;
      },
    );
    try {
      const response = await fetch(`http://127.0.0.1:${port}/projects/cron?project=registered`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        projects: [
          {
            projectId: "registered",
            owner: { state: "loaded", path: ownerPath, changed: false },
            sources: [{ sourceId: "yearly", schedule: "0 0 1 1 *", disk: "same" }],
          },
        ],
      });
    } finally {
      await server.stop();
    }
  });

  it("returns cron sources, triggers and last events, filters by project and 404s unknown ids", async () => {
    const { port, stop } = await bootServer();
    try {
      const all = await fetch(`http://127.0.0.1:${port}/projects/cron`);
      expect(all.status).toBe(200);
      const text = await all.text();
      expect(text).not.toContain("webhook-secret-x");
      expect(text).not.toContain("overrides");
      const body = JSON.parse(text) as CronJobsResponse;
      expect(body.eventsSince).toBe("2026-10-27T03:00:00.000Z");
      expect(body.projects).toHaveLength(1);
      expect(body.projects[0]).toMatchObject({
        projectId: "demo",
        projectName: "demo",
        owner: { state: "loaded", changed: false },
        sources: [
          {
            sourceId: "nightly",
            schedule: "0 3 * * *",
            runOnStart: false,
            disk: "same",
            recentTicks: ["2026-10-27T03:00:00.000Z"],
            triggers: [
              {
                triggerId: "audit",
                event: "cron:tick",
                disk: "same",
                action: { kind: "spawn", blocks: [{ prompt: "audit sessions" }] },
                recentActions: [
                  {
                    at: "2026-10-27T03:00:02.000Z",
                    event: "trigger.spawn.completed",
                    sessionId: "demo-1",
                    message: null,
                  },
                ],
              },
            ],
          },
        ],
      });

      const filtered = await fetch(`http://127.0.0.1:${port}/projects/cron?project=demo`);
      expect(((await filtered.json()) as CronJobsResponse).projects).toHaveLength(1);

      const knownWithoutCron = await fetch(`http://127.0.0.1:${port}/projects/cron?project=plain`);
      expect(knownWithoutCron.status).toBe(200);
      expect(((await knownWithoutCron.json()) as CronJobsResponse).projects).toEqual([]);

      const unknown = await fetch(`http://127.0.0.1:${port}/projects/cron?project=nope`);
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toEqual({ error: "Unknown project: nope" });
    } finally {
      await stop();
    }
  });
});

describe("GET/PATCH /projects/cron/edit", () => {
  it("saves YAML, applies runtime values, rejects stale revisions and validates narrow payloads", async () => {
    const { port, configPath, stop } = await bootServer();
    const url = `http://127.0.0.1:${port}/projects/cron/edit?project=demo&source=nightly&trigger=audit`;
    const patch = (body: unknown) =>
      fetch(url, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      const response = await fetch(url);
      expect(response.status).toBe(200);
      const draft = (await response.json()) as CronJobEditDraft;
      expect(JSON.stringify(draft)).not.toContain("webhook-secret-x");
      expect(JSON.stringify(draft)).not.toContain("overrides");
      const body = {
        revision: draft.revision,
        schedule: "0 4 * * *",
        blocks: [{ ...draft.blocks[0], prompt: "new disk prompt" }],
      };
      const saved = await patch(body);
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ saved: true, activation: "applied" });
      expect(await readFile(configPath, "utf8")).toContain("new disk prompt");
      const running = (await (
        await fetch(`http://127.0.0.1:${port}/projects/cron`)
      ).json()) as CronJobsResponse;
      expect(running.projects[0]!.owner).toMatchObject({ state: "loaded", changed: false });
      expect(running.projects[0]!.sources[0]).toMatchObject({
        schedule: "0 4 * * *",
        triggers: [{ action: { blocks: [{ prompt: "new disk prompt" }] } }],
      });
      expect((await patch(body)).status).toBe(409);
      const latest = (await (await fetch(url)).json()) as CronJobEditDraft;
      expect(latest.blocks[0]!.prompt).toBe("new disk prompt");
      const invalid = await patch({ ...body, revision: latest.revision, schedule: "invalid" });
      expect(invalid.status).toBe(422);
      expect(await invalid.json()).toEqual({
        error: "Invalid cron schedule.",
        code: "invalid_schedule",
        field: "schedule",
      });
      expect((await patch({ ...body, configPath: "other.yaml" })).status).toBe(400);
      expect((await fetch(`${url}&ignored=value`, { method: "PATCH", body: "{" })).status).toBe(
        400,
      );
      expect((await fetch(`http://127.0.0.1:${port}/projects/cron/edit?project=demo`)).status).toBe(
        400,
      );
      expect((await fetch(url.replace("trigger=audit", "trigger=removed"))).status).toBe(404);
    } finally {
      await stop();
    }
  });

  const spawnSpy = () =>
    vi
      .spyOn(SessionService.prototype, "spawn")
      .mockImplementation(
        async () => ({ id: "demo-1", status: "running" }) as unknown as SessionView,
      );
  const spawnedPrompts = (spy: ReturnType<typeof spawnSpy>): unknown[] =>
    spy.mock.calls.map(([request]) => request.prompt);
  const editUrl = (port: number) =>
    `http://127.0.0.1:${port}/projects/cron/edit?project=demo&source=nightly&trigger=audit`;
  const edit = async (port: number, prompt: string): Promise<Response> => {
    const draft = (await (await fetch(editUrl(port))).json()) as CronJobEditDraft;
    return fetch(editUrl(port), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        revision: draft.revision,
        schedule: draft.schedule,
        blocks: [{ ...draft.blocks[0], prompt }],
      }),
    });
  };

  it("fires the next tick with the same-size edited prompt and survives restart", async () => {
    const spy = spawnSpy();
    const { port, configPath, stop } = await bootServer({ runOnStart: true, prompt: "/mail" });
    try {
      await vi.waitFor(() => expect(spawnedPrompts(spy)).toEqual(["/mail"]));
      const saved = await edit(port, "$mail");
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ activation: "applied" });
      await vi.waitFor(() => expect(spawnedPrompts(spy)).toEqual(["/mail", "$mail"]));
      // Same values again: no-op reload, no source restart, no extra tick.
      const noop = await edit(port, "$mail");
      expect(await noop.json()).toMatchObject({ activation: "applied" });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(spawnedPrompts(spy)).toEqual(["/mail", "$mail"]);
    } finally {
      await stop();
    }
    spy.mockClear();
    const { server: restarted } = await startCronServer(configPath);
    try {
      await vi.waitFor(() => expect(spawnedPrompts(spy)).toEqual(["$mail"]));
    } finally {
      await restarted.stop();
    }
  });

  it("re-fires one runOnStart tick per save and uses each edit", async () => {
    const spy = spawnSpy();
    const { port, stop } = await bootServer({ runOnStart: true, prompt: "first" });
    try {
      await vi.waitFor(() => expect(spawnedPrompts(spy)).toEqual(["first"]));
      expect((await edit(port, "second")).status).toBe(200);
      await vi.waitFor(() => expect(spawnedPrompts(spy)).toEqual(["first", "second"]));
      expect((await edit(port, "third")).status).toBe(200);
      await vi.waitFor(() => expect(spawnedPrompts(spy)).toEqual(["first", "second", "third"]));
    } finally {
      await stop();
    }
  });

  it("pauses a shared source across reload and restart, then resumes its startup tick", async () => {
    const spy = spawnSpy();
    const fixture = await bootServer({ runOnStart: true, sibling: true });
    const { configPath, stop } = fixture;
    let port = fixture.port;
    const url = () => editUrl(port).replace("&trigger=audit", "");
    const readDraft = async () => (await (await fetch(url())).json()) as CronJobEditDraft;
    const readSource = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/projects/cron?project=demo`);
      expect(response.status).toBe(200);
      return ((await response.json()) as CronJobsResponse).projects[0]!.sources[0]!;
    };
    const setEnabled = async (enabled: boolean) => {
      const { revision, schedule, blocks } = await readDraft();
      const response = await fetch(url(), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision, schedule, blocks, enabled }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ enabled, activation: "applied" });
    };
    let ticks: string[];
    try {
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
      ticks = (await readSource()).recentTicks;
      await setEnabled(false);
      expect(await readFile(configPath, "utf8")).toContain("enabled: false");
      expect(await readDraft()).toMatchObject({ enabled: false, blocks: [] });
      expect(await readSource()).toMatchObject({
        enabled: false,
        recentTicks: ticks,
        triggers: [{ triggerId: "audit" }, { triggerId: "sibling" }],
      });
    } finally {
      await stop();
    }
    const { server: restarted, port: restartedPort } = await startCronServer(configPath);
    port = restartedPort;
    try {
      expect(await readSource()).toMatchObject({ enabled: false, recentTicks: ticks });
      expect(spy).toHaveBeenCalledTimes(1);
      await setEnabled(true);
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
      const resumed = await readSource();
      expect(resumed.enabled).toBe(true);
      expect(resumed.recentTicks.slice(1)).toEqual(ticks);
    } finally {
      await restarted.stop();
    }
  });

  it("resolves the owner after a disconnect lands mid-request and leaves the file untouched", async () => {
    const { port, stop } = await bootServer();
    const root = await createTempDir("spur-cron-disconnect-race-");
    const repoDir = join(root, "repo");
    await mkdir(repoDir, { recursive: true });
    const otherPath = join(root, "spur.yaml");
    await writeFile(
      otherPath,
      [
        "projects:",
        "  other:",
        `    path: ${repoDir}`,
        "    sources:",
        "      nightly: {type: cron, schedule: '0 3 * * *', runOnStart: false}",
        "    triggers:",
        "      audit:",
        "        source: nightly",
        "        event: cron:tick",
        "        spawn:",
        "          prompt: other prompt",
        "",
      ].join("\n"),
      "utf8",
    );
    const post = (path: string) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ configPath: otherPath }),
      });
    try {
      expect((await post("/projects/connect")).status).toBe(200);
      const url = `http://127.0.0.1:${port}/projects/cron/edit?project=other&source=nightly&trigger=audit`;
      const draft = (await (await fetch(url)).json()) as CronJobEditDraft;
      const before = await readFile(otherPath, "utf8");
      // Headers first, body after the disconnect: the request passes the ready check
      // against the connected registry but must resolve its owner after the disconnect.
      const patched = new Promise<number | undefined>((resolve, reject) => {
        const request = httpRequest(
          url,
          { method: "PATCH", headers: { "content-type": "application/json" } },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        );
        request.on("error", reject);
        request.flushHeaders();
        void (async () => {
          await new Promise((wait) => setTimeout(wait, 100));
          expect((await post("/projects/disconnect")).status).toBe(200);
          request.end(
            JSON.stringify({
              revision: draft.revision,
              schedule: draft.schedule,
              blocks: [{ ...draft.blocks[0], prompt: "too late" }],
            }),
          );
        })().catch(reject);
      });
      expect(await patched).toBe(404);
      expect(await readFile(otherPath, "utf8")).toBe(before);
    } finally {
      await stop();
    }
  });
});
