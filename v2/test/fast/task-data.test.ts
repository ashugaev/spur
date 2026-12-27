import { describe, expect, it } from "vitest";
import {
  TASK_DATA_VERSION,
  taskDataOwner,
  taskDir,
  taskMemoryDir,
  taskSnapshotDir,
  taskTodoPath,
} from "../../src/task-data.js";

const owner = { project: "api", taskId: "12" };

describe("task data owner", () => {
  it("is null for a record without the marker, whatever its task id", () => {
    expect(taskDataOwner({ id: "s1", project: "api" })).toBeNull();
    expect(taskDataOwner({ id: "s1", project: "api", taskId: "12" })).toBeNull();
  });

  it("names project and task for a marked record", () => {
    expect(
      taskDataOwner({ id: "s1", project: "api", taskId: "12", taskDataVersion: TASK_DATA_VERSION }),
    ).toEqual(owner);
  });

  it("throws for a marker without a task id", () => {
    expect(() =>
      taskDataOwner({ id: "s1", project: "api", taskDataVersion: TASK_DATA_VERSION }),
    ).toThrow("Session s1 has task data but no task id");
  });
});

describe("task data layout", () => {
  it("keeps every path under tasks/<project>/<taskId>", () => {
    expect(taskDir("/d", owner)).toBe("/d/tasks/api/12");
    expect(taskSnapshotDir("/d", owner)).toBe("/d/tasks/api/12/snapshots");
    expect(taskTodoPath("/d", owner)).toBe("/d/tasks/api/12/todo.jsonl");
    expect(taskMemoryDir("/d", owner)).toBe("/d/tasks/api/12/memory");
  });

  it("rejects segments that could leave the task directory", () => {
    for (const bad of [
      { project: "../x", taskId: "12" },
      { project: "a/b", taskId: "12" },
      { project: "", taskId: "12" },
      { project: "api", taskId: "../x" },
      { project: "api", taskId: "012" },
      { project: "api", taskId: "1a" },
      { project: "api", taskId: "" },
    ]) {
      expect(() => taskDir("/d", bad)).toThrow("Invalid task data owner");
    }
  });
});
