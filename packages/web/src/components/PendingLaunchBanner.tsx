"use client";

import { useRef, useState } from "react";
import { BusyContent } from "@/components/BusyContent";
import { readApiErrorMessage } from "@/lib/json-payload";

interface PendingLaunchBannerProps {
  sessionId: string;
  onSubmitted: () => Promise<unknown>;
  typed?: boolean;
  uncertain?: boolean;
}

// A public hold need not identify what reached the composer. The daemon owns
// authorization for the manual submit key.
export function PendingLaunchBanner({
  sessionId,
  onSubmitted,
  typed,
  uncertain,
}: PendingLaunchBannerProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);

  const submit = async () => {
    if (uncertain || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/launch/submit`, {
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(await readApiErrorMessage(response, "Failed to submit the prompt"));
      }
      await onSubmitted();
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "Failed to submit the prompt");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 border border-[var(--color-status-attention)] px-2.5 py-1.5 text-[var(--color-text-secondary)]"
    >
      <span className="min-w-0 flex-1">
        {typed
          ? "Input was placed in the agent’s composer. The agent has not confirmed it."
          : "Delivery unconfirmed. Inspect the session to check its status."}{" "}
        Messages are held pending confirmation.
        {error ? <span className="block text-[var(--color-status-error)]">{error}</span> : null}
      </span>
      {!uncertain ? (
        <button
          type="button"
          aria-busy={busy || undefined}
          disabled={busy}
          onClick={() => void submit()}
          className="inline-flex items-center gap-2 border border-[var(--color-border-strong)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-primary)] transition hover:bg-[var(--color-hover-overlay)] disabled:opacity-50"
        >
          <BusyContent busy={busy}>Submit prompt</BusyContent>
        </button>
      ) : null}
    </div>
  );
}
