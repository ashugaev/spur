import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

/** Alert-state file IO shared by the persisted alert owners. The file is their dedupe state. */

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(temporary, content, { mode: 0o600 });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}

/** Missing file -> []; unreadable file throws; bad JSON or schema -> []. */
export function readPersistedEntries<E>(path: string, entrySchema: z.ZodType<E>): E[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const parsed = z
      .object({ schema: z.literal(1), entries: z.array(entrySchema) })
      .safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.entries : [];
  } catch {
    return [];
  }
}

export function writePersistedEntries<E>(
  path: string,
  entries: E[],
  write: (path: string, content: string) => void = atomicWrite,
): void {
  write(path, `${JSON.stringify({ schema: 1, entries }, null, 2)}\n`);
}
