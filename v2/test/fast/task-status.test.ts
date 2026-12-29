import { describe, expect, it } from "vitest";
import {
  declarationKey,
  inputRetiresTaskStatus,
  normalizeTaskStatus,
  parseTaskStatusRequest,
  projectTaskStatus,
  readTaskStatus,
} from "../../src/task-status.js";
import type { SessionRecord, SessionState } from "../../src/types.js";

const task = {
  status: "running",
  agentLaunchId: "launch-a",
  taskStatusRevision: 2,
  taskStatus: {
    state: "completed",
    revision: 2,
    agentLaunchId: "launch-a",
    updatedAt: "2026-11-15T00:00:00Z",
  },
} satisfies Pick<SessionRecord, "status" | "agentLaunchId" | "taskStatusRevision" | "taskStatus">;

const asking = {
  ...task,
  taskStatus: { ...task.taskStatus, state: "needs_input" },
} satisfies Pick<SessionRecord, "status" | "agentLaunchId" | "taskStatusRevision" | "taskStatus">;

describe("task-status", () => {
  it("validates the external mutation shape", () => {
    expect(parseTaskStatusRequest({ state: "clear", revision: 0, agentLaunchId: "a" })).toEqual({
      state: "clear",
      revision: 0,
      agentLaunchId: "a",
    });
    for (const value of [
      null,
      [],
      {},
      { state: "done", revision: 0, agentLaunchId: "a" },
      { state: "completed", revision: -1, agentLaunchId: "a" },
      { state: "needs_input", revision: 1.5, agentLaunchId: "a" },
      { state: "clear", revision: 0, agentLaunchId: "" },
    ]) {
      expect(() => parseTaskStatusRequest(value)).toThrow();
    }
    expect(() => parseTaskStatusRequest({ state: "needs_input", agentLaunchId: "a" })).toThrow(
      'retain the revision "$SPUR_STATUS_COMMAND" --json reads at task start',
    );
  });

  it("requires questions only on needs_input", () => {
    const questions = [{ question: "Ship?", options: [{ text: "Yes", value: "yes" }], images: [] }];
    expect(
      parseTaskStatusRequest({ state: "needs_input", revision: 1, agentLaunchId: "a", questions }),
    ).toEqual({ state: "needs_input", revision: 1, agentLaunchId: "a", questions });
    expect(() =>
      parseTaskStatusRequest({ state: "needs_input", revision: 1, agentLaunchId: "a" }),
    ).toThrow("--question (API: questions)");
    for (const value of [
      { state: "completed", revision: 1, agentLaunchId: "a", questions },
      { state: "needs_input", revision: 1, agentLaunchId: "a", questions: [{ question: " " }] },
      { state: "needs_input", revision: 1, agentLaunchId: "a", questions: [] },
      { state: "needs_input", revision: 1, agentLaunchId: "a", interfaceManifest: {} },
    ]) {
      expect(() => parseTaskStatusRequest(value)).toThrow();
    }
  });

  it("normalizes a pending question and drops malformed stored requests", () => {
    const question = { question: "Ship?", options: [{ text: "Yes", value: "yes" }], images: [] };
    const request = {
      id: "r1",
      askedAt: "2026-11-15T00:00:00.000Z",
      questions: [
        question,
        { question: "Notes?", options: [], images: [] },
        { question: "More?", options: [], images: [] },
      ],
      answers: [{ kind: "option" as const, value: "yes" }],
    };
    const declared = { ...task.taskStatus, state: "needs_input" as const, request };
    expect(normalizeTaskStatus(declared)).toEqual(declared);
    // An answer that does not fit its question, or answers covering every
    // question, invalidate the stored request.
    for (const answers of [
      [{ kind: "option", value: "nope" }],
      [{ kind: "options", values: ["yes"] }],
      [
        { kind: "option", value: "yes" },
        { kind: "text", text: "a" },
        { kind: "text", text: "b" },
      ],
    ])
      expect(
        normalizeTaskStatus({ ...declared, request: { ...request, answers } }),
      ).toBeUndefined();
    expect(
      normalizeTaskStatus({ ...declared, request: { ...request, askedAt: undefined } }),
    ).toBeUndefined();
    expect(normalizeTaskStatus({ ...declared, request: { question: "no id" } })).toBeUndefined();
    expect(normalizeTaskStatus({ ...task.taskStatus, request })).toEqual(task.taskStatus);
    expect(readTaskStatus({ ...task, taskStatus: declared })).toEqual({
      revision: 2,
      state: "needs_input",
      request,
    });
  });

  it("drops malformed persisted declarations", () => {
    expect(normalizeTaskStatus(task.taskStatus)).toEqual(task.taskStatus);
    expect(normalizeTaskStatus({ ...task.taskStatus, updatedAt: "invalid" })).toBeUndefined();
    expect(
      normalizeTaskStatus({ ...task.taskStatus, revision: Number.MAX_SAFE_INTEGER + 1 }),
    ).toBeUndefined();
  });

  it("retires a legacy questionless declaration and retains its revision", () => {
    const { taskStatus, ...base } = task;
    const normalized = normalizeTaskStatus({ ...taskStatus, state: "needs_input" });
    const record = { ...base, ...(normalized ? { taskStatus: normalized } : {}) };
    expect(readTaskStatus(record)).toEqual({ revision: 2 });
    expect(projectTaskStatus(record, "waiting", "waiting", true, true)).toBe("waiting");
  });

  it("keeps a stored interface consent declaration", () => {
    const consent = { ...task.taskStatus, state: "needs_input", consentChallenge: "challenge" };
    expect(normalizeTaskStatus(consent)).toEqual(consent);
  });

  it("projects only current idle task outcomes and preserves the helper tail", () => {
    expect(projectTaskStatus(task, "waiting", "waiting", true, true)).toBe("completed");
    expect(projectTaskStatus(task, "working", "waiting", true, true)).toBe("working");
    expect(projectTaskStatus(task, "waiting", "waiting", true, true)).toBe("completed");
    expect(readTaskStatus({ ...task, agentLaunchId: "launch-b" })).toEqual({ revision: 2 });
    expect(readTaskStatus({ ...task, taskStatusRevision: 3 })).toEqual({ revision: 3 });
    expect(
      projectTaskStatus({ ...task, status: "completed" }, "stopped", "stopped", false, true),
    ).toBe("stopped");
    expect(projectTaskStatus(task, "waiting", "waiting", false, true)).toBe("waiting");
    expect(projectTaskStatus(task, "waiting", "waiting", true, false)).toBe("waiting");
  });

  it.each<SessionState>(["working", "needs_input", "rate_limited", "error", "stopped", "killed"])(
    "native %s outranks a declaration",
    (state) => {
      expect(projectTaskStatus(task, state, "waiting", true, true)).toBe(state);
    },
  );
  it("retires on human input or a non-needs_input declaration only", () => {
    expect(inputRetiresTaskStatus(asking, false)).toBe(false);
    expect(inputRetiresTaskStatus(asking, true)).toBe(true);
    expect(inputRetiresTaskStatus(task, false)).toBe(true);
    expect(inputRetiresTaskStatus({ ...asking, taskStatusRevision: 3 }, false)).toBe(true);
    expect(inputRetiresTaskStatus({ ...asking, agentLaunchId: "launch-b" }, false)).toBe(true);
    expect(inputRetiresTaskStatus({ ...asking, status: "completed" }, false)).toBe(true);
    const { taskStatus: _declaration, ...undeclared } = task;
    expect(inputRetiresTaskStatus(undeclared, false)).toBe(true);
  });

  it("keys only current needs_input declarations", () => {
    const declaration = asking.taskStatus;
    expect(declarationKey(asking)).toBe("launch-a:2:0:2026-11-15T00:00:00Z:bare");
    expect(declarationKey({ ...asking, taskStatus: { ...declaration } })).toBe(
      declarationKey(asking),
    );
    expect(
      declarationKey({
        ...asking,
        taskStatus: { ...declaration, updatedAt: "2026-11-15T00:00:01Z" },
      }),
    ).not.toBe(declarationKey(asking));
    expect(
      declarationKey({
        ...asking,
        taskStatus: {
          ...declaration,
          request: {
            id: "req-1",
            askedAt: "2026-11-15T00:00:00.000Z",
            questions: [{ question: "Ship?", options: [], images: [] }],
            answers: [],
          },
        },
      }),
    ).toBe("launch-a:2:0:2026-11-15T00:00:00Z:req-1");
    expect(
      declarationKey({
        ...asking,
        taskStatus: { ...declaration, consentChallenge: "chal" },
      }),
    ).toBe("launch-a:2:0:2026-11-15T00:00:00Z:chal");
    expect(declarationKey({ ...asking, taskStatusWriteSeq: 1 })).not.toBe(declarationKey(asking));
    expect(declarationKey(task)).toBeUndefined();
    expect(declarationKey({ ...asking, taskStatusRevision: 3 })).toBeUndefined();
  });
});
