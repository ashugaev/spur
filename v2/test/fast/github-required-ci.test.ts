import { afterEach, expect, it, vi } from "vitest";
import * as ghModule from "../../src/gh.js";
import { readGitHubCiObservation } from "../../src/review-providers/github.js";

const { gh } = vi.hoisted(() => ({ gh: vi.fn() }));
vi.mock("../../src/gh.js", async (original) => ({
  ...(await original<typeof ghModule>()),
  gh,
}));

const base = "a".repeat(40);
const head = "b".repeat(40);
const merge = "c".repeat(40);
const pr = { prUrl: "https://github.com/acme/api/pull/42", repo: "acme/api", prNumber: 42 };

afterEach(() => {
  gh.mockReset();
  ghModule._resetGhUsageForTests();
});

function check(conclusion: string, suite: number) {
  return {
    id: `check-${suite}`,
    name: "Quality",
    conclusion,
    status: "COMPLETED",
    checkSuite: {
      app: { databaseId: 15368 },
      databaseId: suite,
      createdAt: new Date(suite * 1000).toISOString(),
      workflowRun: null,
    },
  };
}

function rollup(nodes: unknown[], totalCount = nodes.length, startCursor: string | null = null) {
  return {
    contexts: { totalCount, nodes, pageInfo: { hasPreviousPage: !!startCursor, startCursor } },
  };
}

function fixture() {
  const input = {
    appId: 15368 as number | null,
    workflowRule: false,
    onRulesRead: () => {},
    onPageRead: () => {},
    head: {
      oid: head,
      statusCheckRollup: rollup([check("SUCCESS", 1)]),
    },
    merge: {
      oid: merge,
      statusCheckRollup: rollup([check("FAILURE", 2)]) as ReturnType<typeof rollup> | null,
      parents: { totalCount: 2, nodes: [{ oid: base }, { oid: head }] },
    },
    mergeable: "MERGEABLE",
    includeMerge: true,
    page: {
      oid: merge,
      statusCheckRollup: rollup([check("SUCCESS", 2)], 2),
    },
  };
  gh.mockImplementation(async (_cwd: string, ...args: string[]) => {
    if (args.includes("repos/acme/api/rules/branches/main")) {
      await input.onRulesRead();
      return JSON.stringify([
        [
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: [{ context: "Quality", integration_id: input.appId }],
            },
          },
          ...(input.workflowRule ? [{ type: "workflows", parameters: { workflows: [] } }] : []),
        ],
      ]);
    }
    if (args.some((arg) => arg.includes("branchProtectionRule"))) {
      return JSON.stringify({ data: { r: { ref: { branchProtectionRule: null } } } });
    }
    const isPage = args.some((arg) => arg.includes("query GitHubCiObservationPage("));
    const isRead = args.some((arg) => arg.includes("query GitHubCiObservation("));
    const isRefs = args.some((arg) => arg.includes("query GitHubCiObservationRefs("));
    if (!isPage && !isRead && !isRefs) throw new Error("unexpected GitHub API call");
    expect(args).toEqual(expect.arrayContaining(["--hostname", "github.com", "-F", "number=42"]));
    if (isPage) {
      expect(args).toEqual(expect.arrayContaining([`oid=${merge}`, "before=older"]));
      input.onPageRead();
    }
    return JSON.stringify({
      data: {
        r: {
          pullRequest: {
            state: "OPEN",
            headRefOid: input.head.oid,
            baseRefOid: base,
            baseRefName: "main",
            mergeable: input.mergeable,
            potentialMergeCommit: input.includeMerge ? input.merge : null,
            commits: { nodes: [{ commit: input.head }] },
          },
          ...(isPage ? { commit: input.page } : {}),
        },
      },
    });
  });
  return input;
}

it("uses populated test merge checks ahead of head checks", async () => {
  const input = fixture();
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toEqual({
    head,
    revision: null,
  });
  input.head.statusCheckRollup = rollup([check("FAILURE", 3)]);
  input.merge.statusCheckRollup = rollup([check("SUCCESS", 4)]);
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toEqual({
    head,
    revision: JSON.stringify([head, "suite:4"]),
  });
});

it("reads checks after slow policy work so a same-head rerun blocks green evidence", async () => {
  const input = fixture();
  input.merge.statusCheckRollup = rollup([check("SUCCESS", 2)]);
  input.onRulesRead = () => {
    input.merge.statusCheckRollup = rollup([check("FAILURE", 3)]);
  };
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toEqual({
    head,
    revision: null,
  });
});

it("falls back to head checks only for a proven empty test merge check rollup", async () => {
  const input = fixture();
  input.merge.statusCheckRollup = rollup([]);
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toEqual({
    head,
    revision: JSON.stringify([head, "suite:1"]),
  });
  input.includeMerge = false;
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toBeNull();
  input.includeMerge = true;
  input.merge.statusCheckRollup = null;
  input.merge.parents.nodes[1] = { oid: "stale-head" };
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toBeNull();
});

it("leaves non-mergeable and mixed-ref checks unverified", async () => {
  const input = fixture();
  input.mergeable = "UNKNOWN";
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toBeNull();
  input.mergeable = "MERGEABLE";
  input.onRulesRead = () => {
    input.merge.oid = "A replacement test merge commit";
  };
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toBeNull();
});

it("completes test merge pages against the same immutable commit and live PR refs", async () => {
  const input = fixture();
  input.merge.statusCheckRollup = rollup([check("SUCCESS", 3)], 2, "older");
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toEqual({
    head,
    revision: JSON.stringify([head, "suite:3"]),
  });
  input.page.oid = "mixed-page-oid";
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toBeNull();
  input.page.oid = merge;
  input.onPageRead = () => {
    input.head.oid = "new-head";
  };
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toBeNull();
});

it("treats nonempty or malformed merge context counts as unverified when the page is incomplete", async () => {
  const input = fixture();
  input.merge.statusCheckRollup = rollup([], 1);
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toBeNull();
});

it("leaves policy with required workflow rules unverified despite green status checks", async () => {
  const input = fixture();
  input.merge.statusCheckRollup = rollup([check("SUCCESS", 4)]);
  input.workflowRule = true;
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toBeNull();
  expect(gh).toHaveBeenCalledTimes(2);
});

it("does not attribute a legacy status to a pinned App using isRequired or creator alone", async () => {
  const input = fixture();
  input.merge.statusCheckRollup = rollup([
    {
      id: "status-1",
      context: "Quality",
      state: "SUCCESS",
      creator: { login: "actions" },
      isRequired: true,
      createdAt: new Date(1000).toISOString(),
    },
  ]);
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toBeNull();
  input.appId = null;
  await expect(readGitHubCiObservation("/workspace", pr)).resolves.toEqual({
    head,
    revision: JSON.stringify([head, "status-1"]),
  });
});
