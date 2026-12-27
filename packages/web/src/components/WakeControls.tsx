"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";
import { errorMessage, readApiErrorMessage } from "@/lib/json-payload";
import { toDashboardSession, type DashboardSession, type SpurSessionView } from "@/lib/types";
import { Spinner } from "@/components/icons/Spinner";
import { FOCUS_RING_CLASS } from "@/design/classes";
import { cn } from "@/lib/cn";
import { formatClockTime } from "@/lib/format";
import styles from "./SessionHeader.module.css";
import {
  formatIntervalDuration,
  formatWakeCountdown,
  getWakeSummaries,
  type WakeSummary,
  type WakeTarget,
} from "@/lib/wake-format";

function WakeIcon({ recurring }: { recurring: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.5"
      viewBox="0 0 24 24"
    >
      <circle cx="12" cy="12" r="8" />
      <path d="M12 8v5l3 2" />
      {recurring ? <path d="M4 12a8 8 0 0 1 13.5-5.8M20 12a8 8 0 0 1-13.5 5.8" /> : null}
    </svg>
  );
}

function canWakeNow(session: DashboardSession): boolean {
  return (
    session.status === "running" || session.status === "stopped" || session.status === "paused"
  );
}

function wakeAriaLabel(summaries: WakeSummary[]): string {
  if (summaries.length === 1) {
    const summary = summaries[0];
    if (summary.kind === "interval") return "Interval wake scheduled";
    if (summary.kind === "daily") return "Daily wake scheduled";
    return "Wake scheduled";
  }
  return `${summaries.length} wakes configured`;
}

interface WakeControlsProps {
  session: DashboardSession;
  onSessionUpdated: (session: DashboardSession) => void;
  onRefresh: () => Promise<void>;
  showSuccessToast: (message: string) => number;
  showErrorToast: (message: string) => number;
  inputFieldEdges?: boolean;
  anchor?: HTMLElement | null;
}

export function WakeControls({
  session,
  onSessionUpdated,
  onRefresh,
  showSuccessToast,
  showErrorToast,
  inputFieldEdges = false,
  anchor,
}: WakeControlsProps) {
  const summaries = useMemo(() => getWakeSummaries(session), [session]);
  const [open, setOpen] = useState(false);
  const [drafts, setDrafts] = useState<Partial<Record<WakeTarget, string>>>({});
  const [busyTarget, setBusyTarget] = useState<WakeTarget | null>(null);
  const [busyAction, setBusyAction] = useState<"save" | "wake" | null>(null);
  const pending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const dueAt = summaries[0]?.dueAt;
  useEffect(() => {
    if (!dueAt) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [dueAt]);

  useEffect(() => {
    if (!open) return;
    setDrafts((current) => {
      const next = { ...current };
      for (const summary of summaries) {
        if (next[summary.target] === undefined) {
          next[summary.target] = summary.message;
        }
      }
      return next;
    });
  }, [open, summaries]);

  const close = () => {
    setOpen(false);
    setDrafts({});
    setError(null);
  };

  const { containerRef, buttonRef, menuRef, menuStyle } = useAnchoredMenu({
    open,
    onClose: close,
    contentDeps: [summaries.length, error, busyTarget, busyAction, drafts, anchor],
  });

  if (summaries.length === 0) return null;

  const primarySummary = summaries[0];
  const countdown = formatWakeCountdown(primarySummary.dueAt, nowMs);
  const wakeTime = formatClockTime(primarySummary.dueAt);
  const headerWakeDescription = `${primarySummary.label} · ${wakeTime} · ${countdown}${summaries.length > 1 ? ` · +${summaries.length - 1}` : ""}`;
  const wakeNowAllowed = canWakeNow(session);

  async function saveMessage(target: WakeTarget) {
    const draft = drafts[target]?.trim() ?? "";
    const summary = summaries.find((entry) => entry.target === target);
    if (!summary || !draft || draft === summary.message || pending.current) return;

    pending.current = true;
    setBusyTarget(target);
    setBusyAction("save");
    setError(null);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/wake`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target, message: draft }),
      });
      if (!response.ok) {
        throw new Error(await readApiErrorMessage(response, "Failed to save wake message"));
      }
      const payload = (await response.json()) as SpurSessionView;
      onSessionUpdated(toDashboardSession(payload));
      setDrafts((current) => {
        const next: Partial<Record<WakeTarget, string>> = {};
        for (const [key, value] of Object.entries(current)) {
          if (key !== target) next[key as WakeTarget] = value;
        }
        return next;
      });
      showSuccessToast("Wake message saved");
    } catch (saveError) {
      const message = errorMessage(saveError, "Failed to save wake message");
      setError(message);
      showErrorToast(message);
      await onRefresh();
    } finally {
      pending.current = false;
      setBusyTarget(null);
      setBusyAction(null);
    }
  }

  async function wakeNow(target: WakeTarget) {
    const summary = summaries.find((entry) => entry.target === target);
    const draft = drafts[target];
    if (!summary || pending.current) return;
    if (draft !== undefined && draft.trim() !== summary.message) return;
    if (!wakeNowAllowed) return;

    pending.current = true;
    setBusyTarget(target);
    setBusyAction("wake");
    setError(null);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/wake`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target, dispatch: true }),
      });
      if (!response.ok) {
        throw new Error(await readApiErrorMessage(response, "Failed to wake session"));
      }
      const payload = (await response.json()) as SpurSessionView;
      onSessionUpdated(toDashboardSession(payload));
      showSuccessToast("Wake message sent");
    } catch (wakeError) {
      const message = errorMessage(wakeError, "Failed to wake session");
      setError(message);
      showErrorToast(message);
      await onRefresh();
    } finally {
      pending.current = false;
      setBusyTarget(null);
      setBusyAction(null);
    }
  }

  const popover = open ? (
    <div
      aria-label="Wake controls"
      className="fixed z-30 w-[20rem] max-w-[calc(100vw-1rem)] border border-[var(--color-border-default)] bg-[var(--color-bg-elevated)] py-2 shadow-overlay"
      ref={menuRef}
      role="dialog"
      style={menuStyle}
    >
      <div className="space-y-3 px-2.5">
        {summaries.map((summary) => {
          const draft = drafts[summary.target] ?? summary.message;
          const trimmedDraft = draft.trim();
          const dirty = trimmedDraft !== summary.message;
          const rowBusy = busyTarget === summary.target;
          const otherRowBusy = busyTarget !== null && busyTarget !== summary.target;
          const saveDisabled =
            otherRowBusy || !trimmedDraft || !dirty || (rowBusy && busyAction === "save");
          const wakeDisabled =
            otherRowBusy || dirty || !wakeNowAllowed || (rowBusy && busyAction === "wake");
          const recordCountdown = formatWakeCountdown(summary.dueAt, nowMs);

          return (
            <section
              className="border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-2 py-2"
              key={summary.target}
            >
              <div className="flex items-center justify-between gap-3">
                <span className="text-label font-bold uppercase tracking-label text-[var(--color-status-attention)]">
                  {summary.label}
                </span>
                <span className="font-mono text-[var(--color-text-primary)]">
                  {recordCountdown}
                </span>
              </div>
              {summary.intervalMs ? (
                <span className="mt-1 block font-mono text-label uppercase tracking-meta text-[var(--color-text-tertiary)]">
                  every {formatIntervalDuration(summary.intervalMs)}
                </span>
              ) : null}
              {summary.dailyAt ? (
                <span className="mt-1 block font-mono text-label uppercase tracking-meta text-[var(--color-text-tertiary)]">
                  daily {summary.dailyAt.join(", ")}
                </span>
              ) : null}
              {summary.stopCondition ? (
                <span className="mt-1 block min-w-0 truncate text-[var(--color-text-secondary)]">
                  until {summary.stopCondition}
                </span>
              ) : null}
              <label className="mt-2 block text-label uppercase tracking-label text-[var(--color-text-tertiary)]">
                Message
                <textarea
                  aria-label={`${summary.label} message`}
                  className={cn(
                    "mt-1 block w-full min-h-[4.5rem] resize-y border bg-[var(--color-bg-base)] px-2 py-1.5 text-[var(--color-text-primary)]",
                    inputFieldEdges
                      ? "border-[var(--color-input-border)]"
                      : "border-[var(--color-border-default)]",
                  )}
                  disabled={rowBusy}
                  onChange={(event) => {
                    const value = event.target.value;
                    setDrafts((current) => ({ ...current, [summary.target]: value }));
                  }}
                  value={draft}
                />
              </label>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  aria-busy={(busyTarget === summary.target && busyAction === "save") || undefined}
                  className="inline-flex items-center gap-1.5 border border-[var(--color-border-default)] px-2 py-1.5 text-label uppercase tracking-meta text-[var(--color-text-secondary)] transition hover:bg-[var(--color-hover-overlay)] disabled:opacity-50"
                  disabled={saveDisabled}
                  onClick={() => saveMessage(summary.target)}
                  type="button"
                >
                  {busyTarget === summary.target && busyAction === "save" ? (
                    <Spinner className="h-3 w-3" strokeWidth={1.5} />
                  ) : null}
                  Save message
                </button>
                <button
                  aria-busy={(busyTarget === summary.target && busyAction === "wake") || undefined}
                  className="inline-flex items-center gap-1.5 border border-[var(--color-border-default)] px-2 py-1.5 text-label uppercase tracking-meta text-[var(--color-status-attention)] transition hover:bg-[var(--color-hover-overlay)] disabled:opacity-50"
                  disabled={wakeDisabled}
                  onClick={() => wakeNow(summary.target)}
                  type="button"
                >
                  {busyTarget === summary.target && busyAction === "wake" ? (
                    <Spinner className="h-3 w-3" strokeWidth={1.5} />
                  ) : null}
                  Wake now
                </button>
              </div>
            </section>
          );
        })}
      </div>
      {error ? (
        <div
          className="mt-2 border-t border-[var(--color-border-subtle)] px-2.5 pt-2 text-[var(--color-status-error)]"
          role="alert"
        >
          {error}
        </div>
      ) : null}
    </div>
  ) : null;

  const controls = (
    <div className="relative inline-flex" ref={containerRef}>
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={wakeAriaLabel(summaries)}
        aria-description={headerWakeDescription}
        className={cn(
          "inline-flex items-center gap-1 whitespace-nowrap text-[var(--color-status-attention)] transition hover:bg-[var(--color-hover-overlay)]",
          inputFieldEdges
            ? styles.wakeTarget
            : "relative h-6 border border-[var(--color-border-default)] px-2 text-meta after:absolute after:inset-x-0 after:-inset-y-2.5",
          FOCUS_RING_CLASS,
        )}
        onClick={() => setOpen((value) => !value)}
        ref={buttonRef}
        title={headerWakeDescription}
        type="button"
      >
        <WakeIcon recurring={summaries.some((summary) => summary.kind !== "one-shot")} />
        <span className={inputFieldEdges ? styles.wakeTime : undefined}>
          {countdown === "due now" ? countdown : wakeTime}
          {inputFieldEdges && countdown !== "due now" ? (
            <span className={styles.wakeCountdown}> · {countdown}</span>
          ) : null}
          {summaries.length > 1 ? (
            <span className={styles.wakeCountdown}> +{summaries.length - 1}</span>
          ) : null}
        </span>
      </button>
      {popover}
    </div>
  );
  return anchor === undefined ? controls : anchor && createPortal(controls, anchor);
}
