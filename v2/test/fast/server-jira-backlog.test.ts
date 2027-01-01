import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type * as WebhookModule from "../../src/event-sources/webhook.js";
import { startServer } from "../../src/server.js";
import { taskTokenVerifier } from "../../src/task-authority.js";
import { migrateTaskIssueClaims } from "../../src/task-issue-claims.js";
import { TaskStore, type TaskTransaction } from "../../src/task-store.js";
import { cleanupTrackedTempDirs, createTempDir, findFreePort } from "../helpers/common.js";

const stops: (() => Promise<void>)[] = [];
const realFetch = globalThis.fetch;
const site = "https://jira.example.test/jira";
const jiraSearch = "/jira/rest/api/3/search/jql";
const take = { project: "api", backlogId: "triage", externalId: "42", action: "take" };
const operatorToken = "fixture-project-operator-token-00000001";
const memberToken = "fixture-project-member-token-00000002";
const wrongProjectToken = "fixture-other-operator-token-00000003";

const block = vi.hoisted(() => ({
  start: async (): Promise<void> => {},
}));

vi.mock("../../src/event-sources/webhook.js", async (load) => {
  const actual = await load<typeof WebhookModule>();
  return {
    ...actual,
    webhookSourceModule: {
      ...actual.webhookSourceModule,
      start: async () => {
        await block.start();
        return { stop() {} };
      },
    },
  };
});

afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
  vi.unstubAllGlobals();
  block.start = async () => {};
  await cleanupTrackedTempDirs();
});

function jiraIssue(id: string, key = `DEMO-${id}`, summary = `Issue ${id}`) {
  return { id, key, fields: { summary } };
}

function barrier() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function stubJira(search: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const request = vi.fn(search);
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.pathname === jiraSearch ? request(url, init) : realFetch(input, init);
  });
  return request;
}

function readStore<T>(dataDir: string, fn: (tx: TaskTransaction) => T): T {
  const store = new TaskStore(dataDir);
  try {
    return store.transaction(fn);
  } finally {
    store.close();
  }
}

function writePrincipals(dataDir: string): Promise<void> {
  return writeFile(
    join(dataDir, "task-principals.json"),
    JSON.stringify({
      principals: [
        {
          id: "owner",
          projects: { api: "project-operator" },
          verifier: taskTokenVerifier(operatorToken),
        },
        { id: "member", projects: { api: "member" }, verifier: taskTokenVerifier(memberToken) },
        {
          id: "other",
          projects: { other: "project-operator" },
          verifier: taskTokenVerifier(wrongProjectToken),
        },
      ],
    }),
    { mode: 0o600 },
  );
}

function jiraProject(
  repo: string,
  mode = "",
  project = "api",
  baseUrl = site,
  backlogId = "triage",
): string {
  return `
  ${project}:
    path: ${repo}
    sources:
      jira:
        type: jira
        baseUrl: ${baseUrl}
        email: bot@example.test
        token: fixture-only
        ${mode}
    backlog:
      ${backlogId}:
        source: jira
        query: project = DEMO
`;
}

async function fixture() {
  const root = await createTempDir("spur-server-jira-");
  const dataDir = join(root, "data");
  const repo = join(root, "repo");
  await mkdir(dataDir);
  await mkdir(repo);
  const port = await findFreePort();
  const configPath = join(root, "spur.yaml");
  const writeProjects = async (projects: string) => {
    await writeFile(
      configPath,
      `server:
  host: 127.0.0.1
  port: ${port}
dataDir: ${dataDir}
worktreeDir: ${join(root, "worktrees")}
projects:${projects}
`,
    );
  };
  const boot = async (projects: string) => {
    await writeProjects(projects);
    const server = await startServer(configPath, { info: () => undefined, warn: () => undefined });
    stops.push(() => server.stop());
    return server;
  };
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const response = await realFetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}`, "x-spur-origin": "cli" } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return {
    root,
    dataDir,
    repo,
    configPath,
    boot,
    call,
    writeProjects,
    bind: (body: unknown = take, token?: string) =>
      call("POST", "/backlog/jira/bindings", body, token),
  };
}

it("verifies the backlog for each manual binding and preserves linked task fields", async () => {
  let issues = [jiraIssue("42"), jiraIssue("43")];
  const search = stubJira(() => Response.json({ issues }));
  const { bind, boot, call, repo, dataDir } = await fixture();
  await boot(
    jiraProject(repo, "", "api", "https://Jira.Example.Test:443/jira/") +
      jiraProject(repo, "", "other") +
      jiraProject(repo, "", "distinct", "https://another.example.test/jira"),
  );

  const created = await call("POST", "/tasks", { project: "api", title: "Manual task" });
  const link = { ...take, externalId: "43", action: "link", taskId: "1" };
  expect(await bind(link)).toMatchObject({
    status: 201,
    body: { task: created.body.task, binding: { action: "link", taskId: "1" } },
  });
  expect(await bind({ ...link, taskId: "9" })).toMatchObject({ status: 409 });
  expect(await bind({ ...take, externalId: "43" })).toMatchObject({ status: 409 });
  expect(await bind()).toMatchObject({
    status: 201,
    body: {
      binding: { provider: "jira", issueId: "42", project: "api", taskId: "2", action: "take" },
      task: { title: "Issue 42", links: [{ kind: "ticket", url: `${site}/browse/DEMO-42` }] },
    },
  });
  issues = [jiraIssue("42", "RENAMED-42")];
  expect(await bind()).toMatchObject({ status: 200, body: { replayed: true } });
  expect(await bind({ ...take, project: "other" })).toMatchObject({ status: 409 });
  expect(await bind({ ...take, project: "distinct" })).toMatchObject({ status: 201 });
  issues = [];
  expect(await bind()).toMatchObject({ status: 404, body: { code: "issue_not_in_backlog" } });
  expect(await bind({ ...take, externalId: " " })).toMatchObject({ status: 400 });
  expect(await bind({ ...take, backlogId: "unknown" })).toMatchObject({
    status: 404,
    body: { code: "jira_backlog_not_configured" },
  });
  search.mockResolvedValueOnce(new Response("private Jira data", { status: 401 }));
  expect(await bind()).toEqual({
    status: 503,
    body: { code: "jira_unavailable", error: "Jira Backlog is unavailable" },
  });
  expect(readStore(dataDir, (tx) => tx.db.prepare("SELECT * FROM task_queue_tasks").all())).toEqual(
    [],
  );
  expect(await call("GET", "/sessions")).toEqual({ status: 200, body: [] });
});

it("requires a verified project operator for protected claims, including replay", async () => {
  const search = stubJira(() => Response.json({ issues: [jiraIssue("42"), jiraIssue("43")] }));
  const { bind, boot, call, repo, dataDir } = await fixture();
  await writePrincipals(dataDir);
  await boot(jiraProject(repo));
  expect(
    await call("POST", "/tasks", { project: "api", title: "Enroll" }, operatorToken),
  ).toMatchObject({ status: 201 });
  for (const token of [undefined, memberToken, wrongProjectToken]) {
    for (const externalId of ["42", "absent"]) {
      expect(await bind({ ...take, externalId }, token)).toMatchObject({
        status: 403,
        body: { code: "task_forbidden" },
      });
    }
  }
  expect(search).not.toHaveBeenCalled();
  expect(await bind(take, operatorToken)).toMatchObject({ status: 201 });
  expect(await bind()).toMatchObject({ status: 403 });
  expect(search).toHaveBeenCalledTimes(1);
  expect(await bind(take, operatorToken)).toMatchObject({ status: 200 });
  const link = { ...take, externalId: "43", action: "link", taskId: "1" };
  expect(await bind(link)).toMatchObject({ status: 403 });
  expect(search).toHaveBeenCalledTimes(2);
  expect(await bind(link, operatorToken)).toMatchObject({ status: 201 });
  expect(
    readStore(dataDir, (tx) =>
      tx.db.prepare("SELECT task_id FROM task_queue_tasks WHERE enrolled = 1").all(),
    ),
  ).toEqual([{ task_id: "1" }]);
});

it("rechecks operator authority if the project becomes protected during a Jira search", async () => {
  const started = barrier();
  const respond = barrier();
  stubJira(async () => {
    started.release();
    await respond.promise;
    return Response.json({ issues: [jiraIssue("42")] });
  });
  const { bind, boot, call, repo, dataDir } = await fixture();
  await writePrincipals(dataDir);
  await boot(jiraProject(repo));
  const pending = bind();
  await started.promise;
  try {
    expect(TaskStore.exists(dataDir)).toBe(false);
    expect(
      await call("POST", "/tasks", { project: "api", title: "Protect" }, operatorToken),
    ).toMatchObject({ status: 201 });
  } finally {
    respond.release();
  }
  expect(await pending).toMatchObject({ status: 403, body: { code: "task_forbidden" } });
  expect(await call("GET", "/tasks?project=api")).toMatchObject({
    status: 200,
    body: { tasks: [{ id: "1", title: "Protect" }] },
  });
});

it("accepts configured project and backlog IDs longer than 64 characters", async () => {
  const search = stubJira(() => Response.json({ issues: [jiraIssue("42")] }));
  const { bind, boot, repo } = await fixture();
  const project = "project-".padEnd(80, "x");
  const backlogId = "backlog-".padEnd(80, "x");
  await boot(jiraProject(repo, "", project, site, backlogId));
  expect(await bind({ ...take, project: "bad/project", backlogId })).toMatchObject({ status: 400 });
  expect(await bind({ ...take, project, backlogId: "bad.backlog" })).toMatchObject({ status: 400 });
  expect(search).not.toHaveBeenCalled();
  expect(await bind({ ...take, project, backlogId })).toMatchObject({
    status: 201,
    body: { binding: { project, taskId: "1" } },
  });
});

it("clips Jira task titles at whole code points for manual and source-created tasks", async () => {
  const clipped = "a".repeat(199);
  const exact = `${"b".repeat(198)}🙂`;
  stubJira(() =>
    Response.json({
      issues: [
        jiraIssue("42", "DEMO-42", `${clipped}🙂 extra`),
        jiraIssue("43", "DEMO-43", `${clipped}🙂 extra`),
        jiraIssue("44", "DEMO-44", `${exact} extra`),
      ],
    }),
  );
  const { bind, boot, repo, dataDir } = await fixture();
  const manual = await boot(jiraProject(repo));
  expect(await bind()).toMatchObject({ status: 201, body: { task: { title: clipped } } });
  await manual.stop();
  await boot(jiraProject(repo, "query: project = DEMO\n        taskIntake: true"));
  await vi.waitFor(() => {
    const titles = readStore(dataDir, (tx) =>
      tx.db.prepare("SELECT title FROM tasks ORDER BY id").all(),
    );
    expect(titles).toEqual([{ title: clipped }, { title: clipped }, { title: exact }]);
  });
});

it.each([2, 101])(
  "enforces the task source page limit %i and preserves manual claims on restart",
  async (configuredLimit) => {
    const issues = Array.from({ length: 102 }, (_, index) => jiraIssue(String(42 + index)));
    const search = stubJira(() => Response.json({ issues }));
    const { bind, boot, call, repo, dataDir } = await fixture();
    await writePrincipals(dataDir);
    const legacy = await boot(jiraProject(repo));
    expect(await bind()).toMatchObject({ status: 201 });
    expect(
      await call("PUT", "/tasks/api/agents/jira-review", {
        expectedRevision: 0,
        name: "Jira review",
        runtime: "codex",
        prompt: "Review issue",
      }),
    ).toMatchObject({ status: 201 });
    expect(
      await call(
        "PUT",
        "/tasks/api/queue/policy",
        {
          expectedRevision: 0,
          rules: [
            {
              id: "sample",
              statuses: ["backlog"],
              agents: ["jira-review"],
              trigger: { kind: "create" },
            },
          ],
        },
        operatorToken,
      ),
    ).toMatchObject({ status: 200 });
    await legacy.stop();
    const optedIn = jiraProject(
      repo,
      `query: project = DEMO
        taskIntake: true
        maxResults: ${configuredLimit}`,
    );
    const count = Math.min(configuredLimit, 100);
    const claims = () =>
      readStore(dataDir, (tx) =>
        tx.db
          .prepare(
            "SELECT issue_id, task_id FROM task_issue_claims ORDER BY CAST(issue_id AS INTEGER)",
          )
          .all(),
      );
    const enrollments = () =>
      readStore(dataDir, (tx) =>
        tx.db
          .prepare(
            "SELECT task_id FROM task_queue_tasks WHERE enrolled = 1 ORDER BY CAST(task_id AS INTEGER)",
          )
          .all(),
      );
    const occurrences = () =>
      readStore(dataDir, (tx) =>
        tx.db
          .prepare(
            "SELECT task_id, phase, edge FROM task_queue_occurrences ORDER BY CAST(task_id AS INTEGER)",
          )
          .all(),
      );
    const automated = await boot(optedIn);
    await vi.waitFor(() => expect(claims()).toHaveLength(count));
    expect(
      search.mock.calls.some(([url]) => url.searchParams.get("maxResults") === String(count)),
    ).toBe(true);
    expect(claims().at(-1)).toMatchObject({ issue_id: String(42 + count - 1) });
    expect(enrollments()).toHaveLength(count - 1);
    expect(enrollments()[0]).toEqual({ task_id: "2" });
    expect(occurrences()).toHaveLength(count - 1);
    expect(occurrences()[0]).toEqual({ task_id: "2", phase: "shadow", edge: "create:0" });
    expect(await bind({ ...take, externalId: "43" }, operatorToken)).toMatchObject({
      status: 200,
      body: { replayed: true, binding: { taskId: "2" } },
    });
    await automated.stop();
    const beforeRestart = search.mock.calls.length;
    await boot(optedIn);
    await vi.waitFor(() => expect(search.mock.calls.length).toBeGreaterThan(beforeRestart));
    expect(claims()).toHaveLength(count);
    expect(enrollments()).toHaveLength(count - 1);
    expect(occurrences()).toHaveLength(count - 1);
  },
);

it("waits for source group installation and drops the failed candidate before polling", async () => {
  const search = stubJira(() => Response.json({ issues: [jiraIssue("42")] }));
  const { boot, call, root, repo, dataDir } = await fixture();
  await boot(`\n  api:\n    path: ${repo}`);
  const entered = barrier();
  const later = barrier();
  block.start = async () => {
    entered.release();
    await later.promise;
    throw new Error("fixture later source failed");
  };
  const configPath = join(root, "candidate.yaml");
  const webhookPort = await findFreePort();
  await writeFile(
    configPath,
    `projects:${jiraProject(
      repo,
      `query: project = DEMO
        taskIntake: true
      later:
        type: webhook
        port: ${webhookPort}
        path: /hook
        secret: fixture-only-secret-value`,
      "candidate",
    )}`,
  );
  const connect = call("POST", "/projects/connect", { configPath });
  try {
    await Promise.race([
      entered.promise,
      connect.then((response) => {
        throw new Error(JSON.stringify(response));
      }),
    ]);
    expect(search).not.toHaveBeenCalled();
  } finally {
    later.release();
    expect((await connect).status).toBe(500);
  }
  expect(search).not.toHaveBeenCalled();
  expect(TaskStore.exists(dataDir)).toBe(false);
});

it("drops a Jira response delivered after its installed source was superseded", async () => {
  const started = barrier();
  const respond = barrier();
  const consumed = barrier();
  let firstPoll = true;
  const search = stubJira(async () => {
    if (!firstPoll) return Response.json({ issues: [] });
    firstPoll = false;
    started.release();
    await respond.promise;
    const response = Response.json({ issues: [jiraIssue("42")] });
    vi.spyOn(response, "text").mockImplementation(async () => {
      consumed.release();
      return JSON.stringify({ issues: [jiraIssue("42")] });
    });
    return response;
  });
  const { boot, call, root, repo, dataDir } = await fixture();
  await boot(
    jiraProject(
      repo,
      `query: project = DEMO
        taskIntake: true`,
    ),
  );
  await started.promise;
  try {
    const configPath = join(root, "extra.yaml");
    await writeFile(configPath, `projects:\n  extra:\n    path: ${repo}\n`);
    expect(await call("POST", "/projects/connect", { configPath })).toMatchObject({ status: 200 });
    expect(search.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(search).toHaveBeenCalledTimes(2);
  } finally {
    respond.release();
  }
  await consumed.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(TaskStore.exists(dataDir)).toBe(false);
});

it("refuses to bind after the backlog query it verified was replaced during fetch", async () => {
  const started = barrier();
  const respond = barrier();
  stubJira(async () => {
    started.release();
    await respond.promise;
    return Response.json({ issues: [jiraIssue("42")] });
  });
  const { bind, boot, configPath, repo, writeProjects, dataDir } = await fixture();
  const project = jiraProject(repo);
  const server = await boot(project);
  const pending = bind();
  await started.promise;
  try {
    await writeProjects(project.replace("query: project = DEMO", "query: project = REVIEW"));
    const acknowledged: boolean[] = [];
    server.projectConfigChanges.emit({
      projectId: "api",
      configPath,
      acknowledge: (reloaded) => acknowledged.push(reloaded),
    });
    await vi.waitFor(() => expect(acknowledged).toEqual([true]));
  } finally {
    respond.release();
    expect(await pending).toMatchObject({ status: 409, body: { code: "binding_conflict" } });
  }
  expect(TaskStore.exists(dataDir)).toBe(false);
});

it("rolls back the whole page after a failed claim and retries it on the next poll", async () => {
  const { boot, repo, dataDir } = await fixture();
  stubJira(() => Response.json({ issues: [jiraIssue("42"), jiraIssue("43")] }));
  readStore(dataDir, (tx) => {
    migrateTaskIssueClaims(tx);
    tx.db.exec(`
      CREATE TRIGGER reject_fixture_claim BEFORE INSERT ON task_issue_claims
      WHEN NEW.issue_id = '43' BEGIN SELECT RAISE(ABORT, 'fixture page failed'); END
    `);
  });
  await boot(
    jiraProject(
      repo,
      `query: project = DEMO
        taskIntake: true
        intervalMs: 100`,
    ),
  );
  await vi.waitFor(async () => {
    const logs = await readFile(join(dataDir, "events.jsonl"), "utf8");
    expect(logs).toContain("source.work_item_poll.error");
  });
  const count = () =>
    readStore(dataDir, (tx) =>
      tx.db
        .prepare(
          `
    SELECT (SELECT COUNT(*) FROM tasks) AS tasks,
      (SELECT COUNT(*) FROM task_issue_claims) AS claims,
      (SELECT COUNT(*) FROM task_queue_tasks WHERE enrolled = 1) AS enrolled
  `,
        )
        .get(),
    );
  expect(count()).toEqual({ tasks: 0, claims: 0, enrolled: 0 });
  readStore(dataDir, (tx) => tx.db.exec("DROP TRIGGER reject_fixture_claim"));
  await vi.waitFor(() => expect(count()).toEqual({ tasks: 2, claims: 2, enrolled: 2 }));
});
