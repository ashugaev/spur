import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writePersistedEntries } from "./persisted-alerts.js";
import type { TelegramRouteSnapshot, TelegramTopicAllocation } from "./types.js";

const proofSchema = z
  .object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    requestId: z.string().min(1),
    kind: z.enum(["create", "delivery"]),
    retryAt: z.number().finite().nonnegative(),
    serverRetryAt: z.number().finite().nonnegative().optional(),
    allocationAttemptId: z.string().min(1).optional(),
    placeholder: z
      .object({
        messageId: z.number().safe().positive(),
        messageThreadId: z.number().safe().positive().optional(),
      })
      .optional(),
    route: z.object({
      projectId: z.string().min(1),
      sourceId: z.string().min(1),
      chatId: z.number().safe().negative(),
      credentialHash: z.string().regex(/^[a-f0-9]{64}$/),
      provenance: z.enum(["retained", "default"]),
    }),
  })
  .refine(
    (entry) =>
      (entry.kind === "create"
        ? entry.allocationAttemptId !== undefined && entry.placeholder === undefined
        : entry.allocationAttemptId === undefined) &&
      (entry.serverRetryAt === undefined || entry.serverRetryAt <= entry.retryAt),
  );

export type TelegramConsentRetry = z.infer<typeof proofSchema>;

function retryPath(dataDir: string, sessionId: string): string {
  return join(dataDir, "telegram-consent-retries", `${sessionId}.json`);
}

export function sameTelegramConsentRetryRoute(
  left: TelegramRouteSnapshot,
  right: TelegramRouteSnapshot,
): boolean {
  return (
    left.projectId === right.projectId &&
    left.sourceId === right.sourceId &&
    left.chatId === right.chatId &&
    left.credentialHash === right.credentialHash
  );
}

export function readTelegramConsentRetries(
  dataDir: string,
  sessionId: string,
): TelegramConsentRetry[] {
  let raw: string;
  try {
    raw = readFileSync(retryPath(dataDir, sessionId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Unreadable Telegram consent retry proof");
  }
  const parsed = z.object({ schema: z.literal(1), entries: z.array(proofSchema) }).safeParse(value);
  if (
    !parsed.success ||
    parsed.data.entries.some((entry) => entry.sessionId !== sessionId) ||
    new Set(parsed.data.entries.map((entry) => entry.id)).size !== parsed.data.entries.length ||
    parsed.data.entries.some((entry, index, entries) =>
      entries
        .slice(0, index)
        .some(
          (earlier) =>
            earlier.requestId === entry.requestId &&
            earlier.kind === entry.kind &&
            sameTelegramConsentRetryRoute(earlier.route, entry.route),
        ),
    )
  )
    throw new Error("Invalid Telegram consent retry proof");
  return parsed.data.entries;
}

export function recordTelegramConsentRetry(
  dataDir: string,
  entry: Omit<TelegramConsentRetry, "id">,
): TelegramConsentRetry {
  const previous = readTelegramConsentRetries(dataDir, entry.sessionId);
  const matching = previous.find(
    (existing) =>
      existing.requestId === entry.requestId &&
      existing.kind === entry.kind &&
      sameTelegramConsentRetryRoute(existing.route, entry.route),
  );
  const serverRetryAt = Math.max(matching?.serverRetryAt ?? 0, entry.serverRetryAt ?? 0);
  const proof = {
    ...entry,
    id: randomUUID(),
    retryAt: Math.max(matching?.retryAt ?? 0, entry.retryAt),
    ...(serverRetryAt > 0 ? { serverRetryAt } : {}),
  };
  writePersistedEntries(retryPath(dataDir, entry.sessionId), [
    ...previous.filter(
      (existing) =>
        existing.requestId !== entry.requestId ||
        existing.kind !== entry.kind ||
        !sameTelegramConsentRetryRoute(existing.route, entry.route),
    ),
    proof,
  ]);
  return proof;
}

export function pruneTelegramConsentRetries(
  dataDir: string,
  sessionId: string,
  currentRequestId: string | undefined,
  allocation: TelegramTopicAllocation | null,
): void {
  const entries = readTelegramConsentRetries(dataDir, sessionId);
  const now = Date.now();
  const kept = entries.filter(
    (entry) =>
      entry.requestId === currentRequestId ||
      entry.retryAt > now ||
      (entry.kind === "create" &&
        (allocation?.phase === "creating" || allocation?.phase === "unknown") &&
        entry.allocationAttemptId === allocation.attemptId &&
        sameTelegramConsentRetryRoute(entry.route, allocation.route)),
  );
  if (kept.length !== entries.length) writePersistedEntries(retryPath(dataDir, sessionId), kept);
}

export function consumeTelegramConsentRetry(
  dataDir: string,
  expected: TelegramConsentRetry,
): boolean {
  const entries = readTelegramConsentRetries(dataDir, expected.sessionId);
  const current = entries.find((entry) => entry.id === expected.id);
  if (
    !current ||
    current.requestId !== expected.requestId ||
    current.kind !== expected.kind ||
    current.retryAt !== expected.retryAt ||
    current.serverRetryAt !== expected.serverRetryAt ||
    current.allocationAttemptId !== expected.allocationAttemptId ||
    current.placeholder?.messageId !== expected.placeholder?.messageId ||
    current.placeholder?.messageThreadId !== expected.placeholder?.messageThreadId ||
    current.retryAt > Date.now() ||
    !sameTelegramConsentRetryRoute(current.route, expected.route)
  )
    return false;
  writePersistedEntries(
    retryPath(dataDir, expected.sessionId),
    entries.filter((entry) => entry.id !== expected.id),
  );
  return true;
}
