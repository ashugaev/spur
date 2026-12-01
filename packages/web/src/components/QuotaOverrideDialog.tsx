import { BusyContent } from "@/components/BusyContent";
import { IconCloseButton } from "@/components/IconCloseButton";
import { DANGER_BUTTON_CLASS, SECONDARY_BUTTON_CLASS } from "@/design/classes";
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-backdrop)] px-4">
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
            className={`${DANGER_BUTTON_CLASS} px-3 py-1.5`}
            disabled={busy}
            onClick={onConfirm}
            type="button"
          >
            <BusyContent busy={busy}>{verb} anyway</BusyContent>
          </button>
          <button
            className={`${SECONDARY_BUTTON_CLASS} px-3 py-1.5`}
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
