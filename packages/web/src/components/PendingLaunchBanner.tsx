"use client";

import { useState } from "react";
import { BusyContent } from "@/components/BusyContent";
import { readApiErrorMessage } from "@/lib/json-payload";

interface PendingLaunchBannerProps {
  sessionId: string;
  onSubmitted: () => Promise<unknown>;
  inputUnknown: boolean;
}

// The daemon holds immediate input. Submit presses Enter over a known prompt.
export function PendingLaunchBanner({
  sessionId,
  onSubmitted,
  inputUnknown,
}: PendingLaunchBannerProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (inputUnknown) return;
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
      setBusy(false);
    }
  };

  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 border border-[var(--color-status-attention)] px-2.5 py-1.5 text-[var(--color-text-secondary)]"
    >
      <span className="min-w-0 flex-1">
        {inputUnknown
          ? "Delivery unconfirmed. Inspect the session to check its status."
          : "Agent has not confirmed the last prompt. Messages are held until it does."}
        {error ? <span className="block text-[var(--color-status-error)]">{error}</span> : null}
      </span>
      {!inputUnknown ? (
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
