"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePoll } from "@/hooks/usePoll";
import { ATTENTION_BUTTON_CLASS } from "@/design/classes";
import { cn } from "@/lib/cn";
import { parseCodexQuestionState, type CodexQuestionFrame } from "@/lib/codex-question-offer";
import type { CodexQuestionState } from "@/lib/types";
import { Spinner } from "@/components/icons/Spinner";

interface Props {
  sessionId: string;
  connected: boolean;
  frame: CodexQuestionFrame;
  readFrame: () => CodexQuestionFrame;
  sendKey: (key: string) => boolean;
  focusTerminal: () => void;
}

export function CodexQuestionsButton({
  sessionId,
  connected,
  frame,
  readFrame,
  sendKey,
  focusTerminal,
}: Props) {
  const [questions, setQuestions] = useState<CodexQuestionState | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openingRef = useRef(false);
  useEffect(() => {
    setQuestions(null);
  }, [connected, sessionId]);
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!connected) {
        setQuestions(null);
        return "ok" as const;
      }
      try {
        const response = await fetch(
          `/api/sessions/${encodeURIComponent(sessionId)}/conversation`,
          { signal },
        );
        if (!response.ok) throw new Error("Question state unavailable");
        const payload: unknown = await response.json();
        if (!signal.aborted) setQuestions(parseCodexQuestionState(payload));
        return "ok" as const;
      } catch {
        if (!signal.aborted) setQuestions(null);
        return signal.aborted ? ("ok" as const) : ("failed" as const);
      }
    },
    [connected, sessionId],
  );
  usePoll(load, 2000);

  useEffect(() => {
    if (!opening) return;
    if (!connected) {
      openingRef.current = false;
      setOpening(false);
      setError("Terminal disconnected. Check the terminal before retrying.");
      return;
    }
    if (frame.expanded || questions?.questions.length === 0) {
      openingRef.current = false;
      setOpening(false);
      return;
    }
    const timer = window.setTimeout(() => {
      openingRef.current = false;
      setOpening(false);
      setError("Question editor did not open. Check the terminal before retrying.");
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [connected, frame.expanded, opening, questions?.questions.length]);

  const offer = frame.offer;
  const available =
    connected && questions && offer && offer.count <= questions.questions.length && !frame.expanded;

  const open = () => {
    if (openingRef.current || !available) return;
    const current = readFrame();
    if (
      !current.offer ||
      current.expanded ||
      current.offer.key !== offer.key ||
      current.offer.count !== offer.count
    )
      return;
    setError(null);
    openingRef.current = true;
    setOpening(true);
    try {
      if (!sendKey(current.offer.key))
        throw new Error("Terminal disconnected. Reconnect before opening questions.");
      focusTerminal();
    } catch (cause) {
      openingRef.current = false;
      setOpening(false);
      setError(cause instanceof Error ? cause.message : "Could not open questions");
    }
  };

  return (
    <>
      {available ? (
        <button
          aria-busy={opening}
          aria-label={`Open ${offer.count} Codex ${offer.count === 1 ? "question" : "questions"}`}
          className={cn(
            ATTENTION_BUTTON_CLASS,
            "inline-flex min-h-11 items-center gap-1 text-label sm:min-h-10 xl:min-h-8",
          )}
          disabled={opening}
          onClick={open}
          title={`Answer in Codex (${offer.label})`}
          type="button"
        >
          Questions {offer.count}
          {opening ? <Spinner className="h-3 w-3" /> : null}
        </button>
      ) : null}
      {error ? (
        <span className="text-[var(--color-status-error)]" role="alert">
          {error}
        </span>
      ) : null}
    </>
  );
}
