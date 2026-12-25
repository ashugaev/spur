// Leaf module: no imports, so the task store (node:sqlite) and the task service share one id range.
const TASK_ID_DIGITS = 15;
/** Canonical task id: positive decimal without leading zeros, at most 15 digits. */
export const TASK_ID_PATTERN = new RegExp(`^[1-9]\\d{0,${TASK_ID_DIGITS - 1}}$`);
export const MAX_TASK_ID = 10 ** TASK_ID_DIGITS - 1;
