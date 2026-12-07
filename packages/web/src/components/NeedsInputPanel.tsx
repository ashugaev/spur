"use client";

import Link from "next/link";
import { lazy, Suspense, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { BusyContent } from "@/components/BusyContent";
import { FileAttachmentTextarea } from "@/components/FileAttachmentTextarea";
import { artifactUrl } from "@/components/SessionActionDialogs";
import type { ArtifactPreviewState } from "@/components/SessionDetail";
import { voicePlaceholder } from "@/components/VoiceInput";
import {
  DANGER_BUTTON_CLASS,
  FOCUS_RING_CLASS,
  HARD_WRAP_TEXT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "@/design/classes";
import { useVoiceInput } from "@/hooks/useVoiceInput";
import { formatRelativeTime } from "@/lib/format";
import { errorMessage, readApiErrorMessage } from "@/lib/json-payload";
import { isPrimarySubmitHotkey, isVoiceToggleHotkey } from "@/lib/submit-hotkeys";
import type {
  DashboardSession,
  SessionRequest,
  SessionRequestAnswer,
  SpurSessionArtifact,
} from "@/lib/types";

// The lightbox lives in the detail module; load it on first thumbnail click only.
const ArtifactLightbox = lazy(() =>
  import("@/components/SessionDetail").then((module) => ({ default: module.ArtifactLightbox })),
);

/** popover: dashboard row from sm. sheet: dashboard row below sm. card: session detail. */
export type NeedsInputSurface = "popover" | "sheet" | "card";

/** Accessible name of the row button that opens the request. */
export function needsInputLabel(request: SessionRequest | undefined): string {
  if (!request) return "Needs input in terminal";
  return request.kind === "consent" ? "Review interface consent" : "Answer agent question";
}

/** The one web answer path: POST /api/sessions/:id/answer. */
export function postRequestAnswer(
  sessionId: string,
  answer: SessionRequestAnswer,
): Promise<Response> {
  return fetch(`/api/sessions/${encodeURIComponent(sessionId)}/answer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(answer),
  });
}

const OPTION_CLASS = "max-sm:min-h-11 max-sm:w-full";
const LINK_CLASS = `text-label font-bold uppercase hover:no-underline ${FOCUS_RING_CLASS}`;

interface RequestImage {
  artifact: SpurSessionArtifact;
  href: string;
}

function requestImages(
  session: Pick<DashboardSession, "id" | "artifacts" | "lastActivityAt">,
  ids: readonly string[],
): RequestImage[] {
  return ids.map((id) => {
    const known = session.artifacts.find((artifact) => artifact.id === id);
    const extension = id.slice(id.lastIndexOf(".") + 1).toLowerCase();
    return {
      artifact: known ?? {
        id,
        name: id,
        size: 0,
        mimeType: extension === "jpg" ? "image/jpeg" : `image/${extension}`,
        kind: "image",
        origin: "intentional",
        createdAt: session.lastActivityAt,
        updatedAt: session.lastActivityAt,
      },
      href: artifactUrl(session.id, id),
    };
  });
}

function RequestImageLightbox({
  images,
  index,
  onIndex,
  onClose,
}: {
  images: RequestImage[];
  index: number;
  onIndex: (index: number) => void;
  onClose: () => void;
}) {
  const [previewStates, setPreviewStates] = useState<Record<string, ArtifactPreviewState>>({});
  const canGoPrevious = index > 0;
  const canGoNext = index < images.length - 1;

  useEffect(() => {
    // Capture phase: Escape closes the lightbox only, not the popover or sheet under it.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      } else if (event.key === "ArrowLeft" && canGoPrevious) {
        event.preventDefault();
        onIndex(index - 1);
      } else if (event.key === "ArrowRight" && canGoNext) {
        event.preventDefault();
        onIndex(index + 1);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [canGoNext, canGoPrevious, index, onClose, onIndex]);

  const image = images[index];
  if (!image) return null;
  const setPreview = (artifactId: string, state: ArtifactPreviewState) =>
    setPreviewStates((current) => ({ ...current, [artifactId]: state }));

  return createPortal(
    <div data-needs-input-lightbox="true">
      <Suspense fallback={null}>
        <ArtifactLightbox
          artifact={image.artifact}
          artifactHref={image.href}
          canGoNext={canGoNext}
          canGoPrevious={canGoPrevious}
          position={{ index: index + 1, total: images.length }}
          previewState={previewStates[image.artifact.id] ?? "loading"}
          onClose={onClose}
          onNext={() => canGoNext && onIndex(index + 1)}
          onPrevious={() => canGoPrevious && onIndex(index - 1)}
          onPreviewError={(artifactId) => setPreview(artifactId, "error")}
          onPreviewReady={(artifactId) => setPreview(artifactId, "ready")}
        />
      </Suspense>
    </div>,
    document.body,
  );
}

function Thumbnails({
  images,
  compact,
  disabled,
}: {
  images: RequestImage[];
  compact: boolean;
  disabled: boolean;
}) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  if (images.length === 0) return null;
  return (
    <>
      <div className="flex flex-wrap gap-1.5">
        {images.map((image, index) => (
          <button
            aria-label={`Open image ${index + 1} of ${images.length}`}
            className={`${compact ? "h-11.25 w-18" : "h-15 w-24"} shrink-0 border border-[var(--color-border-default)] bg-[var(--color-bg-base)] p-0 ${FOCUS_RING_CLASS} disabled:cursor-not-allowed disabled:opacity-50`}
            disabled={disabled}
            key={image.artifact.id}
            title={image.artifact.name}
            type="button"
            onClick={() => setOpenIndex(index)}
          >
            <img alt="" className="block h-full w-full object-cover" src={image.href} />
          </button>
        ))}
      </div>
      {openIndex !== null ? (
        <RequestImageLightbox
          images={images}
          index={openIndex}
          onClose={() => setOpenIndex(null)}
          onIndex={setOpenIndex}
        />
      ) : null}
    </>
  );
}

/** Text-only reply with voice; the primary submit hotkey sends. */
function ReplyBox({
  sessionId,
  value,
  onChange,
  onSubmit,
}: {
  sessionId: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
}) {
  const voice = useVoiceInput({
    contextKey: `needs-input:${sessionId}`,
    onTranscribed: (text) => onChange(value.trim() ? `${value}\n${text}` : text),
  });
  return (
    <FileAttachmentTextarea
      ariaLabel="Reply"
      minHeightClass="min-h-20"
      onChange={onChange}
      onKeyDown={(event) => {
        if (isVoiceToggleHotkey(event)) {
          event.preventDefault();
          voice.toggleRecording();
        } else if (isPrimarySubmitHotkey(event)) {
          event.preventDefault();
          onSubmit();
        }
      }}
      placeholder={voicePlaceholder("Reply", voice)}
      value={value}
      voice={voice}
    />
  );
}

/**
 * Body of a needs_input request: question, Claude menu or interface consent.
 * Every button posts through the one answer route; `onAnswered` runs after a 2xx.
 */
export function NeedsInputPanel({
  session,
  surface,
  openSessionHref,
  onAnswered,
}: {
  session: Pick<DashboardSession, "id" | "request" | "artifacts" | "lastActivityAt">;
  surface: NeedsInputSurface;
  /** Popover and sheet link to the session page. */
  openSessionHref?: string;
  onAnswered: () => void;
}) {
  const request = session.request;
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  const busy = busyKey !== null;
  const withReply =
    (request?.kind === "question" && surface !== "card") ||
    (request?.kind === "consent" && surface === "popover");

  const submit = async (key: string, send: () => Promise<Response>) => {
    if (busy) return;
    setBusyKey(key);
    setError(null);
    try {
      const response = await send();
      if (!response.ok) {
        setError(await readApiErrorMessage(response, "Failed to send answer"));
        return;
      }
      setReply("");
      onAnswered();
    } catch (submitError) {
      setError(errorMessage(submitError, "Failed to send answer"));
    } finally {
      setBusyKey(null);
    }
  };

  const answer = (key: string, body: SessionRequestAnswer) =>
    void submit(key, () => postRequestAnswer(session.id, body));

  const sendReply = () => {
    const text = reply.trim();
    if (!text || !request || busy) return;
    if (request.kind === "question") {
      answer("reply", { requestId: request.id, text });
      return;
    }
    // Consent has no text answer; a reply reaches the agent as a message.
    void submit("reply", () =>
      fetch(`/api/sessions/${encodeURIComponent(session.id)}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: text }),
      }),
    );
  };

  const optionButton = (key: string, label: string, title: string, body: SessionRequestAnswer) => (
    <button
      aria-busy={busyKey === key || undefined}
      className={`${SECONDARY_BUTTON_CLASS} ${OPTION_CLASS}`}
      disabled={busy}
      key={key}
      title={title}
      type="button"
      onClick={() => answer(key, body)}
    >
      <BusyContent busy={busyKey === key}>{label}</BusyContent>
    </button>
  );

  const images = request && request.kind !== "menu" ? requestImages(session, request.images) : [];
  const openLink = (className: string) =>
    openSessionHref ? (
      <Link className={`${className} ${LINK_CLASS}`} href={openSessionHref}>
        Open session
      </Link>
    ) : null;
  const questionReply = request?.kind === "question" && withReply;

  return (
    <div aria-busy={busy || undefined} className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2 text-label">
        <span className="font-bold uppercase tracking-caps text-[var(--color-status-error)]">
          {request?.kind === "consent" ? "Interface consent" : "Agent asks"}
        </span>
        <span className="ml-auto text-[var(--color-text-tertiary)]">
          {formatRelativeTime(session.lastActivityAt)}
        </span>
      </div>

      {!request ? (
        <p className="text-[var(--color-text-primary)]">Needs input in terminal</p>
      ) : (
        <p className={`${HARD_WRAP_TEXT_CLASS} text-[var(--color-text-primary)]`}>
          {request.kind === "consent" ? request.summary : request.question}
        </p>
      )}

      {request?.kind === "consent" && request.surfaces.length > 0 ? (
        <>
          <span className="text-label font-bold uppercase tracking-caps text-[var(--color-text-tertiary)]">
            Surfaces
          </span>
          <ul aria-label="Surfaces" className="flex flex-wrap gap-1.5">
            {request.surfaces.map((name) => (
              <li
                className="border border-[var(--color-border-default)] px-2 py-0.5 font-mono text-label text-[var(--color-text-secondary)]"
                key={name}
              >
                {name}
              </li>
            ))}
          </ul>
        </>
      ) : null}

      <Thumbnails compact={surface === "popover"} disabled={busy} images={images} />

      {request?.kind === "question" && request.options.length > 0 ? (
        <div className="flex flex-wrap gap-2 max-sm:flex-col">
          {request.options.map((option) =>
            optionButton(`value:${option.value}`, option.text, option.value, {
              requestId: request.id,
              value: option.value,
            }),
          )}
        </div>
      ) : null}

      {request?.kind === "menu" ? (
        <div className="flex flex-wrap gap-2 max-sm:flex-col">
          {request.options.map((option) =>
            optionButton(`index:${option.index}`, option.text, option.text, {
              menuId: request.id,
              optionIndex: option.index,
            }),
          )}
        </div>
      ) : null}

      {withReply ? (
        <ReplyBox sessionId={session.id} value={reply} onChange={setReply} onSubmit={sendReply} />
      ) : null}

      {questionReply ? (
        <div className="flex items-center justify-end gap-2">
          {surface === "popover" ? openLink("mr-auto") : null}
          <button
            aria-busy={busyKey === "reply" || undefined}
            className={`${PRIMARY_BUTTON_CLASS} ${OPTION_CLASS}`}
            disabled={busy || !reply.trim()}
            type="button"
            onClick={sendReply}
          >
            <BusyContent busy={busyKey === "reply"}>Send</BusyContent>
          </button>
        </div>
      ) : null}

      {request?.kind === "consent" ? (
        <div className="flex flex-wrap items-center gap-2 max-sm:flex-col max-sm:items-stretch">
          <a
            className={`mr-auto max-sm:mr-0 ${LINK_CLASS}`}
            href={artifactUrl(session.id, request.manifestArtifact)}
            rel="noreferrer"
            target="_blank"
          >
            Open full manifest
          </a>
          {withReply ? (
            <button
              aria-busy={busyKey === "reply" || undefined}
              className={`${SECONDARY_BUTTON_CLASS} ${OPTION_CLASS}`}
              disabled={busy || !reply.trim()}
              type="button"
              onClick={sendReply}
            >
              <BusyContent busy={busyKey === "reply"}>Send</BusyContent>
            </button>
          ) : null}
          <button
            aria-busy={busyKey === "rejected" || undefined}
            className={`${DANGER_BUTTON_CLASS} ${OPTION_CLASS}`}
            disabled={busy}
            type="button"
            onClick={() => answer("rejected", { challenge: request.id, decision: "rejected" })}
          >
            <BusyContent busy={busyKey === "rejected"}>Reject</BusyContent>
          </button>
          <button
            aria-busy={busyKey === "approved" || undefined}
            className={`${PRIMARY_BUTTON_CLASS} ${OPTION_CLASS}`}
            disabled={busy}
            type="button"
            onClick={() => answer("approved", { challenge: request.id, decision: "approved" })}
          >
            <BusyContent busy={busyKey === "approved"}>Approve</BusyContent>
          </button>
        </div>
      ) : null}

      {request?.kind === "question" && surface === "card" ? (
        <span className="text-label text-[var(--color-text-tertiary)]">
          Send in Message answers this question
        </span>
      ) : null}

      {surface === "sheet" || (surface === "popover" && !questionReply) ? openLink("") : null}

      {error ? (
        <div
          className={`border border-[var(--color-status-error-border)] bg-[var(--color-status-error-bg)] px-2.5 py-1.5 text-[var(--color-status-error)] ${HARD_WRAP_TEXT_CLASS}`}
          role="alert"
        >
          {error}
        </div>
      ) : null}
    </div>
  );
}
