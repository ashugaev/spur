import { expect, it, vi } from "vitest";
import { bindBacklogReader } from "../../src/backlog/providers.js";
import { fetchJiraIssues } from "../../src/jira.js";
import type { BacklogConfig, JiraSourceConfig } from "../../src/types.js";

vi.mock("../../src/jira.js", () => ({ fetchJiraIssues: vi.fn() }));

const binding: BacklogConfig = {
  provider: "jira",
  source: "issues",
  query: "project = OPS",
  intervalMs: 60_000,
  runOnStart: false,
};

it("skips a missing or incompatible connection before scheduling a reader", () => {
  expect(bindBacklogReader(binding, undefined)).toBeUndefined();
  expect(
    bindBacklogReader(binding, {
      type: "cron",
      schedule: "* * * * *",
      enabled: true,
      runOnStart: false,
    }),
  ).toBeUndefined();
});

it("binds independent lazy backlog queries to one Jira connection", async () => {
  const connection: JiraSourceConfig = {
    type: "jira",
    baseUrl: "https://jira.invalid",
    email: "bot@example.invalid",
    token: "fixture-only",
    query: "project = SOURCE",
    maxResults: 7,
    emitExisting: false,
    intervalMs: 60_000,
    runOnStart: false,
  };
  const ops = bindBacklogReader(binding, connection);
  const dev = bindBacklogReader({ ...binding, query: "project = DEV" }, connection);
  if (!ops || !dev) throw new Error("Expected two bound readers");
  expect(fetchJiraIssues).not.toHaveBeenCalled();

  const failure = new Error("unavailable");
  const fetch = vi.mocked(fetchJiraIssues);
  fetch.mockRejectedValueOnce(failure).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
  await expect(ops()).rejects.toBe(failure);
  await expect(dev()).resolves.toEqual({ items: [] });
  await expect(ops()).resolves.toEqual({ items: [] });
  expect(fetch.mock.calls.map(([request]) => [request.jql, request.maxResults])).toEqual([
    ["project = OPS", 100],
    ["project = DEV", 100],
    ["project = OPS", 100],
  ]);
});
