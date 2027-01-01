"use client";

import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useRequestAnswers } from "@/hooks/useRequestAnswers";
import { requestAnswers } from "@/lib/request-answers";
import { isInputConfirmationUnknown, readSendOutcome } from "@/lib/send-outcome";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { BusyContent } from "@/components/BusyContent";
import { PendingLaunchBanner } from "@/components/PendingLaunchBanner";
import { SubmitFailedBanner } from "@/components/SubmitFailedBanner";
import { TokenCount } from "@/components/TokenCount";
import { SessionLoadState, type SessionLoadFailure } from "@/components/SessionLoadState";
import { FileAttachmentTextarea } from "@/components/FileAttachmentTextarea";
import { InputHistoryButton } from "@/components/InputHistory";
import { GithubRateLimitDialog } from "@/components/GithubRateLimitDialog";
import { QUOTA_OVERRIDE_VERBS, QuotaOverrideDialog } from "@/components/QuotaOverrideDialog";
import { OpenPrActionDialog } from "@/components/OpenPrActionDialog";
import { artifactUrl, useSessionActionDialogs } from "@/components/SessionActionDialogs";
import { TitleEditDialog } from "@/components/TitleEditDialog";
import { SessionBackLink, SessionHeader } from "@/components/SessionHeader";
import { SessionLoading } from "@/components/SessionLoading";
import { ShortcutHints } from "@/components/ShortcutHints";
import { SessionLinkBadge } from "@/components/SessionLinkBadge";
import {
  PHONE_PANE_CLASS,
  SessionPaneBar,
  SessionPaneButtons,
  type SessionPane,
  SessionSheet,
  useSessionPaneFocus,
} from "@/components/SessionContext";
import { SlashSuggestions } from "@/components/SlashSuggestions";
import { Skeleton } from "@/components/Skeleton";
import { WakeControls } from "@/components/WakeControls";
import { TagsContext, useSessionTags, type TagsContextValue } from "@/components/TagsContext";
import { focusableElements } from "@/hooks/useDialogFocus";
import { PHONE_QUERY, SESSION_PHONE_QUERY, useMediaQuery } from "@/hooks/useMediaQuery";
import { useTagCatalogQuery } from "@/hooks/useTagCatalog";
import { useVoiceInput } from "@/hooks/useVoiceInput";
import { VoiceStatusHint, voicePlaceholder } from "@/components/VoiceInput";
import { SessionSidecarRows } from "@/components/SessionSidecars";
import { useInputHistory } from "@/hooks/useInputHistory";
import {
  ArtifactList,
  DEFAULT_ARTIFACT_SORT,
  sortArtifacts,
  type ArtifactSortState,
} from "@/components/ArtifactList";
import { ArtifactDownloadIcon } from "@/components/icons/ArtifactDownloadIcon";
import { ArtifactFileIcon } from "@/components/icons/ArtifactFileIcon";
import { CopyIcon } from "@/components/icons/CopyIcon";
import { ArtifactOpenExternalIcon } from "@/components/icons/ArtifactOpenExternalIcon";
import { ArtifactPreviewIcon } from "@/components/icons/ArtifactPreviewIcon";
import { ConversationView } from "@/components/ConversationView";
import { SpurActionSummary } from "@/components/snippets/SpurActionSummary";
import { browserSnippetStorage } from "@/components/snippets/SnippetPanel";
import { SnippetsSection } from "@/components/snippets/SnippetsSection";
import { pruneSnippetRecords } from "@/lib/snippets/snippet-store";
import { terminalRequestAction, TerminalModal } from "@/components/TerminalModal";
import { DirectTerminal } from "@/components/DirectTerminal";
import { Segmented, segmentedPanelId, segmentedTabId } from "@/components/Segmented";
import { SidecarIcon } from "@/components/icons/SidecarIcon";
import { TerminalIcon } from "@/components/icons/TerminalIcon";
import { SessionHeaderIcon, WidgetsIcon } from "@/components/icons/SessionHeaderIcons";
import { ChatIcon } from "@/components/icons/ChatIcon";
import { IconInfo } from "@/components/icons/IconInfo";
import { TodoIcon } from "@/components/icons/TodoIcon";
import styles from "./SessionHeader.module.css";
import { ToastViewport } from "@/components/Toast";
import { IconActionButton } from "@/components/IconActionButton";
import { IconCloseButton } from "@/components/IconCloseButton";
import { CheckIcon } from "@/components/icons/CheckIcon";
import { KebabIcon } from "@/components/icons/KebabIcon";
import { AlertIcon } from "@/components/icons/AlertIcon";
import { SendIcon } from "@/components/icons/SendIcon";
import { Spinner } from "@/components/icons/Spinner";
import { TrashIcon } from "@/components/icons/TrashIcon";
import { MarkdownMessage } from "@/components/MarkdownMessage";
import {
  isInlineQuestion,
  NeedsInputCard,
  NeedsInputDialog,
  postRequestAnswer,
} from "@/components/NeedsInputDialog";
import { SessionTodo, useSessionTodo } from "@/components/SessionTodo";
import { PromptDetails, SessionTask } from "@/components/SessionTask";
import {
  FOCUS_RING_CLASS,
  HARD_WRAP_TEXT_CLASS,
  ICON_BUTTON_CLASS,
  INPUT_CLASS,
} from "@/design/classes";
import { BG_BASE_HEX, SPARK_GLYPH_PATH } from "@/design/colors";
import { cn } from "@/lib/cn";
import { formatAbsoluteTime, formatBytes, formatRelativeTime, getSessionTitle } from "@/lib/format";
import { ARTIFACT_HTML_SANDBOX, isHtmlMimeType } from "@/lib/artifact-html";
import { isReviewLinkLabel, isTrackerLinkLabel, reviewProviderFromUrl } from "@/lib/link-icons";
import {
  buildSessionPath,
  getTerminalQuerySessionId,
  withTerminalQuery,
} from "@/lib/project-routes";
import {
  assertAttachmentsWithinLimit,
  encodeFileAttachments,
  fileAttachmentsFromFiles,
  mergeAttachmentsWithinLimit,
  type FileAttachment,
} from "@/lib/file-attachments";
import {
  errorMessage,
  readApiErrorMessage,
  readResponsePayload,
  responseErrorMessage,
} from "@/lib/json-payload";
import { insertTextAtCursor } from "@/lib/textarea";
import { useToasts } from "@/hooks/useToasts";
import { usePoll } from "@/hooks/usePoll";
import type { PollOutcome } from "@/lib/poller";
import {
  killConfirmText,
  SessionLifecycleConsumer,
  type LifecycleIntent,
} from "@/lib/session-lifecycle";
import {
  isPrimarySubmitHotkey,
  isVoiceToggleHotkey,
  PRIMARY_SUBMIT_HINT,
} from "@/lib/submit-hotkeys";
import {
  canSendMessage,
  isGithubPrCheckUnavailablePayload,
  isOpenPrActionRequiredPayload,
  isQuotaBlockedPayload,
  isSessionNotRestorablePayload,
  isTokenBudgetBlocked,
  isTerminalSession,
  toDashboardSession,
  type ConversationResponse,
  type DashboardSession,
  type GithubPrCheckUnavailablePayload,
  type OpenPrAction,
  type QuotaBlockedPayload,
  type OpenPrActionRequiredPayload,
  type SpurSidecarPortConflict,
  type SpurSidecarPortConflictCandidate,
  type SpurSidecarStopResponse,
  type SpurSessionView,
  type SpurUpdateSessionSlotsResponse,
} from "@/lib/types";
import { partitionSnippetArtifacts } from "@/lib/snippets/snippet-manifest";
import { formatIntervalDuration, formatWakeCountdown, getWakeSummary } from "@/lib/wake-format";
import { resolveActivityStatus } from "@/lib/terminal-status";

function displayLinkLabel(label: string, url: string): string {
  if (label === "github-pr" || label === "github_pr") return "github pr";
  if (label === "gitlab-pr") return "gitlab mr";
  if (label === "pr") {
    return reviewProviderFromUrl(url) === "gitlab" ? "gitlab mr" : "github pr";
  }
  return label;
}

// Two failing portIds can share an overlapping declared range and both name
// the same numeric port as a candidate — one <option> per portId would
// render duplicate values in the busy-port <select>. Keep the first
// occurrence only.
function dedupeConflictCandidatesByPort(
  candidates: SpurSidecarPortConflictCandidate[],
): SpurSidecarPortConflictCandidate[] {
  const seen = new Set<number>();
  return candidates.filter((candidate) => {
    if (seen.has(candidate.port)) return false;
    seen.add(candidate.port);
    return true;
  });
}

function splitSessionLinks(links: DashboardSession["links"]): {
  surfacedLinks: DashboardSession["links"];
  visibleLinks: DashboardSession["links"];
} {
  const tracker = links.find((link) => isTrackerLinkLabel(link.label));
  const review = links.find((link) => link.url !== tracker?.url && isReviewLinkLabel(link.label));
  const surfacedLinks = [tracker, review].filter((link) => link !== undefined);
  const visibleLinks: DashboardSession["links"] = [];
  const displayedUrls = new Set(surfacedLinks.map((link) => link.url));

  for (const link of links) {
    if (displayedUrls.has(link.url)) continue;
    displayedUrls.add(link.url);
    visibleLinks.push(link);
  }

  return { surfacedLinks, visibleLinks };
}

function ArtifactImagePreviewIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.6"
      viewBox="0 0 16 16"
    >
      <path d="M2.5 5V2.5H5" />
      <path d="M11 2.5h2.5V5" />
      <path d="M13.5 11v2.5H11" />
      <path d="M5 13.5H2.5V11" />
      <path d="M5.5 5.5h5v5h-5z" />
    </svg>
  );
}

function ArtifactPreviousIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
      viewBox="0 0 16 16"
    >
      <path d="M10 3 5 8l5 5" />
    </svg>
  );
}

function ArtifactNextIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
      viewBox="0 0 16 16"
    >
      <path d="m6 3 5 5-5 5" />
    </svg>
  );
}

function ArtifactZoomInIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.6"
      viewBox="0 0 16 16"
    >
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5 14 14" />
      <path d="M7 5v4M5 7h4" />
    </svg>
  );
}

function ArtifactZoomOutIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.6"
      viewBox="0 0 16 16"
    >
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5 14 14" />
      <path d="M5 7h4" />
    </svg>
  );
}

function ArtifactZoomResetIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.6"
      viewBox="0 0 16 16"
    >
      <path d="M2.5 5V2.5H5" />
      <path d="M11 2.5h2.5V5" />
      <path d="M13.5 11v2.5H11" />
      <path d="M5 13.5H2.5V11" />
    </svg>
  );
}

const POLL_INTERVAL_MS = 4_000;

// Daemon answers 503 while starting; the Next route answers 502 when it can't reach it.
const TRANSIENT_LOAD_STATUSES: ReadonlySet<number> = new Set([502, 503]);

class SessionLoadHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
// Page size for a scroll-back fetch. Must match the daemon's
// CONVERSATION_PAGE_ENTRIES (v2/src/claude-jsonl-state.ts).
const CONVERSATION_SCROLL_PAGE_ENTRIES = 100;
const SESSION_MESSAGE_HISTORY_STORAGE_KEY = "spur:input-history:session-message";

// Reuses the shared `SPARK_GLYPH_PATH`, scaled and centered the same way as
// `src/app/icon.tsx` (22px glyph, 5px margin, in a 32x32 tile) so the tab
// favicon is pixel-identical to the static app icon apart from stroke color.
function buildStatusFaviconHref(hex: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">` +
    `<rect width="32" height="32" fill="${BG_BASE_HEX}"/>` +
    `<svg x="5" y="5" width="22" height="22" viewBox="0 0 24 24">` +
    `<path d="${SPARK_GLYPH_PATH}" stroke="${hex}" stroke-width="2" stroke-linecap="round" fill="none"/>` +
    `</svg>` +
    `</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

interface LogEntry {
  timestamp: string;
  event: string;
  level: string;
  message?: string;
  sessionId?: string;
  details?: Record<string, unknown>;
}

export type ArtifactPreviewState = "loading" | "ready" | "error";
type ArtifactCategory = "agent" | "attached" | "system";
type TextArtifactPreviewState = ArtifactPreviewState | "oversize";
type ArtifactSwipeStart = {
  pointerId: number;
  x: number;
  y: number;
};

const COPY_TEXT_LABELS = {
  idle: "Copy",
  copying: "Copy",
  copied: "Copied",
  error: "Copy failed",
} as const;

const TEXT_ARTIFACT_MAX_BYTES = 1024 * 1024;
const ARTIFACT_LIGHTBOX_SWIPE_THRESHOLD_PX = 48;
const ARTIFACT_LIGHTBOX_INTERACTIVE_SELECTOR =
  "a,button,input,textarea,select,video,pre,[data-artifact-lightbox-interactive]";

type SessionArtifact = DashboardSession["artifacts"][number];

function artifactBasename(name: string): string {
  const segments = name.split("/");
  return segments[segments.length - 1] || name;
}

const ARTIFACT_VIEW_MODE_STORAGE_KEY = "spur:artifact-view-mode";

type ArtifactViewMode = "grid" | "list";

function readArtifactViewMode(): ArtifactViewMode {
  if (typeof window === "undefined") return "grid";
  // `localStorage` access can throw `SecurityError` (e.g. site data blocked);
  // this runs as a `useState` initializer, so an uncaught throw would unwind
  // the whole SessionDetail tree rather than just the artifacts panel.
  try {
    return window.localStorage.getItem(ARTIFACT_VIEW_MODE_STORAGE_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

function artifactTabClass(active: boolean, wrapping = false): string {
  const edge = wrapping ? "-ml-px -mt-px border" : "border-r last:border-r-0";
  return `${edge} border-[var(--color-border-default)] px-3 py-1.5 font-bold uppercase tracking-label ${
    active
      ? "bg-[var(--color-accent)] text-[var(--color-text-inverse)]"
      : "text-[var(--color-text-secondary)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text-primary)]"
  }`;
}

function artifactExtension(name: string): string {
  const base = artifactBasename(name);
  const dotIndex = base.lastIndexOf(".");
  return dotIndex > 0 ? base.slice(dotIndex + 1).toUpperCase() : "FILE";
}

function artifactFormatOptions(
  artifacts: readonly SessionArtifact[],
): Array<{ extension: string; count: number }> {
  const counts = new Map<string, number>();
  for (const artifact of artifacts) {
    const extension = artifactExtension(artifact.name);
    counts.set(extension, (counts.get(extension) ?? 0) + 1);
  }
  return [...counts]
    .map(([extension, count]) => ({ extension, count }))
    .sort((a, b) => a.extension.localeCompare(b.extension));
}

function isMarkdownArtifact(artifact: SessionArtifact): boolean {
  return artifact.mimeType.split(";")[0].trim().toLowerCase() === "text/markdown";
}

function isHtmlArtifact(artifact: SessionArtifact): boolean {
  return isHtmlMimeType(artifact.mimeType);
}

function artifactKindLabel(artifact: SessionArtifact): string {
  if (artifact.addedByUser && artifact.kind === "image") return "Attached Image";
  if (artifact.addedByUser) return "Attached";
  if (artifact.origin === "automatic") return "System";
  return artifact.kind;
}

function isArtifactLightboxInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return target.closest(ARTIFACT_LIGHTBOX_INTERACTIVE_SELECTOR) !== null;
}

function hasActiveTextSelection(): boolean {
  const selection = window.getSelection();
  return selection !== null && !selection.isCollapsed && selection.toString().length > 0;
}

function overlayButtonClass(primary = false): string {
  return [
    "inline-flex h-8 w-8 items-center justify-center border transition",
    primary
      ? "border-[var(--color-accent)] bg-[var(--color-accent)] text-[var(--color-text-inverse)] hover:bg-[var(--color-accent-hover)]"
      : "border-[var(--color-border-strong)] bg-[var(--color-bg-base)] text-[var(--color-text-primary)] hover:bg-[var(--color-hover-overlay)]",
  ].join(" ");
}

function ArtifactHtmlFrame({
  artifact,
  artifactHref,
  className,
  onPreviewError,
  onPreviewReady,
}: {
  artifact: SessionArtifact;
  artifactHref: string;
  className: string;
  onPreviewError: (artifactId: string) => void;
  onPreviewReady: (artifactId: string) => void;
}) {
  // An iframe fires onLoad for any delivered body, including an error page, so a
  // failed artifact would otherwise read as a successful preview. Probe the status
  // first and only frame the artifact once the response is good.
  const [reachable, setReachable] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setReachable(false);

    void (async () => {
      try {
        const response = await fetch(artifactHref, {
          method: "HEAD",
          signal: controller.signal,
        });
        if (controller.signal.aborted) {
          return;
        }
        if (!response.ok) {
          onPreviewError(artifact.id);
          return;
        }
        setReachable(true);
      } catch {
        if (controller.signal.aborted) {
          return;
        }
        onPreviewError(artifact.id);
      }
    })();

    return () => {
      controller.abort();
    };
  }, [artifact.id, artifactHref]);

  if (!reachable) {
    return null;
  }

  return (
    <iframe
      className={className}
      data-artifact-lightbox-interactive
      loading="lazy"
      onError={() => onPreviewError(artifact.id)}
      onLoad={() => onPreviewReady(artifact.id)}
      sandbox={ARTIFACT_HTML_SANDBOX}
      src={artifactHref}
      title={`${artifact.name} preview`}
    />
  );
}

function ArtifactCard({
  artifact,
  artifactHref,
  previewState,
  variant = "compact",
  onPreview,
  onPreviewError,
  onPreviewReady,
}: {
  artifact: SessionArtifact;
  artifactHref: string;
  previewState: ArtifactPreviewState;
  variant?: "compact" | "attachedImage";
  onPreview: (artifactId: string) => void;
  onPreviewError: (artifactId: string) => void;
  onPreviewReady: (artifactId: string) => void;
}) {
  const html = isHtmlArtifact(artifact);
  // A grid thumbnail runs the artifact's own scripts, so oversized pages wait for an
  // explicit preview click; the lightbox still frames them at full size.
  const htmlThumbnail = html && artifact.size <= TEXT_ARTIFACT_MAX_BYTES;
  const PreviewIcon =
    artifact.kind === "video"
      ? ArtifactPreviewIcon
      : artifact.kind === "image" || html
        ? ArtifactImagePreviewIcon
        : ArtifactFileIcon;
  const polishedAttachedImage = variant === "attachedImage" && artifact.kind === "image";
  const frameClass = polishedAttachedImage ? "h-48 sm:h-56" : "h-16 sm:h-32";
  const mediaFitClass = polishedAttachedImage ? "object-contain p-2" : "object-cover";
  const previewButton = useRef<HTMLButtonElement>(null);
  const preview = () => {
    previewButton.current?.focus({ preventScroll: true });
    onPreview(artifact.id);
  };

  return (
    <article
      aria-label={`${artifactKindLabel(artifact)} artifact ${artifact.name}`}
      className={`group border bg-[var(--color-bg-surface)] ${
        polishedAttachedImage
          ? "border-[var(--color-border-strong)]"
          : "border-[var(--color-border-default)]"
      }`}
    >
      <div
        className={`relative isolate ${frameClass} cursor-zoom-in overflow-hidden border-b border-[var(--color-border-default)] bg-[var(--color-terminal-bg)]`}
        onClick={preview}
      >
        {artifact.kind === "image" ? (
          <>
            <img
              alt={artifact.name}
              className={`pointer-events-none h-full w-full ${mediaFitClass} transition duration-150 ${previewState === "ready" ? "opacity-100" : "opacity-0"}`}
              onError={() => onPreviewError(artifact.id)}
              onLoad={() => onPreviewReady(artifact.id)}
              src={artifactHref}
            />
            {previewState !== "ready" ? (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[var(--color-terminal-bg)] px-3 text-center text-label font-bold uppercase tracking-label text-[var(--color-text-tertiary)]">
                {previewState === "error" ? (
                  "Preview unavailable"
                ) : (
                  <Skeleton
                    className="h-full w-full"
                    label={`Loading preview for ${artifact.name}`}
                  />
                )}
              </div>
            ) : null}
          </>
        ) : null}
        {artifact.kind === "video" ? (
          <>
            <video
              aria-label={`${artifact.name} preview`}
              className={`pointer-events-none h-full w-full object-cover transition duration-150 ${previewState === "ready" ? "opacity-100" : "opacity-0"}`}
              muted
              onError={() => onPreviewError(artifact.id)}
              onLoadedData={() => onPreviewReady(artifact.id)}
              preload="metadata"
              src={artifactHref}
            />
            {previewState !== "ready" ? (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[var(--color-terminal-bg)] px-3 text-center text-label font-bold uppercase tracking-label text-[var(--color-text-tertiary)]">
                {previewState === "error" ? (
                  "Preview unavailable"
                ) : (
                  <Skeleton
                    className="h-full w-full"
                    label={`Loading preview for ${artifact.name}`}
                  />
                )}
              </div>
            ) : null}
          </>
        ) : null}
        {htmlThumbnail ? (
          <>
            <ArtifactHtmlFrame
              artifact={artifact}
              artifactHref={artifactHref}
              className={`pointer-events-none absolute left-0 top-0 h-[200%] w-[200%] origin-top-left scale-50 border-0 bg-white transition duration-150 ${previewState === "ready" ? "opacity-100" : "opacity-0"}`}
              onPreviewError={onPreviewError}
              onPreviewReady={onPreviewReady}
            />
            {previewState !== "ready" ? (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[var(--color-terminal-bg)] px-3 text-center text-label font-bold uppercase tracking-label text-[var(--color-text-tertiary)]">
                {previewState === "error" ? (
                  "Preview unavailable"
                ) : (
                  <Skeleton
                    className="h-full w-full"
                    label={`Loading preview for ${artifact.name}`}
                  />
                )}
              </div>
            ) : null}
          </>
        ) : null}
        {artifact.kind !== "image" && artifact.kind !== "video" && !htmlThumbnail ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-[var(--color-text-tertiary)]">
            <ArtifactFileIcon />
            <span className="font-mono text-label uppercase tracking-label text-[var(--color-text-secondary)]">
              {artifactExtension(artifact.name)}
            </span>
          </div>
        ) : null}

        {polishedAttachedImage ? (
          <div className="pointer-events-none absolute left-2 top-2 flex flex-wrap gap-1.5">
            <span className="border border-[var(--color-border-strong)] bg-[var(--color-bg-base)] px-2 py-1 text-label font-bold uppercase tracking-label text-[var(--color-text-primary)]">
              Attached Image
            </span>
            <span className="border border-[var(--color-border-strong)] bg-[var(--color-bg-base)] px-2 py-1 text-label font-bold uppercase tracking-label text-[var(--color-text-secondary)]">
              {artifactExtension(artifact.name)}
            </span>
          </div>
        ) : null}

        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 bg-[color:var(--color-modal-backdrop)] opacity-0 transition duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
          <button
            aria-label={`Preview ${artifact.name}`}
            ref={previewButton}
            className={overlayButtonClass(true)}
            onClick={(event) => {
              event.stopPropagation();
              preview();
            }}
            type="button"
          >
            <PreviewIcon />
          </button>
          {html ? (
            <a
              aria-label={`Open ${artifact.name} in a new tab`}
              className={overlayButtonClass(false)}
              href={artifactHref}
              onClick={(event) => event.stopPropagation()}
              rel="noreferrer"
              target="_blank"
            >
              <ArtifactOpenExternalIcon />
            </a>
          ) : null}
          <a
            aria-label={`Download ${artifact.name}`}
            className={overlayButtonClass(false)}
            download={artifactBasename(artifact.name)}
            href={artifactHref}
            onClick={(event) => event.stopPropagation()}
          >
            <ArtifactDownloadIcon />
          </a>
        </div>
      </div>

      <div className="flex flex-col gap-1 px-3 py-2 max-sm:px-2 max-sm:py-1.5 max-sm:text-meta">
        <div
          className="overflow-hidden text-ellipsis whitespace-nowrap text-left font-mono text-[var(--color-text-primary)]"
          dir="rtl"
          title={artifact.name}
        >
          <bdi dir="ltr">{artifact.name}</bdi>
        </div>
        {polishedAttachedImage ? (
          <div className="flex flex-wrap gap-1.5">
            <span className="border border-[var(--color-border-default)] px-1.5 py-0.5 text-label uppercase tracking-label text-[var(--color-text-secondary)]">
              {formatBytes(artifact.size)}
            </span>
            <span className="border border-[var(--color-border-default)] px-1.5 py-0.5 text-label uppercase tracking-label text-[var(--color-text-tertiary)]">
              {formatRelativeTime(artifact.updatedAt)}
            </span>
          </div>
        ) : (
          <div className="overflow-hidden text-ellipsis whitespace-nowrap text-label text-[var(--color-text-tertiary)] max-sm:sr-only">
            {formatBytes(artifact.size)} · {artifact.kind} ·{" "}
            {formatRelativeTime(artifact.updatedAt)}
          </div>
        )}
      </div>
    </article>
  );
}

const ARTIFACT_IMAGE_MIN_SCALE = 1;
const ARTIFACT_IMAGE_MAX_SCALE = 5;
const ARTIFACT_IMAGE_ZOOM_STEP = 1.5;

type ArtifactImageGesture =
  | { mode: "pinch"; startDistance: number; startScale: number }
  | {
      mode: "pan";
      pointerId: number;
      startX: number;
      startY: number;
      startTranslateX: number;
      startTranslateY: number;
    };

function ArtifactImageViewer({
  artifact,
  artifactHref,
  previewState,
  onPreviewError,
  onPreviewReady,
}: {
  artifact: SessionArtifact;
  artifactHref: string;
  previewState: ArtifactPreviewState;
  onPreviewError: (artifactId: string) => void;
  onPreviewReady: (artifactId: string) => void;
}) {
  const [scale, setScale] = useState(1);
  const [translate, setTranslate] = useState({ x: 0, y: 0 });
  const [isGesturing, setIsGesturing] = useState(false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const gestureRef = useRef<ArtifactImageGesture | null>(null);

  useEffect(() => {
    setScale(1);
    setTranslate({ x: 0, y: 0 });
    setIsGesturing(false);
    pointersRef.current.clear();
    gestureRef.current = null;
  }, [artifact.id]);

  const clampTranslate = (next: { x: number; y: number }, nextScale: number) => {
    const bounds = wrapperRef.current?.getBoundingClientRect();
    if (!bounds) return next;
    const maxX = (bounds.width * (nextScale - 1)) / 2;
    const maxY = (bounds.height * (nextScale - 1)) / 2;
    return {
      x: Math.min(maxX, Math.max(-maxX, next.x)),
      y: Math.min(maxY, Math.max(-maxY, next.y)),
    };
  };

  const applyScale = (rawScale: number) => {
    const nextScale = Math.min(
      ARTIFACT_IMAGE_MAX_SCALE,
      Math.max(ARTIFACT_IMAGE_MIN_SCALE, rawScale),
    );
    setScale(nextScale);
    setTranslate((current) =>
      nextScale === 1 ? { x: 0, y: 0 } : clampTranslate(current, nextScale),
    );
  };

  const pointerDistance = () => {
    const points = [...pointersRef.current.values()];
    if (points.length < 2) return 0;
    return Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointersRef.current.size === 2) {
      gestureRef.current = {
        mode: "pinch",
        startDistance: pointerDistance(),
        startScale: scale,
      };
      setIsGesturing(true);
      event.currentTarget.setPointerCapture(event.pointerId);
      event.stopPropagation();
      return;
    }
    if (pointersRef.current.size === 1 && scale > 1) {
      gestureRef.current = {
        mode: "pan",
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startTranslateX: translate.x,
        startTranslateY: translate.y,
      };
      setIsGesturing(true);
      event.currentTarget.setPointerCapture(event.pointerId);
      event.stopPropagation();
    }
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const gesture = gestureRef.current;
    if (!gesture) return;
    if (gesture.mode === "pinch" && pointersRef.current.size >= 2) {
      if (gesture.startDistance > 0) {
        applyScale((gesture.startScale * pointerDistance()) / gesture.startDistance);
      }
      event.stopPropagation();
      return;
    }
    if (gesture.mode === "pan" && gesture.pointerId === event.pointerId) {
      setTranslate(
        clampTranslate(
          {
            x: gesture.startTranslateX + (event.clientX - gesture.startX),
            y: gesture.startTranslateY + (event.clientY - gesture.startY),
          },
          scale,
        ),
      );
      event.stopPropagation();
    }
  };

  const handlePointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    const wasGesturing = gestureRef.current !== null;
    pointersRef.current.delete(event.pointerId);
    if (gestureRef.current?.mode === "pinch" && pointersRef.current.size < 2) {
      const remaining = [...pointersRef.current.entries()][0];
      gestureRef.current =
        remaining && scale > 1
          ? {
              mode: "pan",
              pointerId: remaining[0],
              startX: remaining[1].x,
              startY: remaining[1].y,
              startTranslateX: translate.x,
              startTranslateY: translate.y,
            }
          : null;
    }
    if (pointersRef.current.size === 0) {
      gestureRef.current = null;
      setIsGesturing(false);
    }
    if (wasGesturing) event.stopPropagation();
  };

  return (
    <>
      <div
        ref={wrapperRef}
        className="flex h-full w-full items-center justify-center overflow-hidden [touch-action:none]"
        onClick={(event) => {
          if (scale > 1) event.stopPropagation();
        }}
        onPointerCancel={handlePointerEnd}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
      >
        <img
          alt={artifact.name}
          className={`max-h-full max-w-full object-contain ${previewState === "ready" ? "opacity-100" : "opacity-0"} ${scale > 1 ? "cursor-grab" : ""}`}
          draggable={false}
          onError={() => onPreviewError(artifact.id)}
          onLoad={() => onPreviewReady(artifact.id)}
          src={artifactHref}
          style={{
            transform: `translate(${translate.x}px, ${translate.y}px) scale(${scale})`,
            transition: isGesturing ? "none" : "transform 150ms ease-out",
          }}
        />
      </div>
      <div
        className="absolute bottom-3 right-3 z-10 hidden flex-col gap-1 sm:flex"
        data-artifact-lightbox-interactive
      >
        <button
          aria-label="Zoom in"
          className={overlayButtonClass()}
          disabled={scale >= ARTIFACT_IMAGE_MAX_SCALE}
          onClick={() => applyScale(scale * ARTIFACT_IMAGE_ZOOM_STEP)}
          type="button"
        >
          <ArtifactZoomInIcon />
        </button>
        <button
          aria-label="Zoom out"
          className={overlayButtonClass()}
          disabled={scale <= ARTIFACT_IMAGE_MIN_SCALE}
          onClick={() => applyScale(scale / ARTIFACT_IMAGE_ZOOM_STEP)}
          type="button"
        >
          <ArtifactZoomOutIcon />
        </button>
        <button
          aria-label="Reset zoom"
          className={overlayButtonClass()}
          disabled={scale === ARTIFACT_IMAGE_MIN_SCALE}
          onClick={() => applyScale(1)}
          type="button"
        >
          <ArtifactZoomResetIcon />
        </button>
      </div>
    </>
  );
}

export function ArtifactLightbox({
  artifact,
  artifactHref,
  previewState,
  canGoPrevious,
  canGoNext,
  position,
  onClose,
  onPrevious,
  onNext,
  onPreviewError,
  onPreviewReady,
  sizeLabel,
}: {
  artifact: SessionArtifact | null;
  artifactHref: string | null;
  previewState: ArtifactPreviewState;
  canGoPrevious: boolean;
  canGoNext: boolean;
  position: { index: number; total: number } | null;
  onClose: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onPreviewError: (artifactId: string) => void;
  onPreviewReady: (artifactId: string) => void;
  /** Shown in place of the file size. */
  sizeLabel?: string;
}) {
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textPreviewState, setTextPreviewState] = useState<TextArtifactPreviewState>("loading");
  const [copyState, setCopyState] = useState<keyof typeof COPY_TEXT_LABELS>("idle");
  const swipeStartRef = useRef<ArtifactSwipeStart | null>(null);
  const suppressNextPreviewClickRef = useRef(false);
  const isPhone = useMediaQuery(PHONE_QUERY);
  const [chromeHidden, setChromeHidden] = useState(false);

  // Header returns on every navigation and on close/reopen.
  useEffect(() => {
    setChromeHidden(false);
  }, [artifact?.id]);

  useEffect(() => {
    setTextContent(null);
    setTextPreviewState("loading");
    setCopyState("idle");

    // HTML renders in a sandboxed frame instead of a source dump, so it needs no fetch.
    if (!artifact || !artifactHref || artifact.kind !== "text" || isHtmlArtifact(artifact)) {
      return;
    }

    if (artifact.size > TEXT_ARTIFACT_MAX_BYTES) {
      setTextPreviewState("oversize");
      onPreviewReady(artifact.id);
      return;
    }

    const controller = new AbortController();

    void (async () => {
      try {
        const response = await fetch(artifactHref, { signal: controller.signal });
        if (!response.ok) {
          throw new Error("Failed to load artifact");
        }
        const text = await response.text();
        if (controller.signal.aborted) {
          return;
        }
        setTextContent(text);
        setTextPreviewState("ready");
        onPreviewReady(artifact.id);
      } catch {
        if (controller.signal.aborted) {
          return;
        }
        setTextPreviewState("error");
        onPreviewError(artifact.id);
      }
    })();

    return () => {
      controller.abort();
    };
  }, [artifact?.id, artifact?.kind, artifact?.mimeType, artifact?.size, artifactHref]);

  const isOpen = Boolean(artifact && artifactHref);
  const dialogRef = useRef<HTMLDivElement>(null);

  // Focus moves into the viewer on open and back to its opener on close.
  useEffect(() => {
    if (!isOpen) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    return () => {
      if (opener?.isConnected) opener.focus();
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [isOpen]);

  if (!artifact || !artifactHref) return null;

  const html = isHtmlArtifact(artifact);
  const previewStatus =
    artifact.kind === "text" && !html
      ? textPreviewState === "loading"
        ? "loading"
        : textPreviewState === "error"
          ? "error"
          : null
      : artifact.kind === "image" || artifact.kind === "video" || html
        ? previewState !== "ready"
          ? previewState === "error"
            ? "error"
            : "loading"
          : null
        : null;

  const handleCopyText = async () => {
    if (!textContent || copyState === "copying") return;
    setCopyState("copying");
    try {
      await copyTextToClipboard(textContent);
      setCopyState("copied");
    } catch {
      setCopyState("error");
    }
  };

  const finishSwipe = (pointerId: number, x: number, y: number) => {
    const start = swipeStartRef.current;
    swipeStartRef.current = null;

    if (!start || start.pointerId !== pointerId) return;

    const deltaX = x - start.x;
    const deltaY = y - start.y;
    if (
      Math.abs(deltaX) < ARTIFACT_LIGHTBOX_SWIPE_THRESHOLD_PX ||
      Math.abs(deltaX) <= Math.abs(deltaY)
    ) {
      return;
    }

    suppressNextPreviewClickRef.current = true;
    if (deltaX < 0) {
      onNext();
      return;
    }
    onPrevious();
  };

  const handlePreviewClick = (event: MouseEvent<HTMLDivElement>) => {
    event.stopPropagation();

    if (suppressNextPreviewClickRef.current) {
      suppressNextPreviewClickRef.current = false;
      return;
    }

    if (isArtifactLightboxInteractiveTarget(event.target) || hasActiveTextSelection()) {
      return;
    }

    const bounds = event.currentTarget.getBoundingClientRect();
    if (isPhone) {
      const offsetX = event.clientX - bounds.left;
      if (offsetX < bounds.width / 3) {
        onPrevious();
      } else if (offsetX >= (bounds.width * 2) / 3) {
        onNext();
      } else if (artifact.kind === "image") {
        setChromeHidden((hidden) => !hidden);
      }
      return;
    }
    const isLeftHalf = event.clientX < bounds.left + bounds.width / 2;
    if (isLeftHalf) {
      onPrevious();
      return;
    }
    onNext();
  };

  const handlePreviewPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button > 0 || isArtifactLightboxInteractiveTarget(event.target)) {
      swipeStartRef.current = null;
      return;
    }

    swipeStartRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
  };

  const handlePreviewPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    finishSwipe(event.pointerId, event.clientX, event.clientY);
  };

  // Tab and Shift+Tab cycle inside the viewer; nothing behind it takes focus.
  const trapTab = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const focusables = focusableElements(event.currentTarget);
    const first = focusables[0];
    const last = focusables.at(-1);
    const active = document.activeElement;
    if (!first || !last) {
      event.preventDefault();
      return;
    }
    if (event.shiftKey ? active === first || active === event.currentTarget : active === last) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  };

  const phoneCopyLabel =
    copyState === "copied"
      ? `Copied ${artifact.name}`
      : copyState === "error"
        ? `Copy failed for ${artifact.name}`
        : copyState === "copying"
          ? `Copying ${artifact.name}`
          : `Copy ${artifact.name}`;
  const phoneImage = isPhone && artifact.kind === "image";
  const phoneNavButtonClass = `${overlayButtonClass()} disabled:cursor-not-allowed disabled:opacity-50`;
  const headerClassName = !isPhone
    ? "mb-4 flex items-center justify-between gap-3"
    : phoneImage
      ? "absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 bg-[var(--color-bg-base)] px-2 pb-1.5 pt-[max(0.375rem,var(--safe-top))]"
      : "flex items-center justify-between gap-2 border-b border-[var(--color-border-default)] bg-[var(--color-bg-base)] px-2 pb-1.5 pt-[max(0.375rem,var(--safe-top))]";

  return (
    <div
      aria-label={`Artifact preview ${artifact.name}`}
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[color:var(--color-modal-backdrop)] p-0 outline-none backdrop-blur-sm sm:p-3"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={trapTab}
      ref={dialogRef}
      role="dialog"
      tabIndex={-1}
    >
      <div className="flex h-full w-full flex-col overflow-hidden border-0 border-[var(--color-border-default)] bg-[var(--color-bg-base)] p-0 max-sm:relative sm:border sm:p-5 sm:shadow-modal">
        {phoneImage && chromeHidden ? null : (
          <div className={headerClassName}>
            <div className="min-w-0">
              <h2
                className="truncate text-left font-bold uppercase tracking-label text-[var(--color-text-primary)]"
                dir="rtl"
                title={artifact.name}
              >
                <bdi dir="ltr">{artifact.name}</bdi>
              </h2>
              {/* Phone header: size only, beside the counter and nav buttons. */}
              <div className="mt-1 truncate text-label uppercase tracking-label text-[var(--color-text-tertiary)] max-sm:mt-0.5">
                {sizeLabel ?? formatBytes(artifact.size)}
                {isPhone ? null : (
                  <>
                    {" "}
                    · {artifact.kind} · {formatRelativeTime(artifact.updatedAt)}
                  </>
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {isPhone && position ? (
                <span className="whitespace-nowrap font-bold tracking-label text-[var(--color-text-secondary)]">
                  {position.index} / {position.total}
                </span>
              ) : null}
              {isPhone ? (
                <>
                  <button
                    aria-label="Previous artifact"
                    className={phoneNavButtonClass}
                    disabled={!canGoPrevious}
                    onClick={onPrevious}
                    type="button"
                  >
                    <ArtifactPreviousIcon />
                  </button>
                  <button
                    aria-label="Next artifact"
                    className={phoneNavButtonClass}
                    disabled={!canGoNext}
                    onClick={onNext}
                    type="button"
                  >
                    <ArtifactNextIcon />
                  </button>
                </>
              ) : null}
              {artifact.kind === "text" && textPreviewState === "ready" && textContent ? (
                isPhone ? (
                  <button
                    aria-busy={copyState === "copying" || undefined}
                    aria-label={phoneCopyLabel}
                    className={overlayButtonClass()}
                    disabled={copyState === "copying"}
                    onClick={() => void handleCopyText()}
                    title={phoneCopyLabel}
                    type="button"
                  >
                    <BusyContent busy={copyState === "copying"}>
                      {copyState === "copied" ? (
                        <CheckIcon className="h-3.5 w-3.5" />
                      ) : copyState === "error" ? (
                        <AlertIcon className="h-3.5 w-3.5" />
                      ) : (
                        <CopyIcon />
                      )}
                    </BusyContent>
                  </button>
                ) : (
                  <button
                    aria-busy={copyState === "copying" || undefined}
                    aria-label={
                      copyState === "copying" ? `Copying ${artifact.name}` : `Copy ${artifact.name}`
                    }
                    className="inline-flex items-center gap-2 border border-[var(--color-border-strong)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-primary)] transition hover:bg-[var(--color-hover-overlay)] disabled:opacity-50"
                    disabled={copyState === "copying"}
                    onClick={() => void handleCopyText()}
                    type="button"
                  >
                    <BusyContent busy={copyState === "copying"}>
                      <CopyIcon />
                      {COPY_TEXT_LABELS[copyState]}
                    </BusyContent>
                  </button>
                )
              ) : null}
              {html ? (
                <a
                  aria-label={`Open ${artifact.name} in a new tab`}
                  className={
                    isPhone
                      ? `${overlayButtonClass()} text-[var(--color-text-secondary)]! hover:text-[var(--color-text-primary)]! hover:no-underline`
                      : "inline-flex items-center gap-2 border border-[var(--color-border-strong)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-primary)] transition hover:bg-[var(--color-hover-overlay)] hover:no-underline"
                  }
                  href={artifactHref}
                  rel="noreferrer"
                  target="_blank"
                  title={isPhone ? `Open ${artifact.name} in a new tab` : undefined}
                >
                  <ArtifactOpenExternalIcon />
                  {isPhone ? null : "Open"}
                </a>
              ) : null}
              <a
                aria-label={`Download ${artifact.name}`}
                className={`inline-flex h-8 w-8 items-center justify-center border border-[var(--color-border-strong)] text-[var(--color-text-primary)] transition hover:bg-[var(--color-hover-overlay)] hover:no-underline ${
                  // The global `a` accent color is unlayered and beats utilities; `!` matches the close button on phone.
                  isPhone
                    ? "text-[var(--color-text-secondary)]! hover:text-[var(--color-text-primary)]!"
                    : ""
                }`}
                download={artifactBasename(artifact.name)}
                href={artifactHref}
              >
                <ArtifactDownloadIcon />
              </a>
              <IconCloseButton label="Close artifact preview" onClick={onClose} />
            </div>
          </div>
        )}

        <div className="grid min-h-0 flex-1 grid-cols-1 items-center gap-0 sm:grid-cols-[2.5rem_minmax(0,1fr)_2.5rem] sm:gap-3">
          {isPhone ? null : (
            <button
              aria-label="Previous artifact"
              className="inline-flex h-10 w-10 items-center justify-center border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] text-[var(--color-text-tertiary)] transition hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
              disabled={!canGoPrevious}
              onClick={onPrevious}
              type="button"
            >
              <ArtifactPreviousIcon />
            </button>
          )}
          <div
            aria-label="Artifact preview surface"
            className="relative flex h-full min-h-0 min-w-0 items-center justify-center self-stretch overflow-auto border-0 border-[var(--color-border-default)] bg-[var(--color-terminal-bg)] p-0 [touch-action:pan-y] sm:border sm:p-4"
            onClick={handlePreviewClick}
            onPointerCancel={() => {
              swipeStartRef.current = null;
            }}
            onPointerDown={handlePreviewPointerDown}
            onPointerUp={handlePreviewPointerUp}
          >
            {previewStatus ? (
              <div className="absolute inset-0 flex items-center justify-center px-4 text-center text-label font-bold uppercase tracking-label text-[var(--color-text-tertiary)]">
                {previewStatus === "error" ? (
                  "Preview unavailable"
                ) : (
                  <Skeleton
                    className="h-full w-full"
                    label={`Loading preview for ${artifact.name}`}
                  />
                )}
              </div>
            ) : null}
            {artifact.kind === "image" ? (
              <ArtifactImageViewer
                artifact={artifact}
                artifactHref={artifactHref}
                onPreviewError={onPreviewError}
                onPreviewReady={onPreviewReady}
                previewState={previewState}
              />
            ) : artifact.kind === "video" ? (
              <video
                aria-label={`${artifact.name} player`}
                autoPlay
                className={`max-h-full max-w-full ${previewState === "ready" ? "opacity-100" : "opacity-0"}`}
                controls
                onError={() => onPreviewError(artifact.id)}
                onLoadedData={() => onPreviewReady(artifact.id)}
                preload="metadata"
                src={artifactHref}
              />
            ) : html ? (
              <ArtifactHtmlFrame
                artifact={artifact}
                artifactHref={artifactHref}
                className={`absolute inset-0 h-full w-full border-0 bg-white transition duration-150 ${previewState === "ready" ? "opacity-100" : "opacity-0"}`}
                onPreviewError={onPreviewError}
                onPreviewReady={onPreviewReady}
              />
            ) : artifact.kind === "text" ? (
              <div
                className={`absolute inset-0 overflow-auto overscroll-contain p-3 text-[var(--color-text-primary)] [-webkit-overflow-scrolling:touch] sm:p-4 ${
                  textPreviewState === "ready" && textContent
                    ? isMarkdownArtifact(artifact)
                      ? "bg-[var(--color-bg-elevated)]"
                      : ""
                    : "pointer-events-none"
                }`}
                data-artifact-lightbox-interactive
              >
                {textPreviewState === "oversize" ? (
                  <div className="flex h-full items-center justify-center px-4 text-center text-label font-bold uppercase tracking-label text-[var(--color-text-tertiary)]">
                    File exceeds 1 MiB preview limit. Download to view the full content.
                  </div>
                ) : null}
                {textPreviewState === "ready" && textContent ? (
                  isMarkdownArtifact(artifact) ? (
                    <MarkdownMessage text={textContent} />
                  ) : (
                    <pre className="whitespace-pre-wrap break-words font-mono">{textContent}</pre>
                  )
                ) : null}
              </div>
            ) : (
              <div className="flex max-w-md flex-col items-center gap-4 text-center text-[var(--color-text-secondary)]">
                <div className="flex h-16 w-16 items-center justify-center border border-[var(--color-border-strong)] text-[var(--color-text-primary)]">
                  <ArtifactFileIcon />
                </div>
                <div
                  className="max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-left font-mono text-[var(--color-text-primary)]"
                  dir="rtl"
                  title={artifact.name}
                >
                  <bdi dir="ltr">{artifact.name}</bdi>
                </div>
                <div className="text-label uppercase tracking-label text-[var(--color-text-tertiary)]">
                  {artifactExtension(artifact.name)} · {artifact.mimeType}
                </div>
                <a
                  className="inline-flex items-center gap-2 border border-[var(--color-border-strong)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-primary)] transition hover:bg-[var(--color-hover-overlay)] hover:no-underline"
                  download={artifactBasename(artifact.name)}
                  href={artifactHref}
                >
                  <ArtifactDownloadIcon />
                  Download File
                </a>
              </div>
            )}
          </div>
          {isPhone ? null : (
            <button
              aria-label="Next artifact"
              className="inline-flex h-10 w-10 items-center justify-center border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] text-[var(--color-text-tertiary)] transition hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
              disabled={!canGoNext}
              onClick={onNext}
              type="button"
            >
              <ArtifactNextIcon />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

async function copyTextToClipboard(value: string): Promise<void> {
  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
    await navigator.clipboard.writeText(value);
    return;
  }

  if (typeof document === "undefined") {
    throw new Error("Clipboard is unavailable.");
  }

  const activeElement =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.append(textarea);
  textarea.select();
  textarea.setSelectionRange(0, value.length);

  try {
    const copied = document.execCommand("copy");
    if (!copied) {
      throw new Error("Clipboard is unavailable.");
    }
  } finally {
    textarea.remove();
    activeElement?.focus();
  }
}

function readLogDetail(details: Record<string, unknown> | undefined, key: string): string | null {
  const value = details?.[key];
  return typeof value === "string" && value.trim() ? value : null;
}

function readLogAttachments(details: Record<string, unknown> | undefined): Array<{
  id: string;
  name: string;
}> {
  const value = details?.["attachments"];
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (
      typeof item === "object" &&
      item !== null &&
      "id" in item &&
      "name" in item &&
      typeof item.id === "string" &&
      typeof item.name === "string"
    ) {
      return [{ id: item.id, name: item.name }];
    }
    return [];
  });
}

function formatLogEventLabel(event: string): string {
  return event.replaceAll(".", " ").replaceAll("_", " ");
}

function formatStateLabel(state: string): string {
  return state.replaceAll("_", " ");
}

function logRowAccent(level: string): string {
  if (level === "error") return "border-l-[var(--color-status-error)]";
  if (level === "warn") return "border-l-[var(--color-status-attention)]";
  return "border-l-[var(--color-status-working)]";
}

function logBadgeClass(level: string): string {
  if (level === "error") {
    return "border-[var(--color-status-error)] text-[var(--color-status-error)]";
  }
  if (level === "warn") {
    return "border-[var(--color-status-attention)] text-[var(--color-status-attention)]";
  }
  return "border-[var(--color-border-strong)] text-[var(--color-text-secondary)]";
}

function LogEntryRow({
  entry,
  sessionId,
  visibleArtifactIds,
}: {
  entry: LogEntry;
  sessionId: string;
  visibleArtifactIds: ReadonlySet<string>;
}) {
  const fromState = readLogDetail(entry.details, "fromState");
  const toState = readLogDetail(entry.details, "toState");
  const source = readLogDetail(entry.details, "source");
  const historyArtifactId = readLogDetail(entry.details, "historyArtifactId");
  const serviceId = readLogDetail(entry.details, "serviceId");
  const sidecarName = readLogDetail(entry.details, "sidecarName");
  const inputKind = readLogDetail(entry.details, "inputKind");
  const inputText = entry.message ?? "";
  const inputAttachments = readLogAttachments(entry.details);
  const isStateTransition =
    entry.event === "session.state.transition" && Boolean(fromState) && Boolean(toState);
  const isUserInput = entry.event === "session.input.received";
  const runtimeLabel =
    entry.event === "service.output"
      ? serviceId
        ? `service ${serviceId}`
        : "service"
      : entry.event === "sidecar.output"
        ? sidecarName
          ? `sidecar ${sidecarName}`
          : "sidecar"
        : null;
  const showHistorySnapshot =
    historyArtifactId !== null && visibleArtifactIds.has(historyArtifactId);

  return (
    <article
      className={`border-l-2 border-y border-r border-[var(--color-border-default)] bg-[var(--color-bg-surface)] ${logRowAccent(entry.level)}`}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-border-subtle)] px-3 py-2 text-label uppercase tracking-label text-[var(--color-text-tertiary)]">
        <span>{formatAbsoluteTime(entry.timestamp)}</span>
        <span className={`border px-2 py-0.5 ${logBadgeClass(entry.level)}`}>{entry.level}</span>
        <span className="border border-[var(--color-border-default)] px-2 py-0.5 text-[var(--color-text-secondary)]">
          {runtimeLabel ?? formatLogEventLabel(entry.event)}
        </span>
        {source ? (
          <span className="border border-[var(--color-border-default)] px-2 py-0.5">
            source {source}
          </span>
        ) : null}
      </div>

      {isStateTransition ? (
        <div className="flex flex-wrap items-center gap-3 px-3 py-3">
          <div className="flex items-center gap-2 font-bold uppercase text-[var(--color-text-primary)]">
            <span className="border border-[var(--color-border-default)] px-2 py-1 text-[var(--color-text-secondary)]">
              {formatStateLabel(fromState ?? "")}
            </span>
            <span className="text-[var(--color-status-working)]">-&gt;</span>
            <span className="border border-[var(--color-status-working)] px-2 py-1">
              {formatStateLabel(toState ?? "")}
            </span>
          </div>
          {showHistorySnapshot ? (
            <a
              className="ml-auto border border-[var(--color-border-strong)] px-2 py-1 text-label font-bold uppercase tracking-label text-[var(--color-text-primary)] transition hover:bg-[var(--color-hover-overlay)] hover:no-underline"
              download={historyArtifactId}
              href={artifactUrl(sessionId, historyArtifactId)}
            >
              History snapshot
            </a>
          ) : null}
        </div>
      ) : isUserInput ? (
        <div className="px-3 py-3">
          <div className="mb-2 flex flex-wrap items-center gap-2 text-label font-bold uppercase tracking-label text-[var(--color-text-tertiary)]">
            <span className="border border-[var(--color-status-working)] px-2 py-0.5 text-[var(--color-status-working)]">
              User input
            </span>
            {inputKind ? (
              <span className="border border-[var(--color-border-default)] px-2 py-0.5 text-[var(--color-text-secondary)]">
                {formatLogEventLabel(inputKind)}
              </span>
            ) : null}
          </div>
          {inputText ? (
            <pre className="whitespace-pre-wrap break-words border-l-2 border-[var(--color-status-working)] pl-3 font-mono text-meta leading-5 text-[var(--color-text-primary)]">
              {inputText}
            </pre>
          ) : null}
          {inputAttachments.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {inputAttachments.map((attachment) => (
                <span
                  className="border border-[var(--color-border-default)] px-2 py-1 text-label uppercase tracking-label text-[var(--color-text-secondary)]"
                  key={attachment.id}
                >
                  Attachment {attachment.name}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="px-3 py-3">
          {entry.message ? (
            <pre
              className="whitespace-pre-wrap break-words font-mono text-meta leading-5"
              style={{
                color: LOG_LEVEL_COLORS[entry.level] ?? "var(--color-text-primary)",
              }}
            >
              {entry.message}
            </pre>
          ) : (
            <div className="text-[var(--color-text-tertiary)]">No message.</div>
          )}
        </div>
      )}
    </article>
  );
}

const LOG_LEVEL_COLORS: Record<string, string> = {
  info: "var(--color-text-secondary)",
  warn: "var(--color-status-attention)",
  error: "var(--color-status-error)",
};

interface SessionDetailProps {
  sessionId: string;
  projectId?: string;
}

function isSidecarPortConflict(value: unknown): value is SpurSidecarPortConflict {
  if (typeof value !== "object" || value === null) return false;
  const payload = value as Partial<SpurSidecarPortConflict>;
  return (
    payload.code === "sidecar_port_busy" &&
    typeof payload.sidecarName === "string" &&
    Array.isArray(payload.candidates)
  );
}

async function readSidecarPortConflict(
  response: Response,
): Promise<SpurSidecarPortConflict | null> {
  const text = await response.text();
  if (!text) return null;
  try {
    const payload = JSON.parse(text) as unknown;
    return isSidecarPortConflict(payload) ? payload : null;
  } catch {
    return null;
  }
}

const phoneTitles = {
  chat: "Chat",
  widgets: "Widgets",
  artifacts: "Artifacts",
  task: "Task",
} as const;
const runtimeLabel =
  "mb-1.5 text-label font-bold uppercase tracking-label text-[var(--color-text-tertiary)]";

function RuntimeContainer({
  phone,
  children,
  covered,
  opener,
  onClose,
}: {
  phone: boolean;
  children: ReactNode;
  covered: boolean;
  opener: HTMLElement | null;
  onClose: () => void;
}) {
  return phone ? (
    <SessionSheet title="Runtime" opener={opener} onClose={onClose} covered={covered}>
      {children}
    </SessionSheet>
  ) : (
    <div inert={covered || undefined} className="contents lg:order-2 lg:block lg:space-y-4">
      {children}
    </div>
  );
}
const chipClass = `${FOCUS_RING_CLASS} ${styles.phoneTarget} inline-flex h-6 min-w-11 shrink-0 items-center justify-center gap-1.5 border border-[var(--color-border-default)] px-2 uppercase hover:bg-[var(--color-hover-overlay)]`;
type PhonePane = keyof typeof phoneTitles | "runtime" | "sidecars";
const DEFAULT_SESSION_PANE: SessionPane = "terminal";

interface UncertainSends {
  instanceId: string | null;
  keys: ReadonlySet<string>;
}

function sendPayloadKey(message: unknown, attachments: unknown): string {
  return JSON.stringify([message, attachments ?? []]);
}

export function SessionDetail({ sessionId, projectId }: SessionDetailProps) {
  const router = useRouter();
  const phone = useMediaQuery(SESSION_PHONE_QUERY);
  const queryClient = useQueryClient();
  const [tags, tagVersion] = useSessionTags(queryClient);
  const [rawSession, setSession] = useState<DashboardSession | null>(null);
  const identity = JSON.stringify([
    sessionId,
    rawSession?.lifecycle?.instanceId,
    rawSession?.deskKey,
  ]);
  const answerVersion = useRequestAnswers();
  const session = useMemo(() => {
    if (!rawSession || rawSession.id !== sessionId) return null;
    return tags.project(requestAnswers.project(rawSession));
  }, [answerVersion, rawSession, sessionId, tags, tagVersion]);
  const [message, setMessage] = useState("");
  const draftGeneration = useRef(0);
  const [admittedDraft, setAdmittedDraft] = useState<{ sessionId: string; generation: number }>();
  const editMessage = (value: Parameters<typeof setMessage>[0]) => {
    draftGeneration.current += 1;
    setMessage(value);
  };
  const [pane, setPane] = useState<SessionPane>(DEFAULT_SESSION_PANE);
  const todo = useSessionTodo(session?.id);
  const [phoneView, setPhoneView] = useState<PhonePane | null>(null);
  const contextOpener = useRef<HTMLElement | null>(null);
  const inlineQuestionRef = useRef<HTMLElement>(null);
  const openPhoneView = (view: PhonePane, opener: HTMLElement | null) => {
    contextOpener.current = opener;
    setPhoneView(view);
  };
  const closePhoneView = useCallback(() => setPhoneView(null), []);
  useEffect(() => {
    if (!phone) closePhoneView();
  }, [phone, closePhoneView]);
  const runtimeOpen = phone && phoneView === "runtime";
  const sidecarsOpen = phone && phoneView === "sidecars";
  const phonePane = phone && phoneView !== "runtime" && phoneView !== "sidecars" ? phoneView : null;
  const pageRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    const page = pageRef.current;
    if (!phone || !viewport || !page) return;
    // Mobile keyboards can resize only the visual viewport, leaving 100dvh unchanged.
    const resize = () => page.style.setProperty("--session-height", `${viewport.height}px`);
    resize();
    viewport.addEventListener("resize", resize);
    return () => {
      viewport.removeEventListener("resize", resize);
      page.style.removeProperty("--session-height");
    };
  }, [phone]);
  const [expandedPane, setExpandedPane] = useState<SessionPane | null>(null);
  const [terminalOpenedFor, setTerminalOpenedFor] = useState<string | null>(null);
  const [overlayContainer, setOverlayContainer] = useState<HTMLDivElement | null>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const fullscreenButtonRef = useRef<HTMLButtonElement>(null);
  const exitFullscreenRef = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState<SessionLoadFailure | null>(null);
  const [busyRequestAction, setBusyAction] = useState<string | null>(null);
  const lifecycleRef = useRef(new SessionLifecycleConsumer());
  const rawSessionRef = useRef<SpurSessionView | null>(null);
  const lifecycleActionRef = useRef<LifecycleIntent | null>(null);
  const lifecycleReconcileRef = useRef<LifecycleIntent | null>(null);
  const busyAction =
    busyRequestAction === "restart"
      ? busyRequestAction
      : (lifecycleRef.current.pending(sessionId) ?? busyRequestAction);
  const [openPrAction, setOpenPrAction] = useState<{
    identity: string;
    owner: LifecycleIntent;
    action: "complete" | "kill";
    body?: Record<string, unknown>;
    payload: OpenPrActionRequiredPayload;
  } | null>(null);
  const [prCheckUnavailable, setPrCheckUnavailable] = useState<{
    identity: string;
    owner: LifecycleIntent;
    action: "complete" | "kill";
    body?: Record<string, unknown>;
    payload: GithubPrCheckUnavailablePayload;
  } | null>(null);
  const [quotaOverride, setQuotaOverride] = useState<{
    action: "send" | "restore" | "reopen";
    body?: Record<string, unknown>;
    payload: QuotaBlockedPayload;
    draftGeneration?: number;
    consumer: SessionLifecycleConsumer;
    instanceId: string | null;
  } | null>(null);
  useEffect(() => {
    setOpenPrAction(null);
    setPrCheckUnavailable(null);
    closePhoneView();
  }, [identity, closePhoneView]);
  const [titleEditing, setTitleEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [titleSaving, setTitleSaving] = useState(false);
  const titleReturnFocusRef = useRef<(() => void) | null>(null);
  const sendingRef = useRef<symbol | null>(null);
  const activeSendRef = useRef<symbol | null>(null);
  const [answerConflict, setAnswerConflict] = useState(false);
  const [askSource, setAskSource] = useState<
    "chat" | { terminal: string; fullscreen: boolean } | null
  >(null);
  // Question count of the request this page answered last; shown until a new request appears.
  const [answersSent, setAnswersSent] = useState<number | null>(null);
  const pendingRequestId = session?.request?.id;
  useEffect(() => {
    if (pendingRequestId) setAnswersSent(null);
  }, [pendingRequestId]);
  const [sidecarPortConflict, setSidecarPortConflict] = useState<SpurSidecarPortConflict | null>(
    null,
  );
  const [selectedClearPort, setSelectedClearPort] = useState<number | null>(null);
  const pendingSidecarsRef = useRef(
    new Map<
      string,
      {
        owner: SessionLifecycleConsumer;
        generation: string | undefined;
        name: string;
        label: string;
      }
    >(),
  );
  const [pendingSidecars, setPendingSidecars] = useState<ReadonlySet<string>>(new Set());
  const messageHistory = useInputHistory(SESSION_MESSAGE_HISTORY_STORAGE_KEY);
  const voice = useVoiceInput({
    contextKey: `session:${sessionId}`,
    onTranscribed: (text) =>
      editMessage((current) => (current.trim() ? `${current}\n${text}` : text)),
  });
  const [locationSearch, setLocationSearch] = useState("");
  const [logsOpen, setLogsOpen] = useState(false);
  const [logEntries, setLogEntries] = useState<LogEntry[]>([]);
  const [logsError, setLogsError] = useState<{ status: 404 | 502; message: string } | null>(null);
  const [logsRetrying, setLogsRetrying] = useState(false);
  const logsRequestId = useRef(0);
  const [attachments, setAttachments] = useState<FileAttachment[]>([]);
  const attachmentsRef = useRef(attachments);
  const pendingAttachmentAdds = useRef(Promise.resolve());
  const editAttachments = useCallback((next: FileAttachment[]) => {
    if (next === attachmentsRef.current) return;
    attachmentsRef.current = next;
    draftGeneration.current += 1;
    setAttachments(next);
  }, []);
  const uncertainSendsRef = useRef<UncertainSends | null>(null);
  const [uncertainSends, setUncertainSends] = useState<UncertainSends | null>(null);
  const clearUncertainSends = useCallback(() => {
    uncertainSendsRef.current = null;
    setUncertainSends(null);
  }, []);
  const sendConfirmationPending =
    uncertainSends !== null &&
    uncertainSends.instanceId === lifecycleRef.current.instanceId &&
    uncertainSends.keys.has(sendPayloadKey(message.trim(), encodeFileAttachments(attachments)));
  const isQuotaOverrideCurrent = () =>
    quotaOverride !== null &&
    quotaOverride.consumer === lifecycleRef.current &&
    quotaOverride.instanceId === lifecycleRef.current.instanceId;
  const [conversation, setConversation] = useState<ConversationResponse | null>(null);
  // Absolute transcript index of the oldest page currently requested. null
  // means "follow the live tail" (the default, no `from` query param).
  const [fromIndex, setFromIndex] = useState<number | null>(null);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const olderRequestRef = useRef<AbortSignal | null>(null);
  const [artifactPreviewStates, setArtifactPreviewStates] = useState<
    Record<string, ArtifactPreviewState>
  >({});
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  const [artifactFormat, setArtifactFormat] = useState<string | null>(null);
  const [artifactCategory, setArtifactCategory] = useState<ArtifactCategory>("agent");
  const [artifactViewMode, setArtifactViewMode] = useState<ArtifactViewMode>(readArtifactViewMode);
  // Not persisted to localStorage: the list's sort resets to the default on
  // reload, same as before it was lifted out of ArtifactList's local state.
  const [artifactListSort, setArtifactListSort] =
    useState<ArtifactSortState>(DEFAULT_ARTIFACT_SORT);
  const setArtifactViewModeAndPersist = (mode: ArtifactViewMode) => {
    setArtifactViewMode(mode);
    try {
      window.localStorage.setItem(ARTIFACT_VIEW_MODE_STORAGE_KEY, mode);
    } catch {
      // Ignore: the view mode still applies below, just isn't persisted.
    }
  };
  const { toasts, showSuccessToast, showErrorToast, dismissToast } = useToasts();
  useEffect(() => tags.subscribeToErrors(showErrorToast), [tags, showErrorToast]);
  const sessionRef = useRef<DashboardSession | null>(null);
  const currentSessionIdRef = useRef(sessionId);
  currentSessionIdRef.current = sessionId;
  const loadRequestIdRef = useRef(0);
  const lastLoadErrorToastRef = useRef<{ id: number; message: string } | null>(null);
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const openedMarkerRef = useRef<string | null>(null);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  const dismissLoadErrorToast = useCallback(() => {
    const current = lastLoadErrorToastRef.current;
    if (!current) return;
    dismissToast(current.id);
    lastLoadErrorToastRef.current = null;
  }, [dismissToast]);

  useEffect(() => {
    lifecycleRef.current = new SessionLifecycleConsumer();
    setPane(DEFAULT_SESSION_PANE);
    setExpandedPane(null);
    setTerminalOpenedFor(null);
    setPendingSidecars(new Set());
    setAskSource(null);
    setAnswersSent(null);
    setMessage("");
    editAttachments([]);
    pendingAttachmentAdds.current = Promise.resolve();
    setSelectedArtifactId(null);
    rawSessionRef.current = null;
    lifecycleActionRef.current = null;
    lifecycleReconcileRef.current = null;
    setBusyAction(null);
    setSession((current) => (current?.id === sessionId ? current : null));
    sessionRef.current = sessionRef.current?.id === sessionId ? sessionRef.current : null;
    setError(null);
    setConversation(null);
    setFromIndex(null);
    setAdmittedDraft(undefined);
    clearUncertainSends();
    setQuotaOverride(null);
    activeSendRef.current = null;
    sendingRef.current = null;
    olderRequestRef.current = null;
    setIsLoadingOlder(false);
    dismissLoadErrorToast();
    return () => {
      loadRequestIdRef.current += 1;
      lifecycleRef.current = new SessionLifecycleConsumer();
      lifecycleActionRef.current = null;
      lifecycleReconcileRef.current = null;
    };
  }, [clearUncertainSends, dismissLoadErrorToast, editAttachments, sessionId]);

  const publishLifecycleSession = useCallback(
    (row: SpurSessionView) => {
      const generation = row.lifecycle?.instanceId;
      const sidecars = pendingSidecarsRef.current;
      const retiredLabels = new Set<string>();
      for (const [key, pending] of sidecars) {
        if (pending.owner === lifecycleRef.current && pending.generation !== generation) {
          retiredLabels.add(pending.label);
          sidecars.delete(key);
        }
      }
      if (retiredLabels.size > 0) {
        const remaining = Array.from(sidecars.values()).filter(
          (pending) => pending.owner === lifecycleRef.current && pending.generation === generation,
        );
        setPendingSidecars(new Set(remaining.map((pending) => pending.name)));
        setBusyAction((current) =>
          current && retiredLabels.has(current) ? (remaining[0]?.label ?? null) : current,
        );
      }
      requestAnswers.observe(row);
      const uncertain = uncertainSendsRef.current;
      if (uncertain && uncertain.instanceId !== generation) clearUncertainSends();
      rawSessionRef.current = row;
      const projected = lifecycleRef.current.project([row])[0];
      if (projected) setSession(toDashboardSession(projected));
      const owner = lifecycleActionRef.current;
      if (owner && !lifecycleRef.current.isCurrent(owner)) {
        lifecycleActionRef.current = null;
        setBusyAction(null);
      } else if (owner && !lifecycleRef.current.pending(row.id)) {
        setBusyAction(null);
      }
      if (lifecycleRef.current.takeExpired().includes(row.id))
        showErrorToast("Session did not confirm the change");
    },
    [clearUncertainSends, showErrorToast],
  );

  const fetchSession = useCallback(
    async (signal: AbortSignal): Promise<PollOutcome> => {
      const requestedSessionId = sessionId;
      const requestId = loadRequestIdRef.current + 1;
      loadRequestIdRef.current = requestId;
      const consumer = lifecycleRef.current;
      const read = consumer.beginRead();
      const tagRead = tags.beginRead();
      try {
        const response = await fetch(`/api/sessions/${encodeURIComponent(requestedSessionId)}`, {
          cache: "no-store",
          signal,
        });
        if (
          signal.aborted ||
          requestId !== loadRequestIdRef.current ||
          currentSessionIdRef.current !== requestedSessionId
        ) {
          return "ok";
        }
        if (!response.ok) {
          if (response.status === 404) {
            const baseline = await fetch("/api/runtime/info", { cache: "no-store", signal });
            if (
              signal.aborted ||
              requestId !== loadRequestIdRef.current ||
              currentSessionIdRef.current !== requestedSessionId
            )
              return "ok";
            if (baseline.ok) {
              const info = (await baseline.json()) as { lifecycleInstanceId?: string };
              if (
                signal.aborted ||
                requestId !== loadRequestIdRef.current ||
                currentSessionIdRef.current !== requestedSessionId
              )
                return "ok";
              if (info.lifecycleInstanceId && consumer.accept(info.lifecycleInstanceId, [], read)) {
                tags.observe(info.lifecycleInstanceId, [], tagRead, true);
                rawSessionRef.current = null;
                sessionRef.current = null;
                lifecycleActionRef.current = null;
                lifecycleReconcileRef.current = null;
                setBusyAction(null);
                setSession(null);
              }
            }
          }
          throw new SessionLoadHttpError(
            await readApiErrorMessage(response, "Failed to load session"),
            response.status,
          );
        }
        const payload = (await response.json()) as SpurSessionView;
        if (
          signal.aborted ||
          requestId !== loadRequestIdRef.current ||
          currentSessionIdRef.current !== requestedSessionId
        ) {
          return "ok";
        }
        if (!payload.lifecycle) throw new Error("Invalid session lifecycle snapshot");
        const accepted = consumer.accept(payload.lifecycle.instanceId, [payload], read)?.[0];
        if (!accepted) return "ok";
        if (accepted === payload)
          tags.observe(payload.lifecycle.instanceId, [payload], tagRead, true);
        const reconciling = lifecycleReconcileRef.current;
        if (reconciling && accepted === payload) {
          consumer.releaseUnmatched(reconciling);
          lifecycleReconcileRef.current = null;
        }
        publishLifecycleSession(accepted);
        setError(null);
        dismissLoadErrorToast();
        return "ok";
      } catch (loadError) {
        if (
          signal.aborted ||
          requestId !== loadRequestIdRef.current ||
          currentSessionIdRef.current !== requestedSessionId
        ) {
          return "ok";
        }
        const message = errorMessage(loadError, "Failed to load session");
        if (sessionRef.current?.id !== requestedSessionId) {
          setSession(null);
          setError({
            message,
            transient:
              loadError instanceof SessionLoadHttpError &&
              TRANSIENT_LOAD_STATUSES.has(loadError.status),
          });
          return "failed";
        }
        if (lastLoadErrorToastRef.current?.message === message) return "failed";
        dismissLoadErrorToast();
        const id = showErrorToast(message);
        lastLoadErrorToastRef.current = { id, message };
        return "failed";
      }
    },
    [dismissLoadErrorToast, publishLifecycleSession, sessionId, showErrorToast, tags],
  );
  const loadSession = usePoll(fetchSession, POLL_INTERVAL_MS);
  const applySessionUpdate = useCallback(() => {
    void loadSession();
  }, [loadSession]);

  const { data: tagCatalog, status: catalogStatus, refetch: reloadCatalog } = useTagCatalogQuery();
  const tagsContextValue = useMemo<TagsContextValue>(
    () => ({
      catalog: tagCatalog ?? [],
      catalogStatus,
      reloadCatalog: () => {
        void reloadCatalog();
      },
      isPending: tags.isPending,
      isToggleBlocked: tags.isToggleBlocked,
      applyTags: async (target, intent) => {
        if ((await tags.apply(target, intent)) && currentSessionIdRef.current === target.id) {
          void loadSession();
        }
      },
    }),
    [tagCatalog, catalogStatus, reloadCatalog, tags, tagVersion, loadSession],
  );

  useEffect(() => {
    if (!session) return;
    if (session.hasUnseenAttention !== true) return;
    const marker = `${session.id}:${session.state}:${session.lastActivityAt}`;
    if (openedMarkerRef.current === marker) return;
    openedMarkerRef.current = marker;
    void (async () => {
      try {
        await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/opened`, {
          method: "POST",
          cache: "no-store",
        });
        await loadSession();
      } catch {
        openedMarkerRef.current = null;
      }
    })();
  }, [
    loadSession,
    session?.hasUnseenAttention,
    session?.id,
    session?.lastActivityAt,
    session?.state,
    sessionId,
  ]);

  const fetchConversation = useCallback(
    async (signal: AbortSignal): Promise<PollOutcome> => {
      if (!session) {
        setConversation(null);
        return "ok";
      }
      const query = fromIndex !== null ? `?from=${fromIndex}` : "";
      if (fromIndex !== null) olderRequestRef.current = signal;
      try {
        const res = await fetch(
          `/api/sessions/${encodeURIComponent(sessionId)}/conversation${query}`,
          { cache: "no-store", signal },
        );
        if (!res.ok) {
          if (!signal.aborted) setConversation(null);
          return signal.aborted ? "ok" : "failed";
        }
        const payload = (await res.json()) as ConversationResponse;
        if (!signal.aborted) setConversation(payload);
        return "ok";
      } catch {
        if (signal.aborted) return "ok";
        setConversation(null);
        return "failed";
      } finally {
        if (olderRequestRef.current === signal) {
          olderRequestRef.current = null;
          if (!signal.aborted) setIsLoadingOlder(false);
        }
      }
    },
    [session?.agent, sessionId, fromIndex],
  );
  const loadConversation = usePoll(fetchConversation, POLL_INTERVAL_MS);

  const handleLoadOlder = useCallback(() => {
    const startIndex = conversation?.startIndex ?? 0;
    if (startIndex <= 0) return;
    olderRequestRef.current = null;
    setIsLoadingOlder(true);
    setFromIndex(Math.max(0, startIndex - CONVERSATION_SCROLL_PAGE_ENTRIES));
  }, [conversation?.startIndex]);

  const handleResumeTail = useCallback(() => {
    olderRequestRef.current = null;
    setIsLoadingOlder(false);
    setFromIndex(null);
  }, []);

  const handleAnswer = useCallback(
    async (optionIndex: number) => {
      try {
        const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/answer`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ optionIndex }),
        });
        if (!response.ok) {
          throw new Error(`Failed to submit answer: ${response.status}`);
        }
      } finally {
        void loadConversation();
      }
    },
    [loadConversation, sessionId],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncSearch = () => setLocationSearch(window.location.search);
    syncSearch();
    window.addEventListener("popstate", syncSearch);
    return () => {
      window.removeEventListener("popstate", syncSearch);
    };
  }, []);

  useEffect(() => {
    setArtifactCategory("agent");
    setArtifactFormat(null);
  }, [sessionId]);

  // Drop v1 snippet records and v2 records untouched for 7 days (budget keys are never pruned).
  useEffect(() => {
    pruneSnippetRecords(browserSnippetStorage(), Date.now());
  }, []);

  // Reserved snippet files leave every artifact surface; only generic
  // artifacts reach categories, counts, grid, list, lightbox and navigation.
  const snippetPartition = useMemo(
    () => partitionSnippetArtifacts(session?.artifacts ?? [], session?.id ?? ""),
    [session?.artifacts, session?.id],
  );
  const genericArtifacts = snippetPartition.generic;
  // Defer phone widget startup until requested. Never reparent a live iframe on rotation.
  const [widgetOwner, setWidgetOwner] = useState<string | null>(null);
  const hasWidgets = snippetPartition.owned.length > 0;
  const widgetKey = JSON.stringify([sessionId, session?.lifecycle?.instanceId]);
  useEffect(() => {
    if (!hasWidgets || session?.id !== sessionId) setWidgetOwner(null);
    else if (!phone || phonePane === "widgets") setWidgetOwner(widgetKey);
  }, [phone, hasWidgets, phonePane, session?.id, sessionId, widgetKey]);
  const showWidgets = !phone || (hasWidgets && phonePane === "widgets");
  const keepWidgets = showWidgets || (hasWidgets && widgetOwner === widgetKey);
  const snippetCanSend = session ? canSendMessage(session) : false;
  const snippetState = session?.state;
  const snippetStatus = session?.status;
  const snippetSessionView = useMemo(
    () =>
      snippetState && snippetStatus
        ? { canSend: snippetCanSend, state: snippetState, status: snippetStatus }
        : null,
    [snippetCanSend, snippetState, snippetStatus],
  );

  useEffect(() => {
    if (!session) return;
    setArtifactPreviewStates((current) => {
      const next: Record<string, ArtifactPreviewState> = {};
      for (const artifact of genericArtifacts) {
        next[artifact.id] = current[artifact.id] ?? "loading";
      }
      return next;
    });
  }, [session, genericArtifacts]);

  // Send now / flush to an agent with no interrupt key while it works: the
  // daemon queued the message at the head instead of typing it.
  const showQueuedAheadToast = (payload: unknown) => {
    if (
      payload !== null &&
      typeof payload === "object" &&
      (payload as { queuedAheadReason?: unknown }).queuedAheadReason === "no_interrupt"
    ) {
      const agent = session?.agent ?? "agent";
      showSuccessToast(
        `${agent.charAt(0).toUpperCase()}${agent.slice(1)} can't be interrupted — sends when the turn ends`,
      );
    }
  };

  const handleAction = async (
    action: "send" | "pause" | "restore" | "reopen" | "complete" | "kill",
    body?: Record<string, unknown>,
    options: { skipKillConfirm?: boolean; submittedDraftGeneration?: number } = {},
  ) => {
    const actionLabel = action === "complete" ? "close" : action;
    const submittedDraftGeneration = options.submittedDraftGeneration ?? draftGeneration.current;
    const daemonOperation = action === "complete" || action === "restore" || action === "reopen";
    const consumer = lifecycleRef.current;
    const actionGeneration = consumer.generation;
    const actionInstance = consumer.instanceId;
    const actionRevision = rawSessionRef.current?.lifecycle.revision;
    const sendKey =
      action === "send" ? sendPayloadKey(body?.["message"], body?.["attachments"]) : null;
    const sendToken = Symbol("send");
    if (sendKey !== null) {
      const uncertain = uncertainSendsRef.current;
      if (
        activeSendRef.current ||
        (uncertain && uncertain.instanceId === actionInstance && uncertain.keys.has(sendKey))
      )
        return false;
      activeSendRef.current = sendToken;
    }
    let receivedResponse = false;
    let owner: LifecycleIntent | null = null;
    if (action !== "send") {
      if (
        action === "kill" &&
        !options.skipKillConfirm &&
        !window.confirm(killConfirmText(sessionId))
      )
        return false;
      if (consumer.pending(sessionId)) return false;
      if (!consumer.instanceId) {
        const read = consumer.beginRead();
        const requestedSessionId = sessionId;
        try {
          const response = await fetch("/api/runtime/info", { cache: "no-store" });
          if (!response.ok)
            throw new Error(await readApiErrorMessage(response, "Failed to load runtime info"));
          const info = (await response.json()) as { lifecycleInstanceId?: string };
          if (
            currentSessionIdRef.current !== requestedSessionId ||
            consumer !== lifecycleRef.current ||
            !info.lifecycleInstanceId ||
            !consumer.accept(info.lifecycleInstanceId, [], read)
          )
            return false;
          await loadSession();
        } catch (baselineError) {
          if (
            currentSessionIdRef.current === requestedSessionId &&
            consumer === lifecycleRef.current &&
            read.generation === consumer.generation
          ) {
            showErrorToast(errorMessage(baselineError, "Failed to load runtime info"));
          }
          return false;
        }
      }
      const raw = rawSessionRef.current;
      if (!raw || consumer !== lifecycleRef.current) return false;
      owner = consumer.reserve([raw], action);
      if (!owner) return false;
      lifecycleActionRef.current = owner;
      loadRequestIdRef.current += 1;
      publishLifecycleSession(raw);
    }
    const isSameSendContext = () =>
      currentSessionIdRef.current === sessionId &&
      consumer === lifecycleRef.current &&
      consumer.generation === actionGeneration &&
      consumer.instanceId === actionInstance;
    const isCurrentSendOwner = () => activeSendRef.current === sendToken && isSameSendContext();
    const isCurrentAction = () =>
      currentSessionIdRef.current === sessionId &&
      (action !== "send" ||
        (isCurrentSendOwner() &&
          (body?.["wakeIfStopped"] === true ||
            rawSessionRef.current?.lifecycle.revision === actionRevision))) &&
      (!owner ||
        (consumer === lifecycleRef.current &&
          consumer.isCurrent(owner) &&
          lifecycleActionRef.current === owner));
    const reportUncertainSend = async () => {
      if (sendKey === null || !isCurrentSendOwner()) return;
      const previous = uncertainSendsRef.current;
      const uncertain = {
        instanceId: actionInstance,
        keys: new Set(previous && previous.instanceId === actionInstance ? previous.keys : []).add(
          sendKey,
        ),
      };
      uncertainSendsRef.current = uncertain;
      setUncertainSends(uncertain);
      if (body?.["forceQuota"] === true)
        setQuotaOverride((current) => (current === quotaOverride ? null : current));
      showErrorToast("Delivery unconfirmed. Check the session before sending this message again.");
      if (isCurrentAction()) await loadSession();
    };

    setBusyAction(action === "restore" && body?.restart === true ? "restart" : action);
    try {
      const requestBody =
        owner && daemonOperation ? { ...body, operationId: owner.operationId } : body;
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/${action}`, {
        method: "POST",
        headers: requestBody ? { "content-type": "application/json" } : undefined,
        body: requestBody ? JSON.stringify(requestBody) : undefined,
      });
      if (!(action === "send" ? isCurrentSendOwner() : isCurrentAction())) return false;
      const payload = await readResponsePayload(response);
      receivedResponse = true;
      const sendOutcome =
        action === "send"
          ? (readSendOutcome(payload) ??
            (!response.ok && response.status >= 500 ? { kind: "unknown" as const } : undefined))
          : undefined;
      if (sendOutcome?.kind === "unknown") {
        await reportUncertainSend();
        return false;
      }
      if (!isCurrentAction()) return false;
      if (!response.ok && !sendOutcome) {
        if (
          (action === "complete" || action === "kill") &&
          isOpenPrActionRequiredPayload(payload)
        ) {
          if (!owner) return false;
          setPrCheckUnavailable(null);
          setOpenPrAction({ action, body, payload, identity, owner });
          return false;
        }
        if (
          (action === "complete" || action === "kill") &&
          isGithubPrCheckUnavailablePayload(payload)
        ) {
          if (!owner) return false;
          setOpenPrAction(null);
          setPrCheckUnavailable({ action, body, payload, identity, owner });
          return false;
        }
        if (
          (action === "send" || action === "restore" || action === "reopen") &&
          isQuotaBlockedPayload(payload)
        ) {
          setQuotaOverride({
            action,
            body,
            payload,
            consumer,
            instanceId: consumer.instanceId,
            ...(action === "send" ? { draftGeneration: submittedDraftGeneration } : {}),
          });
          return false;
        }
        if (action === "restore" && isSessionNotRestorablePayload(payload)) {
          if (session) actionDialogs.openRecover(session, payload);
          setError(null);
          return false;
        }
        throw new Error(responseErrorMessage(payload, `Failed to ${actionLabel} session`));
      }
      if (!response.ok && sendOutcome)
        showErrorToast(
          "Message accepted; status refresh failed. Check the session for confirmation.",
        );
      if (
        owner &&
        payload !== null &&
        typeof payload === "object" &&
        "id" in payload &&
        payload.id === sessionId
      ) {
        const accepted = consumer.acceptMutation(payload as SpurSessionView, owner);
        if (accepted) publishLifecycleSession(accepted);
      }
      if (action === "send") {
        const submittedMessage =
          body && typeof body["message"] === "string" ? body["message"].trim() : "";
        if (submittedMessage) {
          messageHistory.saveEntry(submittedMessage);
        }
        if (draftGeneration.current === submittedDraftGeneration) {
          if (body?.["wakeIfStopped"] === true) {
            setAdmittedDraft({ sessionId, generation: submittedDraftGeneration });
            const clearColdDraft = async () => {
              let pending: Promise<void>;
              do {
                pending = pendingAttachmentAdds.current;
                await pending;
                if (!isSameSendContext() || draftGeneration.current !== submittedDraftGeneration)
                  return;
              } while (pending !== pendingAttachmentAdds.current);
              setMessage("");
            };
            void clearColdDraft();
          } else {
            setMessage("");
            if (attachmentsRef.current.length) editAttachments([]);
          }
        }
        // A 200 Send now the agent never acked: typed, not confirmed; the
        // banner holds further sends until the agent shows activity.
        if (
          (sendOutcome?.kind === "sent" && sendOutcome.confirmed !== true) ||
          (!sendOutcome &&
            payload !== null &&
            typeof payload === "object" &&
            typeof (payload as { submitUnconfirmedAt?: unknown }).submitUnconfirmedAt === "string")
        ) {
          showErrorToast("Sent, agent hasn't confirmed yet");
        }
        showQueuedAheadToast(payload);
      }
      if (!owner) await loadSession();
      else if (!daemonOperation) consumer.hold(owner);
      return true;
    } catch (actionError) {
      if (action === "send" && !receivedResponse) {
        await reportUncertainSend();
        return false;
      }
      if (!isCurrentAction()) return false;
      showErrorToast(errorMessage(actionError, `Failed to ${actionLabel} session`));
      // The server may have already moved (e.g. reopen's rollback flips the
      // record back to completed on a failed restore) — refetch so the page
      // never shows a stale view after a failed action.
      if (!owner) await loadSession();
      return false;
    } finally {
      if (action === "send" && activeSendRef.current === sendToken) {
        activeSendRef.current = null;
        setBusyAction((current) => (current === "send" ? null : current));
      }
      if (action === "complete" && body?.scope === "desk")
        void queryClient.invalidateQueries({ queryKey: ["sessions"] });
      if (isCurrentAction()) {
        if (owner) {
          lifecycleReconcileRef.current = owner;
          await loadSession();
          if (isCurrentAction() && rawSessionRef.current)
            publishLifecycleSession(rawSessionRef.current);
        }
        if (isCurrentAction()) setBusyAction(null);
      }
    }
  };

  // Content-keyed, same as the daemon: the row's exact message text travels
  // in the body, not an index — the server has no index to resolve.
  const handleQueueAction = async (action: "remove" | "flush", message: string, index: number) => {
    setBusyAction(`queue:${action}:${index}`);
    try {
      const response = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/queue/${action}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message }),
        },
      );
      const payload = await readResponsePayload(response);
      if (!response.ok) {
        throw new Error(responseErrorMessage(payload, `Failed to ${action} queued message`));
      }
      showQueuedAheadToast(payload);
      await loadSession();
    } catch (queueError) {
      showErrorToast(errorMessage(queueError, `Failed to ${action} queued message`));
    } finally {
      setBusyAction(null);
    }
  };

  const currentClose = (dialog: { identity: string; owner: LifecycleIntent }) =>
    dialog.identity === identity &&
    currentSessionIdRef.current === sessionId &&
    lifecycleRef.current.isCurrent(dialog.owner);

  const handleOpenPrAction = async (prAction: OpenPrAction) => {
    if (!openPrAction || !currentClose(openPrAction)) return;
    const dialog = openPrAction;
    const body = {
      ...(dialog.body ?? {}),
      prAction,
    };
    const pending = handleAction(dialog.action, body, { skipKillConfirm: true });
    if (prAction === "leave_open") {
      setOpenPrAction((current) => (current === dialog ? null : current));
      actionDialogs.closeRecover();
    }
    const completed = await pending;
    if (completed) {
      setOpenPrAction((current) => (current === dialog ? null : current));
      actionDialogs.closeRecover();
    }
  };

  const handlePrCheckSkip = async () => {
    if (!prCheckUnavailable || !currentClose(prCheckUnavailable)) return;
    const body = {
      ...(prCheckUnavailable.body ?? {}),
      skipPrCheck: true,
    };
    const done = await handleAction(prCheckUnavailable.action, body, { skipKillConfirm: true });
    if (done) {
      setPrCheckUnavailable(null);
    }
  };

  const handleQuotaOverride = async () => {
    if (!quotaOverride || !isQuotaOverrideCurrent()) return;
    const done = await handleAction(
      quotaOverride.action,
      { ...(quotaOverride.body ?? {}), forceQuota: true },
      {
        skipKillConfirm: true,
        ...(quotaOverride.draftGeneration !== undefined
          ? { submittedDraftGeneration: quotaOverride.draftGeneration }
          : {}),
      },
    );
    if (done) setQuotaOverride((current) => (current === quotaOverride ? null : current));
  };

  const handlePrCheckRetry = async () => {
    if (!prCheckUnavailable || !currentClose(prCheckUnavailable)) return;
    const done = await handleAction(prCheckUnavailable.action, prCheckUnavailable.body, {
      skipKillConfirm: true,
    });
    if (done) {
      setPrCheckUnavailable(null);
    }
  };

  const actionDialogs = useSessionActionDialogs({
    resolve: (id) => (session?.id === id ? session : null),
    showErrorToast,
    onCreated: (created) => router.push(buildSessionPath(created.id, projectId)),
    onUpdated: (row) => {
      const accepted = lifecycleRef.current.acceptUpdate(row);
      if (accepted && accepted.id === currentSessionIdRef.current)
        publishLifecycleSession(accepted);
    },
    onForceKill: () => handleAction("kill", { force: true }, { skipKillConfirm: true }),
    pageBusy: busyAction !== null,
    deskTitle: "Spawn agent",
    deskErrorDismissInk: phone ? undefined : "primary",
    onBusyChange: setBusyAction,
  });

  const handleSidecarAction = async (
    sidecarName: string,
    action: "start" | "stop",
    clearPort?: number,
  ) => {
    const generation = session?.lifecycle?.instanceId;
    const key = JSON.stringify([sessionId, generation, sidecarName]);
    const owner = lifecycleRef.current;
    if (pendingSidecarsRef.current.get(key)?.owner === owner) return;
    const label = `sidecar:${action}:${sidecarName}`;
    pendingSidecarsRef.current.set(key, { owner, generation, name: sidecarName, label });
    setPendingSidecars((current) => new Set(current).add(sidecarName));
    const currentOwner = () =>
      lifecycleRef.current === owner &&
      owner.instanceId === generation &&
      currentSessionIdRef.current === sessionId &&
      sessionRef.current?.lifecycle?.instanceId === generation;
    setBusyAction(label);
    try {
      const init: RequestInit =
        clearPort === undefined
          ? { method: "POST" }
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ clearPort }),
            };
      const response = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/sidecars/${encodeURIComponent(sidecarName)}/${action}`,
        init,
      );
      if (!currentOwner()) return;
      if (!response.ok) {
        if (action === "start" && response.status === 409) {
          const conflict = await readSidecarPortConflict(response.clone());
          if (!currentOwner()) return;
          if (conflict) {
            setSidecarPortConflict(conflict);
            // Never default onto a clearable:false candidate — it renders
            // disabled in the dropdown, and submitting it is a silent
            // repeat 409 (a port already claimed by a sibling portId in the
            // same attempt never enters the clear path).
            setSelectedClearPort(
              conflict.candidates.find((candidate) => candidate.clearable !== false)?.port ?? null,
            );
            return;
          }
        }
        throw new Error(
          await readApiErrorMessage(response, `Failed to ${action} sidecar ${sidecarName}`),
        );
      }
      const payload = (await response.json()) as SpurSessionView & Partial<SpurSidecarStopResponse>;
      if (!currentOwner()) return;
      const accepted = lifecycleRef.current.acceptUpdate(payload);
      if (accepted && accepted.id === currentSessionIdRef.current)
        publishLifecycleSession(accepted);
      setSidecarPortConflict(null);
      setSelectedClearPort(null);
      if (action === "stop" && payload.sidecarStop?.outcome === "partial") {
        const { survivors, unverifiedPorts = [] } = payload.sidecarStop;
        showErrorToast(
          survivors.length === 0 && unverifiedPorts.length > 0
            ? `Stopped sidecar ${sidecarName}, but port(s) ${unverifiedPorts.join(",")} could not be confirmed clear. Run \`spur sidecar sweep\`.`
            : `Stopped sidecar ${sidecarName}, but ${survivors.length} process(es) survived. Run \`spur sidecar sweep\`.`,
        );
      }
    } catch (sidecarError) {
      if (currentOwner()) {
        showErrorToast(errorMessage(sidecarError, `Failed to ${action} sidecar ${sidecarName}`));
      }
    } finally {
      if (pendingSidecarsRef.current.get(key)?.owner === owner)
        pendingSidecarsRef.current.delete(key);
      if (currentOwner()) {
        setPendingSidecars((current) => {
          const next = new Set(current);
          next.delete(sidecarName);
          return next;
        });
        const remaining = Array.from(pendingSidecarsRef.current.values()).find(
          (pending) => pending.owner === owner,
        );
        setBusyAction((current) => (current === label ? (remaining?.label ?? null) : current));
      }
    }
  };

  const openLogs = async (retry = false) => {
    const requestId = ++logsRequestId.current;
    setLogsOpen(true);
    if (retry) {
      setLogsRetrying(true);
    } else {
      setLogEntries([]);
      setLogsError(null);
    }
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/logs`, {
        cache: "no-store",
      });
      if (res.status === 404 || res.status === 502) {
        const message = await readApiErrorMessage(res, "Failed to load logs");
        if (requestId !== logsRequestId.current) return;
        setLogEntries([]);
        setLogsError({ status: res.status, message });
        return;
      }
      if (!res.ok) return;
      const data: unknown = await res.json();
      if (requestId === logsRequestId.current && Array.isArray(data)) {
        setLogEntries(data as LogEntry[]);
        setLogsError(null);
      }
    } catch {
      // Non-critical.
    } finally {
      if (requestId === logsRequestId.current) setLogsRetrying(false);
    }
  };

  const addFiles = (files: FileList | File[] | null) => {
    if (!files?.length) return;
    const selected = Array.from(files);
    const owner = lifecycleRef.current;
    const isCurrentOwner = () =>
      currentSessionIdRef.current === sessionId && lifecycleRef.current === owner;
    pendingAttachmentAdds.current = pendingAttachmentAdds.current
      .then(async () => {
        if (!isCurrentOwner()) return;
        const entries = await fileAttachmentsFromFiles(selected);
        if (!isCurrentOwner()) return;
        const result = mergeAttachmentsWithinLimit(attachmentsRef.current, entries);
        if (result.rejectedMessage) showErrorToast(result.rejectedMessage);
        else editAttachments(result.attachments);
      })
      .catch(() => {});
  };

  const coldComposer = session?.coldPromptAvailable === true && !isTerminalSession(session);
  const alreadyAdmittedDraft =
    admittedDraft?.sessionId === sessionId && admittedDraft.generation === draftGeneration.current;
  const invalidColdDraft =
    coldComposer && (attachments.length > 0 || message.trimStart().startsWith("/"));
  const doSend = async (options?: { queue?: boolean; interrupt?: boolean }) => {
    const trimmed = message.trim();
    if (
      busyAction !== null ||
      sendConfirmationPending ||
      alreadyAdmittedDraft ||
      invalidColdDraft ||
      (!trimmed && attachments.length === 0)
    )
      return;
    if (sendingRef.current) return;
    const sendAttempt = Symbol("send-attempt");
    sendingRef.current = sendAttempt;
    setAnswerConflict(false);
    try {
      // A pending question takes the text as its answer. On 409 (answered or
      // changed meanwhile) the text stays in the composer and nothing is sent.
      const request = session?.request;
      if (session && request?.kind === "question" && attachments.length === 0) {
        if (requestAnswers.consumed(session))
          throw new Error("Answer already submitted. Refresh to check its status.");
        setBusyAction("send");
        let response: Response | undefined;
        try {
          response = await postRequestAnswer(session, {
            requestId: request.id,
            questionIndex: request.current,
            text: trimmed,
          });
        } finally {
          setBusyAction(null);
        }
        if (!response) {
          // A newer read confirmed the index, not necessarily this submitted text.
          setAnswerConflict(true);
          await loadSession();
          return;
        }
        if (response.ok) {
          messageHistory.saveEntry(trimmed);
          setMessage("");
          if (request.current === request.questions.length - 1)
            setAnswersSent(request.questions.length);
          await loadSession();
          return;
        }
        if (response.status === 409) {
          setAnswerConflict(true);
          await loadSession();
          return;
        }
        throw new Error(await readApiErrorMessage(response, "Failed to send answer"));
      }
      const encoded = encodeFileAttachments(attachments);
      assertAttachmentsWithinLimit(encoded);
      const body: Record<string, unknown> = { message: trimmed };
      if (encoded.length > 0) body.attachments = encoded;
      if (coldComposer) {
        body.queue = true;
        body.wakeIfStopped = true;
      } else {
        if (options?.queue !== undefined) body.queue = options.queue;
        if (options?.interrupt !== undefined) body.interrupt = options.interrupt;
      }
      await handleAction("send", body);
    } catch (sendError) {
      showErrorToast(errorMessage(sendError, "Failed to send session message"));
    } finally {
      if (sendingRef.current === sendAttempt) sendingRef.current = null;
    }
  };

  const title = useMemo(
    () => (session ? getSessionTitle(session) : sessionId),
    [session, sessionId],
  );

  useEffect(() => {
    if (session || error) {
      document.title = title;
    }
  }, [error, session, title]);

  const openTitleEditor = useCallback(
    (returnFocus?: () => void) => {
      if (!session) return;
      titleReturnFocusRef.current = returnFocus ?? null;
      // Always prefill with the title currently shown in the <h1> — the
      // derived/fallback string when the session has no stored title, not an
      // empty input.
      setTitleDraft(title);
      setTitleEditing(true);
    },
    [session, title],
  );
  const closeTitleEditor = useCallback(() => {
    const returnFocus = titleReturnFocusRef.current;
    titleReturnFocusRef.current = null;
    setTitleEditing(false);
    returnFocus?.();
  }, []);
  const updateManualTitle = useCallback(
    async (nextTitle: string | null) => {
      if (!session || titleSaving) return;
      setTitleSaving(true);
      try {
        const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/title`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: nextTitle }),
        });
        if (!response.ok) {
          throw new Error(await readApiErrorMessage(response, "Failed to update title"));
        }
        const payload = (await response.json()) as SpurUpdateSessionSlotsResponse;
        const accepted = lifecycleRef.current.acceptUpdate(payload);
        if (accepted && accepted.id === currentSessionIdRef.current)
          publishLifecycleSession(accepted);
        titleReturnFocusRef.current = null;
        setTitleEditing(false);
        setTitleDraft("");
      } catch (titleError) {
        showErrorToast(errorMessage(titleError, "Failed to update title"));
      } finally {
        setTitleSaving(false);
      }
    },
    [session, sessionId, titleSaving, showErrorToast, publishLifecycleSession],
  );
  const saveTitleDraft = useCallback(() => {
    const trimmed = titleDraft.trim();
    void updateManualTitle(trimmed.length > 0 ? trimmed : null);
  }, [titleDraft, updateManualTitle]);
  const displayState = useMemo(() => {
    if (!session) return undefined;
    if (session.status === "budget_limited") return "budget_limited";
    if (session.state === "error" || session.state === "killed" || session.state === "stopped") {
      return session.state;
    }
    if (session.agent === "claude" && conversation?.state === "working") return "working";
    return session.state;
  }, [conversation?.state, session]);

  const sessionStarting =
    session?.status === "spawning" ||
    session?.lifecyclePending === "restore" ||
    session?.lifecyclePending === "reopen";
  // The daemon refuses every immediate send (409) while the last prompt is
  // unconfirmed; Queue stays, and PendingLaunchBanner submits the prompt.
  const inputConfirmationUnknown = session !== null && isInputConfirmationUnknown(session);
  const launchPending = inputConfirmationUnknown || Boolean(session?.submitUnconfirmedAt);
  const sendNowBlocked =
    sessionStarting || launchPending || coldComposer || session?.queuedMessages.coldInputPending;
  const hasSession = Boolean(session);
  const faviconLinkRef = useRef<HTMLLinkElement | null>(null);

  useEffect(() => {
    if (!hasSession) return undefined;
    const link = document.createElement("link");
    link.rel = "icon";
    link.type = "image/svg+xml";
    document.head.appendChild(link);
    faviconLinkRef.current = link;
    return () => {
      link.remove();
      faviconLinkRef.current = null;
    };
  }, [hasSession]);

  useEffect(() => {
    const link = faviconLinkRef.current;
    if (!link || displayState === undefined) return;
    const { colorVar } = resolveActivityStatus(displayState);
    const varName = colorVar.slice(4, -1);
    const hex = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
    link.href = buildStatusFaviconHref(hex || "#ffffff");
  }, [displayState]);

  const wakeSummary = session ? getWakeSummary(session) : null;
  const wakeDueAt = wakeSummary?.dueAt;
  const [wakeNowMs, setWakeNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!wakeDueAt) return undefined;
    const timer = window.setInterval(() => setWakeNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [wakeDueAt]);
  const wakeCountdown = wakeSummary ? formatWakeCountdown(wakeSummary.dueAt, wakeNowMs) : null;
  const requestedTerminalSessionId = useMemo(
    () => getTerminalQuerySessionId(new URLSearchParams(locationSearch)),
    [locationSearch],
  );
  const allArtifacts = genericArtifacts;
  const agentArtifacts = useMemo(
    () =>
      genericArtifacts.filter(
        (artifact) => artifact.origin !== "automatic" && artifact.addedByUser !== true,
      ),
    [genericArtifacts],
  );
  const attachedArtifacts = useMemo(
    () =>
      genericArtifacts.filter(
        (artifact) => artifact.origin !== "automatic" && artifact.addedByUser === true,
      ),
    [genericArtifacts],
  );
  const systemArtifacts = useMemo(
    () => genericArtifacts.filter((artifact) => artifact.origin === "automatic"),
    [genericArtifacts],
  );
  const visibleArtifacts = useMemo(
    () =>
      artifactCategory === "attached"
        ? attachedArtifacts
        : artifactCategory === "system"
          ? systemArtifacts
          : agentArtifacts,
    [artifactCategory, agentArtifacts, attachedArtifacts, systemArtifacts],
  );
  const visibleArtifactIds = useMemo(
    () => new Set(visibleArtifacts.map((artifact) => artifact.id)),
    [visibleArtifacts],
  );
  const formatOptions = useMemo(() => artifactFormatOptions(visibleArtifacts), [visibleArtifacts]);
  const activeArtifactFormat =
    formatOptions.length > 1 && formatOptions.some((option) => option.extension === artifactFormat)
      ? artifactFormat
      : null;
  const filteredArtifacts = useMemo(
    () =>
      activeArtifactFormat === null
        ? visibleArtifacts
        : visibleArtifacts.filter(
            (artifact) => artifactExtension(artifact.name) === activeArtifactFormat,
          ),
    [visibleArtifacts, activeArtifactFormat],
  );
  // Viewer navigation steps over exactly what the panel renders: the active
  // category and format filter, in list mode also in the list's sort order.
  const listSortedArtifacts = useMemo(
    () => sortArtifacts(filteredArtifacts, artifactListSort),
    [filteredArtifacts, artifactListSort],
  );
  const artifactNavigationOrder =
    artifactViewMode === "list" ? listSortedArtifacts : filteredArtifacts;
  const selectedArtifactIndex = selectedArtifactId
    ? artifactNavigationOrder.findIndex((artifact) => artifact.id === selectedArtifactId)
    : -1;
  // The open artifact may sit outside the filtered list (the viewer stays open
  // across category and format changes); it then has no prev/next neighbours.
  const selectedArtifact = selectedArtifactId
    ? (allArtifacts.find((artifact) => artifact.id === selectedArtifactId) ?? null)
    : null;
  const selectedArtifactHref =
    session && selectedArtifact ? artifactUrl(session.id, selectedArtifact.id) : null;
  const canSelectPreviousArtifact = selectedArtifactIndex > 0;
  const canSelectNextArtifact =
    selectedArtifactIndex >= 0 && selectedArtifactIndex < artifactNavigationOrder.length - 1;
  const selectArtifactOffset = useCallback(
    (offset: -1 | 1) => {
      setSelectedArtifactId((currentId) => {
        const currentIndex = artifactNavigationOrder.findIndex(
          (artifact) => artifact.id === currentId,
        );
        if (currentIndex < 0) return currentId;
        return artifactNavigationOrder[currentIndex + offset]?.id ?? currentId;
      });
    },
    [artifactNavigationOrder],
  );
  const selectPreviousArtifact = useCallback(
    () => selectArtifactOffset(-1),
    [selectArtifactOffset],
  );
  const selectNextArtifact = useCallback(() => selectArtifactOffset(1), [selectArtifactOffset]);
  const { surfacedLinks, visibleLinks: additionalLinks } = splitSessionLinks(session?.links ?? []);
  const visibleLinks = phone ? [] : additionalLinks;
  const workspaceAccessItems = session?.workspaceAccess?.items ?? [];

  useEffect(() => {
    if (!selectedArtifactId || !session) return;
    if (!allArtifacts.some((artifact) => artifact.id === selectedArtifactId)) {
      setSelectedArtifactId(null);
    }
  }, [allArtifacts, selectedArtifactId, session]);

  useEffect(() => {
    if (!selectedArtifactId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSelectedArtifactId(null);
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        selectPreviousArtifact();
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        selectNextArtifact();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectNextArtifact, selectPreviousArtifact, selectedArtifactId]);

  useEffect(() => {
    const activeCount =
      artifactCategory === "attached"
        ? attachedArtifacts.length
        : artifactCategory === "system"
          ? systemArtifacts.length
          : agentArtifacts.length;
    if (activeCount === 0) {
      setArtifactCategory(
        phone && !agentArtifacts.length
          ? attachedArtifacts.length
            ? "attached"
            : systemArtifacts.length
              ? "system"
              : "agent"
          : "agent",
      );
    }
  }, [
    phone,
    artifactCategory,
    agentArtifacts.length,
    attachedArtifacts.length,
    systemArtifacts.length,
  ]);

  // The list's sort used to reset via `key={artifactCategory}` remounting
  // ArtifactList's own local state. Lifting that state up here means the
  // remount no longer resets it, so reset it explicitly on category change.
  // The format filter resets with it.
  useEffect(() => {
    setArtifactListSort(DEFAULT_ARTIFACT_SORT);
    setArtifactFormat(null);
  }, [artifactCategory]);

  // Clear a stored format the derived value already ignores (ext gone, or
  // fewer than 2 extensions) so it cannot resurrect on a later poll.
  useEffect(() => {
    if (artifactFormat !== null && activeArtifactFormat === null) {
      setArtifactFormat(null);
    }
  }, [artifactFormat, activeArtifactFormat]);

  const canAttach =
    session && session.runtimeAlive && !isTerminalSession(session) && Boolean(session.tmuxSession);
  const isSessionTerminal = Boolean(
    session &&
    (requestedTerminalSessionId === session.id ||
      (requestedTerminalSessionId !== null &&
        requestedTerminalSessionId.startsWith(`${session.id}--`)) ||
      (requestedTerminalSessionId !== null &&
        session.sidecars.some((sc) => sc.tmuxSession === requestedTerminalSessionId))),
  );
  const terminalOpen = Boolean(canAttach && isSessionTerminal);
  const mainTerminalOpen = terminalOpen && requestedTerminalSessionId === session?.id;
  const sidecarTerminalOpen = terminalOpen && !mainTerminalOpen;
  const activePane = mainTerminalOpen ? "terminal" : (expandedPane ?? pane);
  const terminalIdentity = session?.tmuxSession
    ? JSON.stringify([session.id, session.lifecycle?.instanceId, session.tmuxSession])
    : null;
  const terminalAsk = Boolean(
    askSource &&
    askSource !== "chat" &&
    canAttach &&
    activePane === "terminal" &&
    !sidecarTerminalOpen &&
    askSource.terminal === terminalIdentity &&
    askSource.fullscreen === mainTerminalOpen,
  );
  const phoneTerminal = phone && (mainTerminalOpen || terminalAsk);
  const visiblePane = phone && !phoneTerminal ? phonePane : activePane;
  const terminalVisible = visiblePane === "terminal" && !sidecarTerminalOpen;
  const askOpen = askSource === "chat" || terminalAsk;
  useEffect(() => {
    if (askSource && !askOpen) setAskSource(null);
  }, [askSource, askOpen]);
  const covered = Boolean(
    selectedArtifact || sidecarTerminalOpen || sidecarPortConflict || askOpen || quotaOverride,
  );
  useSessionPaneFocus(
    paneRef,
    phoneTerminal || Boolean(phonePane),
    covered,
    phoneTerminal ? "terminal" : contextOpener.current,
    phoneTerminal ? undefined : closePhoneView,
  );
  useEffect(() => {
    if (
      (sidecarsOpen && !session?.sidecars.length) ||
      (phonePane === "widgets" && !hasWidgets) ||
      (phonePane === "artifacts" && !genericArtifacts.length && !session?.artifactsTruncated)
    )
      closePhoneView();
  }, [
    phonePane,
    sidecarsOpen,
    session?.sidecars.length,
    hasWidgets,
    genericArtifacts.length,
    session?.artifactsTruncated,
    closePhoneView,
  ]);
  const fullscreen = mainTerminalOpen || (!phone && expandedPane !== null);
  const fluidInlinePane = Boolean(session) && !phone && !fullscreen && activePane !== "artifacts";
  const paneId = `session-${sessionId}-view`;

  useEffect(() => {
    if (phone || !canAttach || !terminalIdentity) {
      setTerminalOpenedFor(null);
      if (phone) setExpandedPane(null);
    } else if (activePane === "terminal") {
      setTerminalOpenedFor(terminalIdentity);
    }
  }, [activePane, canAttach, phone, terminalIdentity]);

  useEffect(() => {
    if (!fullscreen || phone) return;
    const previousOverflow = document.body.style.overflow;
    const previousFocus = document.activeElement;
    document.body.style.overflow = "hidden";
    exitFullscreenRef.current?.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      if (
        previousFocus instanceof HTMLElement &&
        previousFocus !== document.body &&
        previousFocus !== document.documentElement &&
        previousFocus.isConnected &&
        previousFocus.getClientRects().length
      ) {
        previousFocus.focus();
      } else {
        fullscreenButtonRef.current?.focus();
      }
    };
  }, [fullscreen, phone]);

  useEffect(() => {
    if (!requestedTerminalSessionId || !session || typeof window === "undefined") return;
    if (isSessionTerminal && canAttach) return;

    const query = withTerminalQuery(window.location.search, null);
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${query}${window.location.hash}`,
    );
    setLocationSearch(window.location.search);
  }, [canAttach, isSessionTerminal, requestedTerminalSessionId, session]);

  const syncTerminalFilter = (terminalSessionId: string | null) => {
    if (typeof window === "undefined") return;
    const query = withTerminalQuery(window.location.search, terminalSessionId);
    if (query === window.location.search) return;
    window.history.pushState(
      null,
      "",
      `${window.location.pathname}${query}${window.location.hash}`,
    );
    setLocationSearch(window.location.search);
  };

  const closeFullscreen = () => {
    if (mainTerminalOpen) syncTerminalFilter(null);
    else setExpandedPane(null);
  };

  const revealServices = () => {
    if (phone) {
      openPhoneView("runtime", document.querySelector('a[href="#session-services"]'));
    } else setPane("chat");
    window.requestAnimationFrame(() => {
      const section = document.getElementById("session-services");
      section?.scrollIntoView({ block: "nearest" });
      section?.focus();
    });
  };

  const copyLabeledValue = useCallback(
    async (label: string, value: string) => {
      try {
        await copyTextToClipboard(value);
        showSuccessToast(`${label} copied`, value.length > 96 ? `${value.slice(0, 96)}...` : value);
      } catch (copyError) {
        showErrorToast(
          `Couldn't copy ${label}`,
          errorMessage(copyError, "Clipboard is unavailable."),
        );
      }
    },
    [showErrorToast, showSuccessToast],
  );

  // Same clearable:false skip as the 409 handler that sets selectedClearPort
  // (readSidecarPortConflict's caller): if selectedClearPort is null (every
  // candidate was clearable:false, so the handler set null), this fallback
  // must not silently re-enable Clear/Retry onto a disabled option.
  const conflictClearPort =
    selectedClearPort ??
    sidecarPortConflict?.candidates.find((candidate) => candidate.clearable !== false)?.port ??
    null;
  const isClearingConflictPort =
    sidecarPortConflict !== null &&
    busyAction === `sidecar:start:${sidecarPortConflict.sidecarName}`;
  const tokenBudgetBlocked = session ? isTokenBudgetBlocked(session) : false;
  const branch = session?.branch;
  const copyBranch = (value: string) => void copyLabeledValue("Branch", value);
  const counts = todo.projection?.counts;
  const emptyDraft = !message.trim() && attachments.length === 0;
  const sendDisabled =
    sendConfirmationPending || alreadyAdmittedDraft || busyAction !== null || emptyDraft;
  const phoneAction =
    "relative h-8 min-w-11 justify-center border px-2 after:absolute after:inset-x-0 after:-inset-y-[7px]";
  const messageActions = (
    <div className={cn("flex flex-nowrap items-center justify-end", !phone && "gap-2")}>
      <SlashSuggestions
        buttonClassName={phone ? `${FOCUS_RING_CLASS} size-11 border-0` : undefined}
        endpoint={session ? `/api/sessions/${encodeURIComponent(sessionId)}/slash-commands` : null}
        onSelect={(entry) => insertTextAtCursor(messageRef.current, entry.insertText, editMessage)}
      />
      <InputHistoryButton
        anchorToViewport
        className={phone ? `${ICON_BUTTON_CLASS} size-11 border-0` : undefined}
        entries={messageHistory.entries}
        onSelect={editMessage}
      />
      <button
        aria-busy={busyAction === "send" || undefined}
        aria-label={busyAction === "send" ? "Queueing message" : undefined}
        type="button"
        disabled={invalidColdDraft || sendDisabled}
        onClick={() => void doSend({ queue: true })}
        className={cn(
          FOCUS_RING_CLASS,
          "inline-flex items-center gap-2 whitespace-nowrap border-[var(--color-border-strong)] py-1.5 font-bold uppercase text-[var(--color-text-primary)] transition hover:bg-[var(--color-hover-overlay)] disabled:opacity-50",
          phone ? phoneAction : "border px-3",
        )}
      >
        <BusyContent busy={busyAction === "send"}>Queue</BusyContent>
      </button>
      <button
        aria-busy={busyAction === "send" || undefined}
        aria-label={busyAction === "send" ? "Sending message" : phone ? "Send now" : undefined}
        type="button"
        disabled={sendNowBlocked || sendDisabled}
        onClick={() => void doSend({ queue: false, interrupt: true })}
        className={cn(
          FOCUS_RING_CLASS,
          "inline-flex items-center gap-2 whitespace-nowrap bg-[var(--color-accent)] py-1.5 font-bold uppercase text-[var(--color-text-inverse)] transition hover:bg-[var(--color-accent-hover)] disabled:opacity-50",
          phone ? cn(phoneAction, "ml-1.5 border-[var(--color-accent)]") : "px-3",
        )}
      >
        <BusyContent busy={busyAction === "send"}>
          <span>{phone ? "Send" : "Send now"}</span>
          {!phone ? (
            <span
              aria-hidden="true"
              className="ml-2 whitespace-nowrap font-mono text-label font-medium normal-case tracking-normal text-[var(--color-text-tertiary)]"
            >
              {PRIMARY_SUBMIT_HINT}
            </span>
          ) : null}
        </BusyContent>
      </button>
    </div>
  );
  const [wakeAnchor, setWakeAnchor] = useState<HTMLSpanElement | null>(null);
  const wake = wakeSummary ? <span className="contents" ref={setWakeAnchor} /> : null;

  const RuntimeFields = phone ? "div" : "details";
  const runningSidecarCount = session?.sidecars.filter((sidecar) => sidecar.alive).length ?? 0;
  const sidecars =
    session && session.sidecars.length > 0 ? (
      <SessionSidecarRows
        session={session}
        canAttach={Boolean(canAttach)}
        busyAction={busyAction}
        pendingSidecars={pendingSidecars}
        onTerminal={syncTerminalFilter}
        onAction={handleSidecarAction}
        phone={phone}
      />
    ) : null;
  const services =
    session && session.services.length > 0 ? (
      <section id="session-services" tabIndex={-1}>
        <h2 className="flex items-center gap-2 py-2 text-label font-bold uppercase tracking-caps text-[var(--color-text-tertiary)]">
          Services
          <div className="flex-1 border-t border-[var(--color-border-subtle)]" />
        </h2>
        {session.services.map((service) => (
          <div
            key={service.serviceId}
            className="data-row flex items-center justify-between gap-3 border-b border-[var(--color-border-subtle)] px-2 py-2"
          >
            <div className="min-w-0 [overflow-wrap:anywhere]">
              <span className="font-mono text-[var(--color-text-primary)]">
                {service.serviceId}
              </span>
              <span className="ml-2 text-[var(--color-text-tertiary)]">{service.command}</span>
            </div>
            <span className="text-[var(--color-text-secondary)]">
              {service.state}
              {typeof service.port === "number" ? ` :${service.port}` : ""}
            </span>
          </div>
        ))}
      </section>
    ) : null;

  const page = (
    <main
      ref={pageRef}
      data-session-page
      className={cn(
        "mx-auto flex min-h-dvh w-full flex-col px-2 py-4",
        session || !error
          ? styles.sessionPage
          : "max-w-[1500px] max-sm:min-h-[calc(100dvh-1.5rem)] sm:px-5 lg:px-6",
        !session && !error && "min-[744px]:min-h-[calc(100dvh-1.5rem)]",
        fluidInlinePane && styles.inlinePanePage,
      )}
    >
      {session ? (
        <>
          <div
            inert={fullscreen || (phone && Boolean(phoneView)) || sidecarTerminalOpen || undefined}
          >
            {wakeSummary ? (
              <WakeControls
                key={identity}
                anchor={wakeAnchor}
                inputFieldEdges={!phone}
                onRefresh={loadSession}
                onSessionUpdated={applySessionUpdate}
                session={session}
                showErrorToast={showErrorToast}
                showSuccessToast={showSuccessToast}
              />
            ) : null}
            <TagsContext.Provider value={tagsContextValue}>
              <SessionHeader
                activity={
                  isTerminalSession(session)
                    ? "closed"
                    : sessionStarting
                      ? "starting"
                      : (displayState ?? null)
                }
                busyAction={busyAction}
                copyIcon={<CopyIcon />}
                deskSpawning={actionDialogs.deskSpawning}
                key={session.id}
                links={phone ? [...surfacedLinks, ...additionalLinks] : surfacedLinks}
                moreIcon={<KebabIcon />}
                onAddAgent={(returnFocus) => actionDialogs.openDeskSpawn(session, returnFocus)}
                onComplete={() => handleAction("complete")}
                onCloseTask={async () => {
                  if (!window.confirm("Close this task and all agents in the same workspace?"))
                    return false;
                  return handleAction("complete", { scope: "desk" });
                }}
                onCopyBranch={copyBranch}
                onCopyId={() => void copyLabeledValue("Session id", session.id)}
                onHandoff={(returnFocus) => actionDialogs.openHandoff(session, returnFocus)}
                onKill={() => handleAction("kill", { force: true })}
                onLogs={() => void openLogs()}
                onPause={() => handleAction("pause")}
                onRename={openTitleEditor}
                onRespawn={() => actionDialogs.openRespawn(session)}
                onRestart={() => handleAction("restore", { restart: true })}
                onSwitchAccount={() => actionDialogs.openSwitchAuth(session)}
                terminalEligible={Boolean(canAttach)}
                onRestore={() =>
                  handleAction(
                    "restore",
                    tokenBudgetBlocked ? { overrideTokenBudget: true } : undefined,
                  )
                }
                onReopen={() => handleAction("reopen")}
                onRecover={() => actionDialogs.openRecover(session)}
                onAnswer={() => {
                  if (phone) {
                    openPhoneView("chat", document.querySelector('button[aria-label="Answer"]'));
                    if (isInlineQuestion(requestAnswers.authoritativeRequest(session))) {
                      window.requestAnimationFrame(() => inlineQuestionRef.current?.focus());
                    } else setAskSource("chat");
                    return;
                  }
                  setPane("chat");
                  setAskSource("chat");
                }}
                onServices={revealServices}
                onSidecarTerminal={syncTerminalFilter}
                onSidecarAction={handleSidecarAction}
                pendingSidecars={pendingSidecars}
                projectId={projectId}
                requestBusy={busyRequestAction !== null}
                session={session}
                title={title}
                wake={phone ? null : wake}
              />
            </TagsContext.Provider>
            {phone ? (
              <>
                <nav
                  aria-label="Agent"
                  className="flex shrink-0 items-center gap-1.5 border-b border-[var(--color-border-default)] px-3 text-meta"
                >
                  <div className="flex h-11 min-w-0 flex-1 items-center gap-1.5 overflow-x-auto [scrollbar-width:none]">
                    {wake}
                    {counts?.total ? (
                      <button
                        data-session-pane="task"
                        aria-label={`Task, ${todo.resolved} of ${counts.total} resolved, ${counts.held} held`}
                        type="button"
                        className={chipClass}
                        onClick={(event) => openPhoneView("task", event.currentTarget)}
                      >
                        <TodoIcon />
                        <b>
                          {todo.resolved}/{counts.total}
                        </b>
                        {counts.held ? (
                          <span className="text-[var(--color-status-attention)]">
                            Ⅱ {counts.held}
                          </span>
                        ) : null}
                      </button>
                    ) : null}
                    {sidecars ? (
                      <button
                        type="button"
                        aria-label={`Sidecars · ${session.sidecars.length}`}
                        aria-description={`${runningSidecarCount} running`}
                        aria-haspopup="dialog"
                        aria-expanded={sidecarsOpen}
                        className={chipClass}
                        onClick={(event) => openPhoneView("sidecars", event.currentTarget)}
                      >
                        <SidecarIcon
                          className={
                            runningSidecarCount > 0
                              ? "size-3.5 text-[var(--color-status-ready)]"
                              : undefined
                          }
                        />
                        <span className="max-[360px]:sr-only">Sidecars</span>
                        {session.sidecars.length}
                      </button>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    aria-label="Runtime"
                    className={chipClass}
                    onClick={(event) => openPhoneView("runtime", event.currentTarget)}
                  >
                    <IconInfo />
                  </button>
                </nav>
                <SessionPaneButtons
                  canAttach={Boolean(canAttach)}
                  needsInput={displayState === "needs_input"}
                  widgets={snippetPartition.owned.length}
                  artifacts={genericArtifacts.length}
                  artifactsTruncated={session.artifactsTruncated}
                  onOpen={(target, button) => {
                    if (target === "terminal") syncTerminalFilter(session.id);
                    else openPhoneView(target, button);
                  }}
                />
                <SessionTask
                  session={session}
                  todo={todo}
                  onOpen={(button) => openPhoneView("task", button)}
                  onCopy={copyLabeledValue}
                />
              </>
            ) : null}
          </div>
          {titleEditing ? (
            <TitleEditDialog
              draft={titleDraft}
              saving={titleSaving}
              onDraftChange={setTitleDraft}
              onSave={saveTitleDraft}
              onCancel={closeTitleEditor}
            />
          ) : null}
          {session.error ? (
            <div
              role="alert"
              className={`${styles.workspace} mt-3 border border-[var(--color-status-error-border)] bg-[var(--color-status-error-bg)] px-2.5 py-2 text-[var(--color-status-error)] ${HARD_WRAP_TEXT_CLASS}`}
            >
              {session.error}
            </div>
          ) : null}

          {/* Content */}
          <div
            data-session-workspace
            hidden={phone && !phonePane && !runtimeOpen && !phoneTerminal}
            className={cn(
              !phone && styles.workspace,
              !phone &&
                "mt-4 grid gap-4 [&>*]:min-w-0 lg:grid-cols-[minmax(0,1fr)_280px] lg:items-start",
              fluidInlinePane && styles.inlinePaneGrid,
            )}
          >
            <div
              hidden={phone && !phonePane && !phoneTerminal}
              inert={terminalAsk || ((phonePane || phoneTerminal) && covered) || undefined}
              aria-hidden={terminalAsk || ((phonePane || phoneTerminal) && covered) || undefined}
              aria-label={
                phonePane && !phoneTerminal
                  ? phoneTitles[phonePane]
                  : fullscreen
                    ? `${activePane === "terminal" ? "Terminal" : activePane} ${session.id}`
                    : undefined
              }
              aria-modal={Boolean(phonePane) || fullscreen || undefined}
              className={
                phoneTerminal || phonePane
                  ? PHONE_PANE_CLASS
                  : mainTerminalOpen
                    ? `${styles.fullscreenPane} ${styles.terminalFullscreenPane}`
                    : fullscreen
                      ? styles.fullscreenPane
                      : cn("order-2 min-w-0 lg:order-1", fluidInlinePane && styles.inlinePane)
              }
              ref={paneRef}
              role={fullscreen || phonePane ? "dialog" : undefined}
              onKeyDown={(event) => {
                if (phone || !fullscreen || !(event.target instanceof HTMLElement)) return;
                if (
                  event.target.closest(".xterm, iframe") ||
                  event.target.closest('dialog:modal, [role="dialog"]') !== event.currentTarget
                )
                  return;
                if (event.key === "Escape") {
                  const expandedDisclosure =
                    'button[aria-expanded="true"]:is([aria-haspopup="menu"], [aria-haspopup="dialog"], [aria-controls="terminal-links-panel"])';
                  if (
                    event.defaultPrevented ||
                    event.target.closest(`[role="menu"], ${expandedDisclosure}`) ||
                    (mainTerminalOpen &&
                      event.target.closest('[role="tabpanel"]')?.querySelector(expandedDisclosure))
                  ) {
                    return;
                  }
                  event.preventDefault();
                  closeFullscreen();
                }
                if (event.key === "Tab") {
                  const elements = focusableElements(event.currentTarget, {
                    includeFrames: activePane === "widgets",
                  });
                  const first = elements[0];
                  const last = elements.at(-1);
                  if (event.shiftKey && document.activeElement === first) {
                    event.preventDefault();
                    last?.focus();
                  } else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault();
                    first?.focus();
                  }
                }
              }}
            >
              {phonePane && !phoneTerminal ? (
                <SessionPaneBar
                  session={session}
                  title={phoneTitles[phonePane]}
                  onBack={closePhoneView}
                />
              ) : null}
              {visiblePane === "task" ? (
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <SessionTask
                    key={identity}
                    session={session}
                    todo={todo}
                    onCopy={copyLabeledValue}
                  />
                </div>
              ) : null}
              {!phone && !mainTerminalOpen ? (
                <div
                  className={
                    fullscreen ? `${styles.paneBar} ${styles.paneBarFullscreen}` : styles.paneBar
                  }
                >
                  {fullscreen ? (
                    <span className="mr-auto font-bold uppercase">{activePane}</span>
                  ) : (
                    <Segmented
                      idPrefix={paneId}
                      separatePanels
                      label="Session view"
                      role="tab"
                      size="session"
                      value={activePane}
                      onChange={setPane}
                      options={[
                        { value: "terminal", label: "Terminal", icon: <TerminalIcon /> },
                        { value: "chat", label: "Chat", icon: <ChatIcon className="size-3.5" /> },
                        {
                          value: "widgets",
                          label: "Widgets",
                          icon: <WidgetsIcon />,
                          count: snippetPartition.owned.length,
                        },
                        {
                          value: "artifacts",
                          label: "Artifacts",
                          icon: <ArtifactFileIcon className="size-3.5" />,
                          count: genericArtifacts.length,
                        },
                      ]}
                    />
                  )}
                  {fullscreen ? (
                    <IconCloseButton
                      label="Exit fullscreen"
                      onClick={closeFullscreen}
                      ref={exitFullscreenRef}
                    />
                  ) : (
                    <button
                      aria-label="Open pane fullscreen"
                      className={`${ICON_BUTTON_CLASS} ${styles.paneFullscreen} ml-auto size-11 sm:size-8`}
                      onClick={() => {
                        if (activePane === "terminal" && canAttach) syncTerminalFilter(session.id);
                        else setExpandedPane(activePane);
                      }}
                      ref={fullscreenButtonRef}
                      type="button"
                    >
                      <SessionHeaderIcon>
                        <path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5" />
                      </SessionHeaderIcon>
                    </button>
                  )}
                </div>
              ) : null}
              <div
                hidden={visiblePane !== "terminal"}
                role="tabpanel"
                id={segmentedPanelId(paneId, "terminal")}
                aria-label={fullscreen ? "Terminal" : undefined}
                aria-labelledby={fullscreen ? undefined : segmentedTabId(paneId, "terminal")}
                className={mainTerminalOpen ? "h-full min-h-0" : styles.terminalPane}
              >
                {canAttach &&
                terminalIdentity &&
                (mainTerminalOpen ||
                  terminalAsk ||
                  (!phone && terminalOpenedFor === terminalIdentity)) ? (
                  <DirectTerminal
                    key={terminalIdentity}
                    sessionId={session.tmuxSession!}
                    apiSessionId={session.id}
                    agent={session.agent}
                    model={session.model}
                    activity={session.state}
                    title={phone && title === session.id ? session.projectName : title}
                    phone={phone}
                    onClose={mainTerminalOpen ? closeFullscreen : undefined}
                    closeButtonRef={mainTerminalOpen ? exitFullscreenRef : undefined}
                    hideHeader={!mainTerminalOpen}
                    showConnectionStatusInToolbar={phone || !mainTerminalOpen}
                    visible={terminalVisible}
                    requestAction={terminalRequestAction(session, () =>
                      setAskSource({ terminal: terminalIdentity, fullscreen: mainTerminalOpen }),
                    )}
                    requestOpen={terminalAsk}
                    autoFocus={phone}
                    overlayContainer={overlayContainer}
                  />
                ) : (
                  <p className="p-4 text-[var(--color-text-secondary)]">
                    {canAttach
                      ? "Opening terminal"
                      : "Terminal unavailable. Use the session controls above."}
                  </p>
                )}
              </div>
              <div
                hidden={visiblePane !== "chat" && visiblePane !== "widgets"}
                role={phone || activePane === "widgets" ? undefined : "tabpanel"}
                id={segmentedPanelId(paneId, "chat")}
                aria-label={fullscreen ? "Chat" : undefined}
                aria-labelledby={
                  phone || fullscreen || activePane === "widgets"
                    ? undefined
                    : segmentedTabId(paneId, "chat")
                }
                className={visiblePane === "chat" ? styles.chatPane : styles.widgetsPane}
              >
                <div hidden={visiblePane !== "chat"} className={styles.chatTranscript}>
                  {/* Conversation dialog - all agents */}
                  <ConversationView
                    fillAvailableHeight
                    phone={phone}
                    visible={visiblePane === "chat"}
                    entries={conversation?.entries ?? []}
                    messages={conversation?.messages ?? []}
                    durationMs={conversation?.durationMs ?? 0}
                    startIndex={conversation?.startIndex ?? 0}
                    hasMore={conversation?.hasMore}
                    isLoadingOlder={isLoadingOlder}
                    hasOlderLoaded={fromIndex !== null}
                    onLoadOlder={handleLoadOlder}
                    onResumeTail={handleResumeTail}
                    isWorking={displayState === "working"}
                    agent={session.agent}
                    onAnswer={handleAnswer}
                  />
                </div>
                {keepWidgets ? (
                  <div
                    key={widgetKey}
                    hidden={phone ? !showWidgets : activePane !== "widgets"}
                    inert={!showWidgets || undefined}
                    className={
                      phone
                        ? "p-4 [&>section>h2]:sr-only"
                        : snippetPartition.owned.length === 1
                          ? styles.singleWidget
                          : undefined
                    }
                    role={phone ? undefined : "tabpanel"}
                    id={segmentedPanelId(paneId, "widgets")}
                    aria-label={fullscreen ? "Widgets" : undefined}
                    aria-labelledby={
                      phone || fullscreen ? undefined : segmentedTabId(paneId, "widgets")
                    }
                  >
                    {snippetSessionView && hasWidgets ? (
                      <SnippetsSection
                        files={snippetPartition.owned}
                        visible={visiblePane === "widgets"}
                        session={snippetSessionView}
                        sessionId={session.id}
                      />
                    ) : (
                      <p className="p-4 text-[var(--color-text-secondary)]">No widgets.</p>
                    )}
                  </div>
                ) : null}
                <div
                  hidden={visiblePane !== "chat"}
                  className={phone ? cn(styles.composer, "space-y-2") : "shrink-0 space-y-4"}
                >
                  {/* Queued messages */}
                  {session.queuedMessages.messages.length > 0 ||
                  (session.queuedMessages.pipelineMessages?.length ?? 0) > 0 ? (
                    <section>
                      <h2 className="flex items-center gap-2 py-2 text-label font-bold uppercase tracking-caps text-[var(--color-text-tertiary)]">
                        Queued messages
                        <div className="flex-1 border-t border-[var(--color-border-subtle)]" />
                      </h2>
                      {session.queuedMessages.messages.length > 0 ? (
                        <ol aria-label="Queued messages list" className="space-y-2">
                          {session.queuedMessages.messages.map((queuedMessage, index) => {
                            const removeBusy = busyAction === `queue:remove:${index}`;
                            const flushBusy = busyAction === `queue:flush:${index}`;
                            return (
                              <li
                                key={`${session.id}:queued:${index}:${queuedMessage}`}
                                className="border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-3 py-2"
                              >
                                <div className="flex items-start justify-between gap-2">
                                  <div className="text-label uppercase tracking-label text-[var(--color-text-tertiary)]">
                                    #{index + 1}
                                  </div>
                                  <div className="flex shrink-0 gap-1.5 max-sm:[&>button]:size-11">
                                    <IconActionButton
                                      label={`Send queued message #${index + 1} now`}
                                      busyLabel={`Sending queued message #${index + 1}…`}
                                      busy={flushBusy}
                                      disabled={sendNowBlocked || busyAction !== null}
                                      onClick={() =>
                                        void handleQueueAction("flush", queuedMessage, index)
                                      }
                                    >
                                      {flushBusy ? (
                                        <Spinner className="h-3.5 w-3.5" />
                                      ) : (
                                        <SendIcon className="h-3.5 w-3.5" strokeWidth={2} />
                                      )}
                                    </IconActionButton>
                                    <IconActionButton
                                      label={`Remove queued message #${index + 1}`}
                                      busyLabel={`Removing queued message #${index + 1}…`}
                                      busy={removeBusy}
                                      disabled={busyAction !== null}
                                      onClick={() =>
                                        void handleQueueAction("remove", queuedMessage, index)
                                      }
                                    >
                                      {removeBusy ? (
                                        <Spinner className="h-3.5 w-3.5" />
                                      ) : (
                                        <TrashIcon className="h-3.5 w-3.5" strokeWidth={2} />
                                      )}
                                    </IconActionButton>
                                  </div>
                                </div>
                                <div
                                  className={`mt-1 ${HARD_WRAP_TEXT_CLASS} text-[var(--color-text-secondary)]`}
                                >
                                  <SpurActionSummary
                                    text={queuedMessage}
                                    fallback={queuedMessage}
                                  />
                                </div>
                              </li>
                            );
                          })}
                        </ol>
                      ) : null}
                      {inputConfirmationUnknown ? (
                        <p className="mt-2 text-[var(--color-text-secondary)]">
                          Queued delivery is paused while the last input is unconfirmed.
                        </p>
                      ) : session.queuedMessages.coldInputUnconfirmed ? (
                        <p className="mt-2 text-[var(--color-text-secondary)]">
                          Agent has not confirmed the last prompt. Messages are held until it does.
                        </p>
                      ) : session.queuedMessages.awaitingPrompt ? (
                        <p className="mt-2 text-[var(--color-text-secondary)]">
                          Awaiting agent prompt — queued messages will send automatically.
                        </p>
                      ) : null}
                      {(session.queuedMessages.pipelineMessages?.length ?? 0) > 0 ? (
                        <div className="mt-2">
                          <div className="text-label uppercase tracking-label text-[var(--color-text-tertiary)]">
                            Auto steps
                          </div>
                          <ol aria-label="Auto pipeline steps list" className="mt-1 space-y-2">
                            {session.queuedMessages.pipelineMessages?.map((stepMessage, index) => (
                              <li
                                key={`${session.id}:pipeline-queued:${index}:${stepMessage}`}
                                className="border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-3 py-2"
                              >
                                <div
                                  className={`${HARD_WRAP_TEXT_CLASS} text-[var(--color-text-tertiary)]`}
                                >
                                  {stepMessage}
                                </div>
                              </li>
                            ))}
                          </ol>
                        </div>
                      ) : null}
                    </section>
                  ) : null}

                  <NeedsInputCard
                    session={session}
                    sentTotal={answersSent}
                    inline={phone}
                    inlineQuestionRef={inlineQuestionRef}
                    dialogOpen={askOpen}
                    onRevealDelivery={() => {
                      if (phone)
                        openPhoneView("chat", document.querySelector('[data-session-pane="chat"]'));
                      else setPane("chat");
                    }}
                    onAnswered={() => void loadSession()}
                    onSent={(total) => {
                      if (
                        sessionRef.current?.id === session.id &&
                        sessionRef.current.lifecycle?.instanceId ===
                          session.lifecycle?.instanceId &&
                        sessionRef.current.request?.id === pendingRequestId
                      )
                        setAnswersSent(total);
                    }}
                    onOpen={() => setAskSource("chat")}
                  />

                  {/* Message */}
                  <section>
                    <h2
                      className={
                        phone
                          ? "sr-only"
                          : "flex items-center gap-2 py-2 text-label font-bold uppercase tracking-caps text-[var(--color-text-tertiary)]"
                      }
                    >
                      Message
                      <div className="flex-1 border-t border-[var(--color-border-subtle)]" />
                    </h2>
                    {(canSendMessage(session) || coldComposer) && !tokenBudgetBlocked ? (
                      <div className={phone ? "flex flex-col gap-2" : "space-y-2"}>
                        {launchPending ? (
                          <PendingLaunchBanner
                            key={session.submitUnconfirmedAt}
                            sessionId={sessionId}
                            onSubmitted={loadSession}
                            typed={
                              !inputConfirmationUnknown &&
                              session.queuedMessageTyped?.typedAt === session.submitUnconfirmedAt
                            }
                            uncertain={inputConfirmationUnknown}
                          />
                        ) : null}
                        {session.submitFailedMessage ? (
                          <SubmitFailedBanner
                            sessionId={sessionId}
                            message={session.submitFailedMessage.message}
                            onResolved={loadSession}
                            uncertain={
                              launchPending &&
                              (inputConfirmationUnknown ||
                                session.queuedMessageTyped?.typedAt !==
                                  session.submitUnconfirmedAt ||
                                session.queuedMessageTyped?.message ===
                                  session.submitFailedMessage.message)
                            }
                          />
                        ) : null}
                        {sendConfirmationPending ? (
                          <p role="status" className="text-[var(--color-status-attention)]">
                            Delivery unconfirmed. Check the session before sending this message
                            again.
                          </p>
                        ) : null}
                        <FileAttachmentTextarea
                          attachments={attachments}
                          toolbar={phone ? messageActions : undefined}
                          clearLabel="Clear message"
                          minHeightClass="min-h-24"
                          onAddFiles={addFiles}
                          onChange={editMessage}
                          onKeyDown={(event) => {
                            if (isVoiceToggleHotkey(event)) {
                              event.preventDefault();
                              voice.toggleRecording();
                              return;
                            }
                            if (isPrimarySubmitHotkey(event)) {
                              event.preventDefault();
                              void doSend(
                                sendNowBlocked
                                  ? { queue: true }
                                  : { queue: false, interrupt: true },
                              );
                            }
                          }}
                          onRemoveAttachment={(index) => {
                            const current = attachmentsRef.current;
                            const removed = attachments[index];
                            if (removed && current.includes(removed))
                              editAttachments(
                                current.filter((attachment) => attachment !== removed),
                              );
                          }}
                          ariaLabel={phone ? "Message" : undefined}
                          placeholder={
                            phone
                              ? session.request
                                ? "Answer or add context"
                                : "Message"
                              : voicePlaceholder("Message...", voice, !phone)
                          }
                          textareaRef={messageRef}
                          value={message}
                          voice={voice}
                        />
                        {voice.voiceError ? (
                          <div className="border border-[var(--color-status-error-border)] bg-[var(--color-status-error-bg)] px-2.5 py-1.5 text-[var(--color-status-error)]">
                            {voice.voiceError}
                          </div>
                        ) : null}
                        {answerConflict ? (
                          <div
                            className="border border-[var(--color-status-error-border)] bg-[var(--color-status-error-bg)] px-2.5 py-1.5 text-[var(--color-status-error)]"
                            role="alert"
                          >
                            Question already answered from another source
                          </div>
                        ) : null}
                        <div
                          className={cn(
                            "flex flex-wrap items-start justify-between gap-2",
                            phone &&
                              !sessionStarting &&
                              (!voice.voiceBusy || voice.recording) &&
                              "hidden",
                          )}
                        >
                          <span className="min-w-0 flex-1 text-label text-[var(--color-text-tertiary)]">
                            {voice.voiceBusy && !voice.recording ? (
                              <VoiceStatusHint voice={voice} />
                            ) : sessionStarting ? (
                              "Session is starting. Queued messages send after launch."
                            ) : null}
                          </span>
                          {!phone ? messageActions : null}
                        </div>
                      </div>
                    ) : (
                      <p className="py-2 text-[var(--color-text-secondary)]">
                        {tokenBudgetBlocked
                          ? "Not accepting input. Token budget limit hit."
                          : "Not accepting input. Restore to continue."}
                      </p>
                    )}
                  </section>

                  {/* Links */}
                  {visibleLinks.length > 0 ? (
                    <section>
                      <h2 className="flex items-center gap-2 py-2 text-label font-bold uppercase tracking-caps text-[var(--color-text-tertiary)]">
                        Links
                        <div className="flex-1 border-t border-[var(--color-border-subtle)]" />
                      </h2>
                      <div className="flex flex-wrap gap-2">
                        {visibleLinks.map((link) =>
                          isTrackerLinkLabel(link.label) || isReviewLinkLabel(link.label) ? (
                            <SessionLinkBadge key={link.url} link={link} />
                          ) : (
                            <a
                              key={`${session.id}-${link.label}-${link.url}`}
                              className="border border-[var(--color-border-default)] px-2.5 py-1 text-[var(--color-accent)] hover:no-underline"
                              href={link.url}
                              rel="noreferrer"
                              target="_blank"
                            >
                              {displayLinkLabel(link.label, link.url)}
                            </a>
                          ),
                        )}
                      </div>
                    </section>
                  ) : null}

                  {!phone ? services : null}
                </div>
              </div>
              <div
                hidden={visiblePane !== "artifacts"}
                className={phone ? "min-h-0 flex-1 overflow-y-auto px-4 py-3.5" : undefined}
                role={phone ? undefined : "tabpanel"}
                id={segmentedPanelId(paneId, "artifacts")}
                aria-label={fullscreen ? "Artifacts" : undefined}
                aria-labelledby={
                  phone || fullscreen ? undefined : segmentedTabId(paneId, "artifacts")
                }
              >
                {genericArtifacts.length > 0 || session.artifactsTruncated ? (
                  <section>
                    {!phone ? (
                      <h2 className="flex items-center gap-2 py-2 text-label font-bold uppercase tracking-caps text-[var(--color-text-tertiary)]">
                        Artifacts
                        <span className="text-[var(--color-text-secondary)]">
                          {filteredArtifacts.length}
                        </span>
                        <div className="flex-1 border-t border-[var(--color-border-subtle)]" />
                      </h2>
                    ) : null}
                    <div className="mb-3 flex flex-wrap items-center gap-2">
                      <div
                        aria-label="Artifact view"
                        className="inline-flex border border-[var(--color-border-default)]"
                        role="tablist"
                      >
                        {(
                          [
                            ["grid", "Grid"],
                            ["list", "List"],
                          ] as ReadonlyArray<readonly [ArtifactViewMode, string]>
                        ).map(([value, label]) => {
                          const active = artifactViewMode === value;
                          return (
                            <button
                              key={value}
                              aria-pressed={active}
                              className={artifactTabClass(active)}
                              onClick={() => setArtifactViewModeAndPersist(value)}
                              type="button"
                            >
                              {label}
                            </button>
                          );
                        })}
                      </div>
                      {attachedArtifacts.length > 0 || systemArtifacts.length > 0 ? (
                        <div
                          aria-label="Artifact category"
                          className="inline-flex border border-[var(--color-border-default)]"
                          role="tablist"
                        >
                          {(
                            [
                              ...(!phone || agentArtifacts.length > 0
                                ? ([["agent", `Agent (${agentArtifacts.length})`]] as const)
                                : []),
                              ...(attachedArtifacts.length > 0
                                ? ([
                                    ["attached", `Attached (${attachedArtifacts.length})`],
                                  ] as const)
                                : []),
                              ...(systemArtifacts.length > 0
                                ? ([["system", `System (${systemArtifacts.length})`]] as const)
                                : []),
                            ] as ReadonlyArray<readonly [ArtifactCategory, string]>
                          ).map(([value, label]) => {
                            const active = artifactCategory === value;
                            return (
                              <button
                                key={value}
                                aria-pressed={active}
                                className={artifactTabClass(active)}
                                onClick={() => setArtifactCategory(value)}
                                type="button"
                              >
                                {label}
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                      {formatOptions.length > 1 ? (
                        <div
                          aria-label="Artifact format"
                          className="inline-flex flex-wrap pl-px pt-px"
                          role="tablist"
                        >
                          <button
                            aria-pressed={activeArtifactFormat === null}
                            className={artifactTabClass(activeArtifactFormat === null, true)}
                            onClick={() => setArtifactFormat(null)}
                            type="button"
                          >
                            All
                          </button>
                          {formatOptions.map(({ extension, count }) => {
                            const active = activeArtifactFormat === extension;
                            return (
                              <button
                                key={extension}
                                aria-pressed={active}
                                className={artifactTabClass(active, true)}
                                onClick={() => setArtifactFormat(active ? null : extension)}
                                type="button"
                              >
                                {`${extension} (${count})`}
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                    {session.artifactsTruncated ? (
                      <p className="pb-2 text-[var(--color-text-secondary)]">
                        Nested artifacts were truncated; every root-level artifact is still listed.
                      </p>
                    ) : null}
                    {filteredArtifacts.length > 0 ? (
                      <div
                        className="max-h-[min(36rem,55dvh)] overflow-y-auto overscroll-y-auto pr-1"
                        data-artifact-collection
                      >
                        {artifactViewMode === "list" ? (
                          <ArtifactList
                            artifacts={filteredArtifacts}
                            hrefFor={(artifactId) => artifactUrl(session.id, artifactId)}
                            onPreview={setSelectedArtifactId}
                            onSortChange={setArtifactListSort}
                            sort={artifactListSort}
                          />
                        ) : (
                          <div className="grid grid-cols-2 gap-2 sm:gap-3 xl:grid-cols-3 2xl:grid-cols-4">
                            {filteredArtifacts.map((artifact) => {
                              const artifactHref = artifactUrl(session.id, artifact.id);
                              const previewState = artifactPreviewStates[artifact.id] ?? "loading";
                              return (
                                <ArtifactCard
                                  key={`${session.id}-${artifact.id}`}
                                  artifact={artifact}
                                  artifactHref={artifactHref}
                                  onPreview={setSelectedArtifactId}
                                  onPreviewError={(artifactId) =>
                                    setArtifactPreviewStates((current) => ({
                                      ...current,
                                      [artifactId]: "error",
                                    }))
                                  }
                                  onPreviewReady={(artifactId) =>
                                    setArtifactPreviewStates((current) => ({
                                      ...current,
                                      [artifactId]: "ready",
                                    }))
                                  }
                                  previewState={previewState}
                                  variant={
                                    artifactCategory === "attached" && artifact.kind === "image"
                                      ? "attachedImage"
                                      : "compact"
                                  }
                                />
                              );
                            })}
                          </div>
                        )}
                      </div>
                    ) : (
                      <p className="py-2 text-[var(--color-text-secondary)]">None.</p>
                    )}
                  </section>
                ) : null}

                {genericArtifacts.length === 0 && !session.artifactsTruncated ? (
                  <p className="p-4 text-[var(--color-text-secondary)]">No artifacts.</p>
                ) : null}
              </div>
            </div>

            {!phone || runtimeOpen ? (
              <RuntimeContainer
                phone={phone}
                opener={contextOpener.current}
                onClose={closePhoneView}
                covered={phone ? covered || phoneTerminal : fullscreen}
              >
                {!phone ? (
                  <>
                    <SessionTodo sessionId={session.id} todo={todo} />
                    <PromptDetails key={session.id} session={session} onCopy={copyLabeledValue} />
                  </>
                ) : null}

                {/* Runtime sidebar */}
                <RuntimeFields
                  key={`runtime-${session.id}`}
                  className={
                    phone
                      ? "min-w-0 text-meta"
                      : "order-5 min-w-0 border-t border-[var(--color-border-default)]"
                  }
                >
                  {phone ? (
                    <>
                      {branch || session.worktreePath ? (
                        <>
                          <h3 className={runtimeLabel}>Task</h3>
                          <dl className="mb-4 grid grid-cols-[6rem_minmax(0,1fr)] gap-x-2.5 gap-y-1.5 text-[var(--color-text-secondary)]">
                            {branch ? (
                              <>
                                <dt>Branch</dt>
                                <dd className="min-w-0">
                                  <button
                                    className={`${FOCUS_RING_CLASS} relative block min-h-6 max-w-full text-left after:absolute after:inset-x-0 after:-inset-y-2.5`}
                                    type="button"
                                    onClick={() => copyBranch(branch)}
                                  >
                                    <span className={HARD_WRAP_TEXT_CLASS}>{branch}</span>
                                  </button>
                                </dd>
                              </>
                            ) : null}
                            {session.worktreePath ? (
                              <>
                                <dt>Worktree</dt>
                                <dd className="break-all">{session.worktreePath}</dd>
                              </>
                            ) : null}
                          </dl>
                        </>
                      ) : null}
                      <h3 className={runtimeLabel}>Agent</h3>
                    </>
                  ) : (
                    <summary
                      tabIndex={0}
                      className={`${FOCUS_RING_CLASS} cursor-pointer py-3 font-bold uppercase tracking-label text-[var(--color-text-secondary)]`}
                    >
                      <span className="mr-1.5 inline-flex align-middle">
                        <IconInfo />
                      </span>
                      Runtime &amp; Access
                    </summary>
                  )}
                  <dl
                    className={cn(
                      "text-[var(--color-text-secondary)]",
                      phone ? "space-y-1.5 text-meta" : "space-y-2",
                    )}
                  >
                    {(
                      [
                        ...(phone ? [["Agent", session.agent]] : []),
                        [
                          "Project",
                          <span className={HARD_WRAP_TEXT_CLASS}>{session.projectName}</span>,
                        ],
                        ["Created", formatAbsoluteTime(session.createdAt)],
                        ["Last activity", formatRelativeTime(session.lastActivityAt)],
                        [
                          phone ? "Worktree mode" : "Worktree",
                          session.worktree ? "isolated" : "shared",
                        ],
                        ["Agent runtime", session.runtimeAlive ? "alive" : "offline"],
                        ...(session.model ? [["Model", session.model]] : []),
                        ...(!phone && branch
                          ? [
                              [
                                "Branch",
                                <button
                                  className={`${FOCUS_RING_CLASS} block max-w-full text-right hover:text-[var(--color-text-primary)]`}
                                  onClick={() => copyBranch(branch)}
                                  type="button"
                                >
                                  <span className={HARD_WRAP_TEXT_CLASS}>{branch}</span>
                                </button>,
                              ],
                            ]
                          : []),
                        ["Workspace", session.workspaceExists ? "present" : "missing"],
                        ...(session.tokenUsageView ||
                        session.preflightTokenUsageView ||
                        session.tokenBudgetView
                          ? [["Tokens", <TokenCount session={session} sidebar />]]
                          : []),
                        ...(wakeSummary && wakeCountdown
                          ? [
                              ["Wake", wakeSummary.label],
                              ["Next wake", wakeCountdown],
                            ]
                          : []),
                        ...(wakeSummary?.intervalMs
                          ? [["Wake interval", formatIntervalDuration(wakeSummary.intervalMs)]]
                          : []),
                        ...(wakeSummary?.dailyAt
                          ? [["Wake daily at", wakeSummary.dailyAt.join(", ")]]
                          : []),
                      ] as Array<[string, ReactNode]>
                    ).map(([label, value]) => (
                      <div
                        key={label}
                        className={
                          phone
                            ? "grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-2.5 [overflow-wrap:anywhere]"
                            : `flex items-center justify-between gap-4 border-b border-[var(--color-border-subtle)] py-1.5${label === "Project" || label === "Branch" ? " min-[75rem]:hidden" : ""}`
                        }
                      >
                        <dt className="text-[var(--color-text-tertiary)]">{label}</dt>
                        <dd className="min-w-0">{value}</dd>
                      </div>
                    ))}
                  </dl>

                  {!phone && session.worktreePath ? (
                    <div className="mt-3 border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2.5 py-2">
                      <div className="text-label uppercase tracking-label text-[var(--color-text-tertiary)]">
                        Worktree path
                      </div>
                      <div className="mt-1 font-mono text-[var(--color-text-secondary)]">
                        <span className="break-all">{session.worktreePath}</span>
                      </div>
                    </div>
                  ) : null}

                  {wakeSummary?.stopCondition ? (
                    <div className="mt-3 border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2.5 py-2">
                      <div className="text-label uppercase tracking-label text-[var(--color-text-tertiary)]">
                        Wake stop condition
                      </div>
                      <div className="mt-1 text-[var(--color-text-secondary)]">
                        {wakeSummary.stopCondition}
                      </div>
                    </div>
                  ) : null}

                  {workspaceAccessItems.length > 0 ? (
                    <div className="mt-3 border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2.5 py-2">
                      <div className="text-label uppercase tracking-label text-[var(--color-text-tertiary)]">
                        Workspace Access
                      </div>
                      <div
                        className={cn(
                          "mt-2 space-y-2",
                          phone &&
                            "[&_a]:inline-flex [&_a]:min-h-11 [&_a]:items-center [&_button]:size-11",
                        )}
                      >
                        {workspaceAccessItems.map((item) => (
                          <div
                            key={`${item.kind}:${item.label}:${item.value}`}
                            className="border border-[var(--color-border-subtle)] bg-[var(--color-bg-base)] px-2.5 py-2"
                          >
                            <div className="flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <div className="truncate text-label font-bold uppercase tracking-label text-[var(--color-text-primary)]">
                                  {item.label}
                                </div>
                              </div>
                              {item.kind === "link" ? (
                                <a
                                  aria-label={`Open ${item.label}`}
                                  className="border border-[var(--color-border-strong)] px-2 py-0.5 text-label font-bold uppercase text-[var(--color-text-primary)] transition hover:bg-[var(--color-hover-overlay)] hover:no-underline"
                                  href={item.value}
                                  rel="noreferrer"
                                  target="_blank"
                                >
                                  Open
                                </a>
                              ) : (
                                <button
                                  aria-label={`Copy ${item.label}`}
                                  type="button"
                                  className="inline-flex h-7 w-7 items-center justify-center border border-[var(--color-border-strong)] text-[var(--color-text-primary)] transition hover:border-[var(--color-accent)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-accent)] active:scale-[0.97]"
                                  onClick={() => void copyLabeledValue(item.label, item.value)}
                                >
                                  <CopyIcon />
                                </button>
                              )}
                            </div>
                            <code className="mt-2 block whitespace-pre-wrap break-all font-mono text-[var(--color-text-secondary)]">
                              {item.value}
                            </code>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </RuntimeFields>
                {phone ? services : null}

                {/* Sidecars */}
                {!phone && sidecars ? (
                  <section className="order-4 min-w-0">
                    <h2 className="flex items-center gap-2 py-2 text-label font-bold uppercase tracking-caps text-[var(--color-text-tertiary)]">
                      Sidecars
                      <div className="flex-1 border-t border-[var(--color-border-subtle)]" />
                    </h2>
                    {sidecars}
                  </section>
                ) : null}
              </RuntimeContainer>
            ) : null}
          </div>

          {sidecarsOpen && sidecars ? (
            <SessionSheet
              title="Sidecars"
              onClose={closePhoneView}
              opener={contextOpener.current}
              covered={covered || phoneTerminal}
            >
              {sidecars}
            </SessionSheet>
          ) : null}

          {/* Logs modal */}
          <div className="relative z-[100]" ref={setOverlayContainer}>
            {askOpen ? (
              <NeedsInputDialog
                session={session}
                overlayContainer={overlayContainer}
                onAnswered={() => void loadSession()}
                onClose={() => setAskSource(null)}
                onSent={setAnswersSent}
              />
            ) : null}
            {logsOpen ? (
              <div
                className="fixed inset-0 z-50 flex flex-col bg-[var(--color-bg-base)]"
                role="dialog"
                aria-label={`Logs ${session.id}`}
              >
                <div className="flex items-start justify-between gap-4 border-b border-[var(--color-border-default)] px-4 py-3">
                  <div>
                    <div className="font-bold uppercase text-[var(--color-text-primary)]">
                      Logs {session.id}
                    </div>
                  </div>
                  <IconCloseButton
                    label="Close logs"
                    onClick={() => {
                      logsRequestId.current += 1;
                      setLogsRetrying(false);
                      setLogsOpen(false);
                    }}
                  />
                </div>
                <div className="flex-1 overflow-y-auto px-4 py-4">
                  {logsError ? (
                    <div
                      role="alert"
                      className={`flex h-full min-w-0 flex-col items-center justify-center gap-3 border px-4 text-center ${
                        logsError.status === 404
                          ? "border-[var(--color-status-attention-border)] bg-[var(--color-bg-surface)]"
                          : "border-[var(--color-status-error-border)] bg-[var(--color-status-error-bg)]"
                      }`}
                    >
                      <div
                        className={`flex items-center gap-2 font-bold uppercase tracking-label ${
                          logsError.status === 404
                            ? "text-[var(--color-status-attention)]"
                            : "text-[var(--color-status-error)]"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-2 w-2 shrink-0 ${
                            logsError.status === 404
                              ? "bg-[var(--color-status-attention)]"
                              : "bg-[var(--color-status-error)]"
                          }`}
                        />
                        Logs unavailable · HTTP {logsError.status}
                      </div>
                      <div className="max-w-full break-words text-[var(--color-text-primary)]">
                        {logsError.message}
                      </div>
                      <button
                        type="button"
                        disabled={logsRetrying}
                        className="border border-[var(--color-border-strong)] px-2 py-1.5 font-bold uppercase text-[var(--color-text-primary)] hover:bg-[var(--color-hover-overlay)] focus-visible:border-[var(--color-accent)] focus-visible:outline-none disabled:cursor-not-allowed disabled:text-[var(--color-text-tertiary)]"
                        onClick={() => void openLogs(true)}
                      >
                        {logsRetrying ? "Retrying…" : "Retry"}
                      </button>
                    </div>
                  ) : logEntries.length === 0 ? (
                    <div className="flex h-full items-center justify-center border border-dashed border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-4 text-center text-[var(--color-text-tertiary)]">
                      No Spur log entries yet.
                    </div>
                  ) : (
                    <div className="flex flex-col gap-3">
                      {logEntries.map((entry, i) => (
                        <LogEntryRow
                          key={`${entry.timestamp}-${entry.event}-${i}`}
                          entry={entry}
                          sessionId={session.id}
                          visibleArtifactIds={visibleArtifactIds}
                        />
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ) : null}

            {/* Terminal modal */}
            {sidecarTerminalOpen && requestedTerminalSessionId ? (
              <TerminalModal
                onClose={() => syncTerminalFilter(null)}
                session={session}
                tmuxSessionOverride={requestedTerminalSessionId}
                titleSuffix={
                  // Workspace-shared targets use the workspace prefix.
                  session.sidecars.find((sc) => sc.tmuxSession === requestedTerminalSessionId)
                    ?.name ?? requestedTerminalSessionId.replace(`${session.id}--`, "")
                }
              />
            ) : null}
            {openPrAction && currentClose(openPrAction) ? (
              <OpenPrActionDialog
                busy={busyAction === openPrAction.action}
                onAction={(action) => void handleOpenPrAction(action)}
                onCancel={() => setOpenPrAction(null)}
                payload={openPrAction.payload}
              />
            ) : null}
            {quotaOverride && isQuotaOverrideCurrent() ? (
              <QuotaOverrideDialog
                busy={busyAction === quotaOverride.action}
                onCancel={() => setQuotaOverride(null)}
                onConfirm={() => void handleQuotaOverride()}
                payload={quotaOverride.payload}
                verb={QUOTA_OVERRIDE_VERBS[quotaOverride.action]}
              />
            ) : null}
            {prCheckUnavailable && currentClose(prCheckUnavailable) ? (
              <GithubRateLimitDialog
                busy={busyAction === prCheckUnavailable.action}
                onCancel={() => setPrCheckUnavailable(null)}
                onRetry={() => void handlePrCheckRetry()}
                onSkip={() => void handlePrCheckSkip()}
                payload={prCheckUnavailable.payload}
              />
            ) : null}
            {sidecarPortConflict ? (
              <div
                aria-labelledby="sidecar-port-conflict-title"
                aria-modal="true"
                className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-backdrop)] p-4"
                onClick={(event) => {
                  if (event.target === event.currentTarget && busyAction === null) {
                    setSidecarPortConflict(null);
                    setSelectedClearPort(null);
                  }
                }}
                role="dialog"
              >
                <div className="w-full max-w-md border border-[var(--color-border-default)] bg-[var(--color-bg-base)] p-4 shadow-modal">
                  <div className="mb-4 flex items-center justify-between gap-3">
                    <div>
                      <h2
                        className="font-bold uppercase tracking-label text-[var(--color-status-attention)]"
                        id="sidecar-port-conflict-title"
                      >
                        Port busy
                      </h2>
                      <p className="mt-2 leading-snug text-[var(--color-text-secondary)]">
                        Select a reserved port to clear, then start sidecar{" "}
                        <span className="text-[var(--color-text-primary)]">
                          {sidecarPortConflict.sidecarName}
                        </span>{" "}
                        on that port.
                      </p>
                    </div>
                    <IconCloseButton
                      label="Close port conflict"
                      disabled={busyAction !== null}
                      onClick={() => {
                        setSidecarPortConflict(null);
                        setSelectedClearPort(null);
                      }}
                    />
                  </div>
                  <div className="space-y-3">
                    <label className="block">
                      <span className="mb-1 block text-label font-bold uppercase tracking-label text-[var(--color-text-tertiary)]">
                        Port
                      </span>
                      <select
                        aria-label={`Busy port for sidecar ${sidecarPortConflict.sidecarName}`}
                        className={`${INPUT_CLASS} w-full`}
                        disabled={busyAction !== null}
                        onChange={(event) =>
                          setSelectedClearPort(Number.parseInt(event.target.value, 10))
                        }
                        value={conflictClearPort ?? ""}
                      >
                        {dedupeConflictCandidatesByPort(sidecarPortConflict.candidates).map(
                          (candidate) => {
                            const label = candidate.reservedBy
                              ? `reserved by ${candidate.reservedBy}`
                              : candidate.holder
                                ? `pid ${candidate.holder.pid}${candidate.holder.cwd ? ` (${candidate.holder.cwd})` : ""}`
                                : candidate.owner && candidate.owner !== "external"
                                  ? candidate.owner
                                  : "holder unknown";
                            return (
                              <option
                                key={`${candidate.portId}:${candidate.port}`}
                                disabled={candidate.clearable === false}
                                value={candidate.port}
                              >
                                {candidate.portId}:{candidate.port} — {label}
                              </option>
                            );
                          },
                        )}
                      </select>
                    </label>
                    <div className="flex justify-end gap-2">
                      <button
                        className="border border-[var(--color-border-strong)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-primary)] transition hover:bg-[var(--color-hover-overlay)] disabled:opacity-50"
                        disabled={busyAction !== null}
                        onClick={() => {
                          setSidecarPortConflict(null);
                          setSelectedClearPort(null);
                        }}
                        type="button"
                      >
                        Cancel
                      </button>
                      <button
                        aria-busy={isClearingConflictPort || undefined}
                        aria-label={
                          isClearingConflictPort ? "Clearing conflicting port" : undefined
                        }
                        className="bg-[var(--color-accent)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-inverse)] transition hover:bg-[var(--color-accent-hover)] disabled:opacity-50"
                        disabled={busyAction !== null || conflictClearPort === null}
                        onClick={() => {
                          if (conflictClearPort !== null) {
                            void handleSidecarAction(
                              sidecarPortConflict.sidecarName,
                              "start",
                              conflictClearPort,
                            );
                          }
                        }}
                        type="button"
                      >
                        <BusyContent busy={isClearingConflictPort}>Clear/Retry</BusyContent>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            ) : null}
            {actionDialogs.dialogs}
            <ArtifactLightbox
              artifact={selectedArtifact}
              artifactHref={selectedArtifactHref}
              canGoNext={canSelectNextArtifact}
              canGoPrevious={canSelectPreviousArtifact}
              position={
                selectedArtifactIndex >= 0
                  ? { index: selectedArtifactIndex + 1, total: artifactNavigationOrder.length }
                  : null
              }
              onClose={() => setSelectedArtifactId(null)}
              onNext={selectNextArtifact}
              onPrevious={selectPreviousArtifact}
              onPreviewError={(artifactId) =>
                setArtifactPreviewStates((current) => ({
                  ...current,
                  [artifactId]: "error",
                }))
              }
              onPreviewReady={(artifactId) =>
                setArtifactPreviewStates((current) => ({
                  ...current,
                  [artifactId]: "ready",
                }))
              }
              previewState={
                selectedArtifact
                  ? (artifactPreviewStates[selectedArtifact.id] ?? "loading")
                  : "loading"
              }
            />
          </div>
        </>
      ) : error ? (
        <>
          <SessionBackLink projectId={projectId} />
          <SessionLoadState failure={error} onRetry={loadSession} />
        </>
      ) : (
        <SessionLoading projectId={projectId} />
      )}
      <ToastViewport toasts={toasts} onDismiss={dismissToast} />
    </main>
  );
  return <ShortcutHints phone={phone}>{page}</ShortcutHints>;
}
