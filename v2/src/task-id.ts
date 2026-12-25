// Leaf module: no imports, so the task store (node:sqlite) and the task service share one pattern.
/** Canonical task id: positive decimal without leading zeros, at most 15 digits. */
export const TASK_ID_PATTERN = /^[1-9]\d{0,14}$/;
