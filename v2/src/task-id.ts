// Leaf module: no imports, so the task store (node:sqlite) and the task service share one id range.
const TASK_ID_DIGITS = 15;
/** Canonical task id: positive decimal without leading zeros, at most 15 digits. */
export const TASK_ID_PATTERN = new RegExp(`^[1-9]\\d{0,${TASK_ID_DIGITS - 1}}$`);
export const MAX_TASK_ID = 10 ** TASK_ID_DIGITS - 1;

/**
 * Next id of a project: highest + 1 while in range, else the lowest free canonical id.
 * `taken` is read only when the range is exhausted.
 */
export function nextTaskId(highest: number, taken: () => ReadonlySet<number>): number {
  if (highest < MAX_TASK_ID) return highest + 1;
  const used = taken();
  for (let id = 1; id <= MAX_TASK_ID; id += 1) {
    if (!used.has(id)) return id;
  }
  throw new Error("Task id range is exhausted");
}
