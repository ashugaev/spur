import type { AvailableBacklogItem } from "../types.js";

export type Issue = Readonly<Pick<AvailableBacklogItem, "externalId" | "key" | "title" | "url">>;

export type Failure =
  | { reason: "timeout" | "transport" | "unavailable"; retry: "binding" }
  | { reason: "quota"; retry: "bucket"; retryAfterMs?: number }
  | { reason: "auth" | "scope" | "schema" | "configuration"; retry: "blocked" }
  | { reason: "cancelled"; retry: "discard" };

type ReadResult =
  | { ok: true; items: readonly Issue[]; truncated: boolean }
  | { ok: false; failure: Failure };

export interface Reader {
  read(signal: AbortSignal): Promise<ReadResult>;
}
