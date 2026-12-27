import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ghModule from "../../src/gh.js";
import type { SessionRecord } from "../../src/types.js";

const { ghMock, readCurrentBranchMock, readRemoteUrlsMock, readBranchDestinationMock } = vi.hoisted(
  () => ({
    ghMock: vi.fn(),
    readCurrentBranchMock: vi.fn(),
    readRemoteUrlsMock: vi.fn(),
    readBranchDestinationMock: vi.fn(),
  }),
);

vi.mock("../../src/gh.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ghModule>()),
  gh: ghMock,
}));
vi.mock("../../src/workspace.js", () => ({
  readCurrentBranch: readCurrentBranchMock,
  readRemoteUrls: readRemoteUrlsMock,
  readBranchDestination: readBranchDestinationMock,
}));
vi.mock("../../src/event-log.js", () => ({
  logSpurEvent: vi.fn(),
}));

const {
  closeSessionPr,
  deriveSessionSlots,
  listOpenPullRequests,
  discoverSessionPrBinding,
  normalizeSessionPrBinding,
  parseSessionPrBinding,
  resolveRepoSlug,
  resolveSessionPrBinding,
  viewSessionPrState,
} = await import("../../src/session-pr.js");
const { _resetPrLookupsForTests } = await import("../../src/pr-lookup.js");

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "api-a1b2",
    project: "api",
    workspaceId: overrides.workspaceId ?? "api-a1b2",
    agent: "claude",
    prompt: "fix the bug",
    branch: "feature/native-pr-binding",
    worktree: true,
    worktreePath: "/tmp/spur-worktrees/api-a1b2",
    tmuxSession: "api-a1b2",
    launchCommand: "claude",
    status: "running",
    createdAt: "2026-04-26T09:00:00.000Z",
    updatedAt: "2026-04-26T09:00:00.000Z",
    ...overrides,
  };
}

function headMetadata(
  headRefName: string,
  nameWithOwner = "acme/api",
  url = "https://github.com/acme/api/pull/42",
): string {
  return JSON.stringify({
    headRefName,
    headRepository: { nameWithOwner },
    headRepositoryOwner: { login: nameWithOwner.split("/")[0] },
    url,
  });
}

describe("session-pr", () => {
  beforeEach(() => {
    ghMock.mockReset();
    readCurrentBranchMock.mockReset().mockResolvedValue("feature/native-pr-binding");
    readBranchDestinationMock
      .mockReset()
      .mockImplementation(async (_path: string, branch: string) => ({
        status: "known",
        push: { url: "git@github.com:acme/api.git", branch },
        upstream: null,
      }));
    readRemoteUrlsMock
      .mockReset()
      .mockResolvedValue(new Map([["origin", "git@github.com:acme/api.git"]]));
    _resetPrLookupsForTests();
  });

  it("parses a GitHub PR URL into a native session binding", () => {
    expect(parseSessionPrBinding("https://github.com/acme/api/pull/42")).toEqual({
      number: 42,
      repo: "acme/api",
      url: "https://github.com/acme/api/pull/42",
    });
  });

  it("imports a legacy pr slot into session.pr and strips the generic link", () => {
    const normalized = normalizeSessionPrBinding(
      makeSession({
        slots: {
          title: "Investigate CI",
          titleSource: "manual",
          links: [
            { label: "tracker", url: "https://tracker.example.com/TASK-9" },
            { label: "pr", url: "https://github.com/acme/api/pull/42" },
          ],
        },
      }),
    );

    expect(normalized.pr).toEqual({
      number: 42,
      repo: "acme/api",
      url: "https://github.com/acme/api/pull/42",
    });
    expect(normalized.slots).toEqual({
      title: "Investigate CI",
      titleSource: "manual",
      links: [{ label: "tracker", url: "https://tracker.example.com/TASK-9" }],
    });
  });

  it("imports a legacy github-pr slot into session.pr and strips it from slots", () => {
    const normalized = normalizeSessionPrBinding(
      makeSession({
        slots: {
          title: "Investigate CI",
          links: [
            { label: "tracker", url: "https://tracker.example.com/TASK-9" },
            { label: "github-pr", url: "https://github.com/acme/api/pull/42" },
          ],
        },
      }),
    );

    expect(normalized.pr).toEqual({
      number: 42,
      repo: "acme/api",
      url: "https://github.com/acme/api/pull/42",
    });
    expect(normalized.slots).toEqual({
      title: "Investigate CI",
      links: [{ label: "tracker", url: "https://tracker.example.com/TASK-9" }],
    });
  });

  it("keeps non-GitHub pr links as generic slots", () => {
    const normalized = normalizeSessionPrBinding(
      makeSession({
        slots: {
          links: [{ label: "pr", url: "https://example.com/claude/pull/1" }],
        },
      }),
    );

    expect(normalized.pr).toBeUndefined();
    expect(normalized.slots).toEqual({
      links: [{ label: "pr", url: "https://example.com/claude/pull/1" }],
    });
    expect(deriveSessionSlots(normalized)).toEqual(normalized.slots);
  });

  it("collapses legacy github-pr aliases into generic pr slots for non-GitHub URLs", () => {
    const normalized = normalizeSessionPrBinding(
      makeSession({
        slots: {
          links: [{ label: "github-pr", url: "https://gitlab.com/acme/api/-/merge_requests/7" }],
        },
      }),
    );

    expect(normalized.pr).toBeUndefined();
    expect(normalized.slots).toEqual({
      links: [{ label: "pr", url: "https://gitlab.com/acme/api/-/merge_requests/7" }],
    });
  });

  it("derives the display pr link from the native binding", () => {
    expect(
      deriveSessionSlots(
        makeSession({
          pr: {
            number: 42,
            repo: "acme/api",
            url: "https://github.com/acme/api/pull/42",
          },
          slots: {
            titleSource: "manual",
            links: [{ label: "tracker", url: "https://tracker.example.com/TASK-9" }],
          },
        }),
      ),
    ).toEqual({
      titleSource: "manual",
      links: [
        { label: "tracker", url: "https://tracker.example.com/TASK-9" },
        { label: "pr", url: "https://github.com/acme/api/pull/42" },
      ],
    });
  });

  it("preserves a cleared manual title lock through normalization", () => {
    const normalized = normalizeSessionPrBinding(
      makeSession({
        slots: {
          titleSource: "manual",
          links: [],
        },
      }),
    );

    expect(normalized.slots).toEqual({
      titleSource: "manual",
      links: [],
    });
    expect(deriveSessionSlots(normalized)).toEqual(normalized.slots);
  });

  it.each([
    { headRepo: "other/api", host: "github.com", own: false },
    { headRepo: "acme/api", host: "ghe.example.com", own: false },
    { headRepo: "ACME/API", host: "github.com", own: true },
    { headRepo: "contributor/api", host: "github.com", own: true, fork: true },
  ])("checks bound head repository and host ($headRepo, $host)", async (case_) => {
    readRemoteUrlsMock.mockResolvedValue(new Map());
    if (case_.fork) {
      readBranchDestinationMock.mockResolvedValue({
        status: "known",
        push: { url: "git@github.com:contributor/api.git", branch: "feature/native-pr-binding" },
        upstream: null,
      });
    }
    const binding = { number: 42, repo: "base/api", url: `https://${case_.host}/base/api/pull/42` };
    ghMock
      .mockResolvedValueOnce(headMetadata("feature/native-pr-binding", case_.headRepo, binding.url))
      .mockResolvedValueOnce("[]");
    const result = await resolveSessionPrBinding(makeSession({ pr: binding }));
    expect(result.binding).toEqual(case_.own ? binding : null);
  });

  it("push evidence: owns a bound PR proven only by push evidence", async () => {
    readBranchDestinationMock.mockResolvedValue({
      status: "known",
      push: null,
      upstream: null,
      pushed: { url: "git@github.com:acme/api.git", branch: "feature/native-pr-binding" },
    });
    readRemoteUrlsMock.mockResolvedValue(new Map());
    const binding = {
      number: 42,
      repo: "acme/api",
      url: "https://github.com/acme/api/pull/42",
    };
    ghMock.mockResolvedValueOnce(headMetadata("feature/native-pr-binding", "acme/api"));
    const result = await resolveSessionPrBinding(makeSession({ pr: binding }));
    expect(result.binding).toEqual(binding);
  });

  it("push evidence: rejects a same-name fork PR despite push evidence", async () => {
    readBranchDestinationMock.mockResolvedValue({
      status: "known",
      push: null,
      upstream: null,
      pushed: { url: "git@github.com:acme/api.git", branch: "feature/native-pr-binding" },
    });
    readRemoteUrlsMock.mockResolvedValue(new Map());
    ghMock
      .mockResolvedValueOnce(headMetadata("feature/native-pr-binding", "other/api"))
      .mockResolvedValueOnce("[]");
    const result = await resolveSessionPrBinding(
      makeSession({
        pr: { number: 42, repo: "acme/api", url: "https://github.com/acme/api/pull/42" },
      }),
    );
    expect(result.binding).toBeNull();
  });

  it("push evidence: owns a bound PR on a branch tracking origin main", async () => {
    readBranchDestinationMock.mockResolvedValue({
      status: "known",
      push: null,
      upstream: { url: "git@github.com:acme/api.git", branch: "main" },
      pushed: { url: "git@github.com:acme/api.git", branch: "feature/native-pr-binding" },
    });
    readRemoteUrlsMock.mockResolvedValue(new Map());
    const binding = {
      number: 42,
      repo: "acme/api",
      url: "https://github.com/acme/api/pull/42",
    };
    ghMock.mockResolvedValueOnce(headMetadata("feature/native-pr-binding", "acme/api"));
    const result = await resolveSessionPrBinding(makeSession({ pr: binding }));
    expect(result.binding).toEqual(binding);
  });

  it("checks a known unpushed branch's foreign reference before requiring ownership", async () => {
    readBranchDestinationMock.mockResolvedValue({ status: "known", push: null, upstream: null });
    readRemoteUrlsMock.mockResolvedValue(new Map());
    ghMock.mockResolvedValueOnce(headMetadata("foreign")).mockResolvedValueOnce("[]");
    const result = await resolveSessionPrBinding(
      makeSession({
        pr: { number: 42, repo: "acme/api", url: "https://github.com/acme/api/pull/42" },
      }),
    );
    expect(result.binding).toBeNull();
    expect(ghMock.mock.calls[0]).toContain("view");
  });

  it("retains old upstream ownership while current mode pushes new", async () => {
    readCurrentBranchMock.mockResolvedValue("new");
    readBranchDestinationMock.mockResolvedValue({
      status: "known",
      push: { url: "git@github.com:acme/api.git", branch: "new" },
      upstream: { url: "git@github.com:acme/api.git", branch: "old" },
    });
    readRemoteUrlsMock.mockResolvedValue(new Map());
    ghMock.mockResolvedValueOnce(headMetadata("old")).mockResolvedValueOnce("[]");
    const result = await resolveSessionPrBinding(
      makeSession({
        pr: { number: 42, repo: "acme/api", url: "https://github.com/acme/api/pull/42" },
      }),
    );
    expect(result.binding?.number).toBe(42);
  });

  it("discovers retained old ownership after the new push ref has no PR", async () => {
    readCurrentBranchMock.mockResolvedValue("new");
    readBranchDestinationMock.mockResolvedValue({
      status: "known",
      push: { url: "git@github.com:acme/api.git", branch: "new" },
      upstream: { url: "git@github.com:acme/api.git", branch: "old" },
    });
    readRemoteUrlsMock.mockResolvedValue(new Map());
    ghMock
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce(
        JSON.stringify([{ number: 88, url: "https://github.com/acme/api/pull/88" }]),
      )
      .mockResolvedValueOnce(
        headMetadata("old", "acme/api", "https://github.com/acme/api/pull/88"),
      );
    expect((await resolveSessionPrBinding(makeSession())).binding?.number).toBe(88);
    expect(ghMock.mock.calls[0]).toContain("new");
    expect(ghMock.mock.calls[1]).toContain("old");
    expect(readCurrentBranchMock).toHaveBeenCalledTimes(1);
  });

  it("deduplicates complete ownership locations rather than branch names", async () => {
    readBranchDestinationMock.mockResolvedValue({
      status: "known",
      push: { url: "git@github.com:contributor/api.git", branch: "shared" },
      upstream: { url: "https://github.com/acme/api.git", branch: "shared" },
    });
    readRemoteUrlsMock.mockResolvedValue(new Map());
    ghMock
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce(
        JSON.stringify([{ number: 88, url: "https://github.com/acme/api/pull/88" }]),
      )
      .mockResolvedValueOnce(
        headMetadata("shared", "acme/api", "https://github.com/acme/api/pull/88"),
      );
    expect((await resolveSessionPrBinding(makeSession())).binding?.number).toBe(88);
    expect(ghMock.mock.calls.slice(0, 2).every((call) => call.includes("shared"))).toBe(true);
  });

  it("fails closed on unknown Git context before querying a reference", async () => {
    readBranchDestinationMock.mockResolvedValue({ status: "unknown" });
    await expect(resolveSessionPrBinding(makeSession())).rejects.toThrow("context is unavailable");
    expect(ghMock).not.toHaveBeenCalled();
  });

  it.each(["old", "custom"])("protects renamed remote ref (%s)", async (remoteBranch) => {
    readCurrentBranchMock.mockResolvedValue("new");
    readBranchDestinationMock.mockResolvedValue({
      status: "known",
      push: { url: "git@github.com:acme/api.git", branch: remoteBranch },
      upstream: null,
    });
    const binding = { number: 42, repo: "acme/api", url: "https://github.com/acme/api/pull/42" };
    ghMock.mockResolvedValue(headMetadata(remoteBranch));
    const result = await resolveSessionPrBinding(makeSession({ branch: "stale", pr: binding }));
    expect(result.binding).toEqual(binding);
    expect(readCurrentBranchMock).toHaveBeenCalledTimes(1);
    expect(readBranchDestinationMock).toHaveBeenCalledExactlyOnceWith(expect.any(String), "new");
  });

  it.each([true, false])("checks discovered PR head ownership (%s)", async (owned) => {
    readRemoteUrlsMock.mockResolvedValue(new Map());
    readCurrentBranchMock.mockResolvedValue("new");
    readBranchDestinationMock.mockResolvedValue({
      status: "known",
      push: { url: "git@github.com:acme/api.git", branch: "old" },
      upstream: null,
    });
    ghMock
      .mockResolvedValueOnce(
        JSON.stringify([{ number: 88, url: "https://github.com/base/api/pull/88" }]),
      )
      .mockResolvedValueOnce(
        headMetadata(
          "old",
          owned ? "acme/api" : "other/api",
          "https://github.com/base/api/pull/88",
        ),
      );
    const result = resolveSessionPrBinding(makeSession());
    if (owned) await expect(result).resolves.toMatchObject({ binding: { number: 88 } });
    else await expect(result).rejects.toThrow();
    expect(ghMock.mock.calls[0]).toContain("old");
    expect(readCurrentBranchMock).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("keeps empty lookups distinct (%s)", async (candidate) => {
    readRemoteUrlsMock.mockResolvedValue(new Map());
    readBranchDestinationMock.mockResolvedValue({ status: "known", push: null, upstream: null });
    ghMock.mockResolvedValue(
      JSON.stringify(candidate ? [{ number: 88, url: "https://github.com/acme/api/pull/88" }] : []),
    );
    const result = resolveSessionPrBinding(makeSession());
    if (candidate) await expect(result).rejects.toThrow();
    else await expect(result).resolves.toEqual({ binding: null });
  });

  it("rejects missing head repository metadata before granting ownership", async () => {
    ghMock.mockResolvedValue(JSON.stringify({ headRefName: "feature/native-pr-binding" }));
    const session = makeSession({
      pr: { number: 42, repo: "acme/api", url: "https://github.com/acme/api/pull/42" },
    });
    await expect(resolveSessionPrBinding(session)).rejects.toThrow();
  });

  it.each(["acme//api", "acme/api/extra"])("rejects malformed head repository %s", async (repo) => {
    ghMock.mockResolvedValue(headMetadata("feature/native-pr-binding", repo));
    const session = makeSession({
      pr: { number: 42, repo: "acme/api", url: "https://github.com/acme/api/pull/42" },
    });
    await expect(resolveSessionPrBinding(session)).rejects.toThrow();
  });

  it.each(["native", "legacy"])(
    "validates a matched %s binding against the actual branch",
    async (kind) => {
      const binding = {
        number: 42,
        repo: "acme/api",
        url: "https://ghe.example.com/acme/api/pull/42",
      };
      const session = makeSession({
        branch: "stale-metadata",
        ...(kind === "native"
          ? { pr: binding }
          : { slots: { links: [{ label: "pr", url: binding.url }] } }),
      });
      readBranchDestinationMock.mockResolvedValue({
        status: "known",
        push: { url: "git@ghe.example.com:acme/api.git", branch: "feature/native-pr-binding" },
        upstream: null,
      });
      ghMock.mockResolvedValue(headMetadata("feature/native-pr-binding", "acme/api", binding.url));

      const result = await resolveSessionPrBinding(session);

      expect(result.binding).toEqual(binding);
      expect(result.updatedSession?.pr ?? session.pr).toEqual(binding);
      expect(ghMock).toHaveBeenCalledWith(
        session.worktreePath,
        "pr",
        "view",
        "42",
        "--repo",
        "ghe.example.com/acme/api",
        "--json",
        "headRefName,headRepository,headRepositoryOwner,url",
      );
    },
  );

  it.each([false, true])("discovers an owned PR after a foreign binding: %s", async (hasOwnPr) => {
    readRemoteUrlsMock.mockResolvedValue(new Map());
    const session = makeSession({
      pr: { number: 42, repo: "acme/api", url: "https://github.com/acme/api/pull/42" },
    });
    ghMock
      .mockResolvedValueOnce(headMetadata("someone-elses-branch"))
      .mockResolvedValueOnce(
        JSON.stringify(
          hasOwnPr ? [{ number: 88, url: "https://github.com/acme/api/pull/88" }] : [],
        ),
      );
    if (hasOwnPr) {
      ghMock.mockResolvedValueOnce(
        headMetadata(session.branch, "acme/api", "https://github.com/acme/api/pull/88"),
      );
    }

    const result = await resolveSessionPrBinding(session);

    expect(result.binding?.number ?? null).toBe(hasOwnPr ? 88 : null);
    expect(result.updatedSession?.pr?.number ?? null).toBe(hasOwnPr ? 88 : null);
    expect(ghMock).toHaveBeenCalledWith(
      session.worktreePath,
      "pr",
      "list",
      "--head",
      session.branch,
      "--json",
      "number,title,url",
      "--limit",
      "1",
    );
    expect(session.pr?.number).toBe(42);
  });

  it.each(["not-json", "null", "{}", '{"headRefName":""}', '{"headRefName":42}'])(
    "fails closed on unavailable bound PR ownership: %s",
    async (raw) => {
      const session = makeSession({
        pr: { number: 42, repo: "acme/api", url: "https://github.com/acme/api/pull/42" },
      });
      ghMock.mockResolvedValue(raw);
      await expect(resolveSessionPrBinding(session)).rejects.toThrow();
      expect(ghMock).toHaveBeenCalledTimes(1);
    },
  );

  it("propagates a bound ownership lookup failure instead of authorizing teardown", async () => {
    ghMock.mockRejectedValue(new Error("GitHub unavailable"));
    const session = makeSession({
      pr: { number: 42, repo: "acme/api", url: "https://github.com/acme/api/pull/42" },
    });
    await expect(resolveSessionPrBinding(session)).rejects.toThrow("GitHub unavailable");
  });

  it("discovers a binding with exactly one batched graphql call, not pr list", async () => {
    ghMock.mockResolvedValue(
      JSON.stringify({
        data: {
          rateLimit: { limit: 5000, cost: 1, remaining: 4900, resetAt: "2026-08-04T06:00:00Z" },
          r: {
            nameWithOwner: "acme/api",
            isFork: false,
            parent: null,
            a0: {
              nodes: [
                {
                  number: 42,
                  title: "Fix checkout",
                  url: "https://github.com/acme/api/pull/42",
                  state: "OPEN",
                },
              ],
            },
          },
        },
      }),
    );

    await expect(
      discoverSessionPrBinding("/tmp/spur-worktrees/api-a1b2", "feature/native-pr-binding"),
    ).resolves.toEqual({
      number: 42,
      repo: "acme/api",
      url: "https://github.com/acme/api/pull/42",
    });

    expect(ghMock).toHaveBeenCalledTimes(1);
    const call = ghMock.mock.calls[0] ?? [];
    expect(call[0]).toBe("/tmp/spur-worktrees/api-a1b2");
    expect(call[1]).toBe("api");
    expect(call.slice(1, 4)).toEqual(["api", "--hostname", "github.com"]);
    expect(call[4]).toBe("graphql");
    expect(call).toContain("owner=acme");
    expect(call).toContain("name=api");
    expect(call).toContain("b0=feature/native-pr-binding");
    expect(call).not.toContain("list");
  });

  it("falls back to gh pr list when the remote yields no usable owner/name", async () => {
    // A one-segment ssh alias has no owner/repo pair for GraphQL. gh resolves
    // the working-copy remote itself, so retain the fail-closed fallback.
    readRemoteUrlsMock.mockResolvedValue(new Map([["origin", "git@github-work:api.git"]]));
    ghMock.mockResolvedValue(
      JSON.stringify([
        { number: 42, title: "Fix checkout", url: "https://github.com/acme/api/pull/42" },
      ]),
    );

    await expect(
      discoverSessionPrBinding("/tmp/spur-worktrees/api-a1b2", "feature/native-pr-binding"),
    ).resolves.toEqual({
      number: 42,
      repo: "acme/api",
      url: "https://github.com/acme/api/pull/42",
    });
    expect(ghMock).toHaveBeenCalledWith(
      "/tmp/spur-worktrees/api-a1b2",
      "pr",
      "list",
      "--head",
      "feature/native-pr-binding",
      "--json",
      "number,title,url",
      "--limit",
      "1",
    );
  });

  it("returns null when the per-branch fallback finds no PR", async () => {
    readRemoteUrlsMock.mockResolvedValue(new Map());
    ghMock.mockResolvedValue("[]");

    await expect(
      discoverSessionPrBinding("/tmp/spur-worktrees/api-a1b2", "feature/native-pr-binding"),
    ).resolves.toBeNull();
  });

  it("throws instead of reporting no PR when the lookup is rate limited", async () => {
    ghMock.mockRejectedValue(
      new Error("gh: API rate limit exceeded for user ID 1; see the rate limit documentation"),
    );

    await expect(
      discoverSessionPrBinding("/tmp/spur-worktrees/api-a1b2", "feature/native-pr-binding"),
    ).rejects.toThrow(/rate limit exceeded/i);
  });

  it("throws instead of reporting no PR when GitHub answers HTTP 502", async () => {
    ghMock.mockRejectedValue(
      new Error("gh: HTTP 502: Bad gateway (https://api.github.com/graphql)"),
    );

    await expect(
      discoverSessionPrBinding("/tmp/spur-worktrees/api-a1b2", "feature/native-pr-binding"),
    ).rejects.toThrow(/HTTP 502/);
  });

  it("throws when the per-branch fallback itself fails", async () => {
    readRemoteUrlsMock.mockResolvedValue(new Map());
    ghMock.mockRejectedValue(new Error("gh: HTTP 502: Bad gateway"));

    await expect(
      discoverSessionPrBinding("/tmp/spur-worktrees/api-a1b2", "feature/native-pr-binding"),
    ).rejects.toThrow(/HTTP 502/);
  });

  it("returns null for a branch whose newest PR is merged", async () => {
    ghMock.mockResolvedValue(
      JSON.stringify({
        data: {
          rateLimit: { limit: 5000, cost: 1, remaining: 4900, resetAt: "2026-08-04T06:00:00Z" },
          r: {
            nameWithOwner: "acme/api",
            isFork: false,
            parent: null,
            a0: {
              nodes: [
                {
                  number: 41,
                  title: "Old",
                  url: "https://github.com/acme/api/pull/41",
                  state: "MERGED",
                },
              ],
            },
          },
        },
      }),
    );

    await expect(
      discoverSessionPrBinding("/tmp/spur-worktrees/api-a1b2", "feature/native-pr-binding"),
    ).resolves.toBeNull();
    expect(ghMock).toHaveBeenCalledTimes(1);
  });

  it("views a session pull request state through gh", async () => {
    ghMock.mockResolvedValue(
      JSON.stringify({
        number: 42,
        state: "OPEN",
        title: "Fix checkout",
        url: "https://github.com/acme/api/pull/42",
      }),
    );

    await expect(
      viewSessionPrState("/repo/api", {
        number: 42,
        repo: "acme/api",
        url: "https://github.com/acme/api/pull/42",
      }),
    ).resolves.toEqual({
      number: 42,
      state: "OPEN",
      title: "Fix checkout",
      url: "https://github.com/acme/api/pull/42",
    });
    expect(ghMock).toHaveBeenCalledWith(
      "/repo/api",
      "pr",
      "view",
      "42",
      "--repo",
      "acme/api",
      "--json",
      "number,state,title,url",
    );
  });

  // A binding's repo can differ from the worktree's remote (workspace reuse, a
  // handoff, a stale auto-detect). Without --repo gh resolves the number against
  // the worktree remote and teardown fails with a permanent 409.
  it("views the binding's repo, not the worktree remote", async () => {
    ghMock.mockResolvedValue(
      JSON.stringify({
        number: 3938,
        state: "MERGED",
        title: "Unrelated",
        url: "https://github.com/other/web/pull/3938",
      }),
    );

    await viewSessionPrState("/repo/api", {
      number: 3938,
      repo: "other/web",
      url: "https://github.com/other/web/pull/3938",
    });

    expect(ghMock).toHaveBeenCalledWith(
      "/repo/api",
      "pr",
      "view",
      "3938",
      "--repo",
      "other/web",
      "--json",
      "number,state,title,url",
    );
  });

  // gh reads --repo as [HOST/]OWNER/REPO. A bare owner/repo sends an Enterprise
  // binding to github.com, turning a working teardown into a failing one.
  it("carries the binding host for a non-github.com pull request", async () => {
    ghMock.mockResolvedValue(
      JSON.stringify({
        number: 7,
        state: "OPEN",
        title: "Enterprise",
        url: "https://ghe.corp.example/acme/api/pull/7",
      }),
    );

    await viewSessionPrState("/repo/api", {
      number: 7,
      repo: "acme/api",
      url: "https://ghe.corp.example/acme/api/pull/7",
    });

    expect(ghMock).toHaveBeenCalledWith(
      "/repo/api",
      "pr",
      "view",
      "7",
      "--repo",
      "ghe.corp.example/acme/api",
      "--json",
      "number,state,title,url",
    );
  });

  it("closes a session pull request through gh args", async () => {
    await closeSessionPr("/repo/api", {
      number: 42,
      repo: "acme/api",
      url: "https://github.com/acme/api/pull/42",
    });

    expect(ghMock).toHaveBeenCalledWith("/repo/api", "pr", "close", "42", "--repo", "acme/api");
  });

  it("closes the binding's repo, not the worktree remote", async () => {
    await closeSessionPr("/repo/api", {
      number: 3938,
      repo: "other/web",
      url: "https://github.com/other/web/pull/3938",
    });

    expect(ghMock).toHaveBeenCalledWith("/repo/api", "pr", "close", "3938", "--repo", "other/web");
  });
});

describe("listOpenPullRequests", () => {
  beforeEach(() => {
    ghMock.mockReset();
  });

  it("lists open PRs by number and head branch", async () => {
    ghMock.mockResolvedValueOnce(
      JSON.stringify([
        { number: 1, headRefName: "feature/a" },
        { number: 2, headRefName: "feature/b" },
      ]),
    );

    await expect(listOpenPullRequests("acme/api")).resolves.toEqual([
      { number: 1, headRefName: "feature/a" },
      { number: 2, headRefName: "feature/b" },
    ]);
    expect(ghMock).toHaveBeenCalledWith(
      process.cwd(),
      "pr",
      "list",
      "--repo",
      "acme/api",
      "--state",
      "open",
      "--json",
      "number,headRefName",
      "--limit",
      "1000",
    );
  });

  it("throws on invalid JSON", async () => {
    ghMock.mockResolvedValueOnce("not json");
    await expect(listOpenPullRequests("acme/api")).rejects.toThrow(/invalid JSON/);
  });

  it("throws on a non-array payload", async () => {
    ghMock.mockResolvedValueOnce(JSON.stringify({ number: 1 }));
    await expect(listOpenPullRequests("acme/api")).rejects.toThrow(/non-array/);
  });

  it("throws on an item with an unexpected shape", async () => {
    ghMock.mockResolvedValueOnce(JSON.stringify([{ number: 1 }]));
    await expect(listOpenPullRequests("acme/api")).rejects.toThrow(/unexpected shape/);
  });

  it("throws when the result count saturates the limit", async () => {
    ghMock.mockResolvedValueOnce(
      JSON.stringify([
        { number: 1, headRefName: "a" },
        { number: 2, headRefName: "b" },
      ]),
    );
    await expect(listOpenPullRequests("acme/api", 2)).rejects.toThrow(/unresolvable/);
  });

  it("propagates a gh call failure", async () => {
    ghMock.mockRejectedValueOnce(new Error("gh not authenticated"));
    await expect(listOpenPullRequests("acme/api")).rejects.toThrow(/gh not authenticated/);
  });
});

describe("resolveRepoSlug", () => {
  beforeEach(() => {
    ghMock.mockReset();
  });

  it("resolves the nameWithOwner slug", async () => {
    ghMock.mockResolvedValueOnce(JSON.stringify({ nameWithOwner: "acme/api" }));

    await expect(resolveRepoSlug("/repo/api")).resolves.toBe("acme/api");
    expect(ghMock).toHaveBeenCalledWith("/repo/api", "repo", "view", "--json", "nameWithOwner");
  });

  it("throws on invalid JSON", async () => {
    ghMock.mockResolvedValueOnce("not json");
    await expect(resolveRepoSlug("/repo/api")).rejects.toThrow(/invalid JSON/);
  });

  it("throws when nameWithOwner is missing", async () => {
    ghMock.mockResolvedValueOnce(JSON.stringify({}));
    await expect(resolveRepoSlug("/repo/api")).rejects.toThrow(/unexpected shape/);
  });
});
