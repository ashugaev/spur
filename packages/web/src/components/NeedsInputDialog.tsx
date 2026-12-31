"use client";

import {
  lazy,
  Suspense,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type Ref,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import { BusyContent } from "@/components/BusyContent";
import { IconCloseButton } from "@/components/IconCloseButton";
import { AgentLogoIcon } from "@/components/icons/AgentLogoIcon";
import { AlertIcon } from "@/components/icons/AlertIcon";
import { ChatIcon } from "@/components/icons/ChatIcon";
import { CheckIcon } from "@/components/icons/CheckIcon";
import { SendIcon } from "@/components/icons/SendIcon";
import { Spinner } from "@/components/icons/Spinner";
import { artifactUrl } from "@/components/SessionActionDialogs";
import type { ArtifactPreviewState } from "@/components/SessionDetail";
import { VoiceControls, voicePlaceholder } from "@/components/VoiceInput";
import { useShowShortcutHints } from "@/components/ShortcutHints";
import {
  DANGER_BUTTON_CLASS,
  FOCUS_RING_CLASS,
  HARD_WRAP_TEXT_CLASS,
  ICON_BUTTON_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "@/design/classes";
import { useVoiceInput } from "@/hooks/useVoiceInput";
import { useRequestAnswers } from "@/hooks/useRequestAnswers";
import { AnswerOutcomeUnknown, requestAnswers } from "@/lib/request-answers";
import { formatRelativeTime, getSessionTitle } from "@/lib/format";
import {
  pendingQuestionCount,
  type DashboardSession,
  type RequestAnswerValue,
  type RequestOption,
  type RequestQuestion,
  type SessionRequest,
  type SessionRequestAnswer,
  type SpurSessionArtifact,
} from "@/lib/types";

// The lightbox lives in the detail module; load it on first thumbnail click only.
const ArtifactLightbox = lazy(() =>
  import("@/components/SessionDetail").then((module) => ({ default: module.ArtifactLightbox })),
);
const RequestOverlayContext = createContext<HTMLElement | null>(null);

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), textarea, [tabindex]:not([tabindex="-1"])';

const LINK_CLASS = `text-label font-bold uppercase hover:no-underline ${FOCUS_RING_CLASS}`;

/** Why an answer was not sent: the daemon refused it, or no response came back. */
type SendFailure = "rejected" | "offline" | "unknown";

const NOT_SENT: Record<SendFailure, string> = {
  rejected: "Not sent. The agent did not accept the answer.",
  offline: "Not sent. Spur is unreachable.",
  unknown: "Delivery unconfirmed. Refresh to check the answer status before answering again.",
};

/** A refused answer, or 502: the web route could not reach the daemon. */
function refusal(response: Response): SendFailure {
  return response.status === 502 ? "offline" : "rejected";
}

const RETIRED_TEXT = "Answered elsewhere. Nothing was sent from here.";

/** The daemon's `reason` on a 409 answer, undefined when the body carries none. */
async function conflictReason(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    return typeof body === "object" &&
      body !== null &&
      "reason" in body &&
      typeof body.reason === "string"
      ? body.reason
      : undefined;
  } catch {
    return undefined;
  }
}

/** Consent 409 reasons meaning the request is gone; others leave it pending. */
const CONSENT_GONE = new Set(["superseded", "decided", "retired"]);

/**
 * Whether the request this modal opened on is gone: the live session no longer carries
 * it, or the daemon answered 409. Never flips while a send is in flight or after our own
 * last answer.
 */
function useRequestRetired(session: DashboardSession, requestId: string, hold: boolean) {
  const [retired, setRetired] = useState(false);
  const liveId = session.request?.id;
  useEffect(() => {
    if (!hold && liveId !== requestId) setRetired(true);
  }, [hold, liveId, requestId]);
  return [retired, setRetired] as const;
}

/** Failure line: a full row above the footer buttons on a phone, inline from sm up. */
const FAILURE_CLASS =
  "text-[var(--color-status-error)] max-sm:order-first max-sm:basis-full sm:ml-auto";

/** Accessible name of the row button that opens the request. */
export function needsInputLabel(request: SessionRequest | undefined): string {
  if (!request) return "Needs input in terminal";
  if (request.kind === "consent") return "Review interface consent";
  const count = pendingQuestionCount(request);
  return count === 1 ? "Answer agent question" : `Answer ${count} agent questions`;
}

/** "waiting 3m" from the time the request was asked. */
export function formatWaiting(askedAt: string): string {
  const relative = formatRelativeTime(askedAt);
  return relative === "just now" ? relative : `waiting ${relative.replace(/ ago$/, "")}`;
}

/** The one web answer path: POST /api/sessions/:id/answer. */
export function postRequestAnswer(
  session: DashboardSession,
  answer: SessionRequestAnswer,
): Promise<Response | undefined> {
  return requestAnswers.submit(session, answer, () =>
    fetch(`/api/sessions/${encodeURIComponent(session.id)}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(answer),
    }),
  );
}

/** A question or a detected Claude menu, as one step of the modal. */
interface AskStep {
  question: string;
  options: RequestOption[];
  images: string[];
  imageBytes: (number | null)[];
  multiSelect: boolean;
}

type AskableRequest = Extract<SessionRequest, { kind: "question" | "menu" }>;

function askSteps(request: AskableRequest): AskStep[] {
  if (request.kind === "menu") {
    return [
      {
        question: request.question,
        options: request.options.map((option) => ({
          text: option.text,
          value: String(option.index),
          ...(option.description ? { description: option.description } : {}),
        })),
        images: [],
        imageBytes: [],
        multiSelect: false,
      },
    ];
  }
  return request.questions.map((question) => ({
    question: question.question,
    options: question.options,
    images: question.images,
    imageBytes: question.imageBytes,
    multiSelect: question.multiSelect === true,
  }));
}

/** Display text of a stored answer. */
function answerText(step: AskStep, answer: RequestAnswerValue): string {
  const label = (value: string) =>
    step.options.find((option) => option.value === value)?.text ?? value;
  if (answer.kind === "option") return label(answer.value);
  if (answer.kind === "options") return answer.values.map(label).join(", ");
  return step.options.length > 0 ? `Other: ${answer.text}` : answer.text;
}

interface RequestImage {
  artifact: SpurSessionArtifact;
  href: string;
  /** The daemon found no file for this id. */
  missing: boolean;
}

/** Request images; bytes[i] is the daemon-read size of ids[i], null once the file is gone. */
function requestImages(
  session: DashboardSession,
  ids: readonly string[],
  bytes: readonly (number | null)[],
): RequestImage[] {
  return ids.map((id, index) => {
    const known = session.artifacts.find((artifact) => artifact.id === id);
    const extension = id.slice(id.lastIndexOf(".") + 1).toLowerCase();
    const size = bytes[index];
    return {
      missing: size === null,
      artifact: known ?? {
        id,
        name: id,
        size: size ?? 0,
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
  const overlayContainer = useContext(RequestOverlayContext);
  const [previewStates, setPreviewStates] = useState<Record<string, ArtifactPreviewState>>({});
  const canGoPrevious = index > 0;
  const canGoNext = index < images.length - 1;

  useEffect(() => {
    // Capture phase: Escape closes the lightbox only, not the modal under it.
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
    // Above the ask modal (z-60): the lightbox itself is z-50.
    <div className="relative z-[70]" data-needs-input-lightbox="true">
      <Suspense fallback={null}>
        <ArtifactLightbox
          artifact={image.artifact}
          artifactHref={image.href}
          {...(image.missing ? { sizeLabel: "missing" } : {})}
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
    overlayContainer ?? document.body,
  );
}

/** Thumbnail strip under the prompt; click opens the lightbox across these images. */
function ThumbnailStrip({
  images,
  onOpen,
}: {
  images: RequestImage[];
  onOpen: (index: number) => void;
}) {
  if (images.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5 px-4 pb-3">
      {images.map((image, index) => (
        <button
          aria-label={`Open image ${index + 1} of ${images.length}`}
          className={`h-15 w-24 shrink-0 border border-[var(--color-border-default)] bg-[var(--color-bg-base)] p-0 ${FOCUS_RING_CLASS}`}
          key={image.artifact.id}
          title={image.artifact.name}
          type="button"
          onClick={() => onOpen(index)}
        >
          <img alt="" className="block h-full w-full object-cover" src={image.href} />
        </button>
      ))}
    </div>
  );
}

/** Header state: the user's turn, answers sent from here, or the request gone elsewhere. */
type StripState = "ask" | "sent" | "elsewhere";

const STRIP_TONE: Record<StripState, string> = {
  ask: "text-[var(--color-status-attention)]",
  sent: "text-[var(--color-status-ready)]",
  elsewhere: "text-[var(--color-text-secondary)]",
};

const STRIP_TITLE: Record<StripState, string> = {
  ask: "Your turn",
  sent: "Answers sent",
  elsewhere: "Answered elsewhere",
};

function Strip({
  state,
  waiting,
  counter,
  onClose,
}: {
  state: StripState;
  waiting: string | null;
  counter: string;
  onClose: () => void;
}) {
  const tone = STRIP_TONE[state];
  return (
    <div
      className={`flex shrink-0 items-center gap-3 border-b py-2 pl-4 pr-3 ${
        state === "ask"
          ? "border-[var(--color-status-attention-border)] bg-[var(--color-status-attention-bg)]"
          : "border-[var(--color-border-default)] bg-[var(--color-bg-base)]"
      }`}
      data-testid="ask-strip"
    >
      {state === "ask" ? (
        <ChatIcon className={`h-3.5 w-3.5 shrink-0 ${tone}`} />
      ) : (
        <CheckIcon className={`h-3.5 w-3.5 shrink-0 ${tone}`} />
      )}
      <span className={`whitespace-nowrap text-label font-bold uppercase tracking-caps ${tone}`}>
        {STRIP_TITLE[state]}
      </span>
      {waiting && state !== "elsewhere" ? (
        <span className="whitespace-nowrap text-meta text-[var(--color-text-secondary)]">
          {waiting}
        </span>
      ) : null}
      <span
        aria-live="polite"
        className="ml-auto whitespace-nowrap text-meta text-[var(--color-text-secondary)]"
        data-testid="ask-counter"
      >
        {state === "elsewhere" ? null : counter}
      </span>
      <IconCloseButton label="Close dialog" onClick={onClose} />
    </div>
  );
}

function ContextLine({ session }: { session: DashboardSession }) {
  return (
    <p className="px-4 pt-2 text-meta text-[var(--color-text-secondary)]">
      <b className="font-bold text-[var(--color-text-primary)]">{getSessionTitle(session)}</b> ·{" "}
      {session.projectName} · {session.agent}
    </p>
  );
}

function Footer({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-3 border-t border-[var(--color-border-default)] px-4 py-2.5 text-meta text-[var(--color-text-tertiary)]">
      {children}
    </div>
  );
}

const FOOTER_BUTTON_CLASS = "max-sm:min-h-11 max-sm:flex-1";
const KBD_CLASS = "border border-[var(--color-border-strong)] px-1 text-label";

/** Text row: "Other answer" on a choice question, the answer on a text-only one. */
function TextAnswerRow({
  inline,
  sessionId,
  label,
  busy,
  disabled,
  failed,
  text,
  setText,
  onSubmit,
}: {
  inline: boolean;
  sessionId: string;
  label: string;
  busy: boolean;
  disabled: boolean;
  /** The last text send failed; the text stays for Retry. */
  failed: boolean;
  /** Draft owned by the stepper: it survives a question answered elsewhere. */
  text: string;
  setText: Dispatch<SetStateAction<string>>;
  onSubmit: (text: string) => void;
}) {
  const showShortcutHints = useShowShortcutHints();
  const voice = useVoiceInput({
    contextKey: `needs-input:${sessionId}`,
    onTranscribed: (spoken) =>
      setText((current) => (current.trim() ? `${current} ${spoken}` : spoken)),
  });
  const submit = () => {
    if (text.trim() && !disabled) onSubmit(text.trim());
  };
  const actionSize = inline ? "size-11" : "size-8 max-sm:size-11";
  return (
    <div
      className={`flex items-center gap-2 pr-2 ${
        inline ? "py-0.5 pl-3" : "border-b border-[var(--color-border-subtle)] py-2 pl-4"
      }`}
    >
      <input
        aria-label={label}
        aria-invalid={failed || undefined}
        className={`min-w-0 flex-1 bg-transparent placeholder:text-[var(--color-text-tertiary)] ${inline ? "h-11" : "h-8 max-sm:h-11"} ${FOCUS_RING_CLASS} ${
          failed ? "text-[var(--color-status-error)]" : "text-[var(--color-text-primary)]"
        }`}
        data-ask-text="true"
        disabled={disabled}
        placeholder={inline ? label : voicePlaceholder(label, voice, showShortcutHints)}
        type="text"
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            submit();
          }
        }}
      />
      {failed ? (
        <span
          className="inline-flex text-[var(--color-status-error)]"
          data-testid="text-answer-error"
        >
          <AlertIcon className="h-3.5 w-3.5" />
        </span>
      ) : null}
      {voice.canUseVoice ? (
        <VoiceControls
          borderless
          className={`${ICON_BUTTON_CLASS} ${actionSize} border-transparent text-[var(--color-text-tertiary)]`}
          groupClassName="flex items-center gap-1"
          voice={voice}
        />
      ) : null}
      <button
        aria-busy={busy || undefined}
        aria-label="Send answer"
        className={`${ICON_BUTTON_CLASS} ${actionSize} text-[var(--color-text-secondary)]`}
        disabled={disabled || !text.trim()}
        type="button"
        onClick={submit}
      >
        {busy ? (
          <Spinner className="h-4 w-4" strokeWidth={1.5} />
        ) : (
          <SendIcon className="h-4 w-4" />
        )}
      </button>
    </div>
  );
}

interface Pending {
  key: string;
  body: SessionRequestAnswer;
  answer: RequestAnswerValue;
}

function QuestionSteps({
  session,
  request,
  onClose,
  onAnswered,
  onSent,
  inlineDraft,
}: {
  session: DashboardSession;
  request: AskableRequest;
  onClose?: () => void;
  onAnswered: () => void;
  onSent?: (total: number) => void;
  inlineDraft?: {
    text: string;
    setText: Dispatch<SetStateAction<string>>;
    onSubmit: () => void;
  };
}) {
  useRequestAnswers();
  const showShortcutHints = useShowShortcutHints();
  const inline = inlineDraft !== undefined;
  const delivery = requestAnswers.unsettled({ ...session, request });
  const steps = askSteps(request);
  const [answers, setAnswers] = useState<RequestAnswerValue[]>(() =>
    request.kind === "question" ? request.answers : [],
  );
  // Answers given before this open or from another source read "Answered earlier".
  const [earlier, setEarlier] = useState(answers.length);
  const [step, setStep] = useState(answers.length);
  // Multi-select picks by question index: an answer from another source never carries them on.
  const [checkedBy, setCheckedBy] = useState<Record<number, string[]>>({});
  const [sending, setSending] = useState<Pending | null>(null);
  const sendingRef = useRef(false);
  const [failed, setFailed] = useState<{ pending: Pending; reason: SendFailure } | null>(null);
  const [sent, setSent] = useState(false);
  const [retired, setRetired] = useRequestRetired(session, request.id, sending !== null || sent);
  const [openImage, setOpenImage] = useState<number | null>(null);
  // Text drafts by question index: a draft never moves to another question.
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  // 1-based numbers of questions another source answered while this one was open.
  const [answeredElsewhere, setAnsweredElsewhere] = useState<{ from: number; to: number } | null>(
    null,
  );
  const bodyRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const live = requestAnswers.authoritativeRequest(session);
  useEffect(() => {
    // Progress from another source (Telegram, CLI) advances the stepper; drafts stay unsent.
    if (live?.kind !== "question" || live.id !== request.id || sending) return;
    if (live.answers.length <= answers.length) return;
    setAnswers(live.answers);
    setEarlier(live.answers.length);
    setStep((current) => (current === answers.length ? live.answers.length : current));
    setAnsweredElsewhere({ from: answers.length + 1, to: live.answers.length });
    setFailed(null);
  }, [answers.length, live, request.id, sending]);

  useEffect(() => {
    if (inline) return;
    if (sent || retired) {
      closeRef.current?.focus();
      return;
    }
    bodyRef.current
      ?.querySelector<HTMLElement>("[data-ask-option]:not([disabled]), [data-ask-text]")
      ?.focus();
  }, [inline, retired, sent, step]);

  const current = steps[step];
  const shownAnswer = answers[step];
  const editable = !sent && !retired && step === answers.length && current !== undefined;
  const busy = sending !== null || delivery !== undefined;
  const draft = inlineDraft?.text ?? drafts[step] ?? "";
  const checked = checkedBy[step] ?? [];
  const setDraft: Dispatch<SetStateAction<string>> =
    inlineDraft?.setText ??
    ((value) =>
      setDrafts((current) => ({
        ...current,
        [step]: typeof value === "function" ? value(current[step] ?? "") : value,
      })));

  const post = async (pending: Pending) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    inlineDraft?.onSubmit();
    setSending(pending);
    setFailed(null);
    try {
      const response = await postRequestAnswer(session, pending.body);
      if (!response) {
        onAnswered();
        return;
      }
      if (response.status === 409) {
        // Another source moved the request on: refresh, never offer a stale Retry. A moved
        // question advances through the live view; a gone request closes the modal's input.
        if ((await conflictReason(response)) !== "index") setRetired(true);
        onAnswered();
        return;
      }
      if (!response.ok) {
        setFailed({ pending, reason: refusal(response) });
        return;
      }
      const next = [...answers, pending.answer];
      setAnswers(next);
      setCheckedBy((current) => ({ ...current, [answers.length]: [] }));
      if (inlineDraft) inlineDraft.setText("");
      else if ("questionIndex" in pending.body) {
        const { questionIndex } = pending.body;
        setDrafts((current) => ({ ...current, [questionIndex]: "" }));
      }
      setAnsweredElsewhere(null);
      onAnswered();
      if (next.length >= steps.length) {
        onSent?.(steps.length);
        if (request.kind === "question" && onClose) {
          // Escape may have unmounted this dialog while the answer was in flight.
          if (bodyRef.current) onClose();
        } else {
          setSent(true);
        }
      } else {
        setStep(next.length);
      }
    } catch (error) {
      setFailed({
        pending,
        reason: error instanceof AnswerOutcomeUnknown ? "unknown" : "rejected",
      });
    } finally {
      sendingRef.current = false;
      setSending(null);
    }
  };

  const questionIndex = answers.length;
  const pick = (option: RequestOption) =>
    void post({
      key: `option:${option.value}`,
      body:
        request.kind === "menu"
          ? { menuId: request.id, optionIndex: Number(option.value) }
          : { requestId: request.id, questionIndex, value: option.value },
      answer: { kind: "option", value: option.value },
    });
  const sendChecked = () => {
    if (request.kind !== "question" || checked.length === 0 || !current) return;
    const values = current.options
      .map((option) => option.value)
      .filter((value) => checked.includes(value));
    void post({
      key: "multi",
      body: { requestId: request.id, questionIndex, values },
      answer: { kind: "options", values },
    });
  };
  const sendText = (text: string) => {
    if (request.kind !== "question") return;
    void post({
      key: "text",
      body: { requestId: request.id, questionIndex, text },
      answer: { kind: "text", text },
    });
  };
  const toggle = (value: string) =>
    setCheckedBy((current) => {
      const values = current[step] ?? [];
      return {
        ...current,
        [step]: values.includes(value)
          ? values.filter((entry) => entry !== value)
          : [...values, value],
      };
    });

  useEffect(() => {
    if (inline || !editable || !current) return;
    // Number keys pick (or toggle) options; typing in the text row is left alone.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || busy) return;
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
        return;
      if (document.querySelector("[data-needs-input-lightbox]")) return;
      const option = /^[1-9]$/.test(event.key) ? current.options[Number(event.key) - 1] : undefined;
      if (!option) return;
      event.preventDefault();
      if (current.multiSelect) toggle(option.value);
      else pick(option);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const images = current ? requestImages(session, current.images, current.imageBytes) : [];
  const imageOptions =
    current !== undefined &&
    current.options.length > 0 &&
    current.images.length === current.options.length;
  const waiting = request.kind === "question" ? formatWaiting(request.askedAt) : null;
  const counter = `${Math.min(sent ? steps.length : step + 1, steps.length)} of ${steps.length}`;

  const optionRow = (option: RequestOption, index: number) => {
    const key = `option:${option.value}`;
    const isChecked = current?.multiSelect === true && checked.includes(option.value);
    const failedKey = failed?.pending.key;
    const picked = sending?.key === key || failedKey === key;
    // A failed multi-select send marks every checked row, like a failed single pick.
    const error = failedKey === key || (failedKey === "multi" && isChecked);
    return (
      <button
        aria-busy={sending?.key === key || undefined}
        aria-checked={current?.multiSelect ? isChecked : undefined}
        className={`grid w-full grid-cols-[22px_minmax(0,1fr)_16px] items-center gap-2.5 ${inline ? "min-h-11 px-3" : "min-h-10 px-4 max-sm:min-h-11"} py-2 text-left transition-colors hover:bg-[var(--color-hover-overlay)] disabled:cursor-default ${FOCUS_RING_CLASS} focus-visible:-outline-offset-1 ${
          picked ? "disabled:opacity-100" : "disabled:opacity-50"
        } ${error ? "text-[var(--color-status-error)]" : "text-[var(--color-text-primary)]"}`}
        data-ask-option="true"
        disabled={busy}
        role={current?.multiSelect ? "checkbox" : undefined}
        type="button"
        onClick={() => (current?.multiSelect ? toggle(option.value) : pick(option))}
      >
        <span
          className={`inline-flex h-5 items-center justify-center border text-label ${
            picked || isChecked
              ? "border-[var(--color-text-primary)] bg-[var(--color-text-primary)] text-[var(--color-bg-base)]"
              : "border-[var(--color-border-strong)] text-[var(--color-text-secondary)]"
          }`}
        >
          {index + 1}
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className={HARD_WRAP_TEXT_CLASS}>{option.text}</span>
          {option.description ? (
            <span className="text-meta text-[var(--color-text-secondary)]">
              {option.description}
            </span>
          ) : null}
        </span>
        <span className="inline-flex h-3.5 w-3.5">
          {sending?.key === key ? (
            <Spinner className="h-3.5 w-3.5" strokeWidth={1.5} />
          ) : error ? (
            <AlertIcon className="h-3.5 w-3.5" />
          ) : null}
        </span>
      </button>
    );
  };

  const errorFooter = failed ? (
    <>
      <span className={FAILURE_CLASS} role="alert">
        {NOT_SENT[failed.reason]}
      </span>
      <button
        className={`${SECONDARY_BUTTON_CLASS} ${FOOTER_BUTTON_CLASS}`}
        disabled={failed.reason === "unknown"}
        type="button"
        onClick={() => void post(failed.pending)}
      >
        Retry
      </button>
    </>
  ) : delivery === "unknown" ? (
    <span className={FAILURE_CLASS} role="alert">
      {NOT_SENT.unknown}
    </span>
  ) : null;

  return (
    <>
      {onClose ? (
        <Strip
          counter={counter}
          state={sent ? "sent" : retired ? "elsewhere" : "ask"}
          waiting={sent ? "just now" : waiting}
          onClose={onClose}
        />
      ) : null}
      <div className={inline ? undefined : "min-h-0 flex-1 overflow-y-auto"} ref={bodyRef}>
        {inline ? null : <ContextLine session={session} />}
        {answeredElsewhere && !sent && !retired ? (
          <div className="px-4 pt-1 text-meta text-[var(--color-text-tertiary)]" role="status">
            <p>
              {answeredElsewhere.from === answeredElsewhere.to
                ? `Question ${answeredElsewhere.from} was answered elsewhere`
                : `Questions ${answeredElsewhere.from}–${answeredElsewhere.to} were answered elsewhere`}
            </p>
            {Array.from(
              { length: answeredElsewhere.to - answeredElsewhere.from + 1 },
              (_, offset) => answeredElsewhere.from - 1 + offset,
            )
              .filter((index) => drafts[index]?.trim())
              .map((index) => (
                <p
                  className={`${HARD_WRAP_TEXT_CLASS} select-text`}
                  data-testid="unsent-draft"
                  key={index}
                >
                  Your unsent text: {drafts[index]}
                </p>
              ))}
          </div>
        ) : null}
        {sent ? (
          <ol aria-label="Answers" className="mt-3 border-t border-[var(--color-border-default)]">
            {steps.map((entry, index) => {
              const answer = answers[index];
              return (
                <li
                  className="grid grid-cols-[22px_minmax(0,1fr)] gap-2.5 border-b border-[var(--color-border-subtle)] px-4 py-2.5"
                  key={index}
                >
                  <span className="inline-flex h-5 items-center justify-center border border-[var(--color-border-strong)] text-label text-[var(--color-text-secondary)]">
                    {index + 1}
                  </span>
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className={`${HARD_WRAP_TEXT_CLASS} text-[var(--color-text-secondary)]`}>
                      {entry.question}
                    </span>
                    {answer ? (
                      <span className="flex items-center gap-1.5 font-medium text-[var(--color-text-primary)]">
                        <CheckIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-status-ready)]" />
                        {answerText(entry, answer)}
                      </span>
                    ) : null}
                    {index < earlier ? (
                      <span className="text-meta text-[var(--color-text-tertiary)]">
                        Answered earlier
                      </span>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ol>
        ) : retired ? (
          <div className="px-4 py-3 text-meta text-[var(--color-text-tertiary)]" role="status">
            <p>{RETIRED_TEXT}</p>
            {Object.entries(drafts)
              .filter(([, text]) => text.trim())
              .map(([index, text]) => (
                <p
                  className={`${HARD_WRAP_TEXT_CLASS} select-text`}
                  data-testid="unsent-draft"
                  key={index}
                >
                  Your unsent text: {text}
                </p>
              ))}
          </div>
        ) : current ? (
          <>
            <div className={inline ? "flex items-center gap-2 px-3 pt-2.5" : "px-4 pt-3"}>
              {inline ? (
                <span className="h-2 w-2 rounded-dot bg-[var(--color-status-attention)]" />
              ) : null}
              <span className="block text-label font-bold uppercase tracking-caps text-[var(--color-status-attention)]">
                {current.multiSelect ? "Pick any" : "Agent asks"}
              </span>
              {inline ? (
                <span className="flex items-center gap-1 text-meta text-[var(--color-text-secondary)]">
                  {session.agent === "claude" || session.agent === "codex" ? (
                    <AgentLogoIcon provider={session.agent} />
                  ) : null}
                  {waiting}
                </span>
              ) : null}
            </div>
            <p
              className={`${HARD_WRAP_TEXT_CLASS} ${inline ? "px-3 pt-2" : "px-4 pt-1.5"} pb-3 text-title leading-normal text-[var(--color-text-primary)]`}
            >
              {current.question}
            </p>
            {!editable ? (
              <div className="border-t border-[var(--color-border-default)] px-4 py-2.5">
                {shownAnswer ? (
                  <span className="flex items-center gap-1.5 font-medium text-[var(--color-text-primary)]">
                    <CheckIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-status-ready)]" />
                    {answerText(current, shownAnswer)}
                  </span>
                ) : null}
                {step < earlier ? (
                  <span className="text-meta text-[var(--color-text-tertiary)]">
                    Answered earlier
                  </span>
                ) : null}
              </div>
            ) : (
              <>
                {imageOptions ? null : <ThumbnailStrip images={images} onOpen={setOpenImage} />}
                {current.options.length > 0 ? (
                  <ol
                    aria-label="Options"
                    className={
                      imageOptions
                        ? "grid grid-cols-3 gap-2 px-4 pb-3 max-sm:grid-cols-1"
                        : "border-t border-[var(--color-border-default)]"
                    }
                  >
                    {current.options.map((option, index) => {
                      const optionImage = imageOptions ? images[index] : undefined;
                      return (
                        <li
                          className={
                            imageOptions
                              ? "flex flex-col border border-[var(--color-border-default)]"
                              : "border-b border-[var(--color-border-subtle)]"
                          }
                          key={option.value}
                        >
                          {optionImage ? (
                            <button
                              aria-label={`Open image: ${option.text}`}
                              className={`block h-21 w-full border-b border-[var(--color-border-default)] bg-[var(--color-bg-base)] p-0 max-sm:h-30 ${FOCUS_RING_CLASS}`}
                              type="button"
                              onClick={() => setOpenImage(index)}
                            >
                              <img
                                alt=""
                                className="block h-full w-full object-cover"
                                src={optionImage.href}
                              />
                            </button>
                          ) : null}
                          {optionRow(option, index)}
                        </li>
                      );
                    })}
                  </ol>
                ) : null}
                {request.kind === "question" ? (
                  <TextAnswerRow
                    busy={sending?.key === "text"}
                    disabled={busy}
                    failed={failed?.pending.key === "text"}
                    inline={inline}
                    label={current.options.length > 0 ? "Other answer" : "Answer"}
                    sessionId={session.id}
                    setText={setDraft}
                    text={draft}
                    onSubmit={sendText}
                  />
                ) : null}
              </>
            )}
          </>
        ) : null}
      </div>
      {inline && delivery === "pending" ? (
        <div aria-label="Sending answer" className={sending ? "sr-only" : undefined} role="status">
          {sending ? null : (
            <Footer>
              <Spinner className="h-3 w-3" strokeWidth={1.5} />
            </Footer>
          )}
        </div>
      ) : null}
      <Footer>
        {inline ? (
          errorFooter
        ) : sent || retired ? (
          <>
            <span className="flex-1" />
            <button
              className={`${SECONDARY_BUTTON_CLASS} ${FOOTER_BUTTON_CLASS}`}
              ref={closeRef}
              type="button"
              onClick={onClose}
            >
              Close
            </button>
          </>
        ) : !showShortcutHints &&
          !errorFooter &&
          editable &&
          !current?.multiSelect &&
          step === 0 ? null : (
          <>
            {step > 0 ? (
              <button
                className={`${SECONDARY_BUTTON_CLASS} ${FOOTER_BUTTON_CLASS}`}
                disabled={busy}
                type="button"
                onClick={() => setStep(step - 1)}
              >
                Back
              </button>
            ) : null}
            <span className="flex-1 max-sm:hidden" />
            {errorFooter}
            {errorFooter &&
            !(
              editable &&
              current?.multiSelect &&
              failed?.reason === "rejected"
            ) ? null : !editable ? (
              <button
                className={`${SECONDARY_BUTTON_CLASS} ${FOOTER_BUTTON_CLASS}`}
                type="button"
                onClick={() => setStep(step + 1)}
              >
                Next
              </button>
            ) : current?.multiSelect ? (
              <>
                {showShortcutHints ? (
                  <span className="max-sm:hidden">
                    Pick any · <span className={KBD_CLASS}>Space</span> toggles
                  </span>
                ) : null}
                <button
                  aria-busy={sending?.key === "multi" || undefined}
                  className={`${PRIMARY_BUTTON_CLASS} ${FOOTER_BUTTON_CLASS}`}
                  disabled={busy || checked.length === 0}
                  type="button"
                  onClick={sendChecked}
                >
                  <BusyContent busy={sending?.key === "multi"}>
                    {step === steps.length - 1 ? "Send" : "Next"} ({checked.length})
                  </BusyContent>
                </button>
              </>
            ) : showShortcutHints ? (
              <span className="flex flex-wrap gap-3 max-sm:hidden">
                {current && current.options.length > 0 ? (
                  <span>
                    <span className={KBD_CLASS}>1</span>–
                    <span className={KBD_CLASS}>{Math.min(current.options.length, 9)}</span> pick
                  </span>
                ) : null}
                {request.kind === "question" ? (
                  <span>
                    <span className={KBD_CLASS}>Enter</span> send text
                  </span>
                ) : null}
                <span>
                  <span className={KBD_CLASS}>Esc</span> close
                </span>
              </span>
            ) : null}
          </>
        )}
      </Footer>
      {openImage !== null ? (
        <RequestImageLightbox
          images={images}
          index={openImage}
          onClose={() => setOpenImage(null)}
          onIndex={setOpenImage}
        />
      ) : null}
    </>
  );
}

function ConsentStep({
  session,
  request,
  onClose,
  onAnswered,
}: {
  session: DashboardSession;
  request: Extract<SessionRequest, { kind: "consent" }>;
  onClose: () => void;
  onAnswered: () => void;
}) {
  useRequestAnswers();
  const delivery = requestAnswers.unsettled({ ...session, request });
  const [sending, setSending] = useState<"approved" | "rejected" | null>(null);
  const sendingRef = useRef(false);
  const [failed, setFailed] = useState<SendFailure | null>(null);
  const failure = failed ?? (delivery === "unknown" ? "unknown" : null);
  const [retired, setRetired] = useRequestRetired(session, request.id, sending !== null);
  const [openImage, setOpenImage] = useState<number | null>(null);
  const images = requestImages(session, request.images, request.imageBytes);

  const decide = async (decision: "approved" | "rejected") => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(decision);
    setFailed(null);
    try {
      const response = await postRequestAnswer(session, { challenge: request.id, decision });
      if (!response) {
        onAnswered();
        onClose();
        return;
      }
      if (response.status === 409) {
        // Gone: answered elsewhere. Policy or task changed: the request stays; refresh it
        // and show the refusal.
        const reason = await conflictReason(response);
        if (reason !== undefined && CONSENT_GONE.has(reason)) setRetired(true);
        else setFailed("rejected");
        onAnswered();
        return;
      }
      if (!response.ok) {
        setFailed(refusal(response));
        return;
      }
      onAnswered();
      onClose();
    } catch (error) {
      setFailed(error instanceof AnswerOutcomeUnknown ? "unknown" : "rejected");
    } finally {
      sendingRef.current = false;
      setSending(null);
    }
  };

  return (
    <>
      <Strip
        counter="Consent"
        state={retired ? "elsewhere" : "ask"}
        waiting={formatWaiting(request.askedAt)}
        onClose={onClose}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <ContextLine session={session} />
        <span className="block px-4 pt-3 text-label font-bold uppercase tracking-caps text-[var(--color-status-attention)]">
          Interface consent
        </span>
        <p
          className={`${HARD_WRAP_TEXT_CLASS} px-4 pb-3 pt-1.5 text-title leading-normal text-[var(--color-text-primary)]`}
        >
          {request.summary}
        </p>
        {request.surfaces.length > 0 ? (
          <>
            <span className="block px-4 pb-1.5 text-label font-bold uppercase tracking-caps text-[var(--color-text-tertiary)]">
              Surfaces
            </span>
            <ul aria-label="Surfaces" className="flex flex-wrap gap-1.5 px-4 pb-3">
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
        <ThumbnailStrip images={images} onOpen={setOpenImage} />
        <a
          className={`mb-3.5 ml-4 inline-block ${LINK_CLASS}`}
          href={artifactUrl(session.id, request.manifestArtifact)}
          rel="noreferrer"
          target="_blank"
        >
          Open full manifest
        </a>
      </div>
      <Footer>
        {retired ? (
          <>
            <span className="flex-1 max-sm:basis-full" role="status">
              {RETIRED_TEXT}
            </span>
            <button
              className={`${SECONDARY_BUTTON_CLASS} ${FOOTER_BUTTON_CLASS}`}
              type="button"
              onClick={onClose}
            >
              Close
            </button>
          </>
        ) : (
          <>
            <span className="flex-1 max-sm:hidden" />
            {failure ? (
              <span className={FAILURE_CLASS} role="alert">
                {NOT_SENT[failure]}
              </span>
            ) : null}
            <button
              aria-busy={sending === "rejected" || undefined}
              className={`${DANGER_BUTTON_CLASS} ${FOOTER_BUTTON_CLASS}`}
              disabled={sending !== null || delivery !== undefined}
              type="button"
              onClick={() => void decide("rejected")}
            >
              <BusyContent busy={sending === "rejected"}>Reject</BusyContent>
            </button>
            <button
              aria-busy={sending === "approved" || undefined}
              className={`${PRIMARY_BUTTON_CLASS} ${FOOTER_BUTTON_CLASS}`}
              disabled={sending !== null || delivery !== undefined}
              type="button"
              onClick={() => void decide("approved")}
            >
              <BusyContent busy={sending === "approved"}>Approve</BusyContent>
            </button>
          </>
        )}
      </Footer>
      {openImage !== null ? (
        <RequestImageLightbox
          images={images}
          index={openImage}
          onClose={() => setOpenImage(null)}
          onIndex={setOpenImage}
        />
      ) : null}
    </>
  );
}

export function requestPrompt(request: SessionRequest): string {
  if (request.kind === "consent") return request.summary;
  if (request.kind === "menu") return request.question;
  return request.questions[request.current]?.question ?? "";
}

export function isInlineQuestion(
  request: SessionRequest | undefined,
): request is Extract<SessionRequest, { kind: "question" }> & { questions: [RequestQuestion] } {
  return (
    request?.kind === "question" &&
    request.questions.length === 1 &&
    !request.questions[0].multiSelect &&
    request.questions[0].images.length === 0
  );
}

interface NeedsInputCardProps {
  session: DashboardSession;
  onOpen?: () => void;
  onRevealDelivery?: () => void;
  inline?: boolean;
  inlineQuestionRef?: Ref<HTMLElement>;
  dialogOpen?: boolean;
  onAnswered?: () => void;
  onSent?: (total: number) => void;
  sentTotal?: number | null;
}

export function NeedsInputCard(props: NeedsInputCardProps) {
  const { session } = props;
  return (
    <SessionQuestions
      key={JSON.stringify([session.lifecycle?.instanceId, session.id])}
      {...props}
    />
  );
}

/** Keep phone drafts recoverable when the request retires or the layout switches. */
function SessionQuestions({
  session,
  onOpen,
  onRevealDelivery,
  inline,
  inlineQuestionRef,
  dialogOpen,
  onAnswered,
  onSent,
  sentTotal,
}: NeedsInputCardProps) {
  useRequestAnswers();
  const [drafts, setDrafts] = useState(() => new Map<string, string>());
  const updateDraft = (id: string, value: SetStateAction<string>) =>
    setDrafts((current) => {
      const text = typeof value === "function" ? value(current.get(id) ?? "") : value;
      const next = new Map(current);
      if (text) next.set(id, text);
      else next.delete(id);
      return next;
    });
  // Keep the submitting stepper across resize so a late refusal retains its Retry action.
  const [inlineSubmission, setInlineSubmission] = useState<string>();
  const single =
    !dialogOpen && (inline || (session.request && session.request.id === inlineSubmission))
      ? requestAnswers.authoritativeRequest(session)
      : undefined;
  const consumed = requestAnswers.consumed(session);
  const delivery = requestAnswers.unsettled(session);
  // A pending or unconfirmed answer consumes the index too. Keep its feedback and draft mounted.
  const showInline =
    onAnswered && isInlineQuestion(single) && (!consumed || delivery !== undefined);
  // Reveal delivery once per layout transition. Subsequent pane choices belong to the user.
  const wasInline = useRef(inline);
  useLayoutEffect(() => {
    const changed = wasInline.current !== inline;
    wasInline.current = inline;
    if (changed && showInline && single.id === inlineSubmission && (inline || delivery)) {
      onRevealDelivery?.();
    }
  }, [inline, showInline, single, inlineSubmission, delivery, onRevealDelivery]);
  return (
    <>
      {Array.from(drafts, ([id, text]) =>
        (showInline && single.id === id) || !text.trim() ? null : (
          <div
            className="flex items-center gap-2 border border-[var(--color-border-default)] px-3 text-[var(--color-text-secondary)]"
            key={id}
            role="status"
          >
            <p className={`${HARD_WRAP_TEXT_CLASS} flex-1 select-text`} data-testid="unsent-draft">
              Your draft: {text}
            </p>
            <IconCloseButton
              label="Dismiss draft"
              sizeClass="size-11"
              onClick={() => updateDraft(id, "")}
            />
          </div>
        ),
      )}
      {showInline ? (
        <section
          aria-label="Agent questions"
          className={`border border-[var(--color-border-strong)] ${FOCUS_RING_CLASS}`}
          ref={inlineQuestionRef}
          tabIndex={-1}
        >
          <QuestionSteps
            inlineDraft={{
              text: drafts.get(single.id) ?? "",
              setText: (value) => updateDraft(single.id, value),
              onSubmit: () => setInlineSubmission(single.id),
            }}
            key={single.id}
            request={single}
            session={session}
            onAnswered={onAnswered}
            onSent={onSent}
          />
        </section>
      ) : consumed ? null : !session.request && typeof sentTotal === "number" ? (
        <NeedsInputSentCard total={sentTotal} />
      ) : session.request || session.state === "needs_input" ? (
        <RequestSummary session={session} onOpen={onOpen} />
      ) : null}
    </>
  );
}

function RequestSummary({ session, onOpen }: Pick<NeedsInputCardProps, "session" | "onOpen">) {
  const request = session.request;
  if (!request || !onOpen) {
    return (
      <div className="border border-[var(--color-border-default)] px-3 py-2.5 text-[var(--color-text-primary)]">
        Needs input in terminal
      </div>
    );
  }
  const counter =
    request.kind === "consent"
      ? "Consent"
      : request.kind === "menu"
        ? "1 of 1"
        : `${Math.min(request.current + 1, request.questions.length)} of ${request.questions.length}`;
  return (
    <div
      aria-label={request.kind === "consent" ? "Interface consent" : "Agent questions"}
      className="flex items-center gap-3 border border-[var(--color-status-attention-border)] bg-[var(--color-status-attention-bg)] px-3 py-2.5 max-sm:flex-col max-sm:items-stretch"
      role="region"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-center gap-2.5">
          <ChatIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-status-attention)]" />
          <span className="text-label font-bold uppercase tracking-caps text-[var(--color-status-attention)]">
            Your turn
          </span>
          {request.kind !== "menu" ? (
            <span className="text-meta text-[var(--color-text-secondary)]">
              {formatWaiting(request.askedAt)}
            </span>
          ) : null}
          <span className="ml-auto text-meta text-[var(--color-text-secondary)]">{counter}</span>
        </div>
        <span className="truncate text-[var(--color-text-primary)]">{requestPrompt(request)}</span>
      </div>
      <button
        aria-haspopup="dialog"
        className={`${SECONDARY_BUTTON_CLASS} max-sm:min-h-11`}
        type="button"
        onClick={onOpen}
      >
        {request.kind === "consent" ? "Review" : "Answer"}
      </button>
    </div>
  );
}

/** Detail card once this page sent the last answer of a request. */
function NeedsInputSentCard({ total }: { total: number }) {
  return (
    <div className="flex items-center gap-1.5 border border-[var(--color-border-default)] px-3 py-2.5 text-[var(--color-text-secondary)]">
      <CheckIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-status-ready)]" />
      Answers sent:{" "}
      <b className="font-medium text-[var(--color-text-primary)]">
        {total} of {total}
      </b>
    </div>
  );
}

/**
 * Ask modal for a needs_input request: questions one at a time, a detected
 * Claude menu, or interface consent. Opens on the first unanswered question;
 * accepting the last question's answer closes the dialog. Progress lives daemon-side, so
 * closing keeps it.
 */
export function NeedsInputDialog({
  session,
  onClose,
  onAnswered,
  onSent,
  overlayContainer,
}: {
  session: DashboardSession;
  onClose: () => void;
  /** After every accepted answer; callers refresh the session. */
  onAnswered: () => void;
  /** After the last answer of a question request, with the question count. */
  onSent?: (total: number) => void;
  overlayContainer?: HTMLElement | null;
}) {
  // The modal works on the request as opened; the live view only feeds progress.
  const [request] = useState(() => requestAnswers.authoritativeRequest(session));
  const panelRef = useRef<HTMLDivElement>(null);

  // Read during render: child effects move focus before this component's effects run.
  const [previouslyFocused] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );

  useEffect(() => {
    // Steps focus option 1 first (child effects run before this one); consent lands on Close.
    const panel = panelRef.current;
    if (panel && !panel.contains(document.activeElement))
      panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)?.focus();
    return () => previouslyFocused?.focus();
  }, [previouslyFocused]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab" || document.querySelector("[data-needs-input-lightbox]")) return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !panel.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !panel.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  if (!request) return null;
  const label =
    request.kind === "consent"
      ? `Interface consent from ${session.agent}`
      : `Questions from ${session.agent}`;

  return (
    <RequestOverlayContext.Provider value={overlayContainer ?? null}>
      <div
        className="fixed inset-0 z-[60] flex items-center justify-center bg-[var(--color-modal-backdrop)] sm:p-3"
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div
          aria-label={label}
          aria-modal="true"
          className="flex h-dvh w-full flex-col overflow-hidden bg-[var(--color-bg-base)] shadow-modal sm:h-auto sm:max-h-[calc(100dvh-2rem)] sm:max-w-[40rem] sm:border sm:border-[var(--color-border-strong)]"
          ref={panelRef}
          role="dialog"
        >
          {request.kind === "consent" ? (
            <ConsentStep
              request={request}
              session={session}
              onAnswered={onAnswered}
              onClose={onClose}
            />
          ) : (
            <QuestionSteps
              request={request}
              session={session}
              onAnswered={onAnswered}
              onClose={onClose}
              onSent={onSent}
            />
          )}
        </div>
      </div>
    </RequestOverlayContext.Provider>
  );
}
