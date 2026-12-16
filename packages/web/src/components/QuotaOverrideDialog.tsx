import { BusyContent } from "@/components/BusyContent";
import { IconCloseButton } from "@/components/IconCloseButton";
import { FOCUS_RING_CLASS } from "@/design/classes";
import { formatClockTime } from "@/lib/format";
import { quotaBlockedUntil, type QuotaBlockedPayload } from "@/lib/types";

/** Action a usage-limit refusal blocked; the retry button reads "<Verb> anyway". */
export type QuotaOverrideVerb = "Send" | "Restore" | "Reopen" | "Respawn";

export const QUOTA_OVERRIDE_VERBS = {
  send: "Send",
  restore: "Restore",
  reopen: "Reopen",
} as const satisfies Record<string, QuotaOverrideVerb>;

interface QuotaOverrideDialogProps {
  payload: QuotaBlockedPayload;
  verb: QuotaOverrideVerb;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function QuotaOverrideDialog({
  payload,
  verb,
  busy = false,
  onConfirm,
  onCancel,
}: QuotaOverrideDialogProps) {
  const until = quotaBlockedUntil(payload);
  return (
    // Above SpawnModal (z-[60]): Respawn anyway opens over the still-open respawn modal.
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-[var(--color-modal-backdrop)] px-4">
      <div
        aria-labelledby="quota-override-title"
        aria-modal="true"
        className="w-full max-w-lg border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-4"
        role="dialog"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2
              className="font-bold uppercase text-[var(--color-status-attention)]"
              id="quota-override-title"
            >
              Usage limit
            </h2>
            <p className="mt-2 break-words text-[var(--color-text-secondary)]">{payload.error}</p>
            {until ? (
              <p className="mt-2 text-[var(--color-text-primary)]">
                until {formatClockTime(until)}
              </p>
            ) : null}
          </div>
          <IconCloseButton disabled={busy} label="Dismiss usage limit dialog" onClick={onCancel} />
        </div>
        <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:justify-end">
          <button
            aria-busy={busy || undefined}
            aria-label={busy ? `${verb} anyway` : undefined}
            className={`border border-[var(--color-status-error)] px-3 py-1.5 font-bold uppercase text-[var(--color-status-error)] transition hover:bg-[var(--color-status-error)] hover:text-[var(--color-bg-elevated)] ${FOCUS_RING_CLASS} disabled:cursor-not-allowed disabled:opacity-50`}
            disabled={busy}
            onClick={onConfirm}
            type="button"
          >
            <BusyContent busy={busy}>{verb} anyway</BusyContent>
          </button>
          <button
            className={`border border-[var(--color-border-default)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-secondary)] transition hover:text-[var(--color-text-primary)] focus-visible:text-[var(--color-text-primary)] ${FOCUS_RING_CLASS} disabled:cursor-not-allowed disabled:opacity-50`}
            disabled={busy}
            onClick={onCancel}
            type="button"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
